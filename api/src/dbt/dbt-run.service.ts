/**
 * dbt run lifecycle helpers shared by the routes, the Inngest scheduler,
 * and the agent's server tools. The trigger path always creates the run
 * document first (so callers get a runId immediately) and then hands
 * execution to the Inngest executor via "dbt/run.requested".
 */

import { Types } from "mongoose";
import { inngest } from "../inngest/client";
import {
  dbtRepo,
  type DbtRunStatus,
  type DbtJobRecord,
  type DbtRunRecord,
} from "../repositories/dbt";
import { assertAdhocDbtRunAllowed } from "./dbt-environments.service";
import {
  commitTimeOf,
  getCheckoutBranch,
  resolveWorkingTreeCommit,
} from "./dbt-working-tree.service";
import { parseDbtCommands } from "./commands";
import { cancelLocalRun, drainActiveRuns } from "./dbt-run-registry";
import {
  chooseRunLane,
  dbtRunQueueKeys,
  type DbtRunLane,
} from "./dbt-run-queue";
import type { AdhocDbtResult } from "./dbt-project.service";
import { loggers } from "../logging";
import { retryActor, withActorNames, type DbtRunActor } from "./run-actor";

const TERMINAL_DBT_RUN_STATUSES: ReadonlySet<DbtRunStatus> = new Set([
  "success",
  "error",
  "cancelled",
]);

/**
 * May this finished run's manifest become the project's prod state (the
 * `--defer` / Slim CI baseline)? Only when it built the COMMITTED default
 * branch into the prod-like environment. A laptop overlay, an agent's
 * working tree or a PR head is not what prod runs, even when it ran against
 * the prod environment (a read-only `dbt test --env prod` is allowed).
 */
export function promotesProdManifest(
  run: Pick<DbtRunRecord, "gitBranch" | "workingTreeUserId" | "localOverlay"> &
    Partial<Pick<DbtRunRecord, "deploysAfterRun" | "lane">>,
  ranInProdLikeEnvironment: boolean,
): boolean {
  if (!ranInProdLikeEnvironment) return false;
  if (run.localOverlay || run.workingTreeUserId) return false;
  // A fast-lane run (a short scheduled job) runs alongside the default lane.
  // It builds a slice of the project, and its manifest could land after a
  // full build's and roll prod state back. Only the default lane promotes.
  if (run.lane === "fast") return false;
  // A pre-deploy build (`state:modified+,+<model>`) builds only the changed
  // models apps read. Its manifest would mark every OTHER changed model as
  // built, and the next push's state:modified+ would skip it.
  if (run.deploysAfterRun) return false;
  return !run.gitBranch || run.gitBranch === "main";
}

/**
 * Where a finished prod run's manifest sits in commit order: the committer
 * time of its pinned `sourceSha`, else the run's creation time (a run that
 * predates the pin, or a commit this instance cannot read).
 */
export async function prodManifestOrderKey(
  run: { workspaceId: { toString(): string }; createdAt: Date } & Partial<
    Pick<DbtRunRecord, "sourceSha">
  >,
): Promise<Date> {
  if (run.sourceSha) {
    const at = await commitTimeOf(
      { workspaceId: run.workspaceId },
      run.sourceSha,
    );
    if (at) return at;
  }
  return run.createdAt;
}

/**
 * Promote a manifest to the project's prod state, compare-and-set on commit
 * order. Inngest does not finish runs in trigger order, so an older commit's
 * run can finish after a newer one: it must not overwrite the newer manifest.
 * Promotes when the project has no order key yet (first promotion, or a
 * project promoted before the key existed) or when `committedAt` is the same
 * or later (a rebuild of the same commit refreshes it). Returns whether it
 * promoted.
 */
export async function promoteProdManifest(params: {
  projectId: Types.ObjectId | string;
  manifestKey: string;
  committedAt: Date;
  sourceSha?: string;
  runId?: string;
}): Promise<boolean> {
  const projectId = String(params.projectId);
  if (await dbtRepo.promoteProdManifest({ ...params, projectId })) return true;
  logger.info("Skipped stale prod manifest promotion", {
    projectId: projectId.toString(),
    runId: params.runId,
    sourceSha: params.sourceSha,
    committedAt: params.committedAt.toISOString(),
  });
  return false;
}

export function isTerminalDbtRunStatus(status: DbtRunStatus): boolean {
  return TERMINAL_DBT_RUN_STATUSES.has(status);
}

const logger = loggers.api("dbt-run");

