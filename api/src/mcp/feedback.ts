/**
 * Mako MCP `send_feedback` tool implementation.
 *
 * Allows authenticated workspace members (via their AI agents) to report
 * Mako MCP bugs, missing tools/features, confusing responses, or doc gaps.
 * Reports are persisted in platform Postgres (`mcp_feedback`) with
 * server-injected workspace, user, client, and request metadata, and rate-
 * limited per caller (5/min) and per workspace (60/hr).
 *
 * All free-text fields are untrusted input: strictly length-capped, stored as
 * plain text, and never interpolated into prompts or raw logs.
 */
import { and, count, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { getPgDb, type MakoPgDb } from "../database/pg/client";
import { parseEntityId } from "../database/pg/id-codec";
import {
  mcpFeedback,
  type McpFeedbackCategory,
} from "../database/pg/schema/mcp";
import { getRequestContext, loggers } from "../logging";
import { MCP_INTENT_MAX_CHARS, sanitizeMcpIntent } from "./observability";

const logger = loggers.api("mcp-feedback");

export const MCP_FEEDBACK_CATEGORIES = [
  "bug",
  "missing_feature",
  "confusing_answer",
  "doc_gap",
  "other",
] as const satisfies readonly McpFeedbackCategory[];

/** Per-user rate limit: at most 5 reports per rolling 60-second window. */
export const MCP_FEEDBACK_USER_LIMIT_PER_MIN = 5;
export const MCP_FEEDBACK_USER_WINDOW_MS = 60 * 1000;

/** Per-workspace rate limit: at most 60 reports per rolling 60-minute window. */
export const MCP_FEEDBACK_WORKSPACE_LIMIT_PER_HOUR = 60;
export const MCP_FEEDBACK_WORKSPACE_WINDOW_MS = 60 * 60 * 1000;

export const sendFeedbackInputSchema = z.object({
  category: z
    .enum(MCP_FEEDBACK_CATEGORIES)
    .describe(
      "Kind of issue: 'bug', 'missing_feature', 'confusing_answer', 'doc_gap', or 'other'.",
    ),
  tool_name: z
    .string()
    .trim()
    .max(128)
    .optional()
    .describe(
      "Name of the Mako MCP tool involved, if any (e.g. 'query_metric', 'app_materialize').",
    ),
  what_tried: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe(
      "Concise summary of what you were trying to do and what happened. Never include secrets, tokens, PII, or raw warehouse query results.",
    ),
  error_text: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .describe(
      "Exact error message or unexpected response summary (redacted of any secrets, tokens, or query data).",
    ),
  suggestion: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .describe(
      "Optional concrete suggestion for what tool, field, error message, or doc would have unblocked the task.",
    ),
  intent: z
    .string()
    .trim()
    .max(MCP_INTENT_MAX_CHARS)
    .optional()
    .describe(
      "Optional short description (<=300 chars) of the overarching user goal or task you were trying to accomplish.",
    ),
});

export type SendFeedbackInput = z.infer<typeof sendFeedbackInputSchema>;

export const SEND_FEEDBACK_TOOL_DESCRIPTION =
  "Report a Mako MCP bug, missing tool/feature, confusing tool response, or documentation gap directly to the Mako team. " +
  "Call this at most once per task when you are genuinely blocked or slowed down by the MCP server itself — not for normal SQL/data errors. " +
  "NEVER include secrets, API keys, OAuth tokens, passwords, PII, or raw warehouse query results in any field. " +
  "Workspace, user, MCP client name, and request ID are attached automatically by the server.";

export interface SubmitMcpFeedbackContext {
  workspaceId: string;
  userId?: string;
  clientName?: string | null;
  clientVersion?: string | null;
  requestId?: string | null;
  intent?: string | null;
}

export type SubmitMcpFeedbackResult =
  | {
      ok: true;
      id: string;
      createdAt: string;
      message: string;
    }
  | {
      ok: false;
      error: "authentication_required" | "rate_limited" | "invalid_context";
      retryAfterSeconds?: number;
      message: string;
    };

export interface SubmitMcpFeedbackDeps {
  db?: MakoPgDb;
  now?: () => Date;
}

function stripNul(raw: string): string {
  // Postgres UTF-8 rejects NUL bytes (0x00) in text columns.
  return raw.replace(/\0/g, "");
}

function capString(
  raw: string | null | undefined,
  maxLen: number,
): string | null {
  if (!raw) return null;
  const cleaned = stripNul(raw).trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLen);
}

