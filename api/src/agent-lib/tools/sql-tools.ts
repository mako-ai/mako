/**
 * Unified SQL Tools for Agent Library
 * Supports PostgreSQL, MySQL, BigQuery, SQLite, and Cloudflare D1 with a single tool surface.
 */

import {
  actingPrincipal,
  isWrite,
  principalMatches,
  notAWriterRefusal,
  recordWrite,
} from "../../access/connection-writes";
import { tool } from "ai";
import { z } from "zod";
import { Types } from "mongoose";
import type { IDatabaseConnection } from "../../database/workspace-schema";
import { connectionsRepo } from "../../repositories/connections";
import { quoteClickHouseIdentifier } from "../../databases/drivers/clickhouse/config";
import { databaseConnectionService } from "../../services/database-connection.service";
import { queryExecutionService } from "../../services/query-execution.service";
import { sqlReadOnlyAccessError } from "../../services/read-only-query.service";
import { findTopLevelKeyword } from "../../services/sql-query-utils";
import type { QueryAccess } from "../../auth/api-key-scopes";
import type { AgentToolExecutionContext } from "../../agents/types";
import type { ConsoleDataV2 } from "../types";
import {
  QUERY_RESULT_DEFAULT_ROWS,
  QUERY_RESULT_MAX_ROWS,
  formatRowsForModel,
} from "./shared/query-result-format";
import {
  truncateQueryResults,
  MAX_SAMPLE_ROWS,
  AGENT_QUERY_TIMEOUT_MS,
  registerAgentExecution,
  throwIfAborted,
  isAgentToolAbortError,
  withAgentTimeout,
} from "./shared/truncation";
import {
  ALL_SQL_TYPES,
  isSqlType,
  getDialect,
  ensureValidObjectId,
  escapePostgresLiteral,
  escapePostgresIdentifier,
  escapeBigQueryIdentifier,
  escapeMySqlIdentifier,
  escapeSqliteLiteral,
  escapeSqliteIdentifier,
} from "./shared/sql-dialects";
import { MYSQL_SYSTEM_DATABASES_SET } from "../../databases/drivers/mysql/driver";
import {
  bigQueryDescriptionsFromRows,
  dbtTableDescriptions,
  withDescriptions,
  type TableDescriptions,
} from "../../dbt/ontology/table-descriptions";

/** Budget for inspect_table's sample rows: enough to show the data's shape. */
const INSPECT_SAMPLE_MAX_CHARS = 8_000;

const SQL_MORE_ROWS_HINT =
  "To see more: aggregate or filter in SQL, pass maxRows (up to " +
  `${QUERY_RESULT_MAX_ROWS}), or put the query in a console and run_console ` +
  "so the user gets the full result in the results panel.";