/**
 * How long an ad-hoc run may sit in "queued" before the read-side watchdog
 * declares it failed. With no sibling run executing in the run's lane of the
 * project, the executor claims a run within seconds, so anything still queued
 * past this window (and with nothing running ahead of it) means the event was never
 * delivered — worker down, or events not routed to this env (branch/preview).
 *
 * This is a fast, interactive complement to the cron `dbtRunSweeperFunction`,
 * which is the authoritative backstop (6h) and the only path that finalizes
 * *scheduled* job runs (it also mirrors job-health stats). We intentionally do
 * NOT fast-fail job runs here to avoid that stat drift.
 */
const QUEUE_TIMEOUT_MS = Number(process.env.DBT_QUEUE_TIMEOUT_MS) || 5 * 60_000;

type ReconcilableRun = {
  _id: Types.ObjectId | string;
  projectId?: Types.ObjectId | string;
  jobId?: Types.ObjectId | string;
  status: string;
  /** Absent on runs that predate lanes: the default lane. */
  lane?: DbtRunLane | null;
  createdAt?: Date;
  startedAt?: Date;
  error?: string;
  completedAt?: Date;
};

export function isStaleQueued(
  run: ReconcilableRun,
  now: number = Date.now(),
  timeoutMs: number = QUEUE_TIMEOUT_MS,
): boolean {
  if (run.status !== "queued" || run.startedAt) return false;
  const created = run.createdAt ? new Date(run.createdAt).getTime() : 0;
  return created > 0 && now - created > timeoutMs;
}

/**
 * Finalize an ad-hoc run stuck in "queued" past QUEUE_TIMEOUT_MS as an error,
 * so the run card / Runs view never spin forever on a lost event. Guards:
 *
 *  - **Ad-hoc only.** Scheduled job runs (jobId set) are left to the cron
 *    sweeper, which mirrors job-health stats; failing them here would drift.
 *  - **No sibling executing in its lane.** The executor serializes per
 *    project and lane (concurrency limit 1 / `<projectId>:<lane>`), so a
 *    queued run with a peer already `running` in the same lane is
 *    legitimately waiting its turn — never fail those. A peer in the other
 *    lane does not hold this run's slot.
 *  - **Guarded write** on `status: "queued"`, mutually exclusive with the
 *    executor's `mark-running` claim, so a last-moment pickup is never clobbered.
 *
 * Returns the (possibly patched) run for immediate display.
 */
export async function reconcileStaleQueuedRun<T extends ReconcilableRun>(
  run: T,
  opts: { persist?: boolean } = {},
): Promise<T> {
  // `persist: false` makes this a read-only projection for GET responses — it
  // computes the terminal status to display but performs no write. Mutating on
  // a read path is surprising and means read-only viewers would trigger writes;
  // the cron sweeper is the single writer for stale runs.
  const persist = opts.persist ?? true;
  if (!isStaleQueued(run)) return run;
  // Scheduled job runs are the cron sweeper's responsibility (+ stat mirroring).
  if (run.jobId) return run;
  // Still waiting behind its lane's concurrency lock? Not a lost event.
  if (run.projectId) {
    const peerRunning = await dbtRepo.runExists({
      projectId: String(run.projectId),
      status: "running",
      excludeRunId: String(run._id),
      lane: run.lane ?? "default",
    });
    if (peerRunning) return run;
  }

  const completedAt = new Date();
  const error =
    `Run timed out in "queued" after ${Math.round(QUEUE_TIMEOUT_MS / 1000)}s — ` +
    `the dbt worker never picked it up. The Inngest worker may be unavailable, ` +
    `or "dbt/run.requested" events are not being routed to this environment.`;

  if (!persist) {
    return { ...run, status: "error", error, completedAt } as T;
  }

  const updated = await dbtRepo.updateRun(
    String(run._id),
    { status: "error", error, completedAt },
    { status: "queued" },
  );
  if (!updated) return run;
  await releaseHeldDeploys(run._id);

  logger.warn("dbt run timed out in queued; finalized as error", {
    event: "dbt.run.queue_timeout",
    runId: run._id.toString(),
    queueTimeoutMs: QUEUE_TIMEOUT_MS,
  });
  return { ...run, status: "error", error, completedAt } as T;
}

/**
 * A run reached a terminal status: request the app deploys it held back, if
 * any. Every path that finalizes a run calls this; the release itself is
 * claimed once on the run doc. Lazy import: apps code depends on this module.
 */
export async function releaseHeldDeploys(
  runId: Types.ObjectId | string,
  opts: { anyStatus?: boolean } = {},
): Promise<string[]> {
  const { releaseDeploysAfterRun } = await import("../apps/dbt-before-deploy");
  return releaseDeploysAfterRun(runId, opts);
}

