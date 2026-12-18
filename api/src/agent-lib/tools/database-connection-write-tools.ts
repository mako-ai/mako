/**
 * Creating and updating SQL / NoSQL DATABASE connections over MCP
 * (`clickhouse`, `trino`, `postgresql`, `bigquery`, `duckdb-iceberg`, etc.).
 *
 * Mirrors the REST routes in `routes/workspace-databases/connections.ts` and
 * shares their validation, encryption, verification, and cache-invalidation
 * paths:
 *
 *   - Authorization:
 *     1. `create_database_connection` requires `connections-write` (implicit on
 *        every MCP/CLI credential) and a live workspace role of at least
 *        `member` (matching `POST /databases`).
 *     2. `update_database_connection` requires `connections-manage` (OAuth
 *        sign-ins and API keys with `connections:manage`) and a live workspace
 *        role of at least `member` (matching `PUT /databases/{id}`).
 *     3. Access policy (`allowAgentWrites`, `writers`) is NOT changed here —
 *        that stays on `set_connection_access` (`connections:access`).
 *
 *   - Secret handling:
 *     - Stored encrypted at rest by `connectionsRepo`.
 *     - Responses always pass through `redactConnectionSecrets` (secrets
 *       returned as `SECRET_KEPT`, never plaintext).
 *     - Partial updates run `restoreKeptSecrets`, preserving existing secrets
 *       and secret `httpHeaders` when omitted or echoed as `SECRET_KEPT`.
 *     - Logs and error messages never echo raw secret values.
 */
import { tool } from "ai";
import { Types } from "mongoose";
import { z } from "zod";

import { serviceAccountConfigRefusal } from "../../connections/google-service-account";
import type { IDatabaseConnection } from "../../database/workspace-schema";
import {
  isSensitiveHeaderName,
  resolveConnectionHttpHeaders,
  type HttpHeaderEntry,
} from "../../databases/http-headers";
import { loggers } from "../../logging";
import {
  DATABASE_CONNECTION_TYPES,
  connectionsRepo,
  type DatabaseConnectionRecord,
  type DatabaseConnectionType,
  type UpdateDatabaseConnectionInput,
} from "../../repositories/connections";
import { recordConnectionVerification } from "../../services/connection-verification.service";
import { databaseConnectionService } from "../../services/database-connection.service";
import { workspaceService } from "../../services/workspace.service";
import { restoreKeptSecrets } from "../../utils/connection-secrets";
import { authorizeConnectionCreator } from "./connection-write-tools";

const logger = loggers.api("database-connection-write-tools");

const OBJECT_ID_HEX = /^[a-f0-9]{24}$/i;

/**
 * Config keys that control WHERE a stored credential is sent (host, port, URL,
 * connection string, Cloud SQL instance, SSH tunnel, OAuth token endpoint).
 * Changing any of these while reusing stored secrets would let an MCP caller
 * redirect a saved password/header to an attacker-controlled host during
 * verification or querying. Refused on update_database_connection, matching
 * update_connection's address guard.
 */
const ADDRESS_FIELD_KEY =
  /^(host|port|url|catalogUrl|oauth2ServerUri|connectionString|instanceConnectionName|instance_connection_name|domainName|domain_name|sshTunnel)$|url|uri|endpoint|host|domain|address|server|origin|region|subdomain/i;

/**
 * Merge incoming `httpHeaders` onto stored `httpHeaders` by case-insensitive
 * header name so updating or adding one header does not silently drop existing
 * headers (e.g. Cloudflare Access headers).
 */
