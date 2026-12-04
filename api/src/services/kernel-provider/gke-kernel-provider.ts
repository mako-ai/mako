/**
 * GKEKernelProvider — Kubernetes notebook kernel provider supporting two auth
 * modes and two isolation modes:
 *
 * Auth modes (`kernelKubeMode()`):
 * - In-cluster ServiceAccount (`KERNEL_PROVIDER=k8s`,
 *   `KERNEL_KUBE_MODE=in-cluster`, or automatic when `KERNEL_GKE_ENDPOINT` is
 *   unset and a pod SA token is mounted) via `KubeConfig.loadFromCluster()`.
 * - GKE ADC (`KERNEL_GKE_ENDPOINT` + `KERNEL_GKE_CA_CERT`) via GoogleAuth.
 *
 * Isolation modes:
 * - Per-session isolated gVisor pods (default for `KERNEL_PROVIDER=k8s`,
 *   `KERNEL_KUBE_MODE=in-cluster`, or whenever `KERNEL_IMAGE` is set): spawns
 *   one dedicated pod per notebook session (`app.kubernetes.io/component:
 *   session-kernel`, `runtimeClassName: gvisor`, strict PodSecurity) and
 *   deletes it on `release()` so tenants NEVER share a kernel container.
 * - Legacy GKE warm-pool (`KERNEL_PROVIDER=gke` without `KERNEL_IMAGE`):
 *   claims a ready pod from the `kernel-pool` Deployment and scales it up from
 *   zero when cold.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  AppsV1Api,
  CoreV1Api,
  KubeConfig,
  type V1LocalObjectReference,
  type V1Pod,
} from "@kubernetes/client-node";
import { GoogleAuth } from "google-auth-library";

import { loggers } from "../../logging";
import type { AcquireOptions, KernelEndpoint, KernelProvider } from "./types";

const logger = loggers.api("kernel-provider-gke");

const DEFAULT_NAMESPACE = "mako-notebooks";
const DEFAULT_DEPLOYMENT = "kernel-pool";
const DEFAULT_GATEWAY_PORT = "8888";
const DEFAULT_ACQUIRE_TIMEOUT_MS = 180_000;
const IN_CLUSTER_TOKEN_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/token";
const DEFAULT_IN_CLUSTER_IMAGE_PULL_SECRET = "gcp-gar-pull";
const DEFAULT_RUNTIME_CLASS = "gvisor";
const POD_NAME_LABEL = "mako-kernel";
const POD_LABEL = `app.kubernetes.io/name=${POD_NAME_LABEL}`;
export const SESSION_KERNEL_COMPONENT = "session-kernel";
export const SESSION_KERNEL_SELECTOR = `${POD_LABEL},app.kubernetes.io/component=${SESSION_KERNEL_COMPONENT}`;
const POOL_POLL_INTERVAL_MS = 3_000;
const SESSION_POLL_INTERVAL_MS = 1_000;

export type KernelKubeMode = "in-cluster" | "gke" | "none";

let googleAuth: GoogleAuth | null = null;
function auth(): GoogleAuth {
  googleAuth ??= new GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
  });
  return googleAuth;
}

/** True when the GKE ADC provider has the endpoint/CA it needs to run. */
export function isGkeProviderConfigured(): boolean {
  return Boolean(
    process.env.KERNEL_GKE_ENDPOINT && process.env.KERNEL_GKE_CA_CERT,
  );
}

/**
 * Select how notebook kernel management authenticates to Kubernetes:
 * - `KERNEL_KUBE_MODE=in-cluster` forces in-cluster ServiceAccount auth even
 *   when `KERNEL_GKE_ENDPOINT` is still present in shared secrets.
 * - `KERNEL_KUBE_MODE=gke` forces GKE ADC auth.
 * - `KERNEL_PROVIDER=k8s` selects in-cluster auth by default.
 * - Otherwise, prefer GKE ADC when configured (`KERNEL_GKE_ENDPOINT` +
 *   `KERNEL_GKE_CA_CERT`), and fall back to in-cluster when
 *   `KERNEL_GKE_ENDPOINT` is unset and the pod's ServiceAccount token exists.
 */
export function kernelKubeMode(
  serviceAccountTokenExists: () => boolean = () =>
    existsSync(IN_CLUSTER_TOKEN_PATH),
): KernelKubeMode {
  const explicitMode = process.env.KERNEL_KUBE_MODE?.trim().toLowerCase();
  if (explicitMode === "in-cluster") return "in-cluster";
  if (explicitMode === "gke") return isGkeProviderConfigured() ? "gke" : "none";
  if (process.env.KERNEL_PROVIDER?.trim().toLowerCase() === "k8s") {
    return "in-cluster";
  }
  if (isGkeProviderConfigured()) return "gke";
  if (!process.env.KERNEL_GKE_ENDPOINT && serviceAccountTokenExists()) {
    return "in-cluster";
  }
  return "none";
}