/** Batch variant — only touches the DB for runs that are actually stale. */
export async function reconcileStaleQueuedRuns<T extends ReconcilableRun>(
  runs: T[],
  opts: { persist?: boolean } = {},
): Promise<T[]> {
  return Promise.all(
    runs.map(run =>
      isStaleQueued(run) ? reconcileStaleQueuedRun(run, opts) : run,
    ),
  );
}

/**
 * Mark a freshly-created run as failed when we cannot even hand it to the
 * executor (e.g. inngest.send throws). Guarded on "queued" so it never clobbers
 * a run that somehow already started.
 */
async function failUnenqueuedRun(runId: string, cause: unknown): Promise<void> {
  const message = cause instanceof Error ? cause.message : String(cause);
  await dbtRepo
    .updateRun(
      runId,
      {
        status: "error",
        error: `Failed to enqueue dbt run: ${message}`,
        completedAt: new Date(),
      },
      { status: "queued" },
    )
    .catch(() => {
      /* best-effort: the original send error is what we surface */
    });
}

export interface DbtRunCiContext {
  prNumber: number;
  headSha: string;
  headRef: string;
  baseRef: string;
  owner: string;
  repo: string;
  installationId?: number;
}

export async function triggerDbtRun(params: {
  workspaceId: string;
  projectId: string;
  jobId?: string;
  environment: string;
  commands: string[];
  trigger: "schedule" | "manual" | "agent" | "ci";
  triggeredBy: string;
  /** Who started the run (run-actor.ts). Every creation path sets it. */
  actor: DbtRunActor;
  /**
   * Branch whose committed base tree the run builds (repo-bound projects).
   * Defaults to the project default branch; CI runs pass the PR head.
   */
  gitBranch?: string;
  /**
   * Build this user's working tree (checkout + drafts) instead of a
   * committed base tree — agent verification builds of uncommitted work.
   */
  workingTreeUserId?: string;
  /**
   * Ad-hoc/agent runs: execute with `--defer --state <last prod manifest>`
   * so unselected refs resolve to the production build instead of requiring
   * the whole upstream DAG in the target schema. No-op when the project has
   * no prod manifest yet. Job/CI runs configure defer on the job / CI config
   * instead of here.
   */
  deferToProduction?: boolean;
  /**
   * A laptop checkout (`mako dbt run`): build the stored overlay over its
   * base commit instead of any branch. `label` is the display-only source
   * ("local checkout on feat/x").
   */
  localOverlay?: {
    key: string;
    baseSha?: string;
    files: number;
    deletes: number;
    label: string;
  };
  /** PR context for CI runs (trigger === "ci"). */
  ci?: DbtRunCiContext;
  /**
   * When set (scheduled runs), collapse onto an already-active run for the
   * same job instead of stacking a new one — the executor only runs one run
   * per job at a time, so overlapping schedule ticks would otherwise queue
   * up redundant work (dbt Cloud skips overlapping scheduled runs likewise).
   */
  skipIfActive?: boolean;
  /**
   * Build this commit of `gitBranch` (default: the default branch) instead of
   * the branch's tip at trigger time. Deploy-on-push passes the pushed sha.
   */
  sourceSha?: string;
  /** App deploys this run's end releases (apps/dbt-before-deploy.ts). */
  deploysAfterRun?: { workspaceId: string; appIds: string[]; sha: string };
}): Promise<DbtRunRecord> {
  // Validate before persisting anything — bad commands never reach a run doc.
  const parsedCommands = parseDbtCommands(params.commands);

  const project = await dbtRepo.findProjectById(
    params.projectId,
    params.workspaceId,
  );

  // Ad-hoc (non-job, non-CI) runs on repo-connected projects build a
  // working tree — refuse warehouse writes into the protected prod-like
  // environment so uncommitted drafts can never deploy to prod. Jobs and CI
  // (which build committed trees) are the only paths allowed to write there.
  const isAdhocRun =
    !params.jobId && params.trigger !== "ci" && params.trigger !== "schedule";
  if (isAdhocRun && project) {
    assertAdhocDbtRunAllowed(project, params.environment, parsedCommands);
  }

  // Display-only provenance: which git branch this run's source tree comes
  // from. Working-tree runs (workingTreeUserId) record that user's session
  // branch; explicit-branch runs record it directly; everything else (jobs,
  // deploys) builds the default branch of the workspace repo.
  const sourceBranch =
    params.localOverlay?.label ??
    params.gitBranch ??
    (project
      ? await getCheckoutBranch(project, params.workingTreeUserId)
      : undefined);

  if (params.skipIfActive && params.jobId) {
    const active = await dbtRepo.findLatestRun({
      jobId: params.jobId,
      status: ["queued", "running"],
    });
    if (active) return active;
  }

  // Pin the tree now: building "the branch" per command would build whatever
  // the executing instance last fetched, and could change between commands.
  const sourceSha =
    params.sourceSha ??
    (project && !params.localOverlay
      ? ((await resolveWorkingTreeCommit(project, {
          branch: params.gitBranch,
          userId: params.workingTreeUserId,
        })) ?? undefined)
      : undefined);

  // Short scheduled jobs run in the fast lane; every other run waits in the
  // default lane (dbt-run-queue.ts).
  const lane = await chooseRunLane({
    trigger: params.trigger,
    jobId: params.jobId,
  });

  const run = await dbtRepo.createRun({
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    jobId: params.jobId,
    environment: params.environment,
    commands: params.commands,
    status: "queued",
    trigger: params.trigger,
    triggeredBy: params.triggeredBy,
    actor: await withActorNames(params.actor),
    lane,
    gitBranch: params.gitBranch,
    workingTreeUserId: params.workingTreeUserId,
    sourceBranch,
    sourceSha,
    deferToProduction: params.deferToProduction,
    ...(params.localOverlay
      ? {
          localOverlay: {
            key: params.localOverlay.key,
            baseSha: params.localOverlay.baseSha,
            files: params.localOverlay.files,
            deletes: params.localOverlay.deletes,
          },
        }
      : {}),
    ci: params.ci,
    // On the doc before the event is sent: the executor may finish first.
    ...(params.deploysAfterRun
      ? { deploysAfterRun: params.deploysAfterRun }
      : {}),
  });

  try {
    await inngest.send({
      name: "dbt/run.requested",
      data: {
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        runId: run._id.toString(),
        jobId: params.jobId,
        // Concurrency keys: one run per project lane, one run per job.
        ...dbtRunQueueKeys({
          projectId: params.projectId,
          runId: run._id.toString(),
          jobId: params.jobId,
          lane,
        }),
        // Starts the 60-minute cap on held app deploys (dbt-run.ts).
        ...(params.deploysAfterRun ? { holdsDeploys: true } : {}),
      },
    });
  } catch (sendError) {
    await failUnenqueuedRun(run._id, sendError);
    throw sendError;
  }

  return run;
}

