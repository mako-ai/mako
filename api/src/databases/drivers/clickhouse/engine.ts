/**
 * The ClickHouse engine: one HTTP client per query (nothing pooled), and
 * cancellation by `KILL QUERY WHERE query_id = …`.
 */
import { createClient } from "@clickhouse/client";
import crypto from "crypto";
import type { IDatabaseConnection } from "../../../database/workspace-schema";
import { loggers } from "../../../logging";
import type { QueryEngine } from "../../engine";
import {
  QUERY_NOT_FOUND,
  type CancelResult,
  type ConnectionTestResult,
  type DatabaseQuery,
  type QueryExecuteOptions,
  type QueryResult,
  type StreamingQueryOptions,
  type StreamingQueryResult,
} from "../../query-types";
import { isRetryableError, withRetry } from "../../retry";
import {
  buildClickHouseClientConfig,
  CLICKHOUSE_MAX_RETRIES,
  CLICKHOUSE_RETRY_BASE_DELAY_MS,
  CLICKHOUSE_WAKE_ATTEMPT_TIMEOUT_MS,
  CLICKHOUSE_WAKE_BASE_DELAY_MS,
  CLICKHOUSE_INTERACTIVE_WAKE_TIMEOUT_MS,
  CLICKHOUSE_WAKE_MAX_DELAY_MS,
  isDnsLookupError,
  resolveClickHouseWakeTimeoutMs,
} from "./config";

const logger = loggers.db("clickhouse");

interface RunningClickHouseQuery {
  database: IDatabaseConnection;
  queryId: string;
  abortController: AbortController;
}

function cancelled(error: unknown, signal: AbortSignal): boolean {
  const { name, message } = (error ?? {}) as {
    name?: string;
    message?: string;
  };
  return (
    name === "AbortError" ||
    !!message?.includes("aborted") ||
    !!message?.includes("cancelled") ||
    signal.aborted
  );
}

type ClickHouseClientConfig = ReturnType<typeof buildClickHouseClientConfig>;
type ClickHouseClient = ReturnType<typeof createClient>;
type ClickHouseResultSet = Awaited<ReturnType<ClickHouseClient["query"]>>;

/** Test seams: the client factory and the clock. */
export interface ClickHouseConnectDeps {
  createClient: (config: ClickHouseClientConfig) => ClickHouseClient;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Operation cancelled"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Operation cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const defaultConnectDeps: ClickHouseConnectDeps = {
  createClient: config => createClient(config),
  now: () => Date.now(),
  sleep: abortableSleep,
};

/**
 * One health check. `client.ping()` reports a failure in its result instead of
 * throwing, so the failure is rethrown here for the retry logic to see it.
 * `select: true` sends `SELECT 1`, a real query, which wakes an idle
 * ClickHouse Cloud service.
 */
async function pingOrThrow(
  client: ClickHouseClient,
  signal?: AbortSignal,
): Promise<void> {
  const result = await client.ping({ select: true, abort_signal: signal });
  if (!result.success) throw result.error;
}

/**
 * Open a client that has answered `SELECT 1`.
 *
 * With a wake timeout (see resolveClickHouseWakeTimeoutMs), a server that is
 * asleep or starting is retried until it answers or the timeout runs out:
 * each attempt waits at most 30 s, and the pause between attempts grows from
 * 2 s to 30 s. Without one, a failed check is retried 3 times (1, 2, 4 s).
 * Only the health check is retried, never the caller's query.
 *
 * `maxWakeTimeoutMs` caps the wait for callers that hold a request open
 * ("Test connection"). A hostname that does not resolve fails at once: a
 * sleeping service never causes a DNS error.
 */
