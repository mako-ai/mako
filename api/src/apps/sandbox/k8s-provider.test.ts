import type {
  CoreV1Api,
  V1PersistentVolumeClaim,
  V1Pod,
} from "@kubernetes/client-node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppsSandboxPreviewRouter } from "../../routes/apps-sandbox-preview";
import { boxIdleConfig, sweepIdleBoxes } from "../box-idle.service";
import { launcherSource } from "../dev-server/launcher";
import {
  APPS_SANDBOX_POD_NAME_LABEL,
  K8S_SANDBOX_ROOT,
  K8sAppsSandboxProvider,
  appsSandboxAuthToken,
  buildSandboxPodSpec,
  buildSandboxPvcSpec,
  mintSandboxPreviewToken,
  sandboxPodName,
  sandboxPvcName,
  verifySandboxPreviewToken,
} from "./k8s-provider";
import { getSandboxProvider, isSandboxGone } from "./provider";

function notFoundError(): Error & { code: number } {
  return Object.assign(new Error("Not Found"), { code: 404 });
}

interface MockCluster {
  pods: Map<string, V1Pod>;
  pvcs: Map<string, V1PersistentVolumeClaim>;
  coreApi: CoreV1Api;
  createPodCalls: number;
  deletePodCalls: number;
  createPvcCalls: number;
  deletePvcCalls: number;
}

function createMockCluster(opts?: { now?: () => number }): MockCluster {
  const pods = new Map<string, V1Pod>();
  const pvcs = new Map<string, V1PersistentVolumeClaim>();
  let uidSeq = 1;
  let ipOctet = 10;

  const state: MockCluster = {
    pods,
    pvcs,
    createPodCalls: 0,
    deletePodCalls: 0,
    createPvcCalls: 0,
    deletePvcCalls: 0,
    coreApi: null as unknown as CoreV1Api,
  };

  state.coreApi = {
    readNamespacedPod: vi.fn(async ({ name }: { name: string }) => {
      const pod = pods.get(name);
      if (!pod) throw notFoundError();
      return pod;
    }),
    createNamespacedPod: vi.fn(async ({ body }: { body: V1Pod }) => {
      state.createPodCalls += 1;
      const name = body.metadata?.name ?? "pod";
      const created: V1Pod = {
        ...body,
        metadata: {
          ...body.metadata,
          uid: `uid-${uidSeq++}`,
          creationTimestamp: new Date(opts?.now?.() ?? Date.now()),
        },
        status: {
          phase: "Running",
          podIP: `10.244.0.${ipOctet++}`,
          startTime: new Date(opts?.now?.() ?? Date.now()),
          conditions: [{ type: "Ready", status: "True" }],
        },
      };
      pods.set(name, created);
      return created;
    }),
    deleteNamespacedPod: vi.fn(async ({ name }: { name: string }) => {
      state.deletePodCalls += 1;
      if (!pods.has(name)) throw notFoundError();
      pods.delete(name);
      return {};
    }),
    listNamespacedPod: vi.fn(async () => ({
      items: [...pods.values()],
    })),
    readNamespacedPersistentVolumeClaim: vi.fn(
      async ({ name }: { name: string }) => {
        const pvc = pvcs.get(name);
        if (!pvc) throw notFoundError();
        return pvc;
      },
    ),
    createNamespacedPersistentVolumeClaim: vi.fn(
      async ({ body }: { body: V1PersistentVolumeClaim }) => {
        state.createPvcCalls += 1;
        const name = body.metadata?.name ?? "pvc";
        const created: V1PersistentVolumeClaim = {
          ...body,
          metadata: {
            ...body.metadata,
            uid: `pvc-uid-${uidSeq++}`,
            creationTimestamp: new Date(opts?.now?.() ?? Date.now()),
          },
          status: { phase: "Bound" },
        };
        pvcs.set(name, created);
        return created;
      },
    ),
    deleteNamespacedPersistentVolumeClaim: vi.fn(
      async ({ name }: { name: string }) => {
        state.deletePvcCalls += 1;
        if (!pvcs.has(name)) throw notFoundError();
        pvcs.delete(name);
        return {};
      },
    ),
    patchNamespacedPersistentVolumeClaim: vi.fn(async () => ({})),
    listNamespacedPersistentVolumeClaim: vi.fn(async () => ({
      items: [...pvcs.values()],
    })),
  } as unknown as CoreV1Api;

  return state;
}

