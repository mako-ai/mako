/**
 * The Kubernetes worker provider: one sandboxed pod per workspace, for
 * workflows written by people the operator does not know. A Secret and a
 * Deployment named `wf-<prefix><id>`, created once: the pod holds its Mako
 * API key and asks Mako which commit to run, so a deploy never touches
 * Kubernetes.
 *
 * Authenticates via in-cluster ServiceAccount (`WORKFLOW_KUBE_MODE=in-cluster`,
 * or automatically when `KERNEL_GKE_ENDPOINT` is unset and a pod SA token is
 * mounted) or via GKE ADC (`KERNEL_GKE_ENDPOINT` + `KERNEL_GKE_CA_CERT`).
 */
import { existsSync } from "node:fs";
import {
  AppsV1Api,
  CoreV1Api,
  KubeConfig,
  type V1Deployment,
  type V1LocalObjectReference,
} from "@kubernetes/client-node";

import { loggers } from "../logging";
import {
  gkeClients,
  isGkeProviderConfigured,
} from "../services/kernel-provider/gke-kernel-provider";
import { workflowsNamePrefix } from "./hatchet";

const logger = loggers.api("workflows-kube");

const DEFAULT_NAMESPACE = "mako-workflows";
const IN_CLUSTER_TOKEN_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/token";
const DEFAULT_IN_CLUSTER_IMAGE_PULL_SECRET = "gcp-gar-pull";
// The network policy selects worker pods by this label.
const POD_NAME_LABEL = "mako-workflow-worker";
const WORKSPACE_LABEL = "mako.ai/workspace";
const ENV_LABEL = "mako.ai/env";

/**
 * The size of one worker pod, set together. A workflow's steps run in step
 * programs of that workflow, each a Node process of about 100 MB running up
 * to WORKER_STEPS_PER_PROGRAM steps at once (worker.mjs): 16 programs with
 * 128 steps under way were measured at 1.45 GiB, and the dispatcher and
 * entrypoint take about 300 MB with a typecheck running. Steps wait on the
 * network, so they share 2 CPUs; the request is what an idle pod uses.
 */
const WORKER_PROGRAMS = 16;
const WORKER_STEPS_PER_PROGRAM = 8;
export const WORKER_STEPS = WORKER_PROGRAMS * WORKER_STEPS_PER_PROGRAM;

/**
 * Steps a step program runs at once: WORKFLOWS_STEPS_PER_PROGRAM on the API
 * (1 to 32), else 8. Set it to 1 to go back to a program per step, 16 steps
 * a pod, without a new build: workers move to it when the API next starts.
 */
function stepsPerProgram(): number {
  const asked = Number(process.env.WORKFLOWS_STEPS_PER_PROGRAM);
  return Number.isInteger(asked) && asked >= 1 && asked <= 32
    ? asked
    : WORKER_STEPS_PER_PROGRAM;
}

/** Steps one pod runs at once, as set now. */
export function workerSteps(): number {
  return WORKER_PROGRAMS * stepsPerProgram();
}
const WORKER_RESOURCES = {
  requests: { cpu: "250m", memory: "512Mi" },
  limits: { cpu: "2", memory: "3Gi" },
};

/**
 * The most pods one workspace's worker grows to (scale.ts):
 * 5 x 128 steps at once. The namespace quota (deploy/workflows/k8s) holds
 * 16 such pods for all workspaces together.
 */
export const WORKER_MAX_REPLICAS = 5;

/**
 * Runs of one workflow executing at once, unless the workflow declares its
 * own `concurrency` (worker.mjs); the rest wait in Hatchet in the order
 * they came. 250 is the most the load test has run (deploy/workflows
 * README): two pods hold it, and Hatchet's database was at its 2 CPUs
 * there. Raise it with the database, not alone.
 */
const MAX_RUNS = 250;

export type WorkflowKubeMode = "in-cluster" | "gke" | "none";