export async function submitMcpFeedback(
  input: SendFeedbackInput,
  context: SubmitMcpFeedbackContext,
  deps: SubmitMcpFeedbackDeps = {},
): Promise<SubmitMcpFeedbackResult> {
  if (!context.userId) {
    return {
      ok: false,
      error: "authentication_required",
      message: "send_feedback requires a signed-in workspace member.",
    };
  }

  const workspaceUuid = parseEntityId(context.workspaceId)?.uuid;
  const userUuid = parseEntityId(context.userId)?.uuid;
  if (!workspaceUuid || !userUuid) {
    return {
      ok: false,
      error: "invalid_context",
      message: "Invalid workspace or user identifier.",
    };
  }

  const whatTried = capString(input.what_tried, 2000);
  if (!whatTried) {
    return {
      ok: false,
      error: "invalid_context",
      message: "what_tried must not be empty.",
    };
  }

  const db = deps.db ?? getPgDb();
  const now = (deps.now ?? (() => new Date()))();
  const userCutoffIso = new Date(
    now.getTime() - MCP_FEEDBACK_USER_WINDOW_MS,
  ).toISOString();
  const workspaceCutoffIso = new Date(
    now.getTime() - MCP_FEEDBACK_WORKSPACE_WINDOW_MS,
  ).toISOString();

  const clientName = capString(context.clientName, 128);
  const clientVersion = capString(context.clientVersion, 64);
  const requestId = capString(
    context.requestId ?? getRequestContext()?.requestId,
    128,
  );
  const toolName = capString(input.tool_name, 128);
  const errorText = capString(input.error_text, 2000);
  const suggestion = capString(input.suggestion, 1000);
  const intent = sanitizeMcpIntent(input.intent ?? context.intent) ?? null;

  const txResult = await db.transaction(async tx => {
    // Serialize count + insert per workspace across concurrent pods/agents
    // so parallel bursts cannot bypass the 5/min user or 60/hr workspace caps.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('mcp_feedback'), hashtext(${workspaceUuid}))`,
    );

    const [userCountRow] = await tx
      .select({ total: count() })
      .from(mcpFeedback)
      .where(
        and(
          eq(mcpFeedback.userId, userUuid),
          gte(mcpFeedback.createdAt, sql`${userCutoffIso}::timestamptz`),
        ),
      );
    if (Number(userCountRow?.total ?? 0) >= MCP_FEEDBACK_USER_LIMIT_PER_MIN) {
      return {
        ok: false as const,
        error: "rate_limited" as const,
        retryAfterSeconds: 60,
        message: `Rate limit exceeded (${MCP_FEEDBACK_USER_LIMIT_PER_MIN} feedback reports per minute per user).`,
      };
    }

    const [wsCountRow] = await tx
      .select({ total: count() })
      .from(mcpFeedback)
      .where(
        and(
          eq(mcpFeedback.workspaceId, workspaceUuid),
          gte(mcpFeedback.createdAt, sql`${workspaceCutoffIso}::timestamptz`),
        ),
      );
    if (
      Number(wsCountRow?.total ?? 0) >= MCP_FEEDBACK_WORKSPACE_LIMIT_PER_HOUR
    ) {
      return {
        ok: false as const,
        error: "rate_limited" as const,
        retryAfterSeconds: 3600,
        message: `Rate limit exceeded (${MCP_FEEDBACK_WORKSPACE_LIMIT_PER_HOUR} feedback reports per hour per workspace).`,
      };
    }

    const [inserted] = await tx
      .insert(mcpFeedback)
      .values({
        workspaceId: workspaceUuid,
        userId: userUuid,
        category: input.category,
        toolName,
        whatTried,
        errorText,
        suggestion,
        intent,
        clientName,
        clientVersion,
        requestId,
      })
      .returning({
        id: mcpFeedback.id,
        createdAt: mcpFeedback.createdAt,
      });

    return { ok: true as const, inserted };
  });

  if (!txResult.ok) {
    return txResult;
  }

  const { inserted } = txResult;

  logger.info("MCP feedback submitted", {
    feedbackId: inserted.id,
    workspaceId: context.workspaceId,
    userId: context.userId,
    category: input.category,
    toolName: toolName ?? undefined,
    clientName: clientName ?? undefined,
  });

  return {
    ok: true,
    id: inserted.id,
    createdAt: inserted.createdAt.toISOString(),
    message: "Feedback recorded. Thank you!",
  };
}
