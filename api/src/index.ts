import { OpenAPIHono } from "@hono/zod-openapi";
import { serve } from "@hono/node-server";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { spaCspMiddleware } from "./middleware/csp";
import { serve as serveInngest } from "inngest/hono";
import { Scalar } from "@scalar/hono-api-reference";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import type { Context } from "hono";
import { connectDatabase } from "./database/schema";
import { closePgConnections } from "./database/pg/client";
import { ensureFlowExecutionTtlIndex } from "./database/flow-execution-retention";
import {
  injectOgTags,
  ogTagsForPath,
  publicOrigin,
} from "./services/share-og.service";
import { registerApiRoutes } from "./routes/register-routes";
import { edgeOriginMiddleware } from "./middleware/edge-origin";
import { appsHostGate } from "./middleware/apps-host-gate";
import { apiRateLimitMiddleware } from "./middleware/rate-limit";
import { mcpOAuthWellKnownRoutes } from "./routes/mcp-oauth.routes";
import { getOpenApiDocument } from "./openapi";
import type { AuthEnv } from "./openapi/core";
import { databaseRegistry } from "./databases/registry";
import { BigQueryDatabaseDriver } from "./databases/drivers/bigquery/driver";
import { MongoDatabaseDriver } from "./databases/drivers/mongodb/driver";
import { PostgreSQLDatabaseDriver } from "./databases/drivers/postgresql/driver";
import { CloudSQLPostgresDatabaseDriver } from "./databases/drivers/cloudsql-postgres/driver";
import { CloudflareD1DatabaseDriver } from "./databases/drivers/cloudflare-d1/driver";
import { CloudflareKVDatabaseDriver } from "./databases/drivers/cloudflare-kv/driver";
import { ClickHouseDatabaseDriver } from "./databases/drivers/clickhouse/driver";
import { MySQLDatabaseDriver } from "./databases/drivers/mysql/driver";
import { RedshiftDatabaseDriver } from "./databases/drivers/redshift/driver";
import { TrinoDatabaseDriver } from "./databases/drivers/trino/driver";
import { DuckDBIcebergDatabaseDriver } from "./databases/drivers/duckdb-iceberg/driver";
import { getFunctions, inngest, logInngestStatus } from "./inngest";
import mongoose from "mongoose";
import { databaseConnectionService } from "./services/database-connection.service";
import { sshTunnelManager } from "./services/ssh-tunnel.service";
import { loggers, loggingMiddleware, recordWideEventError } from "./logging";
import { asSystem } from "./access/connection-writes";
import { checkPubSubBackendHealth } from "./services/pubsub.service";
import { warmPricingCache } from "./services/gateway-pricing.service";
import { scheduleThumbnailBackfillOnBoot } from "./apps/thumbnail-warm-boot";
import {
  repoWarmEnabled,
  repoWarmReady,
  startRepoWarmOnBoot,
} from "./apps/cloud-repo/warm-boot";
import { warmCatalog } from "./services/model-catalog.service";
import { discoverSystemSkills } from "./agent-lib/skills/system-skills";

import { getCdcEventStoreConfig } from "./sync-cdc/event-store";
import {
  initLangfuseTracing,
  shutdownLangfuse,
} from "./observability/langfuse";
import { shutdownActiveDbtRuns } from "./dbt/dbt-run.service";
import { assertDevLoginSafeAtBoot } from "./auth/dev-login";
import { initAppBindingParquetWriteOptions } from "./utils/parquet-compression";
import { initParquetRowLimits } from "./utils/parquet-row-limit";
import { attachAppsTerminalWs } from "./apps/terminal-ws";
import { attachAppsSandboxPreviewWs } from "./routes/apps-sandbox-preview";
import { e2bStartupInfo } from "./apps/sandbox/e2b-domain";
import {
  isGkeWorkerConfigured,
  rollWorkersToRuntimeImage,
} from "./workflows/kube";

// Resolve the root‐level .env file regardless of the runtime working directory
const envPath = path.resolve(__dirname, "../../.env");

if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath, quiet: true });
}

// Initialize Langfuse tracing AFTER env vars are loaded but before the server
// handles any request. Registers the OpenTelemetry provider that the Vercel AI
// SDK emits GenAI spans into. No-op when Langfuse keys are absent.
initLangfuseTracing();

// Logger - LogTape initialization starts automatically when the logging module
// is imported. By the time request handlers execute, initialization will be complete.
const logger = loggers.app();

const REQUIRED_SYSTEM_SKILLS = [
  "dialect-postgresql",
  "dialect-bigquery",
  "dialect-clickhouse",
  "dialect-mysql",
  "dialect-sqlite",
  "mongodb-queries",
  "flows",
];

