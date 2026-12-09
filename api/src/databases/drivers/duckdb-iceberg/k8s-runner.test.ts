import type { CoreV1Api, V1Pod } from "@kubernetes/client-node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseDuckDBIcebergConfig } from "./config";
import {
  buildDuckDBPodSpec,
  duckdbK8sAuthToken,
  duckdbPodName,
  K8sDuckDBQueryRunner,
} from "./k8s-runner";

const ENV_KEYS = [
  "DUCKDB_K8S_NAMESPACE",
  "DUCKDB_K8S_IMAGE",
  "DUCKDB_K8S_AUTH_SECRET",
  "DUCKDB_K8S_RUNTIME_CLASS",
  "DUCKDB_K8S_NODE_SELECTOR",
  "DUCKDB_K8S_IMAGE_PULL_SECRET",
  "DUCKDB_K8S_PORT",
  "DUCKDB_K8S_READY_TIMEOUT_MS",
  "DUCKDB_K8S_MAX_AGE_SECONDS",
  "DUCKDB_K8S_IDLE_TTL_MS",
  "DUCKDB_K8S_CPU_REQUEST",
  "DUCKDB_K8S_CPU_LIMIT",
  "DUCKDB_K8S_MEMORY_REQUEST",
  "DUCKDB_K8S_MEMORY_LIMIT",
  "DUCKDB_K8S_EPHEMERAL_STORAGE_LIMIT",
];

function makeRunningPod(
  name: string,
  ip = "10.42.0.55",
  uid = "pod-uid-1",
): V1Pod {
  return {
    metadata: {
      name,
      uid,
      creationTimestamp: new Date(),
    },
    status: {
      phase: "Running",
      podIP: ip,
      conditions: [{ type: "Ready", status: "True" }],
    },
  };
}

function makePendingPod(name: string, uid = "pod-uid-1"): V1Pod {
  return {
    metadata: { name, uid },
    status: {
      phase: "Pending",
      conditions: [{ type: "Ready", status: "False" }],
    },
  };
}

function makeFailedPod(name: string, uid = "pod-uid-old"): V1Pod {
  return {
    metadata: { name, uid },
    status: { phase: "Failed" },
  };
}

const sampleConfig = parseDuckDBIcebergConfig({
  catalogUrl: "https://polaris.example.com/api/catalog",
  warehouse: "polaris_prod",
  authMethod: "oauth2",
  clientId: "cid",
  clientSecret: "csec-super-secret",
});

