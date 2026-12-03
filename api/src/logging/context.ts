import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { getLogger, withContext } from "@logtape/logtape";
import type { Context, Next } from "hono";
import { routePath } from "hono/route";

/**
 * A URL as it may be logged. A workflow's webhook URL ends in its secret
 * (routes/workflows.ts): the log keeps the workflow and drops the secret.
 */
function withoutSecrets(url: string): string {
  return url.replace(/(\/api\/workflows\/hooks\/[^/]+\/[^/]+\/)[^/?#]+/, "$1…");
}

/**
 * Request context that gets attached to all logs within a request
 */
export interface RequestContext {
  /** Trace ID from distributed tracing headers (X-Cloud-Trace-Context, X-Trace-Id, etc.) */
  traceId?: string;
  /** Span ID for distributed tracing */
  spanId?: string;
  /** Request ID (generated or from header) */
  requestId: string;
  /** User ID if authenticated */
  userId?: string;
  /**
   * The deployed workflow a request runs for, as its workflow pass names it
   * (workflows/pass.ts): it acts as itself, not as the person who deployed
   * it (access/connection-writes.ts).
   */
  workflow?: string;
  /**
   * The deployed workflow worker's key, without a pass: it writes as no
   * one, not as the person who deployed it.
   */
  workflowWorker?: boolean;
  /**
   * The run and step a workflow pass names (workflows/pass.ts), with
   * `workflow`: what a model call's cost is counted against, and the run a
   * write is recorded under.
   */
  workflowRun?: { runId: string; step?: string };
  /**
   * Mako's own work, not a person's or a workflow's: an Inngest function (a
   * sync, a flow run, dbt), a flow writing its own destination. Its writes
   * are not checked against writers lists (access/connection-writes.ts).
   */
  system?: boolean;
  /** Workspace ID if in workspace context */
  workspaceId?: string;
  /** HTTP method */
  method: string;
  /** Request path */
  path: string;
  /** Request start time */
  startTime: number;
  /** Accumulated high-cardinality fields emitted on the canonical wide event */
  wideEvent?: Record<string, unknown>;
}

/**
 * Options for HTTP logging middleware
 */
export interface HttpLoggingOptions {
  /**
   * Routes to skip logging for successful (2xx/3xx) requests in development.
   * Errors (4xx/5xx) and slow requests are always logged.
   * @example ["/api/inngest", "/health"]
   */
  skipSuccessInDev?: string[];

  /**
   * Threshold in milliseconds for slow request logging.
   * Requests exceeding this duration are always logged, even for skipped routes.
   * @default 1000 (1 second)
   */
  slowRequestThresholdMs?: number;
}

/**
 * Detects if running in production mode
 */
function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

/**
 * Storage for request context (used by LogTape's contextLocalStorage)
 */
export const requestContextStorage = new AsyncLocalStorage<RequestContext>();

/**
 * Extracts trace ID from distributed tracing headers
 * Supports:
 * - W3C Trace Context (`traceparent`: `00-<traceId>-<spanId>-<flags>`)
 * - GCP (`X-Cloud-Trace-Context`: `TRACE_ID/SPAN_ID;o=TRACE_TRUE`)
 * - Custom (`X-Trace-Id`)
 * Falls back to generating a 32-hex trace ID so every wide event is traceable.
 */
function parseTraceContext(
  traceparentHeader: string | undefined,
  cloudTraceHeader: string | undefined,
  traceIdHeader: string | undefined,
): { traceId: string; spanId?: string } {
  // 1. W3C traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
  if (traceparentHeader) {
    const parts = traceparentHeader.trim().split("-");
    if (parts.length >= 3 && parts[1] && parts[2]) {
      return { traceId: parts[1], spanId: parts[2] };
    }
  }

  // 2. X-Cloud-Trace-Context (GCP format)
  if (cloudTraceHeader) {
    const parts = cloudTraceHeader.split("/");
    const traceId = parts[0];
    let spanId: string | undefined;
    if (parts[1]) {
      const spanParts = parts[1].split(";");
      spanId = spanParts[0];
    }
    if (traceId) {
      return { traceId, spanId };
    }
  }

  // 3. X-Trace-Id (common header)
  if (traceIdHeader) {
    return { traceId: traceIdHeader };
  }

  // 4. Generate a W3C-compatible 128-bit hex trace ID
  return { traceId: randomBytes(16).toString("hex") };
}

/**
 * Generates a random request ID
 */
function generateRequestId(): string {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 11)}`;
}

/**
 * Checks if a path should skip logging for successful requests
 */
function shouldSkipLogging(
  path: string,
  status: number,
  duration: number,
  options: HttpLoggingOptions,
): boolean {
  const slowThreshold = options.slowRequestThresholdMs ?? 1000;

  // Always log errors (4xx/5xx)
  if (status >= 400) {
    return false;
  }

  // Always log slow requests
  if (duration >= slowThreshold) {
    return false;
  }

  // In production, log everything
  if (isProduction()) {
    return false;
  }

  // In development, skip specified routes for successful fast requests
  const skipRoutes = options.skipSuccessInDev || [];
  return skipRoutes.some(route => path.startsWith(route));
}

/**
 * Hono middleware that sets up request context for logging.
 *
 * Uses the "canonical log line" approach: emits a single, comprehensive log
 * at request completion instead of separate start/end logs.
 *
 * Features:
 * - Single log per request with format: "METHOD /path STATUS DURATIONms"
 * - Automatic trace correlation (X-Cloud-Trace-Context, X-Trace-Id)
 * - Request ID generation/tracking
 * - User/Workspace context enrichment
 * - Environment-aware filtering for noisy routes in development
 *
 * @param options - Configuration options for logging behavior
 */
export function loggingMiddleware(options: HttpLoggingOptions = {}) {
  // Logger is created lazily on first request to ensure it's created
  // after LogTape has been configured (initialization starts automatically
  // when the logging module is imported)
  let logger: ReturnType<typeof getLogger> | null = null;

  const getHttpLogger = () => {
    if (!logger) {
      logger = getLogger(["http"]);
    }
    return logger;
  };

  return async (c: Context, next: Next) => {
    const startTime = Date.now();

    // Parse trace context from distributed tracing headers
    const { traceId, spanId } = parseTraceContext(
      c.req.header("traceparent"),
      c.req.header("x-cloud-trace-context"),
      c.req.header("x-trace-id"),
    );

    // Get or generate request ID
    const requestId = c.req.header("x-request-id") || generateRequestId();

    // Build initial request context
    const context: RequestContext = {
      traceId,
      spanId,
      requestId,
      method: c.req.method,
      path: withoutSecrets(c.req.path),
      startTime,
      wideEvent: {},
    };

    // Set response headers for request & trace correlation
    c.header("x-request-id", requestId);
    c.header("x-trace-id", traceId);

    // Run the request within the logging context
    // IMPORTANT: Pass the same context object reference to both withContext and
    // requestContextStorage so that enrichContextWithUser/enrichContextWithWorkspace/
    // addWideEventFields mutations are visible to LogTape's implicit context
    return withContext(
      context as unknown as Record<string, unknown>,
      async () => {
        // Store context for other middleware to enrich (same object reference)
        requestContextStorage.enterWith(context);

        const buildWideEventBase = (duration: number, status?: number) => {
          let matchedRoute: string | undefined;
          try {
            matchedRoute = routePath(c);
          } catch {
            matchedRoute = undefined;
          }
          const remoteIp =
            c.req.header("cf-connecting-ip") ||
            c.req.header("x-forwarded-for");
          const userAgent = c.req.header("user-agent");
          const contentLength = c.res.headers.get("content-length");
          const responseBytes =
            contentLength && !Number.isNaN(Number(contentLength))
              ? Number(contentLength)
              : undefined;
          const statusClass =
            status !== undefined ? `${Math.floor(status / 100)}xx` : undefined;
          const outcome =
            status === undefined
              ? "error"
              : status >= 500
                ? "server_error"
                : status >= 400
                  ? "client_error"
                  : "ok";

          return {
            ...(context.wideEvent || {}),
            event_type: "http.request",
            outcome,
            request_id: requestId,
            requestId,
            trace_id: traceId,
            traceId,
            span_id: spanId,
            spanId,
            user_id: context.userId,
            userId: context.userId,
            workspace_id: context.workspaceId,
            workspaceId: context.workspaceId,
            workflow: context.workflow,
            workflow_run_id: context.workflowRun?.runId,
            workflow_step: context.workflowRun?.step,
            workflow_worker: context.workflowWorker,
            system: context.system,
            http_method: context.method,
            http_path: context.path,
            http_route: matchedRoute || context.path,
            http_status: status,
            http_status_class: statusClass,
            remote_ip: remoteIp,
            user_agent: userAgent,
            response_bytes: responseBytes,
            duration_ms: duration,
            duration,
            httpRequest: {
              requestMethod: context.method,
              requestUrl: withoutSecrets(c.req.url),
              ...(status !== undefined ? { status } : {}),
              userAgent,
              remoteIp,
            },
          };
        };

        try {
          await next();

          const duration = Date.now() - startTime;
          const status = c.res.status;
          const { method, path } = context;
          const slowThreshold = options.slowRequestThresholdMs ?? 1000;

          // Skip logging for noisy routes in dev (successful fast requests only)
          if (shouldSkipLogging(path, status, duration, options)) {
            return;
          }

          // Canonical wide event: "METHOD /path STATUS DURATIONms"
          // Add [SLOW] tag for requests exceeding threshold
          const isSlow = duration >= slowThreshold;
          const slowTag = isSlow ? " [SLOW]" : "";
          const logLevel =
            status >= 500
              ? "error"
              : status >= 400
                ? "warn"
                : isSlow
                  ? "warn"
                  : "info";

          getHttpLogger()[logLevel](
            `${method} ${path} ${status} ${duration}ms${slowTag}`,
            {
              ...buildWideEventBase(duration, status),
              slow: isSlow || undefined,
            },
          );
        } catch (error) {
          const duration = Date.now() - startTime;
          const { method, path } = context;
          recordWideEventError(error);

          // Always log errors with full wide-event context
          getHttpLogger().error(`${method} ${path} ERROR ${duration}ms`, {
            ...buildWideEventBase(duration),
            error,
          });

          throw error;
        }
      },
    );
  };
}

/**
 * Updates the current request context with user information
 * Call this after authentication middleware has identified the user
 */
export function enrichContextWithUser(userId: string): void {
  const context = requestContextStorage.getStore();
  if (context) {
    context.userId = userId;
  }
}

/**
 * Updates the current request context with workspace information
 * Call this after workspace middleware has identified the workspace
 */
export function enrichContextWithWorkflow(workflow: string): void {
  const context = requestContextStorage.getStore();
  if (context) context.workflow = workflow;
}

export function enrichContextWithWorkflowRun(
  runId: string,
  step?: string,
): void {
  const context = requestContextStorage.getStore();
  if (context) context.workflowRun = { runId, ...(step ? { step } : {}) };
}

export function enrichContextWithWorkflowWorker(): void {
  const context = requestContextStorage.getStore();
  if (context) context.workflowWorker = true;
}

export function enrichContextWithWorkspace(workspaceId: string): void {
  const context = requestContextStorage.getStore();
  if (context) {
    context.workspaceId = workspaceId;
  }
}

/**
 * Attach arbitrary high-cardinality attributes to the current request's
 * canonical wide event (emitted once at request completion).
 */
export function addWideEventFields(fields: Record<string, unknown>): void {
  const context = requestContextStorage.getStore();
  if (!context) return;
  if (!context.wideEvent) {
    context.wideEvent = {};
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      context.wideEvent[key] = value;
    }
  }
}

/**
 * Increment a numeric counter on the current request's canonical wide event
 * (e.g. `db_queries`, `db_duration_ms`, `ai_tokens_total`, `tool_calls`).
 */
export function incrementWideEventCounter(key: string, delta = 1): void {
  const context = requestContextStorage.getStore();
  if (!context) return;
  if (!context.wideEvent) {
    context.wideEvent = {};
  }
  const current = context.wideEvent[key];
  context.wideEvent[key] =
    typeof current === "number" ? current + delta : delta;
}

/**
 * Record structured error metadata onto the current request's wide event.
 * Useful in Hono `app.onError` handlers that convert thrown errors into JSON responses.
 */
export function recordWideEventError(error: unknown, code?: string): void {
  const fields: Record<string, unknown> = {};
  if (error instanceof Error) {
    fields.error_name = error.name;
    fields.error_message = error.message;
    const errCode =
      code ?? (error as Error & { code?: string | number }).code;
    if (errCode !== undefined) {
      fields.error_code = String(errCode);
    }
  } else if (typeof error === "string") {
    fields.error_name = "Error";
    fields.error_message = error;
    if (code) fields.error_code = code;
  } else if (error && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    if (typeof obj.name === "string") fields.error_name = obj.name;
    if (typeof obj.message === "string") fields.error_message = obj.message;
    const errCode = code ?? obj.code;
    if (errCode !== undefined) fields.error_code = String(errCode);
  }
  if (Object.keys(fields).length > 0) {
    addWideEventFields(fields);
  }
}

/**
 * Gets the current request context
 */
export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore();
}
