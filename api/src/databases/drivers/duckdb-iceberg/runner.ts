/**
 * Common runner interface and provider selector for DuckDB Iceberg query
 * execution (`DUCKDB_QUERY_PROVIDER=local` vs `DUCKDB_QUERY_PROVIDER=k8s`).
 */
import type {
  CancelResult,
  ConnectionTestResult,
  QueryField,
} from "../../query-types";
import type { DuckDBIcebergConnectionConfig } from "./config";
import { K8sDuckDBQueryRunner } from "./k8s-runner";
import { LocalDuckDBQueryRunner } from "./local-runner";

export type DuckDBQueryProviderKind = "local" | "k8s";

export interface DuckDBRunnerExecuteRequest {
  workspaceId: string;
  connectionId: string;
  config: DuckDBIcebergConnectionConfig;
  sql: string;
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

export function resolveDuckDBQueryProvider(): DuckDBQueryProviderKind {
  const isProd = process.env.NODE_ENV === "production";
  const raw = process.env.DUCKDB_QUERY_PROVIDER?.trim().toLowerCase();

  if (!raw) {
    return isProd ? "k8s" : "local";
  }
  if (raw === "k8s") {
    return "k8s";
  }
  if (raw === "local") {
    if (isProd) {
      throw new Error(
        "In-process DuckDB execution (DUCKDB_QUERY_PROVIDER=local) is disabled in production to protect API pods from tenant compute/memory load. Use DUCKDB_QUERY_PROVIDER=k8s (gVisor worker pods).",
      );
    }
    return "local";
  }
  throw new Error(
    `Invalid DUCKDB_QUERY_PROVIDER "${raw}" (expected "local" or "k8s")`,
  );
}

let cachedProviderKind: DuckDBQueryProviderKind | null = null;
let cachedRunner: DuckDBQueryRunner | null = null;

/**
 * Return the process-wide DuckDB query runner for the configured
 * `DUCKDB_QUERY_PROVIDER` (`local` by default, or `k8s` for in-cluster gVisor
 * worker pods). Re-instantiates automatically if `DUCKDB_QUERY_PROVIDER`
 * changes between calls (e.g. in tests).
 */
export function getDuckDBQueryRunner(): DuckDBQueryRunner {
  const kind = resolveDuckDBQueryProvider();
  if (cachedRunner && cachedProviderKind === kind) {
    return cachedRunner;
  }

  if (kind === "k8s") {
    cachedRunner = new K8sDuckDBQueryRunner();
  } else {
    cachedRunner = new LocalDuckDBQueryRunner();
  }
  cachedProviderKind = kind;
  return cachedRunner;
}

/** Test helper to clear the cached runner singleton. */
export function resetDuckDBQueryRunnerForTests(): void {
  cachedRunner = null;
  cachedProviderKind = null;
}
