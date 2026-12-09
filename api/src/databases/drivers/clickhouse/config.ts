import type { IDatabaseConnection } from "../../../database/workspace-schema";

export const CLICKHOUSE_REQUEST_TIMEOUT_MS = 120_000; // cold starts
export const CLICKHOUSE_MAX_RETRIES = 3;
export const CLICKHOUSE_RETRY_BASE_DELAY_MS = 1000;

/**
 * Serverless ClickHouse (ClickHouse Cloud) idles after a few minutes and wakes
 * on the next request, which takes 2 to 9 minutes (measured on 2026-11-18).
 * A query sent while it wakes used to hit the 120 s request timeout and fail
 * ("Timeout error."), so a scheduled binding build failed on most wakes.
 *
 * Before a query, Mako now sends `SELECT 1` until the server answers, for up
 * to the connection's wake timeout: `wake_timeout_ms` on the connection, else
 * 10 minutes for a `*.clickhouse.cloud` host, else 0 (the old 3 quick
 * retries). Each attempt waits at most 30 s and the pause between attempts
 * grows from 2 s to 30 s.
 */
export const CLICKHOUSE_WAKE_TIMEOUT_SETTING = "wake_timeout_ms";
export const CLICKHOUSE_SERVERLESS_WAKE_TIMEOUT_MS = 10 * 60_000;
export const CLICKHOUSE_WAKE_ATTEMPT_TIMEOUT_MS = 30_000;
export const CLICKHOUSE_WAKE_BASE_DELAY_MS = 2_000;
export const CLICKHOUSE_WAKE_MAX_DELAY_MS = 30_000;
/**
 * "Test connection" (and the verify-before-save on create and update) holds an
 * HTTP request open while it waits, so it gets a short budget: a sleeping
 * service usually answers within it, and a wrong host or a blocked IP fails in
 * about a minute instead of hanging behind the proxy's own timeout.
 */
export const CLICKHOUSE_INTERACTIVE_WAKE_TIMEOUT_MS = 60_000;

/**
 * An error a sleeping ClickHouse Cloud service never produces: the hostname
 * does not exist (ENOTFOUND). Waking cannot fix it, so the wake loop fails at
 * once. EAI_AGAIN (the resolver did not answer in time) is temporary and stays
 * retryable.
 */
export function isDnsLookupError(error: Error): boolean {
  if ((error as NodeJS.ErrnoException).code === "ENOTFOUND") return true;
  return /\bENOTFOUND\b/.test(error.message);
}

/** Whether a ClickHouse URL points at a serverless service that idles. */
export function isServerlessClickHouseUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "clickhouse.cloud" || host.endsWith(".clickhouse.cloud");
  } catch {
    return false;
  }
}

/**
 * How long to keep waking the server before failing (0: do not wait).
 * `wake_timeout_ms` on the connection wins; forms may store it as a string.
 */
export function resolveClickHouseWakeTimeoutMs(
  database: IDatabaseConnection,
  url: string,
): number {
  const raw = (database.connection as Record<string, unknown> | undefined)?.[
    CLICKHOUSE_WAKE_TIMEOUT_SETTING
  ];
  if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return Math.floor(value);
  }
  return isServerlessClickHouseUrl(url)
    ? CLICKHOUSE_SERVERLESS_WAKE_TIMEOUT_MS
    : 0;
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

function buildClickHouseHttpHeaders(
  conn: IDatabaseConnection["connection"],
): Record<string, string> | undefined {
  const cfAccessClientId =
    typeof conn.cf_access_client_id === "string"
      ? conn.cf_access_client_id.trim()
      : "";
  const cfAccessClientSecret =
    typeof conn.cf_access_client_secret === "string"
      ? conn.cf_access_client_secret.trim()
      : "";

  if (!cfAccessClientId && !cfAccessClientSecret) {
    return undefined;
  }

  if (!cfAccessClientId || !cfAccessClientSecret) {
    throw new Error(
      "Both cf_access_client_id and cf_access_client_secret must be set together",
    );
  }

  return {
    "CF-Access-Client-Id": cfAccessClientId,
    "CF-Access-Client-Secret": cfAccessClientSecret,
  };
}

/**
 * Parse a JDBC-style ClickHouse URL and return connection config
 * Supports formats:
 * - jdbc:clickhouse://host:port?user=default&password=xxx&ssl=true
 * - clickhouse://host:port?user=default&password=xxx
 * - https://host:port (ClickHouse Cloud style)
 */
