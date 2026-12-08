/**
 * In-cluster Kubernetes gVisor Apps Sandbox provider (`APPS_SANDBOX_PROVIDER=k8s`)
 * with persistent OpenEBS ZFS PVC filesystem resume.
 *
 * Each session (`<workspaceId>:<userId>`) gets:
 *   1. A durable OpenEBS ZFS PVC (`sbox-pvc-<slug>-<hash16>`, default `2Gi`,
 *      `storageClassName: openebs-zfs-pg`, `ReadWriteOnce`) mounted at `/workspace`.
 *   2. An isolated gVisor Pod (`sbox-<slug>-<hash16>`) in `ns/mako-sandboxes`
 *      (`APPS_SANDBOX_NAMESPACE`) enforcing Kubernetes `restricted` PodSecurity,
 *      `readOnlyRootFilesystem: true`, Cilium Bandwidth Manager annotations,
 *      and fail-closed per-pod HMAC bearer authentication.
 *
 * Lifecycle:
 *   - `pause(sessionKey)`: deletes ONLY the Pod (freeing 100% of CPU & RAM
 *     immediately) while keeping the ZFS PVC intact (`/workspace`, `node_modules`,
 *     git working tree, unsaved edits, Vite cache all survive).
 *   - `create(sessionKey)` / `ensurePod(sessionKey)`: creates the PVC if missing
 *     or reuses the existing ZFS PVC, spawns a fresh gVisor Pod mounting it at
 *     `/workspace` (~2-3s cold start), and restores the filesystem intact.
 *   - `kill(sessionKey)` / `destroySession(sessionKey)`: deletes BOTH Pod and
 *     PVC (404-safe).
 *   - `gcIdlePvcs()`: reaps unattached PVCs older than `APPS_SANDBOX_PVC_TTL_DAYS`
 *     (default 14 days).
 *
 * E2B remains the default unless `APPS_SANDBOX_PROVIDER=k8s`.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import path from "node:path";
import {
  CoreV1Api,
  KubeConfig,
  PatchStrategy,
  setHeaderOptions,
  type V1LocalObjectReference,
  type V1PersistentVolumeClaim,
  type V1Pod,
} from "@kubernetes/client-node";
import { Agent, fetch as undiciFetch } from "undici";
import { loggers } from "../../logging";
import { commandToRun } from "./hidden-command";
import type { AppBoxInfo } from "./e2b-fleet";
import type {
  SandboxBoxLifecycle,
  SandboxExecContext,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxFileOptions,
  SandboxProvider,
  SandboxTerminal,
} from "./provider";

const logger = loggers.api("apps-k8s-sandbox");

export const APPS_SANDBOX_POD_NAME_LABEL = "mako-apps-sandbox";
export const APPS_SANDBOX_COMPONENT_LABEL = "apps-sandbox";
export const APPS_SANDBOX_LABEL_SELECTOR = `app.kubernetes.io/name=${APPS_SANDBOX_POD_NAME_LABEL}`;

const DEFAULT_NAMESPACE = "mako-sandboxes";
const DEFAULT_RUNTIME_CLASS = "gvisor";
const DEFAULT_NODE_SELECTOR: Readonly<Record<string, string>> = {
  gvisor: "true",
  "node-role.mako.ai/baremetal": "true",
};
const DEFAULT_IMAGE_PULL_SECRET = "gcp-gar-pull";
const DEFAULT_STORAGE_CLASS = "openebs-zfs-pg";
const DEFAULT_PVC_SIZE = "2Gi";
const DEFAULT_PVC_TTL_DAYS = 14;
const DEFAULT_PORT = 8090;
const DEFAULT_PREVIEW_PORT = 5173;
const DEFAULT_READY_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_AGE_SECONDS = 6 * 60 * 60; // 6h (21600s) activeDeadlineSeconds
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const POD_POLL_INTERVAL_MS = 500;
const PREVIEW_TOKEN_TTL_MS = 4 * 60 * 60 * 1000; // 4h
const PREVIEW_TOKEN_PREFIX = "k8sp.";

export const K8S_SANDBOX_ROOT = "/workspace";
export const K8S_SANDBOX_SCRATCH = "/tmp/mako-scratch";
export const K8S_SANDBOX_HOME = "/home/mako";
export const K8S_SANDBOX_CACHE = "/home/mako/.cache";
const LAST_USED_ANNOTATION = "mako.ai/last-used-at";

let cachedLongPollAgent: Agent | null = null;

function longPollAgent(): Agent {
  cachedLongPollAgent ??= new Agent({
    headersTimeout: 0,
    bodyTimeout: 0,
    connectTimeout: 10_000,
  });
  return cachedLongPollAgent;
}

/**
 * Default fetch implementation using an undici Agent with disabled
 * headersTimeout/bodyTimeout so long-running `/exec` and PTY stream calls
 * are governed solely by their per-request AbortSignal.
 */
const defaultPodFetch: typeof fetch = (input, init) =>
  undiciFetch(input as Parameters<typeof undiciFetch>[0], {
    ...(init as Parameters<typeof undiciFetch>[1]),
    dispatcher: longPollAgent(),
  }) as unknown as Promise<Response>;

// ── Env configuration (read at call time) ────────────────────────────────────

export function appsSandboxNamespace(): string {
  return process.env.APPS_SANDBOX_NAMESPACE?.trim() || DEFAULT_NAMESPACE;
}

export function appsSandboxRuntimeClass(): string | undefined {
  const raw = process.env.APPS_SANDBOX_RUNTIME_CLASS;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
    return trimmed;
  }
  return DEFAULT_RUNTIME_CLASS;
}

export function appsSandboxNodeSelector(): Record<string, string> | undefined {
  const raw = process.env.APPS_SANDBOX_NODE_SELECTOR;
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
            `Invalid APPS_SANDBOX_NODE_SELECTOR entry "${pair}" (expected key=value)`,
          );
        }
        return [pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()] as const;
      });
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }
  return { ...DEFAULT_NODE_SELECTOR };
}

