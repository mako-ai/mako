/**
 * In-process DuckDB Iceberg query runner (`DUCKDB_QUERY_PROVIDER=local`).
 *
 * Uses Mako's bundled `@duckdb/node-api` with strict per-query resource bounds
 * (`memory_limit`, `threads`, isolated `temp_directory`), loads `httpfs` and
 * `iceberg` extensions from `DUCKDB_EXTENSION_DIRECTORY` (with dev-only
 * auto-install fallback), runs Iceberg bootstrap SQL, and supports cancellation
 * via `connection.interrupt()`.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { duckdbExtensionDirectory } from "../../../apps/duckdb-extensions";
import {
  QUERY_NOT_FOUND,
  type CancelResult,
  type ConnectionTestResult,
} from "../../query-types";
import {
  buildBootstrapSql,
  DEFAULT_LOCAL_MEMORY_LIMIT_MB,
  DEFAULT_MAX_ROWS,
  DEFAULT_QUERY_TIMEOUT_MS,
  escapeDuckDBString,
  redactConfigSecrets,
} from "./config";
import type {
  DuckDBQueryRunner,
  DuckDBRunnerExecuteRequest,
  DuckDBRunnerExecuteResult,
  DuckDBRunnerTestRequest,
} from "./runner";

const REQUIRED_EXTENSIONS = ["httpfs", "iceberg"] as const;
const DEFAULT_LOCAL_THREADS = 2;
const TEST_CONNECTION_TIMEOUT_MS = 30_000;

function resolveLocalMemoryLimitMb(override?: number): number {
  if (override !== undefined) return override;
  const envVal = Number(process.env.DUCKDB_LOCAL_MEMORY_LIMIT_MB);
  if (Number.isFinite(envVal) && envVal >= 64) {
    return Math.floor(envVal);
  }
  return DEFAULT_LOCAL_MEMORY_LIMIT_MB;
}

function resolveLocalThreads(): number {
  const envVal = Number(process.env.DUCKDB_LOCAL_THREADS);
  if (Number.isInteger(envVal) && envVal >= 1 && envVal <= 16) {
    return envVal;
  }
  return DEFAULT_LOCAL_THREADS;
}

function allowDevAutoInstall(extensionDir: string | null): boolean {
  if (process.env.DUCKDB_ALLOW_AUTOINSTALL?.trim().toLowerCase() === "false") {
    return false;
  }
  if (process.env.DUCKDB_ALLOW_AUTOINSTALL?.trim().toLowerCase() === "true") {
    return true;
  }
  // When an explicit baked extension directory is set in production, never download.
  if (extensionDir && process.env.NODE_ENV === "production") {
    return false;
  }
  return process.env.NODE_ENV !== "production";
}

async function loadExtensions(connection: DuckDBConnection): Promise<void> {
  const extDir = duckdbExtensionDirectory();
  await connection.run("SET autoinstall_known_extensions = false");
  await connection.run("SET autoload_known_extensions = false");
  if (extDir) {
    await connection.run(
      `SET extension_directory = ${escapeDuckDBString(extDir)}`,
    );
  }

  for (const name of REQUIRED_EXTENSIONS) {
    try {
      await connection.run(`LOAD ${name}`);
    } catch (loadError) {
      if (!allowDevAutoInstall(extDir)) {
        const where = extDir ?? "DuckDB's default ~/.duckdb/extensions";
        throw new Error(
          `DuckDB extension "${name}" is not installed in ${where}. ` +
            `Cause: ${loadError instanceof Error ? loadError.message : String(loadError)}`,
          { cause: loadError },
        );
      }
      await connection.run(`INSTALL ${name}`);
      await connection.run(`LOAD ${name}`);
    }
  }
}

export interface LocalDuckDBRunnerOptions {
  /**
   * Skip loading `httpfs`/`iceberg` extensions and Iceberg bootstrap SQL.
   * Used only by unit tests that run pure in-memory SQL against `@duckdb/node-api`.
   */
  skipBootstrapForTests?: boolean;
}

export class LocalDuckDBQueryRunner implements DuckDBQueryRunner {
  readonly provider = "local" as const;

  private readonly activeQueries = new Map<string, { interrupt: () => void }>();
  private readonly skipBootstrapForTests: boolean;

  constructor(options: LocalDuckDBRunnerOptions = {}) {
    this.skipBootstrapForTests = options.skipBootstrapForTests === true;
  }

