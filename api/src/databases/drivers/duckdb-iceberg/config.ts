/**
 * Connection configuration and DuckDB bootstrap SQL generator for Iceberg REST
 * Catalogs (Apache Polaris, Unity Catalog, AWS Glue Iceberg REST, Tabular, etc.).
 *
 * All user-supplied values are strictly validated and escaped before being
 * interpolated into DuckDB `CREATE SECRET` / `ATTACH` statements so SQL
 * injection and header injection are impossible.
 */
import {
  isSensitiveHeaderName,
  resolveConnectionHttpHeaders,
  type HttpHeadersConnectionInput,
} from "../../http-headers";

export const ICEBERG_CATALOG_ALIAS = "lake";
export const DEFAULT_LOCAL_MEMORY_LIMIT_MB = 512;
export const DEFAULT_K8S_MEMORY_LIMIT_MB = 2048;
export const DEFAULT_QUERY_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_ROWS = 10_000;

const MIN_MEMORY_LIMIT_MB = 64;
const MAX_MEMORY_LIMIT_MB = 65_536;

export type DuckDBIcebergAuthMethod = "oauth2" | "bearer" | "none";

export interface DuckDBIcebergConnectionConfig {
  catalogUrl: string;
  warehouse: string;
  authMethod: DuckDBIcebergAuthMethod;
  oauth2ServerUri?: string;
  clientId?: string;
  clientSecret?: string;
  oauth2Scope?: string;
  token?: string;
  httpHeaders?: Record<string, string>;
  memoryLimitMb?: number;
  catalogAlias: string;
  // Direct object-storage overrides (Hetzner fsn1 S3, MinIO, R2, GCS)
  s3Endpoint?: string;
  s3Region?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  s3SessionToken?: string;
  s3ForcePathStyle?: boolean;
  gcsCredentialsJson?: string;
  gcsProjectId?: string;
}

export interface DuckDBIcebergRawConnection extends HttpHeadersConnectionInput {
  catalogUrl?: string;
  catalog_url?: string;
  warehouse?: string;
  authMethod?: string;
  auth_method?: string;
  oauth2ServerUri?: string;
  oauth2_server_uri?: string;
  clientId?: string;
  client_id?: string;
  clientSecret?: string;
  client_secret?: string;
  oauth2Scope?: string;
  oauth2_scope?: string;
  token?: string;
  memoryLimitMb?: number | string;
  memory_limit_mb?: number | string;
  s3Endpoint?: string;
  s3_endpoint?: string;
  s3Region?: string;
  s3_region?: string;
  s3AccessKeyId?: string;
  s3_access_key_id?: string;
  s3SecretAccessKey?: string;
  s3_secret_access_key?: string;
  s3SessionToken?: string;
  s3_session_token?: string;
  s3ForcePathStyle?: boolean | string;
  s3_force_path_style?: boolean | string;
  gcsCredentialsJson?: string;
  gcs_credentials_json?: string;
  gcsProjectId?: string;
  gcs_project_id?: string;
}

function assertNoNullBytes(value: string, label: string): void {
  if (value.includes("\0")) {
    throw new Error(`Invalid ${label}: NUL bytes are not allowed`);
  }
}

/**
 * Escape a string as a DuckDB single-quoted SQL literal.
 * Rejects NUL bytes and doubles single quotes.
 */
export function escapeDuckDBString(value: string): string {
  assertNoNullBytes(value, "SQL string literal");
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Quote a DuckDB SQL identifier with double quotes.
 * Rejects empty strings and NUL bytes; doubles embedded double quotes.
 */
export function quoteDuckDBIdentifier(name: string): string {
  assertNoNullBytes(name, "SQL identifier");
  if (!name) {
    throw new Error("SQL identifier cannot be empty");
  }
  return `"${name.replace(/"/g, '""')}"`;
}

function normalizeHttpUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  assertNoNullBytes(trimmed, label);
  if (!trimmed) {
    throw new Error(`${label} is required`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: "${trimmed}" is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid ${label}: only http:// and https:// URLs are supported`,
    );
  }
  return trimmed.replace(/\/+$/, "");
}

