/**
 * Direct object storage client for Iceberg EL writes (Parquet data files,
 * Avro manifests, Avro manifest lists, and metadata JSON).
 *
 * Supports:
 * - S3-compatible stores (Hetzner fsn1 S3, MinIO, R2, AWS S3) via native
 *   AWS Signature Version 4 (SigV4) with custom endpoint, path-style access,
 *   non-STS static credentials, and optional Polaris vended STS session tokens.
 * - Google Cloud Storage (`gs://`) via Polaris vended OAuth2 bearer tokens
 *   (`gcs.oauth2.token`) or `@google-cloud/storage` service account / ADC.
 */
import { createHash, createHmac } from "node:crypto";
import { googleToken } from "../../../connections/google-service-account";
import type { DuckDBIcebergConnectionConfig } from "./config";

export interface ObjectStorageClient {
  putObject(uri: string, body: Uint8Array, contentType?: string): Promise<void>;
  getObject(uri: string): Promise<Uint8Array>;
  deleteObject(uri: string): Promise<void>;
  headObject(uri: string): Promise<{ exists: boolean; size?: number }>;
}

export interface StorageConfigOverrides {
  /** Table- or catalog-level `config` map returned by Polaris REST. */
  catalogConfig?: Record<string, string>;
  /** Optional fetch implementation for unit tests. */
  fetchImpl?: typeof fetch;
}

export interface ParsedObjectUri {
  scheme: "s3" | "gcs";
  bucket: string;
  key: string;
}

const MAX_RETRIES = 3;
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export function parseObjectUri(uri: string): ParsedObjectUri {
  const trimmed = uri.trim();
  const s3Match = /^s3[an]?:\/\/([^/]+)\/(.*)$/i.exec(trimmed);
  if (s3Match) {
    return { scheme: "s3", bucket: s3Match[1], key: s3Match[2] };
  }
  const gcsMatch = /^gs:\/\/([^/]+)\/(.*)$/i.exec(trimmed);
  if (gcsMatch) {
    return { scheme: "gcs", bucket: gcsMatch[1], key: gcsMatch[2] };
  }
  throw new Error(
    `Unsupported Iceberg storage URI "${trimmed}" (expected s3://, s3a://, or gs://)`,
  );
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3Path(pathSegments: string): string {
  return pathSegments
    .split("/")
    .map(seg => encodeRfc3986(seg))
    .join("/");
}

export interface ResolvedS3Config {
  endpoint?: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  forcePathStyle: boolean;
}

export function resolveS3Config(
  conn: DuckDBIcebergConnectionConfig,
  catalogConfig?: Record<string, string>,
): ResolvedS3Config {
  const endpoint =
    conn.s3Endpoint ||
    catalogConfig?.["s3.endpoint"] ||
    catalogConfig?.["client.endpoint"];
  const region =
    conn.s3Region ||
    catalogConfig?.["s3.region"] ||
    catalogConfig?.["client.region"] ||
    "us-east-1";
  const accessKeyId =
    conn.s3AccessKeyId ||
    catalogConfig?.["s3.access-key-id"] ||
    catalogConfig?.["aws.access-key-id"] ||
    "";
  const secretAccessKey =
    conn.s3SecretAccessKey ||
    catalogConfig?.["s3.secret-access-key"] ||
    catalogConfig?.["aws.secret-access-key"] ||
    "";
  const sessionToken =
    conn.s3SessionToken ||
    catalogConfig?.["s3.session-token"] ||
    catalogConfig?.["aws.session-token"];

  const catalogPathStyle = catalogConfig?.["s3.path-style-access"];
  const forcePathStyle =
    conn.s3ForcePathStyle !== undefined
      ? conn.s3ForcePathStyle
      : catalogPathStyle !== undefined
        ? catalogPathStyle.toLowerCase() !== "false"
        : Boolean(endpoint);

  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      "S3 credentials not found: configure s3AccessKeyId/s3SecretAccessKey on the connection or enable Polaris credential vending",
    );
  }

  return {
    endpoint: endpoint ? endpoint.replace(/\/+$/, "") : undefined,
    region,
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
    forcePathStyle,
  };
}

