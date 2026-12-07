/**
 * On-open background refresh for `low`-tier app data bindings (Step 3 of the
 * Mako BigQuery refresh-tiers rollout).
 *
 * Bindings tagged `refreshTier === "low"` are skipped by the 15-minute
 * background cron (`appsBindingSchedulerFunction`) and instead refresh in the
 * background when a viewer opens the app — subject to a per-binding cooldown
 * (`APPS_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES`, default 60 minutes), a 5-minute
 * recent-attempt guard (prevents hammering broken queries), a 5-minute
 * in-process burst guard (deduplicates concurrent viewers before the first run
 * finishes), and Inngest singleton deduplication on `key: "${projectId}:${binding}"`.
 *
 * Reuses existing Mako metadata (`app_index`, `app_binding_state`) and the
 * existing `APPS_BINDING_MATERIALIZE_EVENT` worker — zero new tables, zero
 * database migrations.
 */
import { inngest } from "../inngest/client";
import { APPS_BINDING_MATERIALIZE_EVENT } from "../inngest/functions/apps-binding-concurrency";
import { loggers } from "../logging";
import {
  appsMetadataRepo,
  type AppIndexScheduleJson,
} from "../repositories/apps-metadata";
import { getBindingState, type AppBindingStateDoc } from "./bindings.service";

const defaultLog = loggers.api("apps-low-tier-on-open");

/** Default on-open refresh cooldown (minutes) for `low`-tier bindings. */
export const DEFAULT_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES = 60;

/**
 * In-process burst guard window (ms): prevents concurrent viewers opening the
 * same app from spamming `inngest.send` before the first run finishes.
 */
export const LOW_TIER_BURST_GUARD_MS = 5 * 60 * 1000;

/**
 * Recent-attempt guard window (ms): if the latest attempt (including an error)
 * ran within this window, skip re-enqueueing so broken queries are not hammered
 * on every page reload.
 */
export const LOW_TIER_RECENT_ATTEMPT_GUARD_MS = 5 * 60 * 1000;

const MAX_BURST_GUARD_ENTRIES = 10_000;

/**
 * In-process short-circuit map: `${projectId}:${binding}` -> last enqueued ms.
 */
const lastEnqueuedAtByKey = new Map<string, number>();

export function resetLowTierOnOpenBurstGuard(): void {
  lastEnqueuedAtByKey.clear();
}

/**
 * Read `APPS_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES` (positive finite number,
 * default 60). Invalid values safely fall back to the default.
 */
export function getLowTierOnOpenCooldownMinutes(): number {
  const raw = process.env.APPS_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES;
  }
  return parsed;
}

export interface LowTierOnOpenEvent {
  name: typeof APPS_BINDING_MATERIALIZE_EVENT;
  data: {
    workspaceId: string;
    projectId: string;
    binding: string;
    key: string;
    trigger: "open_refresh";
  };
}

export interface LowTierOnOpenLogger {
  warn: (message: string, properties?: Record<string, unknown>) => void;
}

export interface TriggerLowTierOnOpenOptions {
  now?: Date;
  cooldownMinutes?: number;
  burstGuardMs?: number;
  recentAttemptGuardMs?: number;
  findIndexEntry?: (
    appId: string,
    workspaceId?: string,
  ) => Promise<{
    appId: string;
    workspaceId: string;
    schedules: AppIndexScheduleJson[];
  } | null>;
  readBindingState?: (
    projectId: string,
    binding: string,
    workspaceId?: string,
  ) => Promise<AppBindingStateDoc | null>;
  sendEvents?: (events: LowTierOnOpenEvent[]) => Promise<unknown>;
  logger?: LowTierOnOpenLogger;
}

export interface TriggerLowTierOnOpenResult {
  enqueued: number;
  skippedFresh: number;
  skippedBurst: number;
  skippedRecentAttempt: number;
}

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function findLastFreshAt(state: AppBindingStateDoc | null): Date | null {
  if (!state) return null;
  if (Array.isArray(state.history)) {
    for (const run of state.history) {
      if (run && (run.status === "ready" || run.status === "skipped")) {
        const parsed = toValidDate(run.at);
        if (parsed) return parsed;
      }
    }
  }
  return toValidDate(state.lastMaterializedAt);
}

function pruneBurstGuardIfNeeded(nowMs: number, burstGuardMs: number): void {
  if (lastEnqueuedAtByKey.size < MAX_BURST_GUARD_ENTRIES) return;
  for (const [key, ts] of lastEnqueuedAtByKey) {
    if (nowMs - ts >= burstGuardMs) {
      lastEnqueuedAtByKey.delete(key);
    }
  }
}

