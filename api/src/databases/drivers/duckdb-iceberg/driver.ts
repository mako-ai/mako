/**
 * DuckDB Iceberg REST Catalog database driver (`duckdb-iceberg`).
 *
 * Implements both `DatabaseDriver` (schema tree, autocomplete, metadata) and
 * `QueryEngine` (query execution, testConnection, cancelQuery, lifecycle) so it
 * can be registered in both `databaseRegistry` and `engines.ts` as a single
 * shared instance.
 */
import type { IDatabaseConnection } from "../../../database/workspace-schema";
import type {
  BatchWriteResult,
  ColumnDefinition,
  DatabaseDriver,
  DatabaseDriverMetadata,
  DatabaseTreeNode,
  InsertOptions,
  UpsertOptions,
} from "../../driver";
import type { QueryEngine } from "../../engine";
import type {
  CancelResult,
  ConnectionTestResult,
  DatabaseQuery,
  QueryExecuteOptions,
  QueryResult,
} from "../../query-types";
import {
  escapeDuckDBString,
  ICEBERG_CATALOG_ALIAS,
  parseDuckDBIcebergConfig,
  quoteDuckDBIdentifier,
} from "./config";
import {
  inferIcebergColumnsFromRows,
  mapSourceTypeToIcebergSql,
} from "./iceberg-types";
import { DirectIcebergWriter } from "./iceberg-writer";
import { getDuckDBQueryRunner, type DuckDBQueryRunner } from "./runner";

const SYSTEM_SCHEMAS = new Set(["information_schema", "pg_catalog"]);
const METADATA_QUERY_TIMEOUT_MS = 60_000;
const METADATA_MAX_ROWS = 50_000;

function workspaceIdOf(database: IDatabaseConnection): string {
  const ws = database.workspaceId;
  if (ws && typeof ws === "object" && "toString" in ws) {
    return ws.toString();
  }
  return String(ws || "default");
}

function connectionIdOf(database: IDatabaseConnection): string {
  const id = database._id;
  if (id && typeof id === "object" && "toString" in id) {
    return id.toString();
  }
  return String(id || "unknown");
}

function mapColumnNodes(
  schemaName: string,
  tableName: string,
  rows: Array<{
    column_name?: string;
    column_type?: string;
    data_type?: string;
  }>,
): DatabaseTreeNode[] {
  return rows
    .filter(
      (
        row,
      ): row is {
        column_name: string;
        column_type?: string;
        data_type?: string;
      } => typeof row.column_name === "string" && row.column_name.length > 0,
    )
    .map(row => {
      const colType = row.column_type || row.data_type || "UNKNOWN";
      return {
        id: `${schemaName}.${tableName}.${row.column_name}`,
        label: `${row.column_name}: ${colType}`,
        kind: "column",
        hasChildren: false,
        metadata: {
          databaseName: ICEBERG_CATALOG_ALIAS,
          schemaName,
          tableName,
          columnName: row.column_name,
          columnType: colType,
        },
      };
    });
}

