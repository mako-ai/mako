/**
 * In-cluster Kubernetes gVisor DuckDB worker pod runner (`DUCKDB_QUERY_PROVIDER=k8s`).
 *
 * Mirrors `api/src/connectors/workspace/boxes/k8s-provider.ts`:
 * - One warm Pod per workspace in `ns/mako-duckdb` (`DUCKDB_K8S_NAMESPACE`)
 * - `runtimeClassName: gvisor`, `restricted` PodSecurity (`runAsNonRoot: true`,
 *   `runAsUser: 1000`, `readOnlyRootFilesystem: true`, `drop: ["ALL"]`,
 *   `RuntimeDefault` seccomp, `automountServiceAccountToken: false`)
 * - Writable `/tmp` emptyDir for DuckDB spilling
 * - Strict CPU, memory, and ephemeral-storage limits
 * - Idle TTL cleanup + `activeDeadlineSeconds` safety net
 * - Authenticated internal HTTP (`POST /query`, `POST /cancel`, `GET /health`)
 *   using a deterministic per-pod HMAC-SHA256 bearer token
 */
import { createHash, createHmac } from "node:crypto";
import {
  CoreV1Api,
  KubeConfig,
  type V1LocalObjectReference,
  type V1Pod,
} from "@kubernetes/client-node";
import { Agent, fetch as undiciFetch } from "undici";
import { loggers } from "../../../logging";
import {
  QUERY_NOT_FOUND,
  type CancelResult,
  type ConnectionTestResult,
} from "../../query-types";
import {
  buildBootstrapSql,
  DEFAULT_K8S_MEMORY_LIMIT_MB,
  DEFAULT_MAX_ROWS,
  DEFAULT_QUERY_TIMEOUT_MS,
  redactConfigSecrets,
} from "./config";
import type {
  DuckDBQueryRunner,
  DuckDBRunnerExecuteRequest,
  DuckDBRunnerExecuteResult,
  DuckDBRunnerTestRequest,
} from "./runner";

const logger = loggers.db("duckdb-k8s");

export const DUCKDB_POD_NAME_LABEL = "mako-duckdb-worker";
export const DUCKDB_POD_COMPONENT_LABEL = "duckdb-worker";
export const DUCKDB_POD_LABEL_SELECTOR = `app.kubernetes.io/name=${DUCKDB_POD_NAME_LABEL}`;

const DEFAULT_NAMESPACE = "mako-duckdb";
const DEFAULT_RUNTIME_CLASS = "gvisor";
const DEFAULT_NODE_SELECTOR: Readonly<Record<string, string>> = {
  gvisor: "true",
  "node-role.mako.ai/baremetal": "true",
};
const DEFAULT_IMAGE_PULL_SECRET = "gcp-gar-pull";
const DEFAULT_PORT = 8091;
const DEFAULT_READY_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_AGE_SECONDS = 6 * 60 * 60; // 6h activeDeadlineSeconds safety net
const PROACTIVE_REFRESH_MARGIN_SECONDS = 30 * 60; // Rotate warm pods 30m before deadline
const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000; // 15m idle cleanup
const POD_POLL_INTERVAL_MS = 500;
const TEST_CONNECTION_TIMEOUT_MS = 30_000;

let cachedLongPollAgent: Agent | null = null;

function longPollAgent(): Agent {
  cachedLongPollAgent ??= new Agent({
    headersTimeout: 0,
    bodyTimeout: 0,
    connectTimeout: 10_000,
  });
  return cachedLongPollAgent;
}

const defaultPodFetch: typeof fetch = (input, init) =>
  undiciFetch(input as Parameters<typeof undiciFetch>[0], {
    ...(init as Parameters<typeof undiciFetch>[1]),
    dispatcher: longPollAgent(),
  }) as unknown as Promise<Response>;

// ── Env configuration (read at call time) ────────────────────────────────────

export function duckdbK8sNamespace(): string {
  return process.env.DUCKDB_K8S_NAMESPACE?.trim() || DEFAULT_NAMESPACE;
}

