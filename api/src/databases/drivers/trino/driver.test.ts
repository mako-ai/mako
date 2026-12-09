import { afterEach, describe, expect, it, vi } from "vitest";
import type { IDatabaseConnection } from "../../../database/workspace-schema";
import { QUERY_NOT_FOUND } from "../../query-types";
import { TrinoDatabaseDriver } from "./driver";
import { TrinoEngine } from "./engine";

function makeConnection(
  fields: Record<string, unknown> = {},
): IDatabaseConnection {
  return {
    _id: "6577f0f0f0f0f0f0f0f0f0f0",
    name: "trino-prod",
    type: "trino",
    connection: {
      host: "https://trino.example.com",
      ssl: true,
      username: "analyst",
      password: "secret",
      httpHeaders: [
        { name: "CF-Access-Client-Id", value: "cf-id.access", secret: false },
        { name: "CF-Access-Client-Secret", value: "cf-secret", secret: true },
      ],
      ...fields,
    },
  } as unknown as IDatabaseConnection;
}

function jsonResponse(
  body: unknown,
  status = 200,
  statusText = "OK",
): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "Content-Type": "application/json" },
  });
}

describe("TrinoEngine", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("executes a multi-page nextUri query, sends auth & custom headers on every request, and strips trailing semicolons", async () => {
    const calls: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
    }> = [];

    const mockFetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method || "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = typeof init?.body === "string" ? init.body : undefined;
        calls.push({ url, method, headers, body });

        if (calls.length === 1) {
          // Initial QUEUED response (no columns, no data yet)
          return jsonResponse({
            id: "20261209_0001",
            nextUri: "https://trino.example.com:443/v1/statement/queued/1/1",
            stats: { state: "QUEUED" },
          });
        }
        if (calls.length === 2) {
          // RUNNING page with columns + first batch of rows
          return jsonResponse({
            id: "20261209_0001",
            nextUri: "https://trino.example.com:443/v1/statement/executing/1/2",
            columns: [
              { name: "id", type: "bigint" },
              { name: "name", type: "varchar" },
            ],
            data: [
              [1, "alpha"],
              [2, "beta"],
            ],
            stats: { state: "RUNNING" },
          });
        }
        // Final FINISHED page (no nextUri)
        return jsonResponse({
          id: "20261209_0001",
          columns: [
            { name: "id", type: "bigint" },
            { name: "name", type: "varchar" },
          ],
          data: [[3, "gamma"]],
          stats: { state: "FINISHED" },
        });
      },
    );

    const engine = new TrinoEngine({ fetch: mockFetch as typeof fetch });
    const result = await engine.executeQuery(
      makeConnection({ catalog: "iceberg", schema: "core" }),
      "SELECT id, name FROM listings;  ",
    );

    expect(result).toEqual({
      success: true,
      data: [
        { id: 1, name: "alpha" },
        { id: 2, name: "beta" },
        { id: 3, name: "gamma" },
      ],
      rowCount: 3,
      fields: [
        { name: "id", type: "bigint" },
        { name: "name", type: "varchar" },
      ],
    });

    expect(calls).toHaveLength(3);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe("https://trino.example.com:443/v1/statement");
    expect(calls[0].body).toBe("SELECT id, name FROM listings");
    expect(calls[1].method).toBe("GET");
    expect(calls[1].url).toBe(
      "https://trino.example.com:443/v1/statement/queued/1/1",
    );
    expect(calls[2].method).toBe("GET");
    expect(calls[2].url).toBe(
      "https://trino.example.com:443/v1/statement/executing/1/2",
    );

    // Every hop carries Trino headers, Basic auth, and Cloudflare Access headers
    for (const call of calls) {
      expect(call.headers["X-Trino-User"]).toBe("analyst");
      expect(call.headers["X-Trino-Catalog"]).toBe("iceberg");
      expect(call.headers["X-Trino-Schema"]).toBe("core");
      expect(call.headers["CF-Access-Client-Id"]).toBe("cf-id.access");
      expect(call.headers["CF-Access-Client-Secret"]).toBe("cf-secret");
      expect(call.headers["Authorization"]).toBe(
        `Basic ${Buffer.from("analyst:secret").toString("base64")}`,
      );
    }
  });

  it("stops early at maxRows, marks truncated, and sends DELETE nextUri", async () => {
    const methods: Array<{ method: string; url: string }> = [];
    const seenBatches: Record<string, unknown>[][] = [];

    const mockFetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method || "GET";
        methods.push({ method, url });

        if (method === "POST") {
          return jsonResponse({
            id: "q-maxrows",
            nextUri: "https://trino.example.com:443/v1/statement/executing/2",
            columns: [{ name: "n", type: "integer" }],
            data: [[1], [2], [3]],
          });
        }
        if (method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      },
    );

    const engine = new TrinoEngine({ fetch: mockFetch as typeof fetch });
    const result = await engine.executeQuery(
      makeConnection(),
      "SELECT n FROM big_table",
      {
        maxRows: 2,
        onRows: batch => seenBatches.push(batch),
      },
    );

    expect(result).toEqual({
      success: true,
      data: [{ n: 1 }, { n: 2 }],
      rowCount: 2,
      fields: [{ name: "n", type: "integer" }],
      truncated: true,
    });
    expect(seenBatches).toEqual([[{ n: 1 }, { n: 2 }]]);
    expect(methods).toEqual([
      { method: "POST", url: "https://trino.example.com:443/v1/statement" },
      {
        method: "DELETE",
        url: "https://trino.example.com:443/v1/statement/executing/2",
      },
    ]);
  });

  it("surfaces Trino protocol errorName and message", async () => {
    const mockFetch = vi.fn(async () =>
      jsonResponse({
        id: "q-err",
        error: {
          errorCode: 1,
          errorName: "SYNTAX_ERROR",
          errorType: "USER_ERROR",
          message: "line 1:8: mismatched input 'FROM'",
        },
      }),
    );

    const engine = new TrinoEngine({ fetch: mockFetch as typeof fetch });
    const result = await engine.executeQuery(makeConnection(), "SELECT FROM");

    expect(result).toEqual({
      success: false,
      error: "SYNTAX_ERROR: line 1:8: mismatched input 'FROM'",
    });
  });

  it("surfaces HTTP 401/403 errors (e.g. Cloudflare Access or auth failures)", async () => {
    const mockFetch = vi.fn(
      async () =>
        new Response("Forbidden: invalid Cloudflare Access service token", {
          status: 403,
          statusText: "Forbidden",
        }),
    );

    const engine = new TrinoEngine({ fetch: mockFetch as typeof fetch });
    const result = await engine.executeQuery(makeConnection(), "SELECT 1");

    expect(result.success).toBe(false);
    expect(result.error).toContain("403 Forbidden");
    expect(result.error).toContain("Cloudflare Access");
  });

  it("cancels an in-flight query via cancelQuery(executionId) by sending DELETE nextUri with auth & custom headers", async () => {
    let resolvePollStarted!: () => void;
    const pollStarted = new Promise<void>(resolve => {
      resolvePollStarted = resolve;
    });

    const deleteCalls: Array<{
      url: string;
      headers: Record<string, string>;
    }> = [];

    const mockFetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method || "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;

        if (method === "POST") {
          return jsonResponse({
            id: "q-cancel",
            nextUri: "https://trino.example.com:443/v1/statement/executing/99",
            stats: { state: "QUEUED" },
          });
        }

        if (method === "GET") {
          resolvePollStarted();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("The operation was aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }

        if (method === "DELETE") {
          deleteCalls.push({ url, headers });
          return new Response(null, { status: 204 });
        }

        throw new Error(`Unexpected ${method} ${url}`);
      },
    );

    const engine = new TrinoEngine({ fetch: mockFetch as typeof fetch });
    const queryPromise = engine.executeQuery(
      makeConnection(),
      "SELECT slow_fn()",
      { executionId: "exec-42" },
    );

    await pollStarted;

    const cancelResult = await engine.cancelQuery("exec-42");
    expect(cancelResult).toEqual({ success: true });

    const queryResult = await queryPromise;
    expect(queryResult).toEqual({
      success: false,
      error: "Query cancelled",
    });

    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0].url).toBe(
      "https://trino.example.com:443/v1/statement/executing/99",
    );
    expect(deleteCalls[0].headers["CF-Access-Client-Id"]).toBe("cf-id.access");
    expect(deleteCalls[0].headers["CF-Access-Client-Secret"]).toBe("cf-secret");
    expect(deleteCalls[0].headers["Authorization"]).toBe(
      `Basic ${Buffer.from("analyst:secret").toString("base64")}`,
    );

    // Unknown executionId returns QUERY_NOT_FOUND
    expect(await engine.cancelQuery("does-not-exist")).toEqual({
      success: false,
      error: QUERY_NOT_FOUND,
    });
  });

  it("tests connection by executing SELECT 1", async () => {
    const queries: string[] = [];
    const mockFetch = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === "string") {
          queries.push(init.body);
        }
        return jsonResponse({
          id: "q-ping",
          columns: [{ name: "_col0", type: "integer" }],
          data: [[1]],
        });
      },
    );

    const engine = new TrinoEngine({ fetch: mockFetch as typeof fetch });
    expect(await engine.testConnection(makeConnection())).toEqual({
      success: true,
    });
    expect(queries).toEqual(["SELECT 1"]);
  });
});

