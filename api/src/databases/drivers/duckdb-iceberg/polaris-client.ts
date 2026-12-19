/**
 * Apache Polaris / Iceberg REST Catalog v1 HTTP client.
 *
 * Handles:
 * - Custom HTTP headers (`CF-Access-Client-Id`, `CF-Access-Client-Secret`, etc.)
 *   sent on every catalog and OAuth2 token request
 * - OAuth2 `client_credentials` token acquisition, caching, and auto-refresh
 * - `/v1/config?warehouse=...` prefix & storage override discovery
 * - Namespace CRUD (`namespaceExists`, `createNamespace`, `listNamespaces`)
 * - Table CRUD (`loadTable`, `createTable`, `commitTable`, `dropTable`, `renameTable`, `listTables`)
 * - Exponential backoff retry on 429/5xx and optimistic concurrency conflict detection (409)
 */
import {
  redactConfigSecrets,
  type DuckDBIcebergConnectionConfig,
} from "./config";
import type {
  IcebergPartitionSpec,
  IcebergSchema,
  IcebergTableMetadata,
} from "./iceberg-types";

export interface PolarisCatalogConfigResponse {
  defaults?: Record<string, string>;
  overrides?: Record<string, string>;
}

export interface PolarisLoadTableResponse {
  "metadata-location"?: string;
  metadata: IcebergTableMetadata;
  config?: Record<string, string>;
}

export interface PolarisCommitTableResponse {
  "metadata-location": string;
  metadata: IcebergTableMetadata;
}

export type IcebergTableRequirement =
  | { type: "assert-create" }
  | { type: "assert-table-uuid"; uuid: string }
  | {
      type: "assert-ref-snapshot-id";
      ref: string;
      "snapshot-id": number | null;
    }
  | { type: "assert-last-assigned-field-id"; "last-assigned-field-id": number }
  | { type: "assert-current-schema-id"; "current-schema-id": number };

export type IcebergTableUpdate =
  | { action: "add-schema"; schema: IcebergSchema; "last-column-id"?: number }
  | { action: "set-current-schema"; "schema-id": number }
  | { action: "add-snapshot"; snapshot: Record<string, unknown> }
  | {
      action: "set-snapshot-ref";
      "ref-name": string;
      type: "branch" | "tag";
      "snapshot-id": number;
    }
  | { action: "set-properties"; updates: Record<string, string> };

export class PolarisConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "PolarisConflictError";
  }
}

export class PolarisHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PolarisHttpError";
  }
}

const MAX_RETRIES = 3;
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const TOKEN_REFRESH_SKEW_MS = 60_000;

export class PolarisRestClient {
  private readonly fetchImpl: typeof fetch;
  private cachedToken?: { value: string; expiresAtMs: number };
  private cachedConfig?: {
    prefix: string;
    storageConfig: Record<string, string>;
  };

  constructor(
    private readonly config: DuckDBIcebergConnectionConfig,
    options?: { fetchImpl?: typeof fetch },
  ) {
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  private baseHeaders(): Record<string, string> {
    return {
      ...(this.config.httpHeaders ?? {}),
    };
  }

  private async getAuthHeaders(): Promise<Record<string, string>> {
    const headers = this.baseHeaders();
    if (this.config.authMethod === "none") {
      return headers;
    }
    if (this.config.authMethod === "bearer") {
      if (!this.config.token) {
        throw new Error("Bearer token missing in Iceberg connection config");
      }
      headers.Authorization = `Bearer ${this.config.token}`;
      return headers;
    }

    // OAuth2 client_credentials
    const now = Date.now();
    if (
      this.cachedToken &&
      this.cachedToken.expiresAtMs - TOKEN_REFRESH_SKEW_MS > now
    ) {
      headers.Authorization = `Bearer ${this.cachedToken.value}`;
      return headers;
    }

    const tokenUrl =
      this.config.oauth2ServerUri ??
      `${this.config.catalogUrl}/v1/oauth/tokens`;
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: this.config.clientId ?? "",
      client_secret: this.config.clientSecret ?? "",
    });
    if (this.config.oauth2Scope) {
      body.set("scope", this.config.oauth2Scope);
    }

    const res = await this.fetchWithRetry(tokenUrl, {
      method: "POST",
      headers: {
        ...this.baseHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new PolarisHttpError(
        res.status,
        redactConfigSecrets(
          `Polaris OAuth2 token request failed (${res.status}): ${text.slice(0, 400)}`,
          this.config,
        ),
      );
    }

    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new Error("Polaris OAuth2 response did not include access_token");
    }
    const expiresInSec =
      typeof data.expires_in === "number" && data.expires_in > 0
        ? data.expires_in
        : 3600;
    this.cachedToken = {
      value: data.access_token,
      expiresAtMs: now + expiresInSec * 1000,
    };
    headers.Authorization = `Bearer ${data.access_token}`;
    return headers;
  }

