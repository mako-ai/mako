/**
 * Common runner interface and process-wide accessor for DuckDB Iceberg query
 * execution.
 *
 * DuckDB queries never run in-process inside the API: every query goes over
 * HTTP to an isolated DuckDB worker (`deploy/duckdb/runner.mjs`) — either a
 * per-workspace Kubernetes gVisor pod (default) or a standalone worker URL
 * (`DUCKDB_WORKER_URL`) for local development.
 */
import type {
  CancelResult,
  ConnectionTestResult,
  QueryField,
} from "../../query-types";
import type { DuckDBIcebergConnectionConfig } from "./config";
import { K8sDuckDBQueryRunner } from "./k8s-runner";

export type DuckDBQueryProviderKind = "k8s";

export interface DuckDBRunnerExecuteRequest {
  workspaceId: string;
  connectionId: string;
  config: DuckDBIcebergConnectionConfig;
  sql: string;
  databaseName?: string;
  executionId?: string;
  maxRows?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DuckDBRunnerExecuteResult {
  success: boolean;
  data?: Record<string, unknown>[];
  fields?: QueryField[];
  rowCount?: number;
  truncated?: boolean;
  error?: string;
}

export interface DuckDBRunnerTestRequest {
  workspaceId: string;
  connectionId: string;
  config: DuckDBIcebergConnectionConfig;
  timeoutMs?: number;
}

export interface DuckDBQueryRunner {
  readonly provider: DuckDBQueryProviderKind;
  execute(
    request: DuckDBRunnerExecuteRequest,
  ): Promise<DuckDBRunnerExecuteResult>;
  cancel(executionId: string): Promise<CancelResult>;
  testConnection(
    request: DuckDBRunnerTestRequest,
  ): Promise<ConnectionTestResult>;
  closeWorkspace?(workspaceId: string): Promise<void>;
  closeAll?(): Promise<void>;
}

let cachedRunner: DuckDBQueryRunner | null = null;

/**
 * Return the process-wide DuckDB query runner (in-cluster gVisor worker pods,
 * or standalone `DUCKDB_WORKER_URL` for local dev).
 */
export function getDuckDBQueryRunner(): DuckDBQueryRunner {
  cachedRunner ??= new K8sDuckDBQueryRunner();
  return cachedRunner;
}

/** Test helper to clear the cached runner singleton. */
export function resetDuckDBQueryRunnerForTests(): void {
  cachedRunner = null;
}
