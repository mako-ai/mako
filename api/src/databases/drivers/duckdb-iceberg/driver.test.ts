import { afterEach, describe, expect, it, vi } from "vitest";
import type { IDatabaseConnection } from "../../../database/workspace-schema";
import { DuckDBIcebergDatabaseDriver } from "./driver";
import { LocalDuckDBQueryRunner } from "./local-runner";
import {
  getDuckDBQueryRunner,
  resetDuckDBQueryRunnerForTests,
  type DuckDBQueryRunner,
  type DuckDBRunnerExecuteRequest,
} from "./runner";

function makeConnection(
  overrides: Record<string, unknown> = {},
): IDatabaseConnection {
  return {
    _id: { toString: () => "conn-123" },
    workspaceId: { toString: () => "ws-456" },
    name: "Polaris Prod",
    type: "duckdb-iceberg",
    connection: {
      catalogUrl: "https://polaris.realadvisor.com/api/catalog",
      warehouse: "polaris_prod",
      authMethod: "oauth2",
      clientId: "mako-svc",
      clientSecret: "secret-123",
      ...overrides,
    },
  } as unknown as IDatabaseConnection;
}

describe("DuckDBIcebergDatabaseDriver", () => {
  afterEach(() => {
    delete process.env.DUCKDB_QUERY_PROVIDER;
    resetDuckDBQueryRunnerForTests();
    vi.restoreAllMocks();
  });

  it("exposes expected metadata and identifier quoting", () => {
    const driver = new DuckDBIcebergDatabaseDriver();
    expect(driver.getMetadata()).toEqual({
      type: "duckdb-iceberg",
      displayName: "Iceberg (DuckDB)",
      consoleLanguage: "sql",
    });
    expect(driver.quoteIdentifier("my_col")).toBe('"my_col"');
    expect(driver.formatTableRef("sales", "orders")).toBe('"sales"."orders"');
    expect(driver.formatTableRef(undefined, "orders")).toBe('"orders"');
  });

  it("selects local runner by default in dev/test, k8s in production, and refuses local in production", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "test";
      delete process.env.DUCKDB_QUERY_PROVIDER;
      expect(getDuckDBQueryRunner().provider).toBe("local");

      process.env.DUCKDB_QUERY_PROVIDER = "k8s";
      expect(getDuckDBQueryRunner().provider).toBe("k8s");

      process.env.NODE_ENV = "production";
      delete process.env.DUCKDB_QUERY_PROVIDER;
      resetDuckDBQueryRunnerForTests();
      expect(getDuckDBQueryRunner().provider).toBe("k8s");

      process.env.DUCKDB_QUERY_PROVIDER = "local";
      resetDuckDBQueryRunnerForTests();
      expect(() => getDuckDBQueryRunner()).toThrow(/disabled in production/i);

      process.env.DUCKDB_QUERY_PROVIDER = "invalid";
      expect(() => getDuckDBQueryRunner()).toThrow(
        /Invalid DUCKDB_QUERY_PROVIDER/,
      );
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it("lists schemas in getTreeRoot and falls back to SHOW ALL TABLES when duckdb_tables() is empty", async () => {
    const queries: string[] = [];
    const mockRunner: DuckDBQueryRunner = {
      provider: "local",
      execute: vi.fn(async (req: DuckDBRunnerExecuteRequest) => {
        queries.push(req.sql);
        if (req.sql.includes("FROM duckdb_tables()")) {
          return { success: true, data: [], rowCount: 0 };
        }
        return {
          success: true,
          data: [
            { schema_name: "analytics" },
            { schema_name: "information_schema" },
            { schema_name: "raw" },
          ],
          rowCount: 3,
        };
      }),
      cancel: vi.fn(async () => ({ success: true })),
      testConnection: vi.fn(async () => ({ success: true })),
    };

    const driver = new DuckDBIcebergDatabaseDriver(mockRunner);
    const nodes = await driver.getTreeRoot(makeConnection());

    expect(queries).toHaveLength(2);
    expect(queries[1]).toContain("SHOW ALL TABLES");
    expect(nodes).toEqual([
      {
        id: "analytics",
        label: "analytics",
        kind: "schema",
        hasChildren: true,
        metadata: { databaseName: "lake", schemaName: "analytics" },
      },
      {
        id: "raw",
        label: "raw",
        kind: "schema",
        hasChildren: true,
        metadata: { databaseName: "lake", schemaName: "raw" },
      },
    ]);
  });

  it("lists tables/views for a schema and columns for a table in getChildren", async () => {
    const mockRunner: DuckDBQueryRunner = {
      provider: "local",
      execute: vi.fn(async (req: DuckDBRunnerExecuteRequest) => {
        if (req.sql.includes("duckdb_views()")) {
          return {
            success: true,
            data: [
              { name: "listings", kind: "table" },
              { name: "listings_v", kind: "view" },
            ],
            rowCount: 2,
          };
        }
        if (req.sql.startsWith("DESCRIBE")) {
          return {
            success: true,
            data: [
              { column_name: "id", column_type: "BIGINT" },
              { column_name: "price", column_type: "DOUBLE" },
            ],
            rowCount: 2,
          };
        }
        return { success: true, data: [], rowCount: 0 };
      }),
      cancel: vi.fn(async () => ({ success: true })),
      testConnection: vi.fn(async () => ({ success: true })),
    };

    const driver = new DuckDBIcebergDatabaseDriver(mockRunner);
    const conn = makeConnection();

    const tables = await driver.getChildren(conn, {
      kind: "schema",
      id: "analytics",
      metadata: { schemaName: "analytics" },
    });
    expect(tables).toEqual([
      {
        id: "analytics.listings",
        label: "listings",
        kind: "table",
        hasChildren: true,
        metadata: {
          databaseName: "lake",
          schemaName: "analytics",
          tableName: "listings",
        },
      },
      {
        id: "analytics.listings_v",
        label: "listings_v",
        kind: "view",
        hasChildren: true,
        metadata: {
          databaseName: "lake",
          schemaName: "analytics",
          tableName: "listings_v",
        },
      },
    ]);

    const cols = await driver.getChildren(conn, {
      kind: "table",
      id: "analytics.listings",
      metadata: { schemaName: "analytics", tableName: "listings" },
    });
    expect(cols).toEqual([
      {
        id: "analytics.listings.id",
        label: "id: BIGINT",
        kind: "column",
        hasChildren: false,
        metadata: {
          databaseName: "lake",
          schemaName: "analytics",
          tableName: "listings",
          columnName: "id",
          columnType: "BIGINT",
        },
      },
      {
        id: "analytics.listings.price",
        label: "price: DOUBLE",
        kind: "column",
        hasChildren: false,
        metadata: {
          databaseName: "lake",
          schemaName: "analytics",
          tableName: "listings",
          columnName: "price",
          columnType: "DOUBLE",
        },
      },
    ]);
  });

  it("builds autocomplete schema map from duckdb_columns()", async () => {
    const mockRunner: DuckDBQueryRunner = {
      provider: "local",
      execute: vi.fn(async () => ({
        success: true,
        data: [
          {
            schema_name: "crm",
            table_name: "leads",
            column_name: "id",
            data_type: "VARCHAR",
          },
          {
            schema_name: "crm",
            table_name: "leads",
            column_name: "created_at",
            data_type: "TIMESTAMP",
          },
        ],
        rowCount: 2,
      })),
      cancel: vi.fn(async () => ({ success: true })),
      testConnection: vi.fn(async () => ({ success: true })),
    };

    const driver = new DuckDBIcebergDatabaseDriver(mockRunner);
    const autocomplete = await driver.getAutocompleteData(makeConnection());
    expect(autocomplete).toEqual({
      crm: {
        leads: [
          { name: "id", type: "VARCHAR" },
          { name: "created_at", type: "TIMESTAMP" },
        ],
      },
    });
  });

  it("executes real in-process DuckDB queries via LocalDuckDBQueryRunner with row cap", async () => {
    const localRunner = new LocalDuckDBQueryRunner({
      skipBootstrapForTests: true,
    });
    const driver = new DuckDBIcebergDatabaseDriver(localRunner);
    const conn = makeConnection();

    const result = await driver.executeQuery(
      conn,
      "SELECT range AS n, 'row_' || range AS label FROM range(10)",
      { maxRows: 3 },
    );

    expect(result.success).toBe(true);
    expect(result.rowCount).toBe(3);
    expect(result.truncated).toBe(true);
    expect(result.fields).toEqual([
      { name: "n", type: "BIGINT" },
      { name: "label", type: "VARCHAR" },
    ]);
    expect(result.data).toHaveLength(3);

    const testRes = await driver.testConnection(conn);
    expect(testRes).toEqual({ success: true });
  });
});
