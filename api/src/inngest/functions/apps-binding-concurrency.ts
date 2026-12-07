/**
 * Concurrency, singleton, and throttle limits for Apps data binding builds —
 * scheduled materializations (`apps-binding-refresh.ts`) and on-demand async
 * builds (`apps-binding-job.ts`).
 *
 * Scoped to the Inngest environment with keys that evaluate to the same string
 * across functions so budgets are shared, not duplicated per function:
 *
 *   - Global env cap (8): prevents thundering herds across all workspaces.
 *   - Per-workspace env cap (4): shared between scheduled and on-demand builds.
 *   - Per-binding uniqueness: enforced via `singleton: { key: "event.data.key",
 *     mode: "skip" }` on scheduled builds (drops duplicate ticks instead of
 *     queuing them) and via per-binding concurrency (1) on on-demand async jobs
 *     (queues concurrent user requests rather than dropping them).
 *   - Per-workspace throttle (15 / 1m): smooths bursts on scheduled builds.
 *
 * Note: Inngest allows at most 2 concurrency options per function
 * (`RecursiveTuple<ConcurrencyOption, 2>`), so `appsBindingMaterializeFunction`
 * pairs `[global(8), workspace(4)]` with `singleton(key, skip)` while
 * `appsBindingJobFunction` pairs `[workspace(4), per-binding(1)]`.
 *
 * Both events carry `workspaceId` and `key` (`${projectId}:${binding}`).
 */
import type { ConcurrencyOption } from "inngest/types";

export const APPS_BINDING_MATERIALIZE_EVENT = "apps/binding.materialize";

export const APPS_BINDING_GLOBAL_CONCURRENCY: ConcurrencyOption = {
  scope: "env" as const,
  key: '"apps-binding-global"',
  limit: 8,
};

export const APPS_BINDING_WORKSPACE_CONCURRENCY: ConcurrencyOption = {
  scope: "env" as const,
  key: '"apps-binding-ws:" + event.data.workspaceId',
  limit: 4,
};

export const APPS_BINDING_PER_BINDING_CONCURRENCY: ConcurrencyOption = {
  scope: "env" as const,
  key: '"apps-binding:" + event.data.key',
  limit: 1,
};

/**
 * Concurrency limits for `appsBindingMaterializeFunction` (scheduled &
 * after-publish builds): global cap (8) + shared per-workspace cap (4).
 */
export const APPS_BINDING_MATERIALIZE_CONCURRENCY: [
  ConcurrencyOption,
  ConcurrencyOption,
] = [APPS_BINDING_GLOBAL_CONCURRENCY, APPS_BINDING_WORKSPACE_CONCURRENCY];

/**
 * Deduplicate in-flight materializations per binding: if a scheduled tick
 * arrives while the same binding is already running, skip the duplicate.
 */
export const APPS_BINDING_MATERIALIZE_SINGLETON = {
  key: "event.data.key",
  mode: "skip" as const,
};

/**
 * Per-workspace throttle for binding materializations: at most 15 starts per
 * minute per workspace so large scheduled waves drain smoothly.
 */
export const APPS_BINDING_MATERIALIZE_THROTTLE = {
  limit: 15,
  period: "1m" as const,
  key: "event.data.workspaceId",
};

/**
 * Concurrency limits for `appsBindingJobFunction` (on-demand async builds):
 * shares the per-workspace cap (4) with scheduled builds, plus per-binding (1).
 */
export const APPS_BINDING_BUILD_CONCURRENCY: [
  ConcurrencyOption,
  ConcurrencyOption,
] = [APPS_BINDING_WORKSPACE_CONCURRENCY, APPS_BINDING_PER_BINDING_CONCURRENCY];