export function appsSandboxImagePullSecrets():
  V1LocalObjectReference[] | undefined {
  const raw = process.env.APPS_SANDBOX_IMAGE_PULL_SECRET;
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

export function appsSandboxImage(): string | undefined {
  return process.env.APPS_SANDBOX_IMAGE?.trim() || undefined;
}

export function appsSandboxPort(): number {
  const raw = Number(process.env.APPS_SANDBOX_PORT || DEFAULT_PORT);
  return Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : DEFAULT_PORT;
}

export function appsSandboxReadyTimeoutMs(): number {
  const raw = Number(
    process.env.APPS_SANDBOX_READY_TIMEOUT_MS || DEFAULT_READY_TIMEOUT_MS,
  );
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_READY_TIMEOUT_MS;
}

export function appsSandboxMaxAgeSeconds(): number {
  const raw = Number(
    process.env.APPS_SANDBOX_MAX_AGE_SECONDS || DEFAULT_MAX_AGE_SECONDS,
  );
  return Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : DEFAULT_MAX_AGE_SECONDS;
}

export function appsSandboxStorageClass(): string {
  return (
    process.env.APPS_SANDBOX_STORAGE_CLASS?.trim() || DEFAULT_STORAGE_CLASS
  );
}

export function appsSandboxPvcSize(): string {
  return process.env.APPS_SANDBOX_PVC_SIZE?.trim() || DEFAULT_PVC_SIZE;
}

export function appsSandboxPvcTtlDays(): number {
  const raw = Number(
    process.env.APPS_SANDBOX_PVC_TTL_DAYS || DEFAULT_PVC_TTL_DAYS,
  );
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PVC_TTL_DAYS;
}

/**
 * Optional public base URL for Mako's stateless K8s sandbox preview proxy
 * (e.g. `https://app.mako.ai`). When set, `publicUrlForPort` returns
 * `<base>/api/apps-sandbox-preview/<signed-token>/` so browsers can reach
 * Vite HTTP + WebSocket HMR without any E2B domain. When unset, returns the
 * pod's direct internal `http://<pod-ip>:<port>`.
 */
export function appsSandboxPreviewBaseUrl(): string | undefined {
  const raw = process.env.APPS_SANDBOX_PREVIEW_BASE_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : undefined;
}

function authSecret(): string {
  const secret = process.env.APPS_SANDBOX_AUTH_SECRET?.trim();
  if (!secret) {
    throw new Error(
      "APPS_SANDBOX_AUTH_SECRET must be set when APPS_SANDBOX_PROVIDER=k8s",
    );
  }
  return secret;
}

/** Fail-closed per-pod HMAC-SHA256 bearer token. */
export function appsSandboxAuthToken(podName: string): string {
  return createHmac("sha256", authSecret()).update(podName).digest("hex");
}

// ── Stateless HMAC-signed preview proxy tokens ───────────────────────────────

export interface SandboxPreviewTokenPayload {
  v: 1;
  sk: string;
  port: number;
  exp: number;
}

export function mintSandboxPreviewToken(
  sessionKey: string,
  port: number,
  nowMs: number = Date.now(),
  ttlMs: number = PREVIEW_TOKEN_TTL_MS,
): string {
  const payload: SandboxPreviewTokenPayload = {
    v: 1,
    sk: sessionKey,
    port,
    exp: nowMs + ttlMs,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = createHmac("sha256", authSecret())
    .update(`apps-sandbox-preview:${body}`)
    .digest("base64url");
  return `${PREVIEW_TOKEN_PREFIX}${body}.${sig}`;
}

export function verifySandboxPreviewToken(
  token: string,
  nowMs: number = Date.now(),
): SandboxPreviewTokenPayload | null {
  if (!token.startsWith(PREVIEW_TOKEN_PREFIX)) return null;
  const secret = process.env.APPS_SANDBOX_AUTH_SECRET?.trim();
  if (!secret) return null;
  const rest = token.slice(PREVIEW_TOKEN_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot === rest.length - 1) return null;
  const body = rest.slice(0, dot);
  const suppliedSig = rest.slice(dot + 1);
  const expectedSig = createHmac("sha256", secret)
    .update(`apps-sandbox-preview:${body}`)
    .digest("base64url");
  const a = Buffer.from(suppliedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(body, "base64url").toString("utf8"),
    ) as Partial<SandboxPreviewTokenPayload>;
    if (
      parsed.v !== 1 ||
      typeof parsed.sk !== "string" ||
      !parsed.sk ||
      typeof parsed.port !== "number" ||
      !Number.isInteger(parsed.port) ||
      parsed.port < 5173 ||
      parsed.port > 5273 ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= nowMs
    ) {
      return null;
    }
    return parsed as SandboxPreviewTokenPayload;
  } catch {
    return null;
  }
}

// ── Deterministic naming & Kubernetes specs ──────────────────────────────────

function sessionHash(sessionKey: string): string {
  return createHash("sha256").update(sessionKey).digest("hex").slice(0, 16);
}

function sessionSlug(sessionKey: string): string {
  return sessionKey
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
}

/** Deterministic DNS-1123 pod name for a sessionKey so any API replica can find it. */
export function sandboxPodName(sessionKey: string): string {
  const hash = sessionHash(sessionKey);
  const slug = sessionSlug(sessionKey);
  return slug ? `sbox-${slug}-${hash}` : `sbox-${hash}`;
}

/** Deterministic DNS-1123 PVC name for a sessionKey (survives pause/resume). */
export function sandboxPvcName(sessionKey: string): string {
  const hash = sessionHash(sessionKey);
  const slug = sessionSlug(sessionKey);
  return slug ? `sbox-pvc-${slug}-${hash}` : `sbox-pvc-${hash}`;
}

/** Build the OpenEBS ZFS PVC spec backing `/workspace` for a sandbox session. */
export function buildSandboxPvcSpec(
  sessionKey: string,
  pvcName: string = sandboxPvcName(sessionKey),
): V1PersistentVolumeClaim {
  return {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: {
      name: pvcName,
      namespace: appsSandboxNamespace(),
      labels: {
        "app.kubernetes.io/name": APPS_SANDBOX_POD_NAME_LABEL,
        "app.kubernetes.io/component": APPS_SANDBOX_COMPONENT_LABEL,
        "mako.ai/sandbox-hash": sessionHash(sessionKey),
      },
      annotations: {
        "mako.ai/session-key": sessionKey,
      },
    },
    spec: {
      accessModes: ["ReadWriteOnce"],
      storageClassName: appsSandboxStorageClass(),
      resources: {
        requests: {
          storage: appsSandboxPvcSize(),
        },
      },
    },
  };
}

/** Build the hardened gVisor Pod spec for an Apps sandbox mounting its ZFS PVC. */
export function buildSandboxPodSpec(
  sessionKey: string,
  podName: string = sandboxPodName(sessionKey),
  pvcName: string = sandboxPvcName(sessionKey),
): V1Pod {
  const image = appsSandboxImage();
  if (!image) {
    throw new Error(
      "APPS_SANDBOX_IMAGE must be set when APPS_SANDBOX_PROVIDER=k8s",
    );
  }
  const port = appsSandboxPort();
  const runtimeClassName = appsSandboxRuntimeClass();
  const nodeSelector = appsSandboxNodeSelector();
  const pullSecrets = appsSandboxImagePullSecrets();
  const authToken = appsSandboxAuthToken(podName);

  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: podName,
      namespace: appsSandboxNamespace(),
      labels: {
        "app.kubernetes.io/name": APPS_SANDBOX_POD_NAME_LABEL,
        "app.kubernetes.io/component": APPS_SANDBOX_COMPONENT_LABEL,
        "mako.ai/sandbox-hash": sessionHash(sessionKey),
      },
      annotations: {
        "mako.ai/session-key": sessionKey,
        "kubernetes.io/egress-bandwidth":
          process.env.APPS_SANDBOX_EGRESS_BANDWIDTH?.trim() || "50M",
        "kubernetes.io/ingress-bandwidth":
          process.env.APPS_SANDBOX_INGRESS_BANDWIDTH?.trim() || "100M",
      },
    },
    spec: {
      restartPolicy: "Never",
      activeDeadlineSeconds: appsSandboxMaxAgeSeconds(),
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
          name: "apps-sandbox",
          image,
          imagePullPolicy: "IfNotPresent",
          ports: [
            { name: "runner", containerPort: port },
            { name: "preview", containerPort: DEFAULT_PREVIEW_PORT },
          ],
          env: [
            { name: "APPS_SANDBOX_PORT", value: String(port) },
            { name: "MAKO_SANDBOX_TOKEN", value: authToken },
          ],
          resources: {
            requests: {
              cpu: process.env.APPS_SANDBOX_CPU_REQUEST?.trim() || "250m",
              memory:
                process.env.APPS_SANDBOX_MEMORY_REQUEST?.trim() || "512Mi",
            },
            limits: {
              cpu: process.env.APPS_SANDBOX_CPU_LIMIT?.trim() || "2",
              memory: process.env.APPS_SANDBOX_MEMORY_LIMIT?.trim() || "2Gi",
              "ephemeral-storage":
                process.env.APPS_SANDBOX_EPHEMERAL_STORAGE_LIMIT?.trim() ||
                "4Gi",
            },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] },
          },
          volumeMounts: [
            { name: "workspace", mountPath: K8S_SANDBOX_ROOT },
            { name: "tmp", mountPath: "/tmp" },
            { name: "home", mountPath: K8S_SANDBOX_HOME },
          ],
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
          name: "workspace",
          persistentVolumeClaim: { claimName: pvcName },
        },
        { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
        { name: "home", emptyDir: { sizeLimit: "1Gi" } },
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

/**
 * Error recognized by `isSandboxGone` (`name === "SandboxNotFoundError"`),
 * so callers handle a disappeared/replaced K8s pod identically to E2B.
 */
function sandboxGoneError(message: string): Error {
  const error = new Error(message);
  error.name = "SandboxNotFoundError";
  return error;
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
  createdAtMs: number;
}

function previewTokenTtlMs(): number {
  return Math.max(
    PREVIEW_TOKEN_TTL_MS,
    (appsSandboxMaxAgeSeconds() + 3600) * 1000,
  );
}

function podCreatedAtMs(pod: V1Pod, fallbackNow: number): number {
  const ts = pod.metadata?.creationTimestamp;
  if (!ts) return fallbackNow;
  const parsed = new Date(ts).getTime();
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackNow;
}

function parseCpuCores(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (trimmed.endsWith("m")) {
    const n = Number(trimmed.slice(0, -1));
    return Number.isFinite(n) && n > 0 ? n / 1000 : fallback;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseMemoryMB(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  const match = /^([0-9]+(?:\.[0-9]+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(trimmed);
  if (!match) return fallback;
  const n = Number(match[1]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  switch (match[2]) {
    case "Ti":
      return Math.round(n * 1024 * 1024);
    case "Gi":
      return Math.round(n * 1024);
    case "Mi":
      return Math.round(n);
    case "Ki":
      return Math.round(n / 1024);
    case "T":
      return Math.round(n * 1_000_000);
    case "G":
      return Math.round(n * 1_000);
    case "M":
      return Math.round(n);
    case "K":
      return Math.round(n / 1_000);
    default:
      return Math.round(n / (1024 * 1024));
  }
}

export interface K8sAppsSandboxDeps {
  loadCoreApi?: () => CoreV1Api;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface GcIdlePvcsResult {
  scanned: number;
  deleted: string[];
  kept: string[];
  errors: Array<{ pvcName: string; error: string }>;
}

// ── Provider implementation ──────────────────────────────────────────────────

export class K8sAppsSandboxProvider implements SandboxProvider {
  readonly id = "k8s" as const;
  /**
   * K8s sandbox pods enforce `restricted` PodSecurity (`runAsNonRoot: true`,
   * `drop: ["ALL"]`) inside gVisor. Isolation is per-pod at the gVisor
   * micro-kernel boundary rather than via root `runuser`.
   */
  readonly supportsRunUsers = false;

  private coreApi: CoreV1Api | null = null;
  private readonly loadCoreApi: () => CoreV1Api;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  readonly boxLifecycle: SandboxBoxLifecycle;

  constructor(deps: K8sAppsSandboxDeps = {}) {
    this.loadCoreApi = deps.loadCoreApi ?? loadInClusterCoreApi;
    this.fetchImpl = deps.fetch ?? defaultPodFetch;
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? Date.now;
    this.boxLifecycle = {
      create: async (sessionKey: string) => {
        await this.ensurePod(sessionKey);
      },
      pause: async (sessionKey: string) => {
        await this.pause(sessionKey);
      },
      snapshot: async () => "",
      deleteSnapshot: async () => undefined,
      countRunning: () => this.countRunning(),
    };
  }

  private core(): CoreV1Api {
    this.coreApi ??= this.loadCoreApi();
    return this.coreApi;
  }

  root(_ctx: SandboxExecContext): string {
    return K8S_SANDBOX_ROOT;
  }

  scratch(_ctx: SandboxExecContext): string {
    return K8S_SANDBOX_SCRATCH;
  }

  private headersFor(podName: string, extra?: Record<string, string>) {
    const token = appsSandboxAuthToken(podName);
    return {
      authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  private async readPod(podName: string): Promise<V1Pod | null> {
    try {
      return await this.core().readNamespacedPod({
        name: podName,
        namespace: appsSandboxNamespace(),
      });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  private async readPvc(
    pvcName: string,
  ): Promise<V1PersistentVolumeClaim | null> {
    try {
      return await this.core().readNamespacedPersistentVolumeClaim({
        name: pvcName,
        namespace: appsSandboxNamespace(),
      });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  private async waitForPvcDeleted(
    pvcName: string,
    timeoutMs = 30_000,
  ): Promise<void> {
    const deadline = this.now() + timeoutMs;
    while (this.now() < deadline) {
      const current = await this.readPvc(pvcName);
      if (!current) return;
      if (!current.metadata?.deletionTimestamp) return;
      await this.sleep(POD_POLL_INTERVAL_MS);
    }
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for terminating PVC ${pvcName} to finish deleting`,
    );
  }

  private async touchPvcLastUsed(pvcName: string): Promise<void> {
    const core = this.core();
    if (typeof core.patchNamespacedPersistentVolumeClaim !== "function") return;
    try {
      await core.patchNamespacedPersistentVolumeClaim(
        {
          name: pvcName,
          namespace: appsSandboxNamespace(),
          body: {
            metadata: {
              annotations: {
                [LAST_USED_ANNOTATION]: new Date(this.now()).toISOString(),
              },
            },
          },
        },
        setHeaderOptions("Content-Type", PatchStrategy.MergePatch),
      );
    } catch (error) {
      // Best effort: older RBAC or race with deletion must not break sandbox ops.
      logger.warn("Failed to touch K8s Apps sandbox PVC last-used-at", {
        pvcName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async ensurePvc(sessionKey: string): Promise<string> {
    const pvcName = sandboxPvcName(sessionKey);
    const existing = await this.readPvc(pvcName);
    if (existing && !existing.metadata?.deletionTimestamp) {
      return pvcName;
    }
    if (existing?.metadata?.deletionTimestamp) {
      await this.waitForPvcDeleted(pvcName);
    }
    const body = buildSandboxPvcSpec(sessionKey, pvcName);
    if (body.metadata) {
      body.metadata.annotations = {
        ...body.metadata.annotations,
        [LAST_USED_ANNOTATION]: new Date(this.now()).toISOString(),
      };
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.core().createNamespacedPersistentVolumeClaim({
          namespace: appsSandboxNamespace(),
          body,
        });
        return pvcName;
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        const current = await this.readPvc(pvcName);
        if (current && !current.metadata?.deletionTimestamp) {
          return pvcName;
        }
        if (current?.metadata?.deletionTimestamp) {
          await this.waitForPvcDeleted(pvcName);
          continue;
        }
      }
    }
    throw new Error(`Failed to create sandbox PVC ${pvcName} after retries`);
  }

  private async deletePodOnly(podName: string, uid?: string): Promise<boolean> {
    try {
      await this.core().deleteNamespacedPod({
        name: podName,
        namespace: appsSandboxNamespace(),
        gracePeriodSeconds: 5,
        ...(uid ? { body: { preconditions: { uid } } } : {}),
      });
      return true;
    } catch (error) {
      const code = statusCode(error);
      if (code === 404 || code === 409 || code === 412) return false;
      throw error;
    }
  }

  private async deletePvc(pvcName: string): Promise<boolean> {
    try {
      await this.core().deleteNamespacedPersistentVolumeClaim({
        name: pvcName,
        namespace: appsSandboxNamespace(),
      });
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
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
        throw sandboxGoneError(`Apps sandbox pod ${podName} disappeared`);
      }
      lastUid = pod.metadata?.uid || lastUid;
      const podIP = podIPOf(pod);
      if (podIP) {
        return {
          podName,
          podIP,
          uid: pod.metadata?.uid || podName,
          createdAtMs: podCreatedAtMs(pod, this.now()),
        };
      }
      if (podIsTerminal(pod)) {
        throw sandboxGoneError(
          `Apps sandbox pod ${podName} entered terminal state (${pod.status?.phase || "terminating"})`,
        );
      }
      await this.sleep(POD_POLL_INTERVAL_MS);
    }
    await this.deletePodOnly(podName, lastUid).catch(() => undefined);
    throw sandboxGoneError(
      `Timed out after ${timeoutMs}ms waiting for apps sandbox pod ${podName} to become Ready`,
    );
  }

  private async ensurePod(
    sessionKey: string,
    options?: { expectSandboxId?: string },
  ): Promise<ReadyPod> {
    const expectSandboxId = options?.expectSandboxId;
    const podName = sandboxPodName(sessionKey);
    const namespace = appsSandboxNamespace();
    const existing = await this.readPod(podName);

    if (existing) {
      const existingIP = podIPOf(existing);
      if (existingIP) {
        const uid = existing.metadata?.uid || podName;
        if (expectSandboxId && uid !== expectSandboxId) {
          throw sandboxGoneError(
            `Apps sandbox pod ${podName} was replaced (expected ${expectSandboxId}, found ${uid})`,
          );
        }
        return {
          podName,
          podIP: existingIP,
          uid,
          createdAtMs: podCreatedAtMs(existing, this.now()),
        };
      }
      if (!podIsTerminal(existing)) {
        const ready = await this.waitForPodReady(
          podName,
          appsSandboxReadyTimeoutMs(),
        );
        if (expectSandboxId && ready.uid !== expectSandboxId) {
          throw sandboxGoneError(
            `Apps sandbox pod ${podName} was replaced (expected ${expectSandboxId}, found ${ready.uid})`,
          );
        }
        return ready;
      }
      // Existing pod is terminal/terminating: delete ONLY the pod (preserve PVC).
      if (expectSandboxId) {
        throw sandboxGoneError(
          `Pinned apps sandbox pod ${podName} (${expectSandboxId}) is gone`,
        );
      }
      await this.deletePodOnly(podName, existing.metadata?.uid);
      const waitEnd = this.now() + 15_000;
      while (this.now() < waitEnd) {
        if (!(await this.readPod(podName))) break;
        await this.sleep(POD_POLL_INTERVAL_MS);
      }
    } else if (expectSandboxId) {
      throw sandboxGoneError(
        `Pinned apps sandbox pod ${podName} (${expectSandboxId}) not found`,
      );
    }

    // Ensure durable ZFS PVC exists (creating if absent, reusing if resumed).
    const pvcName = await this.ensurePvc(sessionKey);
    void this.touchPvcLastUsed(pvcName);
    const body = buildSandboxPodSpec(sessionKey, podName, pvcName);
    try {
      await this.core().createNamespacedPod({ namespace, body });
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }

    const ready = await this.waitForPodReady(
      podName,
      appsSandboxReadyTimeoutMs(),
    );
    if (expectSandboxId && ready.uid !== expectSandboxId) {
      throw sandboxGoneError(
        `Apps sandbox pod ${podName} was replaced (expected ${expectSandboxId}, found ${ready.uid})`,
      );
    }
    return ready;
  }

  /**
   * Perform an HTTP request to a sandbox pod, translating 401 (auth secret
   * rotation) and mid-flight pod termination into `SandboxNotFoundError`.
   */
  private async fetchPod(
    pod: ReadyPod,
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, init);
    } catch (error) {
      if (
        !(error instanceof Error && error.name === "TimeoutError") &&
        !(error instanceof Error && error.name === "AbortError")
      ) {
        const current = await this.readPod(pod.podName).catch(() => undefined);
        if (
          current === null ||
          (current &&
            (podIsTerminal(current) ||
              (current.metadata?.uid && current.metadata.uid !== pod.uid)))
        ) {
          throw sandboxGoneError(
            `Apps sandbox pod ${pod.podName} disappeared during request`,
          );
        }
      }
      throw error;
    }
    if (response.status === 401) {
      await this.deletePodOnly(pod.podName, pod.uid).catch(() => undefined);
      throw sandboxGoneError(
        `Apps sandbox pod ${pod.podName} rejected auth token (401); deleted for recreation`,
      );
    }
    return response;
  }

  private resolveCwd(cwd?: string): string {
    if (!cwd || cwd === ".") return K8S_SANDBOX_ROOT;
    const resolved = path.posix.isAbsolute(cwd)
      ? path.posix.normalize(cwd)
      : path.posix.normalize(path.posix.join(K8S_SANDBOX_ROOT, cwd));
    if (
      resolved !== K8S_SANDBOX_ROOT &&
      !resolved.startsWith(`${K8S_SANDBOX_ROOT}/`)
    ) {
      throw new Error(`cwd escapes the session root: ${JSON.stringify(cwd)}`);
    }
    return resolved;
  }

  // ── SandboxProvider methods ──────────────────────────────────────────────

  /**
   * True if EITHER a non-terminal Pod exists OR the durable ZFS PVC exists
   * (paused session with intact `/workspace`). Never creates or resumes.
   */
  async hasSession(ctx: SandboxExecContext): Promise<boolean> {
    const pod = await this.readPod(sandboxPodName(ctx.sessionKey));
    if (pod && !podIsTerminal(pod)) return true;
    const pvc = await this.readPvc(sandboxPvcName(ctx.sessionKey));
    return Boolean(pvc && !pvc.metadata?.deletionTimestamp);
  }

  /** True iff the Pod is Running and Ready right now. Never creates or resumes. */
  async isRunning(ctx: SandboxExecContext): Promise<boolean> {
    const pod = await this.readPod(sandboxPodName(ctx.sessionKey));
    return Boolean(pod && podIPOf(pod));
  }

  async runState(
    ctx: SandboxExecContext,
  ): Promise<"running" | "not-running" | "unknown"> {
    try {
      return (await this.isRunning(ctx)) ? "running" : "not-running";
    } catch {
      return "unknown";
    }
  }

  private async throwIfMissingCwd(
    response: Response,
    fallbackCwd: string,
  ): Promise<void> {
    if (response.status !== 422) return;
    const text = await response.text().catch(() => "");
    try {
      const parsed = JSON.parse(text) as { code?: string; cwd?: string };
      if (parsed.code === "MISSING_CWD") {
        throw new Error(`cwd '${parsed.cwd || fallbackCwd}' does not exist`);
      }
    } catch (error) {
      if (
        error instanceof Error &&
        /cwd '.*' does not exist/i.test(error.message)
      ) {
        throw error;
      }
    }
    throw new Error(
      `Apps sandbox request rejected (422): ${text.slice(0, 500)}`,
    );
  }

  async exec(
    ctx: SandboxExecContext,
    command: string,
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult> {
    const pod = await this.ensurePod(ctx.sessionKey, {
      expectSandboxId: options?.expectSandboxId,
    });
    const port = appsSandboxPort();
    const { command: effectiveCommand, env: mergedEnv } = commandToRun(
      command,
      { env: options?.env, hideCommand: options?.hideCommand },
    );
    const cwd = this.resolveCwd(options?.cwd);
    const timeoutMs = options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const env = Object.keys(mergedEnv).length > 0 ? mergedEnv : undefined;

    const response = await this.fetchPod(
      pod,
      `http://${pod.podIP}:${port}/exec`,
      {
        method: "POST",
        headers: this.headersFor(pod.podName, {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          command: effectiveCommand,
          cwd,
          env,
          timeoutMs,
        }),
        signal: AbortSignal.timeout(timeoutMs + 15_000),
      },
    );
    if (!response.ok) {
      await this.throwIfMissingCwd(response, cwd);
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Apps sandbox exec failed (${response.status}): ${detail.slice(0, 500)}`,
      );
    }
    const payload = (await response.json()) as Omit<
      SandboxExecResult,
      "sandboxId"
    >;
    return { ...payload, sandboxId: pod.uid };
  }

  async execDetached(
    ctx: SandboxExecContext,
    command: string,
    options?: SandboxExecOptions,
  ): Promise<void> {
    const pod = await this.ensurePod(ctx.sessionKey, {
      expectSandboxId: options?.expectSandboxId,
    });
    const port = appsSandboxPort();
    const { command: effectiveCommand, env: mergedEnv } = commandToRun(
      command,
      { env: options?.env, hideCommand: options?.hideCommand },
    );
    const cwd = this.resolveCwd(options?.cwd);
    const env = Object.keys(mergedEnv).length > 0 ? mergedEnv : undefined;

    const response = await this.fetchPod(
      pod,
      `http://${pod.podIP}:${port}/exec-detached`,
      {
        method: "POST",
        headers: this.headersFor(pod.podName, {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          command: effectiveCommand,
          cwd,
          env,
        }),
        signal: AbortSignal.timeout(options?.timeoutMs ?? 30_000),
      },
    );
    if (!response.ok) {
      await this.throwIfMissingCwd(response, cwd);
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Apps sandbox execDetached failed (${response.status}): ${detail.slice(0, 500)}`,
      );
    }
  }

  async writeFile(
    ctx: SandboxExecContext,
    remotePath: string,
    bytes: Uint8Array,
    options?: SandboxFileOptions,
  ): Promise<void> {
    await this.writeFiles(ctx, [{ path: remotePath, bytes }], options);
  }

  async writeFiles(
    ctx: SandboxExecContext,
    files: Array<{ path: string; bytes: Uint8Array }>,
    options?: SandboxFileOptions,
  ): Promise<void> {
    if (files.length === 0) return;
    const pod = await this.ensurePod(ctx.sessionKey, {
      expectSandboxId: options?.expectSandboxId,
    });
    const port = appsSandboxPort();
    const response = await this.fetchPod(
      pod,
      `http://${pod.podIP}:${port}/files`,
      {
        method: "POST",
        headers: this.headersFor(pod.podName, {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          files: files.map(f => ({
            path: f.path,
            dataBase64: Buffer.from(f.bytes).toString("base64"),
          })),
        }),
        signal: AbortSignal.timeout(60_000),
      },
    );
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Apps sandbox writeFiles failed (${response.status}): ${detail.slice(0, 500)}`,
      );
    }
  }

  async readFile(
    ctx: SandboxExecContext,
    remotePath: string,
    options?: SandboxFileOptions,
  ): Promise<Uint8Array> {
    const pod = await this.ensurePod(ctx.sessionKey, {
      expectSandboxId: options?.expectSandboxId,
    });
    const port = appsSandboxPort();
    const response = await this.fetchPod(
      pod,
      `http://${pod.podIP}:${port}/file?path=${encodeURIComponent(remotePath)}`,
      {
        method: "GET",
        headers: this.headersFor(pod.podName),
        signal: AbortSignal.timeout(60_000),
      },
    );
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Apps sandbox readFile(${remotePath}) failed (${response.status}): ${detail.slice(0, 500)}`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async keepAlive(_ctx: SandboxExecContext, _ms: number): Promise<void> {
    // K8s pods do not use E2B's idle timer; lifecycle is managed by Mako's
    // idle pause sweep and activeDeadlineSeconds.
  }

  /**
   * Direct internal pod URL (`http://<pod-ip>:<port>`), ensuring the pod is
   * running. Used by in-cluster callers and as the default when no public
   * preview proxy base URL is configured.
   */
  async getHost(ctx: SandboxExecContext, port: number): Promise<string> {
    const pod = await this.ensurePod(ctx.sessionKey);
    return `http://${pod.podIP}:${port}`;
  }

  /**
   * Non-creating internal pod URL (`http://<pod-ip>:<port>`), or null when
   * the pod is not running.
   */
  async peekHost(
    ctx: SandboxExecContext,
    port: number,
  ): Promise<string | null> {
    const podIP = await this.resolvePodIp(ctx.sessionKey);
    return podIP ? `http://${podIP}:${port}` : null;
  }

  /** Non-creating lookup of a running pod's cluster IP for a sessionKey. */
  async resolvePodIp(sessionKey: string): Promise<string | null> {
    const pod = await this.readPod(sandboxPodName(sessionKey));
    return (pod ? podIPOf(pod) : undefined) ?? null;
  }

  async publicUrlForPort(
    ctx: SandboxExecContext,
    port: number,
  ): Promise<string> {
    const pod = await this.ensurePod(ctx.sessionKey);
    const proxyBase = appsSandboxPreviewBaseUrl();
    if (proxyBase) {
      const token = mintSandboxPreviewToken(
        ctx.sessionKey,
        port,
        pod.createdAtMs,
        previewTokenTtlMs(),
      );
      return `${proxyBase}/api/apps-sandbox-preview/${token}/`;
    }
    return `http://${pod.podIP}:${port}`;
  }

  async peekPublicUrlForPort(
    ctx: SandboxExecContext,
    port: number,
  ): Promise<string | null> {
    const pod = await this.readPod(sandboxPodName(ctx.sessionKey));
    const podIP = pod ? podIPOf(pod) : undefined;
    if (!pod || !podIP) return null;
    const proxyBase = appsSandboxPreviewBaseUrl();
    if (proxyBase) {
      const token = mintSandboxPreviewToken(
        ctx.sessionKey,
        port,
        podCreatedAtMs(pod, this.now()),
        previewTokenTtlMs(),
      );
      return `${proxyBase}/api/apps-sandbox-preview/${token}/`;
    }
    return `http://${podIP}:${port}`;
  }

  async openTerminal(
    ctx: SandboxExecContext,
    opts: Parameters<SandboxProvider["openTerminal"]>[1],
  ): Promise<SandboxTerminal> {
    const pod = await this.ensurePod(ctx.sessionKey);
    const port = appsSandboxPort();
    const cwd = this.resolveCwd(opts.cwd);
    const base = `http://${pod.podIP}:${port}`;

    const createRes = await this.fetchPod(pod, `${base}/pty`, {
      method: "POST",
      headers: this.headersFor(pod.podName, {
        "content-type": "application/json",
      }),
      body: JSON.stringify({ cwd, cols: opts.cols, rows: opts.rows }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!createRes.ok) {
      await this.throwIfMissingCwd(createRes, cwd);
      const detail = await createRes.text().catch(() => "");
      throw new Error(
        `Apps sandbox openTerminal failed (${createRes.status}): ${detail.slice(0, 500)}`,
      );
    }
    const { id, pid } = (await createRes.json()) as {
      id: string;
      pid: number;
    };

    const streamAbort = new AbortController();
    let exited = false;
    const reportExit = (reason: string) => {
      if (exited) return;
      exited = true;
      opts.onExit?.(reason);
    };

    // Stream PTY stdout asynchronously until EOF or abort.
    void (async () => {
      try {
        const streamRes = await this.fetchImpl(`${base}/pty/${id}/stream`, {
          method: "GET",
          headers: this.headersFor(pod.podName),
          signal: streamAbort.signal,
        });
        if (!streamRes.ok || !streamRes.body) {
          reportExit(`terminal stream failed (${streamRes.status})`);
          return;
        }
        const reader = streamRes.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) opts.onData(value);
        }
        reportExit("the shell exited");
      } catch (error) {
        if (!streamAbort.signal.aborted) {
          reportExit(error instanceof Error ? error.message : String(error));
        }
      }
    })();

    let inputChain: Promise<void> = Promise.resolve();
    const postInput = (data: Uint8Array): Promise<void> => {
      const copy = Buffer.from(data);
      const next = inputChain.then(async () => {
        const res = await this.fetchImpl(`${base}/pty/${id}/input`, {
          method: "POST",
          headers: this.headersFor(pod.podName, {
            "content-type": "application/octet-stream",
          }),
          body: copy,
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          throw new Error(`Apps sandbox PTY input failed (${res.status})`);
        }
      });
      inputChain = next.catch(() => undefined);
      return next;
    };

    return {
      pid,
      write: postInput,
      interrupt: async () => {
        await postInput(new Uint8Array([3])); // Ctrl-C (ETX)
      },
      resize: async (cols: number, rows: number) => {
        await this.fetchImpl(`${base}/pty/${id}/resize`, {
          method: "POST",
          headers: this.headersFor(pod.podName, {
            "content-type": "application/json",
          }),
          body: JSON.stringify({ cols, rows }),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
      },
      close: async () => {
        streamAbort.abort();
        await this.fetchImpl(`${base}/pty/${id}`, {
          method: "DELETE",
          headers: this.headersFor(pod.podName),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
        reportExit("closed");
      },
    };
  }

  /**
   * Run a command against an already-Ready pod WITHOUT waiting, creating, or
   * deleting it. Used by the idle sweep's running-work probe so a temporarily
   * NotReady pod (e.g. CPU-saturated build) is never deleted on timeout.
   *
   * Returns `null` when the pod is already gone, terminal, or replaced.
   * Throws when the pod exists and is non-terminal but NotReady (so the sweep
   * treats the probe as failed and keeps the pod running).
   */
  async execIfReady(
    sessionKey: string,
    command: string,
    options?: { timeoutMs?: number; expectSandboxId?: string },
  ): Promise<SandboxExecResult | null> {
    const podName = sandboxPodName(sessionKey);
    const pod = await this.readPod(podName);
    if (!pod || podIsTerminal(pod)) return null;
    const uid = pod.metadata?.uid || podName;
    if (options?.expectSandboxId && uid !== options.expectSandboxId) {
      return null;
    }
    const podIP = podIPOf(pod);
    if (!podIP) {
      throw new Error(`Apps sandbox pod ${podName} is not Ready`);
    }
    const port = appsSandboxPort();
    const timeoutMs = options?.timeoutMs ?? 15_000;
    const response = await this.fetchImpl(`http://${podIP}:${port}/exec`, {
      method: "POST",
      headers: this.headersFor(podName, {
        "content-type": "application/json",
      }),
      body: JSON.stringify({
        command,
        cwd: K8S_SANDBOX_ROOT,
        timeoutMs,
      }),
      signal: AbortSignal.timeout(timeoutMs + 5_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Apps sandbox probe exec failed (${response.status}): ${detail.slice(0, 500)}`,
      );
    }
    const payload = (await response.json()) as Omit<
      SandboxExecResult,
      "sandboxId"
    >;
    return { ...payload, sandboxId: uid };
  }

  /**
   * Pause a sandbox: deletes ONLY the Pod (freeing 100% of CPU & RAM),
   * keeping the OpenEBS ZFS PVC intact so `/workspace` survives resume.
   * When `expectedUid` is supplied, Kubernetes only deletes the pod if its UID
   * still matches (preventing a race with a concurrent resume).
   */
  async pause(sessionKey: string, expectedUid?: string): Promise<boolean> {
    const podName = sandboxPodName(sessionKey);
    const pvcName = sandboxPvcName(sessionKey);
    const deleted = await this.deletePodOnly(podName, expectedUid);
    if (deleted) {
      await this.touchPvcLastUsed(pvcName);
      logger.info("K8s Apps sandbox paused (pod deleted, ZFS PVC kept)", {
        sessionKey,
        podName,
        pvcName,
      });
    }
    return deleted;
  }

  /**
   * Kill a sandbox completely: deletes BOTH the Pod and its OpenEBS ZFS PVC
   * (404-safe).
   */
  async kill(sessionKey: string): Promise<void> {
    const podName = sandboxPodName(sessionKey);
    const pvcName = sandboxPvcName(sessionKey);
    await this.deletePodOnly(podName);
    await this.deletePvc(pvcName);
    logger.info("K8s Apps sandbox killed (pod + ZFS PVC deleted)", {
      sessionKey,
      podName,
      pvcName,
    });
  }

  async destroySession(sessionKey: string): Promise<void> {
    await this.kill(sessionKey);
  }

  async describe(ctx: SandboxExecContext): Promise<{
    sandboxId: string;
    startedAt: string | null;
  } | null> {
    const pod = await this.readPod(sandboxPodName(ctx.sessionKey));
    if (!pod || !podIPOf(pod)) return null;
    const startedAt = pod.status?.startTime
      ? new Date(pod.status.startTime).toISOString()
      : pod.metadata?.creationTimestamp
        ? new Date(pod.metadata.creationTimestamp).toISOString()
        : null;
    return {
      sandboxId: pod.metadata?.uid || pod.metadata?.name || ctx.sessionKey,
      startedAt,
    };
  }

  async sessionSandboxIds(ctx: SandboxExecContext): Promise<string[]> {
    const pod = await this.readPod(sandboxPodName(ctx.sessionKey));
    if (!pod || !podIPOf(pod)) return [];
    const uid = pod.metadata?.uid || pod.metadata?.name;
    return uid ? [uid] : [];
  }

  async countRunning(): Promise<number> {
    const list = await this.core().listNamespacedPod({
      namespace: appsSandboxNamespace(),
      labelSelector: APPS_SANDBOX_LABEL_SELECTOR,
    });
    return (list.items ?? []).filter(p => Boolean(podIPOf(p))).length;
  }

  /**
   * Fleet view of K8s apps sandboxes for the idle sweep & usage metrics:
   * Ready pods are reported as `running`, and unattached durable ZFS PVCs
   * (paused sessions) are reported as `paused`. Never creates or resumes.
   */
  async listAppBoxes(): Promise<AppBoxInfo[]> {
    const namespace = appsSandboxNamespace();
    const [podList, pvcList] = await Promise.all([
      this.core().listNamespacedPod({
        namespace,
        labelSelector: APPS_SANDBOX_LABEL_SELECTOR,
      }),
      this.core().listNamespacedPersistentVolumeClaim({
        namespace,
        labelSelector: APPS_SANDBOX_LABEL_SELECTOR,
      }),
    ]);

    const out: AppBoxInfo[] = [];
    const runningSessionKeys = new Set<string>();

    for (const pod of podList.items ?? []) {
      if (podIsTerminal(pod) || !podIPOf(pod)) continue;
      const sessionKey = pod.metadata?.annotations?.["mako.ai/session-key"];
      if (!sessionKey) continue;
      runningSessionKeys.add(sessionKey);
      const startedAtRaw =
        pod.status?.startTime ?? pod.metadata?.creationTimestamp;
      const limits = pod.spec?.containers?.[0]?.resources?.limits;
      out.push({
        sandboxId: pod.metadata?.uid || pod.metadata?.name || sessionKey,
        sessionKey,
        state: "running",
        startedAt: startedAtRaw ? new Date(startedAtRaw) : new Date(this.now()),
        cpuCount: parseCpuCores(limits?.cpu, 2),
        memoryMB: parseMemoryMB(limits?.memory, 2048),
      });
    }

    for (const pvc of pvcList.items ?? []) {
      if (pvc.metadata?.deletionTimestamp) continue;
      const sessionKey = pvc.metadata?.annotations?.["mako.ai/session-key"];
      if (!sessionKey || runningSessionKeys.has(sessionKey)) continue;
      const startedAtRaw =
        pvc.metadata?.annotations?.[LAST_USED_ANNOTATION] ??
        pvc.metadata?.creationTimestamp;
      out.push({
        sandboxId: pvc.metadata?.uid || pvc.metadata?.name || sessionKey,
        sessionKey,
        state: "paused",
        startedAt: startedAtRaw ? new Date(startedAtRaw) : new Date(this.now()),
        cpuCount: 0,
        memoryMB: 0,
      });
    }

    return out;
  }

  /**
   * Garbage-collect unattached OpenEBS ZFS PVCs older than
   * `APPS_SANDBOX_PVC_TTL_DAYS` (default 14 days). Never deletes a PVC
   * currently mounted by any non-terminal Pod.
   */
  async gcIdlePvcs(options?: {
    ttlDays?: number;
    dryRun?: boolean;
  }): Promise<GcIdlePvcsResult> {
    const namespace = appsSandboxNamespace();
    const ttlDays = options?.ttlDays ?? appsSandboxPvcTtlDays();
    const ttlMs = ttlDays * 24 * 60 * 60 * 1000;
    const now = this.now();

    const [pvcList, podList] = await Promise.all([
      this.core().listNamespacedPersistentVolumeClaim({
        namespace,
        labelSelector: APPS_SANDBOX_LABEL_SELECTOR,
      }),
      this.core().listNamespacedPod({
        namespace,
        labelSelector: APPS_SANDBOX_LABEL_SELECTOR,
      }),
    ]);

    const attachedPvcs = new Set<string>();
    const terminalPodsByPvc = new Map<string, V1Pod[]>();
    for (const pod of podList.items ?? []) {
      const terminal = podIsTerminal(pod);
      for (const vol of pod.spec?.volumes ?? []) {
        const claim = vol.persistentVolumeClaim?.claimName;
        if (!claim) continue;
        if (terminal) {
          const list = terminalPodsByPvc.get(claim) ?? [];
          list.push(pod);
          terminalPodsByPvc.set(claim, list);
        } else {
          attachedPvcs.add(claim);
        }
      }
    }

    const result: GcIdlePvcsResult = {
      scanned: 0,
      deleted: [],
      kept: [],
      errors: [],
    };

    for (const pvc of pvcList.items ?? []) {
      const name = pvc.metadata?.name;
      if (!name) continue;
      if (pvc.metadata?.deletionTimestamp) {
        // Self-heal a PVC stuck in Terminating due to a lingering terminal pod.
        if (!options?.dryRun && !attachedPvcs.has(name)) {
          for (const pod of terminalPodsByPvc.get(name) ?? []) {
            const podName = pod.metadata?.name;
            if (podName) {
              await this.deletePodOnly(podName, pod.metadata?.uid).catch(
                () => undefined,
              );
            }
          }
        }
        continue;
      }
      result.scanned += 1;

      if (attachedPvcs.has(name)) {
        result.kept.push(name);
        continue;
      }

      const lastUsedRaw =
        pvc.metadata?.annotations?.[LAST_USED_ANNOTATION] ??
        pvc.metadata?.creationTimestamp;
      const lastUsedAt = lastUsedRaw ? new Date(lastUsedRaw).getTime() : 0;
      if (
        !lastUsedAt ||
        !Number.isFinite(lastUsedAt) ||
        now - lastUsedAt < ttlMs
      ) {
        result.kept.push(name);
        continue;
      }

      if (options?.dryRun) {
        result.deleted.push(name);
        continue;
      }

      // Re-check live pod attachments right before deleting so a concurrent
      // resume cannot lose its PVC. Collect any terminal pod still referencing
      // this PVC so we delete it first — otherwise kubernetes.io/pvc-protection
      // leaves the PVC stuck in Terminating.
      const terminalPodsToDelete = new Map<string, string | undefined>();
      for (const pod of terminalPodsByPvc.get(name) ?? []) {
        const podName = pod.metadata?.name;
        if (podName) terminalPodsToDelete.set(podName, pod.metadata?.uid);
      }
      const sessionKey = pvc.metadata?.annotations?.["mako.ai/session-key"];
      if (sessionKey) {
        const livePod = await this.readPod(sandboxPodName(sessionKey)).catch(
          () => null,
        );
        if (livePod && !podIsTerminal(livePod)) {
          result.kept.push(name);
          continue;
        }
        if (livePod?.metadata?.name && podIsTerminal(livePod)) {
          terminalPodsToDelete.set(livePod.metadata.name, livePod.metadata.uid);
        }
      }

      try {
        let podDeleteRace = false;
        for (const [podName, uid] of terminalPodsToDelete) {
          const deletedPod = await this.deletePodOnly(podName, uid);
          if (!deletedPod) {
            // 404/409/412: pod disappeared or its UID changed (concurrent
            // resume replaced it). Keep the PVC for this run.
            podDeleteRace = true;
            break;
          }
        }
        if (podDeleteRace) {
          result.kept.push(name);
          continue;
        }
        const deleted = await this.deletePvc(name);
        if (deleted) result.deleted.push(name);
      } catch (error) {
        result.errors.push({
          pvcName: name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return result;
  }
}

export const k8sAppsSandboxProvider = new K8sAppsSandboxProvider();