export function duckdbK8sRuntimeClass(): string | undefined {
  const raw = process.env.DUCKDB_K8S_RUNTIME_CLASS;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
    return trimmed;
  }
  return DEFAULT_RUNTIME_CLASS;
}

export function duckdbK8sNodeSelector(): Record<string, string> | undefined {
  const raw = process.env.DUCKDB_K8S_NODE_SELECTOR;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
    const entries = trimmed
      .split(",")
      .map(pair => pair.trim())
      .filter(Boolean)
      .map(pair => {
        const eq = pair.indexOf("=");
        if (eq <= 0 || eq === pair.length - 1) {
          throw new Error(
            `Invalid DUCKDB_K8S_NODE_SELECTOR entry "${pair}" (expected key=value)`,
          );
        }
        return [pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()] as const;
      });
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }
  return { ...DEFAULT_NODE_SELECTOR };
}

export function duckdbK8sImagePullSecrets():
  V1LocalObjectReference[] | undefined {
  const raw = process.env.DUCKDB_K8S_IMAGE_PULL_SECRET;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
    const names = trimmed
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
    return names.length > 0 ? names.map(name => ({ name })) : undefined;
  }
  return [{ name: DEFAULT_IMAGE_PULL_SECRET }];
}

export function duckdbK8sImage(): string | undefined {
  return process.env.DUCKDB_K8S_IMAGE?.trim() || undefined;
}

export function duckdbK8sPort(): number {
  const raw = Number(process.env.DUCKDB_K8S_PORT || DEFAULT_PORT);
  return Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : DEFAULT_PORT;
}

export function duckdbK8sReadyTimeoutMs(): number {
  const raw = Number(
    process.env.DUCKDB_K8S_READY_TIMEOUT_MS || DEFAULT_READY_TIMEOUT_MS,
  );
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_READY_TIMEOUT_MS;
}

export function duckdbK8sMaxAgeSeconds(): number {
  const raw = Number(
    process.env.DUCKDB_K8S_MAX_AGE_SECONDS || DEFAULT_MAX_AGE_SECONDS,
  );
  return Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : DEFAULT_MAX_AGE_SECONDS;
}

export function duckdbK8sIdleTtlMs(): number {
  const raw = Number(process.env.DUCKDB_K8S_IDLE_TTL_MS ?? DEFAULT_IDLE_TTL_MS);
  return Number.isFinite(raw) && raw >= 0
    ? Math.floor(raw)
    : DEFAULT_IDLE_TTL_MS;
}

export function duckdbK8sMemoryLimitMb(): number {
  const raw = Number(
    process.env.DUCKDB_K8S_DUCKDB_MEMORY_LIMIT_MB ||
      DEFAULT_K8S_MEMORY_LIMIT_MB,
  );
  return Number.isFinite(raw) && raw >= 64
    ? Math.floor(raw)
    : DEFAULT_K8S_MEMORY_LIMIT_MB;
}

export function duckdbK8sAuthToken(podName: string): string {
  const secret = process.env.DUCKDB_K8S_AUTH_SECRET?.trim();
  if (!secret) {
    throw new Error(
      "DUCKDB_K8S_AUTH_SECRET must be set when DUCKDB_QUERY_PROVIDER=k8s",
    );
  }
  return createHmac("sha256", secret).update(podName).digest("hex");
}

function workspaceHash(workspaceId: string): string {
  return createHash("sha256").update(workspaceId).digest("hex").slice(0, 16);
}

/** Deterministic DNS-1123 pod name per workspace so any API replica can reuse it. */
export function duckdbPodName(workspaceId: string): string {
  const hash = workspaceHash(workspaceId);
  const slug = workspaceId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
  return slug ? `duckdb-${slug}-${hash}` : `duckdb-${hash}`;
}

