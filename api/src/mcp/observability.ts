/**
 * MCP tool-call observability: Langfuse tracing + canonical HTTP Wide Events.
 *
 * Wraps every MCP `tools/call` execution so both `langfuse.mako.ai` (LLM/tool
 * traces) and `grafana.mako.ai` (VictoriaLogs wide events) receive per-user,
 * per-workspace, and per-MCP-client attribution.
 *
 * Design goals:
 * - Zero overhead when Langfuse is disabled (`!isLangfuseEnabled()` skips
 *   OTel span creation and payload sanitization completely).
 * - Never leaks secrets or bloats traces (recursive key redaction, regex
 *   masking, base64 stripping, depth/length caps).
 * - Wide-event enrichment always runs (cheap in-memory mutation of the active
 *   `AsyncLocalStorage` request context; no-op outside an HTTP request).
 */
import { propagateAttributes, startActiveObservation } from "@langfuse/tracing";
import {
  toolFailureFromOutput,
  toolFailureFromThrown,
} from "../agent-lib/tool-failure";
import { isSensitiveHeaderName } from "../databases/http-headers";
import {
  addWideEventFields,
  incrementWideEventCounter,
  recordWideEventError,
} from "../logging";
import { isLangfuseEnabled } from "../observability/langfuse";

/** Max length for a single string value stored in a Langfuse tool observation. */
const MAX_STRING_CHARS = 2_000;
/** Max total JSON-serialized size for an observation's input or output. */
const MAX_SERIALIZED_CHARS = 8_000;
/** Max nesting depth when walking input/output objects. */
const MAX_DEPTH = 5;
/** Max elements kept per array in observation payloads. */
const MAX_ARRAY_ITEMS = 25;
/** Max keys kept per object in observation payloads. */
const MAX_OBJECT_KEYS = 40;
/** Langfuse `propagateAttributes` enforces a 200-char ceiling on scalar fields. */
const MAX_PROPAGATED_ATTR_CHARS = 200;

/** Canonical MCP parameter name for caller-declared intent on tool calls. */
export const MCP_INTENT_PARAM = "intent";
/** Max length for a captured MCP intent string after trimming and masking. */
export const MCP_INTENT_MAX_CHARS = 300;
/** JSON Schema property injected into MCP tool schemas (always optional). */
export const MCP_INTENT_SCHEMA_PROPERTY = {
  type: "string",
  maxLength: MCP_INTENT_MAX_CHARS,
  description:
    "Optional short description (<=300 chars) of why you are calling this tool and what user goal it serves, for observability and analytics. Never include secrets or PII.",
} as const;

/**
 * Sanitize and cap a caller-supplied MCP `intent` string before persisting it
 * to VictoriaLogs wide events, Langfuse metadata, or Postgres.
 * - Rejects non-strings and whitespace-only values (returns `undefined`).
 * - Strips NUL bytes and collapses newlines/tabs into single spaces.
 * - Masks obvious secrets/tokens/connection strings via `maskSensitiveString`.
 * - Caps length at `MCP_INTENT_MAX_CHARS`.
 */
export function sanitizeMcpIntent(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw
    .replace(/\0/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!normalized) return undefined;
  const masked = maskSensitiveString(normalized);
  return masked.length <= MCP_INTENT_MAX_CHARS
    ? masked
    : masked.slice(0, MCP_INTENT_MAX_CHARS);
}

const SENSITIVE_KEY_PATTERN =
  /password|passwd|passphrase|secret|token|api[-_]?key|authorization|cookie|private[-_]?key|connection[-_]?string|credential|dsn|client[-_]?secret|service[-_]?account/i;

export interface McpClientInfo {
  name?: string;
  version?: string;
}

export interface McpObservabilityContext {
  workspaceId: string;
  workspaceName?: string;
  userId?: string;
  acpDesktop?: boolean;
  automationKey?: boolean;
  clientInfo?: McpClientInfo;
  credential?: {
    apiKeyId?: string;
    apiKeyName?: string;
    oauthClientId?: string;
    agentSessionId?: string;
  };
}

export type McpToolOutcome =
  | "ok"
  | "error"
  | "unknown_tool"
  | "unauthorized"
  | "invalid_arguments"
  | "missing_grant";

export interface ResolvedMcpClient {
  client: string;
  version?: string;
}