/** True when this API instance can talk to Kubernetes (GKE ADC or in-cluster). */
export function isKernelKubeConfigured(
  serviceAccountTokenExists?: () => boolean,
): boolean {
  return kernelKubeMode(serviceAccountTokenExists) !== "none";
}

export function kernelNamespace(): string {
  return process.env.KERNEL_NAMESPACE?.trim() || DEFAULT_NAMESPACE;
}

function kernelPoolDeployment(): string {
  return process.env.KERNEL_POOL_DEPLOYMENT?.trim() || DEFAULT_DEPLOYMENT;
}

function kernelGatewayPort(): string {
  return process.env.KERNEL_GATEWAY_PORT?.trim() || DEFAULT_GATEWAY_PORT;
}

function kernelAcquireTimeoutMs(): number {
  const raw = Number(
    process.env.KERNEL_ACQUIRE_TIMEOUT_MS || DEFAULT_ACQUIRE_TIMEOUT_MS,
  );
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ACQUIRE_TIMEOUT_MS;
}

function kernelImage(): string | undefined {
  return process.env.KERNEL_IMAGE?.trim() || undefined;
}

function kernelRuntimeClass(): string | undefined {
  const raw = process.env.KERNEL_RUNTIME_CLASS?.trim();
  if (raw !== undefined) {
    if (!raw || raw.toLowerCase() === "none") return undefined;
    return raw;
  }
  return DEFAULT_RUNTIME_CLASS;
}

export function kernelNodeSelector(): Record<string, string> {
  const raw = process.env.KERNEL_NODE_SELECTOR?.trim();
  if (!raw) return { "mako.ai/pool": "kernels" };
  const entries = raw
    .split(",")
    .map(pair => pair.trim())
    .filter(Boolean)
    .map(pair => {
      const eq = pair.indexOf("=");
      if (eq <= 0 || eq === pair.length - 1) {
        throw new Error(
          `Invalid KERNEL_NODE_SELECTOR entry "${pair}" (expected key=value)`,
        );
      }
      return [pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()] as const;
    });
  return Object.fromEntries(entries);
}

export function kernelImagePullSecrets(
  mode: KernelKubeMode = kernelKubeMode(),
): V1LocalObjectReference[] | undefined {
  const raw = process.env.KERNEL_IMAGE_PULL_SECRET;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
    const names = trimmed
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
    return names.length > 0 ? names.map(name => ({ name })) : undefined;
  }
  return mode === "in-cluster"
    ? [{ name: DEFAULT_IN_CLUSTER_IMAGE_PULL_SECRET }]
    : undefined;
}

function kernelApiUrl(): string | undefined {
  const url = (
    process.env.NOTEBOOK_KERNEL_API_URL || process.env.BASE_URL
  )?.trim();
  return url ? url.replace(/\/+$/, "") : undefined;
}

function sanitizeLabelValue(value: string): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "")
    .slice(0, 63)
    .replace(/[^A-Za-z0-9]+$/g, "");
  return cleaned || "unknown";
}

export function sessionPodName(notebookId: string): string {
  const slug = notebookId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
  const suffix = randomBytes(4).toString("hex");
  return slug ? `kernel-${slug}-${suffix}` : `kernel-${suffix}`;
}

export function buildSessionPodSpec(
  opts: AcquireOptions,
  podName: string,
  mode: KernelKubeMode = kernelKubeMode(),
): V1Pod {
  const image = kernelImage();
  if (!image) {
    throw new Error(
      "KERNEL_IMAGE must be set to spawn per-session isolated kernel pods",
    );
  }
  const port = Number(kernelGatewayPort());
  const runtimeClassName = kernelRuntimeClass();
  const pullSecrets = kernelImagePullSecrets(mode);
  const apiUrl = kernelApiUrl();
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: podName,
      namespace: kernelNamespace(),
      labels: {
        "app.kubernetes.io/name": POD_NAME_LABEL,
        "app.kubernetes.io/component": SESSION_KERNEL_COMPONENT,
        "mako.ai/workspace": sanitizeLabelValue(opts.workspaceId),
        "mako.ai/notebook": sanitizeLabelValue(opts.notebookId),
      },
    },
    spec: {
      restartPolicy: "Never",
      ...(runtimeClassName ? { runtimeClassName } : {}),
      nodeSelector: kernelNodeSelector(),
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
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "kernel",
          image,
          imagePullPolicy: "IfNotPresent",
          ports: [{ name: "kernel-gw", containerPort: port }],
          env: apiUrl ? [{ name: "MAKO_API_URL", value: apiUrl }] : [],
          resources: {
            requests: { cpu: "500m", memory: "1Gi" },
            limits: { cpu: "2", memory: "8Gi" },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] },
          },
          volumeMounts: [
            { name: "home", mountPath: "/home/mako" },
            { name: "tmp", mountPath: "/tmp" },
          ],
          readinessProbe: {
            httpGet: { path: "/api", port: "kernel-gw" },
            initialDelaySeconds: 2,
            periodSeconds: 2,
          },
          livenessProbe: {
            httpGet: { path: "/api", port: "kernel-gw" },
            initialDelaySeconds: 15,
            periodSeconds: 20,
          },
        },
      ],
      volumes: [
        { name: "home", emptyDir: { sizeLimit: "8Gi" } },
        { name: "tmp", emptyDir: { sizeLimit: "2Gi" } },
      ],
    },
  };
}