const app = new OpenAPIHono<AuthEnv>();

const isProduction = process.env.NODE_ENV === "production";

// App hosts (`<appId>.<apps domain>`) serve one app's files and nothing else.
// First, so its header rewrite runs after every other middleware's.
app.use("*", appsHostGate);

// Security headers. CSP is not set by secureHeaders: the SPA's HTML gets a
// REPORT-ONLY baseline from spaCspMiddleware (middleware/csp.ts) because the
// app loads GTM, Google Fonts and Monaco and renders blob/srcdoc iframes, so
// an enforced policy must be tuned from the reports first
// (CONTENT_SECURITY_POLICY_MODE=enforce once it is). COOP/CORP/COEP are
// disabled to avoid breaking OAuth popups and cross-origin asset loads.
app.use("*", spaCspMiddleware);
app.use(
  "*",
  secureHeaders({
    contentSecurityPolicy: undefined,
    xFrameOptions: "SAMEORIGIN",
    xContentTypeOptions: "nosniff",
    referrerPolicy: "strict-origin-when-cross-origin",
    strictTransportSecurity: isProduction
      ? "max-age=31536000; includeSubDomains"
      : false,
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: false,
    crossOriginEmbedderPolicy: false,
  }),
);

// CORS middleware. Never fall back to a wildcard origin: combined with
// `credentials: true` that is both rejected by browsers and a footgun if the
// fallback ever changed to reflect the request origin. Require an explicit
// client origin instead.
const clientOrigin = process.env.CLIENT_URL || "http://localhost:5173";
if (!process.env.CLIENT_URL) {
  logger.warn(
    "CLIENT_URL is not set; defaulting CORS origin to http://localhost:5173. Set CLIENT_URL explicitly in non-local environments.",
  );
}
app.use(
  "*",
  cors({
    origin: clientOrigin,
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  }),
);

// Compress API responses, including streaming export responses.
app.use("*", compress());

// Logging middleware - must be before other middleware to capture all requests
// Skip logging for noisy routes (Inngest polling, health checks) in development
app.use(
  "*",
  loggingMiddleware({
    skipSuccessInDev: ["/api/inngest", "/health"],
  }),
);

// Edge check, then the per-caller budget — before any route does work.
app.use("*", edgeOriginMiddleware);
app.use("*", apiRateLimitMiddleware);

// Global JSON error handler – ensures errors are returned as JSON
app.onError((err, c) => {
  recordWideEventError(err);
  // Hono's own exceptions carry their status (the JSON validator throws a 400
  // "Malformed JSON in request body", for one). A client mistake is not a
  // server failure: answer with that status and log it as a warning, so the
  // error log stays a list of things that are actually broken here.
  if (err instanceof HTTPException) {
    logger.warn("Rejected API request", {
      status: err.status,
      error: err.message,
      path: c.req.path,
      method: c.req.method,
    });
    return c.json({ success: false, error: err.message }, err.status);
  }
  logger.error("Unhandled API error", {
    error: err,
    path: c.req.path,
    method: c.req.method,
  });
  const message = err instanceof Error ? err.message : "Internal Server Error";
  return c.json({ success: false, error: message }, 500);
});

// Not found handler for unknown routes
app.notFound(c => c.json({ success: false, error: "Not Found" }, 404));

// Health check
app.get("/health", c => {
  return c.json({ status: "ok", timestamp: new Date().toISOString() });
});

// Startup check (Cloud Run startup probe): 503 while the boot repo warm
// clones the 5 hottest repos, capped at 90 s from the warm's start
// (apps/cloud-repo/warm-boot.ts). `/health` stays the
// plain liveness answer.
app.get("/health/ready", c => {
  if (!repoWarmReady()) {
    return c.json({ status: "warming" }, 503);
  }
  return c.json({ status: "ready" });
});

// OAuth discovery for the Mako MCP endpoint (RFC 9728 + RFC 8414). Root-level
// well-known documents, so registered here rather than in register-routes.ts.
app.route("/", mcpOAuthWellKnownRoutes);

// Frontend build version - public, used by long-lived clients (especially the
// desktop app) to detect that their loaded bundle is stale and prompt a
// reload. The build ID is emitted into public/version.json by the Vite build
// (git SHA in CI), so it is always in sync with the bundle shipped in this
// image. Falls back to "dev" locally where no version.json exists.
let cachedBuildId: string | null = null;
function getFrontendBuildId(): string {
  if (cachedBuildId === null) {
    try {
      const versionPath = path.join(process.cwd(), "public", "version.json");
      const parsed = JSON.parse(fs.readFileSync(versionPath, "utf8")) as {
        buildId?: unknown;
      };
      cachedBuildId =
        typeof parsed.buildId === "string" && parsed.buildId
          ? parsed.buildId
          : "dev";
    } catch {
      cachedBuildId = "dev";
    }
  }
  return cachedBuildId;
}

