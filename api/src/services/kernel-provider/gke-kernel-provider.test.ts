/**
 * Kubernetes notebook kernel provider tests:
 * - Auth mode selection (`kernelKubeMode`, `kernelKubeClients`) for in-cluster
 *   ServiceAccount, GKE ADC, and auto-detection.
 * - Provider selection (`getKernelProvider`) for `k8s`, `gke`, `static`, and
 *   auto-detection.
 * - Per-session isolated gVisor pod spec (`buildSessionPodSpec`):
 *   `runtimeClassName: gvisor`, `nodeSelector`, `imagePullSecrets`, PodSecurity
 *   `restricted` compliance, NetworkPolicy labels, and per-tenant labels.
 * - Per-session `acquire()` & `release()` lifecycle (dedicated pod per session,
 *   never sharing containers across tenants, pod deletion on release/failure/
 *   timeout).
 * - Legacy GKE warm-pool fallback when `KERNEL_PROVIDER=gke` without
 *   `KERNEL_IMAGE`.
 *
 * Run with: pnpm --filter api exec tsx src/services/kernel-provider/gke-kernel-provider.test.ts
 */
import assert from "node:assert/strict";
import { KubeConfig, type V1Pod } from "@kubernetes/client-node";

const KERNEL_IMG =
  "europe-west1-docker.pkg.dev/mako-ai-prod/mako/notebook-kernel:a1e1f1b";

function clearKernelEnv() {
  delete process.env.KERNEL_PROVIDER;
  delete process.env.KERNEL_KUBE_MODE;
  delete process.env.KERNEL_GKE_ENDPOINT;
  delete process.env.KERNEL_GKE_CA_CERT;
  delete process.env.KERNEL_GATEWAY_URL;
  delete process.env.KERNEL_NAMESPACE;
  delete process.env.KERNEL_POOL_DEPLOYMENT;
  delete process.env.KERNEL_GATEWAY_PORT;
  delete process.env.KERNEL_ACQUIRE_TIMEOUT_MS;
  delete process.env.KERNEL_IMAGE;
  delete process.env.KERNEL_NODE_SELECTOR;
  delete process.env.KERNEL_IMAGE_PULL_SECRET;
  delete process.env.KERNEL_RUNTIME_CLASS;
  delete process.env.NOTEBOOK_KERNEL_API_URL;
  delete process.env.BASE_URL;
}

