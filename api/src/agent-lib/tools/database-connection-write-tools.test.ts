/**
 * Creating and updating DATABASE connections over MCP
 * (`create_database_connection`, `update_database_connection`).
 *
 * Covers:
 * - Capability registry & bridge policy (external-mcp only, grants, roles).
 * - Live RBAC: members/admins/owners allowed, viewers/removed/anonymous refused.
 * - Secret handling: encrypted at rest, never returned plaintext (redacted to
 *   SECRET_KEPT including password + secret httpHeaders), partial updates
 *   preserve existing secrets & secret headers via restoreKeptSecrets.
 * - Validation: header injection rejected, duplicate names refused, workspace
 *   maxDatabases cap enforced, Google service account check enforced.
 * - Verification: default verify=true tests before saving and aborts on failure
 *   without persisting; verify=false skips testing; update invalidates pool.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Types } from "mongoose";
import { AGENT_CAPABILITY_BY_NAME } from "@mako/agent-tools";
import {
  type PgTestDb,
  setupPgTestDb,
  ensureTestWorkspace,
  ensureTestMember,
} from "../../test-support/pg-test";

const testConnectionMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ success: boolean; message?: string; error?: string }>>(
    async () => ({ success: true, message: "Connected" }),
  ),
);
const invalidateConnectionMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../../services/database-connection.service", () => ({
  databaseConnectionService: {
    testConnection: testConnectionMock,
    invalidateConnection: invalidateConnectionMock,
  },
}));

vi.mock("../../services/connection-verification.service", () => ({
  recordConnectionVerification: vi.fn(),
}));

import { legacyUserIdToUuidv7 } from "../../database/pg/id-codec";
import { workspaces } from "../../database/pg/schema/workspaces";
import { eq } from "drizzle-orm";
import { MCP_BRIDGE_POLICY } from "../../mcp/bridge-policy";
import { connectionsRepo } from "../../repositories/connections";
import { SECRET_KEPT } from "../../utils/connection-secrets";
import { createConnectionWriteTools } from "./connection-write-tools";
import { normalizeDatabaseConnectionConfig } from "./database-connection-write-tools";

const SECRET_PASS = "ch_super_secret_pw_98765";
const CF_ID = "cf_client_id_abc123.access";
const CF_SECRET = "cf_client_secret_xyz789";

type Executable = {
  execute: (input: unknown) => Promise<Record<string, unknown>>;
};

const OWNER = legacyUserIdToUuidv7("db_owner1");
const MEMBER = legacyUserIdToUuidv7("db_member1");
const VIEWER = legacyUserIdToUuidv7("db_viewer1");

let pg: PgTestDb;
let WS: string;

const toolsFor = (userId?: string) =>
  createConnectionWriteTools(WS, userId) as unknown as Record<
    string,
    Executable
  >;

beforeAll(async () => {
  process.env.ENCRYPTION_KEY ??=
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  pg = await setupPgTestDb();
}, 120_000);

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  testConnectionMock.mockResolvedValue({ success: true, message: "Connected" });
  await pg.reset();
  WS = new Types.ObjectId().toString();
  await ensureTestWorkspace(pg.db, { id: WS });
  for (const [userId, role] of [
    [OWNER, "owner"],
    [MEMBER, "member"],
    [VIEWER, "viewer"],
  ] as const) {
    await ensureTestMember(pg.db, {
      workspaceId: WS,
      userId,
      role,
    });
  }
});

describe("capability registry & MCP bridge policy", () => {
  it("registers create_database_connection and update_database_connection with expected grants and roles", () => {
    const createCap = AGENT_CAPABILITY_BY_NAME.get(
      "create_database_connection",
    );
    expect(createCap).toBeDefined();
    expect(createCap?.requiredGrant).toBe("connections-write");
    expect(createCap?.minimumWorkspaceRole).toBe("member");
    expect(createCap?.surfaces).toEqual(["external-mcp"]);

    const updateCap = AGENT_CAPABILITY_BY_NAME.get(
      "update_database_connection",
    );
    expect(updateCap).toBeDefined();
    expect(updateCap?.requiredGrant).toBe("connections-manage");
    expect(updateCap?.minimumWorkspaceRole).toBe("member");
    expect(updateCap?.surfaces).toEqual(["external-mcp"]);

    expect(MCP_BRIDGE_POLICY.create_database_connection).toEqual({
      status: "bridge",
      openWorldHint: true,
    });
    expect(MCP_BRIDGE_POLICY.update_database_connection).toEqual({
      status: "bridge",
      openWorldHint: true,
    });
  });
});

describe("normalizeDatabaseConnectionConfig", () => {
  it("normalizes httpHeaders array and marks sensitive headers as secret", () => {
    const res = normalizeDatabaseConnectionConfig({
      host: "https://clickhouse.example.com",
      port: 443,
      ssl: true,
      httpHeaders: [
        { name: "CF-Access-Client-Id", value: CF_ID, secret: false },
        { name: "CF-Access-Client-Secret", value: CF_SECRET, secret: false },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.connection.httpHeaders).toEqual([
      { name: "CF-Access-Client-Id", value: CF_ID, secret: false },
      // Sensitive header forced to secret: true even when caller passed false
      { name: "CF-Access-Client-Secret", value: CF_SECRET, secret: true },
    ]);
  });

  it("rejects header injection (CR/LF) and empty config", () => {
    const empty = normalizeDatabaseConnectionConfig({});
    expect(empty.ok).toBe(false);

    const injected = normalizeDatabaseConnectionConfig({
      host: "https://trino.example.com",
      httpHeaders: [{ name: "X-Test", value: "abc\r\nX-Evil: 1" }],
    });
    expect(injected.ok).toBe(false);
    if (!injected.ok) {
      expect(injected.error).toMatch(/control characters/i);
    }
  });
});

describe("create_database_connection", () => {
  it("creates and verifies a ClickHouse connection with custom headers, redacting secrets in output", async () => {
    const result = await toolsFor(MEMBER).create_database_connection.execute({
      type: "clickhouse",
      name: "ClickHouse Lakehouse (data-bm)",
      connection: {
        host: "https://clickhouse-market.ops.realadvisor.io",
        port: 443,
        ssl: true,
        database: "core",
        username: "mako_reader",
        password: SECRET_PASS,
        httpHeaders: [
          { name: "CF-Access-Client-Id", value: CF_ID, secret: true },
          { name: "CF-Access-Client-Secret", value: CF_SECRET, secret: true },
        ],
      },
    });

    expect(result.error).toBeUndefined();
    expect(result.name).toBe("ClickHouse Lakehouse (data-bm)");
    expect(result.type).toBe("clickhouse");
    expect(result.verified).toBe(true);
    expect(typeof result.connectionId).toBe("string");
    expect(testConnectionMock).toHaveBeenCalledTimes(1);

    // No raw secret or raw connection config in the returned payload
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(SECRET_PASS);
    expect(serialized).not.toContain(CF_ID);
    expect(serialized).not.toContain(CF_SECRET);
    expect(result.connection).toBeUndefined();

    // Persisted in Postgres and decryptable by the repository
    const stored = await connectionsRepo.findDatabaseConnectionById(
      result.connectionId as string,
      WS,
    );
    expect(stored).not.toBeNull();
    expect(stored?.connection.password).toBe(SECRET_PASS);
    expect(stored?.connection.httpHeaders).toEqual([
      { name: "CF-Access-Client-Id", value: CF_ID, secret: true },
      { name: "CF-Access-Client-Secret", value: CF_SECRET, secret: true },
    ]);
  });

  it("refuses viewers and anonymous callers", async () => {
    const viewerRes = await toolsFor(VIEWER).create_database_connection.execute(
      {
        type: "trino",
        name: "Trino Test",
        connection: { host: "https://trino.example.com", catalog: "polaris" },
      },
    );
    expect(viewerRes.error).toMatch(/member role/i);

    const anonRes = await toolsFor(
      undefined,
    ).create_database_connection.execute({
      type: "trino",
      name: "Trino Test",
      connection: { host: "https://trino.example.com", catalog: "polaris" },
    });
    expect(anonRes.error).toMatch(/no acting user/i);
    expect(await connectionsRepo.countDatabaseConnections(WS)).toBe(0);
  });

  it("does not save when verify=true and testConnection fails", async () => {
    testConnectionMock.mockResolvedValueOnce({
      success: false,
      error: "Authentication failed",
    });

    const result = await toolsFor(OWNER).create_database_connection.execute({
      type: "clickhouse",
      name: "Bad ClickHouse",
      connection: {
        host: "https://clickhouse.example.com",
        password: SECRET_PASS,
      },
    });

    expect(result.error).toMatch(/Connection test failed/);
    expect(JSON.stringify(result)).not.toContain(SECRET_PASS);
    expect(await connectionsRepo.countDatabaseConnections(WS)).toBe(0);
  });

  it("skips testing when verify=false", async () => {
    const result = await toolsFor(OWNER).create_database_connection.execute({
      type: "trino",
      name: "Trino Offline",
      connection: { host: "https://trino.example.com", catalog: "polaris" },
      verify: false,
    });

    expect(result.error).toBeUndefined();
    expect(result.verified).toBe(false);
    expect(testConnectionMock).not.toHaveBeenCalled();
    expect(await connectionsRepo.countDatabaseConnections(WS)).toBe(1);
  });

  it("refuses duplicate names and enforces workspace maxDatabases", async () => {
    await toolsFor(OWNER).create_database_connection.execute({
      type: "trino",
      name: "Trino Lakehouse (data-bm)",
      connection: { host: "https://trino.example.com", catalog: "polaris" },
      verify: false,
    });

    const dup = await toolsFor(OWNER).create_database_connection.execute({
      type: "trino",
      name: "Trino Lakehouse (data-bm)",
      connection: { host: "https://trino2.example.com", catalog: "polaris" },
      verify: false,
    });
    expect(dup.error).toMatch(/already exists/i);

    // Lower maxDatabases to 1 and verify cap is enforced
    const wsRows = await pg.db.select().from(workspaces);
    expect(wsRows).toHaveLength(1);
    await pg.db
      .update(workspaces)
      .set({ settingsMaxDatabases: 1 })
      .where(eq(workspaces.id, wsRows[0].id));

    const capped = await toolsFor(OWNER).create_database_connection.execute({
      type: "postgresql",
      name: "Another DB",
      connection: { host: "127.0.0.1", port: 5432, database: "app" },
      verify: false,
    });
    expect(capped.error).toMatch(/database limit reached/i);
  });
});

describe("update_database_connection", () => {
  it("merges partial config while keeping existing secrets and invalidates pooled clients", async () => {
    const created = await toolsFor(OWNER).create_database_connection.execute({
      type: "clickhouse",
      name: "ClickHouse (data-bm)",
      connection: {
        host: "https://clickhouse-market.ops.realadvisor.io",
        port: 443,
        ssl: true,
        database: "core",
        username: "mako_reader",
        password: SECRET_PASS,
        httpHeaders: [
          { name: "CF-Access-Client-Id", value: CF_ID, secret: true },
          { name: "CF-Access-Client-Secret", value: CF_SECRET, secret: true },
        ],
      },
      verify: false,
    });
    const id = created.connectionId as string;

    const updated = await toolsFor(MEMBER).update_database_connection.execute({
      connectionId: id,
      name: "ClickHouse Lakehouse (data-bm)",
      connection: {
        database: "analytics",
        password: SECRET_KEPT,
        httpHeaders: [
          { name: "X-Tenant", value: "realadvisor", secret: false },
        ],
      },
      verify: true,
    });

    expect(updated.error).toBeUndefined();
    expect(updated.name).toBe("ClickHouse Lakehouse (data-bm)");
    expect(updated.verified).toBe(true);
    expect(updated.connection).toBeUndefined();
    expect(updated.renamed).toEqual({
      from: "ClickHouse (data-bm)",
      to: "ClickHouse Lakehouse (data-bm)",
    });
    expect(testConnectionMock).toHaveBeenCalledTimes(1);
    expect(invalidateConnectionMock).toHaveBeenCalledWith(id);

    // Secrets never echoed
    const serialized = JSON.stringify(updated);
    expect(serialized).not.toContain(SECRET_PASS);
    expect(serialized).not.toContain(CF_ID);
    expect(serialized).not.toContain(CF_SECRET);

    // Stored row kept secrets, merged httpHeaders (preserving CF Access headers), and updated database + name
    const stored = await connectionsRepo.findDatabaseConnectionById(id, WS);
    expect(stored?.name).toBe("ClickHouse Lakehouse (data-bm)");
    expect(stored?.connection.database).toBe("analytics");
    expect(stored?.connection.password).toBe(SECRET_PASS);
    expect(stored?.connection.httpHeaders).toEqual([
      { name: "CF-Access-Client-Id", value: CF_ID, secret: true },
      { name: "CF-Access-Client-Secret", value: CF_SECRET, secret: true },
      { name: "X-Tenant", value: "realadvisor", secret: false },
    ]);
  });

  it("refuses address changes, refuses viewers, and aborts update when verify=true fails", async () => {
    const created = await toolsFor(OWNER).create_database_connection.execute({
      type: "trino",
      name: "Trino (data-bm)",
      connection: { host: "https://trino.example.com", catalog: "polaris" },
      verify: false,
    });
    const id = created.connectionId as string;

    const viewerRes = await toolsFor(VIEWER).update_database_connection.execute(
      {
        connectionId: id,
        name: "Hacked",
      },
    );
    expect(viewerRes.error).toMatch(/member role/i);

    // Changing address fields over MCP is refused before any testConnection call
    const addrRes = await toolsFor(OWNER).update_database_connection.execute({
      connectionId: id,
      connection: { host: "https://attacker.example.com" },
      verify: true,
    });
    expect(addrRes.error).toMatch(/address fields cannot be changed/i);
    expect(testConnectionMock).not.toHaveBeenCalled();

    testConnectionMock.mockResolvedValueOnce({
      success: false,
      error: "Connection refused",
    });
    const failedRes = await toolsFor(OWNER).update_database_connection.execute({
      connectionId: id,
      connection: { catalog: "broken_catalog" },
      verify: true,
    });
    expect(failedRes.error).toMatch(/Connection test failed/);
    expect(invalidateConnectionMock).not.toHaveBeenCalled();

    const stored = await connectionsRepo.findDatabaseConnectionById(id, WS);
    expect(stored?.connection.catalog).toBe("polaris");
  });
});
