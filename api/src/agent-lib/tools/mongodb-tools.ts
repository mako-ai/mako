/**
 * MongoDB Tools for Agent V2
 * Using plain tool definitions to avoid complex type inference
 */

import { tool } from "ai";
import { z } from "zod";
import { Types } from "mongoose";
import { connectionsRepo } from "../../repositories/connections";
import { databaseConnectionService } from "../../services/database-connection.service";
import { queryExecutionService } from "../../services/query-execution.service";
import type { AgentToolExecutionContext } from "../../agents/types";
import type { QueryAccess } from "../../auth/api-key-scopes";
import { mongoReadOnlyAccessError } from "../../services/read-only-query.service";
import { effectiveSqlQueryAccess } from "./sql-tools";
import {
  actingPrincipal,
  isWrite,
  notAWriterRefusal,
  recordWrite,
} from "../../access/connection-writes";
import { MCP_QUERY_SOFT_TIMEOUT_MS } from "../../config/long-running-queries";
import type { ConsoleDataV2 } from "../types";
import {
  inferBsonType,
  truncateSamples,
  truncateDocument,
  truncateQueryResults,
  MAX_SAMPLE_ROWS,
  MAX_TOTAL_OUTPUT_SIZE,
  AGENT_QUERY_TIMEOUT_MS,
  registerAgentExecution,
  throwIfAborted,
  isAgentToolAbortError,
  withAgentTimeout,
} from "./shared/truncation";
import {
  QUERY_RESULT_DEFAULT_ROWS,
  QUERY_RESULT_MAX_ROWS,
  documentsForModel,
} from "./shared/query-result-format";

// Define schemas separately to avoid inline inference overhead
const emptySchema = z.object({});
const connectionIdSchema = z.object({
  connectionId: z.string().describe("The connection ID"),
});
const connectionAndDbSchema = z.object({
  connectionId: z.string().describe("The connection ID"),
  databaseName: z.string().describe("The target database name"),
});
const inspectCollectionSchema = z.object({
  connectionId: z.string().describe("The connection ID"),
  collectionName: z.string().describe("The collection name to inspect"),
  databaseName: z.string().describe("The target database name"),
});
const executeQuerySchema = z.object({
  query: z.string().describe("The MongoDB query to execute"),
  connectionId: z.string().describe("The target connection ID"),
  databaseName: z.string().describe("The target database name"),
  maxRows: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      `Documents to show (default ${QUERY_RESULT_DEFAULT_ROWS}, at most ${QUERY_RESULT_MAX_ROWS}). Prefer $group/$project/limit in the query over raising this.`,
    ),
});

// Helper implementations (exported for the unified discovery tools in
// discovery-tools.ts, which dispatch on connection type)
async function listMongoConnectionsImpl(workspaceId: string) {
  if (!Types.ObjectId.isValid(workspaceId)) {
    throw new Error("Invalid workspace ID");
  }
  const databases = await connectionsRepo.listDatabaseConnections(workspaceId);

  return databases
    .filter(db => db.type === "mongodb")
    .map(db => ({
      id: db._id.toString(),
      name: db.name,
      databaseName: (db as unknown as { connection: { database?: string } })
        .connection?.database,
      type: db.type,
      active: true,
      displayName:
        (db as unknown as { connection: { database?: string } }).connection
          ?.database ||
        db.name ||
        "Unknown Database",
    }));
}

