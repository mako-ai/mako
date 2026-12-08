/**
 * Minimal in-pod HTTP runner for Kubernetes gVisor Apps Sandboxes
 * (`APPS_SANDBOX_PROVIDER=k8s`).
 *
 * Zero external dependencies — uses only Node.js built-ins.
 * Runs as UID 1000 inside a gVisor pod with `readOnlyRootFilesystem: true`,
 * `allowPrivilegeEscalation: false`, `capabilities: { drop: ["ALL"] }`,
 * persistent OpenEBS ZFS PVC mounted at `/workspace`, and strict Cilium
 * NetworkPolicy (ingress from `ns/mako-prod` `app=mako-api` only).
 *
 * Endpoints:
 *   GET    /health              -> 200 { ok: true } (unauthenticated kubelet probe)
 *   GET    /ping                -> 200 { ok: true } (authenticated liveness check)
 *   POST   /exec                -> 200 { exitCode, stdout, stderr, timedOut, durationMs, truncated }
 *   POST   /exec-detached       -> 200 { ok: true, pid }
 *   POST   /files               -> 200 { ok: true, count }
 *   GET    /file?path=<absPath> -> 200 application/octet-stream
 *   POST   /pty                 -> 200 { id, pid }
 *   GET    /pty/:id/stream      -> 200 chunked raw stdout stream
 *   POST   /pty/:id/input       -> 200 { ok: true }
 *   POST   /pty/:id/resize      -> 200 { ok: true }
 *   DELETE /pty/:id             -> 200 { ok: true }
 */
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const PORT = Number(process.env.APPS_SANDBOX_PORT || 8090);
const AUTH_TOKEN = process.env.MAKO_SANDBOX_TOKEN?.trim() || "";
const MAX_BODY_BYTES = 64 * 1024 * 1024; // 64 MiB
const MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MiB per stream (matches APPS_EXEC_MAX_OUTPUT_BYTES)
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const WORKSPACE_ROOT = "/workspace";
const SCRATCH_DIR = "/tmp/mako-scratch";
const CACHE_DIR = "/home/mako/.cache";
const MAX_PTY_BACKLOG_BYTES = 64 * 1024;

// Ensure ephemeral writable directories exist on every fresh/resumed pod
// (the /tmp and /home/mako emptyDirs hide image-time subdirectories).
for (const dir of [SCRATCH_DIR, CACHE_DIR]) {
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // Ignore when running outside the container image.
  }
}

/** Allowlisted base environment for child commands — never leaks runner/K8s env. */
const BASE_CHILD_ENV = Object.freeze({
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: "/home/mako",
  XDG_CACHE_HOME: "/home/mako/.cache",
  NPM_CONFIG_CACHE: "/home/mako/.cache/npm",
  // pnpm 10 reads `npm_config_store_dir` (not `PNPM_STORE_DIR`). Keeping the
  // store on `/workspace` (the same OpenEBS ZFS PVC mount as the apps) lets
  // pnpm hard-link packages instead of copying 150+ MB per app, and persists
  // the store across pod restarts. Ignored by `/etc/git/ignore`.
  npm_config_store_dir: "/workspace/.pnpm-store",
  TMPDIR: "/tmp",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  TERM: "xterm-256color",
  COLORTERM: "truecolor",
  GIT_TERMINAL_PROMPT: "0",
});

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

async function readRawBody(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) {
      throw Object.assign(new Error("Request body too large"), { status: 413 });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const raw = (await readRawBody(req)).toString("utf8");
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { status: 400 });
  }
}

function buildChildEnv(extra) {
  const childEnv = { ...BASE_CHILD_ENV };
  if (extra && typeof extra === "object") {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value === "string") childEnv[key] = value;
    }
  }
  return childEnv;
}

async function assertCwdExists(cwd) {
  const effectiveCwd = cwd || WORKSPACE_ROOT;
  try {
    const info = await stat(effectiveCwd);
    if (!info.isDirectory()) {
      throw Object.assign(new Error(`cwd '${effectiveCwd}' does not exist`), {
        status: 422,
        code: "MISSING_CWD",
        cwd: effectiveCwd,
      });
    }
  } catch (error) {
    if (error && typeof error.status === "number") throw error;
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      throw Object.assign(new Error(`cwd '${effectiveCwd}' does not exist`), {
        status: 422,
        code: "MISSING_CWD",
        cwd: effectiveCwd,
      });
    }
    throw error;
  }
  return effectiveCwd;
}