function podIsReady(pod: V1Pod): boolean {
  if (pod.metadata?.deletionTimestamp) return false; // terminating
  if (pod.status?.phase !== "Running") return false;
  if (!pod.status?.podIP) return false;
  const ready = pod.status?.conditions?.find(c => c.type === "Ready");
  return ready?.status === "True";
}

function isNotFound(error: unknown): boolean {
  return (error as { code?: number } | null)?.code === 404;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Kubernetes clients for the mako-notebooks cluster, authenticated with a
 * fresh ADC token. Shared with the workflows worker Deployments
 * (`workflows/kube.ts`), which live on the same cluster.
 */
async function gkeKubeConfig(): Promise<KubeConfig> {
  const endpoint = process.env.KERNEL_GKE_ENDPOINT;
  const caData = process.env.KERNEL_GKE_CA_CERT;
  if (!endpoint || !caData) {
    throw new Error(
      "GKE kernel provider not configured (KERNEL_GKE_ENDPOINT / KERNEL_GKE_CA_CERT)",
    );
  }
  const token = await auth()
    .getClient()
    .then(c => c.getAccessToken())
    .then(t => t.token);
  if (!token) throw new Error("failed to mint a Google access token for GKE");

  const kc = new KubeConfig();
  kc.loadFromOptions({
    clusters: [{ name: "mako", server: endpoint, caData }],
    users: [{ name: "mako", token }],
    contexts: [{ name: "mako", cluster: "mako", user: "mako" }],
    currentContext: "mako",
  });
  return kc;
}

export async function gkeClients(): Promise<{
  core: CoreV1Api;
  apps: AppsV1Api;
}> {
  const kc = await gkeKubeConfig();
  return {
    core: kc.makeApiClient(CoreV1Api),
    apps: kc.makeApiClient(AppsV1Api),
  };
}

export async function kernelKubeClients(options?: {
  loadInCluster?: () => KubeConfig;
  loadGke?: () => Promise<{ core: CoreV1Api; apps: AppsV1Api }>;
  serviceAccountTokenExists?: () => boolean;
}): Promise<{ core: CoreV1Api; apps: AppsV1Api }> {
  const mode = kernelKubeMode(options?.serviceAccountTokenExists);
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

export interface GKEKernelProviderOptions {
  /** Provider name reported in session metadata ("gke" or "k8s"). */
  name?: "gke" | "k8s";
  /** Test seam: inject Kubernetes API clients. */
  getClients?: () => Promise<{ core: CoreV1Api; apps: AppsV1Api }>;
  /** Test seam: override readiness poll interval. */
  pollIntervalMs?: number;
  /** Test seam: override sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Test seam: override pod name generator. */
  generatePodName?: (notebookId: string) => string;
}

export class GKEKernelProvider implements KernelProvider {
  readonly name: "gke" | "k8s";
  private readonly getClients: () => Promise<{
    core: CoreV1Api;
    apps: AppsV1Api;
  }>;
  private readonly pollIntervalMs?: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly generatePodName: (notebookId: string) => string;

  constructor(options: GKEKernelProviderOptions = {}) {
    this.name = options.name ?? "gke";
    this.getClients = options.getClients ?? (() => kernelKubeClients());
    this.pollIntervalMs = options.pollIntervalMs;
    this.sleepFn = options.sleep ?? defaultSleep;
    this.generatePodName = options.generatePodName ?? sessionPodName;
  }

  private usesPerSessionPods(): boolean {
    return (
      this.name === "k8s" ||
      kernelKubeMode() === "in-cluster" ||
      Boolean(kernelImage())
    );
  }

  private async findReadyPoolPod(
    core: CoreV1Api,
  ): Promise<KernelEndpoint | null> {
    const list = await core.listNamespacedPod({
      namespace: kernelNamespace(),
      labelSelector: POD_LABEL,
    });
    const pod = (list.items ?? []).find(
      p =>
        p.metadata?.labels?.["app.kubernetes.io/component"] !==
          SESSION_KERNEL_COMPONENT && podIsReady(p),
    );
    const podIp = pod?.status?.podIP;
    if (!pod || !podIp) return null;
    return {
      baseUrl: `http://${podIp}:${kernelGatewayPort()}`,
      podIp,
      podName: pod.metadata?.name,
    };
  }

  /** Ensure the warm-pool Deployment has at least `min` replicas. */
  private async scaleUpTo(apps: AppsV1Api, min: number): Promise<void> {
    const namespace = kernelNamespace();
    const deployment = kernelPoolDeployment();
    const scale = await apps.readNamespacedDeploymentScale({
      name: deployment,
      namespace,
    });
    const current = scale.spec?.replicas ?? 0;
    if (current >= min) return;
    scale.spec = { ...scale.spec, replicas: min };
    await apps.replaceNamespacedDeploymentScale({
      name: deployment,
      namespace,
      body: scale,
    });
    logger.info("scaled kernel pool up", { from: current, to: min });
  }

  /**
   * Spawn a dedicated per-session gVisor pod so each notebook session runs in
   * its own isolated container (never shared across tenants or workspaces).
   */
  private async acquireSessionPod(
    core: CoreV1Api,
    opts: AcquireOptions,
  ): Promise<KernelEndpoint> {
    const namespace = kernelNamespace();
    const podName = this.generatePodName(opts.notebookId);
    const body = buildSessionPodSpec(opts, podName);
    await core.createNamespacedPod({ namespace, body });
    logger.info("spawned isolated kernel pod", {
      pod: podName,
      namespace,
      workspaceId: opts.workspaceId,
      notebookId: opts.notebookId,
    });

    const timeoutMs = kernelAcquireTimeoutMs();
    const pollMs = this.pollIntervalMs ?? SESSION_POLL_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    const port = kernelGatewayPort();

    while (Date.now() < deadline) {
      const pod = await core.readNamespacedPod({ name: podName, namespace });
      if (podIsReady(pod) && pod.status?.podIP) {
        const podIp = pod.status.podIP;
        logger.info("isolated kernel pod ready", {
          pod: podName,
          podIp,
          notebookId: opts.notebookId,
        });
        return {
          baseUrl: `http://${podIp}:${port}`,
          podIp,
          podName,
        };
      }
      const phase = pod.status?.phase;
      if (phase === "Failed" || phase === "Succeeded") {
        await core
          .deleteNamespacedPod({ name: podName, namespace })
          .catch(() => undefined);
        throw new Error(
          `kernel pod ${podName} terminated unexpectedly (phase=${phase}, reason=${pod.status?.reason ?? "unknown"})`,
        );
      }
      await this.sleepFn(pollMs);
    }

    await core
      .deleteNamespacedPod({ name: podName, namespace })
      .catch(() => undefined);
    throw new Error(
      `timed out waiting ${timeoutMs}ms for isolated kernel pod ${podName} to become ready`,
    );
  }

  async acquire(opts: AcquireOptions): Promise<KernelEndpoint> {
    const { core, apps } = await this.getClients();

    if (this.usesPerSessionPods()) {
      return this.acquireSessionPod(core, opts);
    }

    const ready = await this.findReadyPoolPod(core);
    if (ready) {
      logger.info("claimed warm kernel pod", {
        pod: ready.podName,
        notebookId: opts.notebookId,
      });
      return ready;
    }

    // Cold: scale the pool up and wait for a pod (autoscaler may add a node).
    await this.scaleUpTo(apps, 1);
    const timeoutMs = kernelAcquireTimeoutMs();
    const pollMs = this.pollIntervalMs ?? POOL_POLL_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.sleepFn(pollMs);
      const pod = await this.findReadyPoolPod(core);
      if (pod) {
        logger.info("kernel pod ready after scale-up", { pod: pod.podName });
        return pod;
      }
    }
    throw new Error(`timed out waiting ${timeoutMs}ms for a ready kernel pod`);
  }

  async release(endpoint: KernelEndpoint): Promise<void> {
    if (this.usesPerSessionPods() && endpoint.podName) {
      const { core } = await this.getClients();
      try {
        await core.deleteNamespacedPod({
          name: endpoint.podName,
          namespace: kernelNamespace(),
        });
        logger.info("deleted isolated kernel pod", { pod: endpoint.podName });
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      return;
    }
    // Warm-pool pods stay in the pool for reuse; the session service deletes
    // the kernel via the gateway, and the kernel-pool-reaper Inngest function
    // scales the pool back down once it is idle (kernel-pool-reaper.ts).
    logger.debug("release (no-op, pod stays in pool)", {
      pod: endpoint.podName,
    });
  }
}
