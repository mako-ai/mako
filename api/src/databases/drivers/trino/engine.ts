/**
 * Trino v1 HTTP Statement protocol engine using native Node `fetch`.
 *
 * Protocol flow:
 * 1. `POST /v1/statement` with SQL body and Trino + auth + custom HTTP headers.
 * 2. Follow `nextUri` via `GET <nextUri>` until `nextUri` is absent, accumulating
 *    `columns` and `data` rows along the way.
 * 3. `cancelQuery(executionId)` aborts the in-flight `AbortController` and sends
 *    `DELETE <nextUri>` with auth + custom headers to cancel on the coordinator.
 */
import type { IDatabaseConnection } from "../../../database/workspace-schema";
import { loggers } from "../../../logging";
import type { QueryEngine } from "../../engine";
import {
  QUERY_NOT_FOUND,
  type CancelResult,
  type ConnectionTestResult,
  type DatabaseQuery,
  type QueryExecuteOptions,
  type QueryField,
  type QueryResult,
} from "../../query-types";
import { buildTrinoClientConfig } from "./config";

const logger = loggers.db("trino");

const CANCEL_DELETE_TIMEOUT_MS = 10_000;
const MAX_ERROR_BODY_LENGTH = 500;

interface TrinoColumn {
  name: string;
  type: string;
}

interface TrinoErrorPayload {
  message?: string;
  errorCode?: number;
  errorName?: string;
  errorType?: string;
  failureInfo?: {
    message?: string;
    type?: string;
  };
}

interface TrinoStatementResponse {
  id?: string;
  infoUri?: string;
  nextUri?: string;
  columns?: TrinoColumn[];
  data?: unknown[][];
  stats?: {
    state?: string;
    queued?: boolean;
    scheduled?: boolean;
  };
  error?: TrinoErrorPayload;
}

interface RunningTrinoQuery {
  nextUri?: string;
  headers: Record<string, string>;
  abortController: AbortController;
  cancelledByCaller: boolean;
}

export interface TrinoEngineDeps {
  fetch: typeof globalThis.fetch;
}

function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;+\s*$/, "");
}

function resolveNextUri(nextUri: string, baseUrl: string): string {
  if (/^https?:\/\//i.test(nextUri)) {
    return nextUri;
  }
  try {
    return new URL(nextUri, baseUrl).toString();
  } catch {
    return nextUri;
  }
}

function formatTrinoError(error: TrinoErrorPayload): string {
  const message =
    error.message || error.failureInfo?.message || "Trino query failed";
  if (error.errorName && !message.startsWith(error.errorName)) {
    return `${error.errorName}: ${message}`;
  }
  return message;
}

async function formatHttpError(response: Response): Promise<string> {
  const statusLabel = response.statusText
    ? `${response.status} ${response.statusText}`
    : `${response.status}`;

  let rawBody = "";
  try {
    rawBody = (await response.text()).trim();
  } catch {
    // Ignore body read failures on error responses
  }

  if (rawBody) {
    try {
      const parsed = JSON.parse(rawBody) as Partial<TrinoStatementResponse>;
      if (parsed && typeof parsed === "object" && parsed.error) {
        return `Trino HTTP ${statusLabel}: ${formatTrinoError(parsed.error)}`;
      }
    } catch {
      // Non-JSON body (e.g. HTML from Cloudflare Access or reverse proxy)
    }

    const snippet =
      rawBody.length > MAX_ERROR_BODY_LENGTH
        ? `${rawBody.slice(0, MAX_ERROR_BODY_LENGTH)}...`
        : rawBody;
    return `Trino HTTP ${statusLabel}: ${snippet}`;
  }

  return `Trino HTTP ${statusLabel}`;
}

function mapRowsToObjects(
  columns: TrinoColumn[],
  rawRows: unknown[][],
): Record<string, unknown>[] {
  const mapped: Record<string, unknown>[] = new Array(rawRows.length);
  for (let r = 0; r < rawRows.length; r++) {
    const rawRow = rawRows[r];
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < columns.length; c++) {
      obj[columns[c].name] = rawRow[c];
    }
    mapped[r] = obj;
  }
  return mapped;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: string; message?: string };
  return (
    err.name === "AbortError" ||
    Boolean(err.message?.toLowerCase().includes("aborted"))
  );
}

export class TrinoEngine implements QueryEngine {
  readonly runningQueries = new Map<string, RunningTrinoQuery>();

  constructor(private readonly deps?: TrinoEngineDeps) {}

  private getFetch(): typeof globalThis.fetch {
    return this.deps?.fetch ?? globalThis.fetch;
  }

  /** Stateless HTTP: there is no persistent connection handle to hand out. */
  async getConnection(): Promise<null> {
    return null;
  }

