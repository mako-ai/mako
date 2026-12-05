/**
 * In-cluster Kubernetes gVisor Connector Box provider (`CONNECTOR_BOX_PROVIDER=k8s`).
 *
 * Runs each connector box as an isolated per-box Pod in `ns/mako-connectors`
 * (`CONNECTOR_BOX_NAMESPACE`) using `runtimeClassName: gvisor`, `restricted`
 * PodSecurity (`runAsNonRoot`, `readOnlyRootFilesystem`, `drop: ["ALL"]`,
 * `RuntimeDefault` seccomp, `automountServiceAccountToken: false`), and a tiny
 * zero-dependency HTTP runner (`deploy/connectors/box/runner.mjs`) reachable
 * directly over the cluster network from `mako-api`.
 *
 * Implements both `ConnectorSandboxProvider` (for `sync-box.ts`, `build-box.ts`,
 * `session-read.ts`, `registry/publish.ts`) and `BoxProvider` (for
 * `BoxScheduler`). E2B remains the default unless `CONNECTOR_BOX_PROVIDER=k8s`.
 */
import { createHash, createHmac } from "node:crypto";
import path from "node:path";
import {
  CoreV1Api,
  KubeConfig,
  type V1LocalObjectReference,
  type V1Pod,
} from "@kubernetes/client-node";
import { Agent, fetch as undiciFetch } from "undici";
import {
  commandToRun,
  type SandboxBoxLifecycle,
  type SandboxExecContext,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxFileOptions,
} from "../../../apps/sandbox/provider";
import { loggers } from "../../../logging";
import {
  boxContext,
  type BoxHandle,
  type BoxProvider,
  type ConnectorSandboxProvider,
} from "./box-provider";

const logger = loggers.connector("box-k8s");

export const CONNECTOR_BOX_POD_NAME_LABEL = "mako-connector-box";
export const CONNECTOR_BOX_COMPONENT_LABEL = "connector-box";
export const CONNECTOR_BOX_KIND_LABEL = "mako.ai/box-kind";
export const CONNECTOR_BOX_LABEL_SELECTOR = `app.kubernetes.io/name=${CONNECTOR_BOX_POD_NAME_LABEL}`;
export const CONNECTOR_BOX_LEASED_SELECTOR = `${CONNECTOR_BOX_LABEL_SELECTOR},${CONNECTOR_BOX_KIND_LABEL}=leased`;

const DEFAULT_NAMESPACE = "mako-connectors";
const DEFAULT_RUNTIME_CLASS = "gvisor";
const DEFAULT_NODE_SELECTOR: Readonly<Record<string, string>> = {
  gvisor: "true",
  "node-role.mako.ai/baremetal": "true",
};
const DEFAULT_IMAGE_PULL_SECRET = "gcp-gar-pull";
const DEFAULT_PORT = 8090;
const DEFAULT_READY_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_AGE_SECONDS = 6 * 60 * 60; // 6h activeDeadlineSeconds safety net
const PROACTIVE_REFRESH_MARGIN_SECONDS = 30 * 60; // Recreate idle sync/build pods 30m before deadline
const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const POD_POLL_INTERVAL_MS = 500;
const BOX_HOME = "/home/mako";
const BOX_SCRATCH = "/tmp/mako-scratch";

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
 * headersTimeout/bodyTimeout so long-running `/exec` calls (> 300s) are
 * governed solely by their per-command `AbortSignal.timeout`.
 */
const defaultPodFetch: typeof fetch = (input, init) =>
  undiciFetch(input as Parameters<typeof undiciFetch>[0], {
    ...(init as Parameters<typeof undiciFetch>[1]),
    dispatcher: longPollAgent(),
  }) as unknown as Promise<Response>;

// ── Env configuration (read at call time) ────────────────────────────────────

export function connectorBoxNamespace(): string {
  return process.env.CONNECTOR_BOX_NAMESPACE?.trim() || DEFAULT_NAMESPACE;
}