function execCommand({ command, cwd, env, timeoutMs }) {
  const effectiveTimeout = Math.min(
    Math.max(
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.floor(timeoutMs)
        : DEFAULT_TIMEOUT_MS,
      100,
    ),
    MAX_TIMEOUT_MS,
  );

  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn("bash", ["-c", command], {
      cwd: cwd || WORKSPACE_ROOT,
      env: buildChildEnv(env),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let killEscalation = null;
    let drainTimer = null;
    let settled = false;

    const append = (chunks, currentBytes, chunk) => {
      if (currentBytes >= MAX_OUTPUT_BYTES) {
        truncated = true;
        return currentBytes;
      }
      const remaining = MAX_OUTPUT_BYTES - currentBytes;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        truncated = true;
        return MAX_OUTPUT_BYTES;
      }
      chunks.push(chunk);
      return currentBytes + chunk.length;
    };

    child.stdout.on("data", chunk => {
      stdoutBytes = append(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr.on("data", chunk => {
      stderrBytes = append(stderrChunks, stderrBytes, chunk);
    });

    const killGroup = signal => {
      if (typeof child.pid !== "number") return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Process already exited.
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      killEscalation = setTimeout(() => killGroup("SIGKILL"), 2000);
      killEscalation.unref?.();
    }, effectiveTimeout);
    timer.unref?.();

    const finish = exitCode => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      if (drainTimer) clearTimeout(drainTimer);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        durationMs: Date.now() - started,
        truncated,
      });
    };

    const resolveCode = (code, signal) => {
      if (timedOut) return 124;
      if (typeof code === "number") return code;
      if (signal) return 128 + (os.constants.signals[signal] || 0);
      return 1;
    };

    child.on("error", error => {
      stderrChunks.push(Buffer.from(`${error.message}\n`, "utf8"));
      finish(1);
    });

    // Resolve on exit after a short stdio drain so a detached child that
    // inherits stdout/stderr cannot hang /exec indefinitely.
    child.on("exit", (code, signal) => {
      if (settled) return;
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(resolveCode(code, signal));
      }, 200);
      drainTimer.unref?.();
    });

    child.on("close", (code, signal) => {
      finish(resolveCode(code, signal));
    });
  });
}

function execDetached({ command, cwd, env }) {
  const child = spawn("bash", ["-c", command], {
    cwd: cwd || WORKSPACE_ROOT,
    env: buildChildEnv(env),
    detached: true,
    stdio: "ignore",
  });
  child.on("error", () => {
    // Prevent unhandled spawn error from crashing the runner process.
  });
  child.unref();
  return { ok: true, pid: child.pid ?? 0 };
}

// ── Lightweight interactive PTY sessions (util-linux script) ─────────────────

const ptySessions = new Map();