export async function connectClickHouse(
  database: IDatabaseConnection,
  config: ClickHouseClientConfig,
  signal?: AbortSignal,
  deps: ClickHouseConnectDeps = defaultConnectDeps,
  options: { maxWakeTimeoutMs?: number } = {},
): Promise<ClickHouseClient> {
  const resolvedWakeMs = resolveClickHouseWakeTimeoutMs(database, config.url);
  const wakeTimeoutMs =
    options.maxWakeTimeoutMs === undefined
      ? resolvedWakeMs
      : Math.min(resolvedWakeMs, options.maxWakeTimeoutMs);

  if (wakeTimeoutMs <= 0) {
    return withRetry(
      async () => {
        const client = deps.createClient(config);
        try {
          await pingOrThrow(client, signal);
          return client;
        } catch (error) {
          await client.close().catch(() => {});
          throw error;
        }
      },
      {
        maxRetries: CLICKHOUSE_MAX_RETRIES,
        baseDelayMs: CLICKHOUSE_RETRY_BASE_DELAY_MS,
        signal,
      },
    );
  }

  const startedAt = deps.now();
  const deadline = startedAt + wakeTimeoutMs;
  let delayMs = CLICKHOUSE_WAKE_BASE_DELAY_MS;
  let attempts = 0;

  for (;;) {
    if (signal?.aborted) throw new Error("Operation cancelled");
    attempts += 1;
    const remaining = Math.max(1_000, deadline - deps.now());
    const probe = deps.createClient({
      ...config,
      request_timeout: Math.min(CLICKHOUSE_WAKE_ATTEMPT_TIMEOUT_MS, remaining),
    });
    try {
      await pingOrThrow(probe, signal);
      await probe.close().catch(() => {});
      if (attempts > 1) {
        logger.info("ClickHouse answered after waking", {
          attempts,
          waitedMs: deps.now() - startedAt,
        });
      }
      return deps.createClient(config);
    } catch (error) {
      await probe.close().catch(() => {});
      const err = error instanceof Error ? error : new Error(String(error));
      if (!isRetryableError(err) || isDnsLookupError(err) || signal?.aborted) {
        throw err;
      }
      const left = deadline - deps.now();
      if (left <= 0) {
        throw new Error(
          `ClickHouse did not answer within ${Math.round(wakeTimeoutMs / 1000)} s ` +
            `(${attempts} attempts; the server may be asleep or starting): ${err.message}`,
          { cause: error },
        );
      }
      logger.debug("ClickHouse not ready, retrying", {
        attempt: attempts,
        error: err.message,
        delayMs: Math.min(delayMs, left),
      });
      await deps.sleep(Math.min(delayMs, left), signal);
      delayMs = Math.min(delayMs * 2, CLICKHOUSE_WAKE_MAX_DELAY_MS);
    }
  }
}

export class ClickHouseEngine implements QueryEngine {
  readonly runningQueries = new Map<string, RunningClickHouseQuery>();

  constructor(
    private readonly deps: ClickHouseConnectDeps = defaultConnectDeps,
  ) {}

  /** Stateless HTTP: there is no connection to hand out. */
  async getConnection(): Promise<null> {
    return null;
  }