/**
 * Check whether an opened app has any `low`-tier scheduled bindings that are
 * past their on-open cooldown and enqueue background materialization events
 * for them. Never throws — safe to invoke fire-and-forget from `onAppOpened`.
 */
export async function triggerLowTierOnOpenRefreshes(
  workspaceId: string,
  appId: string,
  options?: TriggerLowTierOnOpenOptions,
): Promise<TriggerLowTierOnOpenResult> {
  const logger = options?.logger ?? defaultLog;
  const empty: TriggerLowTierOnOpenResult = {
    enqueued: 0,
    skippedFresh: 0,
    skippedBurst: 0,
    skippedRecentAttempt: 0,
  };

  try {
    const findIndexEntry =
      options?.findIndexEntry ??
      ((id: string, ws?: string) =>
        appsMetadataRepo.findIndexEntryByAppId(id, ws));
    const entry = await findIndexEntry(appId, workspaceId);
    const lowSchedules = (entry?.schedules ?? []).filter(
      schedule => schedule.refreshTier === "low",
    );
    if (lowSchedules.length === 0) {
      return empty;
    }

    const nowMs = (options?.now ?? new Date()).getTime();
    const cooldownMinutes =
      options?.cooldownMinutes ?? getLowTierOnOpenCooldownMinutes();
    const cooldownMs = cooldownMinutes * 60_000;
    const burstGuardMs = options?.burstGuardMs ?? LOW_TIER_BURST_GUARD_MS;
    const recentAttemptGuardMs =
      options?.recentAttemptGuardMs ?? LOW_TIER_RECENT_ATTEMPT_GUARD_MS;
    const readBindingState = options?.readBindingState ?? getBindingState;
    const sendEvents =
      options?.sendEvents ??
      ((events: LowTierOnOpenEvent[]) => inngest.send(events));

    pruneBurstGuardIfNeeded(nowMs, burstGuardMs);

    let skippedFresh = 0;
    let skippedBurst = 0;
    let skippedRecentAttempt = 0;
    const eventsToSend: LowTierOnOpenEvent[] = [];
    const reservedKeys: string[] = [];

    for (const schedule of lowSchedules) {
      const key = `${appId}:${schedule.binding}`;
      const lastEnqueued = lastEnqueuedAtByKey.get(key);
      if (lastEnqueued !== undefined && nowMs - lastEnqueued < burstGuardMs) {
        skippedBurst += 1;
        continue;
      }

      const state = await readBindingState(
        appId,
        schedule.binding,
        workspaceId,
      );

      // Guard against recent attempts (e.g. a broken query that errored 2m ago).
      const latestAttemptAt = toValidDate(state?.history?.[0]?.at);
      if (
        latestAttemptAt !== null &&
        nowMs - latestAttemptAt.getTime() < recentAttemptGuardMs
      ) {
        skippedRecentAttempt += 1;
        continue;
      }

      const lastFreshAt = findLastFreshAt(state);
      if (lastFreshAt !== null && nowMs - lastFreshAt.getTime() <= cooldownMs) {
        skippedFresh += 1;
        continue;
      }

      // Re-check burst guard after async state read to prevent concurrent opens
      // in the same tick from both enqueueing.
      const lastEnqueuedAfterRead = lastEnqueuedAtByKey.get(key);
      if (
        lastEnqueuedAfterRead !== undefined &&
        nowMs - lastEnqueuedAfterRead < burstGuardMs
      ) {
        skippedBurst += 1;
        continue;
      }

      lastEnqueuedAtByKey.set(key, nowMs);
      reservedKeys.push(key);
      eventsToSend.push({
        name: APPS_BINDING_MATERIALIZE_EVENT,
        data: {
          workspaceId,
          projectId: appId,
          binding: schedule.binding,
          key,
          trigger: "open_refresh",
        },
      });
    }

    if (eventsToSend.length > 0) {
      try {
        await sendEvents(eventsToSend);
      } catch (sendError) {
        for (const key of reservedKeys) {
          if (lastEnqueuedAtByKey.get(key) === nowMs) {
            lastEnqueuedAtByKey.delete(key);
          }
        }
        throw sendError;
      }
    }

    return {
      enqueued: eventsToSend.length,
      skippedFresh,
      skippedBurst,
      skippedRecentAttempt,
    };
  } catch (error) {
    logger.warn("Low-tier on-open refresh check failed", {
      workspaceId,
      appId,
      error: error instanceof Error ? error.message : String(error),
    });
    return empty;
  }
}
