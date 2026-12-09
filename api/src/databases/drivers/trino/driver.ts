import type { IDatabaseConnection } from "../../../database/workspace-schema";
import { executeCheckedQuery } from "../../checked-query";
import type {
  DatabaseDriver,
  DatabaseDriverMetadata,
  DatabaseTreeNode,
} from "../../driver";
import type { QueryExecuteOptions, QueryResult } from "../../query-types";
import {
  escapeTrinoStringLiteral,
  quoteTrinoIdentifier,
  type TrinoConnectionConfig,
} from "./config";
import { trinoEngine } from "./engine";

const MAX_AUTOCOMPLETE_CATALOGS = 5;
const MAX_AUTOCOMPLETE_ROWS_PER_CATALOG = 5000;

function extractFirstStringColumn(
  row: Record<string, unknown>,
  preferredKeys: string[],
): string | undefined {
  for (const key of preferredKeys) {
    if (typeof row[key] === "string" && row[key].length > 0) {
      return row[key];
    }
  }
  const lowerPreferred = new Set(preferredKeys.map(k => k.toLowerCase()));
  for (const [k, v] of Object.entries(row)) {
    if (lowerPreferred.has(k.toLowerCase()) && typeof v === "string" && v) {
      return v;
    }
  }
  const firstVal = Object.values(row)[0];
  return typeof firstVal === "string" && firstVal.length > 0
    ? firstVal
    : undefined;
}