  async execute(
    request: DuckDBRunnerExecuteRequest,
  ): Promise<DuckDBRunnerExecuteResult> {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "In-process DuckDB execution is disabled in production. Use DUCKDB_QUERY_PROVIDER=k8s (gVisor worker pods).",
      );
    }

    if (request.signal?.aborted) {
      return { success: false, error: "Query cancelled" };
    }

    const maxRows =
      request.maxRows && request.maxRows > 0
        ? Math.floor(request.maxRows)
        : DEFAULT_MAX_ROWS;
    const timeoutMs =
      request.timeoutMs && request.timeoutMs > 0
        ? Math.floor(request.timeoutMs)
        : DEFAULT_QUERY_TIMEOUT_MS;
    const memoryLimitMb = resolveLocalMemoryLimitMb(
      request.config.memoryLimitMb,
    );
    const threads = resolveLocalThreads();

    const queryKey = request.executionId || `local-${randomUUID()}`;
    const tempDir = path.join(os.tmpdir(), "mako-duckdb", randomUUID());

    let instance: DuckDBInstance | null = null;
    let connection: DuckDBConnection | null = null;
    let timedOut = false;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const interrupt = () => {
      try {
        connection?.interrupt();
      } catch {
        // Ignore if connection is already closed.
      }
    };

    const onAbort = () => {
      cancelled = true;
      interrupt();
    };

    try {
      await mkdir(tempDir, { recursive: true });

      instance = await DuckDBInstance.create(":memory:", {
        memory_limit: `${memoryLimitMb}MB`,
        threads: String(threads),
        temp_directory: tempDir,
      });
      connection = await instance.connect();

      if (request.executionId) {
        this.activeQueries.set(request.executionId, {
          interrupt: () => {
            cancelled = true;
            interrupt();
          },
        });
      }

      request.signal?.addEventListener("abort", onAbort, { once: true });

      timer = setTimeout(() => {
        timedOut = true;
        interrupt();
      }, timeoutMs);
      timer.unref?.();

      if (!this.skipBootstrapForTests) {
        await loadExtensions(connection);
        const bootstrapStatements = buildBootstrapSql(request.config);
        for (const stmt of bootstrapStatements) {
          await connection.run(stmt);
        }
      }

      const reader = await connection.streamAndReadUntil(
        request.sql,
        maxRows + 1,
      );
      const names = reader.columnNames();
      const types = reader.columnTypes();
      const rawRows = reader.getRowObjectsJson() as Record<string, unknown>[];
      const truncated = rawRows.length > maxRows;
      const rows = truncated ? rawRows.slice(0, maxRows) : rawRows;

      return {
        success: true,
        data: rows,
        fields: names.map((name, i) => ({
          name,
          type: String(types[i]),
        })),
        rowCount: rows.length,
        truncated,
      };
    } catch (error) {
      if (timedOut) {
        return {
          success: false,
          error: `DuckDB query timed out after ${Math.round(timeoutMs / 1000)}s`,
        };
      }
      if (cancelled || request.signal?.aborted) {
        return {
          success: false,
          error: "Query cancelled",
        };
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: redactConfigSecrets(rawMessage, request.config),
      };
    } finally {
      if (timer) clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      if (request.executionId) {
        this.activeQueries.delete(request.executionId);
      } else {
        this.activeQueries.delete(queryKey);
      }
      try {
        connection?.closeSync();
      } catch {
        // Ignore close errors.
      }
      try {
        instance?.closeSync();
      } catch {
        // Ignore close errors.
      }
      await rm(tempDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  async cancel(executionId: string): Promise<CancelResult> {
    const active = this.activeQueries.get(executionId);
    if (!active) {
      return { success: false, error: QUERY_NOT_FOUND };
    }
    active.interrupt();
    return { success: true };
  }

  async testConnection(
    request: DuckDBRunnerTestRequest,
  ): Promise<ConnectionTestResult> {
    const result = await this.execute({
      workspaceId: request.workspaceId,
      connectionId: request.connectionId,
      config: request.config,
      sql: "SELECT 1 AS ok",
      maxRows: 1,
      timeoutMs: request.timeoutMs ?? TEST_CONNECTION_TIMEOUT_MS,
    });
    return result.success
      ? { success: true }
      : { success: false, error: result.error || "Connection test failed" };
  }

  async closeAll(): Promise<void> {
    for (const active of this.activeQueries.values()) {
      active.interrupt();
    }
    this.activeQueries.clear();
  }
}
