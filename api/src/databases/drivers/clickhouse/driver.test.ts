import { afterEach, describe, expect, it } from "vitest";
import type { IDatabaseConnection } from "../../../database/workspace-schema";
import { ClickHouseDatabaseDriver } from "./driver";
import { clickHouseEngine, type ClickHouseConnectDeps } from "./engine";

function makeConnection(
  fields: Record<string, unknown> = {},
): IDatabaseConnection {
  return {
    _id: "6577f0f0f0f0f0f0f0f0f0f0",
    name: "lakehouse",
    type: "clickhouse",
    connection: {
      host: "https://clickhouse-lake.example.com",
      port: 443,
      ssl: true,
      username: "lakehouse_reader",
      password: "secret",
      cf_access_client_id: "token-id.access",
      cf_access_client_secret: "token-secret",
      ...fields,
    },
  } as unknown as IDatabaseConnection;
}

type QueryHandler = (sql: string) => unknown[] | Promise<unknown[]>;

function installFakeEngine(handler: QueryHandler) {
  const queries: string[] = [];
  const clientConfigs: Array<{
    url: string;
    http_headers?: Record<string, string>;
  }> = [];

  const deps: ClickHouseConnectDeps = {
    now: () => 0,
    sleep: async () => undefined,
    createClient: config => {
      clientConfigs.push({
        url: config.url,
        http_headers: config.http_headers,
      });
      return {
        ping: async () => ({ success: true }),
        close: async () => undefined,
        query: async (params: { query: string }) => {
          queries.push(params.query);
          const rows = await handler(params.query);
          return {
            json: async () => rows,
          };
        },
      } as never;
    },
  };

  const swapped = clickHouseEngine as unknown as {
    deps: ClickHouseConnectDeps;
  };
  swapped.deps = deps;

  return { queries, clientConfigs };
}