export function connectorBoxRuntimeClass(): string | undefined {
  const raw = process.env.CONNECTOR_BOX_RUNTIME_CLASS;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
    return trimmed;
  }
  return DEFAULT_RUNTIME_CLASS;
}

export function connectorBoxNodeSelector(): Record<string, string> {
  const raw = process.env.CONNECTOR_BOX_NODE_SELECTOR?.trim();
  if (!raw) return { ...DEFAULT_NODE_SELECTOR };
  const entries = raw
    .split(",")
    .map(pair => pair.trim())
    .filter(Boolean)
    .map(pair => {
      const eq = pair.indexOf("=");
      if (eq <= 0 || eq === pair.length - 1) {
        throw new Error(
          `Invalid CONNECTOR_BOX_NODE_SELECTOR entry "${pair}" (expected key=value)`,
        );
      }
      return [pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()] as const;
    });
  return Object.fromEntries(entries);
}

export function connectorBoxImagePullSecrets():
  V1LocalObjectReference[] | undefined {
  const raw = process.env.CONNECTOR_BOX_IMAGE_PULL_SECRET;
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

export function connectorBoxImage(): string | undefined {
  return process.env.CONNECTOR_BOX_IMAGE?.trim() || undefined;
}

export function connectorBoxPort(): number {
  const raw = Number(process.env.CONNECTOR_BOX_PORT || DEFAULT_PORT);
  return Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : DEFAULT_PORT;
}

export function connectorBoxReadyTimeoutMs(): number {
  const raw = Number(
    process.env.CONNECTOR_BOX_READY_TIMEOUT_MS || DEFAULT_READY_TIMEOUT_MS,
  );
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_READY_TIMEOUT_MS;
}

export function connectorBoxMaxAgeSeconds(): number {
  const raw = Number(
    process.env.CONNECTOR_BOX_MAX_AGE_SECONDS || DEFAULT_MAX_AGE_SECONDS,
  );
  return Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : DEFAULT_MAX_AGE_SECONDS;
}

export function connectorBoxAuthToken(podName: string): string {
  const secret = process.env.CONNECTOR_BOX_AUTH_SECRET?.trim();
  if (!secret) {
    throw new Error(
      "CONNECTOR_BOX_AUTH_SECRET must be set when CONNECTOR_BOX_PROVIDER=k8s",
    );
  }
  return createHmac("sha256", secret).update(podName).digest("hex");
}

function isConnectorBoxKey(sessionKey: string): boolean {
  return sessionKey.startsWith("connector-box:");
}

export function connectorBoxKind(
  sessionKey: string,
): "leased" | "sync" | "build" | "other" {
  if (sessionKey.startsWith("connector-box:")) return "leased";
  if (sessionKey.startsWith("connector-sync:")) return "sync";
  if (sessionKey.startsWith("connector-build:")) return "build";
  return "other";
}

function sessionHash(sessionKey: string): string {
  return createHash("sha256").update(sessionKey).digest("hex").slice(0, 16);
}

/** Deterministic DNS-1123 pod name for a sessionKey so any API replica can find it. */
export function connectorPodName(sessionKey: string): string {
  const hash = sessionHash(sessionKey);
  const slug = sessionKey
    .toLowerCase()
    .replace(/^connector-(box|sync|build):/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
  return slug ? `cbox-${slug}-${hash}` : `cbox-${hash}`;
}

/** Build the hardened gVisor Pod spec for a connector box. */
export function buildConnectorPodSpec(
  sessionKey: string,
  podName: string = connectorPodName(sessionKey),
): V1Pod {
  const image = connectorBoxImage();
  if (!image) {
    throw new Error(
      "CONNECTOR_BOX_IMAGE must be set when CONNECTOR_BOX_PROVIDER=k8s",
    );
  }
  const port = connectorBoxPort();
  const runtimeClassName = connectorBoxRuntimeClass();
  const pullSecrets = connectorBoxImagePullSecrets();
  const authToken = connectorBoxAuthToken(podName);

  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: podName,
      namespace: connectorBoxNamespace(),
      labels: {
        "app.kubernetes.io/name": CONNECTOR_BOX_POD_NAME_LABEL,
        "app.kubernetes.io/component": CONNECTOR_BOX_COMPONENT_LABEL,
        [CONNECTOR_BOX_KIND_LABEL]: connectorBoxKind(sessionKey),
        "mako.ai/box-hash": sessionHash(sessionKey),
      },
      annotations: {
        "mako.ai/session-key": sessionKey,
        "kubernetes.io/egress-bandwidth":
          process.env.CONNECTOR_BOX_EGRESS_BANDWIDTH?.trim() || "50M",
        "kubernetes.io/ingress-bandwidth":
          process.env.CONNECTOR_BOX_INGRESS_BANDWIDTH?.trim() || "100M",
      },
    },
    spec: {
      restartPolicy: "Never",
      activeDeadlineSeconds: connectorBoxMaxAgeSeconds(),
      ...(runtimeClassName ? { runtimeClassName } : {}),
      nodeSelector: connectorBoxNodeSelector(),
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
          name: "connector-box",
          image,
          imagePullPolicy: "IfNotPresent",
          ports: [{ name: "runner", containerPort: port }],
          env: [
            { name: "CONNECTOR_BOX_PORT", value: String(port) },
            { name: "MAKO_BOX_TOKEN", value: authToken },
          ],
          resources: {
            requests: {
              cpu: process.env.CONNECTOR_BOX_CPU_REQUEST?.trim() || "250m",
              memory:
                process.env.CONNECTOR_BOX_MEMORY_REQUEST?.trim() || "512Mi",
            },
            limits: {
              cpu: process.env.CONNECTOR_BOX_CPU_LIMIT?.trim() || "2",
              memory: process.env.CONNECTOR_BOX_MEMORY_LIMIT?.trim() || "2Gi",
              "ephemeral-storage":
                process.env.CONNECTOR_BOX_EPHEMERAL_STORAGE_LIMIT?.trim() ||
                "4Gi",
            },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] },
          },
          volumeMounts: [
            { name: "home", mountPath: BOX_HOME },
            { name: "tmp", mountPath: "/tmp" },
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
        { name: "home", emptyDir: { sizeLimit: "2Gi" } },
        { name: "tmp", emptyDir: { sizeLimit: "2Gi" } },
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
 * so `BoxScheduler` and `sync-box.ts` treat a disappeared/replaced pod the
 * exact same way they treat a disappeared E2B sandbox.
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
}

export interface K8sConnectorBoxDeps {
  loadCoreApi?: () => CoreV1Api;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

// ── Provider implementation ──────────────────────────────────────────────────

export class K8sConnectorBoxProvider
  implements ConnectorSandboxProvider, BoxProvider
{
  readonly id = "k8s" as const;
  /**
   * K8s connector pods enforce `restricted` PodSecurity (`runAsNonRoot: true`,
   * `drop: ["ALL"]`) inside gVisor. Isolation is per-pod at the gVisor
   * micro-kernel boundary rather than via root `runuser` inside a shared VM.
   */
  readonly supportsRunUsers = false;

  private coreApi: CoreV1Api | null = null;
  private readonly loadCoreApi: () => CoreV1Api;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  readonly boxLifecycle: SandboxBoxLifecycle;

  constructor(deps: K8sConnectorBoxDeps = {}) {
    this.loadCoreApi = deps.loadCoreApi ?? loadInClusterCoreApi;
    this.fetchImpl = deps.fetch ?? defaultPodFetch;
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? Date.now;
    this.boxLifecycle = {
      create: async (sessionKey: string) => {
        await this.ensurePod(sessionKey, { allowCreateConnectorBox: true });
      },
      pause: async (sessionKey: string) => {
        await this.destroySession(sessionKey);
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

  scratch(_ctx: SandboxExecContext): string {
    return BOX_SCRATCH;
  }

  private headersFor(podName: string, extra?: Record<string, string>) {
    const token = connectorBoxAuthToken(podName);
    return {
      authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  private async deletePod(podName: string, uid?: string): Promise<void> {
    try {
      await this.core().deleteNamespacedPod({
        name: podName,
        namespace: connectorBoxNamespace(),
        gracePeriodSeconds: 5,
        ...(uid ? { body: { preconditions: { uid } } } : {}),
      });
    } catch (error) {
      const code = statusCode(error);
      if (code === 404 || code === 409 || code === 412) return;
      throw error;
    }
  }

  private async readPod(podName: string): Promise<V1Pod | null> {
    try {
      return await this.core().readNamespacedPod({
        name: podName,
        namespace: connectorBoxNamespace(),
      });
    } catch (error) {
      if (isNotFound(error)) return null;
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
        throw sandboxGoneError(`Connector box pod ${podName} disappeared`);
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
        throw sandboxGoneError(
          `Connector box pod ${podName} entered terminal state (${pod.status?.phase || "terminating"})`,
        );
      }
      await this.sleep(POD_POLL_INTERVAL_MS);
    }
    // Delete the stuck Pending/unready pod so subsequent attempts recreate it
    // cleanly (e.g. after fixing a bad image, pull secret, or node selector).
    await this.deletePod(podName, lastUid).catch(() => undefined);
    throw sandboxGoneError(
      `Timed out after ${timeoutMs}ms waiting for connector box pod ${podName} to become Ready`,
    );
  }

  private isNearDeadline(pod: V1Pod): boolean {
    const createdAt = pod.metadata?.creationTimestamp
      ? new Date(pod.metadata.creationTimestamp).getTime()
      : 0;
    if (!createdAt) return false;
    const maxAgeSec = connectorBoxMaxAgeSeconds();
    if (maxAgeSec <= PROACTIVE_REFRESH_MARGIN_SECONDS) return false;
    const refreshThresholdMs =
      (maxAgeSec - PROACTIVE_REFRESH_MARGIN_SECONDS) * 1000;
    return this.now() - createdAt >= refreshThresholdMs;
  }

  private async ensurePod(
    sessionKey: string,
    options?: { expectSandboxId?: string; allowCreateConnectorBox?: boolean },
  ): Promise<ReadyPod> {
    const expectSandboxId = options?.expectSandboxId;
    const allowCreateConnectorBox = options?.allowCreateConnectorBox === true;
    const podName = connectorPodName(sessionKey);
    const namespace = connectorBoxNamespace();
    const existing = await this.readPod(podName);

    if (existing) {
      const existingIP = podIPOf(existing);
      if (existingIP) {
        const uid = existing.metadata?.uid || podName;
        if (expectSandboxId && uid !== expectSandboxId) {
          throw sandboxGoneError(
            `Connector box pod ${podName} was replaced (expected ${expectSandboxId}, found ${uid})`,
          );
        }
        // Proactively rotate long-lived workspace sync/build pods before
        // activeDeadlineSeconds kills an in-flight command.
        if (
          !expectSandboxId &&
          !isConnectorBoxKey(sessionKey) &&
          this.isNearDeadline(existing)
        ) {
          await this.deletePod(podName, existing.metadata?.uid);
          const waitEnd = this.now() + 15_000;
          while (this.now() < waitEnd) {
            if (!(await this.readPod(podName))) break;
            await this.sleep(POD_POLL_INTERVAL_MS);
          }
        } else {
          return { podName, podIP: existingIP, uid };
        }
      } else if (!podIsTerminal(existing)) {
        const ready = await this.waitForPodReady(
          podName,
          connectorBoxReadyTimeoutMs(),
        );
        if (expectSandboxId && ready.uid !== expectSandboxId) {
          throw sandboxGoneError(
            `Connector box pod ${podName} was replaced (expected ${expectSandboxId}, found ${ready.uid})`,
          );
        }
        return ready;
      } else {
        // Existing pod is terminal/terminating.
        if (expectSandboxId) {
          throw sandboxGoneError(
            `Pinned connector box pod ${podName} (${expectSandboxId}) is gone`,
          );
        }
        if (isConnectorBoxKey(sessionKey) && !allowCreateConnectorBox) {
          throw sandboxGoneError(
            `Connector box ${sessionKey} is gone; only its scheduler may create it.`,
          );
        }
        await this.destroySession(sessionKey);
        // Wait briefly for termination to complete so create does not 409.
        const waitEnd = this.now() + 15_000;
        while (this.now() < waitEnd) {
          if (!(await this.readPod(podName))) break;
          await this.sleep(POD_POLL_INTERVAL_MS);
        }
      }
    } else if (expectSandboxId) {
      throw sandboxGoneError(
        `Pinned connector box pod ${podName} (${expectSandboxId}) not found`,
      );
    } else if (isConnectorBoxKey(sessionKey) && !allowCreateConnectorBox) {
      throw sandboxGoneError(
        `Connector box ${sessionKey} is gone; only its scheduler may create it.`,
      );
    }

    const body = buildConnectorPodSpec(sessionKey, podName);
    try {
      await this.core().createNamespacedPod({ namespace, body });
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }

    const ready = await this.waitForPodReady(
      podName,
      connectorBoxReadyTimeoutMs(),
    );
    if (expectSandboxId && ready.uid !== expectSandboxId) {
      throw sandboxGoneError(
        `Connector box pod ${podName} was replaced (expected ${expectSandboxId}, found ${ready.uid})`,
      );
    }
    return ready;
  }

  /**
   * Perform an HTTP request to a connector pod, translating 401 (auth secret
   * rotation) and mid-flight pod termination into `SandboxNotFoundError` so
   * callers and `BoxScheduler` recover cleanly.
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
            `Connector box pod ${pod.podName} disappeared during request`,
          );
        }
      }
      throw error;
    }
    if (response.status === 401) {
      await this.deletePod(pod.podName, pod.uid).catch(() => undefined);
      throw sandboxGoneError(
        `Connector box pod ${pod.podName} rejected auth token (401); deleted for recreation`,
      );
    }
    return response;
  }

  // ── ConnectorSandboxProvider methods ─────────────────────────────────────

  async exec(
    ctxOrBox: SandboxExecContext | BoxHandle,
    command: string,
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult> {
    const ctx = "boxId" in ctxOrBox ? boxContext(ctxOrBox) : ctxOrBox;
    const pod = await this.ensurePod(ctx.sessionKey, {
      expectSandboxId: options?.expectSandboxId,
    });
    const port = connectorBoxPort();
    const { command: effectiveCommand, env: mergedEnv } = commandToRun(
      command,
      { env: options?.env, hideCommand: options?.hideCommand },
    );
    const cwd = options?.cwd
      ? path.posix.isAbsolute(options.cwd)
        ? options.cwd
        : path.posix.join(BOX_HOME, options.cwd)
      : BOX_HOME;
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
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Connector box exec failed (${response.status}): ${detail.slice(0, 500)}`,
      );
    }
    const payload = (await response.json()) as Omit<
      SandboxExecResult,
      "sandboxId"
    >;
    return { ...payload, sandboxId: pod.uid };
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
    const port = connectorBoxPort();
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
        `Connector box writeFiles failed (${response.status}): ${detail.slice(0, 500)}`,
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
    const port = connectorBoxPort();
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
        `Connector box readFile(${remotePath}) failed (${response.status}): ${detail.slice(0, 500)}`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async destroySession(sessionKey: string): Promise<void> {
    const podName = connectorPodName(sessionKey);
    try {
      await this.core().deleteNamespacedPod({
        name: podName,
        namespace: connectorBoxNamespace(),
        gracePeriodSeconds: 5,
      });
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
  }

  // ── BoxProvider methods (used by BoxScheduler) ───────────────────────────

  async lease(box: BoxHandle, _options: { template?: string }): Promise<void> {
    await this.ensurePod(boxContext(box).sessionKey, {
      allowCreateConnectorBox: true,
    });
  }

  /**
   * Non-creating authenticated liveness check: returns false if the pod does
   * not exist, is not Ready, or does not answer authenticated `/ping` within
   * `timeoutMs` (catching auth secret rotations immediately).
   */
  async ping(box: BoxHandle, timeoutMs: number): Promise<boolean> {
    const podName = connectorPodName(boxContext(box).sessionKey);
    try {
      const pod = await this.readPod(podName);
      const podIP = pod ? podIPOf(pod) : undefined;
      if (!podIP) return false;
      const port = connectorBoxPort();
      const response = await this.fetchImpl(`http://${podIP}:${port}/ping`, {
        method: "GET",
        headers: this.headersFor(podName),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * K8s pods do not pause with memory; deleting an idle pod frees cluster RAM
   * and ResourceQuota immediately. When the scheduler later tries to reuse the
   * paused record, `ping` returns false and a fresh pod is spawned cleanly.
   */
  async pause(box: BoxHandle): Promise<void> {
    await this.destroySession(boxContext(box).sessionKey);
  }

  async kill(box: BoxHandle): Promise<void> {
    await this.destroySession(boxContext(box).sessionKey);
  }

  /** K8s pods start fast from a pre-baked GAR image; snapshots are not used. */
  async snapshot(_box: BoxHandle, _name: string): Promise<string | null> {
    return null;
  }

  async deleteSnapshot(_snapshotId: string): Promise<void> {
    // No-op: K8s provider does not create snapshots.
  }

  async countRunning(): Promise<number> {
    const list = await this.core().listNamespacedPod({
      namespace: connectorBoxNamespace(),
      labelSelector: CONNECTOR_BOX_LEASED_SELECTOR,
    });
    return (list.items ?? []).filter(p => !podIsTerminal(p)).length;
  }

  /**
   * Sweep terminal or over-age connector box pods (e.g. left behind after an
   * API crash or when `CONNECTOR_BOX_LEASES` is off).
   */
  async reapOrphanedPods(
    maxAgeMs: number = connectorBoxMaxAgeSeconds() * 1000,
  ): Promise<{ deleted: string[] }> {
    const namespace = connectorBoxNamespace();
    const list = await this.core().listNamespacedPod({
      namespace,
      labelSelector: CONNECTOR_BOX_LABEL_SELECTOR,
    });
    const cutoff = this.now() - maxAgeMs;
    const deleted: string[] = [];
    for (const pod of list.items ?? []) {
      const name = pod.metadata?.name;
      if (!name || pod.metadata?.deletionTimestamp) continue;
      const createdAt = pod.metadata?.creationTimestamp
        ? new Date(pod.metadata.creationTimestamp).getTime()
        : 0;
      const expired = createdAt > 0 && createdAt < cutoff;
      const terminal =
        pod.status?.phase === "Succeeded" || pod.status?.phase === "Failed";
      if (!expired && !terminal) continue;
      try {
        await this.core().deleteNamespacedPod({
          name,
          namespace,
          gracePeriodSeconds: 5,
        });
        deleted.push(name);
      } catch (error) {
        if (!isNotFound(error)) {
          logger.warn("Could not reap orphaned connector box pod", {
            podName: name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return { deleted };
  }
}

let cachedK8sProvider: K8sConnectorBoxProvider | null = null;

export function getK8sConnectorBoxProvider(): K8sConnectorBoxProvider {
  cachedK8sProvider ??= new K8sConnectorBoxProvider();
  return cachedK8sProvider;
}
