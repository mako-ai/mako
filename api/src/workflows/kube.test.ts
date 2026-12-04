/**
 * Workers move to the runtime image the API names when it starts: only this
 * environment's, only those on another image, and a lost race (409) is the
 * winner's. Kubernetes is a fake that records what it is asked.
 *
 * Run with: pnpm --filter api exec tsx src/workflows/kube.test.ts
 */
import assert from "node:assert/strict";
import type { V1Deployment } from "@kubernetes/client-node";

const NEW = "registry/workflows-runtime:runtime-bbbb";
const OLD = "registry/workflows-runtime:latest";

function worker(workspaceId: string, image: string): V1Deployment {
  return {
    metadata: {
      name: `wf-${workspaceId}`,
      resourceVersion: "7",
      labels: { "mako.ai/workspace": workspaceId },
    },
    spec: {
      selector: {},
      template: { spec: { containers: [{ name: "worker", image }] } },
    },
  };
}

async function main() {
  process.env.WORKFLOWS_RUNTIME_IMAGE = NEW;
  process.env.BASE_URL = "https://mako.test";
  delete process.env.WORKFLOWS_NAME_PREFIX;
  const {
    WORKER_MAX_REPLICAS,
    WORKER_STEPS,
    rollWorkersToRuntimeImage,
    workerSelector,
    workerSteps,
  } = await import("./kube");

  // Production has no env label; a preview selects its own.
  assert.equal(
    workerSelector(),
    "app.kubernetes.io/name=mako-workflow-worker,!mako.ai/env",
  );
  process.env.WORKFLOWS_NAME_PREFIX = "pr-12-";
  assert.equal(
    workerSelector(),
    "app.kubernetes.io/name=mako-workflow-worker,mako.ai/env=pr-12",
  );
  delete process.env.WORKFLOWS_NAME_PREFIX;

  const asked: { selector?: string; replaced: V1Deployment[] } = {
    replaced: [],
  };
  let current: V1Deployment | undefined = undefined;
  const apps = {
    listNamespacedDeployment: async (req: { labelSelector?: string }) => {
      asked.selector = req.labelSelector;
      // A worker as this API makes it: the body of the first move.
      if (!current) return { items: [worker("seed", OLD)] };
      return {
        items: [
          worker("stale", OLD),
          current,
          worker("raced", OLD),
          worker("broken", OLD),
        ],
      };
    },
    replaceNamespacedDeployment: async (req: {
      name: string;
      body: V1Deployment;
    }) => {
      if (req.name === "wf-raced") {
        throw Object.assign(new Error(), { code: 409 });
      }
      if (req.name === "wf-broken") throw new Error("forbidden");
      asked.replaced.push(req.body);
      return req.body;
    },
  };
  assert.deepEqual(await rollWorkersToRuntimeImage(apps as never), ["seed"]);
  current = { ...worker("current", NEW), spec: asked.replaced[0].spec };
  asked.replaced.length = 0;
  const moved = await rollWorkersToRuntimeImage(apps as never);
  assert.deepEqual(moved, ["stale"]);
  assert.equal(asked.selector, workerSelector());
  assert.equal(asked.replaced.length, 1);
  const [body] = asked.replaced;
  assert.equal(body.metadata?.name, "wf-stale");
  assert.equal(body.metadata?.resourceVersion, "7");
  assert.equal(body.spec?.template.spec?.containers[0].image, NEW);
  assert.ok(
    body.spec?.template.metadata?.annotations?.["mako.ai/restarted"],
    "the pod template changes, so new pods start",
  );

  // The pod and its slots are sized together, and a replace keeps the
  // number of pods the autoscaler chose.
  const [container] = body.spec?.template.spec?.containers ?? [];
  assert.deepEqual(container.resources, {
    requests: { cpu: "250m", memory: "512Mi" },
    limits: { cpu: "2", memory: "3Gi" },
  });
  const env = Object.fromEntries(
    (container.env ?? []).map(e => [e.name, e.value]),
  );
  assert.equal(env.WORKFLOWS_MAX_STEPS, String(WORKER_STEPS));
  assert.equal(WORKER_STEPS, 128);
  assert.equal(env.WORKFLOWS_MAX_PROGRAMS, "16");
  assert.equal(env.WORKFLOWS_STEPS_PER_PROGRAM, "8");
  assert.equal(env.WORKFLOWS_MAX_RUNS, "250");
  assert.equal(env.WORKFLOWS_RATE_LIMITS, undefined);
  assert.equal(body.spec?.replicas, 1);
  process.env.WORKFLOWS_RATE_LIMITS = "model=300/minute";
  process.env.WORKFLOWS_MAX_RUNS = "20";
  asked.replaced.length = 0;
  const grown = worker("grown", OLD);
  grown.spec = { ...grown.spec, replicas: 4 } as V1Deployment["spec"];
  apps.listNamespacedDeployment = async () => ({ items: [grown] });
  assert.deepEqual(await rollWorkersToRuntimeImage(apps as never), ["grown"]);
  assert.equal(asked.replaced[0].spec?.replicas, 4);
  const grownEnv = Object.fromEntries(
    (asked.replaced[0].spec?.template.spec?.containers[0].env ?? []).map(e => [
      e.name,
      e.value,
    ]),
  );
  assert.equal(grownEnv.WORKFLOWS_RATE_LIMITS, "model=300/minute");
  assert.equal(grownEnv.WORKFLOWS_MAX_RUNS, "20");
  delete process.env.WORKFLOWS_RATE_LIMITS;
  delete process.env.WORKFLOWS_MAX_RUNS;

  // A setting changed on the API reaches a worker on the same image: one
  // step per program again is one setting, not a revert.
  process.env.WORKFLOWS_STEPS_PER_PROGRAM = "1";
  asked.replaced.length = 0;
  apps.listNamespacedDeployment = async () => ({
    items: [current as V1Deployment],
  });
  assert.deepEqual(await rollWorkersToRuntimeImage(apps as never), ["current"]);
  const single = Object.fromEntries(
    (asked.replaced[0].spec?.template.spec?.containers[0].env ?? []).map(e => [
      e.name,
      e.value,
    ]),
  );
  assert.equal(single.WORKFLOWS_STEPS_PER_PROGRAM, "1");
  assert.equal(single.WORKFLOWS_MAX_STEPS, "16");
  assert.equal(workerSteps(), 16);
  // Not a number of steps: the default.
  process.env.WORKFLOWS_STEPS_PER_PROGRAM = "many";
  assert.equal(workerSteps(), WORKER_STEPS);
  delete process.env.WORKFLOWS_STEPS_PER_PROGRAM;

  // The pod count: read with the list, and set from the count a worker has.
  // The pod template is left alone, so the pods that stay are not restarted.
  const { listWorkers, setWorkerReplicas } = await import("./kube");
  const scaled: V1Deployment[] = [];
  const three = worker("busy", NEW);
  three.spec = { ...three.spec, replicas: 3 } as V1Deployment["spec"];
  const scaling = {
    listNamespacedDeployment: async () => ({
      items: [three, worker("one", NEW)],
    }),
    readNamespacedDeployment: async (req: { name: string }) => {
      if (req.name === "wf-gone") {
        throw Object.assign(new Error(), { code: 404 });
      }
      return three;
    },
    replaceNamespacedDeployment: async (req: { body: V1Deployment }) => {
      scaled.push(req.body);
      return req.body;
    },
  };
  assert.deepEqual(await listWorkers(scaling as never), [
    { workspaceId: "busy", replicas: 3 },
    { workspaceId: "one", replicas: 1 },
  ]);
  assert.deepEqual(
    await setWorkerReplicas("busy", current => current - 1, scaling as never),
    { from: 3, to: 2 },
  );
  assert.equal(scaled[0].spec?.replicas, 2);
  assert.deepEqual(scaled[0].spec?.template, three.spec?.template);
  // Already there: nothing is written. Never more than the most, never
  // fewer than none, and a workspace without a worker has nothing to set.
  assert.deepEqual(await setWorkerReplicas("busy", () => 3, scaling as never), {
    from: 3,
    to: 3,
  });
  assert.equal(scaled.length, 1);
  assert.deepEqual(
    await setWorkerReplicas("busy", () => 99, scaling as never),
    { from: 3, to: WORKER_MAX_REPLICAS },
  );
  assert.deepEqual(
    await setWorkerReplicas("busy", () => -1, scaling as never),
    { from: 3, to: 0 },
  );
  assert.equal(
    await setWorkerReplicas("gone", () => 1, scaling as never),
    null,
  );

  // Without an image there is nothing to move to.
  delete process.env.WORKFLOWS_RUNTIME_IMAGE;
  assert.deepEqual(await rollWorkersToRuntimeImage(apps as never), []);

  // --- Auth mode selection & in-cluster support ---
  const { isGkeWorkerConfigured, workflowKubeClients, workflowKubeMode } =
    await import("./kube");
  const { KubeConfig } = await import("@kubernetes/client-node");

  const clearKubeEnv = () => {
    delete process.env.WORKFLOW_KUBE_MODE;
    delete process.env.WORKFLOW_IMAGE_PULL_SECRET;
    delete process.env.WORKFLOW_NODE_SELECTOR;
    delete process.env.WORKFLOW_KUBE_NAMESPACE;
    delete process.env.HATCHET_CLIENT_HOST_PORT;
    delete process.env.KERNEL_GKE_ENDPOINT;
    delete process.env.KERNEL_GKE_CA_CERT;
  };

  clearKubeEnv();
  // Neither GKE nor SA token -> none.
  assert.equal(
    workflowKubeMode(() => false),
    "none",
  );
  // Unset KERNEL_GKE_ENDPOINT + SA token present -> auto in-cluster.
  assert.equal(
    workflowKubeMode(() => true),
    "in-cluster",
  );
  // Partial GKE config (endpoint without CA) does not silently fall back.
  process.env.KERNEL_GKE_ENDPOINT = "https://gke.test";
  assert.equal(
    workflowKubeMode(() => true),
    "none",
  );
  // Full GKE config -> gke (even if SA token exists).
  process.env.KERNEL_GKE_CA_CERT = "Y2E=";
  assert.equal(
    workflowKubeMode(() => true),
    "gke",
  );
  // Explicit WORKFLOW_KUBE_MODE=in-cluster overrides GKE env vars.
  process.env.WORKFLOW_KUBE_MODE = "in-cluster";
  assert.equal(
    workflowKubeMode(() => false),
    "in-cluster",
  );
  // Explicit WORKFLOW_KUBE_MODE=gke selects gke when configured, none otherwise.
  process.env.WORKFLOW_KUBE_MODE = "gke";
  assert.equal(
    workflowKubeMode(() => true),
    "gke",
  );
  delete process.env.KERNEL_GKE_ENDPOINT;
  assert.equal(
    workflowKubeMode(() => true),
    "none",
  );

  // isGkeWorkerConfigured reflects both mode and runtime image.
  clearKubeEnv();
  process.env.WORKFLOW_KUBE_MODE = "in-cluster";
  delete process.env.WORKFLOWS_RUNTIME_IMAGE;
  assert.equal(isGkeWorkerConfigured(), false);
  process.env.WORKFLOWS_RUNTIME_IMAGE = NEW;
  assert.equal(isGkeWorkerConfigured(), true);

  // workflowKubeClients dispatches to loadInCluster vs loadGke.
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
  const inClusterClients = await workflowKubeClients({
    loadInCluster: fakeKc,
    loadGke: fakeGke,
  });
  assert.equal(inClusterCalls, 1);
  assert.equal(gkeCalls, 0);
  assert.ok(inClusterClients.core);
  assert.ok(inClusterClients.apps);

  clearKubeEnv();
  process.env.KERNEL_GKE_ENDPOINT = "https://gke.test";
  process.env.KERNEL_GKE_CA_CERT = "Y2E=";
  await workflowKubeClients({
    loadInCluster: fakeKc,
    loadGke: fakeGke,
  });
  assert.equal(inClusterCalls, 1);
  assert.equal(gkeCalls, 1);

  // Pod spec in GKE mode vs in-cluster mode (imagePullSecrets, nodeSelector,
  // runtimeClassName, HATCHET_CLIENT_HOST_PORT, namespace).
  const captured: Array<{ namespace?: string; body: V1Deployment }> = [];
  const captureApps = {
    listNamespacedDeployment: async (req: { namespace?: string }) => {
      captured.push({ namespace: req.namespace, body: {} as V1Deployment });
      return { items: [worker("ws1", OLD)] };
    },
    replaceNamespacedDeployment: async (req: {
      namespace?: string;
      body: V1Deployment;
    }) => {
      captured.push({ namespace: req.namespace, body: req.body });
      return req.body;
    },
  };

  // GKE mode: no imagePullSecrets by default, default pool nodeSelector + gvisor.
  process.env.WORKFLOWS_RUNTIME_IMAGE = NEW;
  captured.length = 0;
  await rollWorkersToRuntimeImage(captureApps as never);
  const gkePodSpec = captured[1].body.spec?.template.spec;
  assert.equal(captured[0].namespace, "mako-workflows");
  assert.equal(gkePodSpec?.runtimeClassName, "gvisor");
  assert.deepEqual(gkePodSpec?.nodeSelector, { "mako.ai/pool": "kernels" });
  assert.equal(gkePodSpec?.imagePullSecrets, undefined);

  // In-cluster mode: defaults imagePullSecrets to gcp-gar-pull.
  process.env.WORKFLOW_KUBE_MODE = "in-cluster";
  captured.length = 0;
  await rollWorkersToRuntimeImage(captureApps as never);
  const inClusterPodSpec = captured[1].body.spec?.template.spec;
  assert.deepEqual(inClusterPodSpec?.imagePullSecrets, [
    { name: "gcp-gar-pull" },
  ]);
  assert.equal(inClusterPodSpec?.runtimeClassName, "gvisor");
  assert.deepEqual(inClusterPodSpec?.nodeSelector, {
    "mako.ai/pool": "kernels",
  });

  // Custom WORKFLOW_IMAGE_PULL_SECRET, WORKFLOW_NODE_SELECTOR, namespace, and
  // HATCHET_CLIENT_HOST_PORT.
  process.env.WORKFLOW_IMAGE_PULL_SECRET = "custom-pull, second-pull";
  process.env.WORKFLOW_NODE_SELECTOR = "gvisor=true";
  process.env.WORKFLOW_KUBE_NAMESPACE = "mako-workflows-dev";
  process.env.HATCHET_CLIENT_HOST_PORT =
    "hatchet-engine.mako-prod.svc.cluster.local:7070";
  captured.length = 0;
  await rollWorkersToRuntimeImage(captureApps as never);
  const customPodSpec = captured[1].body.spec?.template.spec;
  assert.equal(captured[0].namespace, "mako-workflows-dev");
  assert.equal(captured[1].namespace, "mako-workflows-dev");
  assert.deepEqual(customPodSpec?.imagePullSecrets, [
    { name: "custom-pull" },
    { name: "second-pull" },
  ]);
  assert.deepEqual(customPodSpec?.nodeSelector, { gvisor: "true" });
  const customEnv = Object.fromEntries(
    (customPodSpec?.containers?.[0].env ?? []).map(e => [e.name, e.value]),
  );
  assert.equal(
    customEnv.HATCHET_CLIENT_HOST_PORT,
    "hatchet-engine.mako-prod.svc.cluster.local:7070",
  );

  // WORKFLOW_IMAGE_PULL_SECRET=none disables imagePullSecrets in in-cluster mode.
  process.env.WORKFLOW_IMAGE_PULL_SECRET = "none";
  captured.length = 0;
  await rollWorkersToRuntimeImage(captureApps as never);
  assert.equal(
    captured[1].body.spec?.template.spec?.imagePullSecrets,
    undefined,
  );
  clearKubeEnv();

  console.log("workflow kube tests passed");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