describe("ClickHouseDatabaseDriver.getChildren", () => {
  const swapped = clickHouseEngine as unknown as {
    deps: ClickHouseConnectDeps;
  };
  const originalDeps = swapped.deps;

  afterEach(() => {
    swapped.deps = originalDeps;
  });

  it("uses system.tables and system.columns directly when populated", async () => {
    const fake = installFakeEngine(sql => {
      if (sql.includes("FROM system.tables")) {
        return [
          { name: "ch_post_merged_listings", engine: "MergeTree" },
          { name: "listings_view", engine: "View" },
          { name: "listings_mv", engine: "MaterializedView" },
        ];
      }
      if (sql.includes("FROM system.columns")) {
        return [
          { name: "id", type: "Int64" },
          { name: "title", type: "String" },
        ];
      }
      throw new Error(`Unexpected fallback query: ${sql}`);
    });

    const driver = new ClickHouseDatabaseDriver();
    const db = makeConnection();

    const tables = await driver.getChildren(db, {
      kind: "database",
      id: "default",
      metadata: { databaseName: "default" },
    });
    expect(tables).toEqual([
      {
        id: "default.ch_post_merged_listings",
        label: "ch_post_merged_listings",
        kind: "table",
        hasChildren: true,
        metadata: {
          databaseName: "default",
          tableName: "ch_post_merged_listings",
        },
      },
      {
        id: "default.listings_view",
        label: "listings_view",
        kind: "view",
        hasChildren: true,
        metadata: { databaseName: "default", tableName: "listings_view" },
      },
      {
        id: "default.listings_mv",
        label: "listings_mv",
        kind: "view",
        hasChildren: true,
        metadata: { databaseName: "default", tableName: "listings_mv" },
      },
    ]);

    const columns = await driver.getChildren(db, {
      kind: "table",
      id: "default.ch_post_merged_listings",
      metadata: {
        databaseName: "default",
        tableName: "ch_post_merged_listings",
      },
    });
    expect(columns).toEqual([
      {
        id: "default.ch_post_merged_listings.id",
        label: "id: Int64",
        kind: "column",
        hasChildren: false,
        metadata: {
          databaseName: "default",
          tableName: "ch_post_merged_listings",
          columnName: "id",
          columnType: "Int64",
        },
      },
      {
        id: "default.ch_post_merged_listings.title",
        label: "title: String",
        kind: "column",
        hasChildren: false,
        metadata: {
          databaseName: "default",
          tableName: "ch_post_merged_listings",
          columnName: "title",
          columnType: "String",
        },
      },
    ]);

    expect(fake.queries).toHaveLength(2);
    expect(fake.clientConfigs[0]).toEqual({
      url: "https://clickhouse-lake.example.com:443",
      http_headers: {
        "CF-Access-Client-Id": "token-id.access",
        "CF-Access-Client-Secret": "token-secret",
      },
    });
  });

  it("falls back to SHOW TABLES for DataLakeCatalog databases with dotted Iceberg table names", async () => {
    const fake = installFakeEngine(sql => {
      if (sql.includes("FROM system.tables")) {
        return [];
      }
      if (sql === "SHOW TABLES FROM `polaris_prod`") {
        return [
          { name: "iceberg_ch.agg_listings_features" },
          { name: "iceberg_ch.post_merged_listings" },
        ];
      }
      throw new Error(`Unexpected query: ${sql}`);
    });

    const driver = new ClickHouseDatabaseDriver();
    const nodes = await driver.getChildren(makeConnection(), {
      kind: "database",
      id: "polaris_prod",
      metadata: { databaseName: "polaris_prod" },
    });

    expect(nodes).toEqual([
      {
        id: "polaris_prod.iceberg_ch.agg_listings_features",
        label: "iceberg_ch.agg_listings_features",
        kind: "table",
        hasChildren: true,
        metadata: {
          databaseName: "polaris_prod",
          tableName: "iceberg_ch.agg_listings_features",
        },
      },
      {
        id: "polaris_prod.iceberg_ch.post_merged_listings",
        label: "iceberg_ch.post_merged_listings",
        kind: "table",
        hasChildren: true,
        metadata: {
          databaseName: "polaris_prod",
          tableName: "iceberg_ch.post_merged_listings",
        },
      },
    ]);
    expect(fake.queries).toHaveLength(2);
    expect(fake.queries[1]).toBe("SHOW TABLES FROM `polaris_prod`");
  });

  it("falls back to DESCRIBE TABLE with backtick-quoted dotted identifiers when system.columns is empty", async () => {
    const fake = installFakeEngine(sql => {
      if (sql.includes("FROM system.columns")) {
        return [];
      }
      if (
        sql ===
        "DESCRIBE TABLE `polaris_prod`.`iceberg_ch.post_merged_listings`"
      ) {
        return [
          {
            name: "id",
            type: "Nullable(Int64)",
            default_type: "",
            default_expression: "",
            comment: "",
            codec_expression: "",
            ttl_expression: "",
          },
          {
            name: "locality",
            type: "Nullable(String)",
            default_type: "",
            default_expression: "",
            comment: "",
            codec_expression: "",
            ttl_expression: "",
          },
        ];
      }
      throw new Error(`Unexpected query: ${sql}`);
    });

    const driver = new ClickHouseDatabaseDriver();
    const nodes = await driver.getChildren(makeConnection(), {
      kind: "table",
      id: "polaris_prod.iceberg_ch.post_merged_listings",
      metadata: {
        databaseName: "polaris_prod",
        tableName: "iceberg_ch.post_merged_listings",
      },
    });

    expect(nodes).toEqual([
      {
        id: "polaris_prod.iceberg_ch.post_merged_listings.id",
        label: "id: Nullable(Int64)",
        kind: "column",
        hasChildren: false,
        metadata: {
          databaseName: "polaris_prod",
          tableName: "iceberg_ch.post_merged_listings",
          columnName: "id",
          columnType: "Nullable(Int64)",
        },
      },
      {
        id: "polaris_prod.iceberg_ch.post_merged_listings.locality",
        label: "locality: Nullable(String)",
        kind: "column",
        hasChildren: false,
        metadata: {
          databaseName: "polaris_prod",
          tableName: "iceberg_ch.post_merged_listings",
          columnName: "locality",
          columnType: "Nullable(String)",
        },
      },
    ]);
    expect(fake.queries).toHaveLength(2);
    expect(fake.queries[1]).toBe(
      "DESCRIBE TABLE `polaris_prod`.`iceberg_ch.post_merged_listings`",
    );
  });

  it("escapes embedded backticks in database and table names during fallback", async () => {
    const fake = installFakeEngine(sql => {
      if (sql.includes("FROM system.tables")) return [];
      if (sql.includes("FROM system.columns")) return [];
      if (sql === "SHOW TABLES FROM `weird``db`") {
        return [{ name: "ns.tbl`name" }];
      }
      if (sql === "DESCRIBE TABLE `weird``db`.`ns.tbl``name`") {
        return [{ name: "col_a", type: "String" }];
      }
      throw new Error(`Unexpected query: ${sql}`);
    });

    const driver = new ClickHouseDatabaseDriver();
    const tables = await driver.getChildren(makeConnection(), {
      kind: "database",
      id: "weird`db",
      metadata: { databaseName: "weird`db" },
    });
    expect(tables).toHaveLength(1);
    expect(tables[0].label).toBe("ns.tbl`name");

    const columns = await driver.getChildren(makeConnection(), {
      kind: "table",
      id: tables[0].id,
      metadata: tables[0].metadata,
    });
    expect(columns).toHaveLength(1);
    expect(columns[0].label).toBe("col_a: String");
    expect(fake.queries).toContain("SHOW TABLES FROM `weird``db`");
    expect(fake.queries).toContain("DESCRIBE TABLE `weird``db`.`ns.tbl``name`");
  });

  it("returns empty without running fallback when system catalog query fails", async () => {
    const fake = installFakeEngine(sql => {
      if (sql.includes("FROM system.tables")) {
        throw new Error("Permission denied");
      }
      if (sql.includes("FROM system.columns")) {
        throw new Error("Permission denied");
      }
      throw new Error(`Fallback should not have run: ${sql}`);
    });

    const driver = new ClickHouseDatabaseDriver();
    expect(
      await driver.getChildren(makeConnection(), {
        kind: "database",
        id: "polaris_prod",
        metadata: { databaseName: "polaris_prod" },
      }),
    ).toEqual([]);
    expect(
      await driver.getChildren(makeConnection(), {
        kind: "table",
        id: "polaris_prod.iceberg_ch.post_merged_listings",
        metadata: {
          databaseName: "polaris_prod",
          tableName: "iceberg_ch.post_merged_listings",
        },
      }),
    ).toEqual([]);
    expect(fake.queries).toHaveLength(2);
  });

  it("escapes backslashes before backticks and quotes in identifiers and catalog filters", async () => {
    const fake = installFakeEngine(sql => {
      if (sql.includes("FROM system.tables")) return [];
      if (sql.startsWith("SHOW TABLES FROM")) {
        return [{ name: "t\\`name'\\x" }];
      }
      if (sql.includes("FROM system.columns")) return [];
      if (sql.startsWith("DESCRIBE TABLE")) {
        return [{ name: "id", type: "UInt64" }];
      }
      throw new Error(`Unexpected query: ${sql}`);
    });

    const driver = new ClickHouseDatabaseDriver();
    const craftedDb = "db\\` OR 1=1'\\";
    const tables = await driver.getChildren(makeConnection(), {
      kind: "database",
      id: craftedDb,
      metadata: { databaseName: craftedDb },
    });
    expect(tables).toHaveLength(1);
    const columns = await driver.getChildren(makeConnection(), {
      kind: "table",
      id: tables[0].id,
      metadata: tables[0].metadata,
    });
    expect(columns).toHaveLength(1);

    expect(fake.queries[0]).toContain(
      "WHERE database = 'db\\\\` OR 1=1''\\\\'",
    );
    expect(fake.queries[1]).toBe("SHOW TABLES FROM `db\\\\`` OR 1=1'\\\\`");
    expect(fake.queries[2]).toContain(
      "WHERE database = 'db\\\\` OR 1=1''\\\\'",
    );
    expect(fake.queries[2]).toContain("AND table = 't\\\\`name''\\\\x'");
    expect(fake.queries[3]).toBe(
      "DESCRIBE TABLE `db\\\\`` OR 1=1'\\\\`.`t\\\\``name'\\\\x`",
    );

    const rowCountSql = driver.buildRowCountBatchQuery(craftedDb, [
      "t\\`name'\\x",
    ]);
    expect(rowCountSql).toBe(
      "SELECT name AS table_id, coalesce(total_rows, 0) AS row_count FROM system.tables WHERE database = 'db\\\\` OR 1=1''\\\\' AND name IN ('t\\\\`name''\\\\x')",
    );
  });
});