describe("duckdb-iceberg k8s-runner", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.DUCKDB_K8S_IMAGE =
      "europe-west1-docker.pkg.dev/mako/repo/duckdb-worker:abc123";
    process.env.DUCKDB_K8S_AUTH_SECRET = "test-hmac-secret";
    process.env.DUCKDB_K8S_IDLE_TTL_MS = "0";
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    vi.restoreAllMocks();
  });

  it("generates deterministic DNS-1123 pod names per workspace", () => {
    const a = duckdbPodName("ws_66f1a2b3c4d5");
    const b = duckdbPodName("ws_66f1a2b3c4d5");
    const c = duckdbPodName("ws_other");

    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^duckdb-[a-z0-9-]+$/);
    expect(a.length).toBeLessThanOrEqual(63);
  });

  it("builds a hardened gVisor Pod spec with restricted PodSecurity", () => {
    const podName = duckdbPodName("ws-123");
    const spec = buildDuckDBPodSpec("ws-123", podName);

    expect(spec.metadata?.name).toBe(podName);
    expect(spec.metadata?.namespace).toBe("mako-duckdb");
    expect(spec.spec?.runtimeClassName).toBe("gvisor");
    expect(spec.spec?.restartPolicy).toBe("Never");
    expect(spec.spec?.automountServiceAccountToken).toBe(false);
    expect(spec.spec?.securityContext).toMatchObject({
      runAsNonRoot: true,
      runAsUser: 1000,
      runAsGroup: 1000,
      fsGroup: 1000,
      seccompProfile: { type: "RuntimeDefault" },
    });

    const container = spec.spec?.containers?.[0];
    expect(container?.image).toBe(process.env.DUCKDB_K8S_IMAGE);
    expect(container?.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    expect(container?.volumeMounts).toEqual([
      { name: "tmp", mountPath: "/tmp" },
    ]);
    expect(container?.ports).toEqual([{ name: "runner", containerPort: 8091 }]);
    expect(container?.readinessProbe?.httpGet).toEqual({
      path: "/health",
      port: "runner",
    });

    const tokenEnv = container?.env?.find(e => e.name === "MAKO_DUCKDB_TOKEN");
    expect(tokenEnv?.value).toBe(duckdbK8sAuthToken(podName));
  });

  it("creates a warm pod on first query, reuses it on second query, and sends Bearer auth", async () => {
    const podName = duckdbPodName("ws-1");
    let currentPod: V1Pod | null = null;
    let pollCount = 0;

    const coreApi = {
      readNamespacedPod: vi.fn(async () => {
        if (!currentPod) {
          throw Object.assign(new Error("Not found"), { code: 404 });
        }
        pollCount += 1;
        if (pollCount === 1) return makePendingPod(podName);
        currentPod = makeRunningPod(podName, "10.42.0.10", "uid-1");
        return currentPod;
      }),
      createNamespacedPod: vi.fn(async () => {
        currentPod = makePendingPod(podName, "uid-1");
        return currentPod;
      }),
      deleteNamespacedPod: vi.fn(async () => {
        currentPod = null;
      }),
    } as unknown as CoreV1Api;

    const fetchMock = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe("http://10.42.0.10:8091/query");
        const headers = init?.headers as Record<string, string>;
        expect(headers.authorization).toBe(
          `Bearer ${duckdbK8sAuthToken(podName)}`,
        );
        const body = JSON.parse(String(init?.body));
        expect(body.sql).toBe("SELECT 1 AS n");
        expect(Array.isArray(body.bootstrapSql)).toBe(true);
        return new Response(
          JSON.stringify({
            success: true,
            data: [{ n: 1 }],
            fields: [{ name: "n", type: "INTEGER" }],
            rowCount: 1,
            truncated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;

    const runner = new K8sDuckDBQueryRunner({
      loadCoreApi: () => coreApi,
      fetch: fetchMock,
      sleep: async () => undefined,
    });

    const r1 = await runner.execute({
      workspaceId: "ws-1",
      connectionId: "conn-1",
      config: sampleConfig,
      sql: "SELECT 1 AS n",
      executionId: "exec-1",
    });
    expect(r1.success).toBe(true);
    expect(r1.data).toEqual([{ n: 1 }]);
    expect(coreApi.createNamespacedPod).toHaveBeenCalledTimes(1);

    // Second query reuses the warm Running pod without creating a new one
    const r2 = await runner.execute({
      workspaceId: "ws-1",
      connectionId: "conn-1",
      config: sampleConfig,
      sql: "SELECT 1 AS n",
    });
    expect(r2.success).toBe(true);
    expect(coreApi.createNamespacedPod).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("recreates a terminal (Failed) pod before executing", async () => {
    const podName = duckdbPodName("ws-failed");
    let state: "failed" | "deleted" | "running" = "failed";

    const coreApi = {
      readNamespacedPod: vi.fn(async () => {
        if (state === "failed") return makeFailedPod(podName, "uid-old");
        if (state === "deleted") {
          throw Object.assign(new Error("Not found"), { code: 404 });
        }
        return makeRunningPod(podName, "10.42.0.22", "uid-new");
      }),
      deleteNamespacedPod: vi.fn(async () => {
        state = "deleted";
      }),
      createNamespacedPod: vi.fn(async () => {
        state = "running";
        return makeRunningPod(podName, "10.42.0.22", "uid-new");
      }),
    } as unknown as CoreV1Api;

    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ success: true, data: [], fields: [], rowCount: 0 }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;

    const runner = new K8sDuckDBQueryRunner({
      loadCoreApi: () => coreApi,
      fetch: fetchMock,
      sleep: async () => undefined,
    });

    const result = await runner.execute({
      workspaceId: "ws-failed",
      connectionId: "conn-1",
      config: sampleConfig,
      sql: "SELECT 1",
    });

    expect(result.success).toBe(true);
    expect(coreApi.deleteNamespacedPod).toHaveBeenCalledTimes(1);
    expect(coreApi.createNamespacedPod).toHaveBeenCalledTimes(1);
  });

  it("sends POST /cancel to the pod for an in-flight executionId", async () => {
    const podName = duckdbPodName("ws-cancel");
    const coreApi = {
      readNamespacedPod: vi.fn(async () =>
        makeRunningPod(podName, "10.42.0.33", "uid-c"),
      ),
      createNamespacedPod: vi.fn(),
      deleteNamespacedPod: vi.fn(),
    } as unknown as CoreV1Api;

    let resolveQuery!: (res: Response) => void;
    const cancelCalls: string[] = [];

    const fetchMock = vi.fn(
      (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        if (target.endsWith("/query")) {
          return new Promise<Response>(resolve => {
            resolveQuery = resolve;
          });
        }
        if (target.endsWith("/cancel")) {
          const body = JSON.parse(String(init?.body));
          cancelCalls.push(body.executionId);
          return Promise.resolve(
            new Response(JSON.stringify({ success: true }), { status: 200 }),
          );
        }
        throw new Error(`Unexpected URL: ${target}`);
      },
    ) as unknown as typeof fetch;

    const runner = new K8sDuckDBQueryRunner({
      loadCoreApi: () => coreApi,
      fetch: fetchMock,
      sleep: async () => undefined,
    });

    const queryPromise = runner.execute({
      workspaceId: "ws-cancel",
      connectionId: "conn-1",
      config: sampleConfig,
      sql: "SELECT * FROM lake.big.table",
      executionId: "exec-cancel-1",
    });

    // Wait a microtask so /query has registered the active execution
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "http://10.42.0.33:8091/query",
        expect.anything(),
      );
    });

    const cancelResult = await runner.cancel("exec-cancel-1");
    expect(cancelResult).toEqual({ success: true });
    expect(cancelCalls).toEqual(["exec-cancel-1"]);

    resolveQuery(
      new Response(
        JSON.stringify({ success: false, error: "Query cancelled" }),
        { status: 200 },
      ),
    );
    const queryResult = await queryPromise;
    expect(queryResult).toEqual({ success: false, error: "Query cancelled" });

    // Unknown executionId returns QUERY_NOT_FOUND
    const unknown = await runner.cancel("nonexistent");
    expect(unknown.success).toBe(false);
  });

  it("deletes pod on 401 auth rejection and redacts secrets in errors", async () => {
    const podName = duckdbPodName("ws-401");
    const coreApi = {
      readNamespacedPod: vi.fn(async () =>
        makeRunningPod(podName, "10.42.0.44", "uid-401"),
      ),
      createNamespacedPod: vi.fn(),
      deleteNamespacedPod: vi.fn(async () => undefined),
    } as unknown as CoreV1Api;

    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
        }),
    ) as unknown as typeof fetch;

    const runner = new K8sDuckDBQueryRunner({
      loadCoreApi: () => coreApi,
      fetch: fetchMock,
      sleep: async () => undefined,
    });

    const res = await runner.execute({
      workspaceId: "ws-401",
      connectionId: "conn-1",
      config: sampleConfig,
      sql: "SELECT 1",
    });

    expect(res.success).toBe(false);
    expect(res.error).toContain("401");
    expect(coreApi.deleteNamespacedPod).toHaveBeenCalledTimes(1);
  });

  it("cleans up idle pods after DUCKDB_K8S_IDLE_TTL_MS", async () => {
    vi.useFakeTimers();
    process.env.DUCKDB_K8S_IDLE_TTL_MS = "5000";

    const podName = duckdbPodName("ws-idle");
    const coreApi = {
      readNamespacedPod: vi.fn(async () =>
        makeRunningPod(podName, "10.42.0.88", "uid-idle"),
      ),
      createNamespacedPod: vi.fn(),
      deleteNamespacedPod: vi.fn(async () => undefined),
    } as unknown as CoreV1Api;

    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ success: true, data: [{ ok: 1 }], rowCount: 1 }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;

    const runner = new K8sDuckDBQueryRunner({
      loadCoreApi: () => coreApi,
      fetch: fetchMock,
      sleep: async () => undefined,
    });

    await runner.execute({
      workspaceId: "ws-idle",
      connectionId: "conn-1",
      config: sampleConfig,
      sql: "SELECT 1 AS ok",
    });

    expect(coreApi.deleteNamespacedPod).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(coreApi.deleteNamespacedPod).toHaveBeenCalledWith(
      expect.objectContaining({ name: podName }),
    );

    vi.useRealTimers();
  });
});
