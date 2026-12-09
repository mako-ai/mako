/**
 * MCP OAuth grants: sliding refresh expiry, revocation, scope rules and
 * member removal. Runs on PGlite through the workspaces repo.
 */
import { createHash } from "node:crypto";
import { count, eq, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  mcpOAuthAccessTokens,
  mcpOAuthClients,
  mcpOAuthTokens,
} from "../database/pg/schema";
import { workspaceRepo } from "../repositories/workspaces";
import { loggers } from "../logging";
import { mcpOAuthRoutes } from "../routes/mcp-oauth.routes";
import {
  ensureTestMember,
  ensureTestUser,
  ensureTestWorkspace,
  setupPgTestDb,
  type PgTestDb,
} from "../test-support/pg-test";
import {
  ACP_MCP_CLIENT_ID,
  MCP_OAUTH_SCOPES,
  McpOAuthGrantError,
  createAuthorizationCode,
  exchangeAuthorizationCode,
  listMcpConnections,
  mintMcpAccessTokenForUser,
  refreshAccessToken,
  registerOAuthClient,
  revokeMcpConnection,
  revokeMcpGrantsForMember,
  validateMcpAccessToken,
} from "./mcp-oauth.service";

const DAY = 24 * 60 * 60 * 1000;

let pgh: PgTestDb;
/** Wire id of the workspace every grant belongs to. */
let WS: string;
/** Postgres id of the seeded user "user" (grants report the UUID). */
let USER_UUID: string;
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

beforeAll(async () => {
  pgh = await setupPgTestDb();
});
beforeEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await pgh.reset();
  USER_UUID = (await ensureTestUser(pgh.db, { id: "user" })).id;
  WS = (await ensureTestWorkspace(pgh.db)).id;
});
afterAll(async () => {
  vi.useRealTimers();
  await pgh.close();
});

async function tokenWhere(where: SQL) {
  const [row] = await pgh.db.select().from(mcpOAuthTokens).where(where);
  return row;
}
const tokenOf = (clientId: string) =>
  tokenWhere(eq(mcpOAuthTokens.clientId, clientId));
const tokenByRefresh = (refreshToken: string) =>
  tokenWhere(eq(mcpOAuthTokens.refreshTokenHash, hash(refreshToken)));
const patchToken = (
  where: SQL,
  patch: Partial<typeof mcpOAuthTokens.$inferInsert>,
) => pgh.db.update(mcpOAuthTokens).set(patch).where(where);

async function authorize(clientName = "Mako CLI") {
  const redirectUri = "http://127.0.0.1/callback";
  const { clientId } = await registerOAuthClient({
    clientName,
    redirectUris: [redirectUri],
  });
  const verifier = "a".repeat(43);
  const code = await createAuthorizationCode({
    clientId,
    userId: "user",
    workspaceId: WS,
    redirectUri,
    codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    scopes: ["mcp", "query:read"],
  });
  const tokens = await exchangeAuthorizationCode({
    code,
    clientId,
    redirectUri,
    codeVerifier: verifier,
  });
  return { clientId, ...tokens };
}

it.each(["Mako CLI", "External MCP client"])(
  "%s: the refresh token slides while used, lapses when idle, and is revocable",
  async clientName => {
    const grant = await authorize(clientName);
    const original = await tokenOf(grant.clientId);
    const firstExpiry = original?.refreshExpiresAt?.getTime() ?? 0;
    expect(firstExpiry).toBeGreaterThan(Date.now() + 29 * DAY);
    expect(firstExpiry).toBeLessThanOrEqual(Date.now() + 30 * DAY);
    expect(grant.expiresInSeconds).toBe(8 * 60 * 60);

    // Used again after 29 days: still renewable, and the window slides.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 29 * DAY));
    expect(await validateMcpAccessToken(grant.accessToken)).toBeNull();
    expect(await listMcpConnections(WS)).toHaveLength(1);
    const renewed = await refreshAccessToken({
      clientId: grant.clientId,
      refreshToken: grant.refreshToken,
    });
    expect(await validateMcpAccessToken(renewed.accessToken)).toMatchObject({
      userId: USER_UUID,
      workspaceId: WS,
    });
    const stored = await tokenOf(grant.clientId);
    expect(stored?.refreshExpiresAt?.getTime()).toBeGreaterThan(
      Date.now() + 29 * DAY,
    );
    expect(stored?.id).toEqual(original?.id);
    expect(stored?.createdAt).toEqual(original?.createdAt);
    // With default flag (MCP_OAUTH_NON_ROTATING_REFRESH unset), refresh rotates
    // cleanly for safe rolling updates; old refresh token is consumed.
    await expect(
      refreshAccessToken({
        clientId: grant.clientId,
        refreshToken: grant.refreshToken,
      }),
    ).rejects.toThrow("invalid_grant");

    // Revocable at any time — cascade kills every active access token.
    expect(
      await revokeMcpConnection({
        workspaceId: WS,
        clientId: grant.clientId,
        userId: "user",
      }),
    ).toBe(1);
    expect(await validateMcpAccessToken(renewed.accessToken)).toBeNull();
    await expect(
      refreshAccessToken({
        clientId: grant.clientId,
        refreshToken: renewed.refreshToken,
      }),
    ).rejects.toThrow("invalid_grant");
    expect(await listMcpConnections(WS)).toHaveLength(0);
  },
);

