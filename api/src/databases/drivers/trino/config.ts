import type { IDatabaseConnection } from "../../../database/workspace-schema";
import {
  resolveConnectionHttpHeaders,
  type HttpHeadersConnectionInput,
} from "../../http-headers";

export const TRINO_DEFAULT_HTTP_PORT = 8080;
export const TRINO_DEFAULT_HTTPS_PORT = 443;
export const TRINO_DEFAULT_USERNAME = "mako";
export const TRINO_DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
export const TRINO_DEFAULT_SOURCE = "mako";

/** Reject CR/LF/NUL in header values to prevent header injection. */
const INVALID_HEADER_VALUE = /[\r\n\0]/;

export interface TrinoConnectionConfig extends HttpHeadersConnectionInput {
  host?: string;
  url?: string;
  port?: number | string;
  ssl?: boolean;
  username?: string;
  password?: string;
  catalog?: string;
  schema?: string;
  database?: string;
  sessionProperties?: string | Record<string, string>;
  requestTimeoutMs?: number | string;
}

export interface TrinoClientConfig {
  baseUrl: string;
  username: string;
  password: string;
  catalog?: string;
  schema?: string;
  sessionHeader?: string;
  requestTimeoutMs: number;
  headers: Record<string, string>;
}

/**
 * Extract an explicit `:port` from the authority of a URL string before
 * WHATWG `new URL()` strips default ports (`:443` for `https:`, `:80` for `http:`).
 */
function extractExplicitPort(urlWithScheme: string): string | undefined {
  const schemeEnd = urlWithScheme.indexOf("://");
  if (schemeEnd === -1) return undefined;
  const afterScheme = urlWithScheme.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  const lastAt = authority.lastIndexOf("@");
  const hostPort = lastAt === -1 ? authority : authority.slice(lastAt + 1);
  const portMatch = hostPort.startsWith("[")
    ? /\]:(\d+)$/.exec(hostPort)
    : /:(\d+)$/.exec(hostPort);
  return portMatch?.[1];
}

function parseValidPort(rawPort: unknown): string | undefined {
  if (
    rawPort === null ||
    rawPort === undefined ||
    String(rawPort).trim() === ""
  ) {
    return undefined;
  }
  const value = Number(rawPort);
  if (Number.isInteger(value) && value > 0 && value <= 65535) {
    return String(value);
  }
  return undefined;
}

function parseTimeoutMs(rawTimeout: unknown): number {
  if (
    rawTimeout === null ||
    rawTimeout === undefined ||
    String(rawTimeout).trim() === ""
  ) {
    return TRINO_DEFAULT_REQUEST_TIMEOUT_MS;
  }
  const value = Number(rawTimeout);
  if (Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return TRINO_DEFAULT_REQUEST_TIMEOUT_MS;
}

/**
 * Parse Trino session properties from either a comma/newline-delimited
 * `key=value` string or a plain `Record<string, string>` into a single
 * `X-Trino-Session` header value.
 */
export function parseSessionProperties(
  raw: string | Record<string, string> | undefined,
): string | undefined {
  if (!raw) return undefined;

  const pairs: string[] = [];

  if (typeof raw === "string") {
    const entries = raw
      .split(/[\n,]+/)
      .map(entry => entry.trim())
      .filter(Boolean);
    for (const entry of entries) {
      const eqIdx = entry.indexOf("=");
      if (eqIdx <= 0) {
        throw new Error(
          `Invalid Trino session property "${entry}": expected key=value format`,
        );
      }
      const key = entry.slice(0, eqIdx).trim();
      const value = entry.slice(eqIdx + 1).trim();
      if (!key) {
        throw new Error(
          `Invalid Trino session property "${entry}": property name cannot be empty`,
        );
      }
      if (INVALID_HEADER_VALUE.test(key) || INVALID_HEADER_VALUE.test(value)) {
        throw new Error(
          `Invalid Trino session property "${key}": control characters are not allowed`,
        );
      }
      pairs.push(`${key}=${value}`);
    }
  } else if (typeof raw === "object") {
    for (const [rawKey, rawValue] of Object.entries(raw)) {
      if (typeof rawValue !== "string") continue;
      const key = rawKey.trim();
      const value = rawValue.trim();
      if (!key && !value) continue;
      if (!key) {
        throw new Error("Trino session property name cannot be empty");
      }
      if (INVALID_HEADER_VALUE.test(key) || INVALID_HEADER_VALUE.test(value)) {
        throw new Error(
          `Invalid Trino session property "${key}": control characters are not allowed`,
        );
      }
      pairs.push(`${key}=${value}`);
    }
  }

  return pairs.length > 0 ? pairs.join(",") : undefined;
}

function hasHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  targetLower: string,
): boolean {
  if (!headers) return false;
  return Object.keys(headers).some(k => k.toLowerCase() === targetLower);
}

