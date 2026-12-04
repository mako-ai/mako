/**
 * Kernel provider selection. `KERNEL_PROVIDER` picks explicitly (`k8s`, `gke`,
 * `static`); otherwise we auto-detect: a configured GKE cluster wins, else an
 * explicit `KERNEL_KUBE_MODE=in-cluster`, else a static gateway URL (dev),
 * else an auto-detected in-cluster ServiceAccount, else the provider is
 * unavailable and notebook execution reports "not configured" instead of
 * crashing.
 */
import {
  GKEKernelProvider,
  isGkeProviderConfigured,
  kernelKubeMode,
} from "./gke-kernel-provider";
import {
  StaticKernelProvider,
  isStaticProviderConfigured,
} from "./static-kernel-provider";
import type { KernelProvider } from "./types";

let cached: KernelProvider | null | undefined;

/** The active provider, or null when none is configured. Memoized. */
export function getKernelProvider(): KernelProvider | null {
  if (cached !== undefined) return cached;
  cached = resolveProvider();
  return cached;
}

function resolveProvider(): KernelProvider | null {
  const explicit = process.env.KERNEL_PROVIDER?.trim().toLowerCase();
  if (explicit === "k8s") return new GKEKernelProvider({ name: "k8s" });
  if (explicit === "gke") return new GKEKernelProvider({ name: "gke" });
  if (explicit === "static") return new StaticKernelProvider();
  if (explicit && explicit !== "auto") return null; // unknown value → disabled

  if (process.env.KERNEL_KUBE_MODE?.trim().toLowerCase() === "in-cluster") {
    return new GKEKernelProvider({ name: "k8s" });
  }
  if (isGkeProviderConfigured()) return new GKEKernelProvider({ name: "gke" });
  if (isStaticProviderConfigured()) return new StaticKernelProvider();
  if (kernelKubeMode() === "in-cluster") {
    return new GKEKernelProvider({ name: "k8s" });
  }
  return null;
}

/** Test seam: forget the memoized provider. */
export function resetKernelProviderForTests(): void {
  cached = undefined;
}

export type { KernelProvider } from "./types";
export {
  type AcquireOptions,
  type ExecuteResult,
  type KernelEndpoint,
  type KernelHandle,
  type KernelOutput,
} from "./types";