/**
 * Persist a COMPLETED synchronous ad-hoc command (IDE Run button / command
 * bar) into dbt_runs so editor runs share the same history, run detail, and
 * provenance UI as agent/job runs. Written post-hoc with a terminal status —
 * it never goes through the executor, so there is no queued/running state,
 * no cancel plumbing, and no sweeper interaction. Best-effort: a write
 * failure must never fail the run the user already got results for.
 */
export async function recordCompletedAdhocDbtRun(params: {
  workspaceId: string;
  projectId: string;
  environment: string;
  command: string;
  triggeredBy: string;
  actor: DbtRunActor;
  /** Caller whose working tree the command built (repo-bound projects). */
  workingTreeUserId?: string;
  /** Caller's checkout branch at run time (display-only provenance). */
  sourceBranch?: string;
  deferToProduction?: boolean;
  startedAt: Date;
  result: Pick<
    AdhocDbtResult,
    "success" | "exitCode" | "logs" | "stepResults"
  > &
    Partial<Pick<AdhocDbtResult, "warnings">>;
}): Promise<DbtRunRecord | null> {
  try {
    const completedAt = new Date();
    return await dbtRepo.createRun({
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      environment: params.environment,
      commands: [params.command],
      status: params.result.success ? "success" : "error",
      trigger: "manual",
      triggeredBy: params.triggeredBy,
      actor: await withActorNames(params.actor),
      workingTreeUserId: params.workingTreeUserId,
      sourceBranch: params.sourceBranch,
      deferToProduction: params.deferToProduction,
      startedAt: params.startedAt,
      completedAt,
      durationMs: completedAt.getTime() - params.startedAt.getTime(),
      ...(params.result.success
        ? {}
        : {
            error: `dbt command "${params.command}" exited with code ${params.result.exitCode}`,
          }),
      logs: params.result.logs,
      stepResults: params.result.stepResults,
      ...(params.result.warnings?.length
        ? { warnings: params.result.warnings }
        : {}),
    });
  } catch (error) {
    logger.warn("Failed to record completed ad-hoc dbt run", {
      error,
      projectId: params.projectId,
    });
    return null;
  }
}

