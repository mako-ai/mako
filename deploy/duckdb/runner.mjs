/**
 * Minimal in-pod HTTP runner for Kubernetes gVisor DuckDB Iceberg workers
 * (`DUCKDB_QUERY_PROVIDER=k8s`).
 *
 * Runs as UID 1000 inside a gVisor pod with `readOnlyRootFilesystem: true`,
 * `allowPrivilegeEscalation: false`, `capabilities: { drop: ["ALL"] }`, and
 * `/tmp` mounted as an `emptyDir` for DuckDB spilling.
 *
 * Endpoints:
 *   GET  /health -> 200 { ok: true } (unauthenticated kubelet probe)
 *   GET  /ping   -> 200 { ok: true, activeQueries } (authenticated liveness)
 *   POST /query  -> 200 { success, data, fields, rowCount, truncated } | { success: false, error }
 *   POST /cancel -> 200 { success, error? }
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";

const PORT = Number(process.env.DUCKDB_WORKER_PORT || 8091);
const AUTH_TOKEN = process.env.MAKO_DUCKDB_TOKEN?.trim() || "";
const EXTENSION_DIR =
  process.env.DUCKDB_EXTENSION_DIRECTORY?.trim() || "/opt/duckdb/extensions";
const DEFAULT_MEMORY_LIMIT_MB = Number(
  process.env.DUCKDB_MEMORY_LIMIT_MB || 2048,
);
const DEFAULT_THREADS = Number(process.env.DUCKDB_THREADS || 2);
const IDLE_TTL_MS = Number(process.env.DUCKDB_IDLE_TTL_MS || 0);
const MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_MAX_ROWS = 10_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;
const REQUIRED_EXTENSIONS = ["httpfs", "iceberg"];

/** Active query handles keyed by executionId for POST /cancel. */
const activeQueries = new Map();
let lastActivityAt = Date.now();

function authorized(req) {
  if (!AUTH_TOKEN) return false;
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(AUTH_TOKEN, "utf8");
  if (supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { status: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { status: 400 });
  }
}

function escapeLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function executeQuery({
  executionId,
  bootstrapSql,
  sql,
  maxRows,
  timeoutMs,
  memoryLimitMb,
}) {
  lastActivityAt = Date.now();
  const effectiveMaxRows =
    Number.isFinite(maxRows) && maxRows > 0
      ? Math.floor(maxRows)
      : DEFAULT_MAX_ROWS;
  const effectiveTimeoutMs = Math.min(
    Math.max(
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.floor(timeoutMs)
        : DEFAULT_TIMEOUT_MS,
      100,
    ),
    MAX_TIMEOUT_MS,
  );
  const effectiveMemMb =
    Number.isFinite(memoryLimitMb) && memoryLimitMb >= 64
      ? Math.floor(memoryLimitMb)
      : DEFAULT_MEMORY_LIMIT_MB;
  const effectiveThreads =
    Number.isInteger(DEFAULT_THREADS) && DEFAULT_THREADS >= 1
      ? DEFAULT_THREADS
      : 2;

  const queryId = executionId || `q-${randomUUID()}`;
  const tempDir = path.posix.join("/tmp", `duckdb-${randomUUID()}`);

  let instance = null;
  let connection = null;
  let timedOut = false;
  let cancelled = false;
  let timer = null;

  const interrupt = () => {
    try {
      connection?.interrupt();
    } catch {
      // Connection already closed.
    }
  };

  try {
    await mkdir(tempDir, { recursive: true });
    instance = await DuckDBInstance.create(":memory:", {
      memory_limit: `${effectiveMemMb}MB`,
      threads: String(effectiveThreads),
      temp_directory: tempDir,
    });
    connection = await instance.connect();

    activeQueries.set(queryId, {
      interrupt: () => {
        cancelled = true;
        interrupt();
      },
    });

    timer = setTimeout(() => {
      timedOut = true;
      interrupt();
    }, effectiveTimeoutMs);
    timer.unref?.();

    await connection.run("SET autoinstall_known_extensions = false");
    await connection.run("SET autoload_known_extensions = false");
    await connection.run(
      `SET extension_directory = ${escapeLiteral(EXTENSION_DIR)}`,
    );
    for (const ext of REQUIRED_EXTENSIONS) {
      await connection.run(`LOAD ${ext}`);
    }

    if (Array.isArray(bootstrapSql)) {
      for (const stmt of bootstrapSql) {
        if (typeof stmt === "string" && stmt.trim()) {
          await connection.run(stmt);
        }
      }
    }

    const reader = await connection.streamAndReadUntil(
      sql,
      effectiveMaxRows + 1,
    );
    const names = reader.columnNames();
    const types = reader.columnTypes();
    const rawRows = reader.getRowObjectsJson();
    const truncated = rawRows.length > effectiveMaxRows;
    const data = truncated ? rawRows.slice(0, effectiveMaxRows) : rawRows;

    return {
      success: true,
      data,
      fields: names.map((name, i) => ({
        name,
        type: String(types[i]),
      })),
      rowCount: data.length,
      truncated,
    };
  } catch (error) {
    if (timedOut) {
      return {
        success: false,
        error: `DuckDB query timed out after ${Math.round(effectiveTimeoutMs / 1000)}s`,
      };
    }
    if (cancelled) {
      return {
        success: false,
        error: "Query cancelled",
      };
    }
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    lastActivityAt = Date.now();
    if (timer) clearTimeout(timer);
    activeQueries.delete(queryId);
    try {
      connection?.closeSync();
    } catch {
      // Ignore.
    }
    try {
      instance?.closeSync();
    } catch {
      // Ignore.
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://localhost:${PORT}`);
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (!authorized(req)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/ping") {
      sendJson(res, 200, { ok: true, activeQueries: activeQueries.size });
      return;
    }

    if (req.method === "POST" && url.pathname === "/query") {
      const body = await readJsonBody(req);
      if (typeof body.sql !== "string" || !body.sql.trim()) {
        sendJson(res, 400, { error: "Missing sql" });
        return;
      }
      const result = await executeQuery(body);
      sendJson(res, 200, result);
      return;
    }

    if (req.method === "POST" && url.pathname === "/cancel") {
      const body = await readJsonBody(req);
      const executionId =
        typeof body.executionId === "string" ? body.executionId.trim() : "";
      if (!executionId) {
        sendJson(res, 400, { error: "Missing executionId" });
        return;
      }
      const active = activeQueries.get(executionId);
      if (!active) {
        sendJson(res, 200, {
          success: false,
          error: "Query not found or already completed",
        });
        return;
      }
      active.interrupt();
      sendJson(res, 200, { success: true });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    const status =
      error && typeof error.status === "number" ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, status, { error: message });
  }
});

// Self-terminate if idle beyond DUCKDB_IDLE_TTL_MS so pods never linger
// even if the API pod that created them restarts.
if (Number.isFinite(IDLE_TTL_MS) && IDLE_TTL_MS > 0) {
  const watchdog = setInterval(() => {
    if (activeQueries.size === 0 && Date.now() - lastActivityAt >= IDLE_TTL_MS) {
      process.stdout.write("Idle TTL reached; shutting down DuckDB worker\n");
      shutdown();
    }
  }, Math.min(Math.max(Math.floor(IDLE_TTL_MS / 4), 5_000), 60_000));
  watchdog.unref?.();
}

server.listen(PORT, "0.0.0.0", () => {
  process.stdout.write(`mako-duckdb-worker runner listening on :${PORT}\n`);
});

function shutdown() {
  for (const active of activeQueries.values()) {
    active.interrupt();
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref?.();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
