/**
 * Critical app binding freshness alarm (Step 2 of the Mako BigQuery refresh-tiers
 * rollout).
 *
 * Runs every 15 minutes via Inngest (`apps-critical-freshness-alarm`), inspects
 * every active scheduled binding tagged `refreshTier === "critical"`, and alerts
 * when the most recent fresh run (`status === "ready" || status === "skipped"`)
 * is older than `APPS_CRITICAL_FRESHNESS_MAX_AGE_MINUTES` (default 75 minutes)
 * or when the binding has never materialized.
 *
 * Reuses existing Mako metadata (`app_index`, `app_projects`, `app_lifecycle`,
 * `app_binding_state`) — zero new tables, zero database migrations.
 */
import { Redis } from "ioredis";
import { loggers } from "../logging";
import { BASE_REDIS_OPTIONS } from "../utils/redis";
import { loadAppsIndex } from "./app-index.service";
import { pausedScheduleAppIds } from "./app-lifecycle.service";
import {
  getBindingState,
  type AppBindingRun,
  type AppBindingStateDoc,
} from "./bindings.service";
import {
  appsMetadataRepo,
  type AppIndexScheduleJson,
} from "../repositories/apps-metadata";
import { nextCronRunAt, prevCronRunAt } from "../services/cron-due";

const defaultLog = loggers.inngest("apps-critical-freshness-alarm");

/** Default freshness SLA threshold (minutes) for `critical` tier bindings. */
export const DEFAULT_CRITICAL_FRESHNESS_MAX_AGE_MINUTES = 75;

/**
 * Default start-grace window (minutes) after a scheduled cron occurrence before
 * Stage 1 (`not_started`) alerts when Valkey start tracking shows 0 due
 * bindings of an app have started.
 */
export const DEFAULT_CRITICAL_FRESHNESS_START_GRACE_MINUTES = 15;

/**
 * Default stagger + execution grace window (minutes) after a scheduled cron
 * occurrence before Stage 2 (`stale`) alerts on an unfinished binding. Covers
 * 0-10m stagger plus workspace concurrency queueing and BQ runtime so normal
 * morning ticks never false-alarm.
 */
export const DEFAULT_CRITICAL_FRESHNESS_GRACE_MINUTES = 35;

/** Default per-binding webhook cooldown (minutes) to prevent alert spam. */
export const DEFAULT_FRESHNESS_ALERT_COOLDOWN_MINUTES = 60;

/** Webhook delivery timeout (ms). */
const WEBHOOK_TIMEOUT_MS = 5_000;

/** Valkey key prefix for shared cross-replica webhook cooldowns. */
const FRESHNESS_COOLDOWN_KEY_PREFIX = "mako:freshness:cooldown:";

/** Valkey key prefix for best-effort binding run-start timestamps. */
const BINDING_STARTED_KEY_PREFIX = "mako:binding:started:";

/** TTL (seconds) for binding run-start timestamps in Valkey (2 hours). */
const BINDING_STARTED_TTL_SECONDS = 7_200;

/**
 * Shared cooldown store for freshness webhook alerts.
 * Default implementation uses Valkey (`SET ... EX <ttl> NX` + `DEL`) with
 * graceful fallback to an in-process Map when `REDIS_URL` is unset or Valkey
 * errors.
 */
export interface FreshnessAlertCooldownStore {
  tryAcquire(key: string, ttlMs: number, now: Date): Promise<boolean>;
  release(key: string): Promise<void>;
}

export interface BindingRunStartedReadResult {
  available: boolean;
  startedAt: Date | null;
}

function createMemoryCooldownStore(): FreshnessAlertCooldownStore & {
  clear: () => void;
} {
  const expiresAtByKey = new Map<string, number>();
  return {
    async tryAcquire(key: string, ttlMs: number, now: Date): Promise<boolean> {
      if (ttlMs <= 0) return true;
      const nowMs = now.getTime();
      const expiresAt = expiresAtByKey.get(key);
      if (expiresAt !== undefined && nowMs < expiresAt) {
        return false;
      }
      expiresAtByKey.set(key, nowMs + ttlMs);
      return true;
    },
    async release(key: string): Promise<void> {
      expiresAtByKey.delete(key);
    },
    clear(): void {
      expiresAtByKey.clear();
    },
  };
}

const fallbackMemoryCooldownStore = createMemoryCooldownStore();

let sharedRedisClient: Redis | null = null;
let sharedRedisUrl: string | null = null;