it("a refresh token left idle past the window cannot be used", async () => {
  const grant = await authorize();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.now() + 31 * DAY));
  await expect(
    refreshAccessToken({
      clientId: grant.clientId,
      refreshToken: grant.refreshToken,
    }),
  ).rejects.toThrow("invalid_grant");
  expect(await listMcpConnections(WS)).toHaveLength(0);
});

it("MCP_REFRESH_TOKEN_IDLE_DAYS=0 restores never-expiring grants", async () => {
  process.env.MCP_REFRESH_TOKEN_IDLE_DAYS = "0";
  try {
    const grant = await authorize();
    expect((await tokenOf(grant.clientId))?.refreshExpiresAt).toBeNull();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2040-01-01T00:00:00Z"));
    await expect(
      refreshAccessToken({
        clientId: grant.clientId,
        refreshToken: grant.refreshToken,
      }),
    ).resolves.toHaveProperty("accessToken");
  } finally {
    delete process.env.MCP_REFRESH_TOKEN_IDLE_DAYS;
  }
});

it("removing a member revokes every grant they hold in that workspace only", async () => {
  const a = await authorize("Client A");
  const b = await authorize("Client B");
  // The same user's grant in another workspace survives.
  const other = await ensureTestWorkspace(pgh.db);
  await patchToken(eq(mcpOAuthTokens.clientId, b.clientId), {
    workspaceId: other.uuid,
  });
  expect(
    await revokeMcpGrantsForMember({
      workspaceId: WS,
      userId: "user",
    }),
  ).toBe(1);
  expect(await validateMcpAccessToken(a.accessToken)).toBeNull();
  await expect(
    refreshAccessToken({ clientId: a.clientId, refreshToken: a.refreshToken }),
  ).rejects.toThrow("invalid_grant");
  expect(await validateMcpAccessToken(b.accessToken)).not.toBeNull();
});

it("a wrong client or failed rotation leaves the original grant usable", async () => {
  const grant = await authorize();
  await expect(
    refreshAccessToken({ clientId: "wrong", refreshToken: grant.refreshToken }),
  ).rejects.toThrow("invalid_grant");
  expect(await validateMcpAccessToken(grant.accessToken)).not.toBeNull();
  const write = vi
    .spyOn(workspaceRepo, "rotateMcpRefreshToken")
    .mockRejectedValueOnce(new Error("database unavailable"));
  await expect(
    refreshAccessToken({
      clientId: grant.clientId,
      refreshToken: grant.refreshToken,
    }),
  ).rejects.toThrow("database unavailable");
  write.mockRestore();
  expect(await validateMcpAccessToken(grant.accessToken)).not.toBeNull();
  await expect(
    refreshAccessToken({
      clientId: grant.clientId,
      refreshToken: grant.refreshToken,
    }),
  ).resolves.toHaveProperty("accessToken");
});