app.get("/api/version", c => {
  // no-store: this endpoint exists to detect new deploys, so neither the
  // browser nor any CDN in front may ever serve a cached response.
  c.header("Cache-Control", "no-store");
  return c.json({ buildId: getFrontendBuildId() });
});

// API routes — single source of truth for the documented REST surface.
// Shared with the OpenAPI generator so docs can never drift from the server.
registerApiRoutes(app);

// Register database drivers
databaseRegistry.register(new BigQueryDatabaseDriver());
databaseRegistry.register(new MongoDatabaseDriver());
databaseRegistry.register(new PostgreSQLDatabaseDriver());
databaseRegistry.register(new MySQLDatabaseDriver());
// Stateful drivers (pools, connectors, running-query maps) are shared with
// databaseConnectionService, which resolves them through the same registry
// slot — getOrRegister keeps it to one instance whichever side runs first.
databaseRegistry.getOrRegister(
  "cloudsql-postgres",
  () => new CloudSQLPostgresDatabaseDriver(),
);
databaseRegistry.getOrRegister(
  "cloudflare-d1",
  () => new CloudflareD1DatabaseDriver(),
);
databaseRegistry.getOrRegister(
  "cloudflare-kv",
  () => new CloudflareKVDatabaseDriver(),
);
databaseRegistry.register(new ClickHouseDatabaseDriver());
databaseRegistry.register(new RedshiftDatabaseDriver());
databaseRegistry.register(new TrinoDatabaseDriver());
databaseRegistry.getOrRegister(
  "duckdb-iceberg",
  () => new DuckDBIcebergDatabaseDriver(),
);

// OpenAPI specification (machine-readable) and interactive reference UI.
// Both are public so agents and external clients can discover the API surface.
app.get("/api/openapi.json", c => c.json(getOpenApiDocument()));
app.get(
  "/api/reference",
  Scalar({
    url: "/api/openapi.json",
    pageTitle: "Mako API Reference",
    theme: "purple",
  }),
);

// Inngest endpoint. Its functions (syncs, flows, dbt, CDC) are Mako's own
// work: their writes are not a person's (access/connection-writes.ts). A
// scheduled console still writes as its owner, named by the function.
app.on(
  ["GET", "PUT", "POST"],
  "/api/inngest",
  (_c, next) => asSystem(next),
  serveInngest({
    client: inngest,
    functions: getFunctions(),
  }),
);

// Serve static files (frontend) - middleware for non-API routes
app.use("*", async (c, next) => {
  const requestPath = c.req.path;

  // Skip API routes, health check, and well-known documents - let them
  // continue to their handlers. /.well-known/* must never fall through to
  // the SPA: a 200 text/html "discovery document" breaks OAuth/MCP clients,
  // which treat it as found and fail to parse instead of trying the next
  // well-known variant. Unregistered ones must 404.
  if (
    requestPath.startsWith("/api/") ||
    requestPath.startsWith("/.well-known/") ||
    requestPath === "/health" ||
    requestPath === "/health/ready"
  ) {
    await next();
    return;
  }

  // Try to serve static file
  const publicPath = path.join(process.cwd(), "public");
  const filePath = path.join(publicPath, requestPath);

  // If path doesn't have extension, try adding .html or serve index.html
  if (!path.extname(filePath)) {
    const indexPath = path.join(publicPath, "index.html");
    if (fs.existsSync(indexPath)) {
      const content = fs.readFileSync(indexPath, "utf8");
      // index.html must always be revalidated so a reload after a deploy
      // picks up the new bundle (stale-client detection depends on this).
      c.header("Cache-Control", "no-cache");
      return c.html(await withShareLinkPreview(c, requestPath, content));
    }
  }

  // Try to serve the actual file
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath);
    const contentType = getContentType(ext);
    const content = fs.readFileSync(filePath);
    // Vite assets are content-hashed, so they can be cached forever; anything
    // else (index.html handled above) gets revalidation.
    const cacheControl = requestPath.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache";
    return c.body(content, {
      headers: { "Content-Type": contentType, "Cache-Control": cacheControl },
    });
  }

  // Fallback to index.html for SPA routing
  const indexPath = path.join(publicPath, "index.html");
  if (fs.existsSync(indexPath)) {
    const content = fs.readFileSync(indexPath, "utf8");
    c.header("Cache-Control", "no-cache");
    return c.html(content);
  }

  return c.text("Frontend not found", 404);
});