export async function listMongoDatabasesImpl(
  connectionId: string,
  workspaceId: string,
  toolExecutionContext?: AgentToolExecutionContext,
) {
  if (
    !Types.ObjectId.isValid(connectionId) ||
    !Types.ObjectId.isValid(workspaceId)
  ) {
    throw new Error("Invalid connection ID or workspace ID");
  }
  const { signal, release } = registerAgentExecution(
    toolExecutionContext,
    "agent-mongo-list-databases",
  );

  try {
    throwIfAborted(signal);
    const database = await connectionsRepo.findDatabaseConnectionById(
      connectionId,
      workspaceId,
    );
    if (!database) throw new Error("Connection not found or access denied");
    if (database.type !== "mongodb") {
      throw new Error(
        "Database listing only supported for MongoDB connections",
      );
    }

    const connection = await databaseConnectionService.getConnection(
      database as unknown as Parameters<
        typeof databaseConnectionService.getConnection
      >[0],
    );
    const adminDb = connection.db("admin");
    const result = await adminDb.admin().listDatabases();
    throwIfAborted(signal);

    return result.databases.map(
      (db: { name: string; sizeOnDisk?: number; empty?: boolean }) => ({
        name: db.name,
        sizeOnDisk: db.sizeOnDisk,
        empty: db.empty,
      }),
    );
  } finally {
    release();
  }
}

export async function listMongoCollectionsImpl(
  connectionId: string,
  databaseName: string,
  workspaceId: string,
  toolExecutionContext?: AgentToolExecutionContext,
) {
  if (
    !Types.ObjectId.isValid(connectionId) ||
    !Types.ObjectId.isValid(workspaceId)
  ) {
    throw new Error("Invalid connection ID or workspace ID");
  }
  if (!databaseName) {
    throw new Error("'databaseName' is required");
  }
  const { signal, release } = registerAgentExecution(
    toolExecutionContext,
    "agent-mongo-list-collections",
  );

  try {
    throwIfAborted(signal);
    const database = await connectionsRepo.findDatabaseConnectionById(
      connectionId,
      workspaceId,
    );
    if (!database) throw new Error("Connection not found or access denied");
    if (database.type !== "mongodb") {
      throw new Error(
        "Collection listing only supported for MongoDB databases",
      );
    }
    const connection = await databaseConnectionService.getConnection(
      database as unknown as Parameters<
        typeof databaseConnectionService.getConnection
      >[0],
    );
    const db = connection.db(databaseName);
    const collections = await db
      .listCollections({ type: "collection" })
      .toArray();
    throwIfAborted(signal);
    return collections.map(
      (col: { name: string; type?: string; options?: unknown }) => ({
        name: col.name,
        type: col.type,
        options: col.options,
      }),
    );
  } finally {
    release();
  }
}

export async function inspectMongoCollectionImpl(
  connectionId: string,
  collectionName: string,
  databaseName: string,
  workspaceId: string,
  toolExecutionContext?: AgentToolExecutionContext,
) {
  if (
    !Types.ObjectId.isValid(connectionId) ||
    !Types.ObjectId.isValid(workspaceId)
  ) {
    throw new Error("Invalid connection ID or workspace ID");
  }
  if (!databaseName) {
    throw new Error("'databaseName' is required");
  }
  const database = await connectionsRepo.findDatabaseConnectionById(
    connectionId,
    workspaceId,
  );
  if (!database) throw new Error("Connection not found or access denied");
  if (database.type !== "mongodb") {
    throw new Error(
      "Collection inspection only supported for MongoDB databases",
    );
  }

  const { executionId, signal, release } = registerAgentExecution(
    toolExecutionContext,
    "agent-mongo-inspect",
  );

  try {
    return await withAgentTimeout(
      executionId,
      async registeredExecutionId => {
        const SAMPLE_SIZE = 100;
        const inspectionQuery = `db.collection(${JSON.stringify(collectionName)}).aggregate([{ $sample: { size: ${SAMPLE_SIZE} } }]).toArray()`;
        const result = await databaseConnectionService.executeQuery(
          database as unknown as Parameters<
            typeof databaseConnectionService.executeQuery
          >[0],
          inspectionQuery,
          {
            databaseName,
            executionId: registeredExecutionId,
            signal,
          },
        );

        if (!result.success) {
          throw new Error(result.error || "Failed to inspect collection");
        }

        const sampleDocuments = Array.isArray(result.data) ? result.data : [];

        // Distinguish a genuinely empty collection from a nonexistent one so
        // callers never mistake a typo or wrong database for an empty table.
        if (sampleDocuments.length === 0) {
          const connection = await databaseConnectionService.getConnection(
            database as unknown as Parameters<
              typeof databaseConnectionService.getConnection
            >[0],
          );
          const matching = await connection
            .db(databaseName)
            .listCollections({ name: collectionName })
            .toArray();
          if (matching.length === 0) {
            throw new Error(
              `Collection '${collectionName}' not found in database '${databaseName}'.`,
            );
          }
        }

        const fieldTypeMap: Record<string, Set<string>> = {};
        for (const doc of sampleDocuments) {
          for (const [field, value] of Object.entries(doc)) {
            if (!fieldTypeMap[field]) fieldTypeMap[field] = new Set<string>();
            fieldTypeMap[field].add(inferBsonType(value));
          }
        }

        const fields = Object.entries(fieldTypeMap).map(([name, types]) => ({
          name,
          types: Array.from(types),
        }));

        const { samples, _note } = truncateSamples(
          sampleDocuments,
          MAX_SAMPLE_ROWS,
        );

        return {
          entityKind: "collection" as const,
          entityName: collectionName,
          database: databaseName,
          fields,
          samples,
          _note,
        };
      },
      { signal },
    );
  } finally {
    release();
  }
}