function getConfiguredCatalog(
  database: IDatabaseConnection,
): string | undefined {
  const conn = (database.connection ?? {}) as TrinoConnectionConfig;
  const raw = conn.catalog ?? conn.database;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function getConfiguredSchema(
  database: IDatabaseConnection,
): string | undefined {
  const conn = (database.connection ?? {}) as TrinoConnectionConfig;
  return typeof conn.schema === "string" && conn.schema.trim()
    ? conn.schema.trim()
    : undefined;
}

export class TrinoDatabaseDriver implements DatabaseDriver {
  getMetadata(): DatabaseDriverMetadata {
    return {
      type: "trino",
      displayName: "Trino",
      consoleLanguage: "sql",
    };
  }

  quoteIdentifier(name: string): string {
    return quoteTrinoIdentifier(name);
  }

  formatTableRef(schema: string | undefined, table: string): string {
    return schema
      ? `${quoteTrinoIdentifier(schema)}.${quoteTrinoIdentifier(table)}`
      : quoteTrinoIdentifier(table);
  }

  async executeQuery(
    database: IDatabaseConnection,
    query: string,
    options?: QueryExecuteOptions,
  ): Promise<QueryResult> {
    return executeCheckedQuery(database, query, options, (db, q, opts) =>
      trinoEngine.executeQuery(db, q, opts),
    );
  }

  async cancelQuery(
    executionId: string,
  ): Promise<{ success: boolean; error?: string }> {
    return trinoEngine.cancelQuery(executionId);
  }

  async getTreeRoot(
    database: IDatabaseConnection,
  ): Promise<DatabaseTreeNode[]> {
    const configuredCatalog = getConfiguredCatalog(database);
    const result = await this.executeQuery(database, "SHOW CATALOGS");

    if (!result.success || !Array.isArray(result.data)) {
      return [];
    }

    const catalogs = (result.data as Record<string, unknown>[])
      .map(row => extractFirstStringColumn(row, ["Catalog", "catalog"]))
      .filter(
        (name): name is string =>
          typeof name === "string" && name.toLowerCase() !== "system",
      );

    const filtered = configuredCatalog
      ? catalogs.filter(
          name => name.toLowerCase() === configuredCatalog.toLowerCase(),
        )
      : catalogs;

    return filtered.map<DatabaseTreeNode>(catalog => ({
      id: catalog,
      label: catalog,
      kind: "database",
      hasChildren: true,
      metadata: {
        catalog,
        databaseId: catalog,
        databaseName: catalog,
      },
    }));
  }

  async getChildren(
    database: IDatabaseConnection,
    parent: { kind: string; id: string; metadata?: any },
  ): Promise<DatabaseTreeNode[]> {
    if (parent.kind === "database" || parent.kind === "catalog") {
      const catalog: string | undefined =
        parent.metadata?.catalog || parent.metadata?.databaseName || parent.id;
      if (!catalog) return [];

      const result = await this.executeQuery(
        database,
        `SHOW SCHEMAS FROM ${quoteTrinoIdentifier(catalog)}`,
      );
      if (!result.success || !Array.isArray(result.data)) {
        return [];
      }

      return (result.data as Record<string, unknown>[])
        .map(row => extractFirstStringColumn(row, ["Schema", "schema"]))
        .filter(
          (name): name is string =>
            typeof name === "string" &&
            name.toLowerCase() !== "information_schema",
        )
        .map<DatabaseTreeNode>(schema => ({
          id: `${catalog}.${schema}`,
          label: schema,
          kind: "schema",
          hasChildren: true,
          metadata: {
            catalog,
            schema,
            databaseId: catalog,
            databaseName: catalog,
          },
        }));
    }

    if (parent.kind === "schema") {
      const catalog: string | undefined =
        parent.metadata?.catalog || parent.metadata?.databaseName;
      const schema: string | undefined = parent.metadata?.schema || parent.id;
      if (!catalog || !schema) return [];

      const result = await this.executeQuery(
        database,
        `SELECT table_name, table_type FROM ${quoteTrinoIdentifier(catalog)}.information_schema.tables WHERE table_schema = ${escapeTrinoStringLiteral(schema)} ORDER BY table_name`,
      );
      if (!result.success || !Array.isArray(result.data)) {
        return [];
      }

      return (
        result.data as Array<{ table_name?: string; table_type?: string }>
      )
        .filter(
          (row): row is { table_name: string; table_type?: string } =>
            typeof row.table_name === "string" && row.table_name.length > 0,
        )
        .map<DatabaseTreeNode>(row => {
          const isView = String(row.table_type ?? "")
            .toUpperCase()
            .includes("VIEW");
          return {
            id: `${catalog}.${schema}.${row.table_name}`,
            label: row.table_name,
            kind: isView ? "view" : "table",
            hasChildren: true,
            metadata: {
              catalog,
              schema,
              table: row.table_name,
              tableName: row.table_name,
              databaseId: catalog,
              databaseName: catalog,
            },
          };
        });
    }

    if (parent.kind === "table" || parent.kind === "view") {
      const catalog: string | undefined =
        parent.metadata?.catalog || parent.metadata?.databaseName;
      const schema: string | undefined = parent.metadata?.schema;
      const table: string | undefined =
        parent.metadata?.table || parent.metadata?.tableName;
      if (!catalog || !schema || !table) return [];

      const result = await this.executeQuery(
        database,
        `SELECT column_name, data_type FROM ${quoteTrinoIdentifier(catalog)}.information_schema.columns WHERE table_schema = ${escapeTrinoStringLiteral(schema)} AND table_name = ${escapeTrinoStringLiteral(table)} ORDER BY ordinal_position`,
      );
      if (!result.success || !Array.isArray(result.data)) {
        return [];
      }

      return (
        result.data as Array<{ column_name?: string; data_type?: string }>
      )
        .filter(
          (row): row is { column_name: string; data_type: string } =>
            typeof row.column_name === "string" &&
            typeof row.data_type === "string",
        )
        .map<DatabaseTreeNode>(row => ({
          id: `${catalog}.${schema}.${table}.${row.column_name}`,
          label: `${row.column_name}: ${row.data_type}`,
          kind: "column",
          hasChildren: false,
          metadata: {
            catalog,
            schema,
            table,
            tableName: table,
            columnName: row.column_name,
            columnType: row.data_type,
            databaseId: catalog,
            databaseName: catalog,
          },
        }));
    }

    return [];
  }

  async getAutocompleteData(
    database: IDatabaseConnection,
  ): Promise<
    Record<string, Record<string, Array<{ name: string; type: string }>>>
  > {
    const configuredCatalog = getConfiguredCatalog(database);
    const configuredSchema = getConfiguredSchema(database);

    let catalogs: string[];
    if (configuredCatalog) {
      catalogs = [configuredCatalog];
    } else {
      const rootNodes = await this.getTreeRoot(database);
      catalogs = rootNodes
        .map(node => node.label)
        .slice(0, MAX_AUTOCOMPLETE_CATALOGS);
    }

    if (catalogs.length === 0) {
      return {};
    }

    const schemaMap: Record<
      string,
      Record<string, Array<{ name: string; type: string }>>
    > = {};

    const schemaFilter = configuredSchema
      ? `table_schema = ${escapeTrinoStringLiteral(configuredSchema)}`
      : `table_schema <> 'information_schema'`;

    const qualifyWithCatalog = !configuredCatalog && catalogs.length > 1;

    for (const catalog of catalogs) {
      const result = await this.executeQuery(
        database,
        `SELECT table_schema, table_name, column_name, data_type FROM ${quoteTrinoIdentifier(catalog)}.information_schema.columns WHERE ${schemaFilter} ORDER BY table_schema, table_name, ordinal_position LIMIT ${MAX_AUTOCOMPLETE_ROWS_PER_CATALOG}`,
      );

      if (!result.success || !Array.isArray(result.data)) {
        continue;
      }

      for (const row of result.data as Array<{
        table_schema?: string;
        table_name?: string;
        column_name?: string;
        data_type?: string;
      }>) {
        if (
          typeof row.table_schema !== "string" ||
          typeof row.table_name !== "string" ||
          typeof row.column_name !== "string" ||
          typeof row.data_type !== "string"
        ) {
          continue;
        }

        const schemaKey = qualifyWithCatalog
          ? `${catalog}.${row.table_schema}`
          : row.table_schema;
        if (!schemaMap[schemaKey]) {
          schemaMap[schemaKey] = {};
        }
        if (!schemaMap[schemaKey][row.table_name]) {
          schemaMap[schemaKey][row.table_name] = [];
        }
        schemaMap[schemaKey][row.table_name].push({
          name: row.column_name,
          type: row.data_type,
        });
      }
    }

    return schemaMap;
  }
}