function readString(
  raw: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const val = raw[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function readMemoryLimitMb(raw: Record<string, unknown>): number | undefined {
  const value = raw.memoryLimitMb ?? raw.memory_limit_mb;
  if (value === undefined || value === null || value === "") return undefined;
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error("memoryLimitMb must be a positive number");
  }
  return Math.min(
    Math.max(Math.floor(num), MIN_MEMORY_LIMIT_MB),
    MAX_MEMORY_LIMIT_MB,
  );
}

/**
 * Parse and validate a saved Mako connection object for `duckdb-iceberg`.
 */
export function parseDuckDBIcebergConfig(
  rawInput: Record<string, unknown> | DuckDBIcebergRawConnection | undefined,
): DuckDBIcebergConnectionConfig {
  if (!rawInput || typeof rawInput !== "object") {
    throw new Error("DuckDB Iceberg connection configuration is required");
  }
  const raw = rawInput as Record<string, unknown>;

  const catalogUrlRaw = readString(raw, "catalogUrl", "catalog_url");
  if (!catalogUrlRaw) {
    throw new Error("Iceberg REST Catalog URL (catalogUrl) is required");
  }
  const catalogUrl = normalizeHttpUrl(catalogUrlRaw, "catalogUrl");

  const warehouse = readString(raw, "warehouse");
  if (!warehouse) {
    throw new Error("Iceberg warehouse name (warehouse) is required");
  }
  assertNoNullBytes(warehouse, "warehouse");

  const rawAuthMethod = (
    readString(raw, "authMethod", "auth_method") || "oauth2"
  ).toLowerCase();
  if (
    rawAuthMethod !== "oauth2" &&
    rawAuthMethod !== "bearer" &&
    rawAuthMethod !== "none"
  ) {
    throw new Error(
      `Unsupported authMethod "${rawAuthMethod}" (expected "oauth2", "bearer", or "none")`,
    );
  }
  const authMethod: DuckDBIcebergAuthMethod = rawAuthMethod;

  let oauth2ServerUri: string | undefined;
  let clientId: string | undefined;
  let clientSecret: string | undefined;
  let oauth2Scope: string | undefined;
  let token: string | undefined;

  if (authMethod === "oauth2") {
    clientId = readString(raw, "clientId", "client_id");
    clientSecret = readString(raw, "clientSecret", "client_secret");
    if (!clientId || !clientSecret) {
      throw new Error(
        "OAuth2 authentication requires both clientId and clientSecret",
      );
    }
    assertNoNullBytes(clientId, "clientId");
    assertNoNullBytes(clientSecret, "clientSecret");

    const customOAuthUri = readString(
      raw,
      "oauth2ServerUri",
      "oauth2_server_uri",
    );
    oauth2ServerUri = normalizeHttpUrl(
      customOAuthUri ?? `${catalogUrl}/v1/oauth/tokens`,
      "oauth2ServerUri",
    );

    oauth2Scope = readString(raw, "oauth2Scope", "oauth2_scope");
    if (oauth2Scope) {
      assertNoNullBytes(oauth2Scope, "oauth2Scope");
    }
  } else if (authMethod === "bearer") {
    token = readString(raw, "token");
    if (!token) {
      throw new Error("Bearer authentication requires a token");
    }
    assertNoNullBytes(token, "token");
  }

  const httpHeaders = resolveConnectionHttpHeaders(
    raw as HttpHeadersConnectionInput,
  );
  const memoryLimitMb = readMemoryLimitMb(raw);

  const s3EndpointRaw = readString(raw, "s3Endpoint", "s3_endpoint");
  const s3Endpoint = s3EndpointRaw
    ? normalizeHttpUrl(s3EndpointRaw, "s3Endpoint")
    : undefined;
  const s3Region = readString(raw, "s3Region", "s3_region");
  if (s3Region) assertNoNullBytes(s3Region, "s3Region");
  const s3AccessKeyId = readString(raw, "s3AccessKeyId", "s3_access_key_id");
  if (s3AccessKeyId) assertNoNullBytes(s3AccessKeyId, "s3AccessKeyId");
  const s3SecretAccessKey = readString(
    raw,
    "s3SecretAccessKey",
    "s3_secret_access_key",
  );
  if (s3SecretAccessKey) {
    assertNoNullBytes(s3SecretAccessKey, "s3SecretAccessKey");
  }
  const s3SessionToken = readString(raw, "s3SessionToken", "s3_session_token");
  if (s3SessionToken) assertNoNullBytes(s3SessionToken, "s3SessionToken");
  const rawPathStyle = raw.s3ForcePathStyle ?? raw.s3_force_path_style;
  let s3ForcePathStyle: boolean | undefined;
  if (typeof rawPathStyle === "boolean") {
    s3ForcePathStyle = rawPathStyle;
  } else if (typeof rawPathStyle === "string" && rawPathStyle.trim()) {
    s3ForcePathStyle = rawPathStyle.trim().toLowerCase() !== "false";
  }

  const gcsCredentialsJson = readString(
    raw,
    "gcsCredentialsJson",
    "gcs_credentials_json",
  );
  if (gcsCredentialsJson) {
    assertNoNullBytes(gcsCredentialsJson, "gcsCredentialsJson");
  }
  const gcsProjectId = readString(raw, "gcsProjectId", "gcs_project_id");
  if (gcsProjectId) assertNoNullBytes(gcsProjectId, "gcsProjectId");

  return {
    catalogUrl,
    warehouse,
    authMethod,
    ...(oauth2ServerUri ? { oauth2ServerUri } : {}),
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(oauth2Scope ? { oauth2Scope } : {}),
    ...(token ? { token } : {}),
    ...(httpHeaders ? { httpHeaders } : {}),
    ...(memoryLimitMb !== undefined ? { memoryLimitMb } : {}),
    ...(s3Endpoint ? { s3Endpoint } : {}),
    ...(s3Region ? { s3Region } : {}),
    ...(s3AccessKeyId ? { s3AccessKeyId } : {}),
    ...(s3SecretAccessKey ? { s3SecretAccessKey } : {}),
    ...(s3SessionToken ? { s3SessionToken } : {}),
    ...(s3ForcePathStyle !== undefined ? { s3ForcePathStyle } : {}),
    ...(gcsCredentialsJson ? { gcsCredentialsJson } : {}),
    ...(gcsProjectId ? { gcsProjectId } : {}),
    catalogAlias: ICEBERG_CATALOG_ALIAS,
  };
}

/**
 * Generate the ordered list of DuckDB bootstrap SQL statements to configure
 * HTTP headers, Iceberg REST Catalog authentication, and attach the catalog.
 */
export function buildBootstrapSql(
  config: DuckDBIcebergConnectionConfig,
  databaseName?: string,
): string[] {
  const statements: string[] = [
    "SET allow_persistent_secrets = false",
    "SET allow_community_extensions = false",
  ];

  // Optional custom HTTP headers (e.g. Cloudflare Access Service Token or proxy auth)
  if (config.httpHeaders && Object.keys(config.httpHeaders).length > 0) {
    const entries = Object.entries(config.httpHeaders)
      .map(
        ([name, value]) =>
          `${escapeDuckDBString(name)}: ${escapeDuckDBString(value)}`,
      )
      .join(", ");
    statements.push(
      `CREATE OR REPLACE SECRET mako_iceberg_http (TYPE HTTP, EXTRA_HTTP_HEADERS MAP { ${entries} })`,
    );
  }

  const alias = quoteDuckDBIdentifier(
    config.catalogAlias || ICEBERG_CATALOG_ALIAS,
  );

  if (config.authMethod === "oauth2") {
    if (!config.clientId || !config.clientSecret) {
      throw new Error("OAuth2 config missing clientId or clientSecret");
    }
    const oauthUri =
      config.oauth2ServerUri ?? `${config.catalogUrl}/v1/oauth/tokens`;
    const parts = [
      "TYPE ICEBERG",
      `CLIENT_ID ${escapeDuckDBString(config.clientId)}`,
      `CLIENT_SECRET ${escapeDuckDBString(config.clientSecret)}`,
      `OAUTH2_SERVER_URI ${escapeDuckDBString(oauthUri)}`,
    ];
    if (config.oauth2Scope) {
      parts.push(`OAUTH2_SCOPE ${escapeDuckDBString(config.oauth2Scope)}`);
    }
    statements.push(
      `CREATE OR REPLACE SECRET mako_iceberg_auth (${parts.join(", ")})`,
    );
    statements.push(
      `ATTACH ${escapeDuckDBString(config.warehouse)} AS ${alias} (TYPE ICEBERG, ENDPOINT ${escapeDuckDBString(config.catalogUrl)}, SECRET mako_iceberg_auth)`,
    );
  } else if (config.authMethod === "bearer") {
    if (!config.token) {
      throw new Error("Bearer config missing token");
    }
    statements.push(
      `CREATE OR REPLACE SECRET mako_iceberg_auth (TYPE ICEBERG, TOKEN ${escapeDuckDBString(config.token)})`,
    );
    statements.push(
      `ATTACH ${escapeDuckDBString(config.warehouse)} AS ${alias} (TYPE ICEBERG, ENDPOINT ${escapeDuckDBString(config.catalogUrl)}, SECRET mako_iceberg_auth)`,
    );
  } else {
    statements.push(
      `ATTACH ${escapeDuckDBString(config.warehouse)} AS ${alias} (TYPE ICEBERG, ENDPOINT ${escapeDuckDBString(config.catalogUrl)}, AUTHORIZATION_TYPE 'none')`,
    );
  }

  // Note: intentionally do NOT run bare `USE "lake"` — Iceberg REST catalogs
  // rarely have a `main` schema, so `USE "lake"` fails with
  // `Catalog Error: SET schema: No catalog + schema named "lake" found.`
  // When a caller specifies a schema (e.g. `lake.iceberg_it` or `iceberg_it`),
  // run `USE "lake"."<schema>"` so relative (`table`) and two-part
  // (`<schema>.<table>`) references resolve against the attached catalog.
  const trimmedDb = databaseName?.trim();
  if (trimmedDb) {
    const aliasName = config.catalogAlias || ICEBERG_CATALOG_ALIAS;
    const prefix = `${aliasName}.`;
    const schemaName = trimmedDb.startsWith(prefix)
      ? trimmedDb.slice(prefix.length).trim()
      : trimmedDb;
    if (schemaName && schemaName !== aliasName) {
      statements.push(`USE ${alias}.${quoteDuckDBIdentifier(schemaName)}`);
    }
  }
  return statements;
}

/**
 * Scrub secret credential values from error messages before returning them to
 * callers or logs.
 */
export function redactConfigSecrets(
  message: string,
  config: DuckDBIcebergConnectionConfig,
): string {
  const secrets: string[] = [];
  if (config.clientSecret) secrets.push(config.clientSecret);
  if (config.token) secrets.push(config.token);
  if (config.s3SecretAccessKey) secrets.push(config.s3SecretAccessKey);
  if (config.s3SessionToken) secrets.push(config.s3SessionToken);
  if (config.gcsCredentialsJson) secrets.push(config.gcsCredentialsJson);
  if (config.httpHeaders) {
    for (const [name, value] of Object.entries(config.httpHeaders)) {
      if (value && isSensitiveHeaderName(name)) {
        secrets.push(value);
      }
    }
  }
  let sanitized = message;
  for (const secret of secrets) {
    if (secret.length > 0) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }
  return sanitized;
}