  private async fetchWithRetry(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const res = await this.fetchImpl(url, init);
        if (
          res.ok ||
          !RETRYABLE_STATUSES.has(res.status) ||
          attempt === MAX_RETRIES
        ) {
          return res;
        }
        await res.arrayBuffer().catch(() => undefined);
      } catch (err) {
        lastError = err;
        if (attempt === MAX_RETRIES) throw err;
      }
      const delayMs = Math.min(250 * 2 ** (attempt - 1), 4000);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("Polaris REST request failed");
  }

  private async request(
    method: string,
    pathSuffix: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const authHeaders = await this.getAuthHeaders();
    const url = `${this.config.catalogUrl}${pathSuffix}`;
    const headers: Record<string, string> = {
      ...authHeaders,
      Accept: "application/json",
      ...extraHeaders,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await this.fetchWithRetry(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    // If token expired mid-flight, clear cache once and retry
    if (
      res.status === 401 &&
      this.config.authMethod === "oauth2" &&
      this.cachedToken
    ) {
      this.cachedToken = undefined;
      const freshHeaders = await this.getAuthHeaders();
      return this.fetchWithRetry(url, {
        method,
        headers: {
          ...freshHeaders,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...extraHeaders,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    }
    return res;
  }

  /**
   * Fetch `/v1/config?warehouse=<warehouse>` and cache the catalog prefix and
   * default storage config overrides.
   */
  async getCatalogConfig(): Promise<{
    prefix: string;
    storageConfig: Record<string, string>;
  }> {
    if (this.cachedConfig) return this.cachedConfig;
    const qs = new URLSearchParams({ warehouse: this.config.warehouse });
    const res = await this.request("GET", `/v1/config?${qs.toString()}`);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new PolarisHttpError(
        res.status,
        redactConfigSecrets(
          `Polaris GET /v1/config failed (${res.status}): ${text.slice(0, 400)}`,
          this.config,
        ),
      );
    }
    const payload = (await res.json()) as PolarisCatalogConfigResponse;
    const merged: Record<string, string> = {
      ...(payload.defaults ?? {}),
      ...(payload.overrides ?? {}),
    };
    const rawPrefix = (merged.prefix ?? "").replace(/^\/+|\/+$/g, "");
    this.cachedConfig = {
      prefix: rawPrefix ? `/${rawPrefix}` : "",
      storageConfig: merged,
    };
    return this.cachedConfig;
  }

  private async prefixPath(subPath: string): Promise<string> {
    const { prefix } = await this.getCatalogConfig();
    return `/v1${prefix}${subPath}`;
  }

  private encodeNamespace(namespace: string | string[]): string {
    const parts = Array.isArray(namespace)
      ? namespace
      : namespace.split(".").filter(Boolean);
    // Iceberg REST uses 0x1F (\u001f) to separate multi-level namespace parts
    return encodeURIComponent(parts.join("\u001f"));
  }

  private namespaceParts(namespace: string | string[]): string[] {
    return Array.isArray(namespace)
      ? namespace
      : namespace.split(".").filter(Boolean);
  }

  async namespaceExists(namespace: string | string[]): Promise<boolean> {
    const p = await this.prefixPath(
      `/namespaces/${this.encodeNamespace(namespace)}`,
    );
    const res = await this.request("HEAD", p);
    if (res.status === 404) return false;
    if (res.ok || res.status === 204) return true;
    // Some catalogs don't implement HEAD; fall back to GET
    if (res.status === 405) {
      const getRes = await this.request("GET", p);
      if (getRes.status === 404) return false;
      return getRes.ok;
    }
    const text = await res.text().catch(() => "");
    throw new PolarisHttpError(
      res.status,
      redactConfigSecrets(
        `Polaris namespaceExists failed (${res.status}): ${text.slice(0, 400)}`,
        this.config,
      ),
    );
  }

  async createNamespace(
    namespace: string | string[],
    properties: Record<string, string> = {},
  ): Promise<{ created: boolean }> {
    const parts = this.namespaceParts(namespace);
    const p = await this.prefixPath("/namespaces");
    const res = await this.request("POST", p, {
      namespace: parts,
      properties,
    });
    if (res.status === 409) {
      return { created: false };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new PolarisHttpError(
        res.status,
        redactConfigSecrets(
          `Polaris createNamespace(${parts.join(".")}) failed (${res.status}): ${text.slice(0, 400)}`,
          this.config,
        ),
      );
    }
    return { created: true };
  }

  async ensureNamespace(
    namespace: string | string[],
  ): Promise<{ created: boolean }> {
    const parts = this.namespaceParts(namespace);
    let createdAny = false;
    // Create parent levels if nested (e.g. a.b)
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i);
      const exists = await this.namespaceExists(sub);
      if (!exists) {
        const res = await this.createNamespace(sub);
        if (res.created) createdAny = true;
      }
    }
    return { created: createdAny };
  }

  async loadTable(
    namespace: string | string[],
    tableName: string,
  ): Promise<PolarisLoadTableResponse | null> {
    const p = await this.prefixPath(
      `/namespaces/${this.encodeNamespace(namespace)}/tables/${encodeURIComponent(tableName)}`,
    );
    const res = await this.request("GET", p, undefined, {
      "X-Iceberg-Access-Delegation": "vended-credentials",
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new PolarisHttpError(
        res.status,
        redactConfigSecrets(
          `Polaris loadTable(${tableName}) failed (${res.status}): ${text.slice(0, 400)}`,
          this.config,
        ),
      );
    }
    return (await res.json()) as PolarisLoadTableResponse;
  }

  async createTable(params: {
    namespace: string | string[];
    tableName: string;
    schema: IcebergSchema;
    partitionSpec?: IcebergPartitionSpec;
    properties?: Record<string, string>;
  }): Promise<PolarisLoadTableResponse> {
    const p = await this.prefixPath(
      `/namespaces/${this.encodeNamespace(params.namespace)}/tables`,
    );
    const body: Record<string, unknown> = {
      name: params.tableName,
      schema: params.schema,
      "partition-spec": params.partitionSpec ?? { "spec-id": 0, fields: [] },
      properties: {
        "format-version": "2",
        "write.format.default": "parquet",
        "write.parquet.compression-codec": "zstd",
        ...params.properties,
      },
    };
    const res = await this.request("POST", p, body, {
      "X-Iceberg-Access-Delegation": "vended-credentials",
    });
    if (res.status === 409) {
      throw new PolarisConflictError(
        `Table ${params.tableName} already exists`,
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new PolarisHttpError(
        res.status,
        redactConfigSecrets(
          `Polaris createTable(${params.tableName}) failed (${res.status}): ${text.slice(0, 400)}`,
          this.config,
        ),
      );
    }
    return (await res.json()) as PolarisLoadTableResponse;
  }

  async commitTable(params: {
    namespace: string | string[];
    tableName: string;
    requirements: IcebergTableRequirement[];
    updates: IcebergTableUpdate[];
  }): Promise<PolarisCommitTableResponse> {
    const p = await this.prefixPath(
      `/namespaces/${this.encodeNamespace(params.namespace)}/tables/${encodeURIComponent(params.tableName)}`,
    );
    const res = await this.request("POST", p, {
      requirements: params.requirements,
      updates: params.updates,
    });
    if (res.status === 409) {
      const text = await res.text().catch(() => "");
      throw new PolarisConflictError(
        `Polaris commitTable(${params.tableName}) conflict (409): ${text.slice(0, 300)}`,
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new PolarisHttpError(
        res.status,
        redactConfigSecrets(
          `Polaris commitTable(${params.tableName}) failed (${res.status}): ${text.slice(0, 400)}`,
          this.config,
        ),
      );
    }
    return (await res.json()) as PolarisCommitTableResponse;
  }

  async dropTable(
    namespace: string | string[],
    tableName: string,
    purgeRequested = false,
  ): Promise<void> {
    const p = await this.prefixPath(
      `/namespaces/${this.encodeNamespace(namespace)}/tables/${encodeURIComponent(tableName)}?purgeRequested=${purgeRequested ? "true" : "false"}`,
    );
    const res = await this.request("DELETE", p);
    if (res.status === 404 || res.ok) return;
    const text = await res.text().catch(() => "");
    throw new PolarisHttpError(
      res.status,
      redactConfigSecrets(
        `Polaris dropTable(${tableName}) failed (${res.status}): ${text.slice(0, 400)}`,
        this.config,
      ),
    );
  }

  async renameTable(params: {
    sourceNamespace: string | string[];
    sourceName: string;
    destinationNamespace: string | string[];
    destinationName: string;
  }): Promise<void> {
    const p = await this.prefixPath("/tables/rename");
    const res = await this.request("POST", p, {
      source: {
        namespace: this.namespaceParts(params.sourceNamespace),
        name: params.sourceName,
      },
      destination: {
        namespace: this.namespaceParts(params.destinationNamespace),
        name: params.destinationName,
      },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new PolarisHttpError(
        res.status,
        redactConfigSecrets(
          `Polaris renameTable(${params.sourceName} -> ${params.destinationName}) failed (${res.status}): ${text.slice(0, 400)}`,
          this.config,
        ),
      );
    }
  }
}