function createPtySession({ cwd, cols, rows, env }) {
  const id = randomBytes(12).toString("hex");
  const childEnv = buildChildEnv({
    ...(env || {}),
    ...(Number.isInteger(cols) && cols > 0 ? { COLUMNS: String(cols) } : {}),
    ...(Number.isInteger(rows) && rows > 0 ? { LINES: String(rows) } : {}),
  });
  const child = spawn("script", ["-qfc", "bash -il", "/dev/null"], {
    cwd: cwd || WORKSPACE_ROOT,
    env: childEnv,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const session = {
    id,
    pid: child.pid ?? 0,
    child,
    listeners: new Set(),
    backlog: [],
    backlogBytes: 0,
    closed: false,
  };

  const closeSession = () => {
    if (session.closed) return;
    session.closed = true;
    for (const res of session.listeners) {
      try {
        res.end();
      } catch {}
    }
    session.listeners.clear();
    ptySessions.delete(id);
  };

  const broadcast = chunk => {
    if (session.listeners.size === 0) {
      if (session.backlogBytes < MAX_PTY_BACKLOG_BYTES) {
        const remaining = MAX_PTY_BACKLOG_BYTES - session.backlogBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        session.backlog.push(slice);
        session.backlogBytes += slice.length;
      }
      return;
    }
    for (const res of session.listeners) {
      try {
        res.write(chunk);
      } catch {
        session.listeners.delete(res);
      }
    }
  };

  child.stdin.on("error", () => {
    // Ignore EPIPE when the shell exits before a pending write completes.
  });
  child.on("error", closeSession);
  child.stdout.on("data", broadcast);
  child.stderr.on("data", broadcast);
  child.on("exit", closeSession);

  ptySessions.set(id, session);
  return { id, pid: session.pid };
}

function killPtySession(id) {
  const session = ptySessions.get(id);
  if (!session) return;
  ptySessions.delete(id);
  if (typeof session.child.pid === "number") {
    try {
      process.kill(-session.child.pid, "SIGTERM");
    } catch {
      try {
        session.child.kill("SIGTERM");
      } catch {}
    }
  }
  for (const res of session.listeners) {
    try {
      res.end();
    } catch {}
  }
  session.listeners.clear();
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
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/exec") {
      const body = await readJsonBody(req);
      if (typeof body.command !== "string") {
        sendJson(res, 400, { error: "Missing command" });
        return;
      }
      const cwd = await assertCwdExists(body.cwd);
      const result = await execCommand({ ...body, cwd });
      sendJson(res, 200, result);
      return;
    }

    if (req.method === "POST" && url.pathname === "/exec-detached") {
      const body = await readJsonBody(req);
      if (typeof body.command !== "string") {
        sendJson(res, 400, { error: "Missing command" });
        return;
      }
      const cwd = await assertCwdExists(body.cwd);
      const result = execDetached({ ...body, cwd });
      sendJson(res, 200, result);
      return;
    }

    if (req.method === "POST" && url.pathname === "/files") {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.files)) {
        sendJson(res, 400, { error: "Missing files array" });
        return;
      }
      for (const file of body.files) {
        if (
          !file ||
          typeof file.path !== "string" ||
          !path.posix.isAbsolute(file.path) ||
          typeof file.dataBase64 !== "string"
        ) {
          sendJson(res, 400, { error: "Invalid file entry" });
          return;
        }
        const normalized = path.posix.normalize(file.path);
        await mkdir(path.posix.dirname(normalized), { recursive: true });
        await writeFile(normalized, Buffer.from(file.dataBase64, "base64"));
      }
      sendJson(res, 200, { ok: true, count: body.files.length });
      return;
    }

    if (req.method === "GET" && url.pathname === "/file") {
      const target = url.searchParams.get("path");
      if (!target || !path.posix.isAbsolute(target)) {
        sendJson(res, 400, { error: "Absolute path query param required" });
        return;
      }
      try {
        const bytes = await readFile(path.posix.normalize(target));
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": bytes.length,
        });
        res.end(bytes);
      } catch (error) {
        if (error && error.code === "ENOENT") {
          sendJson(res, 404, { error: "File not found" });
          return;
        }
        throw error;
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/pty") {
      const body = await readJsonBody(req);
      const cwd = await assertCwdExists(body.cwd);
      const created = createPtySession({ ...body, cwd });
      sendJson(res, 200, created);
      return;
    }

    const ptyMatch = /^\/pty\/([a-f0-9]+)(?:\/(stream|input|resize))?$/.exec(
      url.pathname,
    );
    if (ptyMatch) {
      const [, ptyId, action] = ptyMatch;
      const session = ptySessions.get(ptyId);
      if (!session) {
        sendJson(res, 404, { error: "PTY session not found" });
        return;
      }
      if (req.method === "GET" && action === "stream") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "cache-control": "no-store",
        });
        if (session.backlog.length > 0) {
          for (const chunk of session.backlog) {
            try {
              res.write(chunk);
            } catch {}
          }
          session.backlog.length = 0;
          session.backlogBytes = 0;
        }
        session.listeners.add(res);
        req.on("close", () => session.listeners.delete(res));
        return;
      }
      if (req.method === "POST" && action === "input") {
        const bytes = await readRawBody(req, 1024 * 1024);
        if (!session.closed && session.child.stdin.writable) {
          session.child.stdin.write(bytes);
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && action === "resize") {
        await readJsonBody(req);
        if (typeof session.child.pid === "number") {
          try {
            process.kill(-session.child.pid, "SIGWINCH");
          } catch {}
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "DELETE" && !action) {
        killPtySession(ptyId);
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    const status =
      error && typeof error.status === "number" ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, status, {
      error: message,
      ...(error && typeof error.code === "string" ? { code: error.code } : {}),
      ...(error && typeof error.cwd === "string" ? { cwd: error.cwd } : {}),
    });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  process.stdout.write(`mako-apps-sandbox runner listening on :${PORT}\n`);
});

const shutdown = () => {
  for (const id of [...ptySessions.keys()]) killPtySession(id);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref?.();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