/**
 * Select how workflow worker management authenticates to Kubernetes:
 * - `WORKFLOW_KUBE_MODE=in-cluster` forces in-cluster ServiceAccount auth even
 *   when `KERNEL_GKE_ENDPOINT` is still present in shared secrets.
 * - `WORKFLOW_KUBE_MODE=gke` forces GKE ADC auth.
 * - Otherwise, prefer GKE ADC when configured (`KERNEL_GKE_ENDPOINT` +
 *   `KERNEL_GKE_CA_CERT`), and fall back to in-cluster when
 *   `KERNEL_GKE_ENDPOINT` is unset and the pod's ServiceAccount token exists.
 */
export function workflowKubeMode(
  serviceAccountTokenExists: () => boolean = () =>
    existsSync(IN_CLUSTER_TOKEN_PATH),
): WorkflowKubeMode {
  const explicit = process.env.WORKFLOW_KUBE_MODE?.trim().toLowerCase();
  if (explicit === "in-cluster") return "in-cluster";
  if (explicit === "gke") return isGkeProviderConfigured() ? "gke" : "none";
  if (isGkeProviderConfigured()) return "gke";
  if (!process.env.KERNEL_GKE_ENDPOINT && serviceAccountTokenExists()) {
    return "in-cluster";
  }
  return "none";
}

export async function workflowKubeClients(options?: {
  loadInCluster?: () => KubeConfig;
  loadGke?: () => Promise<{ core: CoreV1Api; apps: AppsV1Api }>;
  serviceAccountTokenExists?: () => boolean;
}): Promise<{ core: CoreV1Api; apps: AppsV1Api }> {
  const mode = workflowKubeMode(options?.serviceAccountTokenExists);
  if (mode === "in-cluster") {
    const kc = options?.loadInCluster
      ? options.loadInCluster()
      : (() => {
          const config = new KubeConfig();
          config.loadFromCluster();
          return config;
        })();
    return {
      core: kc.makeApiClient(CoreV1Api),
      apps: kc.makeApiClient(AppsV1Api),
    };
  }
  return options?.loadGke ? options.loadGke() : gkeClients();
}

/** True when this API instance can create worker pods. */
export function isGkeWorkerConfigured(): boolean {
  return workflowKubeMode() !== "none" && Boolean(runtimeImage());
}

function workerNamespace(): string {
  return process.env.WORKFLOW_KUBE_NAMESPACE?.trim() || DEFAULT_NAMESPACE;
}

function imagePullSecrets(): V1LocalObjectReference[] | undefined {
  const raw = process.env.WORKFLOW_IMAGE_PULL_SECRET;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
    const names = trimmed
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
    return names.length > 0 ? names.map(name => ({ name })) : undefined;
  }
  return workflowKubeMode() === "in-cluster"
    ? [{ name: DEFAULT_IN_CLUSTER_IMAGE_PULL_SECRET }]
    : undefined;
}

function workerNodeSelector(): Record<string, string> {
  const raw = process.env.WORKFLOW_NODE_SELECTOR?.trim();
  if (!raw) return { "mako.ai/pool": "kernels" };
  const entries = raw
    .split(",")
    .map(pair => pair.trim())
    .filter(Boolean)
    .map(pair => {
      const eq = pair.indexOf("=");
      if (eq <= 0 || eq === pair.length - 1) {
        throw new Error(
          `Invalid WORKFLOW_NODE_SELECTOR entry "${pair}" (expected key=value)`,
        );
      }
      return [pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()] as const;
    });
  return Object.fromEntries(entries);
}

function runtimeImage(): string | undefined {
  return process.env.WORKFLOWS_RUNTIME_IMAGE;
}

/**
 * The URL worker pods call Mako on. Pods have HTTPS egress only, and deployed
 * they must use the direct Cloud Run URL the kernels use: the public hostname
 * is behind Cloudflare, which blocks requests from the cluster.
 */
function makoUrl(): string {
  const url = process.env.NOTEBOOK_KERNEL_API_URL || process.env.BASE_URL;
  if (!url) throw new Error("Set NOTEBOOK_KERNEL_API_URL or BASE_URL");
  return url.replace(/\/+$/, "");
}

function workerName(workspaceId: string): string {
  return `wf-${workflowsNamePrefix()}${workspaceId}`;
}

/**
 * Labels on a workspace's Secret and Deployment. Previews add their prefix so
 * `cleanup-preview.yml` can delete a closed PR's workers by label.
 */