export async function triggerDbtJobRun(params: {
  workspaceId: string;
  job: Pick<DbtJobRecord, "environment" | "commands"> & {
    _id: { toString(): string };
    projectId: { toString(): string };
  };
  trigger: "schedule" | "manual" | "agent";
  triggeredBy: string;
  actor: DbtRunActor;
}): Promise<DbtRunRecord> {
  return triggerDbtRun({
    workspaceId: params.workspaceId,
    projectId: params.job.projectId.toString(),
    jobId: params.job._id.toString(),
    environment: params.job.environment,
    commands: params.job.commands,
    trigger: params.trigger,
    triggeredBy: params.triggeredBy,
    actor: params.actor,
    // Scheduled ticks must not stack behind a still-running run.
    skipIfActive: params.trigger === "schedule",
  });
}

/**
 * Retry a failed run from its point of failure. Creates a new run that runs
 * `dbt retry`, seeding the source run's run_results.json into target/ so dbt
 * resumes at the failed/skipped nodes. Requires the source run to have a
 * persisted run_results.json artifact.
 */
export async function triggerDbtRunRetry(params: {
  workspaceId: string;
  runId: string;
  triggeredBy: string;
  /** Who asks for the retry; the run stores it as kind "retry". */
  actor: DbtRunActor;
}): Promise<DbtRunRecord | null> {
  const source = await dbtRepo.findRunById(params.runId, {
    workspaceId: params.workspaceId,
  });
  if (!source) return null;
  if (source.status !== "error") return null;
  if (!source.artifactKeys?.runResults) return null;

  const run = await dbtRepo.createRun({
    workspaceId: source.workspaceId,
    projectId: source.projectId,
    jobId: source.jobId,
    environment: source.environment,
    commands: ["retry"],
    status: "queued",
    trigger: "manual",
    triggeredBy: params.triggeredBy,
    actor: await withActorNames(retryActor(params.actor, params.runId)),
    // A manual retry waits in the default lane.
    lane: "default",
    // Resume the same source tree the failed run built — a laptop run's
    // uploaded overlay included (without it the retry would build the
    // default branch under a "local checkout" label).
    gitBranch: source.gitBranch,
    workingTreeUserId: source.workingTreeUserId,
    sourceBranch: source.sourceBranch,
    sourceSha: source.sourceSha,
    ...(source.localOverlay
      ? {
          localOverlay: {
            key: source.localOverlay.key,
            baseSha: source.localOverlay.baseSha,
            files: source.localOverlay.files,
            deletes: source.localOverlay.deletes,
          },
        }
      : {}),
    deferToProduction: source.deferToProduction,
    retryOfRunId: source._id,
    restoreArtifactKeys: {
      runResults: source.artifactKeys.runResults,
      manifest: source.artifactKeys.manifest,
    },
  });

  try {
    await inngest.send({
      name: "dbt/run.requested",
      data: {
        workspaceId: params.workspaceId,
        projectId: source.projectId.toString(),
        runId: run._id.toString(),
        jobId: source.jobId?.toString(),
        ...dbtRunQueueKeys({
          projectId: source.projectId.toString(),
          runId: run._id.toString(),
          jobId: source.jobId?.toString(),
          lane: "default",
        }),
      },
    });
  } catch (sendError) {
    await failUnenqueuedRun(run._id, sendError);
    throw sendError;
  }

  return run;
}

/**
 * Flip a run that is still queued/running to the terminal "cancelled" status.
 * Shared by the executor (when its subprocess was aborted) and the
 * `dbt/run.cancel` finalizer so a cancel always lands exactly one terminal
 * write. Idempotent (guarded on a non-terminal status) and preserves an already-staged cancelledBy/cancelledAt and
 * computes durationMs from startedAt in a single atomic update.
 */
export async function finalizeCancelledDbtRun(
  runId: Types.ObjectId | string,
  fallbackCancelledBy?: string,
): Promise<void> {
  await dbtRepo.finalizeCancelledRun(String(runId), fallbackCancelledBy);
}

export interface DbtRunCancelResult {
  /** The run's status after the cancel attempt (may already be terminal). */
  status: DbtRunStatus;
  cancelledAt?: Date;
  cancelledBy?: string;
}