async function main() {
  const {
    GKEKernelProvider,
    SESSION_KERNEL_COMPONENT,
    buildSessionPodSpec,
    isKernelKubeConfigured,
    kernelImagePullSecrets,
    kernelKubeClients,
    kernelKubeMode,
    kernelNodeSelector,
    sessionPodName,
  } = await import("./gke-kernel-provider");
  const { getKernelProvider, resetKernelProviderForTests } =
    await import("./index");

  // --- Auth mode selection --------------------------------------------------
  clearKernelEnv();
  assert.equal(
    kernelKubeMode(() => false),
    "none",
  );
  assert.equal(
    isKernelKubeConfigured(() => false),
    false,
  );
  // Unset KERNEL_GKE_ENDPOINT + SA token present -> auto in-cluster.
  assert.equal(
    kernelKubeMode(() => true),
    "in-cluster",
  );
  assert.equal(
    isKernelKubeConfigured(() => true),
    true,
  );
  // Partial GKE config (endpoint without CA) does not silently fall back.
  process.env.KERNEL_GKE_ENDPOINT = "https://gke.test";
  assert.equal(
    kernelKubeMode(() => true),
    "none",
  );
  // Full GKE config -> gke (even if SA token exists).
  process.env.KERNEL_GKE_CA_CERT = "Y2E=";
  assert.equal(
    kernelKubeMode(() => true),
    "gke",
  );
  // KERNEL_PROVIDER=k8s selects in-cluster even when GKE env vars are present.
  process.env.KERNEL_PROVIDER = "k8s";
  assert.equal(
    kernelKubeMode(() => false),
    "in-cluster",
  );
  // Explicit KERNEL_KUBE_MODE=in-cluster overrides GKE env vars even with KERNEL_PROVIDER=gke.
  process.env.KERNEL_PROVIDER = "gke";
  process.env.KERNEL_KUBE_MODE = "in-cluster";
  assert.equal(
    kernelKubeMode(() => false),
    "in-cluster",
  );
  // Explicit KERNEL_KUBE_MODE=gke selects gke when configured, none otherwise.
  process.env.KERNEL_KUBE_MODE = "gke";
  assert.equal(
    kernelKubeMode(() => true),
    "gke",
  );
  delete process.env.KERNEL_GKE_ENDPOINT;
  assert.equal(
    kernelKubeMode(() => true),
    "none",
  );

  // --- kernelKubeClients dispatch -------------------------------------------
  clearKernelEnv();
  let inClusterCalls = 0;
  let gkeCalls = 0;
  const fakeKc = () => {
    inClusterCalls++;
    const kc = new KubeConfig();
    kc.loadFromOptions({
      clusters: [{ name: "in-cluster", server: "https://10.96.0.1:443" }],
      users: [{ name: "sa", token: "test-token" }],
      contexts: [{ name: "ctx", cluster: "in-cluster", user: "sa" }],
      currentContext: "ctx",
    });
    return kc;
  };
  const fakeGke = async () => {
    gkeCalls++;
    return { core: {} as never, apps: {} as never };
  };

  process.env.KERNEL_PROVIDER = "k8s";
  const inClusterClients = await kernelKubeClients({
    loadInCluster: fakeKc,
    loadGke: fakeGke,
  });
  assert.equal(inClusterCalls, 1);
  assert.equal(gkeCalls, 0);
  assert.ok(inClusterClients.core);
  assert.ok(inClusterClients.apps);

  clearKernelEnv();
  process.env.KERNEL_GKE_ENDPOINT = "https://gke.test";
  process.env.KERNEL_GKE_CA_CERT = "Y2E=";
  await kernelKubeClients({
    loadInCluster: fakeKc,
    loadGke: fakeGke,
  });
  assert.equal(inClusterCalls, 1);
  assert.equal(gkeCalls, 1);

  // --- getKernelProvider selection ------------------------------------------
  clearKernelEnv();
  resetKernelProviderForTests();
  process.env.KERNEL_PROVIDER = "k8s";
  assert.equal(getKernelProvider()?.name, "k8s");

  resetKernelProviderForTests();
  process.env.KERNEL_PROVIDER = "gke";
  assert.equal(getKernelProvider()?.name, "gke");

  resetKernelProviderForTests();
  process.env.KERNEL_PROVIDER = "static";
  assert.equal(getKernelProvider()?.name, "static");

  resetKernelProviderForTests();
  process.env.KERNEL_PROVIDER = "unknown";
  assert.equal(getKernelProvider(), null);

  // Auto-detection: KERNEL_KUBE_MODE=in-cluster wins over GKE and static.
  clearKernelEnv();
  resetKernelProviderForTests();
  process.env.KERNEL_KUBE_MODE = "in-cluster";
  process.env.KERNEL_GKE_ENDPOINT = "https://gke.test";
  process.env.KERNEL_GKE_CA_CERT = "Y2E=";
  process.env.KERNEL_GATEWAY_URL = "http://localhost:8888";
  assert.equal(getKernelProvider()?.name, "k8s");

  // Auto-detection: GKE wins over static.
  clearKernelEnv();
  resetKernelProviderForTests();
  process.env.KERNEL_GKE_ENDPOINT = "https://gke.test";
  process.env.KERNEL_GKE_CA_CERT = "Y2E=";
  process.env.KERNEL_GATEWAY_URL = "http://localhost:8888";
  assert.equal(getKernelProvider()?.name, "gke");

  // Auto-detection: static when only KERNEL_GATEWAY_URL is set.
  clearKernelEnv();
  resetKernelProviderForTests();
  process.env.KERNEL_GATEWAY_URL = "http://localhost:8888";
  assert.equal(getKernelProvider()?.name, "static");

  // --- nodeSelector & imagePullSecrets helpers ------------------------------
  clearKernelEnv();
  assert.deepEqual(kernelNodeSelector(), { "mako.ai/pool": "kernels" });
  process.env.KERNEL_NODE_SELECTOR =
    "gvisor=true, node-role.mako.ai/baremetal=true";
  assert.deepEqual(kernelNodeSelector(), {
    gvisor: "true",
    "node-role.mako.ai/baremetal": "true",
  });
  process.env.KERNEL_NODE_SELECTOR = "broken-entry";
  assert.throws(() => kernelNodeSelector(), /Invalid KERNEL_NODE_SELECTOR/);
  delete process.env.KERNEL_NODE_SELECTOR;

  assert.deepEqual(kernelImagePullSecrets("in-cluster"), [
    { name: "gcp-gar-pull" },
  ]);
  assert.equal(kernelImagePullSecrets("gke"), undefined);
  process.env.KERNEL_IMAGE_PULL_SECRET = "pull-a, pull-b";
  assert.deepEqual(kernelImagePullSecrets("gke"), [
    { name: "pull-a" },
    { name: "pull-b" },
  ]);
  process.env.KERNEL_IMAGE_PULL_SECRET = "none";
  assert.equal(kernelImagePullSecrets("in-cluster"), undefined);
  delete process.env.KERNEL_IMAGE_PULL_SECRET;

  // --- buildSessionPodSpec --------------------------------------------------
  clearKernelEnv();
  process.env.KERNEL_PROVIDER = "k8s";
  assert.throws(
    () =>
      buildSessionPodSpec(
        { workspaceId: "ws-1", notebookId: "nb-1" },
        "kernel-nb-1-abcd1234",
        "in-cluster",
      ),
    /KERNEL_IMAGE must be set/,
  );

  process.env.KERNEL_IMAGE = KERNEL_IMG;
  process.env.NOTEBOOK_KERNEL_API_URL =
    "http://mako-api.mako-prod.svc.cluster.local:8080/";
  process.env.KERNEL_NODE_SELECTOR =
    "gvisor=true,node-role.mako.ai/baremetal=true";

  const podName = sessionPodName("Notebook_ABC/123");
  assert.match(podName, /^kernel-notebook-abc-123-[0-9a-f]{8}$/);

  const pod = buildSessionPodSpec(
    { workspaceId: "ws_tenant_a", notebookId: "nb_123" },
    podName,
    "in-cluster",
  );
  assert.equal(pod.metadata?.name, podName);
  assert.equal(pod.metadata?.namespace, "mako-notebooks");
  assert.deepEqual(pod.metadata?.labels, {
    "app.kubernetes.io/name": "mako-kernel",
    "app.kubernetes.io/component": SESSION_KERNEL_COMPONENT,
    "mako.ai/workspace": "ws_tenant_a",
    "mako.ai/notebook": "nb_123",
  });
  assert.equal(pod.spec?.restartPolicy, "Never");
  assert.equal(pod.spec?.runtimeClassName, "gvisor");
  assert.deepEqual(pod.spec?.nodeSelector, {
    gvisor: "true",
    "node-role.mako.ai/baremetal": "true",
  });
  assert.deepEqual(pod.spec?.imagePullSecrets, [{ name: "gcp-gar-pull" }]);
  assert.equal(pod.spec?.automountServiceAccountToken, false);
  assert.deepEqual(pod.spec?.securityContext, {
    runAsNonRoot: true,
    runAsUser: 1000,
    fsGroup: 1000,
    seccompProfile: { type: "RuntimeDefault" },
  });
  const [container] = pod.spec?.containers ?? [];
  assert.equal(container.image, KERNEL_IMG);
  assert.deepEqual(container.env, [
    {
      name: "MAKO_API_URL",
      value: "http://mako-api.mako-prod.svc.cluster.local:8080",
    },
  ]);
  assert.deepEqual(container.securityContext, {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] },
  });

  // --- Per-session acquire() & release() isolation --------------------------
  clearKernelEnv();
  process.env.KERNEL_PROVIDER = "k8s";
  process.env.KERNEL_IMAGE = KERNEL_IMG;
  process.env.KERNEL_NODE_SELECTOR = "gvisor=true";

  const createdPods: V1Pod[] = [];
  const deletedPods: string[] = [];
  let readCount = 0;
  let seq = 0;
  const fakeSessionClients = async () => ({
    core: {
      createNamespacedPod: async (req: { body: V1Pod }) => {
        createdPods.push(req.body);
        return req.body;
      },
      readNamespacedPod: async (req: { name: string }) => {
        readCount++;
        const idx = createdPods.findIndex(p => p.metadata?.name === req.name);
        // First read Pending, second read Running + Ready.
        if (readCount % 2 === 1) {
          return { metadata: { name: req.name }, status: { phase: "Pending" } };
        }
        return {
          metadata: { name: req.name },
          status: {
            phase: "Running",
            podIP: `10.244.0.${10 + idx}`,
            conditions: [{ type: "Ready", status: "True" }],
          },
        };
      },
      deleteNamespacedPod: async (req: { name: string }) => {
        deletedPods.push(req.name);
        return {};
      },
    } as never,
    apps: {} as never,
  });

  const k8sProvider = new GKEKernelProvider({
    name: "k8s",
    getClients: fakeSessionClients,
    pollIntervalMs: 1,
    sleep: async () => undefined,
    generatePodName: nb => `kernel-${nb}-${++seq}`,
  });

  // Two tenants acquire concurrently/sequentially -> two distinct pods & IPs.
  const epA = await k8sProvider.acquire({
    workspaceId: "ws-a",
    notebookId: "nb-a",
  });
  const epB = await k8sProvider.acquire({
    workspaceId: "ws-b",
    notebookId: "nb-b",
  });
  assert.equal(createdPods.length, 2);
  assert.notEqual(epA.podName, epB.podName);
  assert.notEqual(epA.podIp, epB.podIp);
  assert.equal(epA.baseUrl, "http://10.244.0.10:8888");
  assert.equal(epB.baseUrl, "http://10.244.0.11:8888");
  assert.equal(createdPods[0].metadata?.labels?.["mako.ai/workspace"], "ws-a");
  assert.equal(createdPods[1].metadata?.labels?.["mako.ai/workspace"], "ws-b");

  // Release deletes the dedicated pod (404-safe).
  await k8sProvider.release(epA);
  await k8sProvider.release(epB);
  assert.deepEqual(deletedPods, ["kernel-nb-a-1", "kernel-nb-b-2"]);

  // Failed pod is cleaned up and throws immediately.
  const failedDeleted: string[] = [];
  const failingProvider = new GKEKernelProvider({
    name: "k8s",
    getClients: async () => ({
      core: {
        createNamespacedPod: async (req: { body: V1Pod }) => req.body,
        readNamespacedPod: async (req: { name: string }) => ({
          metadata: { name: req.name },
          status: { phase: "Failed", reason: "OOMKilled" },
        }),
        deleteNamespacedPod: async (req: { name: string }) => {
          failedDeleted.push(req.name);
          return {};
        },
      } as never,
      apps: {} as never,
    }),
    pollIntervalMs: 1,
    sleep: async () => undefined,
    generatePodName: () => "kernel-fail-1",
  });
  await assert.rejects(
    () => failingProvider.acquire({ workspaceId: "ws-a", notebookId: "nb-f" }),
    /terminated unexpectedly.*Failed.*OOMKilled/,
  );
  assert.deepEqual(failedDeleted, ["kernel-fail-1"]);

  // --- Legacy GKE warm-pool mode stays intact when KERNEL_IMAGE is unset ----
  clearKernelEnv();
  process.env.KERNEL_PROVIDER = "gke";
  process.env.KERNEL_GKE_ENDPOINT = "https://gke.test";
  process.env.KERNEL_GKE_CA_CERT = "Y2E=";

  let scaledTo = 0;
  let listCalls = 0;
  const legacyProvider = new GKEKernelProvider({
    name: "gke",
    getClients: async () => ({
      core: {
        listNamespacedPod: async () => {
          listCalls++;
          if (listCalls === 1) return { items: [] };
          return {
            items: [
              {
                metadata: {
                  name: "kernel-pool-xyz",
                  labels: {
                    "app.kubernetes.io/name": "mako-kernel",
                    "app.kubernetes.io/component": "warm-pool",
                  },
                },
                status: {
                  phase: "Running",
                  podIP: "10.201.1.5",
                  conditions: [{ type: "Ready", status: "True" }],
                },
              },
            ],
          };
        },
      } as never,
      apps: {
        readNamespacedDeploymentScale: async () => ({ spec: { replicas: 0 } }),
        replaceNamespacedDeploymentScale: async (req: {
          body: { spec?: { replicas?: number } };
        }) => {
          scaledTo = req.body.spec?.replicas ?? 0;
          return req.body;
        },
      } as never,
    }),
    pollIntervalMs: 1,
    sleep: async () => undefined,
  });

  const legacyEp = await legacyProvider.acquire({
    workspaceId: "ws-gke",
    notebookId: "nb-gke",
  });
  assert.equal(scaledTo, 1);
  assert.equal(legacyEp.podName, "kernel-pool-xyz");
  assert.equal(legacyEp.baseUrl, "http://10.201.1.5:8888");
  // Release is a no-op in legacy warm-pool mode.
  await legacyProvider.release(legacyEp);

  clearKernelEnv();
  resetKernelProviderForTests();
  console.info("gke kernel provider tests passed");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
