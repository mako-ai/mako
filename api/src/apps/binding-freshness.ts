/**
 * Smart-refresh no-op gate for scheduled Apps data bindings.
 *
 * Before running a scheduled warehouse query and rewriting Parquet, asks
 * BigQuery for the 0-byte `last_modified_time` of every table the binding
 * reads (`INFORMATION_SCHEMA.TABLES` LEFT JOIN `__TABLES__`, matching
 * `api/src/dbt/dbt-defer.ts`), cached per `(connectionId, dataset)` for 60 s
 * in Redis/Valkey (in-memory fallback when Redis is not configured).
 *
 * Fail-open by design: any ambiguity — views, external tables, wildcard
 * tables, time-rolling SQL (`CURRENT_DATE`, `NOW()`, ...), missing metadata,
 * non-BigQuery connections, definition changes, `-- always_refresh: true`, or
 * a 24 h max-skip ceiling — falls back to building normally.
 */
import { Redis } from "ioredis";
import { Types } from "mongoose";
import { extractTables } from "./app-search";
import { bindingArtifactKey, type AppBinding } from "./bindings/definition";
import type { AppBindingStateDoc } from "./bindings/state";
import type { IDatabaseConnection } from "../database/workspace-schema";
import { resolveDbtBoundCode } from "../dbt/dbt-environments.service";
import { loggers } from "../logging";
import { connectionsRepo } from "../repositories/connections";
import { withQueryLabels } from "../services/bigquery-labels";
import { databaseConnectionService } from "../services/database-connection.service";
import { BASE_REDIS_OPTIONS } from "../utils/redis";

const logger = loggers.api("apps-binding-freshness");

/** Cache BigQuery dataset table metadata for 60 s across scheduled ticks. */
export const FRESHNESS_CACHE_TTL_SECONDS = 60;

/** Never skip more than 24 h without a full rebuild. */
export const BINDING_MAX_SKIP_AGE_MS = 24 * 60 * 60 * 1000;

export function getBindingMaxSkipAgeMs(): number {
  const raw = process.env.APPS_BINDING_MAX_SKIP_AGE_MS;
  if (raw === undefined || raw.trim() === "") return BINDING_MAX_SKIP_AGE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return BINDING_MAX_SKIP_AGE_MS;
  return Math.floor(parsed);
}

// ---------------------------------------------------------------------------
// SQL static checks
// ---------------------------------------------------------------------------

function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
}

// Time-rolling SQL expressions whose result changes with wall-clock time even
// when upstream tables have not been modified.
const TIME_ROLLING_RE =
  /\b(?:current_date|current_timestamp|current_datetime|current_time)\b|\bnow\s*\(/i;

/** True when the SQL depends on the current date/time. */
export function hasTimeRollingFunction(sql: string): boolean {
  return TIME_ROLLING_RE.test(stripSqlComments(sql));
}

// Wildcard table references in FROM/JOIN (both backtick-quoted and unquoted),
// e.g. `proj.ds.events_*` or ds.events_*.
const WILDCARD_TABLE_RE = /\b(?:from|join)\s+[\x60"[]?[^\s,;()]*\*/i;

/** True when the SQL references a BigQuery wildcard table (`table_*`). */
export function hasWildcardTableRef(sql: string): boolean {
  return WILDCARD_TABLE_RE.test(stripSqlComments(sql));
}

const SAFE_PROJECT = /^[A-Za-z0-9_-]+$/;
const SAFE_DATASET = /^[A-Za-z0-9_]+$/;
const SAFE_TABLE = /^[A-Za-z0-9_-]+$/;

export interface BigQueryTableRef {
  project?: string;
  dataset: string;
  table: string;
  /** `${project}.${dataset}` or `${dataset}` — used to batch metadata queries. */
  datasetKey: string;
}

/**
 * Parse a lowercased, unquoted table identifier from `extractTables` into a
 * BigQuery `(project?, dataset, table)` reference. Returns null for anything
 * unsafe or ambiguous (single-part name, wildcard, template token, metadata
 * view).
 */
export function parseBigQueryTableRef(raw: string): BigQueryTableRef | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("*") || trimmed.includes("{{")) return null;
  const parts = trimmed.split(".");
  if (parts.length !== 2 && parts.length !== 3) return null;
  const project = parts.length === 3 ? parts[0] : undefined;
  const dataset = parts.length === 3 ? parts[1] : parts[0];
  const table = parts.length === 3 ? parts[2] : parts[1];
  if (project !== undefined && !SAFE_PROJECT.test(project)) return null;
  if (!SAFE_DATASET.test(dataset) || !SAFE_TABLE.test(table)) return null;
  if (
    dataset.toLowerCase() === "information_schema" ||
    table.toLowerCase() === "information_schema" ||
    table.startsWith("__")
  ) {
    return null;
  }
  return {
    project,
    dataset,
    table: table.toLowerCase(),
    datasetKey: project ? `${project}.${dataset}` : dataset,
  };
}