export function buildS3RequestUrl(
  s3: ResolvedS3Config,
  bucket: string,
  key: string,
): { url: string; host: string; canonicalUri: string } {
  const cleanKey = key.replace(/^\/+/, "");
  if (s3.endpoint) {
    const ep = new URL(s3.endpoint);
    const basePath = ep.pathname.replace(/\/+$/, "");
    if (s3.forcePathStyle) {
      const canonicalUri = `${basePath}/${encodeRfc3986(bucket)}/${encodeS3Path(cleanKey)}`;
      return {
        url: `${ep.origin}${canonicalUri}`,
        host: ep.host,
        canonicalUri,
      };
    }
    const host = `${bucket}.${ep.host}`;
    const canonicalUri = `${basePath}/${encodeS3Path(cleanKey)}`;
    return {
      url: `${ep.protocol}//${host}${canonicalUri}`,
      host,
      canonicalUri,
    };
  }

  if (s3.forcePathStyle) {
    const host = `s3.${s3.region}.amazonaws.com`;
    const canonicalUri = `/${encodeRfc3986(bucket)}/${encodeS3Path(cleanKey)}`;
    return { url: `https://${host}${canonicalUri}`, host, canonicalUri };
  }

  const host = `${bucket}.s3.${s3.region}.amazonaws.com`;
  const canonicalUri = `/${encodeS3Path(cleanKey)}`;
  return { url: `https://${host}${canonicalUri}`, host, canonicalUri };
}

export function signS3Request(params: {
  method: "PUT" | "GET" | "HEAD" | "DELETE";
  s3: ResolvedS3Config;
  bucket: string;
  key: string;
  payload: Uint8Array;
  contentType?: string;
  now?: Date;
}): { url: string; headers: Record<string, string> } {
  const { method, s3, bucket, key, payload, contentType } = params;
  const now = params.now ?? new Date();
  const { url, host, canonicalUri } = buildS3RequestUrl(s3, bucket, key);

  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(payload);

  const rawHeaders: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (contentType) {
    rawHeaders["content-type"] = contentType;
  }
  if (s3.sessionToken) {
    rawHeaders["x-amz-security-token"] = s3.sessionToken;
  }

  const sortedKeys = Object.keys(rawHeaders).sort();
  const canonicalHeaders = sortedKeys
    .map(k => `${k}:${rawHeaders[k].trim()}\n`)
    .join("");
  const signedHeaders = sortedKeys.join(";");

  const canonicalRequest = [
    method,
    canonicalUri,
    "", // canonical query string
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${s3.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${s3.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, s3.region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning)
    .update(stringToSign)
    .digest("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${s3.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders: Record<string, string> = {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    Authorization: authorization,
  };
  if (contentType) outHeaders["Content-Type"] = contentType;
  if (s3.sessionToken) outHeaders["x-amz-security-token"] = s3.sessionToken;

  return { url, headers: outHeaders };
}

async function fetchWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await fetchImpl(url, init);
      if (
        response.ok ||
        !RETRYABLE_STATUSES.has(response.status) ||
        attempt === MAX_RETRIES
      ) {
        return response;
      }
      await response.arrayBuffer().catch(() => undefined);
    } catch (err) {
      lastError = err;
      if (attempt === MAX_RETRIES) throw err;
    }
    const delayMs = Math.min(250 * 2 ** (attempt - 1), 4000);
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Object storage request failed");
}

const GCS_SCOPE = "https://www.googleapis.com/auth/devstorage.read_write";

async function resolveGcsBearerToken(
  conn: DuckDBIcebergConnectionConfig,
  catalogConfig?: Record<string, string>,
): Promise<string> {
  if (conn.gcsCredentialsJson) {
    return googleToken(conn.gcsCredentialsJson, {
      kind: "access",
      scopes: [GCS_SCOPE],
    });
  }
  const vended = catalogConfig?.["gcs.oauth2.token"];
  if (vended) return vended;
  throw new Error(
    "GCS credentials not found: configure gcsCredentialsJson on the connection or enable Polaris GCS credential vending",
  );
}