  async testConnection(
    database: IDatabaseConnection,
  ): Promise<ConnectionTestResult> {
    try {
      const result = await this.executeQuery(database, "SELECT 1");
      if (!result.success) {
        return {
          success: false,
          error: result.error || "Trino connection test failed",
        };
      }
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error ? error.message : "Trino connection failed",
      };
    }
  }

  private async sendCancelDelete(
    nextUri: string,
    headers: Record<string, string>,
  ): Promise<void> {
    const fetchFn = this.getFetch();
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      CANCEL_DELETE_TIMEOUT_MS,
    );
    try {
      await fetchFn(nextUri, {
        method: "DELETE",
        headers,
        signal: controller.signal,
      });
    } catch (error) {
      logger.warn("Could not DELETE Trino statement URI", {
        nextUri,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async executeQuery(
    database: IDatabaseConnection,
    query: DatabaseQuery,
    options?: QueryExecuteOptions,
  ): Promise<QueryResult> {
    if (typeof query !== "string") {
      return {
        success: false,
        error: "Trino driver only supports SQL string queries",
      };
    }

    const sql = stripTrailingSemicolon(query);
    if (!sql) {
      return { success: false, error: "Query cannot be empty" };
    }

    let config;
    try {
      config = buildTrinoClientConfig(database, options?.databaseName);
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Invalid Trino connection configuration",
      };
    }

    const executionId = options?.executionId;
    const callerSignal = options?.signal;
    const abortController = new AbortController();
    let timedOut = false;

    const runningState: RunningTrinoQuery = {
      headers: config.headers,
      abortController,
      cancelledByCaller: false,
    };

    const onCallerAbort = () => {
      runningState.cancelledByCaller = true;
      abortController.abort();
    };
    if (callerSignal) {
      if (callerSignal.aborted) {
        return { success: false, error: "Query cancelled" };
      }
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const timeoutMs = config.requestTimeoutMs;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      abortController.abort();
    }, timeoutMs);

    if (executionId) {
      this.runningQueries.set(executionId, runningState);
    }

    const fetchFn = this.getFetch();
    const maxRows =
      typeof options?.maxRows === "number" &&
      Number.isFinite(options.maxRows) &&
      options.maxRows > 0
        ? Math.floor(options.maxRows)
        : undefined;

    let columns: TrinoColumn[] = [];
    const rows: Record<string, unknown>[] = [];
    let truncated = false;
    let currentNextUri: string | undefined;

    try {
      // Step 1: Submit the SQL statement
      const statementUrl = `${config.baseUrl}/v1/statement`;
      let response = await fetchFn(statementUrl, {
        method: "POST",
        headers: {
          ...config.headers,
          "Content-Type": "text/plain; charset=utf-8",
        },
        body: sql,
        signal: abortController.signal,
      });

      // Step 2: Poll nextUri until completion or maxRows reached
      for (;;) {
        if (!response.ok) {
          return {
            success: false,
            error: await formatHttpError(response),
          };
        }

        let payload: TrinoStatementResponse;
        try {
          payload = (await response.json()) as TrinoStatementResponse;
        } catch (error) {
          return {
            success: false,
            error: `Invalid JSON response from Trino: ${error instanceof Error ? error.message : String(error)}`,
          };
        }

        currentNextUri = payload.nextUri
          ? resolveNextUri(payload.nextUri, config.baseUrl)
          : undefined;
        runningState.nextUri = currentNextUri;

        if (payload.error) {
          return {
            success: false,
            error: formatTrinoError(payload.error),
          };
        }

        if (payload.columns && payload.columns.length > 0) {
          columns = payload.columns;
        }

        if (payload.data && payload.data.length > 0) {
          const effectiveColumns =
            columns.length > 0
              ? columns
              : payload.data[0].map((_, idx) => ({
                  name: `_col${idx}`,
                  type: "unknown",
                }));
          const batch = mapRowsToObjects(effectiveColumns, payload.data);

          if (maxRows !== undefined) {
            const remaining = maxRows - rows.length;
            if (batch.length > remaining) {
              const sliced = batch.slice(0, remaining);
              if (sliced.length > 0) {
                if (options?.onRows) {
                  options.onRows(sliced);
                }
                rows.push(...sliced);
              }
              truncated = true;
              if (currentNextUri) {
                await this.sendCancelDelete(currentNextUri, config.headers);
              }
              break;
            }
          }

          if (options?.onRows) {
            options.onRows(batch);
          }
          rows.push(...batch);

          if (maxRows !== undefined && rows.length >= maxRows) {
            if (currentNextUri) {
              truncated = true;
              await this.sendCancelDelete(currentNextUri, config.headers);
            }
            break;
          }
        }

        if (!currentNextUri) {
          break;
        }

        response = await fetchFn(currentNextUri, {
          method: "GET",
          headers: config.headers,
          signal: abortController.signal,
        });
      }

      const fields: QueryField[] = columns.map(col => ({
        name: col.name,
        type: col.type,
      }));

      return {
        success: true,
        data: rows,
        rowCount: rows.length,
        fields,
        ...(truncated ? { truncated: true } : {}),
      };
    } catch (error) {
      if (timedOut) {
        if (currentNextUri) {
          await this.sendCancelDelete(currentNextUri, config.headers);
        }
        return {
          success: false,
          error: `Trino query timed out after ${timeoutMs}ms`,
        };
      }
      if (
        runningState.cancelledByCaller ||
        callerSignal?.aborted ||
        (abortController.signal.aborted && isAbortError(error))
      ) {
        if (currentNextUri && !executionId) {
          // If cancelled via AbortSignal without cancelQuery(executionId), still
          // notify Trino coordinator to stop the running query.
          await this.sendCancelDelete(currentNextUri, config.headers);
        }
        return { success: false, error: "Query cancelled" };
      }
      if (currentNextUri) {
        await this.sendCancelDelete(currentNextUri, config.headers);
      }
      return {
        success: false,
        error: error instanceof Error ? error.message : "Trino query failed",
      };
    } finally {
      clearTimeout(timeoutTimer);
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
      if (executionId) {
        this.runningQueries.delete(executionId);
      }
    }
  }

  async cancelQuery(executionId: string): Promise<CancelResult> {
    const running = this.runningQueries.get(executionId);
    if (!running) {
      return { success: false, error: QUERY_NOT_FOUND };
    }

    try {
      running.cancelledByCaller = true;
      running.abortController.abort();

      if (running.nextUri) {
        await this.sendCancelDelete(running.nextUri, running.headers);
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

export const trinoEngine = new TrinoEngine();