describe("TrinoDatabaseDriver", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubTrinoSql(
    handler: (sql: string) => {
      columns: Array<{ name: string; type: string }>;
      data: unknown[][];
    },
  ) {
    const executedSql: string[] = [];
    const mockFetch = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const sql = String(init?.body ?? "");
        executedSql.push(sql);
        const { columns, data } = handler(sql);
        return jsonResponse({ id: "q", columns, data });
      },
    );
    vi.stubGlobal("fetch", mockFetch);
    return { executedSql, mockFetch };
  }

  it("returns Trino driver metadata", () => {
    const driver = new TrinoDatabaseDriver();
    expect(driver.getMetadata()).toEqual({
      type: "trino",
      displayName: "Trino",
      consoleLanguage: "sql",
    });
  });

  it("browses catalog -> schema -> table/view -> column hierarchy", async () => {
    const { executedSql } = stubTrinoSql(sql => {
      if (sql === "SHOW CATALOGS") {
        return {
          columns: [{ name: "Catalog", type: "varchar" }],
          data: [["system"], ["iceberg"], ["hive"]],
        };
      }
      if (sql === 'SHOW SCHEMAS FROM "iceberg"') {
        return {
          columns: [{ name: "Schema", type: "varchar" }],
          data: [["information_schema"], ["analytics"], ["raw"]],
        };
      }
      if (sql.includes('"iceberg".information_schema.tables')) {
        return {
          columns: [
            { name: "table_name", type: "varchar" },
            { name: "table_type", type: "varchar" },
          ],
          data: [
            ["events", "BASE TABLE"],
            ["daily_active_users", "VIEW"],
          ],
        };
      }
      if (sql.includes('"iceberg".information_schema.columns')) {
        return {
          columns: [
            { name: "column_name", type: "varchar" },
            { name: "data_type", type: "varchar" },
          ],
          data: [
            ["event_id", "varchar"],
            ["created_at", "timestamp(6) with time zone"],
          ],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const driver = new TrinoDatabaseDriver();
    const db = makeConnection();

    // 1. Root catalogs (excludes system)
    const catalogs = await driver.getTreeRoot(db);
    expect(catalogs).toEqual([
      {
        id: "iceberg",
        label: "iceberg",
        kind: "database",
        hasChildren: true,
        metadata: {
          catalog: "iceberg",
          databaseId: "iceberg",
          databaseName: "iceberg",
        },
      },
      {
        id: "hive",
        label: "hive",
        kind: "database",
        hasChildren: true,
        metadata: {
          catalog: "hive",
          databaseId: "hive",
          databaseName: "hive",
        },
      },
    ]);

    // 2. Schemas (excludes information_schema)
    const schemas = await driver.getChildren(db, catalogs[0]);
    expect(schemas).toEqual([
      {
        id: "iceberg.analytics",
        label: "analytics",
        kind: "schema",
        hasChildren: true,
        metadata: {
          catalog: "iceberg",
          schema: "analytics",
          databaseId: "iceberg",
          databaseName: "iceberg",
        },
      },
      {
        id: "iceberg.raw",
        label: "raw",
        kind: "schema",
        hasChildren: true,
        metadata: {
          catalog: "iceberg",
          schema: "raw",
          databaseId: "iceberg",
          databaseName: "iceberg",
        },
      },
    ]);

    // 3. Tables & views
    const tables = await driver.getChildren(db, schemas[0]);
    expect(tables).toEqual([
      {
        id: "iceberg.analytics.events",
        label: "events",
        kind: "table",
        hasChildren: true,
        metadata: {
          catalog: "iceberg",
          schema: "analytics",
          table: "events",
          tableName: "events",
          databaseId: "iceberg",
          databaseName: "iceberg",
        },
      },
      {
        id: "iceberg.analytics.daily_active_users",
        label: "daily_active_users",
        kind: "view",
        hasChildren: true,
        metadata: {
          catalog: "iceberg",
          schema: "analytics",
          table: "daily_active_users",
          tableName: "daily_active_users",
          databaseId: "iceberg",
          databaseName: "iceberg",
        },
      },
    ]);

    // 4. Columns
    const columns = await driver.getChildren(db, tables[0]);
    expect(columns).toEqual([
      {
        id: "iceberg.analytics.events.event_id",
        label: "event_id: varchar",
        kind: "column",
        hasChildren: false,
        metadata: {
          catalog: "iceberg",
          schema: "analytics",
          table: "events",
          tableName: "events",
          columnName: "event_id",
          columnType: "varchar",
          databaseId: "iceberg",
          databaseName: "iceberg",
        },
      },
      {
        id: "iceberg.analytics.events.created_at",
        label: "created_at: timestamp(6) with time zone",
        kind: "column",
        hasChildren: false,
        metadata: {
          catalog: "iceberg",
          schema: "analytics",
          table: "events",
          tableName: "events",
          columnName: "created_at",
          columnType: "timestamp(6) with time zone",
          databaseId: "iceberg",
          databaseName: "iceberg",
        },
      },
    ]);

    expect(executedSql).toHaveLength(4);
  });

  it("filters getTreeRoot to configured connection.catalog when set", async () => {
    stubTrinoSql(sql => {
      if (sql === "SHOW CATALOGS") {
        return {
          columns: [{ name: "Catalog", type: "varchar" }],
          data: [["system"], ["iceberg"], ["hive"]],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const driver = new TrinoDatabaseDriver();
    const catalogs = await driver.getTreeRoot(
      makeConnection({ catalog: "iceberg" }),
    );
    expect(catalogs.map(c => c.id)).toEqual(["iceberg"]);
  });

  it("loads autocomplete data for configured catalog", async () => {
    const { executedSql } = stubTrinoSql(sql => {
      if (sql.includes('"iceberg".information_schema.columns')) {
        return {
          columns: [
            { name: "table_schema", type: "varchar" },
            { name: "table_name", type: "varchar" },
            { name: "column_name", type: "varchar" },
            { name: "data_type", type: "varchar" },
          ],
          data: [
            ["analytics", "events", "event_id", "varchar"],
            ["analytics", "events", "user_id", "bigint"],
            ["raw", "users", "id", "bigint"],
          ],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const driver = new TrinoDatabaseDriver();
    const autocomplete = await driver.getAutocompleteData(
      makeConnection({ catalog: "iceberg" }),
    );

    expect(autocomplete).toEqual({
      analytics: {
        events: [
          { name: "event_id", type: "varchar" },
          { name: "user_id", type: "bigint" },
        ],
      },
      raw: {
        users: [{ name: "id", type: "bigint" }],
      },
    });
    expect(executedSql).toHaveLength(1);
    expect(executedSql[0]).toContain("table_schema <> 'information_schema'");
  });

  it("loads autocomplete data across discovered non-system catalogs when no catalog is configured", async () => {
    stubTrinoSql(sql => {
      if (sql === "SHOW CATALOGS") {
        return {
          columns: [{ name: "Catalog", type: "varchar" }],
          data: [["system"], ["iceberg"], ["hive"]],
        };
      }
      if (sql.includes('"iceberg".information_schema.columns')) {
        return {
          columns: [
            { name: "table_schema", type: "varchar" },
            { name: "table_name", type: "varchar" },
            { name: "column_name", type: "varchar" },
            { name: "data_type", type: "varchar" },
          ],
          data: [["analytics", "events", "id", "bigint"]],
        };
      }
      if (sql.includes('"hive".information_schema.columns')) {
        return {
          columns: [
            { name: "table_schema", type: "varchar" },
            { name: "table_name", type: "varchar" },
            { name: "column_name", type: "varchar" },
            { name: "data_type", type: "varchar" },
          ],
          data: [["default", "logs", "ts", "timestamp"]],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const driver = new TrinoDatabaseDriver();
    const autocomplete = await driver.getAutocompleteData(makeConnection());

    expect(autocomplete).toEqual({
      "iceberg.analytics": {
        events: [{ name: "id", type: "bigint" }],
      },
      "hive.default": {
        logs: [{ name: "ts", type: "timestamp" }],
      },
    });
  });
});