/**
 * Cancel a queued or running dbt run.
 *
 *  - **queued** → finalized to `cancelled` immediately (guarded on `queued`),
 *    so the executor's `mark-running` claim no-ops and it never executes.
 *  - **running** → stage the cancel attribution on the doc, then (a) abort the
 *    local subprocess + best-effort cancel its BigQuery jobs via the in-process
 *    registry and (b) emit `dbt/run.cancel` so Inngest `cancelOn` frees the
 *    concurrency slot and the finalizer flips the status (covers the
 *    cross-instance case where the worker runs elsewhere).
 *  - **terminal** (success/error/cancelled) → idempotent no-op; returns the
 *    current status with no side effects.
 *
 * Returns `null` only when the run does not exist. Otherwise returns the
 * run's status; in the race where the run finishes just as cancel arrives, the
 * real terminal status (e.g. `success`) is returned rather than an error.
 */
export async function requestDbtRunCancel(params: {
  workspaceId: string;
  runId: string;
  /** User id, or "agent" for automated cancels. */
  cancelledBy?: string;
}): Promise<DbtRunCancelResult | null> {
  const run = await dbtRepo.findRunById(params.runId, {
    workspaceId: params.workspaceId,
  });
  if (!run) return null;

  // Idempotent: a terminal run is a no-op that echoes the current status.
  if (isTerminalDbtRunStatus(run.status)) {
    return {
      status: run.status,
      cancelledAt: run.cancelledAt,
      cancelledBy: run.cancelledBy,
    };
  }

  const cancelledBy = params.cancelledBy ?? "user";
  const now = new Date();

  // Queued runs are finalized synchronously (never start). Guarded on "queued"
  // so a last-moment executor pickup (queued→running race) is never clobbered.
  const queued = await dbtRepo.updateRun(
    run._id,
    { status: "cancelled", completedAt: now, cancelledAt: now, cancelledBy },
    { status: "queued" },
  );

  // Always emit the cancel event: frees the Inngest concurrency slot (cancelOn)
  // so the next queued run starts, and runs the finalizer as a cross-instance
  // backstop. Carries cancelledBy so the finalizer can attribute it.
  await inngest
    .send({
      name: "dbt/run.cancel",
      data: { runId: params.runId, cancelledBy },
    })
    .catch(error => {
      logger.warn("Failed to emit dbt/run.cancel event", {
        error,
        runId: params.runId,
      });
    });

  if (queued) {
    return {
      status: "cancelled",
      cancelledAt: queued.cancelledAt ?? now,
      cancelledBy: queued.cancelledBy ?? cancelledBy,
    };
  }

  // Not queued anymore → running (or it just finished). Stage attribution so
  // the finalizer + UI can show who/when, then kill the local subprocess.
  await dbtRepo.updateRun(
    run._id,
    { cancelledAt: now, cancelledBy },
    { status: "running" },
  );
  cancelLocalRun(params.runId, `Cancelled by ${cancelledBy}`);

  // Re-read for the authoritative current status (handles the finish-just-as-
  // cancel-arrives race: return the real terminal status, not an error).
  const fresh = await dbtRepo.findRunById(run._id);
  return {
    status: fresh?.status ?? "running",
    cancelledAt: fresh?.cancelledAt,
    cancelledBy: fresh?.cancelledBy,
  };
}

/**
 * Auto-disable a scheduled job after this many consecutive failures so a
 * persistently broken job stops re-running on every tick. 0 disables the
 * behavior. Override with DBT_AUTO_DISABLE_AFTER_FAILURES.
 */
export const DBT_AUTO_DISABLE_AFTER_FAILURES = Number(
  process.env.DBT_AUTO_DISABLE_AFTER_FAILURES ?? "10",
);

/**
 * Filter matching an enabled job whose failure count already reached the
 * auto-disable threshold. Only a job someone re-enabled after an auto-disable
 * can be in that state, and it must start a fresh count: otherwise its very
 * next failure disables it again.
 */
export function reenabledAfterAutoDisableFilter(
  jobId: Types.ObjectId,
  threshold = DBT_AUTO_DISABLE_AFTER_FAILURES,
): Record<string, unknown> | null {
  if (!(threshold > 0)) return null;
  return {
    _id: jobId,
    enabled: true,
    "scheduledRun.consecutiveFailures": { $gte: threshold },
  };
}

/** Recompute a job's next scheduled run after a schedule edit. */
export async function applyJobScheduleChange(job: DbtJobRecord): Promise<void> {
  if (job.schedule?.cron && job.enabled) {
    const { getNextScheduledConsoleRunAt } =
      await import("../services/scheduled-query-schedule.service");
    const nextAt = getNextScheduledConsoleRunAt({
      cron: job.schedule.cron,
      timezone: job.schedule.timezone || "UTC",
    });
    await dbtRepo.updateJob(String(job._id), { scheduledRun: { nextAt } });
    await dbtRepo.resetJobFailuresIfReenabled(
      String(job._id),
      DBT_AUTO_DISABLE_AFTER_FAILURES,
    );
  } else {
    await dbtRepo.updateJob(String(job._id), {
      scheduledRun: { nextAt: null },
    });
  }
}

