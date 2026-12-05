import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreV1Api, V1Pod } from "@kubernetes/client-node";
import { isSandboxGone } from "../../../apps/sandbox/provider";
import {
  boxContext,
  getConnectorSandboxProvider,
  sandboxBoxProvider,
} from "./box-provider";
import { connectorBoxProviderId } from "./config";
import {
  buildConnectorPodSpec,
  CONNECTOR_BOX_KIND_LABEL,
  CONNECTOR_BOX_LABEL_SELECTOR,
  CONNECTOR_BOX_LEASED_SELECTOR,
  CONNECTOR_BOX_POD_NAME_LABEL,
  connectorBoxAuthToken,
  connectorBoxImagePullSecrets,
  connectorBoxNamespace,
  connectorBoxNodeSelector,
  connectorBoxRuntimeClass,
  connectorPodName,
  K8sConnectorBoxProvider,
} from "./k8s-provider";

const ENV_KEYS = [
  "CONNECTOR_BOX_PROVIDER",
  "CONNECTOR_BOX_IMAGE",
  "CONNECTOR_BOX_NAMESPACE",
  "CONNECTOR_BOX_RUNTIME_CLASS",
  "CONNECTOR_BOX_NODE_SELECTOR",
  "CONNECTOR_BOX_IMAGE_PULL_SECRET",
  "CONNECTOR_BOX_PORT",
  "CONNECTOR_BOX_AUTH_SECRET",
  "CONNECTOR_BOX_CPU_REQUEST",
  "CONNECTOR_BOX_CPU_LIMIT",
  "CONNECTOR_BOX_MEMORY_REQUEST",
  "CONNECTOR_BOX_MEMORY_LIMIT",
  "CONNECTOR_BOX_EPHEMERAL_STORAGE_LIMIT",
  "CONNECTOR_BOX_EGRESS_BANDWIDTH",
  "CONNECTOR_BOX_INGRESS_BANDWIDTH",
  "CONNECTOR_BOX_READY_TIMEOUT_MS",
  "CONNECTOR_BOX_MAX_AGE_SECONDS",
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> =
  {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.CONNECTOR_BOX_IMAGE =
    "europe-west1-docker.pkg.dev/mako-ai-prod/mako/connector-box:abc1234";
  process.env.CONNECTOR_BOX_AUTH_SECRET = "default-test-secret";
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.restoreAllMocks();
});

function notFoundError(): Error & { code: number } {
  return Object.assign(new Error("Not found"), { code: 404 });
}

function alreadyExistsError(): Error & { code: number } {
  return Object.assign(new Error("Already exists"), { code: 409 });
}

function readyPod(
  name: string,
  overrides: Partial<{
    uid: string;
    ip: string;
    phase: string;
    ready: boolean;
    deletionTimestamp: Date;
    creationTimestamp: Date;
  }> = {},
): V1Pod {
  return {
    metadata: {
      name,
      namespace: "mako-connectors",
      uid: overrides.uid ?? "uid-pod-1",
      deletionTimestamp: overrides.deletionTimestamp,
      creationTimestamp:
        overrides.creationTimestamp ?? new Date("2026-12-05T10:00:00Z"),
    },
    status: {
      phase: overrides.phase ?? "Running",
      podIP: overrides.ip ?? "10.244.1.42",
      conditions: [
        { type: "Ready", status: overrides.ready === false ? "False" : "True" },
      ],
    },
  };
}

function mockCoreApi(
  overrides: Partial<Record<keyof CoreV1Api, unknown>> = {},
) {
  return {
    readNamespacedPod: vi.fn(),
    createNamespacedPod: vi.fn(),
    deleteNamespacedPod: vi.fn(),
    listNamespacedPod: vi.fn(),
    ...overrides,
  } as unknown as CoreV1Api & {
    readNamespacedPod: ReturnType<typeof vi.fn>;
    createNamespacedPod: ReturnType<typeof vi.fn>;
    deleteNamespacedPod: ReturnType<typeof vi.fn>;
    listNamespacedPod: ReturnType<typeof vi.fn>;
  };
}