  async testConnection(
    database: IDatabaseConnection,
  ): Promise<ConnectionTestResult> {
    try {
      const config = buildClickHouseClientConfig(database);

      // Waits through a serverless wake, capped at 60 s: the caller holds an
      // HTTP request open. Retries cold starts otherwise.
      const client = await connectClickHouse(
        database,
        config,
        undefined,
        defaultConnectDeps,
        { maxWakeTimeoutMs: CLICKHOUSE_INTERACTIVE_WAKE_TIMEOUT_MS },
      );
      await client.close();

      return { success: true };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "ClickHouse connection failed",
      };
    }
  }

  async executeQuery(
    database: IDatabaseConnection,
    query: DatabaseQuery,
    options?: QueryExecuteOptions,
  ): Promise<QueryResult> {
    // JSON format returns `{ meta: [{ name, type }], data: [...] }` so callers
    // get column types alongside rows (matching Trino and DuckDB). Statements
    // with no result set (INSERT, CREATE, ALTER, DROP, TRUNCATE, OPTIMIZE)
    // return an empty body, which `rs.json()` rejects under FORMAT JSON; read
    // as text first and treat an empty body as 0 rows (falling back to
    // `rs.json()` only for minimal test stubs without `.text()`).
    const result = await this.runQuery(
      database,
      query,
      options,
      async rs => {
        let raw:
          | unknown[]
          | {
              meta?: Array<{ name: string; type: string }>;
              data?: unknown[];
            };
        if (typeof (rs as { text?: unknown }).text === "function") {
          const body = (
            await (rs as { text(): Promise<string> }).text()
          ).trim();
          if (!body) {
            return { data: [], fields: undefined };
          }
          raw = JSON.parse(body) as typeof raw;
        } else {
          raw = (await rs.json()) as typeof raw;
        }
        if (Array.isArray(raw)) {
          return { data: raw, fields: undefined };
        }
        const data = Array.isArray(raw?.data) ? raw.data : [];
        const fields = Array.isArray(raw?.meta)
          ? raw.meta.map(col => ({ name: col.name, type: col.type }))
          : undefined;
        return { data, fields };
      },
      "JSON",
    );
    if (!result.success) return result;
    return {
      success: true,
      data: result.value.data,
      rowCount: result.value.data.length,
      ...(result.value.fields ? { fields: result.value.fields } : {}),
    };
  }

  /**
   * Run the query ONCE and hand its rows to `onBatch` in `batchSize` batches
   * as ClickHouse sends them. Never pages with LIMIT/OFFSET: separate queries
   * without an ORDER BY return rows in a different order each time (parallel
   * GROUP BY threads), so offset pages overlap and skip rows.
   * A throw from `onBatch` stops the read and closes the request, which
   * cancels the query (cancel_http_readonly_queries_on_client_close).
   */
  async executeStreamingQuery(
    database: IDatabaseConnection,
    query: string,
    options: StreamingQueryOptions & QueryExecuteOptions,
  ): Promise<StreamingQueryResult> {
    const batchSize = Math.max(1, Math.floor(options.batchSize || 1000));
    let totalRows = 0;
    const result = await this.runQuery(database, query, options, async rs => {
      let batch: Record<string, unknown>[] = [];
      for await (const rows of rs.stream<Record<string, unknown>>()) {
        for (const row of rows) {
          batch.push(row.json());
          if (batch.length >= batchSize) {
            await options.onBatch(batch);
            totalRows += batch.length;
            batch = [];
          }
        }
      }
      if (batch.length > 0) {
        await options.onBatch(batch);
        totalRows += batch.length;
      }
    });
    return result.success
      ? { success: true, totalRows }
      : { success: false, totalRows, error: result.error };
  }

  /**
   * Connect (waking a sleeping service), run `query` as JSONEachRow with a
   * cancellable query_id and the read-only setting, and `read` its result
   * before the client closes.
   */
  private async runQuery<T>(
    database: IDatabaseConnection,
    query: DatabaseQuery,
    options: QueryExecuteOptions | undefined,
    read: (resultSet: ClickHouseResultSet) => Promise<T>,
    format: "JSON" | "JSONEachRow" = "JSONEachRow",
  ): Promise<{ success: true; value: T } | { success: false; error: string }> {
    const executionId = options?.executionId;
    const signal = options?.signal;
    const abortController = new AbortController();

    // Generate unique query_id for this execution
    const queryId = executionId || crypto.randomUUID();

    // Removed in finally: a reused signal must not collect listeners.
    const abortHandler = () => {
      abortController.abort();
    };
    if (signal) {
      signal.addEventListener("abort", abortHandler);
    }

    try {
      if (signal?.aborted) {
        return { success: false, error: "Query cancelled" };
      }

      // Honor a per-query database selection (cluster mode) so unqualified
      // table references resolve against the chosen database, not just the
      // connection's default.
      const config = buildClickHouseClientConfig(
        database,
        options?.databaseName,
      );

      if (executionId) {
        this.runningQueries.set(executionId, {
          database,
          queryId,
          abortController,
        });
      }

      // Retry only connection establishment (and a serverless wake), never the
      // query: re-running an INSERT or ALTER would duplicate its side effects.
      const client = await connectClickHouse(
        database,
        config,
        abortController.signal,
        this.deps,
        { maxWakeTimeoutMs: options?.maxWakeTimeoutMs },
      );

      try {
        // query_id makes the query cancellable (KILL QUERY).
        const resultSet = await client.query({
          query: query as string,
          format,
          query_id: queryId,
          clickhouse_settings: {
            // Allow query to be cancelled
            cancel_http_readonly_queries_on_client_close: 1,
            ...(options?.readOnly || options?.readOnlyTransaction
              ? { readonly: "2" }
              : {}),
          },
          abort_signal: abortController.signal,
        });

        return { success: true, value: await read(resultSet) };
      } finally {
        await client.close();
      }
    } catch (error) {
      if (cancelled(error, abortController.signal)) {
        return { success: false, error: "Query cancelled" };
      }
      return {
        success: false,
        error:
          error instanceof Error ? error.message : "ClickHouse query failed",
      };
    } finally {
      if (signal) {
        signal.removeEventListener("abort", abortHandler);
      }
      if (executionId) {
        this.runningQueries.delete(executionId);
      }
    }
  }

  async cancelQuery(executionId: string): Promise<CancelResult> {
    const query = this.runningQueries.get(executionId);
    if (!query) {
      return { success: false, error: QUERY_NOT_FOUND };
    }

    try {
      // First, abort the JavaScript promise
      query.abortController.abort();

      // Then try to kill the query on the server side
      try {
        const client = createClient(
          buildClickHouseClientConfig(query.database),
        );
        await client.query({
          query: `KILL QUERY WHERE query_id = '${query.queryId}'`,
        });
        await client.close();
      } catch (killError) {
        // Killing the query might fail if it already completed, which is okay
        logger.warn("Could not kill ClickHouse query", {
          queryId: query.queryId,
          error: killError,
        });
      }

      this.runningQueries.delete(executionId);
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error ? error.message : "Failed to cancel query",
      };
    }
  }
}

export const clickHouseEngine = new ClickHouseEngine();