const DEFAULT_SHUTDOWN_RELEASE_TIMEOUT_MS = 5_000;

/**
 * Maximum automatic requeues for a dbt run chain interrupted by `SIGTERM`.
 * Caps retries so a crash-looping pod can never cause an infinite retry storm.
 */
export const MAX_DEPLOY_RETRIES = 2;

/**
 * Delay before Inngest delivers a `SIGTERM`-requeued `dbt/run.requested` event
 * so the replacement pod has time to come up and take traffic.
 */
export const DBT_SIGTERM_REQUEUE_DELAY_MS = 30_000;

const AUTO_REQUEUEABLE_TRIGGERS: ReadonlySet<DbtRunRecord["trigger"]> = new Set(
  ["schedule", "manual"],
);

/**
 * Whether an interrupted run is safe to automatically requeue after a server
 * restart (`SIGTERM`). Allows scheduled jobs and committed-tree manual/API
 * runs; excludes interactive agent runs, working-tree draft builds, and laptop
 * overlay runs where a caller is actively tied to the original `runId`.
 */
export function isAutoRequeueableDbtRun(
  run: Pick<
    DbtRunRecord,
    "trigger" | "localOverlay" | "workingTreeUserId" | "deploysAfterRun"
  >,
): boolean {
  if (!AUTO_REQUEUEABLE_TRIGGERS.has(run.trigger)) return false;
  if (run.localOverlay || run.workingTreeUserId || run.deploysAfterRun) {
    return false;
  }
  return true;
}

/**
 * Create a replacement `queued` run preserving the interrupted run's exact
 * parameters and emit a delayed, idempotently-keyed `dbt/run.requested` event
 * so the new pod picks it up after the rolling deploy settles.
 */
async function requeueInterruptedDbtRun(
  run: DbtRunRecord,
  nextDeployRetryCount: number,
  signal: string,
): Promise<DbtRunRecord | null> {
  const lane = run.lane ?? "default";
  const replacement = await dbtRepo.createRun({
    workspaceId: run.workspaceId,
    projectId: run.projectId,
    jobId: run.jobId,
    environment: run.environment,
    commands: run.commands,
    status: "queued",
    trigger: run.trigger,
    triggeredBy: run.triggeredBy,
    actor: run.actor,
    lane,
    gitBranch: run.gitBranch,
    sourceBranch: run.sourceBranch,
    sourceSha: run.sourceSha,
    deferToProduction: run.deferToProduction,
    ci: run.ci,
    retryOfRunId: run._id,
    restoreArtifactKeys: run.restoreArtifactKeys,
  });

  const eventId = `dbt-run-sigterm-requeue:${run._id}:${nextDeployRetryCount}`;
  try {
    await inngest.send({
      id: eventId,
      name: "dbt/run.requested",
      ts: Date.now() + DBT_SIGTERM_REQUEUE_DELAY_MS,
      data: {
        workspaceId: run.workspaceId,
        projectId: run.projectId,
        runId: replacement._id.toString(),
        jobId: run.jobId,
        ...dbtRunQueueKeys({
          projectId: run.projectId,
          runId: replacement._id.toString(),
          jobId: run.jobId,
          lane,
        }),
        deployRetryCount: nextDeployRetryCount,
      },
    });
    logger.info("Auto-requeued dbt run interrupted by shutdown", {
      originalRunId: run._id,
      requeuedRunId: replacement._id,
      jobId: run.jobId,
      projectId: run.projectId,
      deployRetryCount: nextDeployRetryCount,
      delayMs: DBT_SIGTERM_REQUEUE_DELAY_MS,
      eventId,
      signal,
    });
    return replacement;
  } catch (sendError) {
    await failUnenqueuedRun(replacement._id, sendError);
    logger.warn("Failed to emit SIGTERM auto-requeue event for dbt run", {
      error: sendError,
      originalRunId: run._id,
      requeuedRunId: replacement._id,
      deployRetryCount: nextDeployRetryCount,
      signal,
    });
    return null;
  }
}

/**
 * Abort any dbt runs actively executing in this process, immediately release
 * their project lane / job slot locks in the database, and — on `SIGTERM` —
 * automatically requeue eligible non-cancelled runs (up to `MAX_DEPLOY_RETRIES`)
 * with a delayed Inngest event so rolling deploys never silently drop runs.
 *
 * Called from the process `SIGTERM` / `SIGINT` handler BEFORE Mongo/Postgres
 * pools close. Without this, a rolling deploy mid-run leaves the run stuck in
 * `status: "running"` until the sweeper's 60-minute stall timeout expires,
 * blocking every queued run in the same project lane.
 */