/**
 * Build the HTTP headers sent to Trino on statement submission, polling, and cancellation.
 *
 * Includes `X-Trino-User`, optional `X-Trino-Catalog`, `X-Trino-Schema`,
 * `X-Trino-Session`, `Authorization: Basic ...` when `password` is set (unless
 * custom `httpHeaders` already provides an `Authorization` header), and merges
 * custom `httpHeaders` (e.g. Cloudflare Access service tokens, Bearer tokens).
 */
export function buildTrinoHeaders(params: {
  username: string;
  password?: string;
  catalog?: string;
  schema?: string;
  sessionHeader?: string;
  customHeaders?: Record<string, string>;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Trino-User": params.username,
    "X-Trino-Source": TRINO_DEFAULT_SOURCE,
  };

  if (params.catalog) {
    headers["X-Trino-Catalog"] = params.catalog;
  }
  if (params.schema) {
    headers["X-Trino-Schema"] = params.schema;
  }
  if (params.sessionHeader) {
    headers["X-Trino-Session"] = params.sessionHeader;
  }

  const hasCustomAuth = hasHeaderCaseInsensitive(
    params.customHeaders,
    "authorization",
  );
  if (params.password && !hasCustomAuth) {
    const encoded = Buffer.from(
      `${params.username}:${params.password}`,
      "utf8",
    ).toString("base64");
    headers["Authorization"] = `Basic ${encoded}`;
  }

  if (params.customHeaders) {
    for (const [name, value] of Object.entries(params.customHeaders)) {
      const lower = name.toLowerCase();
      // Remove any existing casing of the same header so custom headers win cleanly
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === lower) {
          delete headers[existing];
        }
      }
      headers[name] = value;
    }
  }

  return headers;
}

/**
 * Build a normalized Trino HTTP client configuration from a Mako database connection.
 */
export function buildTrinoClientConfig(
  database: IDatabaseConnection,
  catalogOverride?: string,
): TrinoClientConfig {
  const conn = (database.connection ?? {}) as TrinoConnectionConfig;
  const customHeaders = resolveConnectionHttpHeaders(conn);

  let rawTarget = (conn.url || conn.host || "localhost").trim();
  if (rawTarget.startsWith("jdbc:")) {
    rawTarget = rawTarget.slice(5);
  }
  if (rawTarget.startsWith("trino://")) {
    rawTarget =
      (conn.ssl ? "https://" : "http://") + rawTarget.slice("trino://".length);
  } else if (
    !rawTarget.startsWith("http://") &&
    !rawTarget.startsWith("https://")
  ) {
    rawTarget = (conn.ssl ? "https://" : "http://") + rawTarget;
  }

  const explicitPort = extractExplicitPort(rawTarget);
  const parsed = new URL(rawTarget);

  const useHttps = parsed.protocol === "https:" || Boolean(conn.ssl);
  const protocol = useHttps ? "https" : "http";
  const defaultPort = String(
    useHttps ? TRINO_DEFAULT_HTTPS_PORT : TRINO_DEFAULT_HTTP_PORT,
  );
  const port = explicitPort || parseValidPort(conn.port) || defaultPort;
  const pathname =
    parsed.pathname && parsed.pathname !== "/"
      ? parsed.pathname.replace(/\/+$/, "")
      : "";

  const hostPart = parsed.hostname.includes(":")
    ? `[${parsed.hostname}]`
    : parsed.hostname;
  const baseUrl = `${protocol}://${hostPart}:${port}${pathname}`;

  const username =
    (typeof conn.username === "string" && conn.username.trim()) ||
    (parsed.username ? decodeURIComponent(parsed.username) : "") ||
    TRINO_DEFAULT_USERNAME;

  const password =
    typeof conn.password === "string" && conn.password.length > 0
      ? conn.password
      : parsed.password
        ? decodeURIComponent(parsed.password)
        : "";

  const rawCatalog =
    catalogOverride ??
    (typeof conn.catalog === "string" ? conn.catalog : undefined) ??
    (typeof conn.database === "string" ? conn.database : undefined);
  const catalog = rawCatalog?.trim() || undefined;

  const schema =
    typeof conn.schema === "string" && conn.schema.trim()
      ? conn.schema.trim()
      : undefined;

  const sessionHeader = parseSessionProperties(conn.sessionProperties);
  const requestTimeoutMs = parseTimeoutMs(conn.requestTimeoutMs);

  const headers = buildTrinoHeaders({
    username,
    password,
    catalog,
    schema,
    sessionHeader,
    customHeaders,
  });

  return {
    baseUrl,
    username,
    password,
    catalog,
    schema,
    sessionHeader,
    requestTimeoutMs,
    headers,
  };
}

/**
 * Quote a Trino SQL identifier using ANSI double quotes (`"` -> `""`).
 */
export function quoteTrinoIdentifier(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

/**
 * Escape a Trino single-quoted SQL string literal (`'` -> `''`), including surrounding quotes.
 */
export function escapeTrinoStringLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}
