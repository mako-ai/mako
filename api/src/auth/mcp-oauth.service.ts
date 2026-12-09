/**
 * OAuth 2.1 authorization-server logic for the Mako MCP endpoint.
 *
 * Public clients only (token_endpoint_auth_method "none") with mandatory
 * PKCE S256 — exactly what the MCP spec's auth profile and every major MCP
 * client (Claude, Cursor, Codex) implement. Tokens are opaque `mcpat_`/
 * `mcprt_` strings. Every grant carries the full MCP scope set
 * (MCP_OAUTH_SCOPES) at consent time: connecting a client gives it everything
 * its owner's workspace role allows, with no per-permission consent option.
 * Roles, not scopes, keep viewers read-only. A refresh never widens a grant
 * beyond what was consented, and refresh tokens expire after an idle period.
 */
import * as crypto from "crypto";
import Redis from "ioredis";

import { loggers } from "../logging";
import { BoundedMap } from "../utils/bounded-map";
import { BASE_REDIS_OPTIONS } from "../utils/redis";
import {
  workspaceRepo,
  type McpConnectionSummary,
} from "../repositories/workspaces";
import {
  INTERNAL_WORKSPACE_API_KEY_SCOPES,
  type WorkspaceApiKeyScope,
  resolveWorkspaceApiKeyScopes,
} from "./api-key-scopes";

export type { McpConnectionSummary };

export const MCP_ACCESS_TOKEN_PREFIX = "mcpat_";
const MCP_REFRESH_TOKEN_PREFIX = "mcprt_";
const CLIENT_ID_PREFIX = "mcpc_";

const AUTH_CODE_TTL_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
// Session-minted Desktop ACP grants expire 30 days after minting, fixed.
const ACP_GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_REFRESH_GRACE_SECONDS = 60;
const MAX_REFRESH_GRACE_SECONDS = 300;
const GRACE_CACHE_MAX_ENTRIES = 10_000;
const GRACE_RACE_RETRY_DELAYS_MS = [50, 50, 50];
const GRACE_KEY_DOMAIN = "mcp-refresh-grace-key-v1";

const logger = loggers.auth();

/**
 * OAuth 2.1 `invalid_grant` error (caller's code or refresh token is invalid,
 * expired, revoked, or mismatched). Routes map this to HTTP 400 `invalid_grant`,
 * while unexpected infrastructure errors (e.g. transient DB failures during a
 * rollout) map to HTTP 503 `temporarily_unavailable` so clients retry instead
 * of deleting their stored credentials.
 */
export class McpOAuthGrantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpOAuthGrantError";
  }
}

/**
 * Bounded grace window for concurrent multi-process refresh on the same
 * `(clientId, refreshToken)` (e.g. multiple IDE/CLI tabs sharing one token
 * file). Within this window, replaying the previous refresh token (1 generation
 * back only, same client only, while the rotated token is still live and
 * unrevoked in Postgres) returns the already-rotated pair instead of stranding
 * sibling processes with `invalid_grant`.
 *
 * `MCP_REFRESH_GRACE_SECONDS` overrides the 60 s default; `0` disables grace.
 */
export function refreshGraceTtlMs(): number {
  const raw = process.env.MCP_REFRESH_GRACE_SECONDS;
  const seconds =
    raw === undefined || raw === ""
      ? DEFAULT_REFRESH_GRACE_SECONDS
      : Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return DEFAULT_REFRESH_GRACE_SECONDS * 1000;
  }
  return Math.floor(Math.min(seconds, MAX_REFRESH_GRACE_SECONDS) * 1000);
}

interface RefreshGraceCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