export async function shutdownActiveDbtRuns(
  signal: string,
  options: { timeoutMs?: number; crashed?: boolean } = {},
): Promise<{ aborted: number; released: number; requeued: number }> {
  const entries = drainActiveRuns();
  if (entries.length === 0) return { aborted: 0, released: 0, requeued: 0 };

  const reason = `Process shutting down (${signal})`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_RELEASE_TIMEOUT_MS;

  // 1. Synchronously abort every local dbt subprocess first so child processes
  //    receive SIGTERM immediately regardless of DB latency.
  for (const [runId, control] of entries) {
    try {
      control.abort(reason);
    } catch (error) {
      logger.warn("dbt shutdown abort failed", { error, runId, signal });
    }
  }

  // 2. Release each run's DB lane lock, requeue eligible SIGTERM-interrupted
  //    runs via Inngest, and best-effort cancel warehouse jobs within a bounded
  //    grace window so a stuck connection cannot stall exit.
  let released = 0;
  let requeued = 0;
  const releaseOne = async (
    runId: string,
    control: (typeof entries)[number][1],
  ): Promise<void> => {
    const cancelWarehouse = control.cancelWarehouseJobs().catch(error => {
      logger.warn("dbt shutdown warehouse job cancel failed", {
        error,
        runId,
        signal,
      });
    });

    try {
      const completedAt = new Date();
      const run = await dbtRepo.findRunById(runId);
      if (run?.status === "cancelled" || run?.cancelledAt) {
        await finalizeCancelledDbtRun(runId, run.cancelledBy);
        released += 1;
        logger.warn("Finalized cancelled dbt run on shutdown", {
          runId,
          signal,
        });
      } else {
        const deployRetryCount = Math.max(
          0,
          Math.floor(control.deployRetryCount ?? 0),
        );
        const eligibleForRequeue =
          signal === "SIGTERM" &&
          !options.crashed &&
          run != null &&
          isAutoRequeueableDbtRun(run);
        const shouldRequeue =
          eligibleForRequeue && deployRetryCount < MAX_DEPLOY_RETRIES;

        const error =
          eligibleForRequeue && deployRetryCount >= MAX_DEPLOY_RETRIES
            ? `Run interrupted by worker shutdown (${signal}); max auto-requeue retries (${MAX_DEPLOY_RETRIES}) reached`
            : `Run interrupted by worker shutdown (${signal})`;

        const durationMs = run?.startedAt
          ? completedAt.getTime() - new Date(run.startedAt).getTime()
          : undefined;
        const updated = await dbtRepo.finishRun(
          runId,
          {
            status: "error",
            completedAt,
            durationMs,
            error,
          },
          "running",
        );
        if (updated) {
          released += 1;
          await releaseHeldDeploys(runId).catch(err => {
            logger.warn("dbt shutdown releaseHeldDeploys failed", {
              error: err,
              runId,
              signal,
            });
          });
          logger.warn("Released active dbt run project lane lock on shutdown", {
            runId,
            signal,
            shouldRequeue,
            deployRetryCount,
          });
          if (shouldRequeue && run) {
            const replacement = await requeueInterruptedDbtRun(
              run,
              deployRetryCount + 1,
              signal,
            );
            if (replacement) {
              requeued += 1;
              await dbtRepo
                .updateRun(runId, {
                  error: `Interrupted by server restart (${signal}); automatically requeued`,
                })
                .catch(err => {
                  logger.warn("Failed to annotate requeued dbt run error", {
                    error: err,
                    runId,
                    requeuedRunId: replacement._id,
                    signal,
                  });
                });
            }
          }
        }
      }
    } catch (error) {
      logger.warn("Failed to release active dbt run on shutdown", {
        error,
        runId,
        signal,
      });
    }

    await cancelWarehouse;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = Promise.allSettled(
    entries.map(([runId, control]) => releaseOne(runId, control)),
  );
  if (timeoutMs > 0) {
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        logger.warn("Timed out releasing active dbt runs on shutdown", {
          signal,
          aborted: entries.length,
          released,
          requeued,
          timeoutMs,
        });
        resolve();
      }, timeoutMs);
      timer.unref?.();
    });
    await Promise.race([work, timeout]);
    if (timer) clearTimeout(timer);
  } else {
    await work;
  }

  return { aborted: entries.length, released, requeued };
}