// LIMIT enforcement (kept local as it has sql-tools specific logic)
const needsDefaultLimit = (sql: string): boolean => {
  const trimmed = sql.trim();
  if (!trimmed) return false;

  const normalized = trimmed
    .replace(/(--.*?$)/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .trim();

  if (!normalized) return false;

  const firstTokenMatch = normalized.match(/^[\s(]*([a-z]+)/i);
  if (!firstTokenMatch) return false;

  const firstToken = firstTokenMatch[1].toLowerCase();
  return firstToken === "select" || firstToken === "with";
};

/** The LIMIT appended to an agent's SELECT that names none. */
export const AGENT_DEFAULT_ROW_LIMIT = 500;

/** ClickHouse clauses that end a query: a LIMIT must come before them. */
const CLICKHOUSE_TRAILING_CLAUSE =
  /^(SETTINGS\s+\w+\s*=|FORMAT\s+(?!(?:ASC|DESC)\b)\w+\s*$)/i;

/**
 * The query as an agent tool runs it: with a default LIMIT when it has none.
 * `dialect` places it before ClickHouse's trailing SETTINGS / FORMAT.
 */
export const appendLimitIfMissing = (sql: string, dialect?: string): string => {
  if (!needsDefaultLimit(sql)) return sql;
  if (/\blimit\s+\d+/i.test(sql)) return sql;

  const trimmed = sql.trim().replace(/;\s*$/i, "");
  if (dialect === "clickhouse") {
    const tail = findTopLevelKeyword(trimmed, CLICKHOUSE_TRAILING_CLAUSE);
    // `t.format DESC` is a column, not the clause.
    if (tail > 0 && trimmed[tail - 1] !== ".") {
      const head = trimmed.slice(0, tail).trimEnd();
      return `${head}\nLIMIT ${AGENT_DEFAULT_ROW_LIMIT}\n${trimmed.slice(tail)};`;
    }
  }
  return `${trimmed}\nLIMIT ${AGENT_DEFAULT_ROW_LIMIT};`;
};

// Fetch and validate database connection
const fetchSqlDatabase = async (connectionId: string, workspaceId: string) => {
  ensureValidObjectId(connectionId, "connectionId");
  ensureValidObjectId(workspaceId, "workspaceId");

  const database = await connectionsRepo.findDatabaseConnectionById(
    connectionId,
    workspaceId,
  );

  if (!database) {
    throw new Error("Database connection not found or access denied");
  }

  if (!isSqlType(database.type)) {
    throw new Error(
      `This tool only supports SQL database connections (${Array.from(ALL_SQL_TYPES).join(", ")}). Got: ${database.type}`,
    );
  }

  return database as unknown as IDatabaseConnection;
};

// Zod schemas
const emptySchema = z.object({});

const connectionIdSchema = z.object({
  connectionId: z.string().describe("The connection ID"),
});

const connectionAndDbSchema = z.object({
  connectionId: z.string().describe("The connection ID"),
  database: z.string().describe("The database/dataset name"),
});

const inspectTableSchema = z.object({
  connectionId: z.string().describe("The connection ID"),
  database: z.string().describe("The database/dataset name"),
  table: z
    .string()
    .describe("The table name (may include schema prefix for Postgres)"),
});

const executeQuerySchema = z.object({
  connectionId: z.string().describe("The connection ID"),
  // Optional on purpose: a required `database` made models that omitted it
  // (reasonable for Postgres/MySQL connections with a configured default, or
  // fully-qualified BigQuery/ClickHouse queries) fail AI SDK input validation
  // before execute() ever ran — burning a whole step on "Invalid input".
  database: z
    .string()
    .optional()
    .describe(
      "The database/dataset name. Optional: defaults to the connection's " +
        "configured database (Postgres/MySQL/SQLite). For BigQuery and " +
        "ClickHouse, omit it and fully qualify tables in the query " +
        "(dataset.table / db.table), or pass the dataset name. " +
        "For Cloudflare D1, pass the database UUID from list_databases.",
    ),
  query: z.string().describe("The SQL query to execute"),
  maxRows: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      `Rows to show in the result table (default ${QUERY_RESULT_DEFAULT_ROWS}, at most ${QUERY_RESULT_MAX_ROWS}). Prefer aggregating in SQL over raising this.`,
    ),
});

// ============================================================================
// sql_list_connections
// ============================================================================
async function listSqlConnectionsImpl(workspaceId: string) {
  ensureValidObjectId(workspaceId, "workspaceId");

  const databases = (
    await connectionsRepo.listDatabaseConnections(workspaceId)
  ).filter(db => isSqlType(db.type));

  return databases.map(db => {
    const connection: Record<string, unknown> =
      (db as unknown as { connection: Record<string, unknown> }).connection ||
      {};
    const dialect = getDialect(db.type);

    let displayInfo: string;
    if (dialect === "postgresql" || dialect === "mysql") {
      const host = (connection.host || connection.instanceConnectionName) as
        string | undefined;
      const dbName = (connection.database || connection.db) as
        string | undefined;
      displayInfo = `${host || "unknown-host"}/${dbName || "unknown-db"}`;
    } else if (dialect === "bigquery") {
      displayInfo = (connection.project_id as string) || "unknown-project";
    } else {
      // SQLite/D1
      const dbId = connection.database_id as string | undefined;
      displayInfo = dbId || "main";
    }

    return {
      id: db._id.toString(),
      name: db.name,
      type: db.type,
      sqlDialect: dialect,
      displayName: `${db.name} (${dialect}: ${displayInfo})`,
      active: true,
    };
  });
}

// ============================================================================
// sql_list_databases
// ============================================================================
// Exported for the unified discovery tools (discovery-tools.ts), which
// dispatch on connection type.
export async function listSqlDatabasesImpl(
  connectionId: string,
  workspaceId: string,
  toolExecutionContext?: AgentToolExecutionContext,
) {
  const { executionId, signal, release } = registerAgentExecution(
    toolExecutionContext,
    "agent-sql-list-databases",
  );

  try {
    throwIfAborted(signal);
    const database = await fetchSqlDatabase(connectionId, workspaceId);
    const dialect = getDialect(database.type);

    if (dialect === "postgresql") {
      const result = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        `SELECT datname FROM pg_database WHERE datistemplate = false AND datallowconn = true ORDER BY datname;`,
        { executionId, signal },
      );

      if (!result.success) {
        throw new Error(result.error || "Failed to list databases");
      }

      return (result.data || []).map((row: { datname: string }) => ({
        name: row.datname,
        sqlDialect: dialect,
      }));
    }

    if (dialect === "mysql") {
      const result = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        "SHOW DATABASES",
        { executionId, signal },
      );

      if (!result.success) {
        throw new Error(result.error || "Failed to list databases");
      }

      return (result.data || [])
        .map(
          (row: { Database?: string; database?: string }) =>
            row.Database || row.database,
        )
        .filter(
          (name: string | undefined): name is string =>
            !!name && !MYSQL_SYSTEM_DATABASES_SET.has(name),
        )
        .map((name: string) => ({
          name,
          sqlDialect: dialect,
        }));
    }

    if (dialect === "bigquery") {
      const datasets = await databaseConnectionService.listBigQueryDatasets(
        database as Parameters<
          typeof databaseConnectionService.listBigQueryDatasets
        >[0],
      );
      throwIfAborted(signal);
      return datasets.map(ds => ({
        name: ds,
        sqlDialect: dialect,
      }));
    }

    if (dialect === "trino") {
      const result = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        "SHOW CATALOGS",
        { executionId, signal },
      );
      if (!result.success) {
        throw new Error(result.error || "Failed to list catalogs");
      }
      return (result.data || [])
        .map((row: Record<string, unknown>) =>
          String(row.Catalog ?? row.catalog ?? Object.values(row)[0] ?? ""),
        )
        .filter((name: string) => name && name !== "system")
        .map((name: string) => ({ name, sqlDialect: dialect }));
    }

    if (dialect === "duckdb") {
      const result = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        "SELECT DISTINCT schema_name FROM duckdb_tables() WHERE database_name = 'lake' AND schema_name NOT IN ('information_schema', 'pg_catalog') ORDER BY schema_name",
        { executionId, signal },
      );
      if (!result.success) {
        throw new Error(result.error || "Failed to list schemas");
      }
      return (result.data || [])
        .map((row: Record<string, unknown>) => String(row.schema_name ?? ""))
        .filter(Boolean)
        .map((name: string) => ({ name: `lake.${name}`, sqlDialect: dialect }));
    }

    if (dialect === "clickhouse") {
      const result = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        "SHOW DATABASES",
        { executionId, signal },
      );

      if (!result.success) {
        throw new Error(result.error || "Failed to list databases");
      }

      const systemDatabases = new Set([
        "system",
        "information_schema",
        "INFORMATION_SCHEMA",
      ]);

      return (result.data || [])
        .filter((row: { name: string }) => !systemDatabases.has(row.name))
        .map((row: { name: string }) => ({
          name: row.name,
          sqlDialect: dialect,
        }));
    }

    // SQLite/D1
    const connection: Record<string, unknown> =
      (database as unknown as { connection: Record<string, unknown> })
        .connection || {};
    const databaseId = connection.database_id as string | undefined;

    if (database.type === "cloudflare-d1") {
      if (databaseId) {
        return [{ id: databaseId, name: databaseId, sqlDialect: dialect }];
      }

      try {
        const d1Databases = await databaseConnectionService.listD1Databases(
          database as Parameters<
            typeof databaseConnectionService.listD1Databases
          >[0],
        );
        throwIfAborted(signal);
        return d1Databases.map(db => ({
          id: db.uuid,
          name: db.name,
          sqlDialect: dialect,
        }));
      } catch {
        return [{ name: "main", sqlDialect: dialect }];
      }
    }

    if (databaseId) {
      return [{ name: databaseId, sqlDialect: dialect }];
    }
    return [{ name: "main", sqlDialect: dialect }];
  } finally {
    release();
  }
}

