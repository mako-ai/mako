/**
 * Scheduled refresh for Apps data bindings (Block 4 of the bindings plan).
 *
 * Schedules live IN the binding files ("-- schedule: <cron>" front matter on
 * main) — no Mongo copy of the DEFINITION. The apps index (rebuilt on every
 * push to main) carries each app's schedules as a derived column, so the
 * 15-minute tick reads one collection instead of opening every repo. It
 * emits ONE EVENT per due binding; the worker below materializes them with
 * bounded concurrency per workspace, reading the binding from git at that
 * point.
 *
 * It used to materialize inline, sequentially, inside the cron function. With
 * ~170 bindings due at once (the first sweep after a migration) and ~28 of
 * them on a 15-minute schedule, every tick re-ran those 28 first, spent the
 * whole tick on them, and never reached the tail: bindings late in project
 * order were never built while the log showed steady "materialized" lines.
 * A tick now finishes in seconds; the backlog drains in parallel; a slow or
 * broken binding delays nothing but itself.
 *
 * A release also sends these events, for the stale artifacts it went live on
 * (requestBindingRefreshes). They carry `afterPublish` and the release's
 * commit, jump the queue by the most Inngest allows, and are judged by the
 * artifact's own write time.
 */
import { createHash } from "node:crypto";
import { inngest } from "../client";
import { loadAppsIndex } from "../../apps/app-index.service";
import { loggers } from "../../logging";
import {
  appsMetadataRepo,
  toAppProjectCompat,
  type AppIndexScheduleJson,
} from "../../repositories/apps-metadata";
import {
  getBindingState,
  materializeAppBinding,
  readCommittedBinding,
  recordBindingRun,
  type AppBinding,
  type AppBindingStateDoc,
} from "../../apps/bindings.service";
import { checkBindingFreshness } from "../../apps/binding-freshness";
import { recordBindingRunStarted } from "../../apps/critical-freshness-alarm";
import { isCronDue, nextCronRunAt } from "../../services/cron-due";
import { pausedScheduleAppIds } from "../../apps/app-lifecycle.service";
import { isBindingArtifactReady } from "../../apps/deployment.service";
import { PUBLISH_ACTOR } from "../../apps/worktree.service";
import { isResourceExhaustedError } from "../../databases/retry";
import { asScheduledBinding } from "../../services/bigquery-job-priority";
import { withQueryLabels } from "../../services/bigquery-labels";

import {
  APPS_BINDING_MATERIALIZE_CONCURRENCY,
  APPS_BINDING_MATERIALIZE_EVENT,
  APPS_BINDING_MATERIALIZE_SINGLETON,
  APPS_BINDING_MATERIALIZE_THROTTLE,
} from "./apps-binding-concurrency";

const log = loggers.inngest();

export { APPS_BINDING_MATERIALIZE_EVENT };

/** Default spread window (10 minutes) for staggering scheduled binding ticks. */
export const DEFAULT_BINDING_STAGGER_MS = 10 * 60 * 1000;

/**
 * Configurable spread window for scheduled binding refresh events via
 * `APPS_BINDING_STAGGER_MS` (ms). `0` disables staggering.
 */
export function getBindingStaggerWindowMs(): number {
  const raw = process.env.APPS_BINDING_STAGGER_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_BINDING_STAGGER_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_BINDING_STAGGER_MS;
  return Math.floor(parsed);
}

/**
 * Deterministic per-binding stagger offset in `[0, spreadWindowMs)`.
 * Spreads thundering-herd cron ticks (e.g. top-of-the-hour daily schedules)
 * evenly across the window while keeping each binding at a stable offset.
 */
export function bindingStaggerOffsetMs(
  projectId: string,
  binding: string,
  spreadWindowMs: number = getBindingStaggerWindowMs(),
): number {
  if (spreadWindowMs <= 0) return 0;
  const digest = createHash("sha256")
    .update(`${projectId}:${binding}`)
    .digest();
  return digest.readUInt32BE(0) % spreadWindowMs;
}