/**
 * Link previews (share-og.service): a public share's HTML, and an in-app
 * app link's (`/view/<workspace>/<app>`), carry Open Graph tags —
 * link-preview crawlers do not run the SPA, and are never signed in. Only
 * the head changes; any failure serves the page untouched.
 */
async function withShareLinkPreview(
  c: Context,
  requestPath: string,
  html: string,
): Promise<string> {
  try {
    const tags = await ogTagsForPath(
      requestPath,
      publicOrigin(c.req.url, c.req.header("x-forwarded-proto")),
    );
    return tags ? injectOgTags(html, tags) : html;
  } catch {
    return html;
  }
}

function getContentType(ext: string): string {
  const types: Record<string, string> = {
    ".html": "text/html",
    ".js": "application/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
  };
  return types[ext] || "application/octet-stream";
}

const port = parseInt(process.env.WEB_API_PORT || process.env.PORT || "8080");

/**
 * Main entry point - starts the server
 * Note: Logging is auto-initialized via top-level await in the logging module,
 * so all loggers created at module level are already configured
 */
async function main(): Promise<void> {
  if (fs.existsSync(envPath)) {
    logger.info("Loaded environment variables", { path: envPath });
  } else {
    logger.warn(
      "No .env file found, environment variables must be set another way",
      { path: envPath },
    );
  }

  // Refuse to start if the local-development login bypass is configured in a
  // production environment. A misconfiguration here must be a loud crash, not
  // a silently weakened login path.
  assertDevLoginSafeAtBoot();

  // A typo in PARQUET_COMPRESSION / PARQUET_ZSTD_LEVEL stops the boot here,
  // so the revision never serves, instead of failing app binding builds.
  initAppBindingParquetWriteOptions();
  // Same for PARQUET_ROW_LIMIT / PARQUET_MAX_ROW_LIMIT.
  initParquetRowLimits();

  const systemSkillRegistry = discoverSystemSkills();
  const missingSystemSkills = REQUIRED_SYSTEM_SKILLS.filter(
    name => !systemSkillRegistry.skills.has(name),
  );
  if (missingSystemSkills.length > 0) {
    throw new Error(
      `Missing required system skills: ${missingSystemSkills.join(", ")}. ` +
        "Ensure api/src/agent-skills/**/*.md is bundled into dist (api/scripts/copy-build-assets.mjs).",
    );
  }
  logger.info("System skills discovered", {
    count: systemSkillRegistry.skills.size,
    skillsDir: systemSkillRegistry.skillsDir,
  });

  // Connect to MongoDB
  try {
    await connectDatabase();
  } catch (error) {
    logger.error("Failed to connect to database", { error });
    throw error;
  }

  // Run-history TTL: apply a changed FLOW_EXECUTION_RETENTION_DAYS to the
  // existing index (autoIndex cannot change a TTL; this collMods it).
  if (mongoose.connection.db) {
    ensureFlowExecutionTtlIndex(mongoose.connection.db)
      .then(result => {
        if (result.action !== "unchanged") {
          logger.info("flow_executions TTL index reconciled", { ...result });
        }
      })
      .catch(err => {
        logger.warn("Could not reconcile the flow_executions TTL index", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  // Clone the hot workspaces' repos before the startup probe passes, so a
  // new instance's first apps request is not a 12 s clone (2026-11-16).
  if (repoWarmEnabled()) void startRepoWarmOnBoot();

  // Log Inngest configuration status (after logging is initialized)
  logInngestStatus();

  // Log server startup info
  const cdcEventStore = getCdcEventStoreConfig();
  logger.info("Server starting", {
    port,
    environment: process.env.NODE_ENV || "development",
    cdcEventStore,
    endpoints: {
      api: "/api/*",
      inngest: "/api/inngest",
      health: "/health",
    },
  });

  // Which E2B region app boxes live in. The SDK reads E2B_DOMAIN itself; a
  // malformed value throws here, so a bad deploy fails at boot.
  logger.info("E2B sandboxes", e2bStartupInfo());

  const server = serve({
    fetch: app.fetch,
    port,
  });
  httpServer = server;
  // Hono handles ordinary HTTP; a WebSocket upgrade has to be caught on the
  // raw server. This one carries the Apps interactive terminal — bytes
  // between a browser and a PTY in the sandbox. Nothing of the tenant's runs
  // here; the API only moves them.
  attachAppsTerminalWs(server);
  attachAppsSandboxPreviewWs(server);

  if (!process.env.AI_GATEWAY_API_KEY) {
    logger.error(
      "AI_GATEWAY_API_KEY is not set. AI features will not work. " +
        "Generate a key at: Vercel Dashboard > AI Gateway settings.",
    );
  }

  // Redis pub/sub health (resumable chat streams + workspace realtime).
  // Logs an ERROR when REDIS_URL is set but the backend is unusable
  // (connectivity, auth, or provider quota) so the degradation is visible
  // from boot instead of hiding behind per-turn warnings.
  checkPubSubBackendHealth().catch(err => {
    logger.warn("Pub/sub health check failed to run", {
      error: err instanceof Error ? err.message : String(err),
    });
  });

  // Fill the shared store with any missing card / link-preview variants so
  // a crawler's first hit on a fresh instance is a store read, not a clone.
  scheduleThumbnailBackfillOnBoot();

  warmPricingCache().catch(err => {
    logger.warn("Startup pricing cache warm failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  });

  // A new API may name a new workflows runtime image: move the workers.
  if (isGkeWorkerConfigured()) {
    rollWorkersToRuntimeImage()
      .then(moved => {
        if (moved.length > 0) {
          logger.info("Moved workflow workers to the runtime image", {
            count: moved.length,
          });
        }
      })
      .catch(err => {
        logger.warn("Could not move workflow workers to the runtime image", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  warmCatalog().catch(err => {
    logger.warn("Startup model catalog warm failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

let isShuttingDown = false;
let httpServer: ReturnType<typeof serve> | null = null;

function terminateProcess(signal: NodeJS.Signals, exitCode: number): void {
  process.exitCode = exitCode;
  process.removeAllListeners("SIGTERM");
  process.removeAllListeners("SIGINT");
  process.removeAllListeners("uncaughtException");
  process.removeAllListeners("unhandledRejection");
  process.kill(process.pid, signal);
}

// Start the application
main().catch(error => {
  // Use console.error here since logging might not be initialized
  console.error("Fatal error during startup:", error);
  void gracefulShutdown("SIGTERM", 1);
});

// Graceful shutdown handling
process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));

// Process-level safety nets: log and keep server responsive
process.on("unhandledRejection", reason => {
  logger.error("Unhandled Promise Rejection", { reason });
});

process.on("uncaughtException", err => {
  logger.error("Uncaught Exception", { error: err });
  void gracefulShutdown("SIGTERM", 1);
});

async function gracefulShutdown(
  signal: NodeJS.Signals,
  forcedExitCode?: number,
): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info("Graceful shutdown initiated", { signal });

  let exitCode = forcedExitCode ?? 0;
  try {
    // Stop accepting new HTTP requests and drain in-flight handlers (e.g.
    // Inngest webhooks) before closing MongoDB/Postgres so active requests
    // don't fail with MongoNotConnectedError during rolling deploys.
    if (httpServer) {
      logger.info("Draining HTTP server before closing database connections");
      const srv = httpServer;
      httpServer = null;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          logger.warn(
            "HTTP server drain timeout reached (25s), proceeding with shutdown",
          );
          resolve();
        }, 25_000);
        timer.unref?.();
        srv.close(() => {
          clearTimeout(timer);
          resolve();
        });
        if (
          "closeIdleConnections" in srv &&
          typeof srv.closeIdleConnections === "function"
        ) {
          srv.closeIdleConnections();
        }
      });
      logger.info("HTTP server drained");
    }

    // Abort any in-flight dbt subprocesses and release their project lane
    // locks while Mongo/Postgres pools are still open, so queued runs don't
    // stall for the 60-minute sweeper timeout during rollouts.
    await shutdownActiveDbtRuns(signal, { crashed: Boolean(forcedExitCode) });

    // Flush buffered Langfuse spans before the process exits
    logger.info("Flushing Langfuse traces");
    await shutdownLangfuse();

    // Close SSH tunnels
    logger.info("Closing SSH tunnels");
    await sshTunnelManager.closeAll();

    // Close unified MongoDB connection pool
    logger.info("Closing MongoDB connection pool");
    await databaseConnectionService.closeAllConnections();
    logger.info("MongoDB connection pool closed");

    // Close mongoose connection if open
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.close();
      logger.info("Mongoose connection closed");
    }

    // Close platform Postgres connections if opened
    await closePgConnections();
  } catch (error) {
    logger.error("Error during graceful shutdown", { error });
    exitCode = 1;
  } finally {
    logger.info("Graceful shutdown complete");
    terminateProcess(signal, exitCode);
  }
}