export function mergeHttpHeaders(
  previous: unknown,
  incoming: unknown,
): HttpHeaderEntry[] | undefined {
  const toEntries = (raw: unknown): HttpHeaderEntry[] => {
    if (Array.isArray(raw)) {
      return raw
        .filter(
          (item): item is Partial<HttpHeaderEntry> =>
            !!item && typeof item === "object" && !Array.isArray(item),
        )
        .filter(
          item =>
            typeof item.name === "string" && typeof item.value === "string",
        )
        .map(item => ({
          name: (item.name as string).trim(),
          value: (item.value as string).trim(),
          secret:
            item.secret !== false || isSensitiveHeaderName(item.name as string),
        }))
        .filter(item => item.name !== "" || item.value !== "");
    }
    if (raw && typeof raw === "object") {
      return Object.entries(raw as Record<string, unknown>)
        .filter(([, v]) => typeof v === "string")
        .map(([k, v]) => ({
          name: k.trim(),
          value: (v as string).trim(),
          secret: true,
        }))
        .filter(item => item.name !== "" || item.value !== "");
    }
    return [];
  };

  const prevList = toEntries(previous);
  const nextList = toEntries(incoming);
  const byLower = new Map<string, HttpHeaderEntry>();
  for (const entry of prevList) {
    byLower.set(entry.name.toLowerCase(), entry);
  }
  for (const entry of nextList) {
    byLower.set(entry.name.toLowerCase(), entry);
  }
  return [...byLower.values()];
}

const NOT_FOUND =
  'Database connection not found in this workspace. Call list_connections({ kind: "database" }) for ids and names.';

/**
 * Normalize and validate `httpHeaders` (and legacy `cf_access_*` fields) on a
 * database connection config. Rejects malformed header names or CR/LF/NUL
 * values via `resolveConnectionHttpHeaders`, and ensures sensitive headers are
 * always marked `secret: true`.
 */
export function normalizeDatabaseConnectionConfig(
  raw: Record<string, unknown>,
):
  | { ok: true; connection: Record<string, unknown> }
  | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "connection must be a non-empty JSON object." };
  }
  if (Object.keys(raw).length === 0) {
    return {
      ok: false,
      error: "connection must include at least one configuration field.",
    };
  }

  const normalized: Record<string, unknown> = { ...raw };

  if (normalized.httpHeaders !== undefined) {
    if (Array.isArray(normalized.httpHeaders)) {
      const headers: HttpHeaderEntry[] = [];
      for (const entry of normalized.httpHeaders) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return {
            ok: false,
            error:
              "Each entry in connection.httpHeaders must be an object with { name, value, secret? }.",
          };
        }
        const item = entry as Partial<HttpHeaderEntry>;
        if (typeof item.name !== "string" || typeof item.value !== "string") {
          return {
            ok: false,
            error:
              "Each entry in connection.httpHeaders must have string `name` and `value` fields.",
          };
        }
        const name = item.name.trim();
        const value = item.value.trim();
        if (!name && !value) continue;
        headers.push({
          name,
          value,
          secret: item.secret !== false || isSensitiveHeaderName(name),
        });
      }
      normalized.httpHeaders = headers;
    } else if (
      normalized.httpHeaders !== null &&
      typeof normalized.httpHeaders === "object"
    ) {
      const headers: HttpHeaderEntry[] = [];
      for (const [rawName, rawValue] of Object.entries(
        normalized.httpHeaders as Record<string, unknown>,
      )) {
        if (typeof rawValue !== "string") {
          return {
            ok: false,
            error: `HTTP header "${rawName}" must have a string value.`,
          };
        }
        const name = rawName.trim();
        const value = rawValue.trim();
        if (!name && !value) continue;
        headers.push({
          name,
          value,
          secret: true,
        });
      }
      normalized.httpHeaders = headers;
    } else {
      return {
        ok: false,
        error:
          "connection.httpHeaders must be an array of { name, value, secret? } objects or a header map.",
      };
    }
  }

  // Validate header names and values (no CR/LF/NUL, valid RFC 7230 token names,
  // and paired legacy cf_access_* fields when used).
  if (
    normalized.httpHeaders !== undefined ||
    normalized.cf_access_client_id !== undefined ||
    normalized.cf_access_client_secret !== undefined
  ) {
    try {
      resolveConnectionHttpHeaders(normalized);
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Invalid HTTP headers in connection config.",
      };
    }
  }

  const keyRefusal = serviceAccountConfigRefusal(normalized);
  if (keyRefusal) {
    return { ok: false, error: keyRefusal };
  }

  return { ok: true, connection: normalized };
}