async function executeQueryImpl(
  query: string,
  connectionId: string,
  databaseName: string,
  workspaceId: string,
  userId?: string,
  toolExecutionContext?: AgentToolExecutionContext,
  maxRows?: number,
  /** The caller's query access; omitted in-product (writers list decides). */
  queryAccess?: QueryAccess,
) {
  const startTime = Date.now();

  if (queryAccess === "none") {
    throw new Error("This API key does not have query access");
  }
  if (queryAccess === "read") {
    // Refused before any lookup: a read-only key never writes.
    const accessError = mongoReadOnlyAccessError(query);
    if (accessError) throw new Error(accessError);
  }

  if (
    !Types.ObjectId.isValid(connectionId) ||
    !Types.ObjectId.isValid(workspaceId)
  ) {
    throw new Error("Invalid connection ID or workspace ID");
  }
  if (!databaseName) {
    throw new Error("'databaseName' is required");
  }
  const database = await connectionsRepo.findDatabaseConnectionById(
    connectionId,
    workspaceId,
  );
  if (!database) throw new Error("Connection not found or access denied");
  if (database.type !== "mongodb") {
    throw new Error(
      `This tool only runs MongoDB queries; ${database.name} is ${database.type}. Use sql_execute_query.`,
    );
  }

  // A key that may write (query:write) writes only where the connection
  // allows it, as sql_execute_query; any other key runs the query read-only.
  const effectiveAccess =
    queryAccess === undefined
      ? undefined
      : effectiveSqlQueryAccess(queryAccess, database);
  const readOnly = effectiveAccess !== undefined && effectiveAccess !== "write";
  if (
    queryAccess === "write-opt-in" &&
    effectiveAccess === "read" &&
    isWrite("mongodb", query)
  ) {
    // The key may write, the connection's writers list decides who: say
    // who Mako saw, and record the refusal so the Access tab offers Allow.
    const principal = actingPrincipal();
    if (principal) {
      recordWrite(
        database as unknown as Parameters<typeof recordWrite>[0],
        principal,
        query,
        false,
      );
    }
    throw new Error(notAWriterRefusal(principal, database.name));
  }
  if (readOnly) {
    const accessError = mongoReadOnlyAccessError(query);
    if (accessError) throw new Error(accessError);
  }
  // Over MCP (queryAccess set) answer before the client's 60s abort.
  const timeoutMs =
    queryAccess === undefined
      ? AGENT_QUERY_TIMEOUT_MS
      : Math.min(AGENT_QUERY_TIMEOUT_MS, MCP_QUERY_SOFT_TIMEOUT_MS);

  const { executionId, signal, release } = registerAgentExecution(
    toolExecutionContext,
    "agent-mongo-query",
  );

  let result: Awaited<
    ReturnType<typeof databaseConnectionService.executeQuery>
  >;
  try {
    result = await withAgentTimeout(
      executionId,
      registeredExecutionId =>
        databaseConnectionService.executeQuery(
          database as unknown as Parameters<
            typeof databaseConnectionService.executeQuery
          >[0],
          query,
          {
            databaseName,
            executionId: registeredExecutionId,
            signal,
            ...(readOnly ? { readOnly: true } : {}),
          },
        ),
      { signal, timeoutMs },
    );
  } catch (err: unknown) {
    if (isAgentToolAbortError(err)) {
      return {
        success: false,
        status: "cancelled",
        message: "Query cancelled because the chat stopped.",
      };
    }
    if (err instanceof Error && err.message === "AGENT_QUERY_TIMEOUT") {
      // Track timeout (fire-and-forget)
      if (userId) {
        queryExecutionService.track({
          userId,
          workspaceId: new Types.ObjectId(workspaceId),
          connectionId: new Types.ObjectId(database.id),
          databaseName,
          source: "agent",
          databaseType: database.type,
          queryLanguage: "mongodb",
          status: "timeout",
          executionTimeMs: Date.now() - startTime,
          errorType: "timeout",
        });
      }
      return {
        success: false,
        status: "timeout",
        message: `Query timed out after ${Math.round(timeoutMs / 1000)}s (this is a short timeout for quick exploration only). The query may be valid but slow. Either: (1) Add .limit() / narrow the date range to make it fast enough to test here, OR (2) for a genuinely long query, write the full query into a console (create_console / modify_console) and run it with run_console — that path is resumable: it keeps running server-side past the timeout and you poll check_query_status for the result.`,
      };
    }
    throw err;
  } finally {
    release();
  }

  // Track query execution (fire-and-forget)
  if (userId) {
    const rowCount = result.success
      ? (result.rowCount ??
        (Array.isArray(result.data) ? result.data.length : undefined))
      : undefined;

    let errorType: string | undefined;
    if (!result.success) {
      const errorMsg = result.error?.toLowerCase() || "";
      if (errorMsg.includes("syntax")) {
        errorType = "syntax";
      } else if (
        errorMsg.includes("timeout") ||
        errorMsg.includes("timed out")
      ) {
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

    // Determine execution status based on error type
    let executionStatus: "success" | "error" | "timeout" | "cancelled" =
      result.success ? "success" : "error";
    if (!result.success && errorType === "timeout") {
      executionStatus = "timeout";
    } else if (!result.success && errorType === "cancelled") {
      executionStatus = "cancelled";
    }

    queryExecutionService.track({
      userId,
      workspaceId: new Types.ObjectId(workspaceId),
      connectionId: new Types.ObjectId(database.id),
      databaseName,
      source: "agent",
      databaseType: database.type,
      queryLanguage: "mongodb",
      status: executionStatus,
      executionTimeMs: Date.now() - startTime,
      rowCount,
      errorType,
    });
  }

  if (result && result.success && Array.isArray(result.data)) {
    // Documents keep their nested shape (values still capped per field by
    // truncateDocument) but stop once the size budget is spent. Slice before
    // truncating: a Mongo query has no automatic LIMIT.
    const total = result.data.length;
    const { text, shown } = documentsForModel(
      result.data
        .slice(0, QUERY_RESULT_MAX_ROWS)
        .map((doc: unknown) => truncateDocument(doc)),
      { maxRows },
    );
    const { data: _rawData, ...rest } = result;
    return {
      ...rest,
      shownDocuments: shown,
      documents: text,
      ...(shown < total
        ? {
            _warning: `Showing ${shown} of ${total} documents. Use $group/$project/.limit() in the query to narrow it, or pass maxRows (up to ${QUERY_RESULT_MAX_ROWS}).`,
          }
        : {}),
    };
  }

  if (result && result.success && result.data) {
    const truncatedData = truncateQueryResults(result.data);
    const outputSize = JSON.stringify(truncatedData).length;
    if (outputSize > MAX_TOTAL_OUTPUT_SIZE) {
      return {
        ...result,
        data: Array.isArray(truncatedData)
          ? truncatedData.slice(0, 50)
          : truncatedData,
        _warning: `Results truncated. Add .limit() to your query for smaller result sets.`,
      };
    }
    return { ...result, data: truncatedData };
  }

  return result;
}

export const createMongoToolsV2 = (
  workspaceId: string,
  _consoles: ConsoleDataV2[],
  _preferredConsoleId?: string,
  userId?: string,
  toolExecutionContext?: AgentToolExecutionContext,
  /**
   * The caller's query access (MCP). Omitted in-product, where the
   * connection's writers list decides each write.
   */
  queryAccess?: QueryAccess,
) => {
  return {
    list_connections: tool({
      description:
        "List all MongoDB connections available in this workspace. Returns connection ID, name, and database name.",
      inputSchema: emptySchema,
      execute: async () => {
        try {
          return await listMongoConnectionsImpl(workspaceId);
        } catch (error) {
          return {
            success: false,
            error:
              error instanceof Error
                ? error.message
                : "Failed to list MongoDB connections",
          };
        }
      },
    }),

    list_databases: tool({
      description:
        "List databases available on the MongoDB server for a specific connection.",
      inputSchema: connectionIdSchema,
      execute: async ({ connectionId }) => {
        try {
          return await listMongoDatabasesImpl(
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

    list_collections: tool({
      description: "List collections in a MongoDB database.",
      inputSchema: connectionAndDbSchema,
      execute: async ({ connectionId, databaseName }) => {
        try {
          return await listMongoCollectionsImpl(
            connectionId,
            databaseName,
            workspaceId,
            toolExecutionContext,
          );
        } catch (error) {
          return {
            success: false,
            error: isAgentToolAbortError(error)
              ? "Collection listing cancelled because the chat stopped."
              : error instanceof Error
                ? error.message
                : "Failed to list collections",
          };
        }
      },
    }),

    inspect_collection: tool({
      description:
        "Get collection schema (field names and BSON types) plus up to 25 sample documents. Use this to understand data structure before writing queries.",
      inputSchema: inspectCollectionSchema,
      execute: async ({ connectionId, collectionName, databaseName }) => {
        try {
          return await inspectMongoCollectionImpl(
            connectionId,
            collectionName,
            databaseName,
            workspaceId,
            toolExecutionContext,
          );
        } catch (error) {
          const isTimeout =
            error instanceof Error && error.message === "AGENT_QUERY_TIMEOUT";
          return {
            success: false,
            error: isAgentToolAbortError(error)
              ? "Collection inspection cancelled because the chat stopped."
              : isTimeout
                ? `Collection inspection timed out after ${AGENT_QUERY_TIMEOUT_MS / 1000}s. The collection may be very large. Try using execute_query with a targeted query instead.`
                : error instanceof Error
                  ? error.message
                  : "Failed to inspect collection",
          };
        }
      },
    }),

    execute_query: tool({
      description:
        "Execute a MongoDB query and return results (`documents`: one JSON document per line, fenced as untrusted data; up to 50 within a size budget — pass maxRows for more). Write queries in JavaScript using MongoDB Node.js driver syntax (e.g., db.collection('users').find({}).limit(10).toArray()).",
      inputSchema: executeQuerySchema,
      execute: async ({ query, connectionId, databaseName, maxRows }) => {
        try {
          return await executeQueryImpl(
            query,
            connectionId,
            databaseName,
            workspaceId,
            userId,
            toolExecutionContext,
            maxRows,
            queryAccess,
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