// ============================================================================
// sql_list_tables
// ============================================================================
export async function listSqlTablesImpl(
  connectionId: string,
  databaseName: string,
  workspaceId: string,
  toolExecutionContext?: AgentToolExecutionContext,
) {
  if (!databaseName) {
    throw new Error("'database' is required");
  }

  const { executionId, signal, release } = registerAgentExecution(
    toolExecutionContext,
    "agent-sql-list-tables",
  );

  try {
    throwIfAborted(signal);
    const database = await fetchSqlDatabase(connectionId, workspaceId);
    const dialect = getDialect(database.type);

    if (dialect === "postgresql") {
      const result = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        `SELECT table_schema, table_name, table_type
         FROM information_schema.tables
         WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
         ORDER BY table_schema, table_name;`,
        { databaseName, executionId, signal },
      );

      if (!result.success) {
        throw new Error(result.error || "Failed to list tables");
      }

      return (result.data || []).map(
        (row: {
          table_schema: string;
          table_name: string;
          table_type: string;
        }) => {
          const name =
            row.table_schema === "public"
              ? row.table_name
              : `${row.table_schema}.${row.table_name}`;
          return {
            name,
            type: row.table_type === "VIEW" ? "view" : "table",
            schema: row.table_schema,
            sqlDialect: dialect,
          };
        },
      );
    }

    if (dialect === "mysql") {
      const safeDb = databaseName.replace(/'/g, "''");
      const result = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        `SELECT table_name AS table_name, table_type AS table_type
         FROM information_schema.tables
         WHERE table_schema = '${safeDb}'
         ORDER BY table_name;`,
        { databaseName, executionId, signal },
      );

      if (!result.success) {
        throw new Error(result.error || "Failed to list tables");
      }

      return (result.data || [])
        .map(
          (row: {
            table_name?: string;
            TABLE_NAME?: string;
            table_type?: string;
            TABLE_TYPE?: string;
          }) => ({
            name: row.table_name ?? row.TABLE_NAME,
            type: row.table_type ?? row.TABLE_TYPE,
          }),
        )
        .filter(
          (row: {
            name?: string;
            type?: string;
          }): row is {
            name: string;
            type?: string;
          } => !!row.name,
        )
        .map((row: { name: string; type?: string }) => ({
          name: row.name,
          type: row.type === "VIEW" ? "view" : "table",
          sqlDialect: dialect,
        }));
    }

    if (dialect === "bigquery") {
      const tables = await databaseConnectionService.listBigQueryTables(
        database as Parameters<
          typeof databaseConnectionService.listBigQueryTables
        >[0],
        databaseName,
      );
      throwIfAborted(signal);
      return tables.map(t => ({
        name: t.name,
        type: t.type === "VIEW" ? "view" : "table",
        sqlDialect: dialect,
      }));
    }

    if (dialect === "trino") {
      const safeCatalog = databaseName.replace(/"/g, '""');
      const result = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        `SELECT table_schema, table_name, table_type
         FROM "${safeCatalog}".information_schema.tables
         WHERE table_schema <> 'information_schema'
         ORDER BY table_schema, table_name`,
        { executionId, signal },
      );
      if (!result.success) {
        throw new Error(result.error || "Failed to list tables");
      }
      return (result.data || []).map(
        (row: {
          table_schema: string;
          table_name: string;
          table_type?: string;
        }) => ({
          name: `${databaseName}.${row.table_schema}.${row.table_name}`,
          type:
            String(row.table_type || "").toUpperCase() === "VIEW"
              ? "view"
              : "table",
          sqlDialect: dialect,
        }),
      );
    }

    if (dialect === "duckdb") {
      const schemaName = databaseName.startsWith("lake.")
        ? databaseName.slice("lake.".length)
        : databaseName;
      const safeSchema = schemaName.replace(/'/g, "''");
      const result = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        `SELECT table_name AS name, 'table' AS kind FROM duckdb_tables() WHERE database_name = 'lake' AND schema_name = '${safeSchema}'
         UNION ALL
         SELECT view_name AS name, 'view' AS kind FROM duckdb_views() WHERE database_name = 'lake' AND schema_name = '${safeSchema}'
         ORDER BY name`,
        { executionId, signal },
      );
      if (!result.success) {
        throw new Error(result.error || "Failed to list tables");
      }
      return (result.data || []).map(
        (row: { name: string; kind?: string }) => ({
          name: `lake.${schemaName}.${row.name}`,
          type: row.kind === "view" ? "view" : "table",
          sqlDialect: dialect,
        }),
      );
    }

    if (dialect === "clickhouse") {
      const result = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        `SELECT name, engine 
         FROM system.tables 
         WHERE database = '${databaseName.replace(/'/g, "''")}'
         ORDER BY name`,
        { executionId, signal },
      );

      if (!result.success) {
        throw new Error(result.error || "Failed to list tables");
      }

      const rows = result.data || [];
      if (rows.length > 0) {
        return rows.map((row: { name: string; engine: string }) => ({
          name: row.name,
          type:
            row.engine === "View" || row.engine === "MaterializedView"
              ? "view"
              : "table",
          sqlDialect: dialect,
        }));
      }

      // DataLakeCatalog databases (e.g. Iceberg REST / Polaris) do not populate
      // system.tables, so fall back to SHOW TABLES FROM `db` (matching clickhouse/driver.ts).
      const showResult = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        `SHOW TABLES FROM ${quoteClickHouseIdentifier(databaseName)}`,
        { executionId, signal },
      );
      if (!showResult.success) {
        throw new Error(showResult.error || "Failed to list tables");
      }
      return (showResult.data || [])
        .map((row: Record<string, unknown>) =>
          String(row.name ?? Object.values(row)[0] ?? ""),
        )
        .filter(Boolean)
        .map((name: string) => ({
          name,
          type: "table" as const,
          sqlDialect: dialect,
        }));
    }

    // SQLite/D1
    const result = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT name, type 
       FROM sqlite_master 
       WHERE type IN ('table', 'view') 
       AND name NOT LIKE 'sqlite_%' 
       AND name NOT LIKE '_cf_%'
       ORDER BY type DESC, name ASC;`,
      { databaseId: databaseName, executionId, signal },
    );

    if (!result.success) {
      throw new Error(result.error || "Failed to list tables");
    }

    return (result.data || []).map((row: { name: string; type: string }) => ({
      name: row.name,
      type: row.type === "view" ? "view" : "table",
      sqlDialect: dialect,
    }));
  } finally {
    release();
  }
}

// ============================================================================
// sql_inspect_table
// ============================================================================
export async function inspectSqlTableImpl(
  connectionId: string,
  databaseName: string,
  tableName: string,
  workspaceId: string,
  toolExecutionContext?: AgentToolExecutionContext,
) {
  if (!databaseName) {
    throw new Error("'database' is required");
  }
  if (!tableName) {
    throw new Error("'table' is required");
  }

  const database = await fetchSqlDatabase(connectionId, workspaceId);
  const dialect = getDialect(database.type);

  const { executionId, signal, release } = registerAgentExecution(
    toolExecutionContext,
    "agent-sql-inspect",
  );

  try {
    return await withAgentTimeout(
      executionId,
      async registeredExecutionId =>
        inspectTableInner(
          database,
          dialect,
          databaseName,
          tableName,
          workspaceId,
          registeredExecutionId,
          signal,
        ),
      { signal },
    );
  } finally {
    release();
  }
}

async function inspectTableInner(
  database: Awaited<ReturnType<typeof fetchSqlDatabase>>,
  dialect: ReturnType<typeof getDialect>,
  databaseName: string,
  tableName: string,
  workspaceId: string,
  executionId?: string,
  signal?: AbortSignal,
) {
  // The table's address, outermost part first, for matching a dbt relation.
  let relationParts: string[] = [databaseName, tableName];
  // The warehouse's own descriptions, asked only when dbt has none.
  let warehouseDescriptions:
    (() => Promise<TableDescriptions | null>) | undefined;
  let columns: Array<{
    name: string;
    types: string[];
    nullable?: boolean;
    defaultValue?: string;
  }>;
  let samples: unknown[] = [];
  let entityKind: "table" | "view" = "table";

  if (dialect === "postgresql") {
    // Parse schema.table if present
    let schema = "public";
    let table = tableName;
    if (tableName.includes(".")) {
      const parts = tableName.split(".");
      schema = parts[0];
      table = parts.slice(1).join(".");
    }
    relationParts = [databaseName, schema, table];

    // Get columns
    const columnsResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT
         column_name,
         data_type,
         is_nullable,
         column_default
       FROM information_schema.columns
       WHERE table_schema = ${escapePostgresLiteral(schema)}
         AND table_name = ${escapePostgresLiteral(table)}
       ORDER BY ordinal_position;`,
      { databaseName, executionId, signal },
    );

    if (!columnsResult.success) {
      throw new Error(columnsResult.error || "Failed to get columns");
    }

    columns = (columnsResult.data || []).map(
      (row: Record<string, unknown>) => ({
        name: row.column_name as string,
        types: [row.data_type as string],
        nullable: row.is_nullable === "YES",
        defaultValue: row.column_default as string | undefined,
      }),
    );

    // Get entity type
    const typeResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT table_type FROM information_schema.tables
       WHERE table_schema = ${escapePostgresLiteral(schema)}
         AND table_name = ${escapePostgresLiteral(table)};`,
      { databaseName, executionId, signal },
    );
    if (typeResult.success && typeResult.data?.[0]?.table_type === "VIEW") {
      entityKind = "view";
    }

    // Get samples
    const qualifiedName = `${escapePostgresIdentifier(schema)}.${escapePostgresIdentifier(table)}`;
    const samplesResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT * FROM ${qualifiedName} LIMIT ${MAX_SAMPLE_ROWS};`,
      { databaseName, executionId, signal },
    );

    if (samplesResult.success && samplesResult.data) {
      samples = samplesResult.data;
    }
  } else if (dialect === "bigquery") {
    // Get project ID for INFORMATION_SCHEMA queries
    const connection = (
      database as unknown as { connection: { project_id?: string } }
    ).connection;
    const projectId = connection?.project_id;
    if (!projectId) throw new Error("BigQuery connection missing project_id");

    // Parse table name - might be "dataset.table" or just "table"
    // If the table name includes a dataset prefix, extract just the table name
    let dataset = databaseName;
    let table = tableName;
    if (tableName.includes(".")) {
      const parts = tableName.split(".");
      // Could be "dataset.table" or just "table" with dots in name (rare)
      // If first part matches the database/dataset, strip it
      if (parts[0] === databaseName) {
        table = parts.slice(1).join(".");
      } else {
        // Assume format is dataset.table
        dataset = parts[0];
        table = parts.slice(1).join(".");
      }
    }

    // Get columns
    const safeProject = escapeBigQueryIdentifier(projectId);
    const safeDataset = escapeBigQueryIdentifier(dataset);
    // Backslashes first: `x\'` must not turn into an escaped backslash
    // followed by a quote that closes the literal.
    const safeTableForQuery = table.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    relationParts = [projectId, dataset, table];
    // One metadata query: the table's `description` option (the row with
    // an empty column name) and each top-level column's description.
    warehouseDescriptions = async () => {
      const result = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        `SELECT '' AS column_name, option_value AS description
         FROM ${safeProject}.${safeDataset}.INFORMATION_SCHEMA.TABLE_OPTIONS
         WHERE table_name = '${safeTableForQuery}' AND option_name = 'description'
         UNION ALL
         SELECT column_name, description
         FROM ${safeProject}.${safeDataset}.INFORMATION_SCHEMA.COLUMN_FIELD_PATHS
         WHERE table_name = '${safeTableForQuery}'
           AND field_path = column_name
           AND description IS NOT NULL
         LIMIT 2000`,
        { executionId, signal },
      );
      return result.success
        ? bigQueryDescriptionsFromRows(result.data || [])
        : null;
    };

    const columnsResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT column_name, data_type, is_nullable
       FROM ${safeProject}.${safeDataset}.INFORMATION_SCHEMA.COLUMNS
       WHERE table_name = '${safeTableForQuery}'
       ORDER BY ordinal_position
       LIMIT 1000`,
      { executionId, signal },
    );

    if (!columnsResult.success) {
      throw new Error(columnsResult.error || "Failed to get columns");
    }

    columns = (columnsResult.data || []).map(
      (row: Record<string, unknown>) => ({
        name: row.column_name as string,
        types: [row.data_type as string],
        nullable: row.is_nullable === "YES",
      }),
    );

    // Get samples — use TABLESAMPLE to avoid full table scans on large unpartitioned tables
    const qualifiedName = `${safeProject}.${safeDataset}.${escapeBigQueryIdentifier(table)}`;
    const samplesResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT * FROM ${qualifiedName} LIMIT ${MAX_SAMPLE_ROWS}`,
      { executionId, signal },
    );

    if (samplesResult.success && samplesResult.data) {
      samples = samplesResult.data;
    }
  } else if (dialect === "trino") {
    const safeCatalog = databaseName.replace(/"/g, '""');
    const withoutCatalog =
      tableName.startsWith(`${databaseName}.`) &&
      tableName.indexOf(".", databaseName.length + 1) > 0
        ? tableName.slice(databaseName.length + 1)
        : tableName;
    const dot = withoutCatalog.indexOf(".");
    const schemaPart = dot > 0 ? withoutCatalog.slice(0, dot) : "default";
    const tablePart = dot > 0 ? withoutCatalog.slice(dot + 1) : withoutCatalog;
    const safeSchemaLit = schemaPart.replace(/'/g, "''");
    const safeTableLit = tablePart.replace(/'/g, "''");
    const safeSchemaIdent = schemaPart.replace(/"/g, '""');
    const safeTableIdent = tablePart.replace(/"/g, '""');

    const columnsResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT column_name, data_type, is_nullable, column_default
       FROM "${safeCatalog}".information_schema.columns
       WHERE table_schema = '${safeSchemaLit}' AND table_name = '${safeTableLit}'
       ORDER BY ordinal_position`,
      { executionId, signal },
    );
    if (!columnsResult.success) {
      throw new Error(columnsResult.error || "Failed to get columns");
    }
    columns = (columnsResult.data || []).map(
      (row: Record<string, unknown>) => ({
        name: String(row.column_name ?? ""),
        types: [String(row.data_type ?? "unknown")],
        nullable: String(row.is_nullable ?? "").toUpperCase() === "YES",
        defaultValue:
          row.column_default != null ? String(row.column_default) : undefined,
      }),
    );

    const samplesResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT * FROM "${safeCatalog}"."${safeSchemaIdent}"."${safeTableIdent}" LIMIT ${MAX_SAMPLE_ROWS}`,
      { executionId, signal },
    );
    if (samplesResult.success && samplesResult.data) {
      samples = samplesResult.data;
    }
  } else if (dialect === "duckdb") {
    const normalizedSchema = databaseName.startsWith("lake.")
      ? databaseName.slice("lake.".length)
      : databaseName;
    let normalizedTable = tableName;
    if (normalizedTable.startsWith(`lake.${normalizedSchema}.`)) {
      normalizedTable = normalizedTable.slice(
        `lake.${normalizedSchema}.`.length,
      );
    } else if (normalizedTable.startsWith(`${normalizedSchema}.`)) {
      normalizedTable = normalizedTable.slice(`${normalizedSchema}.`.length);
    }
    const safeSchemaIdent = normalizedSchema.replace(/"/g, '""');
    const safeTableIdent = normalizedTable.replace(/"/g, '""');

    // Use DESCRIBE instead of duckdb_columns(): DuckDB's iceberg extension
    // returns a single `__` / `UNKNOWN` placeholder row from duckdb_columns()
    // for attached Iceberg tables, whereas DESCRIBE resolves the full schema.
    const columnsResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `DESCRIBE SELECT * FROM "lake"."${safeSchemaIdent}"."${safeTableIdent}"`,
      { executionId, signal },
    );
    if (!columnsResult.success) {
      throw new Error(columnsResult.error || "Failed to get columns");
    }
    columns = (columnsResult.data || []).map(
      (row: Record<string, unknown>) => ({
        name: String(row.column_name ?? ""),
        types: [String(row.column_type ?? row.data_type ?? "unknown")],
        nullable:
          row.null !== undefined
            ? String(row.null).toUpperCase() === "YES"
            : Boolean(row.is_nullable ?? true),
        defaultValue:
          (row.default ?? row.column_default) != null
            ? String(row.default ?? row.column_default)
            : undefined,
      }),
    );

    const samplesResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT * FROM "lake"."${safeSchemaIdent}"."${safeTableIdent}" LIMIT ${MAX_SAMPLE_ROWS}`,
      { executionId, signal },
    );
    if (samplesResult.success && samplesResult.data) {
      samples = samplesResult.data;
    }
  } else if (dialect === "clickhouse") {
    // ClickHouse table inspection
    const safeDatabase = databaseName.replace(/'/g, "''");
    const safeTable = tableName.replace(/'/g, "''");

    // Get columns from system.columns
    const columnsResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT name, type, default_kind, default_expression
       FROM system.columns
       WHERE database = '${safeDatabase}' AND table = '${safeTable}'
       ORDER BY position`,
      { executionId, signal },
    );

    if (!columnsResult.success) {
      throw new Error(columnsResult.error || "Failed to get columns");
    }

    columns = (columnsResult.data || []).map(
      (row: Record<string, unknown>) => ({
        name: row.name as string,
        types: [row.type as string],
        nullable: (row.type as string).startsWith("Nullable"),
        defaultValue: row.default_expression as string | undefined,
      }),
    );

    const quotedDb = quoteClickHouseIdentifier(databaseName);
    const quotedTable = quoteClickHouseIdentifier(tableName);

    // Fallback for DataLakeCatalog tables (e.g. Iceberg) that do not populate system.columns
    if (columns.length === 0) {
      const describeResult = await databaseConnectionService.executeQuery(
        database as Parameters<
          typeof databaseConnectionService.executeQuery
        >[0],
        `DESCRIBE TABLE ${quotedDb}.${quotedTable}`,
        { executionId, signal },
      );
      if (describeResult.success && describeResult.data) {
        columns = describeResult.data.map((row: Record<string, unknown>) => ({
          name: String(row.name ?? ""),
          types: [String(row.type ?? "unknown")],
          nullable: String(row.type ?? "").startsWith("Nullable"),
          defaultValue: (row.default_expression as string) || undefined,
        }));
      }
    }

    // Check if it's a view
    const typeResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT engine FROM system.tables 
       WHERE database = '${safeDatabase}' AND name = '${safeTable}'`,
      { executionId, signal },
    );
    if (
      typeResult.success &&
      (typeResult.data?.[0]?.engine === "View" ||
        typeResult.data?.[0]?.engine === "MaterializedView")
    ) {
      entityKind = "view";
    }

    // Get samples (backtick-quoted via quoteClickHouseIdentifier so dotted DataLakeCatalog names work safely)
    const samplesResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT * FROM ${quotedDb}.${quotedTable} LIMIT ${MAX_SAMPLE_ROWS}`,
      { executionId, signal },
    );

    if (samplesResult.success && samplesResult.data) {
      samples = samplesResult.data;
    }
  } else if (dialect === "mysql") {
    const safeDb = databaseName.replace(/'/g, "''");
    const safeTable = tableName.replace(/'/g, "''");

    const columnsResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT column_name AS column_name, data_type AS data_type, is_nullable AS is_nullable, column_default AS column_default
       FROM information_schema.columns
       WHERE table_schema = '${safeDb}'
         AND table_name = '${safeTable}'
       ORDER BY ordinal_position;`,
      { databaseName, executionId, signal },
    );

    if (!columnsResult.success) {
      throw new Error(columnsResult.error || "Failed to get columns");
    }

    type MySqlColumn = {
      name?: string;
      types: string[];
      nullable?: boolean;
      defaultValue?: string;
    };

    columns = (columnsResult.data || [])
      .map(
        (row: {
          column_name?: string;
          COLUMN_NAME?: string;
          data_type?: string;
          DATA_TYPE?: string;
          is_nullable?: string;
          IS_NULLABLE?: string;
          column_default?: string;
          COLUMN_DEFAULT?: string;
        }): MySqlColumn => ({
          name: row.column_name ?? row.COLUMN_NAME,
          types: [row.data_type ?? row.DATA_TYPE].filter(
            (value): value is string => !!value,
          ),
          nullable:
            (row.is_nullable ?? row.IS_NULLABLE)?.toUpperCase() === "YES",
          defaultValue: row.column_default ?? row.COLUMN_DEFAULT,
        }),
      )
      .filter((row: MySqlColumn): row is Required<MySqlColumn> => !!row.name);

    const typeResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT table_type AS table_type
       FROM information_schema.tables
       WHERE table_schema = '${safeDb}'
         AND table_name = '${safeTable}';`,
      { databaseName, executionId, signal },
    );
    const typeValue =
      (typeResult.success && typeResult.data?.[0]?.table_type) ||
      (typeResult.success && typeResult.data?.[0]?.TABLE_TYPE);
    if (typeValue === "VIEW") {
      entityKind = "view";
    }

    const qualifiedName = `${escapeMySqlIdentifier(databaseName)}.${escapeMySqlIdentifier(tableName)}`;
    const samplesResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT * FROM ${qualifiedName} LIMIT ${MAX_SAMPLE_ROWS};`,
      { databaseName, executionId, signal },
    );

    if (samplesResult.success && samplesResult.data) {
      samples = samplesResult.data;
    }
  } else {
    // SQLite/D1
    relationParts = [tableName];
    // Get columns using PRAGMA
    const columnsResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `PRAGMA table_info(${escapeSqliteLiteral(tableName)});`,
      { databaseId: databaseName, executionId, signal },
    );

    if (!columnsResult.success) {
      throw new Error(columnsResult.error || "Failed to get columns");
    }

    columns = (columnsResult.data || []).map(
      (row: Record<string, unknown>) => ({
        name: row.name as string,
        types: [(row.type as string) || "ANY"],
        nullable: row.notnull === 0,
        defaultValue: row.dflt_value as string | undefined,
      }),
    );

    // Check if it's a view
    const typeResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT type FROM sqlite_master WHERE name = ${escapeSqliteLiteral(tableName)};`,
      { databaseId: databaseName, executionId, signal },
    );
    if (typeResult.success && typeResult.data?.[0]?.type === "view") {
      entityKind = "view";
    }

    // Get samples
    const samplesResult = await databaseConnectionService.executeQuery(
      database as Parameters<typeof databaseConnectionService.executeQuery>[0],
      `SELECT * FROM ${escapeSqliteIdentifier(tableName)} LIMIT ${MAX_SAMPLE_ROWS};`,
      { databaseId: databaseName, executionId, signal },
    );

    if (samplesResult.success && samplesResult.data) {
      samples = samplesResult.data;
    }
  }

  // Sample rows as one markdown table (column names once, cells shortened)
  // under a small budget: they show the data's shape, not the data.
  const sampleTable = formatRowsForModel(samples, {
    maxRows: MAX_SAMPLE_ROWS,
    maxChars: INSPECT_SAMPLE_MAX_CHARS,
  });
  // Descriptions: what dbt documents for this relation, else the
  // warehouse's own. Extra to the inspection, so a failure only omits them.
  const descriptions =
    (await dbtTableDescriptions(workspaceId, relationParts)) ??
    (warehouseDescriptions
      ? await warehouseDescriptions().catch(() => null)
      : null);
  let canonicalEntityName = tableName;
  if (dialect === "trino") {
    const withoutCatalog =
      tableName.startsWith(`${databaseName}.`) &&
      tableName.indexOf(".", databaseName.length + 1) > 0
        ? tableName.slice(databaseName.length + 1)
        : tableName;
    canonicalEntityName = withoutCatalog.includes(".")
      ? `${databaseName}.${withoutCatalog}`
      : `${databaseName}.default.${withoutCatalog}`;
  } else if (dialect === "duckdb") {
    const normalizedSchema = databaseName.startsWith("lake.")
      ? databaseName.slice("lake.".length)
      : databaseName;
    let normalizedTable = tableName;
    if (normalizedTable.startsWith(`lake.${normalizedSchema}.`)) {
      normalizedTable = normalizedTable.slice(
        `lake.${normalizedSchema}.`.length,
      );
    } else if (normalizedTable.startsWith(`${normalizedSchema}.`)) {
      normalizedTable = normalizedTable.slice(`${normalizedSchema}.`.length);
    }
    canonicalEntityName = `lake.${normalizedSchema}.${normalizedTable}`;
  }
  return withDescriptions(
    {
      sqlDialect: dialect,
      entityKind,
      entityName: canonicalEntityName,
      database: databaseName,
      fields: columns,
      samples: sampleTable.table,
      ...(sampleTable.note ? { _note: sampleTable.note } : {}),
    },
    descriptions,
  );
}

// ============================================================================
// sql_execute_query
// ============================================================================

/**
 * Driver field metadata trimmed to what an agent needs. The raw pg/mysql
 * shape (tableID, columnID, dataTypeID, dataTypeModifier, …) is pure token
 * noise in a tool result.
 */
function compactQueryFields(fields: unknown): unknown {
  if (!Array.isArray(fields)) return fields;
  return fields.map(field => {
    const { name, type } = field as { name?: unknown; type?: unknown };
    return { name, ...(type !== undefined ? { type } : {}) };
  });
}

/**
 * Resolve "write-opt-in" (the query:write scope) against one connection:
 * write where the acting person or workflow is on its writers list (or a
 * workspace admin set allowAgentWrites), read everywhere else. A plain "read" key can never be upgraded by the connection flag.
 * Exported for tests.
 */
export function effectiveSqlQueryAccess(
  queryAccess: QueryAccess,
  connection: {
    allowAgentWrites?: boolean;
    writers?: { principal: string }[];
  },
): QueryAccess {
  if (queryAccess !== "write-opt-in") return queryAccess;
  if (connection.allowAgentWrites === true) return "write";
  // Being on the connection's writers list is the same opt-in, for that
  // principal only; where it may write is checked when the query runs
  // (access/connection-writes.ts).
  const acting = actingPrincipal();
  return acting &&
    connection.writers?.some(w => principalMatches(w.principal, acting))
    ? "write"
    : "read";
}

/** A SQL query cleared to run: its connection, and how to run it there. */
export interface SqlQueryTarget {
  database: IDatabaseConnection;
  dialect: ReturnType<typeof getDialect>;
  databaseName?: string;
  /** Driver options naming the target database. */
  options: { databaseName?: string; databaseId?: string };
  /** Run read-only: the key or the connection's writers list allow no write. */
  readOnly: boolean;
}

/**
 * The access checks every SQL query from an agent or a workflow passes before
 * it runs (sql_execute_query and the workflow runtime's /query): the key's
 * query access, the connection's writers list for a write, and the target
 * database. Throws with the reason a query may not run.
 */
export async function resolveSqlQueryTarget(
  connectionId: string,
  requestedDatabase: string | undefined,
  query: string,
  workspaceId: string,
  queryAccess: QueryAccess,
  /** Used when neither the caller nor the connection names a database. */
  fallbackDatabase?: string,
): Promise<SqlQueryTarget> {
  if (typeof query !== "string" || query.trim().length === 0) {
    throw new Error("'query' must be a non-empty string");
  }
  if (queryAccess === "none") {
    throw new Error("This API key does not have query access");
  }
  if (queryAccess === "read") {
    // Refused before any lookup when no engine would read it as one
    // read-only statement (a backslash escapes a quote on some engines and
    // not on others, so both readings are asked).
    const accessError = sqlReadOnlyAccessError(query, "postgresql");
    if (accessError && sqlReadOnlyAccessError(query, "bigquery")) {
      throw new Error(accessError);
    }
  }

  const database = await fetchSqlDatabase(connectionId, workspaceId);
  if (queryAccess === "read") {
    // And by the rules of the engine it will run on.
    const accessError = sqlReadOnlyAccessError(query, database.type);
    if (accessError) throw new Error(accessError);
  }
  const dialect = getDialect(database.type);
  const effectiveAccess = effectiveSqlQueryAccess(queryAccess, database);
  if (queryAccess === "write-opt-in" && effectiveAccess === "read") {
    if (sqlReadOnlyAccessError(query, database.type)) {
      // The key may write, the connection's writers list decides who: say
      // who Mako saw, and record the refusal so the Access tab offers Allow.
      // Agents relay this verbatim, so the error is the docs.
      const principal = actingPrincipal();
      if (principal) recordWrite(database, principal, query, false);
      throw new Error(notAWriterRefusal(principal, database.name));
    }
  }

  // Resolve the target database, falling back to the connection's configured
  // default when the model omits `database`. BigQuery/ClickHouse/MSSQL run
  // against the connection default with fully-qualified table names, so no
  // explicit database is needed there.
  const connection =
    (database as unknown as { connection?: Record<string, unknown> })
      .connection ?? {};
  let databaseName = requestedDatabase?.trim() || undefined;
  if (!databaseName) {
    if (dialect === "postgresql" || dialect === "mysql") {
      databaseName =
        ((connection.database ?? connection.db) as string | undefined) ||
        fallbackDatabase?.trim() ||
        undefined;
    } else if (dialect === "sqlite") {
      databaseName = connection.database_id as string | undefined;
    }
  }
  if (
    !databaseName &&
    (dialect === "postgresql" || dialect === "mysql" || dialect === "sqlite")
  ) {
    throw new Error(
      "'database' is required for this connection (it has no configured " +
        "default). Call list_databases with this connectionId and retry " +
        "with one of the returned names.",
    );
  }

  let options: SqlQueryTarget["options"] = {};
  if (
    (dialect === "postgresql" ||
      dialect === "mysql" ||
      dialect === "clickhouse" ||
      dialect === "trino" ||
      dialect === "duckdb") &&
    databaseName
  ) {
    options = { databaseName };
  } else if (dialect === "sqlite" && databaseName) {
    options = { databaseId: databaseName };
  }

  return {
    database,
    dialect,
    databaseName,
    options,
    readOnly: effectiveAccess === "read",
  };
}

/**
 * Record a finished SQL query in the workspace's query history
 * (fire-and-forget), with its error classified.
 */
export function trackSqlExecution(input: {
  userId: string;
  workspaceId: string;
  target: SqlQueryTarget;
  source: "agent";
  result: {
    success: boolean;
    error?: string;
    rowCount?: number;
    data?: unknown;
  };
  startTime: number;
}): void {
  const { result, target } = input;
  const rowCount = result.success
    ? (result.rowCount ??
      (Array.isArray(result.data) ? result.data.length : undefined))
    : undefined;

  let errorType: string | undefined;
  if (!result.success) {
    const errorMsg = result.error?.toLowerCase() || "";
    if (errorMsg.includes("syntax")) {
      errorType = "syntax";
    } else if (errorMsg.includes("timeout") || errorMsg.includes("timed out")) {
      errorType = "timeout";
    } else if (
      errorMsg.includes("connection") ||
      errorMsg.includes("connect")
    ) {
      errorType = "connection";
    } else if (
      errorMsg.includes("permission") ||
      errorMsg.includes("access denied")
    ) {
      errorType = "permission";
    } else {
      errorType = "unknown";
    }
  }

  const executionStatus: "success" | "error" | "timeout" = result.success
    ? "success"
    : errorType === "timeout"
      ? "timeout"
      : "error";

  queryExecutionService.track({
    userId: input.userId,
    workspaceId: new Types.ObjectId(input.workspaceId),
    connectionId: new Types.ObjectId(target.database._id.toString()),
    databaseName: target.databaseName,
    source: input.source,
    databaseType: target.database.type,
    queryLanguage: "sql",
    status: executionStatus,
    executionTimeMs: Date.now() - input.startTime,
    rowCount,
    errorType,
  });
}

/** What a caller other than sql_execute_query may set on a query. */
export interface ExecuteQueryExtras {
  /** Database to use when neither the caller nor the connection names one. */
  fallbackDatabase?: string;
  /** A shorter timeout than the agent's default (a budget shared with other work). */
  timeoutMs?: number;
  /** Applied to the result rows before they are formatted for the model. */
  mapRows?: (rows: unknown[]) => unknown[];
}

export async function executeQueryImpl(
  connectionId: string,
  requestedDatabase: string | undefined,
  query: string,
  workspaceId: string,
  userId?: string,
  toolExecutionContext?: AgentToolExecutionContext,
  queryAccess: QueryAccess = "write",
  maxRows?: number,
  extras: ExecuteQueryExtras = {},
) {
  const startTime = Date.now();
  const timeoutMs = Math.min(
    extras.timeoutMs ?? AGENT_QUERY_TIMEOUT_MS,
    AGENT_QUERY_TIMEOUT_MS,
  );

  const target = await resolveSqlQueryTarget(
    connectionId,
    requestedDatabase,
    query,
    workspaceId,
    queryAccess,
    extras.fallbackDatabase,
  );
  const { database, dialect, databaseName, options } = target;

  const safeQuery = appendLimitIfMissing(query, dialect);
  // The BigQuery engine caps every agent job's bytes and run time
  // (bigquery/agent-caps.ts). A write by someone on the writers list is not
  // byte-capped: 0 turns that cap off for this job.
  const uncapBytes = dialect === "bigquery" && isWrite(database.type, query);

  const { executionId, signal, release } = registerAgentExecution(
    toolExecutionContext,
    "agent-sql-query",
  );

  try {
    const result = await withAgentTimeout(
      executionId,
      registeredExecutionId =>
        databaseConnectionService.executeQuery(
          database as Parameters<
            typeof databaseConnectionService.executeQuery
          >[0],
          safeQuery,
          {
            ...options,
            executionId: registeredExecutionId,
            signal,
            readOnly: target.readOnly,
            ...(uncapBytes ? { maximumBytesBilled: 0 } : {}),
          },
        ),
      { signal, timeoutMs },
    );
    // Track successful/error query execution (fire-and-forget)
    if (userId) {
      trackSqlExecution({
        userId,
        workspaceId,
        target,
        source: "agent",
        result,
        startTime,
      });
    }

    if (result && result.success && Array.isArray(result.data)) {
      // Result sets go to the model as one markdown table (column names
      // once) under a row/char budget — see query-result-format.ts.
      return {
        success: true,
        rowCount: result.rowCount ?? result.data.length,
        ...formatRowsForModel(extras.mapRows?.(result.data) ?? result.data, {
          fields: result.fields,
          maxRows,
          moreHint: SQL_MORE_ROWS_HINT,
        }),
        sqlDialect: dialect,
      };
    }

    if (result && result.success && result.data) {
      const truncatedData = truncateQueryResults(result.data);
      return {
        ...result,
        data: truncatedData,
        fields: compactQueryFields(result.fields),
        sqlDialect: dialect,
      };
    }

    return {
      ...result,
      fields: compactQueryFields(result.fields),
      sqlDialect: dialect,
    };
  } catch (err: unknown) {
    if (isAgentToolAbortError(err)) {
      return {
        success: false,
        status: "cancelled",
        message: "Query cancelled because the chat stopped.",
        sqlDialect: dialect,
      };
    }
    if (err instanceof Error && err.message === "AGENT_QUERY_TIMEOUT") {
      if (userId) {
        queryExecutionService.track({
          userId,
          workspaceId: new Types.ObjectId(workspaceId),
          connectionId: new Types.ObjectId(database._id.toString()),
          databaseName,
          source: "agent",
          databaseType: database.type,
          queryLanguage: "sql",
          status: "timeout",
          executionTimeMs: Date.now() - startTime,
          errorType: "timeout",
        });
      }
      return {
        success: false,
        status: "timeout",
        message: `Query timed out after ${Math.round(timeoutMs / 1000)}s (this is a short timeout for quick exploration only). The query may be valid but slow. Either: (1) Add LIMIT / narrow the date range to make it fast enough to test here, OR (2) for a genuinely long query, write the full query into a console (create_console / modify_console) and run it with run_console — that path is resumable: it keeps running server-side past the timeout and you poll check_query_status for the result.`,
        sqlDialect: dialect,
      };
    }
    throw err;
  } finally {
    release();
  }
}

// ============================================================================
// Export: createSqlToolsV2
// ============================================================================
export const createSqlToolsV2 = (
  workspaceId: string,
  _consoles: ConsoleDataV2[],
  _preferredConsoleId?: string,
  userId?: string,
  toolExecutionContext?: AgentToolExecutionContext,
  queryAccess: QueryAccess = "write",
  /** sql_execute_query's timeout when shorter than the agent default (MCP). */
  executeTimeoutMs?: number,
) => {
  return {
    sql_list_connections: tool({
      description:
        "List all SQL database connections (PostgreSQL, MySQL, BigQuery, SQLite, Cloudflare D1) in this workspace. Returns connection ID, name, type, and sqlDialect.",
      inputSchema: emptySchema,
      execute: async () => {
        try {
          return await listSqlConnectionsImpl(workspaceId);
        } catch (error) {
          return {
            success: false,
            error:
              error instanceof Error
                ? error.message
                : "Failed to list SQL connections",
          };
        }
      },
    }),

    sql_list_databases: tool({
      description:
        "List databases (PostgreSQL/MySQL), datasets (BigQuery), or database files (SQLite/D1) within a SQL connection. Returns array with 'name' and 'sqlDialect'. IMPORTANT for Cloudflare D1: returns 'id' (UUID) and 'name' (human-readable). Use the 'id' field (not 'name') for subsequent D1 tool calls.",
      inputSchema: connectionIdSchema,
      execute: async ({ connectionId }) => {
        try {
          return await listSqlDatabasesImpl(
            connectionId,
            workspaceId,
            toolExecutionContext,
          );
        } catch (error) {
          return {
            success: false,
            error: isAgentToolAbortError(error)
              ? "Database listing cancelled because the chat stopped."
              : error instanceof Error
                ? error.message
                : "Failed to list databases",
          };
        }
      },
    }),

    sql_list_tables: tool({
      description:
        "List tables and views in a database. For PostgreSQL with multiple schemas, returns schema-prefixed names (e.g., 'analytics.events'). Returns table names with type and sqlDialect. IMPORTANT for Cloudflare D1: use the UUID from sql_list_databases 'id' field as the database parameter.",
      inputSchema: connectionAndDbSchema,
      execute: async ({ connectionId, database }) => {
        try {
          return await listSqlTablesImpl(
            connectionId,
            database,
            workspaceId,
            toolExecutionContext,
          );
        } catch (error) {
          return {
            success: false,
            error: isAgentToolAbortError(error)
              ? "Table listing cancelled because the chat stopped."
              : error instanceof Error
                ? error.message
                : "Failed to list tables",
          };
        }
      },
    }),

    sql_inspect_table: tool({
      description:
        "Get table/view schema (columns, types, nullability, and descriptions where dbt or the warehouse has them) plus up to 25 sample rows. Returns sqlDialect to guide query syntax. For PostgreSQL, use 'schema.table' format if not in public schema. IMPORTANT for Cloudflare D1: use the UUID from sql_list_databases 'id' field as the database parameter.",
      inputSchema: inspectTableSchema,
      execute: async ({ connectionId, database, table }) => {
        try {
          return await inspectSqlTableImpl(
            connectionId,
            database,
            table,
            workspaceId,
            toolExecutionContext,
          );
        } catch (error) {
          const isTimeout =
            error instanceof Error && error.message === "AGENT_QUERY_TIMEOUT";
          return {
            success: false,
            error: isAgentToolAbortError(error)
              ? "Table inspection cancelled because the chat stopped."
              : isTimeout
                ? `Table inspection timed out after ${AGENT_QUERY_TIMEOUT_MS / 1000}s. The table may be very large or the database is slow. Try using execute_query with a targeted INFORMATION_SCHEMA query instead.`
                : error instanceof Error
                  ? error.message
                  : "Failed to inspect table",
          };
        }
      },
    }),

    sql_execute_query: tool({
      description:
        "Execute a SQL query and return results as a markdown table, fenced as untrusted data (columns with types listed separately; long cells shortened; `note` says what was left out). Shows up to 50 rows by default within a size budget — pass maxRows for more, but prefer aggregating in SQL. LIMIT 500 is automatically added to SELECT queries if missing. Use sqlDialect from previous tool calls to write correct syntax. The 'database' parameter is optional: when omitted, the query runs against the connection's default database (Postgres/MySQL) — for BigQuery/ClickHouse fully qualify tables (dataset.table) or pass the dataset as 'database'. IMPORTANT for Cloudflare D1: use the UUID from list_databases 'id' field as the database parameter.",
      inputSchema: executeQuerySchema,
      execute: async ({ connectionId, database, query, maxRows }) => {
        try {
          return await executeQueryImpl(
            connectionId,
            database,
            query,
            workspaceId,
            userId,
            toolExecutionContext,
            queryAccess,
            maxRows,
            executeTimeoutMs ? { timeoutMs: executeTimeoutMs } : {},
          );
        } catch (error) {
          return {
            success: false,
            error: isAgentToolAbortError(error)
              ? "Query cancelled because the chat stopped."
              : error instanceof Error
                ? error.message
                : "Failed to execute query",
          };
        }
      },
    }),
  };
};