const ENV_KEYS = [
  "APPS_SANDBOX_PROVIDER",
  "APPS_SANDBOX_NAMESPACE",
  "APPS_SANDBOX_RUNTIME_CLASS",
  "APPS_SANDBOX_NODE_SELECTOR",
  "APPS_SANDBOX_IMAGE_PULL_SECRET",
  "APPS_SANDBOX_IMAGE",
  "APPS_SANDBOX_PORT",
  "APPS_SANDBOX_AUTH_SECRET",
  "APPS_SANDBOX_STORAGE_CLASS",
  "APPS_SANDBOX_PVC_SIZE",
  "APPS_SANDBOX_PVC_TTL_DAYS",
  "APPS_SANDBOX_PREVIEW_BASE_URL",
  "APPS_SANDBOX_EGRESS_BANDWIDTH",
  "APPS_SANDBOX_INGRESS_BANDWIDTH",
  "APPS_SANDBOX_MAX_AGE_SECONDS",
] as const;

describe("K8sAppsSandboxProvider", () => {
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.APPS_SANDBOX_IMAGE =
      "europe-west1-docker.pkg.dev/mako-ai-prod/mako/apps-sandbox:abc1234";
    process.env.APPS_SANDBOX_AUTH_SECRET = "test-sandbox-hmac-secret";
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("dispatches APPS_SANDBOX_PROVIDER with e2b as default", () => {
    delete process.env.APPS_SANDBOX_PROVIDER;
    expect(getSandboxProvider().id).toBe("e2b");

    process.env.APPS_SANDBOX_PROVIDER = "local";
    expect(getSandboxProvider().id).toBe("local");

    process.env.APPS_SANDBOX_PROVIDER = "k8s";
    expect(getSandboxProvider().id).toBe("k8s");
  });

  it("builds deterministic DNS-1123 pod & PVC names", () => {
    const key = "65f1a2b3c4d5e6f7a8b9c0d1:user_12345";
    const podName = sandboxPodName(key);
    const pvcName = sandboxPvcName(key);
    expect(podName).toMatch(/^sbox-[a-z0-9-]+-[a-f0-9]{16}$/);
    expect(pvcName).toMatch(/^sbox-pvc-[a-z0-9-]+-[a-f0-9]{16}$/);
    expect(podName.length).toBeLessThanOrEqual(63);
    expect(pvcName.length).toBeLessThanOrEqual(63);
    expect(sandboxPodName(key)).toBe(podName);
    expect(sandboxPvcName(key)).toBe(pvcName);
  });

  it("builds a hardened gVisor Pod spec & OpenEBS ZFS PVC spec", () => {
    const key = "65f1a2b3c4d5e6f7a8b9c0d1:usr-abc";
    const pvc = buildSandboxPvcSpec(key);
    expect(pvc.metadata?.namespace).toBe("mako-sandboxes");
    expect(pvc.metadata?.labels?.["app.kubernetes.io/name"]).toBe(
      APPS_SANDBOX_POD_NAME_LABEL,
    );
    expect(pvc.spec?.storageClassName).toBe("openebs-zfs-pg");
    expect(pvc.spec?.accessModes).toEqual(["ReadWriteOnce"]);
    expect(pvc.spec?.resources?.requests?.storage).toBe("2Gi");

    const pod = buildSandboxPodSpec(key);
    expect(pod.metadata?.namespace).toBe("mako-sandboxes");
    expect(pod.metadata?.annotations?.["kubernetes.io/egress-bandwidth"]).toBe(
      "50M",
    );
    expect(pod.metadata?.annotations?.["kubernetes.io/ingress-bandwidth"]).toBe(
      "100M",
    );
    expect(pod.spec?.runtimeClassName).toBe("gvisor");
    expect(pod.spec?.nodeSelector).toEqual({
      gvisor: "true",
      "node-role.mako.ai/baremetal": "true",
    });
    expect(pod.spec?.imagePullSecrets).toEqual([{ name: "gcp-gar-pull" }]);
    expect(pod.spec?.automountServiceAccountToken).toBe(false);
    expect(pod.spec?.activeDeadlineSeconds).toBe(21600);
    expect(pod.spec?.securityContext).toEqual({
      runAsNonRoot: true,
      runAsUser: 1000,
      runAsGroup: 1000,
      fsGroup: 1000,
      seccompProfile: { type: "RuntimeDefault" },
    });

    const container = pod.spec?.containers?.[0];
    expect(container?.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    expect(container?.resources?.limits).toEqual({
      cpu: "2",
      memory: "2Gi",
      "ephemeral-storage": "4Gi",
    });
    expect(container?.ports).toEqual([
      { name: "runner", containerPort: 8090 },
      { name: "preview", containerPort: 5173 },
    ]);
    expect(container?.volumeMounts).toEqual([
      { name: "workspace", mountPath: K8S_SANDBOX_ROOT },
      { name: "tmp", mountPath: "/tmp" },
      { name: "home", mountPath: "/home/mako" },
    ]);
    expect(pod.spec?.volumes).toEqual([
      {
        name: "workspace",
        persistentVolumeClaim: { claimName: sandboxPvcName(key) },
      },
      { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
      { name: "home", emptyDir: { sizeLimit: "1Gi" } },
    ]);

    // APPS_SANDBOX_RUNTIME_CLASS=none and APPS_SANDBOX_NODE_SELECTOR=none omit them (dev clusters).
    process.env.APPS_SANDBOX_RUNTIME_CLASS = "none";
    process.env.APPS_SANDBOX_NODE_SELECTOR = "none";
    const devPod = buildSandboxPodSpec(key);
    expect(devPod.spec?.runtimeClassName).toBeUndefined();
    expect(devPod.spec?.nodeSelector).toBeUndefined();
  });

  it("fails closed when APPS_SANDBOX_AUTH_SECRET is missing", () => {
    delete process.env.APPS_SANDBOX_AUTH_SECRET;
    expect(() => appsSandboxAuthToken("sbox-test")).toThrow(
      /APPS_SANDBOX_AUTH_SECRET/,
    );
  });

  it("supports persistent ZFS PVC resume across pause() and kill() cleanup", async () => {
    const cluster = createMockCluster();
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          exitCode: 0,
          stdout: "ok\n",
          stderr: "",
          timedOut: false,
          durationMs: 12,
          truncated: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const provider = new K8sAppsSandboxProvider({
      loadCoreApi: () => cluster.coreApi,
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => undefined,
    });

    const ctx = { sessionKey: "65f1a2b3c4d5e6f7a8b9c0d1:usr-resume" };
    const podName = sandboxPodName(ctx.sessionKey);
    const pvcName = sandboxPvcName(ctx.sessionKey);

    expect(await provider.hasSession(ctx)).toBe(false);
    expect(await provider.isRunning(ctx)).toBe(false);
    expect(await provider.runState(ctx)).toBe("not-running");

    // 1. First exec creates PVC + Pod.
    const r1 = await provider.exec(ctx, "echo ok");
    expect(r1.exitCode).toBe(0);
    expect(r1.sandboxId).toBe("uid-2"); // pvc-uid-1, pod uid-2
    expect(cluster.createPvcCalls).toBe(1);
    expect(cluster.createPodCalls).toBe(1);
    expect(cluster.pvcs.has(pvcName)).toBe(true);
    expect(cluster.pods.has(podName)).toBe(true);
    expect(await provider.hasSession(ctx)).toBe(true);
    expect(await provider.isRunning(ctx)).toBe(true);
    expect(await provider.runState(ctx)).toBe("running");

    // Verify HMAC Bearer token was sent.
    const firstCallInit = (
      fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    )[1];
    expect(
      (firstCallInit.headers as Record<string, string>).authorization,
    ).toBe(`Bearer ${appsSandboxAuthToken(podName)}`);

    // 2. pause() deletes ONLY the Pod, preserving the ZFS PVC!
    expect(await provider.pause(ctx.sessionKey)).toBe(true);
    expect(cluster.pods.has(podName)).toBe(false);
    expect(cluster.pvcs.has(pvcName)).toBe(true);
    expect(cluster.deletePvcCalls).toBe(0);
    expect(await provider.hasSession(ctx)).toBe(true);
    expect(await provider.isRunning(ctx)).toBe(false);
    expect(await provider.runState(ctx)).toBe("not-running");
    // Second pause is idempotent (404-safe).
    expect(await provider.pause(ctx.sessionKey)).toBe(false);

    // 3. Resume: next exec reuses existing PVC and spawns a fresh Pod!
    const r2 = await provider.exec(ctx, "ls /workspace");
    expect(r2.exitCode).toBe(0);
    expect(r2.sandboxId).toBe("uid-3");
    expect(cluster.createPvcCalls).toBe(1); // Reused existing ZFS PVC!
    expect(cluster.createPodCalls).toBe(2);
    expect(cluster.pods.has(podName)).toBe(true);
    expect(cluster.pvcs.has(pvcName)).toBe(true);

    // 4. kill() / destroySession() deletes BOTH Pod and PVC (404-safe).
    await provider.destroySession(ctx.sessionKey);
    expect(cluster.pods.has(podName)).toBe(false);
    expect(cluster.pvcs.has(pvcName)).toBe(false);
    expect(await provider.hasSession(ctx)).toBe(false);

    // Second kill is 404-safe.
    await expect(provider.kill(ctx.sessionKey)).resolves.toBeUndefined();
  });

  it("translates 401 auth mismatch into SandboxNotFoundError and deletes pod", async () => {
    const cluster = createMockCluster();
    const fetchMock = vi.fn(
      async () => new Response("Unauthorized", { status: 401 }),
    );
    const provider = new K8sAppsSandboxProvider({
      loadCoreApi: () => cluster.coreApi,
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => undefined,
    });

    const ctx = { sessionKey: "65f1a2b3c4d5e6f7a8b9c0d1:usr-auth" };
    await expect(provider.exec(ctx, "whoami")).rejects.toSatisfy(
      (err: unknown) => isSandboxGone(err),
    );
    expect(cluster.pods.has(sandboxPodName(ctx.sessionKey))).toBe(false);
    // PVC must still be preserved when pod is deleted on 401.
    expect(cluster.pvcs.has(sandboxPvcName(ctx.sessionKey))).toBe(true);
  });

  it("garbage-collects only unattached PVCs older than TTL", async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const cluster = createMockCluster({ now: () => nowMs });

    // 1. Old unattached PVC (20 days old) -> should be deleted
    cluster.pvcs.set("sbox-pvc-old-unattached", {
      metadata: {
        name: "sbox-pvc-old-unattached",
        creationTimestamp: new Date(nowMs - 20 * dayMs),
      },
    });
    // 2. Old ATTACHED PVC (25 days old, mounted by running pod) -> kept
    cluster.pvcs.set("sbox-pvc-old-attached", {
      metadata: {
        name: "sbox-pvc-old-attached",
        creationTimestamp: new Date(nowMs - 25 * dayMs),
      },
    });
    cluster.pods.set("sbox-active", {
      metadata: { name: "sbox-active" },
      spec: {
        containers: [],
        volumes: [
          {
            name: "workspace",
            persistentVolumeClaim: { claimName: "sbox-pvc-old-attached" },
          },
        ],
      },
      status: { phase: "Running" },
    });
    // 3. Recent unattached PVC (5 days old) -> kept
    cluster.pvcs.set("sbox-pvc-recent", {
      metadata: {
        name: "sbox-pvc-recent",
        creationTimestamp: new Date(nowMs - 5 * dayMs),
      },
    });

    const provider = new K8sAppsSandboxProvider({
      loadCoreApi: () => cluster.coreApi,
      now: () => nowMs,
    });

    const dry = await provider.gcIdlePvcs({ dryRun: true });
    expect(dry.deleted).toEqual(["sbox-pvc-old-unattached"]);
    expect(cluster.pvcs.has("sbox-pvc-old-unattached")).toBe(true);

    const res = await provider.gcIdlePvcs();
    expect(res.scanned).toBe(3);
    expect(res.deleted).toEqual(["sbox-pvc-old-unattached"]);
    expect(res.kept).toEqual(["sbox-pvc-old-attached", "sbox-pvc-recent"]);
    expect(res.errors).toEqual([]);
    expect(cluster.pvcs.has("sbox-pvc-old-unattached")).toBe(false);
    expect(cluster.pvcs.has("sbox-pvc-old-attached")).toBe(true);
    expect(cluster.pvcs.has("sbox-pvc-recent")).toBe(true);
  });

  it("resolves direct internal pod host and stateless HMAC preview proxy URL", async () => {
    const nowMs = Date.UTC(2026, 11, 5, 18, 0, 0);
    const cluster = createMockCluster({ now: () => nowMs });
    const provider = new K8sAppsSandboxProvider({
      loadCoreApi: () => cluster.coreApi,
      now: () => nowMs,
    });
    const ctx = { sessionKey: "65f1a2b3c4d5e6f7a8b9c0d1:usr-preview" };

    // Paused / absent -> peek returns null without creating a pod.
    expect(await provider.peekPublicUrlForPort(ctx, 5173)).toBeNull();
    expect(cluster.createPodCalls).toBe(0);

    // Without APPS_SANDBOX_PREVIEW_BASE_URL -> direct http://<pod-ip>:5173
    const directUrl = await provider.publicUrlForPort(ctx, 5173);
    expect(directUrl).toBe("http://10.244.0.10:5173");
    expect(await provider.peekHost(ctx, 5173)).toBe("http://10.244.0.10:5173");

    // With APPS_SANDBOX_PREVIEW_BASE_URL -> stateless HMAC-signed proxy URL
    process.env.APPS_SANDBOX_PREVIEW_BASE_URL = "https://app.mako.ai/";
    const proxyUrl = await provider.publicUrlForPort(ctx, 5173);
    expect(proxyUrl).toMatch(
      /^https:\/\/app\.mako\.ai\/api\/apps-sandbox-preview\/k8sp\./,
    );
    const token = proxyUrl
      .replace("https://app.mako.ai/api/apps-sandbox-preview/", "")
      .replace(/\/$/, "");
    const verified = verifySandboxPreviewToken(token, nowMs + 1000);
    expect(verified).toEqual({
      v: 1,
      sk: ctx.sessionKey,
      port: 5173,
      exp: nowMs + 7 * 60 * 60 * 1000,
    });
    // Tampered token fails verification.
    expect(verifySandboxPreviewToken(`${token}x`, nowMs + 1000)).toBeNull();

    // Proxy router forwards HTTP with full path (matching Vite base), strips
    // Set-Cookie / Content-Encoding, and enforces nosniff + CSP sandbox.
    const liveTok = mintSandboxPreviewToken(ctx.sessionKey, 5173);
    const upstreamFetch = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(
        `http://10.244.0.10:5173/${liveTok}/assets/index.js?v=1`,
      );
      expect((init?.headers as Headers).get("host")).toBe("127.0.0.1:5173");
      expect((init?.headers as Headers).get("accept-encoding")).toBeNull();
      return new Response("console.log('hi')", {
        status: 200,
        headers: {
          "content-type": "application/javascript",
          "set-cookie": "mako_session=evil; Path=/",
          "content-encoding": "gzip",
        },
      });
    });
    const router = createAppsSandboxPreviewRouter({
      resolvePodIp: async sk => (sk === ctx.sessionKey ? "10.244.0.10" : null),
      fetch: upstreamFetch as unknown as typeof fetch,
    });
    const res = await router.request(`/${liveTok}/assets/index.js?v=1`, {
      headers: { "accept-encoding": "gzip, br" },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("console.log('hi')");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");

    // Invalid token -> 404
    const bad = await router.request("/k8sp.invalid.sig/");
    expect(bad.status).toBe(404);
  });

  it("configures Vite launcher allowedHosts: true and base path under APPS_SANDBOX_PROVIDER=k8s", () => {
    process.env.APPS_SANDBOX_PROVIDER = "k8s";
    const src = launcherSource(
      "/workspace/apps/demo",
      5173,
      "/tmp/mako-data-demo",
      "demo",
      "/tmp/mako-box-env",
      {},
      undefined,
      "/api/apps-sandbox-preview/k8sp.tok/",
    );
    expect(src).toContain("allowedHosts: true");
    expect(src).toContain('base: "/api/apps-sandbox-preview/k8sp.tok/"');
    expect(src).toContain("/api/apps-sandbox-preview/k8sp.tok/__mako_eyes.js");
  });

  it("listAppBoxes() and sweepIdleBoxes() pause idle K8s pods (keeping PVCs) and keep active pods running", async () => {
    const nowMs = Date.parse("2026-12-06T12:00:00Z");
    const MIN = 60_000;
    const cluster = createMockCluster({ now: () => nowMs });
    const mockFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            exitCode: 0,
            stdout: "",
            stderr: "",
            timedOut: false,
            durationMs: 5,
            truncated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const provider = new K8sAppsSandboxProvider({
      loadCoreApi: () => cluster.coreApi,
      fetch: mockFetch as unknown as typeof fetch,
      sleep: async () => undefined,
      now: () => nowMs,
    });

    const ws = "6846e6a01b05af0948070582";
    const idleKey = `${ws}:6846e6a01b05af0`;
    const activeKey = `${ws}:2ej8m72pihz87dy`;

    // Boot two running K8s pods (each with its own ZFS PVC).
    await provider.exec({ sessionKey: idleKey }, "echo hi");
    await provider.exec({ sessionKey: activeKey }, "echo hi");
    expect(cluster.pods.size).toBe(2);
    expect(cluster.pvcs.size).toBe(2);

    const listed = await provider.listAppBoxes();
    expect(listed).toHaveLength(2);
    expect(listed.every(b => b.state === "running")).toBe(true);

    // Run sweep: idleKey last active 15 min ago (> 10 min), activeKey 2 min ago (< 10 min).
    const result = await sweepIdleBoxes(
      {
        listBoxes: () => provider.listAppBoxes(),
        getActivity: async keys =>
          new Map(
            keys.map(k => [
              k,
              {
                known: true,
                lastActivityAt: new Date(
                  nowMs - (k === idleKey ? 15 : 2) * MIN,
                ),
                activeUntil: null,
              },
            ]),
          ),
        trackingSince: async () => new Date(nowMs - 30 * 86_400_000),
        runningWork: async () => null,
        announceAsleep: async () => undefined,
        pause: async (_sandboxId, sessionKey) =>
          sessionKey ? provider.pause(sessionKey) : false,
        pauseHistory: async () => ({ pausedAt: [], holdUntil: null }),
        recordPause: async () => undefined,
        holdPausing: async () => undefined,
        lastResumeCaller: async () => null,
        now: () => nowMs,
      },
      boxIdleConfig({}),
    );

    expect(result.pausedNow).toHaveLength(1);
    expect(result.pausedNow[0].sessionKey).toBe(idleKey);

    // Idle pod deleted, its ZFS PVC preserved; active pod + PVC untouched.
    expect(cluster.pods.has(sandboxPodName(idleKey))).toBe(false);
    expect(cluster.pvcs.has(sandboxPvcName(idleKey))).toBe(true);
    expect(cluster.pods.has(sandboxPodName(activeKey))).toBe(true);
    expect(cluster.pvcs.has(sandboxPvcName(activeKey))).toBe(true);

    // After pause, listAppBoxes reports 1 running + 1 paused.
    const after = await provider.listAppBoxes();
    expect(
      after.filter(b => b.state === "running").map(b => b.sessionKey),
    ).toEqual([activeKey]);
    expect(
      after.filter(b => b.state === "paused").map(b => b.sessionKey),
    ).toEqual([idleKey]);

    // If a running pod temporarily flips NotReady (e.g. CPU saturation),
    // execIfReady throws without deleting the pod so the sweep keeps it alive.
    const activePod = cluster.pods.get(sandboxPodName(activeKey));
    if (activePod?.status) {
      activePod.status.conditions = [{ type: "Ready", status: "False" }];
    }
    const deletesBefore = cluster.deletePodCalls;
    await expect(
      provider.execIfReady(activeKey, "true", {
        expectSandboxId: activePod?.metadata?.uid,
      }),
    ).rejects.toThrow(/not Ready/);
    expect(cluster.deletePodCalls).toBe(deletesBefore);
    expect(cluster.pods.has(sandboxPodName(activeKey))).toBe(true);
  });

  it("patches PVC mako.ai/last-used-at with Content-Type application/merge-patch+json", async () => {
    const cluster = createMockCluster();
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          exitCode: 0,
          stdout: "ok\n",
          stderr: "",
          timedOut: false,
          durationMs: 1,
          truncated: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const provider = new K8sAppsSandboxProvider({
      loadCoreApi: () => cluster.coreApi,
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => undefined,
    });
    const ctx = { sessionKey: "65f1a2b3c4d5e6f7a8b9c0d1:publish" };
    // First exec creates the PVC; pause + second exec hits touchPvcLastUsed.
    await provider.exec(ctx, "echo ok");
    await provider.pause(ctx.sessionKey);
    await provider.exec(ctx, "echo ok");

    const patchMock = vi.mocked(
      cluster.coreApi.patchNamespacedPersistentVolumeClaim,
    );
    expect(patchMock).toHaveBeenCalled();
    const lastCall = patchMock.mock.calls.at(-1);
    expect(lastCall).toBeDefined();
    const [params, options] = lastCall ?? [];
    expect(params).toMatchObject({
      name: sandboxPvcName(ctx.sessionKey),
      body: {
        metadata: {
          annotations: {
            "mako.ai/last-used-at": expect.any(String),
          },
        },
      },
    });
    const mw = options?.middleware?.[0];
    expect(mw).toBeDefined();
    const setHeaderParam = vi.fn();
    await mw?.pre({ setHeaderParam } as never);
    expect(setHeaderParam).toHaveBeenCalledWith(
      "Content-Type",
      "application/merge-patch+json",
    );
  });

  it("gcIdlePvcs deletes lingering terminal pods before deleting their expired PVCs", async () => {
    let nowMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    const cluster = createMockCluster({ now: () => nowMs });
    const events: string[] = [];
    const origDeletePod = cluster.coreApi.deleteNamespacedPod.bind(
      cluster.coreApi,
    );
    const origDeletePvc =
      cluster.coreApi.deleteNamespacedPersistentVolumeClaim.bind(
        cluster.coreApi,
      );
    cluster.coreApi.deleteNamespacedPod = vi.fn(async req => {
      events.push(`deletePod:${req.name}`);
      return origDeletePod(req);
    });
    cluster.coreApi.deleteNamespacedPersistentVolumeClaim = vi.fn(async req => {
      events.push(`deletePvc:${req.name}`);
      return origDeletePvc(req);
    });

    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            exitCode: 0,
            stdout: "ok\n",
            stderr: "",
            timedOut: false,
            durationMs: 1,
            truncated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const provider = new K8sAppsSandboxProvider({
      loadCoreApi: () => cluster.coreApi,
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => undefined,
      now: () => nowMs,
    });

    const failedKey = "65f1a2b3c4d5e6f7a8b9c0d1:publish";
    const runningKey = "65f1a2b3c4d5e6f7a8b9c0d1:active";
    await provider.exec({ sessionKey: failedKey }, "echo ok");
    await provider.exec({ sessionKey: runningKey }, "echo ok");

    // Simulate max-age exit leaving a Failed pod referencing the publish PVC.
    const failedPodName = sandboxPodName(failedKey);
    const failedPvcName = sandboxPvcName(failedKey);
    const failedPod = cluster.pods.get(failedPodName);
    expect(failedPod).toBeDefined();
    if (failedPod?.status) {
      failedPod.status.phase = "Failed";
    }

    // Advance 15 days past the 14-day TTL.
    nowMs += 15 * 24 * 60 * 60 * 1000;

    // dryRun must not delete either pod or PVC.
    const dry = await provider.gcIdlePvcs({ ttlDays: 14, dryRun: true });
    expect(dry.deleted).toEqual([failedPvcName]);
    expect(events).toEqual([]);
    expect(cluster.pods.has(failedPodName)).toBe(true);

    // Real GC must delete the terminal pod BEFORE deleting the PVC, and spare
    // the Running pod + PVC.
    const res = await provider.gcIdlePvcs({ ttlDays: 14 });
    expect(res.deleted).toEqual([failedPvcName]);
    expect(res.kept).toEqual([sandboxPvcName(runningKey)]);
    expect(res.errors).toEqual([]);
    expect(events).toEqual([
      `deletePod:${failedPodName}`,
      `deletePvc:${failedPvcName}`,
    ]);
    expect(cluster.pods.has(failedPodName)).toBe(false);
    expect(cluster.pvcs.has(failedPvcName)).toBe(false);
    expect(cluster.pods.has(sandboxPodName(runningKey))).toBe(true);
    expect(cluster.pvcs.has(sandboxPvcName(runningKey))).toBe(true);
  });

  it("gcIdlePvcs keeps the PVC when terminal pod delete returns 409/404 (concurrent resume race)", async () => {
    let nowMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    const cluster = createMockCluster({ now: () => nowMs });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            exitCode: 0,
            stdout: "ok\n",
            stderr: "",
            timedOut: false,
            durationMs: 1,
            truncated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const provider = new K8sAppsSandboxProvider({
      loadCoreApi: () => cluster.coreApi,
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => undefined,
      now: () => nowMs,
    });

    const key = "65f1a2b3c4d5e6f7a8b9c0d1:race";
    await provider.exec({ sessionKey: key }, "echo ok");
    const podName = sandboxPodName(key);
    const pvcName = sandboxPvcName(key);
    const pod = cluster.pods.get(podName);
    if (pod?.status) pod.status.phase = "Failed";

    // Simulate a concurrent resume replacing the pod UID right before deletePodOnly.
    cluster.coreApi.deleteNamespacedPod = vi.fn(async () => {
      throw Object.assign(new Error("Conflict"), { code: 409 });
    });

    nowMs += 15 * 24 * 60 * 60 * 1000;
    const res = await provider.gcIdlePvcs({ ttlDays: 14 });
    expect(res.deleted).toEqual([]);
    expect(res.kept).toEqual([pvcName]);
    expect(res.errors).toEqual([]);
    expect(cluster.pvcs.has(pvcName)).toBe(true);
  });
});