describe("connector box provider selection", () => {
  it("defaults to e2b when CONNECTOR_BOX_PROVIDER is unset", () => {
    expect(connectorBoxProviderId()).toBe("e2b");
    expect(getConnectorSandboxProvider()).not.toBeInstanceOf(
      K8sConnectorBoxProvider,
    );
  });

  it("selects K8sConnectorBoxProvider when CONNECTOR_BOX_PROVIDER=k8s", () => {
    process.env.CONNECTOR_BOX_PROVIDER = "k8s";
    expect(connectorBoxProviderId()).toBe("k8s");
    const provider = getConnectorSandboxProvider();
    expect(provider).toBeInstanceOf(K8sConnectorBoxProvider);
    expect(provider.supportsRunUsers).toBe(false);
    expect(provider.scratch({ sessionKey: "connector-box:cbx_1" })).toBe(
      "/tmp/mako-scratch",
    );
  });

  it("sandboxBoxProvider snapshot returns null in k8s mode", async () => {
    process.env.CONNECTOR_BOX_PROVIDER = "k8s";
    const snap = await sandboxBoxProvider.snapshot({ boxId: "cbx_1" }, "s1");
    expect(snap).toBeNull();
  });
});

describe("buildConnectorPodSpec & env config", () => {
  it("builds a hardened gVisor Pod matching restricted PodSecurity and NetworkPolicy labels", () => {
    const pod = buildConnectorPodSpec("connector-box:cbx_abc123");

    expect(pod.metadata?.namespace).toBe("mako-connectors");
    expect(pod.metadata?.name).toMatch(/^cbox-cbx-abc123-[0-9a-f]{16}$/);
    expect(pod.metadata?.labels).toMatchObject({
      "app.kubernetes.io/name": CONNECTOR_BOX_POD_NAME_LABEL,
      "app.kubernetes.io/component": "connector-box",
      [CONNECTOR_BOX_KIND_LABEL]: "leased",
    });
    expect(pod.metadata?.annotations).toMatchObject({
      "mako.ai/session-key": "connector-box:cbx_abc123",
      "kubernetes.io/egress-bandwidth": "50M",
      "kubernetes.io/ingress-bandwidth": "100M",
    });

    // gVisor + bare-metal nodeSelector + GAR pull secret
    expect(pod.spec?.runtimeClassName).toBe("gvisor");
    expect(pod.spec?.nodeSelector).toEqual({
      gvisor: "true",
      "node-role.mako.ai/baremetal": "true",
    });
    expect(pod.spec?.imagePullSecrets).toEqual([{ name: "gcp-gar-pull" }]);
    expect(pod.spec?.automountServiceAccountToken).toBe(false);
    expect(pod.spec?.restartPolicy).toBe("Never");
    expect(pod.spec?.activeDeadlineSeconds).toBe(21_600);

    // Restricted PodSecurity
    expect(pod.spec?.securityContext).toEqual({
      runAsNonRoot: true,
      runAsUser: 1000,
      runAsGroup: 1000,
      fsGroup: 1000,
      seccompProfile: { type: "RuntimeDefault" },
    });

    const container = pod.spec?.containers?.[0];
    expect(container?.name).toBe("connector-box");
    expect(container?.image).toBe(process.env.CONNECTOR_BOX_IMAGE);
    expect(container?.ports).toEqual([{ name: "runner", containerPort: 8090 }]);
    expect(container?.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    expect(container?.volumeMounts).toEqual([
      { name: "home", mountPath: "/home/mako" },
      { name: "tmp", mountPath: "/tmp" },
    ]);
    expect(container?.readinessProbe?.httpGet).toEqual({
      path: "/health",
      port: "runner",
    });
    expect(container?.resources?.limits?.["ephemeral-storage"]).toBe("4Gi");
  });

  it("throws when CONNECTOR_BOX_AUTH_SECRET is unset (fail closed)", () => {
    delete process.env.CONNECTOR_BOX_AUTH_SECRET;
    expect(() => connectorBoxAuthToken("cbox-test")).toThrow(
      /CONNECTOR_BOX_AUTH_SECRET must be set/,
    );
    expect(() => buildConnectorPodSpec("connector-box:cbx_noauth")).toThrow(
      /CONNECTOR_BOX_AUTH_SECRET must be set/,
    );
  });

  it("respects env overrides for ephemeral-storage and Cilium bandwidth annotations", () => {
    process.env.CONNECTOR_BOX_EPHEMERAL_STORAGE_LIMIT = "8Gi";
    process.env.CONNECTOR_BOX_EGRESS_BANDWIDTH = "25M";
    process.env.CONNECTOR_BOX_INGRESS_BANDWIDTH = "50M";
    const pod = buildConnectorPodSpec("connector-sync:v2:ws_1");
    expect(pod.metadata?.labels?.[CONNECTOR_BOX_KIND_LABEL]).toBe("sync");
    expect(pod.metadata?.annotations?.["kubernetes.io/egress-bandwidth"]).toBe(
      "25M",
    );
    expect(pod.metadata?.annotations?.["kubernetes.io/ingress-bandwidth"]).toBe(
      "50M",
    );
    expect(
      pod.spec?.containers?.[0]?.resources?.limits?.["ephemeral-storage"],
    ).toBe("8Gi");
  });

  it("injects deterministic HMAC MAKO_BOX_TOKEN when CONNECTOR_BOX_AUTH_SECRET is set", () => {
    process.env.CONNECTOR_BOX_AUTH_SECRET = "super-secret-key";
    const name = connectorPodName("connector-box:cbx_token");
    const pod = buildConnectorPodSpec("connector-box:cbx_token", name);
    const tokenEnv = pod.spec?.containers?.[0]?.env?.find(
      e => e.name === "MAKO_BOX_TOKEN",
    );
    expect(tokenEnv?.value).toBe(connectorBoxAuthToken(name));
    expect(tokenEnv?.value).toMatch(/^[0-9a-f]{64}$/);
  });

  it("respects env overrides for namespace, runtimeClass, nodeSelector, and pull secrets", () => {
    process.env.CONNECTOR_BOX_NAMESPACE = "custom-ns";
    process.env.CONNECTOR_BOX_RUNTIME_CLASS = "none";
    process.env.CONNECTOR_BOX_NODE_SELECTOR = "pool=connectors,arch=amd64";
    process.env.CONNECTOR_BOX_IMAGE_PULL_SECRET = "none";

    expect(connectorBoxNamespace()).toBe("custom-ns");
    expect(connectorBoxRuntimeClass()).toBeUndefined();
    expect(connectorBoxNodeSelector()).toEqual({
      pool: "connectors",
      arch: "amd64",
    });
    expect(connectorBoxImagePullSecrets()).toBeUndefined();

    const pod = buildConnectorPodSpec("connector-box:cbx_override");
    expect(pod.metadata?.namespace).toBe("custom-ns");
    expect(pod.spec?.runtimeClassName).toBeUndefined();
    expect(pod.spec?.imagePullSecrets).toBeUndefined();
  });

  it("throws on malformed CONNECTOR_BOX_NODE_SELECTOR or missing CONNECTOR_BOX_IMAGE", () => {
    process.env.CONNECTOR_BOX_NODE_SELECTOR = "badentry";
    expect(() => connectorBoxNodeSelector()).toThrow(
      /Invalid CONNECTOR_BOX_NODE_SELECTOR/,
    );
    delete process.env.CONNECTOR_BOX_NODE_SELECTOR;
    delete process.env.CONNECTOR_BOX_IMAGE;
    expect(() => buildConnectorPodSpec("connector-box:cbx_noimg")).toThrow(
      /CONNECTOR_BOX_IMAGE must be set/,
    );
  });

  it("produces valid DNS-1123 pod names <= 63 chars for long/weird session keys", () => {
    const name = connectorPodName(
      "connector-sync:v2:WS_Very_Long_Workspace_Id_With_Caps_1234567890_abcdef",
    );
    expect(name.length).toBeLessThanOrEqual(63);
    expect(name).toMatch(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/);
    // Deterministic across replicas
    expect(name).toBe(
      connectorPodName(
        "connector-sync:v2:WS_Very_Long_Workspace_Id_With_Caps_1234567890_abcdef",
      ),
    );
  });
});

describe("K8sConnectorBoxProvider lifecycle, exec, files & reap", () => {
  it("lease() creates a pod and waits until Ready (including 409 race)", async () => {
    const box = { boxId: "cbx_lease1" };
    const podName = connectorPodName(boxContext(box).sessionKey);
    const core = mockCoreApi();
    core.readNamespacedPod
      .mockRejectedValueOnce(notFoundError()) // initial check
      .mockResolvedValueOnce(readyPod(podName, { ready: false })) // first poll
      .mockResolvedValueOnce(readyPod(podName, { ready: true })); // second poll
    core.createNamespacedPod.mockRejectedValueOnce(alreadyExistsError());

    const provider = new K8sConnectorBoxProvider({
      loadCoreApi: () => core,
      sleep: async () => undefined,
    });

    await provider.lease(box, {});
    expect(core.createNamespacedPod).toHaveBeenCalledTimes(1);
    expect(core.readNamespacedPod).toHaveBeenCalledTimes(3);
  });

  it("exec() invokes /exec over pod IP, supports hideCommand, and returns pod uid as sandboxId", async () => {
    process.env.CONNECTOR_BOX_AUTH_SECRET = "test-secret";
    const ctx = { sessionKey: "connector-box:cbx_exec1" };
    const podName = connectorPodName(ctx.sessionKey);
    const core = mockCoreApi();
    core.readNamespacedPod.mockResolvedValue(
      readyPod(podName, { uid: "uid-exec-99", ip: "10.244.2.15" }),
    );

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          exitCode: 0,
          stdout: "hello\n",
          stderr: "",
          timedOut: false,
          durationMs: 12,
          truncated: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const provider = new K8sConnectorBoxProvider({
      loadCoreApi: () => core,
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => undefined,
    });

    const result = await provider.exec(ctx, "echo hello", {
      cwd: "sub",
      timeoutMs: 5_000,
      hideCommand: true,
      env: { FOO: "bar" },
    });

    expect(result).toEqual({
      exitCode: 0,
      stdout: "hello\n",
      stderr: "",
      timedOut: false,
      durationMs: 12,
      truncated: false,
      sandboxId: "uid-exec-99",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://10.244.2.15:8090/exec");
    expect(init.headers.authorization).toBe(
      `Bearer ${connectorBoxAuthToken(podName)}`,
    );
    const body = JSON.parse(init.body as string);
    expect(body.cwd).toBe("/home/mako/sub");
    expect(body.command).toContain("eval");
    expect(body.env.FOO).toBe("bar");
    expect(body.env.MAKO_HIDDEN_COMMAND).toBe("echo hello");
  });

  it("throws isSandboxGone error when expectSandboxId does not match pod UID", async () => {
    const ctx = { sessionKey: "connector-box:cbx_pinned" };
    const podName = connectorPodName(ctx.sessionKey);
    const core = mockCoreApi();
    core.readNamespacedPod.mockResolvedValue(
      readyPod(podName, { uid: "uid-new-incarnation" }),
    );

    const provider = new K8sConnectorBoxProvider({
      loadCoreApi: () => core,
      sleep: async () => undefined,
    });

    let caught: unknown;
    try {
      await provider.exec(ctx, "true", { expectSandboxId: "uid-old" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(isSandboxGone(caught)).toBe(true);
  });

  it("writeFiles() batches files in one POST /files and readFile() streams GET /file", async () => {
    const ctx = { sessionKey: "connector-box:cbx_files" };
    const podName = connectorPodName(ctx.sessionKey);
    const core = mockCoreApi();
    core.readNamespacedPod.mockResolvedValue(
      readyPod(podName, { ip: "10.244.3.7" }),
    );

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, count: 2 }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
      );

    const provider = new K8sConnectorBoxProvider({
      loadCoreApi: () => core,
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => undefined,
    });

    await provider.writeFiles(ctx, [
      {
        path: "/tmp/mako-scratch/a.json",
        bytes: new TextEncoder().encode('{"a":1}'),
      },
      {
        path: "/tmp/mako-scratch/b.json",
        bytes: new TextEncoder().encode('{"b":2}'),
      },
    ]);

    const [writeUrl, writeInit] = fetchMock.mock.calls[0];
    expect(writeUrl).toBe("http://10.244.3.7:8090/files");
    const writeBody = JSON.parse(writeInit.body as string);
    expect(writeBody.files).toHaveLength(2);
    expect(
      Buffer.from(writeBody.files[0].dataBase64, "base64").toString("utf8"),
    ).toBe('{"a":1}');

    const bytes = await provider.readFile(ctx, "/tmp/mako-scratch/out.jsonl");
    expect([...bytes]).toEqual([1, 2, 3, 4]);
    const [readUrl] = fetchMock.mock.calls[1];
    expect(readUrl).toBe(
      "http://10.244.3.7:8090/file?path=%2Ftmp%2Fmako-scratch%2Fout.jsonl",
    );
  });

  it("ping() returns false without creating a pod when absent, and calls authenticated /ping when Ready", async () => {
    const box = { boxId: "cbx_ping" };
    const podName = connectorPodName(boxContext(box).sessionKey);
    const core = mockCoreApi();
    core.readNamespacedPod
      .mockRejectedValueOnce(notFoundError())
      .mockResolvedValueOnce(readyPod(podName, { ip: "10.244.4.9" }))
      .mockResolvedValueOnce(readyPod(podName, { ip: "10.244.4.9" }));

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
        }),
      );

    const provider = new K8sConnectorBoxProvider({
      loadCoreApi: () => core,
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(await provider.ping(box, 2_000)).toBe(false);
    expect(core.createNamespacedPod).not.toHaveBeenCalled();

    expect(await provider.ping(box, 2_000)).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://10.244.4.9:8090/ping",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          authorization: `Bearer ${connectorBoxAuthToken(podName)}`,
        }),
      }),
    );

    // 401 after auth secret rotation reports unhealthy so scheduler replaces pod.
    expect(await provider.ping(box, 2_000)).toBe(false);
  });

  it("refuses to recreate missing or terminal connector-box: pods outside lease/create", async () => {
    const ctx = { sessionKey: "connector-box:cbx_killed" };
    const core = mockCoreApi();
    core.readNamespacedPod.mockRejectedValue(notFoundError());

    const provider = new K8sConnectorBoxProvider({
      loadCoreApi: () => core,
      sleep: async () => undefined,
    });

    await expect(provider.exec(ctx, "echo hi")).rejects.toMatchObject({
      name: "SandboxNotFoundError",
    });
    expect(core.createNamespacedPod).not.toHaveBeenCalled();
  });

  it("deletes pod and throws SandboxNotFoundError on 401 auth mismatch or ready timeout", async () => {
    const ctx = { sessionKey: "connector-sync:v2:ws_rot" };
    const podName = connectorPodName(ctx.sessionKey);
    const core = mockCoreApi();
    core.readNamespacedPod.mockResolvedValue(
      readyPod(podName, { uid: "uid-stale-auth", ip: "10.244.5.10" }),
    );
    core.deleteNamespacedPod.mockResolvedValue({});

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
      }),
    );

    const provider = new K8sConnectorBoxProvider({
      loadCoreApi: () => core,
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => undefined,
    });

    await expect(provider.exec(ctx, "echo hi")).rejects.toMatchObject({
      name: "SandboxNotFoundError",
    });
    expect(core.deleteNamespacedPod).toHaveBeenCalledWith(
      expect.objectContaining({
        name: podName,
        body: { preconditions: { uid: "uid-stale-auth" } },
      }),
    );

    // Ready timeout deletes stuck Pending pod and throws SandboxNotFoundError.
    let fakeNow = 1_000;
    const coreTimeout = mockCoreApi();
    coreTimeout.readNamespacedPod.mockResolvedValue(
      readyPod(podName, { uid: "uid-stuck", phase: "Pending", ready: false }),
    );
    coreTimeout.deleteNamespacedPod.mockResolvedValue({});
    process.env.CONNECTOR_BOX_READY_TIMEOUT_MS = "1000";

    const timeoutProvider = new K8sConnectorBoxProvider({
      loadCoreApi: () => coreTimeout,
      now: () => fakeNow,
      sleep: async ms => {
        fakeNow += ms;
      },
    });

    await expect(timeoutProvider.exec(ctx, "echo hi")).rejects.toMatchObject({
      name: "SandboxNotFoundError",
    });
    expect(coreTimeout.deleteNamespacedPod).toHaveBeenCalledWith(
      expect.objectContaining({
        name: podName,
        body: { preconditions: { uid: "uid-stuck" } },
      }),
    );
  });

  it("maps mid-flight fetch failure to SandboxNotFoundError when pod disappears", async () => {
    const ctx = { sessionKey: "connector-sync:v2:ws_gone" };
    const podName = connectorPodName(ctx.sessionKey);
    const core = mockCoreApi();
    core.readNamespacedPod
      .mockResolvedValueOnce(
        readyPod(podName, { uid: "uid-live", ip: "10.244.6.2" }),
      )
      .mockRejectedValueOnce(notFoundError());

    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"));

    const provider = new K8sConnectorBoxProvider({
      loadCoreApi: () => core,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(provider.exec(ctx, "echo hi")).rejects.toMatchObject({
      name: "SandboxNotFoundError",
    });
  });

  it("proactively rotates near-deadline workspace sync pods before activeDeadlineSeconds", async () => {
    const nowMs = Date.parse("2026-12-05T12:00:00Z");
    const ctx = { sessionKey: "connector-sync:v2:ws_old" };
    const podName = connectorPodName(ctx.sessionKey);
    const core = mockCoreApi();
    core.readNamespacedPod
      .mockResolvedValueOnce(
        readyPod(podName, {
          uid: "uid-expiring",
          creationTimestamp: new Date("2026-12-05T06:20:00Z"), // 5h40m old (> 5h30m threshold)
        }),
      )
      .mockRejectedValueOnce(notFoundError()) // termination poll
      .mockResolvedValueOnce(
        readyPod(podName, {
          uid: "uid-fresh",
          creationTimestamp: new Date("2026-12-05T12:00:00Z"),
        }),
      );
    core.deleteNamespacedPod.mockResolvedValue({});
    core.createNamespacedPod.mockResolvedValue({});

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          exitCode: 0,
          stdout: "ok\n",
          stderr: "",
          timedOut: false,
          durationMs: 5,
          truncated: false,
        }),
        { status: 200 },
      ),
    );

    const provider = new K8sConnectorBoxProvider({
      loadCoreApi: () => core,
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
      sleep: async () => undefined,
    });

    const result = await provider.exec(ctx, "echo ok");
    expect(result.sandboxId).toBe("uid-fresh");
    expect(core.deleteNamespacedPod).toHaveBeenCalledTimes(1);
    expect(core.createNamespacedPod).toHaveBeenCalledTimes(1);
  });

  it("pause() and kill() delete the pod and ignore 404", async () => {
    const box = { boxId: "cbx_del" };
    const podName = connectorPodName(boxContext(box).sessionKey);
    const core = mockCoreApi();
    core.deleteNamespacedPod
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(notFoundError());

    const provider = new K8sConnectorBoxProvider({
      loadCoreApi: () => core,
    });

    await provider.pause(box);
    await provider.kill(box);
    expect(core.deleteNamespacedPod).toHaveBeenNthCalledWith(1, {
      name: podName,
      namespace: "mako-connectors",
      gracePeriodSeconds: 5,
    });
    expect(core.deleteNamespacedPod).toHaveBeenCalledTimes(2);
  });

  it("countRunning() counts only non-terminal pods and reapOrphanedPods() sweeps old/failed pods", async () => {
    const nowMs = Date.parse("2026-12-05T12:00:00Z");
    const core = mockCoreApi();
    const pods = [
      readyPod("cbox-fresh", {
        creationTimestamp: new Date("2026-12-05T11:50:00Z"),
      }),
      readyPod("cbox-old", {
        creationTimestamp: new Date("2026-12-05T05:00:00Z"), // 7h old
      }),
      readyPod("cbox-failed", {
        phase: "Failed",
        creationTimestamp: new Date("2026-12-05T11:55:00Z"),
      }),
      readyPod("cbox-terminating", {
        deletionTimestamp: new Date("2026-12-05T11:59:00Z"),
      }),
    ];
    core.listNamespacedPod.mockResolvedValue({ items: pods });
    core.deleteNamespacedPod.mockResolvedValue({});

    const provider = new K8sConnectorBoxProvider({
      loadCoreApi: () => core,
      now: () => nowMs,
    });

    expect(await provider.countRunning()).toBe(2);
    expect(core.listNamespacedPod).toHaveBeenCalledWith({
      namespace: "mako-connectors",
      labelSelector: CONNECTOR_BOX_LEASED_SELECTOR,
    });

    const reaped = await provider.reapOrphanedPods(6 * 60 * 60 * 1000);
    expect(core.listNamespacedPod).toHaveBeenLastCalledWith({
      namespace: "mako-connectors",
      labelSelector: CONNECTOR_BOX_LABEL_SELECTOR,
    });
    expect(reaped.deleted).toEqual(["cbox-old", "cbox-failed"]);
    expect(core.deleteNamespacedPod).toHaveBeenCalledTimes(2);
  });
});