export function createObjectStorageClient(
  conn: DuckDBIcebergConnectionConfig,
  overrides: StorageConfigOverrides = {},
): ObjectStorageClient {
  const fetchImpl = overrides.fetchImpl ?? fetch;
  const catalogConfig = overrides.catalogConfig;

  return {
    async putObject(
      uri: string,
      body: Uint8Array,
      contentType = "application/octet-stream",
    ): Promise<void> {
      const parsed = parseObjectUri(uri);
      if (parsed.scheme === "s3") {
        const s3 = resolveS3Config(conn, catalogConfig);
        const signed = signS3Request({
          method: "PUT",
          s3,
          bucket: parsed.bucket,
          key: parsed.key,
          payload: body,
          contentType,
        });
        const res = await fetchWithRetry(fetchImpl, signed.url, {
          method: "PUT",
          headers: signed.headers,
          body: Buffer.from(body),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(
            `S3 PUT ${uri} failed (${res.status}): ${text.slice(0, 400)}`,
          );
        }
        return;
      }

      const bearer = await resolveGcsBearerToken(conn, catalogConfig);
      const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(parsed.bucket)}/o?uploadType=media&name=${encodeURIComponent(parsed.key)}`;
      const res = await fetchWithRetry(fetchImpl, url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": contentType,
        },
        body: Buffer.from(body),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `GCS PUT ${uri} failed (${res.status}): ${text.slice(0, 400)}`,
        );
      }
    },

    async getObject(uri: string): Promise<Uint8Array> {
      const parsed = parseObjectUri(uri);
      if (parsed.scheme === "s3") {
        const s3 = resolveS3Config(conn, catalogConfig);
        const signed = signS3Request({
          method: "GET",
          s3,
          bucket: parsed.bucket,
          key: parsed.key,
          payload: new Uint8Array(0),
        });
        const res = await fetchWithRetry(fetchImpl, signed.url, {
          method: "GET",
          headers: signed.headers,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(
            `S3 GET ${uri} failed (${res.status}): ${text.slice(0, 400)}`,
          );
        }
        return new Uint8Array(await res.arrayBuffer());
      }

      const bearer = await resolveGcsBearerToken(conn, catalogConfig);
      const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(parsed.bucket)}/o/${encodeURIComponent(parsed.key)}?alt=media`;
      const res = await fetchWithRetry(fetchImpl, url, {
        method: "GET",
        headers: { Authorization: `Bearer ${bearer}` },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `GCS GET ${uri} failed (${res.status}): ${text.slice(0, 400)}`,
        );
      }
      return new Uint8Array(await res.arrayBuffer());
    },

    async deleteObject(uri: string): Promise<void> {
      const parsed = parseObjectUri(uri);
      if (parsed.scheme === "s3") {
        const s3 = resolveS3Config(conn, catalogConfig);
        const signed = signS3Request({
          method: "DELETE",
          s3,
          bucket: parsed.bucket,
          key: parsed.key,
          payload: new Uint8Array(0),
        });
        const res = await fetchWithRetry(fetchImpl, signed.url, {
          method: "DELETE",
          headers: signed.headers,
        });
        if (!res.ok && res.status !== 404) {
          const text = await res.text().catch(() => "");
          throw new Error(
            `S3 DELETE ${uri} failed (${res.status}): ${text.slice(0, 400)}`,
          );
        }
        return;
      }

      const bearer = await resolveGcsBearerToken(conn, catalogConfig);
      const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(parsed.bucket)}/o/${encodeURIComponent(parsed.key)}`;
      const res = await fetchWithRetry(fetchImpl, url, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${bearer}` },
      });
      if (!res.ok && res.status !== 404) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `GCS DELETE ${uri} failed (${res.status}): ${text.slice(0, 400)}`,
        );
      }
    },

    async headObject(uri: string): Promise<{ exists: boolean; size?: number }> {
      const parsed = parseObjectUri(uri);
      if (parsed.scheme === "s3") {
        const s3 = resolveS3Config(conn, catalogConfig);
        const signed = signS3Request({
          method: "HEAD",
          s3,
          bucket: parsed.bucket,
          key: parsed.key,
          payload: new Uint8Array(0),
        });
        const res = await fetchWithRetry(fetchImpl, signed.url, {
          method: "HEAD",
          headers: signed.headers,
        });
        if (res.status === 404) return { exists: false };
        if (!res.ok) {
          throw new Error(`S3 HEAD ${uri} failed (${res.status})`);
        }
        const len = res.headers.get("content-length");
        return { exists: true, size: len ? Number(len) : undefined };
      }

      const bearer = await resolveGcsBearerToken(conn, catalogConfig);
      const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(parsed.bucket)}/o/${encodeURIComponent(parsed.key)}`;
      const res = await fetchWithRetry(fetchImpl, url, {
        method: "GET",
        headers: { Authorization: `Bearer ${bearer}` },
      });
      if (res.status === 404) return { exists: false };
      if (!res.ok) {
        throw new Error(`GCS HEAD ${uri} failed (${res.status})`);
      }
      const meta = (await res.json()) as { size?: string };
      return {
        exists: true,
        size: meta.size ? Number(meta.size) : undefined,
      };
    },
  };
}
