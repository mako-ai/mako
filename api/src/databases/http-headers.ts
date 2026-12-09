/**
 * Generic custom HTTP headers for HTTP-transport database drivers
 * (ClickHouse, Trino, DuckDB Iceberg REST Catalog, etc.).
 *
 * Replaces vendor-specific header fields (e.g. Cloudflare Access) with a
 * standard key-value list while staying backwards-compatible with connections
 * saved with legacy `cf_access_client_id` / `cf_access_client_secret`.
 */

export interface HttpHeaderEntry {
  name: string;
  value: string;
  /** When true (default), stored encrypted and returned write-only as SECRET_KEPT. */
  secret?: boolean;
}

/** RFC 7230 token characters allowed in an HTTP header field-name. */
const VALID_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Reject CR/LF/NUL in header values to prevent header injection. */
const INVALID_HEADER_VALUE = /[\r\n\0]/;

/**
 * Header names whose values are always treated as write-only secrets even if
 * the caller set `secret: false`.
 */
export const SENSITIVE_HEADER_NAME =
  /^(authorization|proxy-authorization|cookie|x-api-key|api-key|cf-access-client-secret)$|secret|token|password|passwd|credential|api[_-]?key/i;

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_NAME.test(name.trim());
}

function validateHeader(name: string, value: string): void {
  if (!VALID_HEADER_NAME.test(name)) {
    throw new Error(`Invalid HTTP header name: "${name}"`);
  }
  if (INVALID_HEADER_VALUE.test(value)) {
    throw new Error(
      `Invalid HTTP header value for "${name}": control characters are not allowed`,
    );
  }
}

export interface HttpHeadersConnectionInput {
  httpHeaders?: HttpHeaderEntry[] | Record<string, string>;
  /** @deprecated Legacy ClickHouse-only fields from PR #1632; kept for backwards compatibility. */
  cf_access_client_id?: string;
  /** @deprecated Legacy ClickHouse-only fields from PR #1632; kept for backwards compatibility. */
  cf_access_client_secret?: string;
}

/**
 * Resolve custom HTTP headers from a connection config into a plain
 * `Record<string, string>` ready for HTTP clients.
 *
 * - Accepts `httpHeaders` as `Array<{ name, value, secret? }>` or `Record<string, string>`.
 * - Ignores rows where both `name` and `value` are blank (empty UI rows).
 * - Rejects malformed header names or values containing CR/LF/NUL.
 * - Falls back to legacy `cf_access_client_id` / `cf_access_client_secret` if
 *   present and not already set in `httpHeaders` (case-insensitive).
 */
export function resolveConnectionHttpHeaders(
  conn: HttpHeadersConnectionInput | undefined,
): Record<string, string> | undefined {
  if (!conn) return undefined;

  const headers: Record<string, string> = {};
  const seenLower = new Set<string>();

  const setHeader = (rawName: string, rawValue: string) => {
    const name = rawName.trim();
    const value = rawValue.trim();
    if (!name && !value) return;
    if (!name) {
      throw new Error("HTTP header name cannot be empty when a value is set");
    }
    validateHeader(name, value);
    // Replace any earlier casing of the same header so the last entry wins
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === lower) {
          delete headers[existing];
        }
      }
    }
    headers[name] = value;
    seenLower.add(lower);
  };

  if (Array.isArray(conn.httpHeaders)) {
    for (const entry of conn.httpHeaders) {
      if (!entry || typeof entry !== "object") continue;
      const name = typeof entry.name === "string" ? entry.name : "";
      const value = typeof entry.value === "string" ? entry.value : "";
      setHeader(name, value);
    }
  } else if (conn.httpHeaders && typeof conn.httpHeaders === "object") {
    for (const [name, value] of Object.entries(conn.httpHeaders)) {
      if (typeof value !== "string") continue;
      setHeader(name, value);
    }
  }

  // Backwards compatibility for connections saved with legacy CF Access fields.
  const cfAccessClientId =
    typeof conn.cf_access_client_id === "string"
      ? conn.cf_access_client_id.trim()
      : "";
  const cfAccessClientSecret =
    typeof conn.cf_access_client_secret === "string"
      ? conn.cf_access_client_secret.trim()
      : "";

  if (cfAccessClientId || cfAccessClientSecret) {
    if (!cfAccessClientId || !cfAccessClientSecret) {
      throw new Error(
        "Both cf_access_client_id and cf_access_client_secret must be set together",
      );
    }
    if (!seenLower.has("cf-access-client-id")) {
      setHeader("CF-Access-Client-Id", cfAccessClientId);
    }
    if (!seenLower.has("cf-access-client-secret")) {
      setHeader("CF-Access-Client-Secret", cfAccessClientSecret);
    }
  }

  return Object.keys(headers).length > 0 ? headers : undefined;
}
