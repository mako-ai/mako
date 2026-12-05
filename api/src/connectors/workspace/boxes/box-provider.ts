/**
 * `BoxProvider`: the five things the scheduler asks of a sandbox vendor
 * (RFC connector-runtime §6.8), over either the apps `SandboxProvider` seam
 * (default / E2B) or the in-cluster Kubernetes gVisor provider
 * (`CONNECTOR_BOX_PROVIDER=k8s`).
 *
 * A leased box is an ordinary sandbox session whose key is the box id, so
 * every existing command path (sync-box.ts's exec, writeFile, readFile) works
 * on it unchanged once it is handed the box's context.
 */
import {
  getSandboxProvider,
  type SandboxBoxLifecycle,
  type SandboxExecContext,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxFileOptions,
} from "../../../apps/sandbox/provider";
import { connectorBoxProviderId } from "./config";
import { getK8sConnectorBoxProvider } from "./k8s-provider";

export interface BoxHandle {
  boxId: string;
}

/** Prefixed so it never collides with a session box or a workspace sync box. */
export function boxContext(box: BoxHandle): SandboxExecContext {
  return { sessionKey: `connector-box:${box.boxId}` };
}

/**
 * The subset of `SandboxProvider` used by connector execution (`sync-box.ts`,
 * `session-read.ts`, `bundle/build-box.ts`, `registry/publish.ts`).
 */
export interface ConnectorSandboxProvider {
  readonly supportsRunUsers?: boolean;
  scratch(ctx: SandboxExecContext): string;
  exec(
    ctx: SandboxExecContext,
    command: string,
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult>;
  writeFile(
    ctx: SandboxExecContext,
    remotePath: string,
    bytes: Uint8Array,
    options?: SandboxFileOptions,
  ): Promise<void>;
  writeFiles?(
    ctx: SandboxExecContext,
    files: Array<{ path: string; bytes: Uint8Array }>,
    options?: SandboxFileOptions,
  ): Promise<void>;
  readFile(
    ctx: SandboxExecContext,
    remotePath: string,
    options?: SandboxFileOptions,
  ): Promise<Uint8Array>;
  destroySession?(sessionKey: string): Promise<void>;
  boxLifecycle?: SandboxBoxLifecycle;
}

/**
 * Resolve the active connector sandbox provider at call time.
 * Defaults to `getSandboxProvider()` (E2B / local) unless `CONNECTOR_BOX_PROVIDER=k8s`.
 */
export function getConnectorSandboxProvider(): ConnectorSandboxProvider {
  if (connectorBoxProviderId() === "k8s") {
    return getK8sConnectorBoxProvider();
  }
  return getSandboxProvider();
}

export interface BoxProvider {
  /** Make the box exist and run: create (from `template` if given) or resume. */
  lease(box: BoxHandle, options: { template?: string }): Promise<void>;
  exec(
    box: BoxHandle,
    command: string,
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult>;
  /** A cheap command. Resumes a paused box. False on any failure. */
  ping(box: BoxHandle, timeoutMs: number): Promise<boolean>;
  pause(box: BoxHandle): Promise<void>;
  kill(box: BoxHandle): Promise<void>;
  /** Null where the provider cannot snapshot. */
  snapshot(box: BoxHandle, name: string): Promise<string | null>;
  deleteSnapshot(snapshotId: string): Promise<void>;
  /**
   * Running boxes on the whole provider account, app sessions included.
   * Null where the provider has no shared limit (local).
   */
  countRunning(): Promise<number | null>;
  /** Optional provider-level orphan sweep run during scheduler `reap()`. */
  reapOrphaned?(): Promise<void>;
}

export const sandboxBoxProvider: BoxProvider = {
  async lease(box, options) {
    if (connectorBoxProviderId() === "k8s") {
      await getK8sConnectorBoxProvider().lease(box, options);
      return;
    }
    const provider = getSandboxProvider();
    if (provider.boxLifecycle) {
      await provider.boxLifecycle.create(boxContext(box).sessionKey, {
        template: options.template,
      });
    }
  },
  exec(box, command, options) {
    if (connectorBoxProviderId() === "k8s") {
      return getK8sConnectorBoxProvider().exec(box, command, options);
    }
    return getSandboxProvider().exec(boxContext(box), command, options);
  },
  async ping(box, timeoutMs) {
    if (connectorBoxProviderId() === "k8s") {
      return getK8sConnectorBoxProvider().ping(box, timeoutMs);
    }
    try {
      const result = await getSandboxProvider().exec(boxContext(box), "true", {
        timeoutMs,
      });
      return result.exitCode === 0 && !result.timedOut;
    } catch {
      return false;
    }
  },
  async pause(box) {
    if (connectorBoxProviderId() === "k8s") {
      await getK8sConnectorBoxProvider().pause(box);
      return;
    }
    await getSandboxProvider().boxLifecycle?.pause(boxContext(box).sessionKey);
  },
  async kill(box) {
    if (connectorBoxProviderId() === "k8s") {
      await getK8sConnectorBoxProvider().kill(box);
      return;
    }
    await getSandboxProvider().destroySession?.(boxContext(box).sessionKey);
  },
  async snapshot(box, name) {
    if (connectorBoxProviderId() === "k8s") {
      return getK8sConnectorBoxProvider().snapshot(box, name);
    }
    const lifecycle = getSandboxProvider().boxLifecycle;
    return lifecycle
      ? lifecycle.snapshot(boxContext(box).sessionKey, name)
      : null;
  },
  async deleteSnapshot(snapshotId) {
    if (connectorBoxProviderId() === "k8s") {
      await getK8sConnectorBoxProvider().deleteSnapshot(snapshotId);
      return;
    }
    await getSandboxProvider().boxLifecycle?.deleteSnapshot(snapshotId);
  },
  async countRunning() {
    if (connectorBoxProviderId() === "k8s") {
      return getK8sConnectorBoxProvider().countRunning();
    }
    const lifecycle = getSandboxProvider().boxLifecycle;
    return lifecycle ? lifecycle.countRunning() : null;
  },
  async reapOrphaned() {
    if (connectorBoxProviderId() === "k8s") {
      await getK8sConnectorBoxProvider().reapOrphanedPods();
    }
  },
};