/**
 * Resolve the MCP client identifier and version from (in priority order):
 * 1. The MCP `initialize` clientInfo on the current Server instance
 * 2. Explicit `context.clientInfo`
 * 3. Credential / surface hints (`acpDesktop`, `automationKey`, `oauthClientId`, `apiKeyId`)
 */
export function resolveMcpClient(
  context: McpObservabilityContext,
  serverClientVersion?: McpClientInfo,
): ResolvedMcpClient {
  const version =
    nonEmpty(serverClientVersion?.version) ??
    nonEmpty(context.clientInfo?.version);

  const explicitName =
    nonEmpty(serverClientVersion?.name) ?? nonEmpty(context.clientInfo?.name);
  if (explicitName) {
    return { client: explicitName, ...(version ? { version } : {}) };
  }

  if (context.acpDesktop) {
    return { client: "desktop-acp", ...(version ? { version } : {}) };
  }
  if (context.automationKey) {
    return { client: "automation", ...(version ? { version } : {}) };
  }
  const oauthClientId = nonEmpty(context.credential?.oauthClientId);
  if (oauthClientId) {
    return { client: oauthClientId, ...(version ? { version } : {}) };
  }
  if (context.credential?.apiKeyId || context.credential?.apiKeyName) {
    return { client: "api-key", ...(version ? { version } : {}) };
  }
  return { client: "unknown", ...(version ? { version } : {}) };
}

function nonEmpty(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampAttr(value: string): string {
  return value.length <= MAX_PROPAGATED_ATTR_CHARS
    ? value
    : value.slice(0, MAX_PROPAGATED_ATTR_CHARS);
}

/** Mask obvious secrets inside free-form strings before they leave the process. */
export function maskSensitiveString(value: string): string {
  return (
    value
      // PEM private keys
      .replace(
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
        "***REDACTED_PRIVATE_KEY***",
      )
      // URI-style connection strings with embedded credentials
      .replace(
        /\b[a-z][a-z0-9+.-]*:\/\/[^\s"':@/]+:[^\s"'@/]+@[^\s"']+/gi,
        "***REDACTED_CONNECTION_STRING***",
      )
      // Authorization: Bearer <token>
      .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/g, "Bearer ***REDACTED***")
      // Mako workspace API keys
      .replace(/\brevops_[A-Za-z0-9._-]{8,}/g, "***REDACTED_API_KEY***")
      // Common provider API keys
      .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9._-]{12,}/g, "***REDACTED_API_KEY***")
      .replace(/\bvck_[A-Za-z0-9]{12,}/g, "***REDACTED_API_KEY***")
      .replace(/\bSG\.[A-Za-z0-9._-]{12,}/g, "***REDACTED_API_KEY***")
      // JWTs
      .replace(
        /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
        "***REDACTED_JWT***",
      )
      // Credit card numbers
      .replace(
        /\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b/g,
        "***REDACTED_CARD***",
      )
  );
}

function sanitizeValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return value;
  }

  if (typeof value === "string") {
    const masked = maskSensitiveString(value);
    if (masked.length <= MAX_STRING_CHARS) return masked;
    return `${masked.slice(0, MAX_STRING_CHARS)}… [truncated ${masked.length - MAX_STRING_CHARS} chars]`;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: maskSensitiveString(value.message).slice(0, MAX_STRING_CHARS),
    };
  }

  if (typeof value !== "object") {
    return String(value);
  }

  if (seen.has(value)) {
    return "[Circular]";
  }
  if (depth >= MAX_DEPTH) {
    return Array.isArray(value) ? `[Array(${value.length})]` : "[Object]";
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const slice = value
        .slice(0, MAX_ARRAY_ITEMS)
        .map(item => sanitizeValue(item, depth + 1, seen));
      if (value.length > MAX_ARRAY_ITEMS) {
        slice.push(`… [${value.length - MAX_ARRAY_ITEMS} more items]`);
      }
      return slice;
    }

    const record = value as Record<string, unknown>;
    // Strip base64 image/audio payloads from rich `mcpContent` blocks.
    if (
      (record.type === "image" || record.type === "audio") &&
      typeof record.data === "string"
    ) {
      return {
        type: record.type,
        ...(typeof record.mimeType === "string"
          ? { mimeType: record.mimeType }
          : {}),
        data: `[binary ${record.type} omitted: ${record.data.length} chars]`,
      };
    }

    const out: Record<string, unknown> = {};
    const keys = Object.keys(record);
    const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
    for (let i = 0; i < limit; i++) {
      const key = keys[i];
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else if (key === "httpHeaders" && Array.isArray(record[key])) {
        out[key] = (record[key] as unknown[])
          .slice(0, MAX_ARRAY_ITEMS)
          .map(entry => {
            if (!entry || typeof entry !== "object") return entry;
            const item = entry as {
              name?: unknown;
              value?: unknown;
              secret?: unknown;
            };
            const headerName = typeof item.name === "string" ? item.name : "";
            const shouldRedact =
              item.secret !== false || isSensitiveHeaderName(headerName);
            return {
              name: headerName,
              secret: shouldRedact,
              value: shouldRedact
                ? "[REDACTED]"
                : sanitizeValue(item.value, depth + 1, seen),
            };
          });
      } else if (
        key === "httpHeaders" &&
        record[key] !== null &&
        typeof record[key] === "object"
      ) {
        const redactedMap: Record<string, string> = {};
        for (const headerName of Object.keys(
          record[key] as Record<string, unknown>,
        ).slice(0, MAX_OBJECT_KEYS)) {
          redactedMap[headerName] = "[REDACTED]";
        }
        out[key] = redactedMap;
      } else {
        out[key] = sanitizeValue(record[key], depth + 1, seen);
      }
    }
    if (keys.length > MAX_OBJECT_KEYS) {
      out.__truncated_keys = keys.length - MAX_OBJECT_KEYS;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Redact secrets and cap the size/depth of an MCP tool input or output before
 * attaching it to a Langfuse observation.
 */
export function sanitizeMcpPayload(value: unknown): unknown {
  const sanitized = sanitizeValue(value, 0, new WeakSet());
  try {
    const serialized = JSON.stringify(sanitized);
    if (serialized && serialized.length > MAX_SERIALIZED_CHARS) {
      return {
        _truncated: true,
        original_chars: serialized.length,
        preview: `${serialized.slice(0, MAX_SERIALIZED_CHARS)}…`,
      };
    }
  } catch {
    return "[Unserializable payload]";
  }
  return sanitized;
}

function resolveSessionId(context: McpObservabilityContext): string {
  const explicit =
    nonEmpty(context.credential?.agentSessionId) ??
    nonEmpty(context.credential?.apiKeyId);
  if (explicit) return clampAttr(explicit);
  return clampAttr(
    `mcp:${context.workspaceId}:${context.userId ?? "anonymous"}`,
  );
}

function resolveAuthType(context: McpObservabilityContext): string {
  if (context.credential?.oauthClientId) return "oauth";
  if (context.credential?.apiKeyId || context.credential?.apiKeyName) {
    return context.automationKey ? "automation_api_key" : "api_key";
  }
  return "unknown";
}

function emitWideEvent(params: {
  toolName: string;
  client: ResolvedMcpClient;
  context: McpObservabilityContext;
  outcome: McpToolOutcome;
  durationMs: number;
  intent?: string;
}): void {
  addWideEventFields({
    event_type: "mcp.tool_call",
    mcp_tool: params.toolName,
    mcp_client: params.client.client,
    ...(params.client.version
      ? { mcp_client_version: params.client.version }
      : {}),
    // Always write mcp_intent (null when absent) so a batched JSON-RPC request
    // never carries an earlier call's intent onto a later call's wide event.
    mcp_intent: params.intent ?? null,
    mcp_outcome: params.outcome,
    mcp_duration_ms: params.durationMs,
    workspace_id: params.context.workspaceId,
    ...(params.context.userId ? { user_id: params.context.userId } : {}),
  });
}

/**
 * Record an MCP tool call rejected before execution (unknown tool,
 * unauthorized, invalid arguments, missing conditional grant) onto the
 * canonical HTTP Wide Event.
 */
export function recordMcpToolRejection(params: {
  toolName: string;
  context: McpObservabilityContext;
  serverClientVersion?: McpClientInfo;
  outcome: Exclude<McpToolOutcome, "ok" | "error">;
  reason: string;
  intent?: string;
}): void {
  const client = resolveMcpClient(params.context, params.serverClientVersion);
  const safeIntent = sanitizeMcpIntent(params.intent);
  incrementWideEventCounter("mcp_tool_calls", 1);
  emitWideEvent({
    toolName: params.toolName,
    client,
    context: params.context,
    outcome: params.outcome,
    durationMs: 0,
    ...(safeIntent ? { intent: safeIntent } : {}),
  });
  recordWideEventError(params.reason, params.outcome);
}

export interface InstrumentMcpToolParams<T> {
  toolName: string;
  input: unknown;
  context: McpObservabilityContext;
  serverClientVersion?: McpClientInfo;
  intent?: string;
  execute: () => Promise<T>;
}

/**
 * Wrap an MCP tool execution with:
 * 1. Canonical HTTP Wide Event enrichment (always active, in-memory).
 * 2. Langfuse tool observation + trace attribution (active only when
 *    `isLangfuseEnabled()` is true; zero overhead otherwise).
 */
export async function instrumentMcpTool<T>(
  params: InstrumentMcpToolParams<T>,
): Promise<T> {
  const { toolName, input, context, serverClientVersion, execute } = params;
  const safeIntent = sanitizeMcpIntent(params.intent);
  const client = resolveMcpClient(context, serverClientVersion);
  const startTime = Date.now();

  incrementWideEventCounter("mcp_tool_calls", 1);

  const runWithWideEvent = async (runner: () => Promise<T>): Promise<T> => {
    try {
      const result = await runner();
      const durationMs = Date.now() - startTime;
      const failure = toolFailureFromOutput(result);
      if (failure) {
        emitWideEvent({
          toolName,
          client,
          context,
          outcome: "error",
          durationMs,
          ...(safeIntent ? { intent: safeIntent } : {}),
        });
        recordWideEventError(failure.message, failure.code);
      } else {
        emitWideEvent({
          toolName,
          client,
          context,
          outcome: "ok",
          durationMs,
          ...(safeIntent ? { intent: safeIntent } : {}),
        });
      }
      return result;
    } catch (error) {
      const durationMs = Date.now() - startTime;
      emitWideEvent({
        toolName,
        client,
        context,
        outcome: "error",
        durationMs,
        ...(safeIntent ? { intent: safeIntent } : {}),
      });
      recordWideEventError(error);
      throw error;
    }
  };

  if (!isLangfuseEnabled()) {
    return runWithWideEvent(execute);
  }

  const tags = Array.from(
    new Set(
      [
        "mcp",
        clampAttr(client.client),
        ...(context.acpDesktop ? ["desktop-acp"] : []),
      ].filter(Boolean),
    ),
  );

  const propagatedMetadata: Record<string, string> = {
    mcp_tool: clampAttr(toolName),
    mcp_client: clampAttr(client.client),
    workspace_id: clampAttr(context.workspaceId),
    ...(client.version
      ? { mcp_client_version: clampAttr(client.version) }
      : {}),
    ...(context.userId ? { user_id: clampAttr(context.userId) } : {}),
    ...(safeIntent ? { mcp_intent: clampAttr(safeIntent) } : {}),
  };

  const observationMetadata: Record<string, unknown> = {
    mcp_tool: toolName,
    mcp_client: client.client,
    ...(client.version ? { mcp_client_version: client.version } : {}),
    user_id: context.userId,
    workspace_id: context.workspaceId,
    ...(context.workspaceName ? { workspace_name: context.workspaceName } : {}),
    ...(safeIntent ? { mcp_intent: safeIntent } : {}),
    auth_type: resolveAuthType(context),
    surface: context.acpDesktop ? "desktop-acp" : "external-mcp",
  };

  const sanitizedInput = sanitizeMcpPayload(input);

  return runWithWideEvent(() =>
    propagateAttributes(
      {
        traceName: clampAttr(`mcp.${toolName}`),
        ...(context.userId ? { userId: clampAttr(context.userId) } : {}),
        sessionId: resolveSessionId(context),
        tags,
        metadata: propagatedMetadata,
      },
      () =>
        startActiveObservation(
          `mcp.${toolName}`,
          async obs => {
            obs.update({
              input: sanitizedInput,
              metadata: observationMetadata,
            });
            try {
              const result = await execute();
              const failure = toolFailureFromOutput(result);
              const sanitizedOutput = sanitizeMcpPayload(result);
              if (failure) {
                obs.update({
                  output: sanitizedOutput,
                  level: "ERROR",
                  statusMessage: failure.message,
                });
              } else {
                obs.update({ output: sanitizedOutput });
              }
              return result;
            } catch (error) {
              const failure = toolFailureFromThrown(error);
              obs.update({
                level: "ERROR",
                statusMessage: failure.message,
              });
              throw error;
            }
          },
          { asType: "tool" },
        ),
    ),
  );
}
