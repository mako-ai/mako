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

import {
  workspaceRepo,
  type McpConnectionSummary,
} from "../repositories/workspaces";
import { loggers } from "../logging";
import {
  INTERNAL_WORKSPACE_API_KEY_SCOPES,
  type WorkspaceApiKeyScope,
  resolveWorkspaceApiKeyScopes,
} from "./api-key-scopes";

const logger = loggers.auth();

export type { McpConnectionSummary };

export const MCP_ACCESS_TOKEN_PREFIX = "mcpat_";
const MCP_REFRESH_TOKEN_PREFIX = "mcprt_";
const CLIENT_ID_PREFIX = "mcpc_";

const AUTH_CODE_TTL_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
// Session-minted Desktop ACP grants expire 30 days after minting, fixed.
const ACP_GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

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
    throw new Error("invalid_grant: unknown or expired code");
  }
  if (record.clientId !== input.clientId) {
    throw new Error("invalid_grant: code was issued to a different client");
  }
  if (input.redirectUri && record.redirectUri !== input.redirectUri) {
    throw new Error("invalid_grant: redirect_uri mismatch");
  }
  if (!verifyPkce(input.codeVerifier, record.codeChallenge)) {
    throw new Error("invalid_grant: PKCE verification failed");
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
  const refreshTokenHash = sha256(input.refreshToken);
  if (input.clientId === ACP_MCP_CLIENT_ID) {
    logger.warn("MCP OAuth refresh refused", {
      client_id: input.clientId,
      hash8: refreshTokenHash.slice(0, 8),
      reason: "acp_blocked",
      exists_under_other_client_id: false,
    });
    throw new Error("invalid_grant: session-minted tokens cannot be refreshed");
  }
  const accessToken = randomToken(MCP_ACCESS_TOKEN_PREFIX);
  const refreshToken = randomToken(MCP_REFRESH_TOKEN_PREFIX);
  const idle = refreshIdleTtlMs();
  const now = new Date();
  const record = await workspaceRepo.rotateMcpRefreshToken({
    currentRefreshTokenHash: refreshTokenHash,
    clientId: input.clientId,
    newAccessTokenHash: sha256(accessToken),
    newRefreshTokenHash: sha256(refreshToken),
    newAccessExpiresAt: new Date(now.getTime() + ACCESS_TOKEN_TTL_MS),
    newRefreshExpiresAt: idle === null ? null : new Date(now.getTime() + idle),
    stripScopes: INTERNAL_WORKSPACE_API_KEY_SCOPES,
    now,
  });
  if (!record) {
    let reason: "unknown_token" | "client_mismatch" | "expired" =
      "unknown_token";
    let existsUnderOtherClientId = false;
    try {
      const existing =
        await workspaceRepo.findMcpTokenByRefreshHash(refreshTokenHash);
      if (existing) {
        if (existing.clientId !== input.clientId) {
          reason = "client_mismatch";
          existsUnderOtherClientId = true;
        } else {
          reason = "expired";
        }
      }
    } catch {
      /* diagnostic lookup only; never mask invalid_grant */
    }
    logger.warn("MCP OAuth refresh refused", {
      client_id: input.clientId,
      hash8: refreshTokenHash.slice(0, 8),
      reason,
      exists_under_other_client_id: existsUnderOtherClientId,
    });
    throw new Error("invalid_grant: unknown or expired token");
  }
  return {
    accessToken,
    refreshToken,
    expiresInSeconds: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    scopes: record.scopes,
    agentSessionId: record.agentSessionId,
  };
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