/** Build the hardened gVisor Pod spec for a workspace's DuckDB worker. */
export function buildDuckDBPodSpec(
  workspaceId: string,
  podName: string = duckdbPodName(workspaceId),
): V1Pod {
  const image = duckdbK8sImage();
  if (!image) {
    throw new Error(
      "DUCKDB_K8S_IMAGE must be set when DUCKDB_QUERY_PROVIDER=k8s",
    );
  }
  const port = duckdbK8sPort();
  const runtimeClassName = duckdbK8sRuntimeClass();
  const nodeSelector = duckdbK8sNodeSelector();
  const pullSecrets = duckdbK8sImagePullSecrets();
  const authToken = duckdbK8sAuthToken(podName);
  const idleTtlMs = duckdbK8sIdleTtlMs();
  const duckdbMemMb = duckdbK8sMemoryLimitMb();

  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: podName,
      namespace: duckdbK8sNamespace(),
      labels: {
        "app.kubernetes.io/name": DUCKDB_POD_NAME_LABEL,
        "app.kubernetes.io/component": DUCKDB_POD_COMPONENT_LABEL,
        "mako.ai/workspace-hash": workspaceHash(workspaceId),
      },
      annotations: {
        "mako.ai/workspace-id": workspaceId,
      },
    },
    spec: {
      restartPolicy: "Never",
      activeDeadlineSeconds: duckdbK8sMaxAgeSeconds(),
      ...(runtimeClassName ? { runtimeClassName } : {}),
      ...(nodeSelector ? { nodeSelector } : {}),
      ...(pullSecrets ? { imagePullSecrets: pullSecrets } : {}),
      automountServiceAccountToken: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "duckdb-worker",
          image,
          imagePullPolicy: "IfNotPresent",
          ports: [{ name: "runner", containerPort: port }],
          env: [
            { name: "DUCKDB_WORKER_PORT", value: String(port) },
            { name: "MAKO_DUCKDB_TOKEN", value: authToken },
            {
              name: "DUCKDB_EXTENSION_DIRECTORY",
              value: "/opt/duckdb/extensions",
            },
            { name: "DUCKDB_MEMORY_LIMIT_MB", value: String(duckdbMemMb) },
            {
              name: "DUCKDB_THREADS",
              value: process.env.DUCKDB_K8S_DUCKDB_THREADS?.trim() || "2",
            },
            ...(idleTtlMs > 0
              ? [{ name: "DUCKDB_IDLE_TTL_MS", value: String(idleTtlMs) }]
              : []),
          ],
          resources: {
            requests: {
              cpu: process.env.DUCKDB_K8S_CPU_REQUEST?.trim() || "500m",
              memory: process.env.DUCKDB_K8S_MEMORY_REQUEST?.trim() || "512Mi",
            },
            limits: {
              cpu: process.env.DUCKDB_K8S_CPU_LIMIT?.trim() || "2",
              memory: process.env.DUCKDB_K8S_MEMORY_LIMIT?.trim() || "3Gi",
              "ephemeral-storage":
                process.env.DUCKDB_K8S_EPHEMERAL_STORAGE_LIMIT?.trim() || "4Gi",
            },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] },
          },
          volumeMounts: [{ name: "tmp", mountPath: "/tmp" }],
          readinessProbe: {
            httpGet: { path: "/health", port: "runner" },
            initialDelaySeconds: 1,
            periodSeconds: 1,
          },
          livenessProbe: {
            httpGet: { path: "/health", port: "runner" },
            initialDelaySeconds: 10,
            periodSeconds: 15,
          },
        },
      ],
      volumes: [
        {
          name: "tmp",
          emptyDir: {
            sizeLimit: process.env.DUCKDB_K8S_TMP_SIZE_LIMIT?.trim() || "4Gi",
          },
        },
      ],
    },
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function statusCode(error: unknown): number | undefined {
  const err = error as {
    code?: number;
    statusCode?: number;
    response?: { statusCode?: number };
  } | null;
  return err?.code ?? err?.statusCode ?? err?.response?.statusCode;
}

function isNotFound(error: unknown): boolean {
  return statusCode(error) === 404;
}

function isAlreadyExists(error: unknown): boolean {
  return statusCode(error) === 409;
}

function podIPOf(pod: V1Pod): string | undefined {
  if (pod.metadata?.deletionTimestamp) return undefined;
  if (pod.status?.phase !== "Running") return undefined;
  const ready = pod.status?.conditions?.find(c => c.type === "Ready");
  if (ready?.status !== "True") return undefined;
  return pod.status?.podIP || undefined;
}

