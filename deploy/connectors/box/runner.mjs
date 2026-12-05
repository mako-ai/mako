/**
 * Minimal in-pod HTTP runner for Kubernetes gVisor Connector Boxes
 * (`CONNECTOR_BOX_PROVIDER=k8s`).
 *
 * Zero external dependencies — uses only Node.js built-ins.
 * Runs as UID 1000 inside a gVisor pod with `readOnlyRootFilesystem: true`,
 * `allowPrivilegeEscalation: false`, `capabilities: { drop: ["ALL"] }`, and
 * strict Cilium NetworkPolicy (ingress from `ns/mako-prod` `app=mako-api` only).
 *
 * Endpoints:
 *   GET  /health              -> 200 { ok: true } (unauthenticated kubelet probe)
 *   GET  /ping                -> 200 { ok: true } (authenticated liveness check)
 *   POST /exec                -> 200 { exitCode, stdout, stderr, timedOut, durationMs, truncated }
 *   POST /files               -> 200 { ok: true, count }
 *   GET  /file?path=<absPath> -> 200 application/octet-stream
 */
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

const PORT = Number(process.env.CONNECTOR_BOX_PORT || 8090);
const AUTH_TOKEN = process.env.MAKO_BOX_TOKEN?.trim() || "";
const MAX_BODY_BYTES = 64 * 1024 * 1024; // 64 MiB (batch file writes / bundles)
const MAX_OUTPUT_BYTES = 256 * 1024; // 256 KiB per stream (protocol stdout goes to file)
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;

/** Allowlisted base environment for child commands — never leaks runner/K8s env. */
const BASE_CHILD_ENV = Object.freeze({
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: "/home/mako",
  TMPDIR: "/tmp",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  NODE_ENV: "production",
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
  const childEnv = { ...BASE_CHILD_ENV };
  if (env && typeof env === "object") {
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === "string") childEnv[key] = value;
    }
  }

  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn("bash", ["-c", command], {
      cwd: cwd || "/home/mako",
      env: childEnv,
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

    const resolveCode = (code, signal) =>
      typeof code === "number" ? code : signal ? 128 : 1;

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
      const result = await execCommand(body);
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

    sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    const status =
      error && typeof error.status === "number" ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, status, { error: message });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  process.stdout.write(`mako-connector-box runner listening on :${PORT}\n`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref?.();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