function createMemoryRefreshGraceCache(): RefreshGraceCache {
  const map = new BoundedMap<string, { value: string; expiresAt: number }>({
    maxEntries: GRACE_CACHE_MAX_ENTRIES,
  });
  return {
    async get(key) {
      const entry = map.get(key);
      if (!entry) return null;
      if (Date.now() >= entry.expiresAt) {
        map.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key, value, ttlSeconds) {
      map.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    },
  };
}

function createRedisRefreshGraceCache(url: string): RefreshGraceCache {
  const redis = new Redis(url, {
    ...BASE_REDIS_OPTIONS,
    maxRetriesPerRequest: 1,
    // Keep offline queue enabled so the very first refresh on a freshly booted
    // pod waits for the initial TCP handshake (~1 ms) instead of dropping the
    // SET into pod-local memory while the connection is still connecting.
    enableOfflineQueue: true,
    connectTimeout: 2000,
    commandTimeout: 2000,
  });
  redis.on("error", error =>
    logger.warn("MCP OAuth refresh grace redis error", {
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  const fallback = createMemoryRefreshGraceCache();
  return {
    async get(key) {
      try {
        return await redis.get(key);
      } catch {
        return fallback.get(key);
      }
    },
    async set(key, value, ttlSeconds) {
      try {
        await redis.set(key, value, "EX", ttlSeconds);
      } catch {
        await fallback.set(key, value, ttlSeconds);
      }
    },
  };
}

let sharedGraceCache: RefreshGraceCache | null = null;
function getRefreshGraceCache(): RefreshGraceCache {
  if (!sharedGraceCache) {
    sharedGraceCache = process.env.REDIS_URL
      ? createRedisRefreshGraceCache(process.env.REDIS_URL)
      : createMemoryRefreshGraceCache();
  }
  return sharedGraceCache;
}

// Warm the Valkey connection on startup in multi-pod prod so the first refresh
// hits an already-ready socket.
if (process.env.REDIS_URL) {
  getRefreshGraceCache();
}

/** Test seam: drop the singleton grace cache so each test starts clean. */
export function resetMcpRefreshGraceCacheForTests(): void {
  sharedGraceCache = null;
}

interface CachedRotatedGrant {
  accessToken: string;
  refreshToken: string;
  graceUntilMs: number;
}

function graceCacheKey(clientId: string, oldRefreshToken: string): string {
  return `mcp:oauth:refresh-grace:${sha256(`${clientId}:${oldRefreshToken}`)}`;
}

/**
 * Derive a domain-separated AES-256 key from `oldRefreshToken` so the key is
 * cryptographically independent of `sha256(oldRefreshToken)` stored in
 * Postgres `mcp_oauth_tokens.refresh_token_hash`.
 */
function deriveGraceKey(oldRefreshToken: string): Buffer {
  return crypto
    .createHmac("sha256", oldRefreshToken)
    .update(GRACE_KEY_DOMAIN)
    .digest();
}

/**
 * Encrypt the rotated token pair with a domain-separated HMAC key derived from
 * `oldRefreshToken` and `clientId` as AAD. Even read access to both Postgres
 * (which only holds `sha256(oldRefreshToken)`) and Valkey cannot recover the
 * rotated tokens without possessing the plaintext `oldRefreshToken`.
 */
function sealGracePayload(
  clientId: string,
  oldRefreshToken: string,
  payload: CachedRotatedGrant,
): string {
  const key = deriveGraceKey(oldRefreshToken);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(clientId, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
}

function openGracePayload(
  clientId: string,
  oldRefreshToken: string,
  sealed: string,
): CachedRotatedGrant | null {
  const parts = sealed.split(".");
  if (parts.length !== 3) return null;
  try {
    const key = deriveGraceKey(oldRefreshToken);
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const ciphertext = Buffer.from(parts[2], "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(clientId, "utf8"));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
    const parsed = JSON.parse(plain) as Partial<CachedRotatedGrant>;
    if (
      typeof parsed.accessToken !== "string" ||
      typeof parsed.refreshToken !== "string" ||
      typeof parsed.graceUntilMs !== "number"
    ) {
      return null;
    }
    return parsed as CachedRotatedGrant;
  } catch {
    return null;
  }
}

/**
 * Idle lifetime of a browser-authorized refresh token, SLIDING: every refresh
 * rotates the token and pushes the expiry out again, so a client in regular
 * use never notices, while a leaked `mcprt_` stops working once it has sat
 * unused this long. (Grants used to be renewable forever, which made a leaked
 * refresh token a permanent foothold.)
 *
 * `MCP_REFRESH_TOKEN_IDLE_DAYS` overrides the default of 30; `0` restores
 * never-expiring grants.
 */
export function refreshIdleTtlMs(): number | null {
  const raw = process.env.MCP_REFRESH_TOKEN_IDLE_DAYS;
  const days = raw === undefined || raw === "" ? 30 : Number(raw);
  if (!Number.isFinite(days) || days < 0) {
    return 30 * DAY_MS;
  }
  return days === 0 ? null : days * DAY_MS;
}

function refreshExpiryFields(clientId: string): { refreshExpiresAt?: Date } {
  if (clientId === ACP_MCP_CLIENT_ID) {
    return { refreshExpiresAt: new Date(Date.now() + ACP_GRANT_TTL_MS) };
  }
  const idle = refreshIdleTtlMs();
  return idle === null ? {} : { refreshExpiresAt: new Date(Date.now() + idle) };
}

/** Avoid a write per MCP request: bump lastUsedAt at most once a minute. */
const LAST_USED_WRITE_INTERVAL_MS = 60 * 1000;

const MAX_REDIRECT_URIS = 10;

/** The scopes every browser OAuth grant carries (see parseMcpOAuthScopes). */
export const MCP_OAUTH_SCOPES = [
  "mcp",
  "query:read",
  "warehouse:write",
  "connections:write",
  "connections:manage",
  "workflows:run",
] as const satisfies readonly WorkspaceApiKeyScope[];

/**
 * The scopes an OAuth grant carries: always the full MCP set, whatever the
 * client asked for. The `scope` parameter is accepted (older CLIs send
 * `warehouse:write`, the reference MCP SDK adds `offline_access`) but no
 * longer narrows or widens anything; the token response reports this set.
 */
export function parseMcpOAuthScopes(_value?: string): WorkspaceApiKeyScope[] {
  return [...MCP_OAUTH_SCOPES];
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken(prefix: string): string {
  return `${prefix}${crypto.randomBytes(32).toString("base64url")}`;
}

/**
 * Redirect URIs we accept at registration time: https anywhere, http only on
 * loopback (RFC 8252 native-app flows), or a custom app scheme (e.g.
 * cursor://…). Anything else is refused.
 */
export function isAllowedRedirectUri(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") {
    return true;
  }
  if (parsed.protocol === "http:") {
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]"
    );
  }
  // Custom scheme (native apps). Require an opaque or host part so bare
  // schemes like "javascript:" don't slip through.
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:$/.test(parsed.protocol) && uri.length > 8;
}

export async function registerOAuthClient(input: {
  clientName?: string;
  redirectUris: string[];
}): Promise<{ clientId: string; redirectUris: string[] }> {
  if (
    input.redirectUris.length === 0 ||
    input.redirectUris.length > MAX_REDIRECT_URIS
  ) {
    throw new Error("redirect_uris must contain between 1 and 10 entries");
  }
  for (const uri of input.redirectUris) {
    if (!isAllowedRedirectUri(uri)) {
      throw new Error(`Unsupported redirect_uri: ${uri}`);
    }
  }
  const clientId = randomToken(CLIENT_ID_PREFIX).slice(0, 40);
  await workspaceRepo.createMcpClient({
    clientId,
    clientName: input.clientName?.slice(0, 200),
    redirectUris: input.redirectUris,
  });
  return { clientId, redirectUris: input.redirectUris };
}

export async function getOAuthClient(clientId: string) {
  return workspaceRepo.findMcpClient(clientId);
}

export async function createAuthorizationCode(input: {
  clientId: string;
  userId: string;
  workspaceId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: WorkspaceApiKeyScope[];
}): Promise<string> {
  const code = randomToken("mcpac_");
  await workspaceRepo.createMcpCode({
    codeHash: sha256(code),
    clientId: input.clientId,
    userId: input.userId,
    workspaceId: input.workspaceId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    scopes: input.scopes,
    expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
  });
  return code;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  scopes: string[];
  agentSessionId?: string;
}

async function issueTokens(grant: {
  clientId: string;
  userId: string;
  workspaceId: string;
  scopes: string[];
  agentSessionId?: string;
}): Promise<IssuedTokens> {
  const accessToken = randomToken(MCP_ACCESS_TOKEN_PREFIX);
  const refreshToken = randomToken(MCP_REFRESH_TOKEN_PREFIX);
  await workspaceRepo.createMcpToken({
    accessTokenHash: sha256(accessToken),
    refreshTokenHash: sha256(refreshToken),
    clientId: grant.clientId,
    userId: grant.userId,
    workspaceId: grant.workspaceId,
    agentSessionId: grant.agentSessionId,
    scopes: grant.scopes,
    accessExpiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_MS),
    ...refreshExpiryFields(grant.clientId),
  });
  return {
    accessToken,
    refreshToken,
    expiresInSeconds: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    scopes: grant.scopes,
    agentSessionId: grant.agentSessionId,
  };
}

/** Fixed public client used when Mako attaches `/api/mcp` to an ACP session. */
export const ACP_MCP_CLIENT_ID = "mako-acp-local";
export const ACP_MCP_CLIENT_NAME = "Mako Coding Agent (ACP)";

async function ensureAcpMcpClient(): Promise<void> {
  await workspaceRepo.ensureMcpClient({
    clientId: ACP_MCP_CLIENT_ID,
    clientName: ACP_MCP_CLIENT_NAME,
    // Session-minted grants never use the authorize redirect; keep a valid
    // loopback URI so the client row satisfies registration constraints.
    // Public /authorize must reject this clientId (session-mint only).
    redirectUris: ["http://127.0.0.1/acp-callback"],
  });
}

/**
 * Mint a short-lived MCP access token for the signed-in user so Local Agent
 * can attach Mako's HTTP MCP server on ACP `session/new`.
 */
export async function mintMcpAccessTokenForUser(input: {
  userId: string;
  workspaceId: string;
}): Promise<IssuedTokens> {
  await ensureAcpMcpClient();
  const agentSessionId = crypto.randomUUID();
  return issueTokens({
    clientId: ACP_MCP_CLIENT_ID,
    userId: input.userId,
    workspaceId: input.workspaceId,
    scopes: [...MCP_OAUTH_SCOPES],
    agentSessionId,
  });
}

/** PKCE S256: base64url(sha256(verifier)) must equal the stored challenge. */
function verifyPkce(codeVerifier: string, codeChallenge: string): boolean {
  const computed = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return (
    computed.length === codeChallenge.length &&
    crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(codeChallenge))
  );
}

export async function exchangeAuthorizationCode(input: {
  code: string;
  clientId: string;
  redirectUri?: string;
  codeVerifier: string;
}): Promise<IssuedTokens> {
  // Atomically claim the code so a replayed request can never win the race.
  const record = await workspaceRepo.redeemMcpCodeOnce(sha256(input.code));
  if (!record) {
    throw new McpOAuthGrantError("invalid_grant: unknown or expired code");
  }
  if (record.clientId !== input.clientId) {
    throw new McpOAuthGrantError(
      "invalid_grant: code was issued to a different client",
    );
  }
  if (input.redirectUri && record.redirectUri !== input.redirectUri) {
    throw new McpOAuthGrantError("invalid_grant: redirect_uri mismatch");
  }
  if (!verifyPkce(input.codeVerifier, record.codeChallenge)) {
    throw new McpOAuthGrantError("invalid_grant: PKCE verification failed");
  }
  return issueTokens({
    clientId: record.clientId,
    userId: record.userId,
    workspaceId: record.workspaceId,
    scopes: record.scopes,
  });
}

export async function refreshAccessToken(input: {
  refreshToken: string;
  clientId: string;
}): Promise<IssuedTokens> {
  if (input.clientId === ACP_MCP_CLIENT_ID) {
    throw new McpOAuthGrantError(
      "invalid_grant: session-minted tokens cannot be refreshed",
    );
  }
  const accessToken = randomToken(MCP_ACCESS_TOKEN_PREFIX);
  const refreshToken = randomToken(MCP_REFRESH_TOKEN_PREFIX);
  const idle = refreshIdleTtlMs();
  const graceMs = refreshGraceTtlMs();
  const now = new Date();
  const record = await workspaceRepo.rotateMcpRefreshToken({
    currentRefreshTokenHash: sha256(input.refreshToken),
    clientId: input.clientId,
    newAccessTokenHash: sha256(accessToken),
    newRefreshTokenHash: sha256(refreshToken),
    newAccessExpiresAt: new Date(now.getTime() + ACCESS_TOKEN_TTL_MS),
    newRefreshExpiresAt: idle === null ? null : new Date(now.getTime() + idle),
    stripScopes: INTERNAL_WORKSPACE_API_KEY_SCOPES,
    now,
  });
  if (record) {
    if (graceMs > 0) {
      const sealed = sealGracePayload(input.clientId, input.refreshToken, {
        accessToken,
        refreshToken,
        graceUntilMs: now.getTime() + graceMs,
      });
      await getRefreshGraceCache().set(
        graceCacheKey(input.clientId, input.refreshToken),
        sealed,
        Math.max(1, Math.ceil(graceMs / 1000)),
      );
    }
    return {
      accessToken,
      refreshToken,
      expiresInSeconds: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      scopes: record.scopes,
      agentSessionId: record.agentSessionId,
    };
  }

  // Concurrent multi-process refresh grace: if another process sharing this
  // credential rotated `input.refreshToken` within `graceMs`, return the
  // already-rotated pair — strictly 1 generation back, same clientId, and only
  // while that rotated token is still live and unrevoked in Postgres.
  if (graceMs > 0) {
    const cache = getRefreshGraceCache();
    const key = graceCacheKey(input.clientId, input.refreshToken);
    let sealed = await cache.get(key);
    for (const delayMs of GRACE_RACE_RETRY_DELAYS_MS) {
      if (sealed) break;
      await new Promise(resolve => setTimeout(resolve, delayMs));
      sealed = await cache.get(key);
    }
    if (sealed) {
      const cached = openGracePayload(
        input.clientId,
        input.refreshToken,
        sealed,
      );
      const checkNow = new Date();
      if (cached && checkNow.getTime() < cached.graceUntilMs) {
        const live = await workspaceRepo.findValidMcpTokenByAccessHash(
          sha256(cached.accessToken),
          checkNow,
        );
        if (live && live.clientId === input.clientId) {
          return {
            accessToken: cached.accessToken,
            refreshToken: cached.refreshToken,
            expiresInSeconds: Math.max(
              1,
              Math.floor(
                (live.accessExpiresAt.getTime() - checkNow.getTime()) / 1000,
              ),
            ),
            scopes: live.scopes,
            agentSessionId: live.agentSessionId,
          };
        }
      }
    }
  }

  throw new McpOAuthGrantError("invalid_grant: unknown or expired token");
}

export async function listMcpConnections(
  workspaceId: string,
): Promise<McpConnectionSummary[]> {
  return workspaceRepo.listMcpConnections(workspaceId);
}

/**
 * Revoke every grant a user holds in a workspace, across all clients — for
 * member removal, where any surviving grant would keep minting access
 * tokens bound to a workspace the user no longer belongs to.
 */
export async function revokeMcpGrantsForMember(input: {
  workspaceId: string;
  userId: string;
}): Promise<number> {
  return workspaceRepo.revokeMcpGrantsForMember(input);
}

/**
 * Revoke every grant a (client × user) pair holds in the workspace. The agent
 * loses access immediately (access tokens are validated against the DB) and
 * must run the sign-in flow again to reconnect.
 */
export async function revokeMcpConnection(input: {
  workspaceId: string;
  clientId: string;
  userId: string;
}): Promise<number> {
  return workspaceRepo.revokeMcpConnection(input);
}

export interface ValidatedMcpToken {
  userId: string;
  workspaceId: string;
  scopes: WorkspaceApiKeyScope[];
  /** OAuth client that minted the grant (e.g. `mako-acp-local`). */
  clientId: string;
  agentSessionId?: string;
}

export async function validateMcpAccessToken(
  token: string,
): Promise<ValidatedMcpToken | null> {
  const now = new Date();
  const record = await workspaceRepo.findValidMcpTokenByAccessHash(
    sha256(token),
    now,
  );
  if (!record) {
    return null;
  }

  const lastUsed = record.lastUsedAt?.getTime() ?? 0;
  if (now.getTime() - lastUsed > LAST_USED_WRITE_INTERVAL_MS) {
    workspaceRepo
      .touchMcpTokenLastUsed(record.id, now, LAST_USED_WRITE_INTERVAL_MS)
      .catch(() => {
        /* telemetry only */
      });
  }

  return {
    userId: record.userId,
    workspaceId: record.workspaceId,
    scopes: resolveWorkspaceApiKeyScopes(record.scopes),
    clientId: record.clientId,
    agentSessionId: record.agentSessionId,
  };
}