export interface MaterializeEventData {
  workspaceId: string;
  projectId: string;
  binding: string;
  /** `${projectId}:${binding}` — the concurrency key (one build per binding). */
  key: string;
  /** Build the binding as of this commit instead of the head of main. */
  at?: string;
  /** A release went live on this binding's stale artifact. */
  afterPublish?: boolean;
  /** Which try of that rebuild this is, from 1. */
  attempt?: number;
  /** Which release queued it, so a later publish gets new event ids. */
  release?: number;
  /** The one retry of a scheduled build the warehouse ran out of resources on. */
  resourceRetry?: boolean;
  /** Delayed re-check of a scheduled build whose upstream tables were unchanged. */
  freshnessRecheck?: boolean;
  /** Which delayed freshness re-check attempt this is (1..FRESHNESS_RECHECK_MAX_ATTEMPTS). */
  freshnessRecheckAttempt?: number;
  /** Epoch ms when this freshness re-check was queued; stands down if a build landed after it. */
  freshnessRecheckQueuedAt?: number;
  /** Why this background refresh was queued (`open_refresh` for `low` tier). */
  trigger?: "schedule" | "open_refresh";
}

/**
 * Due = the binding's cron has a run after its last ATTEMPT (not its last
 * success): a binding whose query is broken would otherwise be due on every
 * tick and re-run its failing warehouse query every 15 minutes forever.
 *
 * `history` is NEWEST FIRST (recordBindingRun pushes at position 0), so the
 * last attempt is `history[0]`. Reading `history.at(-1)` here — the OLDEST
 * run — made every binding look overdue on every tick: all 173 scheduled
 * bindings re-ran their warehouse queries every 15 minutes.
 */
export function isBindingDueAt(
  binding: Pick<AppBinding, "schedule" | "timezone">,
  state: AppBindingStateDoc | null,
  now = new Date(),
): boolean {
  if (!binding.schedule) return false;
  const lastAttempt = state?.history?.[0]?.at ?? null;
  // Parse up front so an invalid cron/timezone throws even before the first
  // run (callers log-and-skip), instead of reading as "never ran → due".
  nextCronRunAt(binding.schedule, { timezone: binding.timezone });
  return isCronDue({
    cron: binding.schedule,
    timezone: binding.timezone,
    lastRunAt: lastAttempt ?? state?.lastMaterializedAt ?? null,
    now,
  });
}

/**
 * Filter indexed app schedules to the bindings due on the 15-minute background
 * cron tick. Bindings tagged `refreshTier === "low"` are skipped here — they
 * refresh on app open via `triggerLowTierOnOpenRefreshes` instead.
 */
