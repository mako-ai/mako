/**
 * Stateless HTTP + WebSocket HMR preview proxy for Kubernetes gVisor Apps
 * Sandboxes (`APPS_SANDBOX_PROVIDER=k8s`).
 *
 * Classification: Intentionally public (token-gated). The HMAC-signed token
 * minted by `K8sAppsSandboxProvider.publicUrlForPort` carries
 * `{ sk: sessionKey, port, exp }`. On each request/upgrade:
 *   1. Verifies HMAC-SHA256 signature and expiry (fail-closed).
 *   2. Resolves the live pod IP strictly from the Kubernetes API for
 *      `sandboxPodName(sessionKey)` in `ns/mako-sandboxes` (never trusts an IP
 *      from the request or token).
 *   3. Proxies HTTP or WebSocket HMR traffic directly to `http://<podIP>:<port>`
 *      so zero E2B domain is needed.
 */
import type { IncomingMessage } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { Context } from "hono";
import { APP_DOCUMENT_SANDBOX } from "../apps/app-document-sandbox";
import { appIdFromHost, requestHost } from "../apps/app-origin";
import {
  k8sAppsSandboxProvider,
  verifySandboxPreviewToken,
} from "../apps/sandbox/k8s-provider";
import { createRouter } from "../openapi/core";
import { fail } from "./lib/respond";

export const SANDBOX_PREVIEW_PREFIX = "/api/apps-sandbox-preview/";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "cookie",
]);

const STRIP_REQUEST_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "accept-encoding",
]);

const STRIP_RESPONSE_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "set-cookie",
  "set-cookie2",
  "www-authenticate",
  "content-encoding",
  "content-length",
]);

export function createAppsSandboxPreviewRouter(deps?: {
  resolvePodIp?: (sessionKey: string) => Promise<string | null>;
  fetch?: typeof fetch;
}) {
  const resolvePodIp =
    deps?.resolvePodIp ?? (sk => k8sAppsSandboxProvider.resolvePodIp(sk));
  const fetchImpl = deps?.fetch ?? fetch;
  const router = createRouter();

  const proxyHttp = async (c: Context): Promise<Response> => {
    const token = c.req.param("token");
    const verified = token ? verifySandboxPreviewToken(token) : null;
    if (!verified || !token) {
      return fail(c, 404, "Sandbox preview link expired or invalid");
    }

    const podIP = await resolvePodIp(verified.sk);
    if (!podIP) {
      return fail(c, 503, "Sandbox is not running");
    }

    const reqUrl = new URL(c.req.url);
    const targetUrl = `http://${podIP}:${verified.port}${reqUrl.pathname}${reqUrl.search}`;

    const outHeaders = new Headers();
    c.req.raw.headers.forEach((value, key) => {
      if (!STRIP_REQUEST_HEADERS.has(key.toLowerCase())) {
        outHeaders.set(key, value);
      }
    });
    outHeaders.set("host", `127.0.0.1:${verified.port}`);

    const hasBody = c.req.method !== "GET" && c.req.method !== "HEAD";
    const connectAbort = new AbortController();
    const connectTimer = setTimeout(() => connectAbort.abort(), 30_000);
    let upstream: Response;
    try {
      upstream = await fetchImpl(targetUrl, {
        method: c.req.method,
        headers: outHeaders,
        ...(hasBody ? { body: await c.req.arrayBuffer() } : {}),
        redirect: "manual",
        signal: connectAbort.signal,
      });
    } catch {
      return fail(c, 502, "Failed to reach sandbox dev server");
    } finally {
      clearTimeout(connectTimer);
    }

    const resHeaders = new Headers();
    upstream.headers.forEach((value, key) => {
      if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) {
        resHeaders.append(key, value);
      }
    });
    resHeaders.set("Access-Control-Allow-Origin", "*");
    resHeaders.set("X-Content-Type-Options", "nosniff");
    const onAppHost = appIdFromHost(requestHost(name => c.req.header(name)));
    if (!onAppHost) {
      resHeaders.set("Content-Security-Policy", APP_DOCUMENT_SANDBOX);
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: resHeaders,
    });
  };

  router.all("/:token", proxyHttp);
  router.all("/:token/*", proxyHttp);
  return router;
}

export const appsSandboxPreviewRoutes = createAppsSandboxPreviewRouter();

/**
 * Attach raw WebSocket upgrade forwarding for Vite HMR over
 * `/api/apps-sandbox-preview/:token/*` onto the HTTP server.
 */
export function attachAppsSandboxPreviewWs(
  server: {
    on(
      event: "upgrade",
      listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
    ): unknown;
  },
  deps?: {
    resolvePodIp?: (sessionKey: string) => Promise<string | null>;
  },
): void {
  const resolvePodIp =
    deps?.resolvePodIp ?? (sk => k8sAppsSandboxProvider.resolvePodIp(sk));

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url || "";
    if (!rawUrl.startsWith(SANDBOX_PREVIEW_PREFIX)) return;

    const parsed = new URL(rawUrl, "http://localhost");
    const rest = parsed.pathname.slice(SANDBOX_PREVIEW_PREFIX.length);
    const slash = rest.indexOf("/");
    const token = slash === -1 ? rest : rest.slice(0, slash);
    const verified = token ? verifySandboxPreviewToken(token) : null;
    if (!verified) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    // Forward the full pathname + search so Vite (configured with `base` set to
    // `/api/apps-sandbox-preview/<token>/`) accepts the HMR WebSocket directly.
    const upstreamPath = parsed.pathname + parsed.search;

    void (async () => {
      const podIP = await resolvePodIp(verified.sk).catch(() => null);
      if (!podIP) {
        socket.write(
          "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
        );
        socket.destroy();
        return;
      }

      const upstream = net.connect(verified.port, podIP, () => {
        const lines: string[] = [`GET ${upstreamPath} HTTP/1.1`];
        const rawHeaders = req.rawHeaders;
        for (let i = 0; i < rawHeaders.length; i += 2) {
          const name = rawHeaders[i];
          const value = rawHeaders[i + 1] ?? "";
          const lower = name.toLowerCase();
          if (lower === "host" || lower === "cookie") continue;
          lines.push(`${name}: ${value}`);
        }
        lines.push(`Host: 127.0.0.1:${verified.port}`);
        lines.push("", "");
        upstream.write(lines.join("\r\n"));
        if (head.length > 0) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });

      upstream.on("error", () => {
        socket.destroy();
      });
      socket.on("error", () => {
        upstream.destroy();
      });
      socket.on("close", () => {
        upstream.destroy();
      });
      upstream.on("close", () => {
        socket.destroy();
      });
    })();
  });
}