export function parseClickHouseConnectionString(connectionString: string): {
  url: string;
  username: string;
  password: string;
  database: string;
} {
  let urlToParse = connectionString.trim();

  // Remove jdbc: prefix if present
  if (urlToParse.startsWith("jdbc:")) {
    urlToParse = urlToParse.slice(5);
  }

  // Replace clickhouse:// with https:// for URL parsing
  if (urlToParse.startsWith("clickhouse://")) {
    urlToParse = "https://" + urlToParse.slice("clickhouse://".length);
  }

  // Preserve an explicit default port (e.g. `:443` on `https://`) before
  // WHATWG `new URL()` normalizes it to `""`.
  const explicitPort = extractExplicitPort(urlToParse);

  // Parse the URL
  const parsedUrl = new URL(urlToParse);

  // Extract query parameters
  const user =
    parsedUrl.searchParams.get("user") ||
    parsedUrl.searchParams.get("username") ||
    parsedUrl.username ||
    "default";
  const password =
    parsedUrl.searchParams.get("password") || parsedUrl.password || "";
  const database =
    parsedUrl.searchParams.get("database") ||
    parsedUrl.pathname.slice(1) ||
    "default";
  const ssl =
    parsedUrl.searchParams.get("ssl") === "true" ||
    parsedUrl.searchParams.get("secure") === "true" ||
    parsedUrl.protocol === "https:";

  // Build the base URL with protocol
  const protocol = ssl ? "https" : "http";
  const host = parsedUrl.hostname;
  const port = parsedUrl.port || explicitPort || (ssl ? "8443" : "8123");

  return {
    url: `${protocol}://${host}:${port}`,
    username: user,
    password: password,
    database: database,
  };
}

/**
 * Build ClickHouse client config from database connection
 * Supports both connection string and individual fields
 * Includes timeout and keep_alive settings for resilience
 */
export function buildClickHouseClientConfig(
  database: IDatabaseConnection,
  databaseNameOverride?: string,
): {
  url: string;
  username: string;
  password: string;
  database: string;
  request_timeout: number;
  keep_alive: { enabled: boolean; idle_socket_ttl: number };
  http_headers?: Record<string, string>;
} {
  const conn = database.connection;
  const httpHeaders = buildClickHouseHttpHeaders(conn);

  // Base config with timeout and keep_alive settings
  const baseConfig = {
    request_timeout: CLICKHOUSE_REQUEST_TIMEOUT_MS,
    keep_alive: {
      enabled: true,
      idle_socket_ttl: 2500, // Default: 2.5 seconds
    },
    ...(httpHeaders ? { http_headers: httpHeaders } : {}),
  };

  // If connection string is provided, parse it
  if (conn.connectionString?.trim()) {
    const parsed = parseClickHouseConnectionString(conn.connectionString);
    // In cluster mode the active database is chosen per-query (e.g. from the
    // console picker), so it must take precedence over the connection string.
    if (databaseNameOverride) {
      parsed.database = databaseNameOverride;
    }
    return { ...parsed, ...baseConfig };
  }

  // Build from individual fields
  let rawHost = (conn.host || "http://localhost").trim();
  if (!rawHost.startsWith("http://") && !rawHost.startsWith("https://")) {
    rawHost = (conn.ssl ? "https://" : "http://") + rawHost;
  }

  const explicitHostPort = extractExplicitPort(rawHost);
  const parsedHost = new URL(rawHost);
  const protocol = parsedHost.protocol === "https:" ? "https" : "http";
  const port =
    explicitHostPort ||
    parseValidPort(conn.port) ||
    (protocol === "https" ? "443" : "8123");
  const pathname =
    parsedHost.pathname && parsedHost.pathname !== "/"
      ? parsedHost.pathname.replace(/\/+$/, "")
      : "";

  return {
    url: `${protocol}://${parsedHost.hostname}:${port}${pathname}`,
    username: conn.username || "default",
    password: conn.password || "",
    database: databaseNameOverride || conn.database || "default",
    ...baseConfig,
  };
}

/**
 * Quote a ClickHouse identifier in backticks. ClickHouse treats backslash as
 * an escape inside backtick-quoted identifiers (Lexer.cpp), so backslashes
 * must be doubled before doubling backticks.
 */
export function quoteClickHouseIdentifier(identifier: string): string {
  return `\`${identifier.replace(/\\/g, "\\\\").replace(/`/g, "``")}\``;
}

/**
 * Escape a ClickHouse single-quoted string literal body (without surrounding
 * quotes). Backslashes must be doubled before doubling single quotes.
 */
export function escapeClickHouseString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "''");
}