export class DuckDBIcebergDatabaseDriver
  implements DatabaseDriver, QueryEngine
{
  private readonly resolveRunner: () => DuckDBQueryRunner;

  constructor(runner?: DuckDBQueryRunner | (() => DuckDBQueryRunner)) {
    if (typeof runner === "function") {
      this.resolveRunner = runner;
    } else if (runner) {
      this.resolveRunner = () => runner;
    } else {
      this.resolveRunner = getDuckDBQueryRunner;
    }
  }

  getMetadata(): DatabaseDriverMetadata {
    return {
      type: "duckdb-iceberg",
      displayName: "Iceberg (DuckDB)",
      consoleLanguage: "sql",
    };
  }

  quoteIdentifier(name: string): string {
    return quoteDuckDBIdentifier(name);
  }

  formatTableRef(schema: string | undefined, table: string): string {
    if (schema) {
      return `${quoteDuckDBIdentifier(schema)}.${quoteDuckDBIdentifier(table)}`;
    }
    return quoteDuckDBIdentifier(table);
  }

  // ============ DESTINATION DIALECT & DIRECT ICEBERG WRITE CAPABILITIES ============

  supportsWrites(): boolean {
    return true;
  }

  requiresTypedColumns(): boolean {
    return true;
  }

  mapColumnType(sourceType: string): string {
    return mapSourceTypeToIcebergSql(sourceType);
  }

  inferSchema(rows: Record<string, unknown>[]): ColumnDefinition[] {
    return inferIcebergColumnsFromRows(rows);
  }

  private createWriter(database: IDatabaseConnection): DirectIcebergWriter {
    const config = parseDuckDBIcebergConfig(
      database.connection as unknown as Record<string, unknown>,
    );
    return new DirectIcebergWriter(config);
  }

  async ensureSchema(
    database: IDatabaseConnection,
    schemaName: string,
  ): Promise<{ success: boolean; created?: boolean; error?: string }> {
    return this.createWriter(database).ensureSchema(schemaName);
  }

  async tableExists(
    database: IDatabaseConnection,
    tableName: string,
    options?: InsertOptions,
  ): Promise<boolean> {
    const schema = options?.schema || "default";
    return this.createWriter(database).tableExists(schema, tableName);
  }

  async createTable(
    database: IDatabaseConnection,
    tableName: string,
    columns: ColumnDefinition[],
    options?: InsertOptions,
  ): Promise<{ success: boolean; error?: string }> {
    const schema = options?.schema || "default";
    return this.createWriter(database).createTable(
      schema,
      tableName,
      columns,
      options,
    );
  }

  async addMissingColumns(
    database: IDatabaseConnection,
    tableName: string,
    schemaName: string,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    await this.createWriter(database).addMissingColumns(
      schemaName || "default",
      tableName,
      rows,
    );
  }

  async insertBatch(
    database: IDatabaseConnection,
    tableName: string,
    rows: Record<string, unknown>[],
    options?: InsertOptions,
  ): Promise<BatchWriteResult> {
    const schema = options?.schema || "default";
    return this.createWriter(database).insertBatch(schema, tableName, rows);
  }

  async upsertBatch(
    database: IDatabaseConnection,
    tableName: string,
    rows: Record<string, unknown>[],
    keyColumns: string[],
    options?: UpsertOptions,
  ): Promise<BatchWriteResult> {
    const schema = options?.schema || "default";
    return this.createWriter(database).upsertBatch(
      schema,
      tableName,
      rows,
      keyColumns,
      options,
    );
  }

  async deleteBatch(
    database: IDatabaseConnection,
    tableName: string,
    keyFilters: Record<string, unknown>,
    options?: InsertOptions,
  ): Promise<BatchWriteResult> {
    const schema = options?.schema || "default";
    return this.createWriter(database).deleteBatch(
      schema,
      tableName,
      keyFilters,
    );
  }

  async createStagingTable(
    database: IDatabaseConnection,
    originalTableName: string,
    stagingTableName: string,
    options?: InsertOptions,
  ): Promise<{ success: boolean; error?: string }> {
    const primarySchema = options?.schema || "default";
    const stagingSchema = options?.stagingSchema || primarySchema;
    return this.createWriter(database).createStagingTable({
      primarySchema,
      stagingSchema,
      originalTableName,
      stagingTableName,
    });
  }

  async swapStagingTable(
    database: IDatabaseConnection,
    originalTableName: string,
    stagingTableName: string,
    options?: InsertOptions,
  ): Promise<{ success: boolean; error?: string }> {
    const primarySchema = options?.schema || "default";
    const stagingSchema = options?.stagingSchema || primarySchema;
    return this.createWriter(database).swapStagingTable({
      primarySchema,
      stagingSchema,
      originalTableName,
      stagingTableName,
    });
  }

  async dropTable(
    database: IDatabaseConnection,
    tableName: string,
    options?: InsertOptions,
  ): Promise<{ success: boolean; error?: string }> {
    const schema = options?.schema || "default";
    return this.createWriter(database).dropTable(schema, tableName, false);
  }

  async executeQuery(
    database: IDatabaseConnection,
    query: DatabaseQuery,
    options?: QueryExecuteOptions,
  ): Promise<QueryResult> {
    if (typeof query !== "string") {
      return {
        success: false,
        error: "DuckDB Iceberg driver only supports SQL string queries",
      };
    }

    let config;
    try {
      config = parseDuckDBIcebergConfig(
        database.connection as unknown as Record<string, unknown>,
      );
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const result = await this.resolveRunner().execute({
      workspaceId: workspaceIdOf(database),
      connectionId: connectionIdOf(database),
      config,
      sql: query,
      databaseName: options?.databaseName,
      executionId: options?.executionId,
      maxRows: options?.maxRows,
      timeoutMs: options?.maxWakeTimeoutMs,
      signal: options?.signal,
    });

    if (result.success && options?.onRows && Array.isArray(result.data)) {
      options.onRows(result.data);
    }

    return result;
  }

  async testConnection(
    database: IDatabaseConnection,
  ): Promise<ConnectionTestResult> {
    try {
      const config = parseDuckDBIcebergConfig(
        database.connection as unknown as Record<string, unknown>,
      );
      return await this.resolveRunner().testConnection({
        workspaceId: workspaceIdOf(database),
        connectionId: connectionIdOf(database),
        config,
      });
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async cancelQuery(executionId: string): Promise<CancelResult> {
    return this.resolveRunner().cancel(executionId);
  }

  async closeAllConnections(): Promise<void> {
    await this.resolveRunner().closeAll?.();
  }

  private async runMetadataQuery(
    database: IDatabaseConnection,
    sql: string,
  ): Promise<QueryResult> {
    const config = parseDuckDBIcebergConfig(
      database.connection as unknown as Record<string, unknown>,
    );
    return this.resolveRunner().execute({
      workspaceId: workspaceIdOf(database),
      connectionId: connectionIdOf(database),
      config,
      sql,
      maxRows: METADATA_MAX_ROWS,
      timeoutMs: METADATA_QUERY_TIMEOUT_MS,
    });
  }

  async getTreeRoot(
    database: IDatabaseConnection,
  ): Promise<DatabaseTreeNode[]> {
    const catalogLit = escapeDuckDBString(ICEBERG_CATALOG_ALIAS);
    const result = await this.runMetadataQuery(
      database,
      `SELECT DISTINCT schema_name
       FROM duckdb_tables()
       WHERE database_name = ${catalogLit}
         AND schema_name NOT IN ('information_schema', 'pg_catalog')
       ORDER BY schema_name`,
    );

    let schemaNames: string[] = [];
    if (
      result.success &&
      Array.isArray(result.data) &&
      result.data.length > 0
    ) {
      schemaNames = result.data
        .map((row: { schema_name?: string }) => row.schema_name)
        .filter(
          (name: string | undefined): name is string =>
            typeof name === "string" &&
            name.length > 0 &&
            !SYSTEM_SCHEMAS.has(name),
        );
    } else {
      // Fallback to SHOW ALL TABLES for catalogs where duckdb_tables() does not
      // eagerly enumerate namespaces.
      const fallback = await this.runMetadataQuery(
        database,
        `SELECT DISTINCT schema AS schema_name
         FROM (SHOW ALL TABLES)
         WHERE database = ${catalogLit}
         ORDER BY schema_name`,
      );
      if (fallback.success && Array.isArray(fallback.data)) {
        schemaNames = fallback.data
          .map((row: { schema_name?: string }) => row.schema_name)
          .filter(
            (name: string | undefined): name is string =>
              typeof name === "string" &&
              name.length > 0 &&
              !SYSTEM_SCHEMAS.has(name),
          );
      }
    }

    return schemaNames.map(schemaName => ({
      id: schemaName,
      label: schemaName,
      kind: "schema",
      hasChildren: true,
      metadata: {
        databaseName: ICEBERG_CATALOG_ALIAS,
        schemaName,
      },
    }));
  }

  async getChildren(
    database: IDatabaseConnection,
    parent: { kind: string; id: string; metadata?: any },
  ): Promise<DatabaseTreeNode[]> {
    const catalogLit = escapeDuckDBString(ICEBERG_CATALOG_ALIAS);

    if (parent.kind === "schema" || parent.kind === "database") {
      const schemaName: string | undefined =
        parent.metadata?.schemaName ||
        parent.metadata?.databaseName ||
        parent.id;
      if (!schemaName) return [];

      const schemaLit = escapeDuckDBString(schemaName);
      const result = await this.runMetadataQuery(
        database,
        `SELECT table_name AS name, 'table' AS kind
         FROM duckdb_tables()
         WHERE database_name = ${catalogLit}
           AND schema_name = ${schemaLit}
         UNION ALL
         SELECT view_name AS name, 'view' AS kind
         FROM duckdb_views()
         WHERE database_name = ${catalogLit}
           AND schema_name = ${schemaLit}
         ORDER BY name`,
      );

      if (!result.success || !Array.isArray(result.data)) {
        return [];
      }

      return result.data
        .filter(
          (row: { name?: string }): row is { name: string; kind?: string } =>
            typeof row.name === "string" && row.name.length > 0,
        )
        .map(row => ({
          id: `${schemaName}.${row.name}`,
          label: row.name,
          kind: row.kind === "view" ? "view" : "table",
          hasChildren: true,
          metadata: {
            databaseName: ICEBERG_CATALOG_ALIAS,
            schemaName,
            tableName: row.name,
          },
        }));
    }

    if (parent.kind === "table" || parent.kind === "view") {
      const schemaName: string | undefined = parent.metadata?.schemaName;
      const tableName: string | undefined = parent.metadata?.tableName;
      if (!schemaName || !tableName) return [];

      const qualified = `${quoteDuckDBIdentifier(ICEBERG_CATALOG_ALIAS)}.${quoteDuckDBIdentifier(schemaName)}.${quoteDuckDBIdentifier(tableName)}`;
      const described = await this.runMetadataQuery(
        database,
        `DESCRIBE ${qualified}`,
      );

      if (
        described.success &&
        Array.isArray(described.data) &&
        described.data.length > 0
      ) {
        return mapColumnNodes(schemaName, tableName, described.data);
      }

      const fallback = await this.runMetadataQuery(
        database,
        `SELECT column_name, data_type
         FROM duckdb_columns()
         WHERE database_name = ${catalogLit}
           AND schema_name = ${escapeDuckDBString(schemaName)}
           AND table_name = ${escapeDuckDBString(tableName)}
         ORDER BY column_index`,
      );

      if (!fallback.success || !Array.isArray(fallback.data)) {
        return [];
      }

      return mapColumnNodes(schemaName, tableName, fallback.data);
    }

    return [];
  }

  async getAutocompleteData(
    database: IDatabaseConnection,
  ): Promise<
    Record<string, Record<string, Array<{ name: string; type: string }>>>
  > {
    const catalogLit = escapeDuckDBString(ICEBERG_CATALOG_ALIAS);
    const result = await this.runMetadataQuery(
      database,
      `SELECT schema_name, table_name, column_name, data_type
       FROM duckdb_columns()
       WHERE database_name = ${catalogLit}
         AND schema_name NOT IN ('information_schema', 'pg_catalog')
       ORDER BY schema_name, table_name, column_index`,
    );

    if (!result.success || !Array.isArray(result.data)) {
      return {};
    }

    const schema: Record<
      string,
      Record<string, Array<{ name: string; type: string }>>
    > = {};

    for (const row of result.data as Array<{
      schema_name?: string;
      table_name?: string;
      column_name?: string;
      data_type?: string;
    }>) {
      if (!row.schema_name || !row.table_name || !row.column_name) continue;
      schema[row.schema_name] ??= {};
      schema[row.schema_name][row.table_name] ??= [];
      schema[row.schema_name][row.table_name].push({
        name: row.column_name,
        type: row.data_type || "UNKNOWN",
      });
    }

    return schema;
  }
}