it("18 parallel refreshes all succeed with MCP_OAUTH_NON_ROTATING_REFRESH=true, log grant_id, and cascade revoke together", async () => {
  process.env.MCP_OAUTH_NON_ROTATING_REFRESH = "true";
  const infoSpy = vi.spyOn(loggers.auth(), "info");
  try {
    const grant = await authorize("Google Antigravity");
    const results = await Promise.all(
      Array.from({ length: 18 }, () =>
        refreshAccessToken({
          clientId: grant.clientId,
          refreshToken: grant.refreshToken,
        }),
      ),
    );
    expect(results).toHaveLength(18);
    const accessTokens = results.map(r => r.accessToken);
    expect(new Set(accessTokens).size).toBe(18);
    for (const r of results) {
      expect(r.refreshToken).toBe(grant.refreshToken);
      expect(r.expiresInSeconds).toBe(8 * 60 * 60);
    }
    // All 18 newly minted access tokens + the original access token validate simultaneously.
    const validated = await Promise.all(
      [grant.accessToken, ...accessTokens].map(t => validateMcpAccessToken(t)),
    );
    expect(validated.every(v => v?.workspaceId === WS)).toBe(true);

    // Condition 4: every successful refresh logs grant_id + client_id with 0 raw token.
    const successLogs = (infoSpy.mock.calls as unknown[][]).filter(
      c => c[0] === "MCP OAuth refresh succeeded",
    );
    expect(successLogs).toHaveLength(18);
    const storedGrant = await tokenOf(grant.clientId);
    expect(successLogs[0]?.[1]).toEqual({
      grant_id: storedGrant?.id ? expect.any(String) : undefined,
      client_id: grant.clientId,
      non_rotating: true,
    });
    expect(JSON.stringify(successLogs)).not.toContain(grant.refreshToken);

    const [{ n }] = await pgh.db.select({ n: count() }).from(mcpOAuthTokens);
    expect(n).toBe(1);
    const [{ accessCount }] = await pgh.db
      .select({ accessCount: count() })
      .from(mcpOAuthAccessTokens);
    expect(accessCount).toBe(19);

    // Revoking the grant cascades and kills all 19 access tokens immediately.
    expect(
      await revokeMcpConnection({
        workspaceId: WS,
        clientId: grant.clientId,
        userId: "user",
      }),
    ).toBe(1);
    const afterRevoke = await Promise.all(
      [grant.accessToken, ...accessTokens].map(t => validateMcpAccessToken(t)),
    );
    expect(afterRevoke.every(v => v === null)).toBe(true);
  } finally {
    delete process.env.MCP_OAUTH_NON_ROTATING_REFRESH;
  }
});

it("bounds mcp_oauth_access_tokens to 64 live rows per grant and honors MCP_ACCESS_TOKEN_TTL_SECONDS", async () => {
  process.env.MCP_OAUTH_NON_ROTATING_REFRESH = "true";
  process.env.MCP_ACCESS_TOKEN_TTL_SECONDS = "120";
  try {
    const grant = await authorize("Capped Client");
    expect(grant.expiresInSeconds).toBe(120);
    for (let i = 0; i < 68; i++) {
      await refreshAccessToken({
        clientId: grant.clientId,
        refreshToken: grant.refreshToken,
      });
    }
    const [{ accessCount }] = await pgh.db
      .select({ accessCount: count() })
      .from(mcpOAuthAccessTokens);
    expect(accessCount).toBe(64);
  } finally {
    delete process.env.MCP_OAUTH_NON_ROTATING_REFRESH;
    delete process.env.MCP_ACCESS_TOKEN_TTL_SECONDS;
  }
});

it("registerOAuthClient is idempotent by (clientName, redirectUris) for named public clients", async () => {
  const first = await registerOAuthClient({
    clientName: "Google Antigravity",
    redirectUris: ["https://antigravity.google/oauth-callback"],
  });
  const second = await registerOAuthClient({
    clientName: "Google Antigravity",
    redirectUris: ["https://antigravity.google/oauth-callback"],
  });
  expect(second.clientId).toBe(first.clientId);

  // Different redirect URI gets its own client_id.
  const differentRedirect = await registerOAuthClient({
    clientName: "Google Antigravity",
    redirectUris: ["http://127.0.0.1/other-callback"],
  });
  expect(differentRedirect.clientId).not.toBe(first.clientId);

  // Unnamed clients are not collapsed together.
  const anon1 = await registerOAuthClient({
    redirectUris: ["https://example.com/cb"],
  });
  const anon2 = await registerOAuthClient({
    redirectUris: ["https://example.com/cb"],
  });
  expect(anon1.clientId).not.toBe(anon2.clientId);

  const [{ n }] = await pgh.db.select({ n: count() }).from(mcpOAuthClients);
  expect(n).toBe(4);
});