/**
 * Look up a database connection in this workspace by 24-hex id or exact name.
 * If multiple connections share a name, refuse rather than guessing.
 */
async function findOwnDatabaseConnection(
  workspaceId: string,
  ref: string,
): Promise<{ row: DatabaseConnectionRecord } | { error: string }> {
  const trimmed = ref.trim();
  if (OBJECT_ID_HEX.test(trimmed)) {
    const byId = await connectionsRepo.findDatabaseConnectionById(
      trimmed,
      workspaceId,
    );
    if (byId) return { row: byId };
  }
  const all = await connectionsRepo.listDatabaseConnections(workspaceId);
  const matches = all.filter(c => c.name === trimmed);
  if (matches.length === 1) return { row: matches[0] };
  if (matches.length > 1) {
    return {
      error: `Several database connections are named "${trimmed}". Pass the id from list_connections({ kind: "database" }) instead; nothing was changed.`,
    };
  }
  return { error: NOT_FOUND };
}

const databaseTypeSchema = z.enum(DATABASE_CONNECTION_TYPES);

export function createDatabaseConnectionWriteTools(
  workspaceId: string,
  userId?: string,
) {
  return {
    create_database_connection: tool({
      description: [
        "Create a new DATABASE connection (SQL or NoSQL warehouse/database: clickhouse, trino, postgresql, redshift, cloudsql-postgres, mysql, sqlite, mssql, bigquery, duckdb-iceberg, mongodb, cloudflare-d1, cloudflare-kv) so SQL/Mongo tools, dbt, consoles, and apps can query it.",
        "For API/SaaS source connectors (Stripe, PostHog, Close, ws:*), use create_connection instead.",
        "Pass driver-specific settings in `connection` (e.g. `host`, `port`, `database`, `username`, `password`, `ssl`, `catalog`, `schema`, `url`, `connectionString`, `project_id`, `service_account_json`, `catalogUrl`, `warehouse`, `httpHeaders: [{ name, value, secret: true }]`).",
        "Secrets are encrypted at rest and never returned in responses (redacted to `__mako_secret_kept__`). Never repeat secret values back to the user.",
        "By default (`verify: true`), Mako tests the connection before saving; if the test fails, nothing is saved. Pass `verify: false` only when the database is intentionally unreachable right now.",
        "Names must be unique among the workspace's database connections. Requires at least the member role in the workspace.",
      ].join("\n"),
      inputSchema: z.object({
        type: databaseTypeSchema.describe(
          `Database engine type: ${DATABASE_CONNECTION_TYPES.join(", ")}.`,
        ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe(
            "Connection display name, unique among the workspace's database connections.",
          ),
        connection: z
          .record(z.string(), z.unknown())
          .describe(
            "Driver connection configuration object (e.g. host, port, ssl, database, catalog, username, password, httpHeaders: [{ name, value, secret? }]).",
          ),
        verify: z
          .boolean()
          .optional()
          .describe(
            "Test the connection before saving (default true). If the test fails, nothing is saved.",
          ),
      }),
      execute: async ({
        type,
        name,
        connection,
        verify = true,
      }: {
        type: DatabaseConnectionType;
        name: string;
        connection: Record<string, unknown>;
        verify?: boolean;
      }) => {
        const auth = await authorizeConnectionCreator(workspaceId, userId);
        if (!auth.ok) return { error: auth.reason };

        try {
          const normalized = normalizeDatabaseConnectionConfig(connection);
          if (!normalized.ok) return { error: normalized.error };

          const workspace =
            await workspaceService.getWorkspaceById(workspaceId);
          if (!workspace) {
            return { error: "Workspace not found." };
          }
          const maxDatabases = workspace.settings?.maxDatabases;
          if (typeof maxDatabases === "number") {
            const databaseCount =
              await connectionsRepo.countDatabaseConnections(workspaceId);
            if (databaseCount >= maxDatabases) {
              return {
                error: `Workspace database limit reached (${maxDatabases}).`,
              };
            }
          }

          const existing =
            await connectionsRepo.listDatabaseConnections(workspaceId);
          if (existing.some(c => c.name === name)) {
            return {
              error: `A database connection named "${name}" already exists in this workspace. Pick another name or use update_database_connection.`,
            };
          }

          if (verify) {
            const tempDatabase = {
              _id: new Types.ObjectId(),
              type,
              connection: normalized.connection,
            } as IDatabaseConnection;
            const startedAt = Date.now();
            const test =
              await databaseConnectionService.testConnection(tempDatabase);
            recordConnectionVerification({
              userId,
              workspaceId: new Types.ObjectId(workspaceId),
              databaseType: type,
              trigger: "create_verify",
              success: test.success,
              durationMs: Date.now() - startedAt,
              error: test.error,
            });
            if (!test.success) {
              return {
                error: `Connection test failed, so the database connection was not saved: ${test.error ?? "unknown error"}`,
              };
            }
          }

          const now = new Date();
          const created = await connectionsRepo.createDatabaseConnection({
            workspaceId,
            name,
            type,
            connection: normalized.connection,
            createdBy: userId ?? "",
            createdAt: now,
            updatedAt: now,
            ...(verify ? { lastConnectedAt: now } : {}),
          });

          const connectionId = String(created._id);
          logger.info("Database connection created over MCP", {
            workspaceId,
            createdBy: userId,
            type,
            connectionId,
            verified: verify,
          });

          return {
            connectionId,
            name: created.name,
            type: created.type,
            verified: verify,
            next: `Query it with sql_execute_query({ connectionId: "${connectionId}", query: "SELECT 1" }) or inspect its schema with list_databases / list_tables.`,
          };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Unknown error";
          logger.error("create_database_connection failed", {
            workspaceId,
            type,
            error: message,
          });
          return {
            error: `Failed to create database connection: ${message}`,
          };
        }
      },
    }),

    update_database_connection: tool({
      description: [
        "Update an existing DATABASE connection: rename it or update non-address configuration (database, catalog, schema, ssl, timeouts, sessionProperties, credentials, httpHeaders).",
        "For API/SaaS source connections, use update_connection instead. To change who may write to a database connection (`allowAgentWrites`, `writers`), use set_connection_access.",
        "Address fields (`host`, `port`, `url`, `catalogUrl`, `connectionString`, `sshTunnel`, etc.) cannot be changed over MCP on an existing connection (so stored credentials cannot be redirected to another host); change them in the Mako UI or create a new connection.",
        "Partial updates are supported: fields omitted from `connection` keep their stored values, and `httpHeaders` merges by case-insensitive header name so adding a header preserves existing ones. Secrets are never returned in responses.",
        "By default (`verify: true`), when `connection` is changed Mako tests the merged configuration before saving; if the test fails, nothing is changed. Pooled clients are invalidated automatically after a connection config update.",
        "Requires the connections:manage grant and at least the member role in the workspace.",
      ].join("\n"),
      inputSchema: z.object({
        connectionId: z
          .string()
          .min(1)
          .describe(
            'Database connection id (or exact current name) from list_connections({ kind: "database" }).',
          ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "New display name, unique among the workspace's database connections.",
          ),
        connection: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Partial or full connection config to merge onto the existing configuration. Omitted fields and `__mako_secret_kept__` sentinels preserve stored secrets.",
          ),
        verify: z
          .boolean()
          .optional()
          .describe(
            "When `connection` is changed, test the merged configuration before saving (default true).",
          ),
      }),
      execute: async ({
        connectionId,
        name,
        connection,
        verify = true,
      }: {
        connectionId: string;
        name?: string;
        connection?: Record<string, unknown>;
        verify?: boolean;
      }) => {
        const auth = await authorizeConnectionCreator(workspaceId, userId);
        if (!auth.ok) return { error: auth.reason };

        try {
          const found = await findOwnDatabaseConnection(
            workspaceId,
            connectionId,
          );
          if ("error" in found) return { error: found.error };
          const row = found.row;

          const patch: UpdateDatabaseConnectionInput = {
            updatedAt: new Date(),
          };
          const changed: string[] = [];
          const oldName = row.name;

          if (name !== undefined && name !== oldName) {
            const existing =
              await connectionsRepo.listDatabaseConnections(workspaceId);
            if (existing.some(c => c.name === name && c.id !== row.id)) {
              return {
                error: `A database connection named "${name}" already exists in this workspace. Pick another name.`,
              };
            }
            patch.name = name;
            changed.push("name");
          }

          let verified = false;
          if (connection !== undefined) {
            if (
              !connection ||
              typeof connection !== "object" ||
              Array.isArray(connection)
            ) {
              return { error: "connection must be a JSON object." };
            }
            if (Object.keys(connection).length > 0) {
              const addressKeys = Object.keys(connection).filter(key =>
                ADDRESS_FIELD_KEY.test(key),
              );
              if (addressKeys.length > 0) {
                return {
                  error: `${addressKeys.join(", ")}: connection address fields cannot be changed over MCP (to prevent redirecting stored credentials to another host). Edit the address in the Mako UI or create a new database connection.`,
                };
              }
              const previous = (row.connection || {}) as Record<
                string,
                unknown
              >;
              const restored = restoreKeptSecrets(connection, previous);
              if (connection.httpHeaders !== undefined) {
                restored.httpHeaders = mergeHttpHeaders(
                  previous.httpHeaders,
                  restored.httpHeaders,
                );
              }
              const merged = {
                ...previous,
                ...restored,
              };
              const normalized = normalizeDatabaseConnectionConfig(merged);
              if (!normalized.ok) return { error: normalized.error };

              if (verify) {
                const tempDatabase = {
                  _id: new Types.ObjectId(),
                  type: row.type,
                  connection: normalized.connection,
                } as IDatabaseConnection;
                const startedAt = Date.now();
                const test =
                  await databaseConnectionService.testConnection(tempDatabase);
                recordConnectionVerification({
                  userId,
                  workspaceId: new Types.ObjectId(row.workspaceId),
                  connectionId: new Types.ObjectId(row.id),
                  databaseType: row.type,
                  trigger: "update_verify",
                  success: test.success,
                  durationMs: Date.now() - startedAt,
                  error: test.error,
                });
                if (!test.success) {
                  return {
                    error: `Connection test failed, so the database connection was not updated: ${test.error ?? "unknown error"}`,
                  };
                }
                verified = true;
                patch.lastConnectedAt = new Date();
              }

              patch.connection = normalized.connection;
              for (const key of Object.keys(connection)) {
                changed.push(`connection.${key}`);
              }
            }
          }

          let finalRow = row;
          if (changed.length > 0) {
            const updated = await connectionsRepo.updateDatabaseConnection(
              row.id,
              workspaceId,
              patch,
            );
            if (!updated) return { error: NOT_FOUND };
            finalRow = updated;

            if (patch.connection) {
              await databaseConnectionService.invalidateConnection(row.id);
            }

            logger.info("Database connection updated over MCP", {
              workspaceId,
              userId,
              connectionId: row.id,
              type: row.type,
              changed,
              verified,
            });
          }

          return {
            connectionId: finalRow.id,
            name: finalRow.name,
            type: finalRow.type,
            changed,
            verified,
            ...(patch.name
              ? { renamed: { from: oldName, to: patch.name } }
              : {}),
            next: `Verify queries with sql_execute_query({ connectionId: "${finalRow.id}", query: "SELECT 1" }) or inspect_connection({ connectionId: "${finalRow.id}" }).`,
          };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Unknown error";
          logger.error("update_database_connection failed", {
            workspaceId,
            error: message,
          });
          return {
            error: `Failed to update database connection: ${message}`,
          };
        }
      },
    }),
  };
}