export async function findDueScheduledBindings(
  scheduled: ReadonlyArray<{
    workspaceId: string;
    appId: string;
    schedules: AppIndexScheduleJson[];
  }>,
  options?: {
    now?: Date;
    readBindingState?: typeof getBindingState;
  },
): Promise<MaterializeEventData[]> {
  const readState = options?.readBindingState ?? getBindingState;
  const out: MaterializeEventData[] = [];
  for (const entry of scheduled) {
    const projectId = entry.appId;
    const workspaceId = entry.workspaceId.toString();
    for (const schedule of entry.schedules) {
      if (schedule.refreshTier === "low") {
        continue;
      }
      const binding = {
        schedule: schedule.cron,
        timezone: schedule.timezone,
      };
      try {
        if (
          !isBindingDueAt(
            binding,
            await readState(projectId, schedule.binding, workspaceId),
            options?.now,
          )
        ) {
          continue;
        }
      } catch (error) {
        log.warn("Invalid binding schedule", {
          projectId,
          binding: schedule.binding,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      out.push({
        workspaceId,
        projectId,
        binding: schedule.binding,
        key: `${projectId}:${schedule.binding}`,
      });
    }
  }
  return out;
}

export const appsBindingSchedulerFunction = inngest.createFunction(
  {
    id: "scheduled-apps-binding-refresh",
    name: "Scheduled Apps Binding Refresh",
    triggers: { cron: "*/15 * * * *" },
  },
  async ({ step }) => {
    // Only apps that have a project row are scheduled — the same set as
    // before the index existed (a row appears when an app is published,
    // restricted or shared). A scheduled binding in an app nobody has
    // published would otherwise re-run its warehouse query every tick for
    // no reader.
    const scheduled = (await step.run("list-scheduled", async () => {
      // The index is built on reads and pushes. A workspace nobody has
      // opened since this API deployed (its apps consumed through shares
      // only) has no rows yet, and its schedules would silently stop — so
      // bring every workspace with a published app up to date first. One
      // throttled fetch + rev-parse per workspace per tick; a no-op when
      // main has not moved.
      // Every workspace with a state row: restricted or shared apps are
      // scheduled too (a row appears when an app is published, restricted
      // or shared), not only published ones.
      const workspacesWithApps =
        await appsMetadataRepo.listDistinctProjectWorkspaceIds();
      for (const ws of workspacesWithApps) {
        try {
          await loadAppsIndex(ws);
        } catch (error) {
          log.warn("Apps index refresh failed before scheduling", {
            workspaceId: ws,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const entries = await appsMetadataRepo.listIndexEntriesWithSchedules();
      if (entries.length === 0) return [];
      const existingIds = await appsMetadataRepo.listExistingProjectIds(
        entries.map(e => e.appId),
      );
      const withRow = new Set(existingIds);
      // Unviewed apps (nobody opened them in 30 days) have their schedules
      // paused by the lifecycle job until the next open — skipped here, the
      // binding's front matter untouched (app-lifecycle.service.ts).
      const paused = await pausedScheduleAppIds();
      if (paused.size > 0) {
        log.info("Skipping paused binding schedules", {
          apps: entries.filter(e => paused.has(e.appId)).length,
        });
      }
      return entries.filter(e => withRow.has(e.appId) && !paused.has(e.appId));
    })) as unknown as Array<{
      workspaceId: string;
      appId: string;
      schedules: AppIndexScheduleJson[];
    }>;

    const due = await step.run("find-due-bindings", () =>
      findDueScheduledBindings(scheduled),
    );

    if (due.length > 0) {
      const now = Date.now();
      const spreadWindowMs = getBindingStaggerWindowMs();
      await step.sendEvent(
        "materialize",
        due.map(data => ({
          name: APPS_BINDING_MATERIALIZE_EVENT,
          data,
          ts:
            now +
            bindingStaggerOffsetMs(
              data.projectId,
              data.binding,
              spreadWindowMs,
            ),
        })),
      );
    }
    log.info("Apps binding scheduler run", {
      projects: scheduled.length,
      triggered: due.length,
    });
    return { projects: scheduled.length, triggered: due.length };
  },
);

/** Rebuild attempts for a stale artifact a release went live on. */
export const AFTER_PUBLISH_MAX_ATTEMPTS = 3;
const AFTER_PUBLISH_RETRY_DELAY_MS = 10 * 60 * 1000;
/** Releases of one commit inside this window share their refresh events. */
const AFTER_PUBLISH_RELEASE_WINDOW_MS = 5 * 60 * 1000;

function afterPublishEvent(
  project: { _id: unknown; workspaceId: unknown },
  sha: string,
  binding: string,
  attempt: number,
  release: number,
) {
  const projectId = String(project._id);
  return {
    // Two landings of one release queue one refresh per binding, not two. A
    // later publish of the same commit is a new release with new ids: Inngest
    // would drop reused ones for 24 hours, even after 3 failed attempts.
    id: `binding-refresh-${projectId}-${sha}-${binding}-${release}-${attempt}`,
    name: APPS_BINDING_MATERIALIZE_EVENT,
    data: {
      workspaceId: String(project.workspaceId),
      projectId,
      binding,
      key: `${projectId}:${binding}`,
      at: sha,
      afterPublish: true,
      attempt,
      release,
    } satisfies MaterializeEventData,
  };
}

/**
 * A stale artifact is live and its rebuild failed. Say so on the app row, where
 * app_publish_status reads it, and retry while attempts remain: viewers are
 * reading old numbers until this succeeds or the commit stops being live.
 */
async function afterPublishRebuildFailed(
  project: { _id: unknown; workspaceId: unknown },
  data: MaterializeEventData,
  error: unknown,
): Promise<void> {
  const attempt = data.attempt ?? 1;
  const message = error instanceof Error ? error.message : String(error);
  try {
    await appsMetadataRepo.setBindingRefreshError(
      data.workspaceId || String(project.workspaceId),
      data.projectId,
      data.binding,
      {
        sha: data.at ?? "",
        message: message.slice(0, 2_000),
        attempts: attempt,
        at: new Date(),
      },
    );
  } catch (writeError) {
    log.warn("Could not record a failed binding refresh", {
      projectId: data.projectId,
      binding: data.binding,
      error:
        writeError instanceof Error ? writeError.message : String(writeError),
    });
  }
  if (attempt >= AFTER_PUBLISH_MAX_ATTEMPTS || !data.at) return;
  try {
    await inngest.send({
      ...afterPublishEvent(
        project,
        data.at,
        data.binding,
        attempt + 1,
        data.release ?? 0,
      ),
      ts: Date.now() + AFTER_PUBLISH_RETRY_DELAY_MS,
    });
  } catch (sendError) {
    log.warn("Could not queue a binding refresh retry", {
      projectId: data.projectId,
      binding: data.binding,
      error: sendError instanceof Error ? sendError.message : String(sendError),
    });
  }
}

/** Wait before the one retry of a scheduled build that ran out of resources. */
export const RESOURCE_RETRY_DELAY_MS = 10 * 60 * 1000;

/**
 * Wait before a delayed re-check of a scheduled build whose upstream BigQuery
 * tables had not changed yet (e.g. a late upstream dbt run).
 */
export const FRESHNESS_RECHECK_DELAY_MS = 60 * 60 * 1000;

/**
 * Maximum number of 60-minute delayed re-checks after an `upstream_unchanged`
 * tick (covers up to 3 hours of late upstream dbt runs without looping).
 */
export const FRESHNESS_RECHECK_MAX_ATTEMPTS = 3;

function currentFreshnessRecheckAttempt(
  data: Pick<
    MaterializeEventData,
    "freshnessRecheck" | "freshnessRecheckAttempt"
  >,
): number {
  if (typeof data.freshnessRecheckAttempt === "number") {
    return data.freshnessRecheckAttempt;
  }
  return data.freshnessRecheck ? 1 : 0;
}

/**
 * Queue a delayed freshness re-check only when attempts remain (`< 3`) and the
 * binding's next scheduled cron occurrence is further away than
 * `FRESHNESS_RECHECK_DELAY_MS` (e.g. daily or multi-hour bindings). Frequent
 * bindings (<= 60m) will already re-check on their next cron tick.
 */
export function shouldQueueFreshnessRecheck(
  binding: Pick<AppBinding, "schedule" | "timezone">,
  data: Pick<
    MaterializeEventData,
    "freshnessRecheck" | "freshnessRecheckAttempt" | "trigger"
  >,
  now: Date = new Date(),
): boolean {
  if (data.trigger === "open_refresh") return false;
  if (currentFreshnessRecheckAttempt(data) >= FRESHNESS_RECHECK_MAX_ATTEMPTS) {
    return false;
  }
  if (!binding.schedule) return false;
  try {
    const nextRun = nextCronRunAt(binding.schedule, {
      timezone: binding.timezone,
      from: now,
    });
    return nextRun.getTime() - now.getTime() > FRESHNESS_RECHECK_DELAY_MS;
  } catch {
    return false;
  }
}

async function queueFreshnessRecheck(
  data: MaterializeEventData,
): Promise<void> {
  const now = Date.now();
  const nextAttempt = currentFreshnessRecheckAttempt(data) + 1;
  try {
    await inngest.send({
      id: `binding-freshness-recheck-${data.key}-${nextAttempt}-${Math.floor(now / 60_000)}`,
      name: APPS_BINDING_MATERIALIZE_EVENT,
      data: {
        workspaceId: data.workspaceId,
        projectId: data.projectId,
        binding: data.binding,
        key: data.key,
        freshnessRecheck: true,
        freshnessRecheckAttempt: nextAttempt,
        freshnessRecheckQueuedAt: now,
        ...(data.trigger ? { trigger: data.trigger } : {}),
      } satisfies MaterializeEventData,
      ts: now + FRESHNESS_RECHECK_DELAY_MS,
    });
  } catch (sendError) {
    log.warn("Could not queue a binding freshness re-check", {
      projectId: data.projectId,
      binding: data.binding,
      error: sendError instanceof Error ? sendError.message : String(sendError),
    });
  }
}

/**
 * A scheduled build failed on warehouse memory, slots or time. Queue it once
 * more in 10 minutes. Without this the binding waits for its next cron run,
 * up to a day of stale data. The retry itself never queues another.
 */
async function queueResourceRetry(data: MaterializeEventData): Promise<void> {
  const now = Date.now();
  try {
    await inngest.send({
      id: `binding-resource-retry-${data.key}-${Math.floor(now / 60_000)}`,
      name: APPS_BINDING_MATERIALIZE_EVENT,
      data: {
        workspaceId: data.workspaceId,
        projectId: data.projectId,
        binding: data.binding,
        key: data.key,
        resourceRetry: true,
        ...(data.trigger ? { trigger: data.trigger } : {}),
      } satisfies MaterializeEventData,
      ts: now + RESOURCE_RETRY_DELAY_MS,
    });
  } catch (sendError) {
    log.warn("Could not queue a binding resource retry", {
      projectId: data.projectId,
      binding: data.binding,
      error: sendError instanceof Error ? sendError.message : String(sendError),
    });
  }
}

/** A later success answers an earlier recorded failure of this binding. */
async function clearBindingRefreshError(
  workspaceId: string,
  projectId: string,
  binding: string,
): Promise<void> {
  try {
    await appsMetadataRepo.clearBindingRefreshError(
      workspaceId,
      projectId,
      binding,
    );
  } catch (error) {
    log.warn("Could not clear a failed binding refresh", {
      projectId,
      binding,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Has a scheduled event nothing to do? State saying the binding ran is not
 * enough: state is per binding NAME, so a run of another text (an after-publish
 * refresh, a reverted query) must not stand in for this text's artifact. A
 * failed last attempt does stand: a broken query must not re-run every tick.
 */
async function isScheduledBuildMoot(
  projectId: string,
  binding: AppBinding,
  state: AppBindingStateDoc | null,
): Promise<boolean> {
  if (isBindingDueAt(binding, state)) return false;
  if (state?.history?.[0]?.status === "error") return true;
  return isBindingArtifactReady(binding, { projectId, sha: "main" });
}

/**
 * Is a resource retry moot? Only when a build landed after the failure that
 * queued it. The failed attempt itself makes the binding look not due.
 */
async function isResourceRetryMoot(
  projectId: string,
  name: string,
  workspaceId?: string,
): Promise<boolean> {
  const state = await getBindingState(projectId, name, workspaceId);
  return state?.history?.[0]?.status !== "error";
}

/**
 * Is a delayed freshness re-check moot? Only when a build landed strictly
 * after the skip (or ceiling-forced build) that queued this re-check.
 */
function isFreshnessRecheckMoot(
  state: AppBindingStateDoc | null,
  queuedAt?: number,
): boolean {
  if (typeof queuedAt === "number") {
    const lastBuiltAt = state?.lastMaterializedAt?.getTime();
    if (typeof lastBuiltAt === "number" && lastBuiltAt > queuedAt) return true;
    const latestRun = state?.history?.[0];
    if (latestRun?.status === "error" && latestRun.at.getTime() > queuedAt) {
      return true;
    }
    return false;
  }
  return state?.history?.[0]?.status !== "skipped";
}

/**
 * One binding build from an event. A scheduled event is judged by the
 * binding's scheduler state and artifact. An after-publish event is judged by
 * the artifact's write time, because scheduler state is per binding name and a
 * reverted query's artifact can be old while the state says it ran today
 * (#992). It stands down once its commit stops being live.
 */
export async function runBindingMaterializeEvent(
  data: MaterializeEventData,
): Promise<
  | {
      skipped:
        | "project-gone"
        | "binding-gone"
        | "not-due"
        | "superseded"
        | "upstream_unchanged";
    }
  | { ok: true; rowCount: number }
  | { ok: false }
> {
  const { projectId, binding: name, at, afterPublish } = data;
  const projectRec = await appsMetadataRepo.findProjectById(
    projectId,
    data.workspaceId || undefined,
  );
  const project = projectRec ? toAppProjectCompat(projectRec) : null;
  if (!project) return { skipped: "project-gone" };
  if (afterPublish && project.publishedSha !== at) {
    return { skipped: "superseded" };
  }
  const startedAt = Date.now();
  void recordBindingRunStarted(projectId, name);
  try {
    // This binding's file only: reading all of them costs ~100 ms per binding
    // in the app, per build.
    const binding = await readCommittedBinding(project, name, undefined, at);
    if (!binding) return { skipped: "binding-gone" };
    // A later tick may have queued this binding again while the backlog was
    // still draining; if a build landed in between, this one is moot.
    const bindingState =
      !afterPublish && !data.resourceRetry
        ? await getBindingState(projectId, name, data.workspaceId || undefined)
        : null;
    const isOpenRefresh = data.trigger === "open_refresh";
    const isFreshnessRecheck = Boolean(
      data.freshnessRecheck || data.freshnessRecheckAttempt,
    );
    const moot = afterPublish
      ? await isBindingArtifactReady(binding, { projectId, sha: at ?? "main" })
      : data.resourceRetry
        ? await isResourceRetryMoot(
            projectId,
            name,
            data.workspaceId || undefined,
          )
        : isFreshnessRecheck
          ? isFreshnessRecheckMoot(bindingState, data.freshnessRecheckQueuedAt)
          : isOpenRefresh
            ? false
            : await isScheduledBuildMoot(projectId, binding, bindingState);
    if (moot) return { skipped: "not-due" };
    // Smart-refresh no-op gate for scheduled builds (never skips afterPublish
    // or resourceRetry): if every upstream BigQuery base table is unchanged
    // since the last materialization of this exact definition, advance the
    // check timestamp and skip scanning BigQuery / rewriting Parquet.
    // On a delayed freshnessRecheck, bypass the 24h max-skip ceiling so it
    // rebuilds ONLY when upstream tables actually changed.
    // On an initial tick that hits the 24h ceiling (`max_skip_age_exceeded`),
    // still inspect upstream metadata once so an unchanged upstream (e.g. a
    // late dbt run) queues a delayed re-check after the safety rebuild.
    let queueRecheckAfterCeilingBuild = false;
    if (!afterPublish && !data.resourceRetry) {
      try {
        const freshness = await checkBindingFreshness({
          workspaceId: project.workspaceId.toString(),
          binding,
          state: bindingState,
          ignoreMaxSkipAge: isFreshnessRecheck,
        });
        if (freshness.skip) {
          log.info("Skipping scheduled binding materialization", {
            reason: freshness.reason,
            projectId,
            binding: name,
            connectionId: binding.connectionId,
            tables: freshness.tables.length,
            maxLastModifiedAt: freshness.maxLastModifiedAt.toISOString(),
            lastMaterializedAt: freshness.lastMaterializedAt.toISOString(),
          });
          await recordBindingRun(
            projectId,
            name,
            {
              at: new Date(),
              status: "skipped",
              durationMs: Date.now() - startedAt,
              artifactKey: freshness.artifactKey,
              skipReason: freshness.reason,
            },
            project.workspaceId.toString(),
          );
          if (shouldQueueFreshnessRecheck(binding, data)) {
            await queueFreshnessRecheck(data);
          }
          return { skipped: "upstream_unchanged" };
        }
        if (
          !isFreshnessRecheck &&
          freshness.reason === "max_skip_age_exceeded" &&
          shouldQueueFreshnessRecheck(binding, data)
        ) {
          const upstreamCheck = await checkBindingFreshness({
            workspaceId: project.workspaceId.toString(),
            binding,
            state: bindingState,
            ignoreMaxSkipAge: true,
          });
          if (upstreamCheck.skip) {
            queueRecheckAfterCeilingBuild = true;
          }
        }
      } catch (freshnessError) {
        log.warn("Binding freshness check failed; proceeding with build", {
          projectId,
          binding: name,
          error:
            freshnessError instanceof Error
              ? freshnessError.message
              : String(freshnessError),
        });
      }
    }

    // Scheduled background refreshes run at BigQuery BATCH priority so they
    // yield to interactive queries and can use idle capacity. After-publish
    // refreshes stay INTERACTIVE because viewers are waiting on the new deploy.
    const runMaterialize = () => {
      const execute = () =>
        materializeAppBinding(
          project,
          name,
          afterPublish ? PUBLISH_ACTOR : "scheduler",
          { at, binding },
        );
      return isOpenRefresh
        ? withQueryLabels({ mako_trigger: "open_refresh" }, execute)
        : execute();
    };
    const result = afterPublish
      ? await runMaterialize()
      : await asScheduledBinding(runMaterialize);
    await clearBindingRefreshError(
      project.workspaceId.toString(),
      projectId,
      name,
    );
    if (queueRecheckAfterCeilingBuild) {
      await queueFreshnessRecheck(data);
    }
    return { ok: true, rowCount: result.rowCount };
  } catch (error) {
    log.warn("Scheduled binding materialization failed", {
      projectId,
      binding: name,
      afterPublish: afterPublish ?? false,
      resourceRetry: data.resourceRetry ?? false,
      error: error instanceof Error ? error.message : String(error),
    });
    if (afterPublish) await afterPublishRebuildFailed(project, data, error);
    else if (!data.resourceRetry && isResourceExhaustedError(error)) {
      await queueResourceRetry(data);
    }
    return { ok: false };
  }
}

export const appsBindingMaterializeFunction = inngest.createFunction(
  {
    id: "apps-binding-materialize",
    name: "Materialize Apps Data Binding",
    // Global env cap (8) + per-workspace cap (4, shared with on-demand async
    // builds); per-binding deduplication via singleton(skip); per-workspace
    // burst smoothing via throttle (15 / 1m).
    concurrency: APPS_BINDING_MATERIALIZE_CONCURRENCY,
    singleton: APPS_BINDING_MATERIALIZE_SINGLETON,
    throttle: APPS_BINDING_MATERIALIZE_THROTTLE,
    // A viewer already reads this stale artifact, so it goes ahead of builds
    // nobody is waiting on. Seconds, and 600 is the most Inngest accepts.
    priority: { run: "event.data.afterPublish == true ? 600 : 0" },
    // materializeAppBinding records the failure in the binding's state and
    // the next due check backs off from it; retrying here would re-run a
    // broken warehouse query for nothing. An after-publish rebuild retries a
    // bounded number of times by sending itself again. A scheduled build that
    // ran out of warehouse resources sends itself once more (queueResourceRetry).
    retries: 0,
    triggers: { event: APPS_BINDING_MATERIALIZE_EVENT },
  },
  async ({ event, step }) =>
    step.run("materialize", () =>
      runBindingMaterializeEvent(event.data as MaterializeEventData),
    ),
);

/** Queue rebuilds for the stale artifacts a release of `sha` went live on. */
export async function requestBindingRefreshes(
  project: { _id: unknown; workspaceId: unknown },
  sha: string,
  names: string[],
): Promise<void> {
  if (names.length === 0) return;
  const release = Math.floor(Date.now() / AFTER_PUBLISH_RELEASE_WINDOW_MS);
  await inngest.send(
    names.map(binding => afterPublishEvent(project, sha, binding, 1, release)),
  );
}