function resourceLabels(workspaceId: string): Record<string, string> {
  const env = workflowsNamePrefix().replace(/-+$/, "");
  return {
    [WORKSPACE_LABEL]: workspaceId,
    ...(env ? { [ENV_LABEL]: env } : {}),
  };
}

function isNotFound(error: unknown): boolean {
  return (error as { code?: number } | null)?.code === 404;
}

export async function workerSecretExists(
  workspaceId: string,
): Promise<boolean> {
  const { core } = await workflowKubeClients();
  try {
    await core.readNamespacedSecret({
      name: workerName(workspaceId),
      namespace: workerNamespace(),
    });
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/**
 * Write the worker's credential, replacing an earlier one. A pod reads the
 * Secret when it starts, so the caller restarts a running worker afterwards
 * (`ensureWorkerDeployment` with `restart`).
 */
export async function writeWorkerSecret(
  workspaceId: string,
  makoApiKey: string,
): Promise<void> {
  const { core } = await workflowKubeClients();
  const name = workerName(workspaceId);
  const namespace = workerNamespace();
  const body = {
    metadata: { name, labels: resourceLabels(workspaceId) },
    stringData: { MAKO_API_KEY: makoApiKey },
  };
  if (await workerSecretExists(workspaceId)) {
    await core.replaceNamespacedSecret({ name, namespace, body });
  } else {
    await core.createNamespacedSecret({ namespace, body });
  }
}

/** Settings an operator may pass to every worker, each with its default. */
function limitsEnv(): Array<{ name: string; value: string }> {
  const env = [
    { name: "WORKFLOWS_MAX_STEPS", value: String(workerSteps()) },
    { name: "WORKFLOWS_MAX_PROGRAMS", value: String(WORKER_PROGRAMS) },
    {
      name: "WORKFLOWS_STEPS_PER_PROGRAM",
      value: String(stepsPerProgram()),
    },
    {
      name: "WORKFLOWS_MAX_RUNS",
      value: process.env.WORKFLOWS_MAX_RUNS || String(MAX_RUNS),
    },
  ];
  // Named rate limits a step can take from: `model=300/minute,mail=60/minute`.
  const rateLimits = process.env.WORKFLOWS_RATE_LIMITS;
  if (rateLimits) {
    env.push({ name: "WORKFLOWS_RATE_LIMITS", value: rateLimits });
  }
  return env;
}

function deploymentBody(workspaceId: string, replicas = 1): V1Deployment {
  const name = workerName(workspaceId);
  const labels = {
    "app.kubernetes.io/name": POD_NAME_LABEL,
    ...resourceLabels(workspaceId),
  };
  const tls = process.env.HATCHET_CLIENT_TLS_STRATEGY;
  const hatchetHostPort = process.env.HATCHET_CLIENT_HOST_PORT;
  const pullSecrets = imagePullSecrets();
  return {
    metadata: { name, labels },
    spec: {
      // More than one pod is fine: each is a Hatchet worker of its own, and
      // Hatchet hands a step to one of them. A replace keeps the count the
      // autoscaler chose.
      replicas,
      // A new pod (a new runtime image) is ready only once it runs a commit,
      // and the old pod is stopped only then.
      strategy: {
        type: "RollingUpdate",
        rollingUpdate: { maxSurge: 1, maxUnavailable: 0 },
      },
      selector: { matchLabels: { [WORKSPACE_LABEL]: workspaceId } },
      template: {
        metadata: { labels },
        spec: {
          runtimeClassName: "gvisor",
          nodeSelector: workerNodeSelector(),
          tolerations: [
            {
              key: "mako.ai/kernels",
              operator: "Equal",
              value: "true",
              effect: "NoSchedule",
            },
          ],
          ...(pullSecrets ? { imagePullSecrets: pullSecrets } : {}),
          automountServiceAccountToken: false,
          // Long enough for a running task to finish when the pod is
          // replaced. Hatchet retries what does not finish in time.
          terminationGracePeriodSeconds: 1800,
          // Root inside gVisor, holding only what starting each workflow's
          // steps as that workflow's own user takes (worker.mjs): workflow
          // code never runs as root, nor as another workflow's user.
          securityContext: {
            runAsUser: 0,
            runAsGroup: 0,
            fsGroup: 1000,
            seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [
            {
              name: "worker",
              image: runtimeImage(),
              // A tag can be published again (a rebuilt runtime, `:latest`
              // as a fallback); a digest check per pod start is cheap.
              imagePullPolicy: "Always",
              env: [
                { name: "MAKO_URL", value: makoUrl() },
                { name: "HOME", value: "/tmp" },
                ...limitsEnv(),
                ...(hatchetHostPort
                  ? [
                      {
                        name: "HATCHET_CLIENT_HOST_PORT",
                        value: hatchetHostPort,
                      },
                    ]
                  : []),
                // A Hatchet without TLS on its gRPC port, as Mako's own is.
                ...(tls
                  ? [{ name: "HATCHET_CLIENT_TLS_STRATEGY", value: tls }]
                  : []),
              ],
              envFrom: [{ secretRef: { name } }],
              readinessProbe: {
                exec: { command: ["test", "-f", "/tmp/ready"] },
                periodSeconds: 5,
              },
              // Sized with WORKER_STEPS, above. Only the request is reserved.
              resources: WORKER_RESOURCES,
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: {
                  drop: ["ALL"],
                  add: ["SETUID", "SETGID", "CHOWN", "KILL"],
                },
              },
              volumeMounts: [{ name: "tmp", mountPath: "/tmp" }],
            },
          ],
          volumes: [{ name: "tmp", emptyDir: {} }],
        },
      },
    },
  };
}

/**
 * Whether a worker Deployment is as this API would make it: its image, its
 * size and its limits. A setting changed on the API (WORKFLOWS_MAX_RUNS,
 * WORKFLOWS_STEPS_PER_PROGRAM, WORKFLOWS_RATE_LIMITS) then reaches the
 * workers when the API starts, as a new image does.
 */
function isCurrent(deployment: V1Deployment): boolean {
  const container = deployment.spec?.template?.spec?.containers?.[0];
  if (container?.image !== runtimeImage()) return false;
  const has = new Map(
    (container?.env ?? [])
      .filter(entry => entry.name.startsWith("WORKFLOWS_"))
      .map(entry => [entry.name, entry.value]),
  );
  const wanted = limitsEnv();
  return (
    has.size === wanted.length &&
    wanted.every(entry => has.get(entry.name) === entry.value) &&
    JSON.stringify(container?.resources?.limits) ===
      JSON.stringify(WORKER_RESOURCES.limits) &&
    JSON.stringify(container?.resources?.requests) ===
      JSON.stringify(WORKER_RESOURCES.requests)
  );
}

/** The image a worker Deployment runs. */
function workerImage(deployment: V1Deployment): string | undefined {
  return deployment.spec?.template?.spec?.containers?.[0]?.image;
}

type AppsClient = AppsV1Api;

/**
 * Replace `existing` with the current body, which starts new pods: the image
 * is the API's, and the stamp changes the pod template even when it is not.
 */
async function replaceWorker(
  apps: AppsClient,
  workspaceId: string,
  existing: V1Deployment,
  reason: string,
): Promise<void> {
  const body = deploymentBody(workspaceId, existing.spec?.replicas ?? 1);
  body.metadata = {
    ...body.metadata,
    resourceVersion: existing.metadata?.resourceVersion,
  };
  // A changed pod template is what makes Kubernetes start new pods.
  body.spec!.template.metadata!.annotations = {
    "mako.ai/restarted": new Date().toISOString(),
  };
  await apps.replaceNamespacedDeployment({
    name: workerName(workspaceId),
    namespace: workerNamespace(),
    body,
  });
  logger.info("Replaced workflow worker", {
    workspaceId,
    from: workerImage(existing),
    to: runtimeImage(),
    reason,
  });
}

/**
 * Make sure the workspace's worker pod exists and runs the current runtime
 * image. An existing Deployment is replaced, which starts new pods, only
 * when its image differs or `restart` is asked for (a new credential).
 */
export async function ensureWorkerDeployment(
  workspaceId: string,
  restart = false,
): Promise<void> {
  const { apps } = await workflowKubeClients();
  const name = workerName(workspaceId);
  const namespace = workerNamespace();
  let existing: V1Deployment;
  try {
    existing = await apps.readNamespacedDeployment({
      name,
      namespace,
    });
  } catch (error) {
    if (!isNotFound(error)) throw error;
    await apps.createNamespacedDeployment({
      namespace,
      body: deploymentBody(workspaceId),
    });
    logger.info("Created workflow worker", { workspaceId });
    return;
  }
  // Only the image and a new credential here. A changed setting moves
  // workers when the API starts (`rollWorkersToRuntimeImage`), and not on a
  // push: while a new revision takes over, the old one still serves pushes,
  // and would put the worker back to the settings it knows.
  if (workerImage(existing) !== runtimeImage() || restart) {
    await replaceWorker(
      apps,
      workspaceId,
      existing,
      restart ? "new credential" : "new runtime image",
    );
  }
}

/** This environment's workers: previews by their label, the rest without. */
export function workerSelector(): string {
  const env = resourceLabels("")[ENV_LABEL];
  return [
    `app.kubernetes.io/name=${POD_NAME_LABEL}`,
    env ? `${ENV_LABEL}=${env}` : `!${ENV_LABEL}`,
  ].join(",");
}

/**
 * Move every worker of this environment to the runtime image this API names.
 * Run when the API starts: a deploy may name a new image
 * (WORKFLOWS_RUNTIME_IMAGE, tagged by the runtime's content), and a worker
 * otherwise moves only on its workspace's next push. Instances starting
 * together race; the one that loses the replace (409) leaves it to the
 * winner. Returns the workspaces moved.
 */
export async function rollWorkersToRuntimeImage(
  apps?: AppsClient,
): Promise<string[]> {
  const client = apps ?? (await workflowKubeClients()).apps;
  const image = runtimeImage();
  if (!image) return [];
  const { items } = await client.listNamespacedDeployment({
    namespace: workerNamespace(),
    labelSelector: workerSelector(),
  });
  const moved: string[] = [];
  for (const deployment of items) {
    const workspaceId = deployment.metadata?.labels?.[WORKSPACE_LABEL];
    if (!workspaceId || isCurrent(deployment)) continue;
    try {
      await replaceWorker(client, workspaceId, deployment, "API started");
      moved.push(workspaceId);
    } catch (error) {
      if ((error as { code?: number } | null)?.code === 409) continue;
      logger.warn("Could not move a workflow worker to the new image", {
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return moved;
}

/** This environment's workers, by workspace, with their pod count. */
export async function listWorkers(
  apps?: AppsClient,
): Promise<Array<{ workspaceId: string; replicas: number }>> {
  const client = apps ?? (await workflowKubeClients()).apps;
  const { items } = await client.listNamespacedDeployment({
    namespace: workerNamespace(),
    labelSelector: workerSelector(),
  });
  return items.flatMap(deployment => {
    const workspaceId = deployment.metadata?.labels?.[WORKSPACE_LABEL];
    return workspaceId
      ? [{ workspaceId, replicas: deployment.spec?.replicas ?? 1 }]
      : [];
  });
}

/**
 * Set the pod count of a workspace's worker, from the count it has: 0 puts
 * it to sleep. The pod template is not touched, so pods that stay are not
 * restarted; a pod that goes finishes its steps first. Returns the count
 * before and after, or null when the workspace has no worker.
 */
export async function setWorkerReplicas(
  workspaceId: string,
  wanted: (current: number) => number,
  apps?: AppsClient,
): Promise<{ from: number; to: number } | null> {
  const client = apps ?? (await workflowKubeClients()).apps;
  const name = workerName(workspaceId);
  const namespace = workerNamespace();
  let existing: V1Deployment;
  try {
    existing = await client.readNamespacedDeployment({
      name,
      namespace,
    });
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  const from = existing.spec?.replicas ?? 1;
  const to = Math.max(0, Math.min(WORKER_MAX_REPLICAS, wanted(from)));
  if (to === from || !existing.spec) return { from, to: from };
  await client.replaceNamespacedDeployment({
    name,
    namespace,
    body: { ...existing, spec: { ...existing.spec, replicas: to } },
  });
  return { from, to };
}