function getSharedRedisClient(): Redis | null {
  const url = process.env.REDIS_URL?.trim();
  if (!url) return null;
  if (sharedRedisClient && sharedRedisUrl === url) {
    return sharedRedisClient;
  }
  if (sharedRedisClient) {
    sharedRedisClient.disconnect();
  }
  const client = new Redis(url, {
    ...BASE_REDIS_OPTIONS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: true,
    connectTimeout: 2_000,
    commandTimeout: 2_000,
  });
  client.on("error", (error: unknown) => {
    defaultLog.warn("Critical freshness alarm Valkey error", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  sharedRedisClient = client;
  sharedRedisUrl = url;
  return client;
}

const defaultCooldownStore: FreshnessAlertCooldownStore = {
  async tryAcquire(key: string, ttlMs: number, now: Date): Promise<boolean> {
    if (ttlMs <= 0) return true;
    const redis = getSharedRedisClient();
    if (!redis) {
      return fallbackMemoryCooldownStore.tryAcquire(key, ttlMs, now);
    }
    const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1_000));
    try {
      const result = await redis.set(
        `${FRESHNESS_COOLDOWN_KEY_PREFIX}${key}`,
        "1",
        "EX",
        ttlSeconds,
        "NX",
      );
      return result === "OK";
    } catch (error) {
      defaultLog.warn(
        "Failed to acquire freshness alert cooldown in Valkey; falling back to in-memory store",
        {
          key,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return fallbackMemoryCooldownStore.tryAcquire(key, ttlMs, now);
    }
  },
  async release(key: string): Promise<void> {
    await fallbackMemoryCooldownStore.release(key);
    const redis = getSharedRedisClient();
    if (!redis) return;
    try {
      await redis.del(`${FRESHNESS_COOLDOWN_KEY_PREFIX}${key}`);
    } catch (error) {
      defaultLog.warn("Failed to release freshness alert cooldown in Valkey", {
        key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
};

export function resetCriticalFreshnessAlertCooldowns(): void {
  fallbackMemoryCooldownStore.clear();
}

/**
 * Best-effort, non-blocking write of a binding's run start timestamp to Valkey
 * (`mako:binding:started:${projectId}:${binding}`, TTL 7200s). Swallows and
 * logs any error so binding materialization is never blocked or slowed.
 */
export async function recordBindingRunStarted(
  projectId: string,
  binding: string,
  startedAt: Date = new Date(),
): Promise<void> {
  const redis = getSharedRedisClient();
  if (!redis) return;
  try {
    await redis.set(
      `${BINDING_STARTED_KEY_PREFIX}${projectId}:${binding}`,
      startedAt.toISOString(),
      "EX",
      BINDING_STARTED_TTL_SECONDS,
    );
  } catch (error) {
    defaultLog.warn("Failed to record binding run start in Valkey", {
      projectId,
      binding,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Read a binding's last recorded run start timestamp from Valkey.
 * Returns `{ available: false, startedAt: null }` when Valkey is unset or
 * unreachable so Stage 1 (`not_started`) degrades gracefully to Stage 2.
 */
export async function readBindingRunStartedAt(
  projectId: string,
  binding: string,
): Promise<BindingRunStartedReadResult> {
  const redis = getSharedRedisClient();
  if (!redis) {
    return { available: false, startedAt: null };
  }
  try {
    const raw = await redis.get(
      `${BINDING_STARTED_KEY_PREFIX}${projectId}:${binding}`,
    );
    return { available: true, startedAt: toValidDate(raw) };
  } catch (error) {
    defaultLog.warn("Failed to read binding run start from Valkey", {
      projectId,
      binding,
      error: error instanceof Error ? error.message : String(error),
    });
    return { available: false, startedAt: null };
  }
}

export function bindingAlertKey(projectId: string, binding: string): string {
  return `${projectId}:${binding}`;
}

/**
 * Read `APPS_CRITICAL_FRESHNESS_MAX_AGE_MINUTES` (positive finite number,
 * default 75). Invalid values safely fall back to the default.
 */
export function getCriticalFreshnessMaxAgeMinutes(): number {
  const raw = process.env.APPS_CRITICAL_FRESHNESS_MAX_AGE_MINUTES;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_CRITICAL_FRESHNESS_MAX_AGE_MINUTES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_CRITICAL_FRESHNESS_MAX_AGE_MINUTES;
  }
  return parsed;
}

/**
 * Read `APPS_CRITICAL_FRESHNESS_START_GRACE_MINUTES` (non-negative finite
 * number, default 15). Invalid values safely fall back to the default.
 */
export function getCriticalFreshnessStartGraceMinutes(): number {
  const raw = process.env.APPS_CRITICAL_FRESHNESS_START_GRACE_MINUTES;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_CRITICAL_FRESHNESS_START_GRACE_MINUTES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_CRITICAL_FRESHNESS_START_GRACE_MINUTES;
  }
  return parsed;
}

/**
 * Read `APPS_CRITICAL_FRESHNESS_GRACE_MINUTES` (non-negative finite number,
 * default 35). Invalid values safely fall back to the default.
 */
export function getCriticalFreshnessGraceMinutes(): number {
  const raw = process.env.APPS_CRITICAL_FRESHNESS_GRACE_MINUTES;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_CRITICAL_FRESHNESS_GRACE_MINUTES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_CRITICAL_FRESHNESS_GRACE_MINUTES;
  }
  return parsed;
}

/**
 * Read `APPS_FRESHNESS_ALERT_COOLDOWN_MINUTES` (non-negative finite number,
 * default 60). Invalid values safely fall back to the default.
 */
export function getFreshnessAlertCooldownMinutes(): number {
  const raw = process.env.APPS_FRESHNESS_ALERT_COOLDOWN_MINUTES;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_FRESHNESS_ALERT_COOLDOWN_MINUTES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_FRESHNESS_ALERT_COOLDOWN_MINUTES;
  }
  return parsed;
}

export interface CriticalBindingStateInput extends AppBindingStateDoc {
  lastRunAt?: Date | string | null;
  lastStatus?: AppBindingRun["status"] | null;
}

export interface ScheduledAppIndexEntry {
  workspaceId: string;
  appId: string;
  appSlug?: string;
  path?: string;
  schedules: AppIndexScheduleJson[];
}

export interface EvaluateCriticalBindingFreshnessInput {
  workspaceId: string;
  projectId: string;
  appSlug: string;
  binding: string;
  state: CriticalBindingStateInput | null;
  cron?: string | null;
  timezone?: string | null;
  now?: Date;
  maxAgeMinutes?: number;
  graceMinutes?: number;
  startGraceMinutes?: number;
  lastStartedAt?: Date | null;
  startTrackingAvailable?: boolean;
}

export interface CriticalBindingFreshnessEvaluation {
  workspaceId: string;
  projectId: string;
  appSlug: string;
  binding: string;
  stale: boolean;
  reason: "fresh" | "stale" | "not_started" | "never_materialized";
  ageMinutes: number | null;
  lastFreshAt: Date | null;
  lastStatus: AppBindingRun["status"] | null;
  lastError: string | null;
  maxAgeMinutes: number;
  prevScheduledStartAt?: Date | null;
  effectiveStartedAt?: Date | null;
}

export interface StaleCriticalBindingAlert {
  workspaceId: string;
  projectId: string;
  appSlug: string;
  binding: string;
  reason: "stale" | "not_started" | "never_materialized";
  ageMinutes: number | null;
  lastFreshAt: Date | null;
  lastStatus: AppBindingRun["status"] | null;
  lastError: string | null;
  maxAgeMinutes: number;
}

export interface FreshnessAlertLogger {
  error: (message: string, properties?: Record<string, unknown>) => void;
  warn: (message: string, properties?: Record<string, unknown>) => void;
  info: (message: string, properties?: Record<string, unknown>) => void;
}

export interface DeliverCriticalFreshnessAlertsOptions {
  now?: Date;
  dryRun?: boolean;
  webhookUrl?: string | null;
  cooldownMinutes?: number;
  cooldownStore?: FreshnessAlertCooldownStore;
  freshKeys?: Iterable<string>;
  fetchImpl?: typeof fetch;
  logger?: FreshnessAlertLogger;
}

export interface DeliverCriticalFreshnessAlertsResult {
  logged: number;
  webhookSent: number;
  webhookSuppressed: number;
  webhookError: string | null;
  alertPayload: { text: string } | null;
}

export interface CheckCriticalAppsFreshnessOptions {
  now?: Date;
  dryRun?: boolean;
  maxAgeMinutes?: number;
  graceMinutes?: number;
  startGraceMinutes?: number;
  webhookUrl?: string | null;
  cooldownMinutes?: number;
  cooldownStore?: FreshnessAlertCooldownStore;
  fetchImpl?: typeof fetch;
  logger?: FreshnessAlertLogger;
  listSchedules?: () => Promise<ScheduledAppIndexEntry[]>;
  listPausedAppIds?: () => Promise<Set<string>>;
  readBindingState?: (
    projectId: string,
    binding: string,
    workspaceId?: string,
  ) => Promise<CriticalBindingStateInput | null>;
  readBindingRunStartedAt?: (
    projectId: string,
    binding: string,
  ) => Promise<BindingRunStartedReadResult>;
}

export interface CheckCriticalAppsFreshnessResult {
  checked: number;
  stale: StaleCriticalBindingAlert[];
  logged: number;
  webhookSent: number;
  webhookSuppressed: number;
  webhookError: string | null;
  alertPayload: { text: string } | null;
}

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isFreshStatus(
  status: AppBindingRun["status"] | null | undefined,
): boolean {
  return status === "ready" || status === "skipped";
}

function deriveAppSlug(
  entry: Pick<ScheduledAppIndexEntry, "appId" | "appSlug" | "path">,
): string {
  if (entry.appSlug && entry.appSlug.trim() !== "") {
    return entry.appSlug.trim();
  }
  if (entry.path && entry.path.trim() !== "") {
    const segments = entry.path.split("/").filter(Boolean);
    return segments[segments.length - 1] ?? entry.path.trim();
  }
  return entry.appId;
}

/**
 * Pure evaluation of a single `critical` binding's freshness against `now` and
 * `maxAgeMinutes`.
 *
 * Freshness timestamp precedence:
 * 1. Most recent run in `state.history` (newest-first) with
 *    `status === "ready" || status === "skipped"` (`"skipped"` means upstream
 *    BigQuery tables were verified unchanged, so the artifact is fresh).
 * 2. Fallback to `state.lastRunAt` when `state.lastStatus` is `"ready"` or
 *    `"skipped"`.
 * 3. Fallback to `state.lastMaterializedAt` (preserved even if >20 consecutive
 *    errors have pushed the last `"ready"` run out of `history`).
 */
/**
 * Scale the freshness threshold to the binding's own cron cadence so daily or
 * weekly bindings inside a `critical` app do not false-positive against the
 * 75-minute hourly threshold:
 * - Hourly / sub-hourly (`cadence <= 60m`): `baseMaxAgeMinutes` (default 75m).
 * - Slower crons (e.g. daily `1440m`): `max(baseMaxAgeMinutes, cadence + grace)`.
 * - Missing or invalid cron: falls back to `baseMaxAgeMinutes`.
 */
export function resolveBindingMaxAgeMinutes(
  baseMaxAgeMinutes: number,
  cron?: string | null,
  timezone?: string | null,
  now: Date = new Date(),
  graceMinutes: number = getCriticalFreshnessGraceMinutes(),
): number {
  const trimmed = cron?.trim();
  if (!trimmed) return baseMaxAgeMinutes;
  try {
    const first = nextCronRunAt(trimmed, { timezone, from: now });
    const second = nextCronRunAt(trimmed, { timezone, from: first });
    const cadenceMinutes = Math.round(
      (second.getTime() - first.getTime()) / 60_000,
    );
    if (!Number.isFinite(cadenceMinutes) || cadenceMinutes <= 60) {
      return baseMaxAgeMinutes;
    }
    return Math.max(baseMaxAgeMinutes, cadenceMinutes + graceMinutes);
  } catch {
    return baseMaxAgeMinutes;
  }
}

export function evaluateCriticalBindingFreshness(
  input: EvaluateCriticalBindingFreshnessInput,
): CriticalBindingFreshnessEvaluation {
  const now = input.now ?? new Date();
  const baseMaxAgeMinutes =
    input.maxAgeMinutes !== undefined &&
    Number.isFinite(input.maxAgeMinutes) &&
    input.maxAgeMinutes > 0
      ? input.maxAgeMinutes
      : getCriticalFreshnessMaxAgeMinutes();
  const graceMinutes =
    input.graceMinutes !== undefined &&
    Number.isFinite(input.graceMinutes) &&
    input.graceMinutes >= 0
      ? input.graceMinutes
      : getCriticalFreshnessGraceMinutes();
  const startGraceMinutes =
    input.startGraceMinutes !== undefined &&
    Number.isFinite(input.startGraceMinutes) &&
    input.startGraceMinutes >= 0
      ? input.startGraceMinutes
      : getCriticalFreshnessStartGraceMinutes();
  const maxAgeMinutes = resolveBindingMaxAgeMinutes(
    baseMaxAgeMinutes,
    input.cron,
    input.timezone,
    now,
    graceMinutes,
  );

  const state = input.state;
  const history = state?.history ?? [];
  const latestRun = history[0] ?? null;
  const latestRunAt =
    toValidDate(latestRun?.at) ?? toValidDate(state?.lastRunAt);
  const lastStartedAt = toValidDate(input.lastStartedAt);
  let effectiveStartedAt: Date | null = lastStartedAt;
  if (
    latestRunAt &&
    (!effectiveStartedAt ||
      latestRunAt.getTime() > effectiveStartedAt.getTime())
  ) {
    effectiveStartedAt = latestRunAt;
  }

  let lastFreshAt: Date | null = null;
  for (const run of history) {
    if (isFreshStatus(run.status)) {
      const candidate = toValidDate(run.at);
      if (candidate) {
        lastFreshAt = candidate;
        break;
      }
    }
  }

  if (!lastFreshAt && isFreshStatus(state?.lastStatus)) {
    lastFreshAt = toValidDate(state?.lastRunAt);
  }

  if (!lastFreshAt) {
    lastFreshAt = toValidDate(state?.lastMaterializedAt);
  }

  const lastStatus: AppBindingRun["status"] | null =
    latestRun?.status ??
    state?.lastStatus ??
    (state?.lastMaterializedAt ? "ready" : null);

  const lastError: string | null =
    latestRun?.status === "error" ? (latestRun.error ?? null) : null;

  if (!lastFreshAt) {
    return {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      appSlug: input.appSlug,
      binding: input.binding,
      stale: true,
      reason: "never_materialized",
      ageMinutes: null,
      lastFreshAt: null,
      lastStatus,
      lastError,
      maxAgeMinutes,
      prevScheduledStartAt: null,
      effectiveStartedAt,
    };
  }

  const ageMinutes = Math.max(
    0,
    (now.getTime() - lastFreshAt.getTime()) / 60_000,
  );

  // Two-stage cron-aware freshness evaluation:
  // - Stage 2 (finish deadline, default +35m): if `lastFreshAt < prevScheduledFinish`,
  //   the binding missed its finish deadline -> STALE (`reason: "stale"`).
  // - Stage 1 (start deadline, default +15m): if `lastFreshAt >= prevScheduledFinish`
  //   and a newer scheduled occurrence passed `+15m` (`prevScheduledStart > lastFreshAt`):
  //   - Case A: `latestRun.status === "error"` at/after `prevScheduledStart` ->
  //     STALE (`reason: "stale"`, immediate failure alert).
  //   - Case B: `startTrackingAvailable === true` and `effectiveStartedAt < prevScheduledStart` ->
  //     STALE (`reason: "not_started"`, dead scheduler / stuck queue).
  //   - Otherwise: FRESH (run started and within 35m finish grace, or Valkey
  //     start tracking unavailable).
  let stale = ageMinutes > maxAgeMinutes;
  let reason: CriticalBindingFreshnessEvaluation["reason"] = stale
    ? "stale"
    : "fresh";
  let prevScheduledStartAt: Date | null = null;
  const trimmedCron = input.cron?.trim();
  if (trimmedCron) {
    try {
      const finishGraceMs = graceMinutes * 60_000;
      const prevScheduledFinish = prevCronRunAt(trimmedCron, {
        timezone: input.timezone,
        from: new Date(now.getTime() - finishGraceMs + 1),
      });
      if (
        ageMinutes > maxAgeMinutes &&
        lastFreshAt.getTime() < prevScheduledFinish.getTime()
      ) {
        stale = true;
        reason = "stale";
      } else {
        const startGraceMs = startGraceMinutes * 60_000;
        const prevScheduledStart = prevCronRunAt(trimmedCron, {
          timezone: input.timezone,
          from: new Date(now.getTime() - startGraceMs + 1),
        });
        if (prevScheduledStart.getTime() > lastFreshAt.getTime()) {
          prevScheduledStartAt = prevScheduledStart;
          if (
            latestRun?.status === "error" &&
            latestRunAt &&
            latestRunAt.getTime() >= prevScheduledStart.getTime()
          ) {
            stale = true;
            reason = "stale";
          } else if (
            input.startTrackingAvailable === true &&
            (!effectiveStartedAt ||
              effectiveStartedAt.getTime() < prevScheduledStart.getTime())
          ) {
            stale = true;
            reason = "not_started";
          } else {
            stale = false;
            reason = "fresh";
          }
        } else {
          stale = false;
          reason = "fresh";
        }
      }
    } catch {
      // Invalid cron: keep ageMinutes > maxAgeMinutes.
    }
  }

  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    appSlug: input.appSlug,
    binding: input.binding,
    stale,
    reason,
    ageMinutes,
    lastFreshAt,
    lastStatus,
    lastError,
    maxAgeMinutes,
    prevScheduledStartAt,
    effectiveStartedAt,
  };
}

function formatAge(ageMinutes: number | null): string {
  if (ageMinutes === null) return "never materialized";
  const rounded = Number.isInteger(ageMinutes)
    ? String(ageMinutes)
    : ageMinutes.toFixed(1);
  return `${rounded}m`;
}

function truncateError(error: string, maxLen = 300): string {
  return error.length <= maxLen ? error : `${error.slice(0, maxLen - 1)}…`;
}

/**
 * Format a concise plain-text Slack alert message for stale critical bindings.
 */
export function formatCriticalFreshnessAlertText(
  stale: readonly StaleCriticalBindingAlert[],
): string {
  const threshold =
    stale[0]?.maxAgeMinutes ?? getCriticalFreshnessMaxAgeMinutes();
  const header = `[Mako Critical Freshness Alarm] ${stale.length} critical ${
    stale.length === 1 ? "binding" : "bindings"
  } stale (threshold > ${threshold}m):`;
  const lines = stale.map(item => {
    const details: string[] = [`reason: ${item.reason}`];
    if (item.lastStatus) details.push(`status: ${item.lastStatus}`);
    if (item.lastError) {
      details.push(`last error: ${truncateError(item.lastError)}`);
    }
    const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
    return `- ${item.appSlug} / ${item.binding}: age ${formatAge(item.ageMinutes)}${suffix}`;
  });
  return [header, ...lines].join("\n");
}

/**
 * Deliver freshness alerts for stale critical bindings:
 * - Always logs structured `log.error("Critical app binding stale", { ... })`.
 * - Optionally posts a concise plain-text Slack webhook payload when
 *   `APPS_FRESHNESS_ALERT_WEBHOOK_URL` is configured and `dryRun !== true`,
 *   deduplicated per `${projectId}:${binding}` with an in-process cooldown
 *   that resets when the binding becomes fresh again.
 */
export async function deliverCriticalFreshnessAlerts(
  stale: readonly StaleCriticalBindingAlert[],
  options: DeliverCriticalFreshnessAlertsOptions = {},
): Promise<DeliverCriticalFreshnessAlertsResult> {
  const now = options.now ?? new Date();
  const dryRun = options.dryRun === true;
  const log = options.logger ?? defaultLog;
  const cooldownStore = options.cooldownStore ?? defaultCooldownStore;

  if (!dryRun && options.freshKeys) {
    for (const key of options.freshKeys) {
      await cooldownStore.release(key);
    }
  }

  for (const item of stale) {
    log.error("Critical app binding stale", {
      workspaceId: item.workspaceId,
      projectId: item.projectId,
      appSlug: item.appSlug,
      binding: item.binding,
      reason: item.reason,
      ageMinutes: item.ageMinutes,
      lastFreshAt: item.lastFreshAt ? item.lastFreshAt.toISOString() : null,
      lastStatus: item.lastStatus,
      lastError: item.lastError,
      maxAgeMinutes: item.maxAgeMinutes,
      dryRun,
    });
  }

  if (stale.length === 0) {
    return {
      logged: 0,
      webhookSent: 0,
      webhookSuppressed: 0,
      webhookError: null,
      alertPayload: null,
    };
  }

  const fullPayload = { text: formatCriticalFreshnessAlertText(stale) };
  const rawWebhookUrl =
    options.webhookUrl !== undefined
      ? options.webhookUrl
      : process.env.APPS_FRESHNESS_ALERT_WEBHOOK_URL;
  const webhookUrl = rawWebhookUrl?.trim() || null;

  if (dryRun || !webhookUrl) {
    return {
      logged: stale.length,
      webhookSent: 0,
      webhookSuppressed: 0,
      webhookError: null,
      alertPayload: fullPayload,
    };
  }

  const cooldownMinutes =
    options.cooldownMinutes !== undefined &&
    Number.isFinite(options.cooldownMinutes) &&
    options.cooldownMinutes >= 0
      ? options.cooldownMinutes
      : getFreshnessAlertCooldownMinutes();
  const cooldownMs = cooldownMinutes * 60_000;

  const toNotify: StaleCriticalBindingAlert[] = [];
  const acquiredKeys: string[] = [];
  let webhookSuppressed = 0;

  for (const item of stale) {
    const key = bindingAlertKey(item.projectId, item.binding);
    const acquired = await cooldownStore.tryAcquire(key, cooldownMs, now);
    if (!acquired) {
      webhookSuppressed += 1;
      continue;
    }
    toNotify.push(item);
    acquiredKeys.push(key);
  }

  if (toNotify.length === 0) {
    return {
      logged: stale.length,
      webhookSent: 0,
      webhookSuppressed,
      webhookError: null,
      alertPayload: fullPayload,
    };
  }

  const payload = { text: formatCriticalFreshnessAlertText(toNotify) };
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);

  try {
    const response = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!response.ok) {
      const errorMessage = `Webhook returned HTTP ${response.status}`;
      log.warn("Failed to deliver critical freshness webhook alert", {
        status: response.status,
        bindings: toNotify.length,
      });
      for (const key of acquiredKeys) {
        await cooldownStore.release(key);
      }
      return {
        logged: stale.length,
        webhookSent: 0,
        webhookSuppressed,
        webhookError: errorMessage,
        alertPayload: payload,
      };
    }

    return {
      logged: stale.length,
      webhookSent: toNotify.length,
      webhookSuppressed,
      webhookError: null,
      alertPayload: payload,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    log.warn("Failed to deliver critical freshness webhook alert", {
      error: errorMessage,
      bindings: toNotify.length,
    });
    for (const key of acquiredKeys) {
      await cooldownStore.release(key);
    }
    return {
      logged: stale.length,
      webhookSent: 0,
      webhookSuppressed,
      webhookError: errorMessage,
      alertPayload: payload,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function defaultListScheduledApps(
  log: FreshnessAlertLogger,
): Promise<ScheduledAppIndexEntry[]> {
  const workspacesWithApps =
    await appsMetadataRepo.listDistinctProjectWorkspaceIds();
  for (const ws of workspacesWithApps) {
    try {
      await loadAppsIndex(ws);
    } catch (error) {
      log.warn("Apps index refresh failed before critical freshness check", {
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
  const active = entries.filter(e => withRow.has(e.appId));

  const criticalAppIds = active
    .filter(e => e.schedules.some(s => s.refreshTier === "critical"))
    .map(e => e.appId);

  const pathByAppId = new Map<string, string>();
  if (criticalAppIds.length > 0) {
    try {
      const meta =
        await appsMetadataRepo.listIndexEntriesByAppIds(criticalAppIds);
      for (const row of meta) {
        pathByAppId.set(row.appId, row.path);
      }
    } catch (error) {
      log.warn("Failed to resolve app paths for critical freshness alarm", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return active.map(entry => ({
    workspaceId: entry.workspaceId.toString(),
    appId: entry.appId,
    path: pathByAppId.get(entry.appId),
    schedules: entry.schedules,
  }));
}

/**
 * Check freshness of every active `critical` scheduled binding across all
 * workspaces and deliver structured log + optional Slack webhook alerts.
 */
export async function checkCriticalAppsFreshness(
  options: CheckCriticalAppsFreshnessOptions = {},
): Promise<CheckCriticalAppsFreshnessResult> {
  const now = options.now ?? new Date();
  const log = options.logger ?? defaultLog;
  const listSchedules =
    options.listSchedules ?? (() => defaultListScheduledApps(log));
  const listPausedAppIds = options.listPausedAppIds ?? pausedScheduleAppIds;
  const readBindingState = options.readBindingState ?? getBindingState;
  const readRunStartedAt =
    options.readBindingRunStartedAt ?? readBindingRunStartedAt;
  const startGraceMinutes =
    options.startGraceMinutes !== undefined &&
    Number.isFinite(options.startGraceMinutes) &&
    options.startGraceMinutes >= 0
      ? options.startGraceMinutes
      : getCriticalFreshnessStartGraceMinutes();
  const startGraceMs = startGraceMinutes * 60_000;

  const [entries, paused] = await Promise.all([
    listSchedules(),
    listPausedAppIds(),
  ]);

  const stale: StaleCriticalBindingAlert[] = [];
  const freshKeys: string[] = [];
  let checked = 0;

  for (const entry of entries) {
    if (paused.has(entry.appId)) continue;

    const criticalSchedules = entry.schedules.filter(
      schedule => schedule.refreshTier === "critical",
    );
    if (criticalSchedules.length === 0) continue;

    const projectId = entry.appId;
    const workspaceId = entry.workspaceId.toString();
    const appSlug = deriveAppSlug(entry);

    // Evaluate all critical bindings of this app first so Stage 1 (`not_started`)
    // can be applied per-app (grouped by `prevScheduledStart`): if at least 1
    // due binding of the app started for that scheduled slot, suppress Stage 1
    // `not_started` for the rest of the app's bindings (they are staggered /
    // queued behind workspace concurrency and will be caught by Stage 2 at +35m).
    const appStartedSlotMs = new Set<number>();
    const evaluations: Array<{
      binding: string;
      evaluation: CriticalBindingFreshnessEvaluation;
    }> = [];

    for (const schedule of criticalSchedules) {
      checked += 1;
      const [state, started] = await Promise.all([
        readBindingState(projectId, schedule.binding, workspaceId),
        readRunStartedAt(projectId, schedule.binding),
      ]);
      const evaluation = evaluateCriticalBindingFreshness({
        workspaceId,
        projectId,
        appSlug,
        binding: schedule.binding,
        state,
        cron: schedule.cron,
        timezone: schedule.timezone,
        now,
        maxAgeMinutes: options.maxAgeMinutes,
        graceMinutes: options.graceMinutes,
        startGraceMinutes,
        lastStartedAt: started.startedAt,
        startTrackingAvailable: started.available,
      });

      const trimmedCron = schedule.cron?.trim();
      if (trimmedCron) {
        try {
          const slotMs =
            evaluation.prevScheduledStartAt?.getTime() ??
            prevCronRunAt(trimmedCron, {
              timezone: schedule.timezone,
              from: new Date(now.getTime() - startGraceMs + 1),
            }).getTime();
          const startedAtMs = evaluation.effectiveStartedAt?.getTime();
          const freshAtMs = evaluation.lastFreshAt?.getTime();
          if (
            (startedAtMs !== undefined && startedAtMs >= slotMs) ||
            (freshAtMs !== undefined && freshAtMs >= slotMs)
          ) {
            appStartedSlotMs.add(slotMs);
          }
        } catch {
          // Invalid cron: no Stage 1 slot to track.
        }
      }

      evaluations.push({ binding: schedule.binding, evaluation });
    }

    for (const { binding, evaluation } of evaluations) {
      if (evaluation.stale) {
        if (
          evaluation.reason === "not_started" &&
          evaluation.prevScheduledStartAt &&
          appStartedSlotMs.has(evaluation.prevScheduledStartAt.getTime())
        ) {
          // At least one due binding of this app started for this slot;
          // suppress Stage 1 `not_started` and wait for Stage 2 (+35m).
          continue;
        }
        stale.push({
          workspaceId: evaluation.workspaceId,
          projectId: evaluation.projectId,
          appSlug: evaluation.appSlug,
          binding: evaluation.binding,
          reason:
            evaluation.reason === "never_materialized" ||
            evaluation.reason === "not_started"
              ? evaluation.reason
              : "stale",
          ageMinutes: evaluation.ageMinutes,
          lastFreshAt: evaluation.lastFreshAt,
          lastStatus: evaluation.lastStatus,
          lastError: evaluation.lastError,
          maxAgeMinutes: evaluation.maxAgeMinutes,
        });
      } else {
        freshKeys.push(bindingAlertKey(projectId, binding));
      }
    }
  }

  const delivery = await deliverCriticalFreshnessAlerts(stale, {
    now,
    dryRun: options.dryRun,
    webhookUrl: options.webhookUrl,
    cooldownMinutes: options.cooldownMinutes,
    cooldownStore: options.cooldownStore,
    freshKeys,
    fetchImpl: options.fetchImpl,
    logger: log,
  });

  log.info("Apps critical freshness alarm check completed", {
    checked,
    stale: stale.length,
    webhookSent: delivery.webhookSent,
    webhookSuppressed: delivery.webhookSuppressed,
    dryRun: options.dryRun === true,
  });

  return {
    checked,
    stale,
    logged: delivery.logged,
    webhookSent: delivery.webhookSent,
    webhookSuppressed: delivery.webhookSuppressed,
    webhookError: delivery.webhookError,
    alertPayload: delivery.alertPayload,
  };
}