it("refused refresh logs structured telemetry (client_id, hash8, reason, exists_under_other_client_id) with 0 raw token", async () => {
  const grant = await authorize("Telemetry Client");
  const warnSpy = vi.spyOn(loggers.auth(), "warn");

  // 1. client_mismatch -> exists_under_other_client_id: true
  await expect(
    refreshAccessToken({
      clientId: "other-client",
      refreshToken: grant.refreshToken,
    }),
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof McpOAuthGrantError && err.reason === "client_mismatch",
  );

  // 2. unknown_token -> exists_under_other_client_id: false
  const unknownToken = "mcprt_definitely_not_in_db_1234567890";
  await expect(
    refreshAccessToken({
      clientId: grant.clientId,
      refreshToken: unknownToken,
    }),
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof McpOAuthGrantError && err.reason === "unknown_token",
  );

  // 3. expired -> exists_under_other_client_id: false
  await patchToken(
    eq(mcpOAuthTokens.refreshTokenHash, hash(grant.refreshToken)),
    { refreshExpiresAt: new Date(Date.now() - 60_000) },
  );
  await expect(
    refreshAccessToken({
      clientId: grant.clientId,
      refreshToken: grant.refreshToken,
    }),
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof McpOAuthGrantError && err.reason === "expired",
  );

  // 4. acp_blocked -> exists_under_other_client_id: false
  await expect(
    refreshAccessToken({
      clientId: ACP_MCP_CLIENT_ID,
      refreshToken: grant.refreshToken,
    }),
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof McpOAuthGrantError && err.reason === "acp_blocked",
  );

  const calls = (warnSpy.mock.calls as unknown[][]).filter(
    c => c[0] === "MCP OAuth refresh refused",
  );
  expect(calls.length).toBeGreaterThanOrEqual(4);
  const payloads = calls.map(c => c[1] as Record<string, unknown>);
  expect(payloads).toContainEqual({
    client_id: "other-client",
    hash8: hash(grant.refreshToken).slice(0, 8),
    reason: "client_mismatch",
    exists_under_other_client_id: true,
  });
  expect(payloads).toContainEqual({
    client_id: grant.clientId,
    hash8: hash(unknownToken).slice(0, 8),
    reason: "unknown_token",
    exists_under_other_client_id: false,
  });
  expect(payloads).toContainEqual({
    client_id: grant.clientId,
    hash8: hash(grant.refreshToken).slice(0, 8),
    reason: "expired",
    exists_under_other_client_id: false,
  });
  expect(payloads).toContainEqual({
    client_id: ACP_MCP_CLIENT_ID,
    hash8: hash(grant.refreshToken).slice(0, 8),
    reason: "acp_blocked",
    exists_under_other_client_id: false,
  });
  // Verify raw refresh tokens never appear in any log payload.
  const serialized = JSON.stringify(calls);
  expect(serialized).not.toContain(grant.refreshToken);
  expect(serialized).not.toContain(unknownToken);
});

it("POST /token returns 503 temporarily_unavailable on DB errors and 400 invalid_grant on grant errors", async () => {
  const grant = await authorize("Route Test Client");

  // Transient DB failure -> 503
  const dbSpy = vi
    .spyOn(workspaceRepo, "rotateMcpRefreshToken")
    .mockRejectedValueOnce(new Error("ECONNRESET"));
  const res503 = await mcpOAuthRoutes.request("/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: grant.clientId,
      refresh_token: grant.refreshToken,
    }),
  });
  dbSpy.mockRestore();
  expect(res503.status).toBe(503);
  expect(await res503.json()).toMatchObject({
    error: "temporarily_unavailable",
  });

  // Invalid grant -> 400
  const res400 = await mcpOAuthRoutes.request("/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: grant.clientId,
      refresh_token: "mcprt_invalid_token_xyz",
    }),
  });
  expect(res400.status).toBe(400);
  expect(await res400.json()).toMatchObject({
    error: "invalid_grant",
  });
});

it("legacy access tokens present only on mcp_oauth_tokens still validate", async () => {
  const grant = await authorize("Legacy Client");
  // Simulate a pre-0014 grant with 0 rows in mcp_oauth_access_tokens.
  await pgh.db.delete(mcpOAuthAccessTokens);
  expect(await validateMcpAccessToken(grant.accessToken)).toMatchObject({
    userId: USER_UUID,
    workspaceId: WS,
    clientId: grant.clientId,
  });
});

it("rotateMcpRefreshToken passes 0 raw Date params to tx.execute (postgres.js prepare:false safe)", async () => {
  const grant = await authorize("PostgresJS Driver Check");
  const dialect = new PgDialect();
  const capturedParams: unknown[][] = [];
  const origTransaction = pgh.db.transaction.bind(pgh.db);
  const txSpy = vi.spyOn(pgh.db, "transaction").mockImplementation((async (
    fn: (tx: unknown) => Promise<unknown>,
  ) =>
    origTransaction(async tx => {
      const origExecute = tx.execute.bind(tx);
      const wrappedTx = Object.create(tx);
      wrappedTx.execute = (query: SQL) => {
        const compiled = dialect.sqlToQuery(query);
        capturedParams.push(compiled.params);
        return origExecute(query);
      };
      return fn(wrappedTx);
    })) as typeof pgh.db.transaction);
  try {
    await refreshAccessToken({
      clientId: grant.clientId,
      refreshToken: grant.refreshToken,
    });
  } finally {
    txSpy.mockRestore();
  }
  expect(capturedParams.length).toBeGreaterThanOrEqual(1);
  for (const params of capturedParams) {
    for (const p of params) {
      expect(p).not.toBeInstanceOf(Date);
    }
  }
});

