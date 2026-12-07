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
import { loggers } from "../logging";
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
 * Default stagger + execution grace window (minutes) after a scheduled cron
 * occurrence before an overdue binding alerts. Covers 0-10m stagger plus
 * workspace concurrency queueing and BQ runtime so normal morning ticks never
 * false-alarm.
 */
export const DEFAULT_CRITICAL_FRESHNESS_GRACE_MINUTES = 25;

/** Default per-binding webhook cooldown (minutes) to prevent alert spam. */
export const DEFAULT_FRESHNESS_ALERT_COOLDOWN_MINUTES = 60;

/** Webhook delivery timeout (ms). */
const WEBHOOK_TIMEOUT_MS = 5_000;

/**
 * In-process per-binding webhook cooldown state:
 * `${projectId}:${binding}` -> last webhook delivery timestamp (ms).
 * Cleared when a binding returns to a fresh state.
 */
const lastWebhookAlertAtByKey = new Map<string, number>();

export function resetCriticalFreshnessAlertCooldowns(): void {
  lastWebhookAlertAtByKey.clear();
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
 * Read `APPS_CRITICAL_FRESHNESS_GRACE_MINUTES` (non-negative finite number,
 * default 25). Invalid values safely fall back to the default.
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
}

export interface CriticalBindingFreshnessEvaluation {
  workspaceId: string;
  projectId: string;
  appSlug: string;
  binding: string;
  stale: boolean;
  reason: "fresh" | "stale" | "never_materialized";
  ageMinutes: number | null;
  lastFreshAt: Date | null;
  lastStatus: AppBindingRun["status"] | null;
  lastError: string | null;
  maxAgeMinutes: number;
}

export interface StaleCriticalBindingAlert {
  workspaceId: string;
  projectId: string;
  appSlug: string;
  binding: string;
  reason: "stale" | "never_materialized";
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
  webhookUrl?: string | null;
  cooldownMinutes?: number;
  fetchImpl?: typeof fetch;
  logger?: FreshnessAlertLogger;
  listSchedules?: () => Promise<ScheduledAppIndexEntry[]>;
  listPausedAppIds?: () => Promise<Set<string>>;
  readBindingState?: (
    projectId: string,
    binding: string,
    workspaceId?: string,
  ) => Promise<CriticalBindingStateInput | null>;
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
): number {
  const trimmed = cron?.trim();
  if (!trimmed) return baseMaxAgeMinutes;
  try {
    const first = nextCronRunAt(trimmed, { timezone, from: now });
    const second = nextCronRunAt(trimmed, { timezone, from: first });
    const cadenceMinutes = Math.round(
      (second.getTime() - first.getTime()) / 60_000,
    );
    if (!Number.isFinite(cadenceMinutes) || cadenceMinutes <= 0) {
      return baseMaxAgeMinutes;
    }
    const graceMinutes = Math.max(15, baseMaxAgeMinutes - 60);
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
  const maxAgeMinutes = resolveBindingMaxAgeMinutes(
    baseMaxAgeMinutes,
    input.cron,
    input.timezone,
    now,
  );

  const state = input.state;
  const history = state?.history ?? [];
  const latestRun = history[0] ?? null;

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
    };
  }

  const ageMinutes = Math.max(
    0,
    (now.getTime() - lastFreshAt.getTime()) / 60_000,
  );

  // If the binding has a valid cron, check whether it actually missed its most
  // recent scheduled occurrence (prevCronRunAt) beyond the configured grace
  // window (`APPS_CRITICAL_FRESHNESS_GRACE_MINUTES`, default 25m). This
  // prevents business-hours crons (e.g. `45 7-19 * * *` Europe/Zurich) from
  // false-positiving overnight after their 19:45 run succeeded, while still
  // alerting promptly when a scheduled run is missed.
  let stale = ageMinutes > maxAgeMinutes;
  const trimmedCron = input.cron?.trim();
  if (stale && trimmedCron) {
    try {
      const graceMinutes =
        input.graceMinutes !== undefined &&
        Number.isFinite(input.graceMinutes) &&
        input.graceMinutes >= 0
          ? input.graceMinutes
          : getCriticalFreshnessGraceMinutes();
      const graceMs = graceMinutes * 60_000;
      const prevScheduled = prevCronRunAt(trimmedCron, {
        timezone: input.timezone,
        from: new Date(now.getTime() - graceMs + 1),
      });
      if (lastFreshAt.getTime() >= prevScheduled.getTime()) {
        stale = false;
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
    reason: stale ? "stale" : "fresh",
    ageMinutes,
    lastFreshAt,
    lastStatus,
    lastError,
    maxAgeMinutes,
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
    const details: string[] = [];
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
  const nowMs = now.getTime();
  const dryRun = options.dryRun === true;
  const log = options.logger ?? defaultLog;

  if (!dryRun && options.freshKeys) {
    for (const key of options.freshKeys) {
      lastWebhookAlertAtByKey.delete(key);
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
  let webhookSuppressed = 0;

  for (const item of stale) {
    const key = bindingAlertKey(item.projectId, item.binding);
    const lastSentAt = lastWebhookAlertAtByKey.get(key);
    if (lastSentAt !== undefined && nowMs - lastSentAt < cooldownMs) {
      webhookSuppressed += 1;
      continue;
    }
    toNotify.push(item);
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
      return {
        logged: stale.length,
        webhookSent: 0,
        webhookSuppressed,
        webhookError: errorMessage,
        alertPayload: payload,
      };
    }

    for (const item of toNotify) {
      lastWebhookAlertAtByKey.set(
        bindingAlertKey(item.projectId, item.binding),
        nowMs,
      );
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

    for (const schedule of criticalSchedules) {
      checked += 1;
      const state = await readBindingState(
        projectId,
        schedule.binding,
        workspaceId,
      );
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
      });

      if (evaluation.stale) {
        stale.push({
          workspaceId: evaluation.workspaceId,
          projectId: evaluation.projectId,
          appSlug: evaluation.appSlug,
          binding: evaluation.binding,
          reason:
            evaluation.reason === "never_materialized"
              ? "never_materialized"
              : "stale",
          ageMinutes: evaluation.ageMinutes,
          lastFreshAt: evaluation.lastFreshAt,
          lastStatus: evaluation.lastStatus,
          lastError: evaluation.lastError,
          maxAgeMinutes: evaluation.maxAgeMinutes,
        });
      } else {
        freshKeys.push(bindingAlertKey(projectId, schedule.binding));
      }
    }
  }

  const delivery = await deliverCriticalFreshnessAlerts(stale, {
    now,
    dryRun: options.dryRun,
    webhookUrl: options.webhookUrl,
    cooldownMinutes: options.cooldownMinutes,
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