// ---------------------------------------------------------------------------
// 60s Redis/Valkey cache with in-memory fallback (mirrors live-binding-guard)
// ---------------------------------------------------------------------------

export interface FreshnessCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export function createMemoryFreshnessCache(): FreshnessCache {
  const map = new Map<string, { value: string; expiresAt: number }>();
  return {
    async get(key) {
      const hit = map.get(key);
      if (!hit) return null;
      if (hit.expiresAt <= Date.now()) {
        map.delete(key);
        return null;
      }
      return hit.value;
    },
    async set(key, value, ttlSeconds) {
      map.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    },
  };
}

function createRedisFreshnessCache(url: string): FreshnessCache {
  const redis = new Redis(url, {
    ...BASE_REDIS_OPTIONS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 2000,
  });
  redis.on("error", error =>
    logger.warn("Apps binding freshness redis error", {
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  const fallback = createMemoryFreshnessCache();
  return {
    async get(key) {
      try {
        return await redis.get(key);
      } catch {
        return fallback.get(key);
      }
    },
    async set(key, value, ttlSeconds) {
      try {
        await redis.set(key, value, "EX", ttlSeconds);
      } catch {
        await fallback.set(key, value, ttlSeconds);
      }
    },
  };
}

let sharedCache: FreshnessCache | null = null;
function getFreshnessCache(): FreshnessCache {
  if (!sharedCache) {
    sharedCache = process.env.REDIS_URL
      ? createRedisFreshnessCache(process.env.REDIS_URL)
      : createMemoryFreshnessCache();
  }
  return sharedCache;
}

/** Test seam: drop the singleton cache so the next call starts clean. */
export function resetBindingFreshnessCacheForTests(): void {
  sharedCache = null;
}

function cacheKeyFor(connectionId: string, datasetKey: string): string {
  return `apps:binding-freshness:bq:${connectionId}:${datasetKey.toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// BigQuery 0-byte dataset table metadata lookup
// ---------------------------------------------------------------------------

export type RunMetadataQuery = (
  connection: IDatabaseConnection,
  sql: string,
) => Promise<{ success: boolean; data?: unknown; error?: string }>;

const defaultRunMetadataQuery: RunMetadataQuery = (connection, sql) =>
  databaseConnectionService.executeQuery(connection, sql, { readOnly: true });

/**
 * Fetch `{ [tableNameLower]: lastModifiedEpochMs | null }` for a BigQuery
 * dataset via 0-byte `INFORMATION_SCHEMA.TABLES` + `__TABLES__`, cached 60 s.
 * Views, external tables, and any non-BASE TABLE entries are stored as `null`
 * so callers always fall back to building them.
 *
 * Returns `null` if the metadata lookup itself fails.
 */
export async function getBigQueryDatasetLastModified(
  connection: IDatabaseConnection,
  connectionId: string,
  datasetKey: string,
  opts: {
    runQuery?: RunMetadataQuery;
    cache?: FreshnessCache;
    ttlSeconds?: number;
  } = {},
): Promise<Record<string, number | null> | null> {
  const cache = opts.cache ?? getFreshnessCache();
  const key = cacheKeyFor(connectionId, datasetKey);

  try {
    const cached = await cache.get(key);
    if (cached !== null) {
      const parsed = JSON.parse(cached) as Record<string, number | null>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch {
    // Ignore malformed/failed cache reads; fall through to BigQuery.
  }

  const runQuery = opts.runQuery ?? defaultRunMetadataQuery;
  const sql =
    `SELECT t.table_name, t.table_type, s.last_modified_time ` +
    `FROM \`${datasetKey}\`.INFORMATION_SCHEMA.TABLES t ` +
    `LEFT JOIN \`${datasetKey}.__TABLES__\` s ON s.table_id = t.table_name`;

  let result: { success: boolean; data?: unknown; error?: string };
  try {
    result = await withQueryLabels({ mako_source: "binding_freshness" }, () =>
      runQuery(connection, sql),
    );
  } catch (error) {
    logger.warn(
      "Binding freshness metadata query threw; falling back to build",
      {
        connectionId,
        dataset: datasetKey,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return null;
  }

  if (!result.success) {
    logger.warn(
      "Binding freshness metadata query failed; falling back to build",
      {
        connectionId,
        dataset: datasetKey,
        error: result.error,
      },
    );
    return null;
  }

  const rows = Array.isArray(result.data) ? result.data : [];
  const tableTimes: Record<string, number | null> = {};
  for (const row of rows as Array<{
    table_name?: unknown;
    table_type?: unknown;
    last_modified_time?: unknown;
  }>) {
    if (typeof row.table_name !== "string") continue;
    const tableName = row.table_name.toLowerCase();
    // Views, external tables, and materialized views must not be skipped.
    const tableType =
      typeof row.table_type === "string" ? row.table_type.toUpperCase() : null;
    if (tableType !== null && tableType !== "BASE TABLE") {
      tableTimes[tableName] = null;
      continue;
    }
    const modified = Number(row.last_modified_time);
    tableTimes[tableName] =
      row.last_modified_time != null &&
      Number.isFinite(modified) &&
      modified > 0
        ? modified
        : null;
  }

  try {
    await cache.set(
      key,
      JSON.stringify(tableTimes),
      opts.ttlSeconds ?? FRESHNESS_CACHE_TTL_SECONDS,
    );
  } catch {
    // Cache write failure is non-fatal.
  }

  return tableTimes;
}

// ---------------------------------------------------------------------------
// Main freshness gate
// ---------------------------------------------------------------------------

export type BindingFreshnessDecision =
  | {
      skip: true;
      reason: "upstream_unchanged";
      artifactKey: string;
      maxLastModifiedAt: Date;
      lastMaterializedAt: Date;
      tables: string[];
    }
  | {
      skip: false;
      reason:
        | "always_refresh"
        | "never_materialized"
        | "last_run_errored"
        | "definition_changed"
        | "max_skip_age_exceeded"
        | "time_rolling_sql"
        | "wildcard_table"
        | "no_tables_extracted"
        | "unqualified_or_invalid_table"
        | "connection_not_found"
        | "unsupported_engine"
        | "metadata_query_failed"
        | "missing_or_null_last_modified_time"
        | "upstream_modified";
    };

export interface CheckBindingFreshnessInput {
  workspaceId: string;
  binding: AppBinding;
  state: AppBindingStateDoc | null;
  /** Optional pre-extracted table list (e.g. from AppIndexEntry.bindingTables). */
  tables?: string[];
  /**
   * Bypass the 24h max-skip ceiling and inspect upstream table timestamps
   * directly. Used by delayed `freshnessRecheck` runs so they rebuild only when
   * upstream tables actually changed, and by ceiling-forced builds to detect
   * whether upstream was still unchanged at build time.
   */
  ignoreMaxSkipAge?: boolean;
}

export interface BindingFreshnessDeps {
  resolveConnection?: (
    connectionId: string,
    workspaceId: string,
  ) => Promise<IDatabaseConnection | null>;
  resolveDbtCode?: typeof resolveDbtBoundCode;
  runQuery?: RunMetadataQuery;
  cache?: FreshnessCache;
  now?: () => Date;
  maxSkipAgeMs?: number;
}

async function defaultResolveConnection(
  connectionId: string,
  workspaceId: string,
): Promise<IDatabaseConnection | null> {
  if (!Types.ObjectId.isValid(connectionId)) return null;
  const conn = await connectionsRepo.findDatabaseConnectionById(
    connectionId,
    workspaceId,
  );
  return (conn as unknown as IDatabaseConnection) ?? null;
}

/**
 * Decide whether a scheduled binding materialization can safely short-circuit
 * because none of its upstream BigQuery base tables changed since the last
 * materialization of this exact definition.
 */
export async function checkBindingFreshness(
  input: CheckBindingFreshnessInput,
  deps: BindingFreshnessDeps = {},
): Promise<BindingFreshnessDecision> {
  const { workspaceId, binding, state } = input;

  // 1. Explicit opt-out in front matter (`-- always_refresh: true`).
  if (binding.alwaysRefresh) {
    return { skip: false, reason: "always_refresh" };
  }

  // 2. Must have a prior materialization of this exact binding definition.
  if (!state?.lastMaterializedAt) {
    return { skip: false, reason: "never_materialized" };
  }
  const latestRun = state.history?.[0];
  if (latestRun?.status === "error") {
    return { skip: false, reason: "last_run_errored" };
  }
  const currentArtifactKey = bindingArtifactKey(binding);
  if (!latestRun?.artifactKey || latestRun.artifactKey !== currentArtifactKey) {
    return { skip: false, reason: "definition_changed" };
  }

  // 3. Enforce 24h max-skip ceiling so every scheduled binding rebuilds at
  //    least once per day even if upstream metadata appears unchanged.
  //    Bypassed on delayed freshness re-checks (`ignoreMaxSkipAge: true`) so
  //    re-checks rebuild only when upstream tables actually changed.
  if (!input.ignoreMaxSkipAge) {
    const now = (deps.now ?? (() => new Date()))();
    const maxSkipAgeMs = deps.maxSkipAgeMs ?? getBindingMaxSkipAgeMs();
    if (now.getTime() - state.lastMaterializedAt.getTime() >= maxSkipAgeMs) {
      return { skip: false, reason: "max_skip_age_exceeded" };
    }
  }

  // 4. Reject time-rolling SQL or wildcard tables before touching BigQuery.
  const rawCode = binding.code ?? "";
  if (hasTimeRollingFunction(rawCode)) {
    return { skip: false, reason: "time_rolling_sql" };
  }
  if (hasWildcardTableRef(rawCode)) {
    return { skip: false, reason: "wildcard_table" };
  }

  // 5. Resolve connection — only BigQuery supports 0-byte __TABLES__ metadata.
  const resolveConnection = deps.resolveConnection ?? defaultResolveConnection;
  const connection = await resolveConnection(binding.connectionId, workspaceId);
  if (!connection) {
    return { skip: false, reason: "connection_not_found" };
  }
  if (connection.type !== "bigquery") {
    return { skip: false, reason: "unsupported_engine" };
  }

  // 6. Resolve `{{ dbt_schema }}` if present so we inspect the real dataset.
  let resolvedCode = rawCode;
  if (binding.dbtProjectId || /\{\{\s*dbt_schema\s*\}\}/i.test(rawCode)) {
    const resolveDbtCode = deps.resolveDbtCode ?? resolveDbtBoundCode;
    try {
      resolvedCode = await resolveDbtCode({
        workspaceId,
        dbtProjectId: binding.dbtProjectId,
        code: rawCode,
      });
    } catch {
      return { skip: false, reason: "unqualified_or_invalid_table" };
    }
  }

  const rawTables =
    input.tables &&
    input.tables.length > 0 &&
    !/\{\{\s*dbt_schema\s*\}\}/i.test(rawCode)
      ? input.tables
      : extractTables(resolvedCode);

  if (rawTables.length === 0) {
    return { skip: false, reason: "no_tables_extracted" };
  }

  const refs: BigQueryTableRef[] = [];
  for (const rawTable of rawTables) {
    if (rawTable.includes("*")) {
      return { skip: false, reason: "wildcard_table" };
    }
    const parsed = parseBigQueryTableRef(rawTable);
    if (!parsed) {
      return { skip: false, reason: "unqualified_or_invalid_table" };
    }
    refs.push(parsed);
  }

  // 7. Query (with 60s cache) each distinct BigQuery dataset.
  const datasets = [...new Set(refs.map(r => r.datasetKey))];
  const datasetTables = new Map<string, Record<string, number | null>>();
  for (const datasetKey of datasets) {
    const meta = await getBigQueryDatasetLastModified(
      connection,
      binding.connectionId,
      datasetKey,
      { runQuery: deps.runQuery, cache: deps.cache },
    );
    if (!meta) {
      return { skip: false, reason: "metadata_query_failed" };
    }
    datasetTables.set(datasetKey, meta);
  }

  // 8. Every referenced table must have a known, non-null last_modified_time.
  let maxLastModifiedMs = 0;
  for (const ref of refs) {
    const meta = datasetTables.get(ref.datasetKey);
    const modifiedMs = meta?.[ref.table];
    if (
      typeof modifiedMs !== "number" ||
      !Number.isFinite(modifiedMs) ||
      modifiedMs <= 0
    ) {
      return { skip: false, reason: "missing_or_null_last_modified_time" };
    }
    if (modifiedMs > maxLastModifiedMs) {
      maxLastModifiedMs = modifiedMs;
    }
  }

  if (maxLastModifiedMs <= state.lastMaterializedAt.getTime()) {
    return {
      skip: true,
      reason: "upstream_unchanged",
      artifactKey: currentArtifactKey,
      maxLastModifiedAt: new Date(maxLastModifiedMs),
      lastMaterializedAt: state.lastMaterializedAt,
      tables: rawTables,
    };
  }

  return { skip: false, reason: "upstream_modified" };
}