function podIsTerminal(pod: V1Pod): boolean {
  return (
    Boolean(pod.metadata?.deletionTimestamp) ||
    pod.status?.phase === "Succeeded" ||
    pod.status?.phase === "Failed"
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function loadInClusterCoreApi(): CoreV1Api {
  const kc = new KubeConfig();
  kc.loadFromCluster();
  return kc.makeApiClient(CoreV1Api);
}

interface ReadyPod {
  podName: string;
  podIP: string;
  uid: string;
}

interface ActiveExecution {
  workspaceId: string;
  baseUrl: string;
  authToken?: string;
}

interface WorkerTarget {
  baseUrl: string;
  authToken?: string;
  pod: ReadyPod | null;
}

/**
 * Optional standalone worker URL (e.g. `http://127.0.0.1:8091` running
 * `node deploy/duckdb/runner.mjs`) for local development without Kubernetes.
 * Ignored in production so production always uses per-workspace gVisor pods.
 */
function resolveStandaloneWorkerUrl(): string | undefined {
  if (process.env.NODE_ENV === "production") return undefined;
  const raw = process.env.DUCKDB_WORKER_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : undefined;
}

export interface K8sDuckDBRunnerDeps {
  loadCoreApi?: () => CoreV1Api;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

// ── Runner implementation ────────────────────────────────────────────────────

export class K8sDuckDBQueryRunner implements DuckDBQueryRunner {
  readonly provider = "k8s" as const;

  private coreApi: CoreV1Api | null = null;
  private readonly loadCoreApi: () => CoreV1Api;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  private readonly activeExecutions = new Map<string, ActiveExecution>();
  private readonly inFlightByWorkspace = new Map<string, number>();
  private readonly idleTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  constructor(deps: K8sDuckDBRunnerDeps = {}) {
    this.loadCoreApi = deps.loadCoreApi ?? loadInClusterCoreApi;
    this.fetchImpl = deps.fetch ?? defaultPodFetch;
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? Date.now;
  }

  private core(): CoreV1Api {
    this.coreApi ??= this.loadCoreApi();
    return this.coreApi;
  }

  private headersFor(podName: string, extra?: Record<string, string>) {
    const token = duckdbK8sAuthToken(podName);
    return {
      authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  private async readPod(podName: string): Promise<V1Pod | null> {
    try {
      return await this.core().readNamespacedPod({
        name: podName,
        namespace: duckdbK8sNamespace(),
      });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  private async deletePod(podName: string, uid?: string): Promise<void> {
    try {
      await this.core().deleteNamespacedPod({
        name: podName,
        namespace: duckdbK8sNamespace(),
        gracePeriodSeconds: 5,
        ...(uid ? { body: { preconditions: { uid } } } : {}),
      });
    } catch (error) {
      const code = statusCode(error);
      if (code === 404 || code === 409 || code === 412) return;
      throw error;
    }
  }

  private isNearDeadline(pod: V1Pod): boolean {
    const createdAt = pod.metadata?.creationTimestamp
      ? new Date(pod.metadata.creationTimestamp).getTime()
      : 0;
    if (!createdAt) return false;
    const maxAgeSec = duckdbK8sMaxAgeSeconds();
    if (maxAgeSec <= PROACTIVE_REFRESH_MARGIN_SECONDS) return false;
    const refreshThresholdMs =
      (maxAgeSec - PROACTIVE_REFRESH_MARGIN_SECONDS) * 1000;
    return this.now() - createdAt >= refreshThresholdMs;
  }

  private async waitForPodReady(
    podName: string,
    timeoutMs: number,
  ): Promise<ReadyPod> {
    const deadline = this.now() + timeoutMs;
    let lastUid: string | undefined;
    while (this.now() < deadline) {
      const pod = await this.readPod(podName);
      if (!pod) {
        throw new Error(`DuckDB worker pod ${podName} disappeared`);
      }
      lastUid = pod.metadata?.uid || lastUid;
      const podIP = podIPOf(pod);
      if (podIP) {
        return {
          podName,
          podIP,
          uid: pod.metadata?.uid || podName,
        };
      }
      if (podIsTerminal(pod)) {
        throw new Error(
          `DuckDB worker pod ${podName} entered terminal state (${pod.status?.phase || "terminating"})`,
        );
      }
      await this.sleep(POD_POLL_INTERVAL_MS);
    }
    await this.deletePod(podName, lastUid).catch(() => undefined);
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for DuckDB worker pod ${podName} to become Ready`,
    );
  }

  async ensurePod(workspaceId: string): Promise<ReadyPod> {
    const podName = duckdbPodName(workspaceId);
    const namespace = duckdbK8sNamespace();
    const existing = await this.readPod(podName);

    if (existing) {
      const existingIP = podIPOf(existing);
      if (existingIP) {
        if (this.isNearDeadline(existing)) {
          await this.deletePod(podName, existing.metadata?.uid);
          const waitEnd = this.now() + 15_000;
          while (this.now() < waitEnd) {
            if (!(await this.readPod(podName))) break;
            await this.sleep(POD_POLL_INTERVAL_MS);
          }
        } else {
          return {
            podName,
            podIP: existingIP,
            uid: existing.metadata?.uid || podName,
          };
        }
      } else if (!podIsTerminal(existing)) {
        return this.waitForPodReady(podName, duckdbK8sReadyTimeoutMs());
      } else {
        await this.deletePod(podName, existing.metadata?.uid);
        const waitEnd = this.now() + 15_000;
        while (this.now() < waitEnd) {
          if (!(await this.readPod(podName))) break;
          await this.sleep(POD_POLL_INTERVAL_MS);
        }
      }
    }

    const body = buildDuckDBPodSpec(workspaceId, podName);
    try {
      await this.core().createNamespacedPod({ namespace, body });
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }

    return this.waitForPodReady(podName, duckdbK8sReadyTimeoutMs());
  }

  private clearIdleTimer(workspaceId: string): void {
    const existing = this.idleTimers.get(workspaceId);
    if (existing) {
      clearTimeout(existing);
      this.idleTimers.delete(workspaceId);
    }
  }

  private scheduleIdleCleanup(workspaceId: string): void {
    this.clearIdleTimer(workspaceId);
    const ttlMs = duckdbK8sIdleTtlMs();
    if (ttlMs <= 0) return;

    const timer = setTimeout(() => {
      this.idleTimers.delete(workspaceId);
      if ((this.inFlightByWorkspace.get(workspaceId) ?? 0) > 0) {
        return;
      }
      this.closeWorkspace(workspaceId).catch(error => {
        logger.warn("Failed to clean up idle DuckDB worker pod", {
          workspaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, ttlMs);
    timer.unref?.();
    this.idleTimers.set(workspaceId, timer);
  }

  private async resolveTarget(workspaceId: string): Promise<WorkerTarget> {
    const standaloneUrl = resolveStandaloneWorkerUrl();
    if (standaloneUrl) {
      return {
        baseUrl: standaloneUrl,
        authToken: process.env.DUCKDB_WORKER_AUTH_TOKEN?.trim() || undefined,
        pod: null,
      };
    }
    const pod = await this.ensurePod(workspaceId);
    const port = duckdbK8sPort();
    return {
      baseUrl: `http://${pod.podIP}:${port}`,
      authToken: duckdbK8sAuthToken(pod.podName),
      pod,
    };
  }

  private targetHeaders(
    authToken: string | undefined,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    return authToken
      ? { authorization: `Bearer ${authToken}`, ...extra }
      : { ...extra };
  }

  async execute(
    request: DuckDBRunnerExecuteRequest,
  ): Promise<DuckDBRunnerExecuteResult> {
    if (request.signal?.aborted) {
      return { success: false, error: "Query cancelled" };
    }

    const { workspaceId } = request;
    this.clearIdleTimer(workspaceId);
    this.inFlightByWorkspace.set(
      workspaceId,
      (this.inFlightByWorkspace.get(workspaceId) ?? 0) + 1,
    );

    const maxRows =
      request.maxRows && request.maxRows > 0
        ? Math.floor(request.maxRows)
        : DEFAULT_MAX_ROWS;
    const timeoutMs =
      request.timeoutMs && request.timeoutMs > 0
        ? Math.floor(request.timeoutMs)
        : DEFAULT_QUERY_TIMEOUT_MS;
    const memoryLimitMb =
      request.config.memoryLimitMb ?? duckdbK8sMemoryLimitMb();

    const onAbort = () => {
      if (request.executionId) {
        this.cancel(request.executionId).catch(() => undefined);
      }
    };

    try {
      const target = await this.resolveTarget(workspaceId);

      if (request.executionId) {
        this.activeExecutions.set(request.executionId, {
          workspaceId,
          baseUrl: target.baseUrl,
          authToken: target.authToken,
        });
      }

      request.signal?.addEventListener("abort", onAbort, { once: true });

      const bootstrapSql = buildBootstrapSql(request.config);
      const httpSignal = request.signal
        ? AbortSignal.any([
            request.signal,
            AbortSignal.timeout(timeoutMs + 15_000),
          ])
        : AbortSignal.timeout(timeoutMs + 15_000);

      const response = await this.fetchImpl(`${target.baseUrl}/query`, {
        method: "POST",
        headers: this.targetHeaders(target.authToken, {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          executionId: request.executionId,
          bootstrapSql,
          sql: request.sql,
          maxRows,
          timeoutMs,
          memoryLimitMb,
        }),
        signal: httpSignal,
      });

      if (response.status === 401) {
        if (target.pod) {
          await this.deletePod(target.pod.podName, target.pod.uid).catch(
            () => undefined,
          );
          return {
            success: false,
            error: `DuckDB worker pod ${target.pod.podName} rejected auth token (401); deleted for recreation`,
          };
        }
        return {
          success: false,
          error: "DuckDB worker rejected auth token (401)",
        };
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        return {
          success: false,
          error: redactConfigSecrets(
            `DuckDB worker query failed (${response.status}): ${detail.slice(0, 500)}`,
            request.config,
          ),
        };
      }

      const payload = (await response.json()) as DuckDBRunnerExecuteResult;
      if (!payload.success && payload.error) {
        return {
          ...payload,
          error: redactConfigSecrets(payload.error, request.config),
        };
      }
      return payload;
    } catch (error) {
      if (request.signal?.aborted) {
        return { success: false, error: "Query cancelled" };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: redactConfigSecrets(message, request.config),
      };
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
      if (request.executionId) {
        this.activeExecutions.delete(request.executionId);
      }
      const remaining = (this.inFlightByWorkspace.get(workspaceId) ?? 1) - 1;
      if (remaining <= 0) {
        this.inFlightByWorkspace.delete(workspaceId);
        this.scheduleIdleCleanup(workspaceId);
      } else {
        this.inFlightByWorkspace.set(workspaceId, remaining);
      }
    }
  }

  async cancel(executionId: string): Promise<CancelResult> {
    const active = this.activeExecutions.get(executionId);
    if (!active) {
      return { success: false, error: QUERY_NOT_FOUND };
    }
    try {
      const response = await this.fetchImpl(`${active.baseUrl}/cancel`, {
        method: "POST",
        headers: this.targetHeaders(active.authToken, {
          "content-type": "application/json",
        }),
        body: JSON.stringify({ executionId }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        return {
          success: false,
          error: `Cancel request failed (${response.status})`,
        };
      }
      return (await response.json()) as CancelResult;
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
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

  async closeWorkspace(workspaceId: string): Promise<void> {
    this.clearIdleTimer(workspaceId);
    const podName = duckdbPodName(workspaceId);
    await this.deletePod(podName);
  }

  async closeAll(): Promise<void> {
    const workspaces = new Set<string>([
      ...this.idleTimers.keys(),
      ...this.inFlightByWorkspace.keys(),
    ]);
    for (const ws of workspaces) {
      this.clearIdleTimer(ws);
    }
    this.activeExecutions.clear();
    await Promise.all(
      Array.from(workspaces).map(ws =>
        this.deletePod(duckdbPodName(ws)).catch(() => undefined),
      ),
    );
  }
}