it("persistent grants stay live while expired ones and ACP grants keep their dates", async () => {
  const active = await authorize("Active Client");
  const expired = await authorize("Expired Client");
  const acp = await mintMcpAccessTokenForUser({
    userId: "user",
    workspaceId: WS,
  });
  const past = new Date(Date.now() - 86_400_000);
  // The state the 2026-09 persistent-grant migration left behind.
  await patchToken(eq(mcpOAuthTokens.clientId, active.clientId), {
    refreshExpiresAt: null,
  });
  await patchToken(eq(mcpOAuthTokens.clientId, expired.clientId), {
    refreshExpiresAt: past,
  });
  expect((await tokenOf(active.clientId))?.refreshExpiresAt).toBeNull();
  expect(await validateMcpAccessToken(active.accessToken)).not.toBeNull();
  expect((await tokenOf(expired.clientId))?.refreshExpiresAt).toEqual(past);
  expect((await tokenOf(ACP_MCP_CLIENT_ID))?.refreshExpiresAt).toBeInstanceOf(
    Date,
  );
  expect(
    (await listMcpConnections(WS)).map(connection => connection.clientId),
  ).not.toContain(expired.clientId);
  await expect(
    refreshAccessToken({
      clientId: expired.clientId,
      refreshToken: expired.refreshToken,
    }),
  ).rejects.toThrow("invalid_grant");
  await expect(
    refreshAccessToken({
      clientId: ACP_MCP_CLIENT_ID,
      refreshToken: acp.refreshToken,
    }),
  ).rejects.toThrow("session-minted");
});

it("refreshing a legacy never-expiring grant gives it the sliding expiry", async () => {
  const grant = await authorize();
  await patchToken(
    eq(mcpOAuthTokens.refreshTokenHash, hash(grant.refreshToken)),
    {
      refreshExpiresAt: null,
    },
  );
  const renewed = await refreshAccessToken({
    clientId: grant.clientId,
    refreshToken: grant.refreshToken,
  });
  expect(
    (await tokenByRefresh(renewed.refreshToken))?.refreshExpiresAt?.getTime(),
  ).toBeGreaterThan(Date.now() + 29 * DAY);
});

it("refresh never widens a grant beyond what was consented", async () => {
  const grant = await authorize();
  // A grant consented before `workflows:run` and `connections:write` existed.
  await patchToken(
    eq(mcpOAuthTokens.refreshTokenHash, hash(grant.refreshToken)),
    {
      scopes: ["mcp", "query:read", "warehouse:write"],
    },
  );
  const renewed = await refreshAccessToken({
    clientId: grant.clientId,
    refreshToken: grant.refreshToken,
  });
  expect([...renewed.scopes].sort()).toEqual(
    ["mcp", "query:read", "warehouse:write"].sort(),
  );
  const validated = await validateMcpAccessToken(renewed.accessToken);
  expect(validated?.scopes).not.toContain("workflows:run");
  expect(validated?.scopes).not.toContain("connections:write");
  expect(MCP_OAUTH_SCOPES).toContain("workflows:run");
});

it("refresh never adds or keeps internal scopes", async () => {
  const grant = await authorize();
  await patchToken(
    eq(mcpOAuthTokens.refreshTokenHash, hash(grant.refreshToken)),
    {
      scopes: ["mcp", "workflows:runtime"],
    },
  );
  const renewed = await refreshAccessToken({
    clientId: grant.clientId,
    refreshToken: grant.refreshToken,
  });
  expect(renewed.scopes).not.toContain("workflows:runtime");
});

it("workspaceService.removeMember revokes the member's MCP grants and API keys", async () => {
  const { workspaceService } = await import("../services/workspace.service");
  await ensureTestMember(pgh.db, { workspaceId: WS, userId: "user" });
  await ensureTestUser(pgh.db, { id: "owner" });
  for (const [name, createdBy] of [
    ["mine", "user"],
    ["theirs", "owner"],
  ] as const) {
    await workspaceRepo.createApiKey({
      workspaceId: WS,
      name,
      keyHash: `h-${name}`,
      prefix: `p-${name}`,
      createdBy,
    });
  }
  const grant = await authorize();

  expect(await workspaceService.removeMember(WS, "user")).toBe(true);
  expect(await validateMcpAccessToken(grant.accessToken)).toBeNull();
  expect((await workspaceRepo.listApiKeys(WS)).map(k => k.name)).toEqual([
    "theirs",
  ]);
});
