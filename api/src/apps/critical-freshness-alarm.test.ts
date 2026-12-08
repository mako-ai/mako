/**
 * Unit tests for the 15-minute `critical` binding freshness alarm
 * (`critical-freshness-alarm.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkCriticalAppsFreshness,
  DEFAULT_CRITICAL_FRESHNESS_GRACE_MINUTES,
  DEFAULT_CRITICAL_FRESHNESS_MAX_AGE_MINUTES,
  DEFAULT_CRITICAL_FRESHNESS_START_GRACE_MINUTES,
  DEFAULT_FRESHNESS_ALERT_COOLDOWN_MINUTES,
  evaluateCriticalBindingFreshness,
  getCriticalFreshnessGraceMinutes,
  getCriticalFreshnessMaxAgeMinutes,
  getCriticalFreshnessStartGraceMinutes,
  getFreshnessAlertCooldownMinutes,
  resetCriticalFreshnessAlertCooldowns,
  resolveBindingMaxAgeMinutes,
  type CriticalBindingStateInput,
  type FreshnessAlertCooldownStore,
  type FreshnessAlertLogger,
  type ScheduledAppIndexEntry,
} from "./critical-freshness-alarm";

const BASE_NOW = new Date("2026-12-07T14:00:00.000Z");

function minutesAgo(minutes: number, from: Date = BASE_NOW): Date {
  return new Date(from.getTime() - minutes * 60_000);
}

type LogFn = (message: string, properties?: Record<string, unknown>) => void;

function makeLogger(): FreshnessAlertLogger & {
  error: ReturnType<typeof vi.fn<LogFn>>;
  warn: ReturnType<typeof vi.fn<LogFn>>;
  info: ReturnType<typeof vi.fn<LogFn>>;
} {
  return {
    error: vi.fn<LogFn>(),
    warn: vi.fn<LogFn>(),
    info: vi.fn<LogFn>(),
  };
}

describe("critical-freshness-alarm", () => {
  const originalMaxAge = process.env.APPS_CRITICAL_FRESHNESS_MAX_AGE_MINUTES;
  const originalGrace = process.env.APPS_CRITICAL_FRESHNESS_GRACE_MINUTES;
  const originalStartGrace =
    process.env.APPS_CRITICAL_FRESHNESS_START_GRACE_MINUTES;
  const originalCooldown = process.env.APPS_FRESHNESS_ALERT_COOLDOWN_MINUTES;
  const originalWebhook = process.env.APPS_FRESHNESS_ALERT_WEBHOOK_URL;

  beforeEach(() => {
    resetCriticalFreshnessAlertCooldowns();
    delete process.env.APPS_CRITICAL_FRESHNESS_MAX_AGE_MINUTES;
    delete process.env.APPS_CRITICAL_FRESHNESS_GRACE_MINUTES;
    delete process.env.APPS_CRITICAL_FRESHNESS_START_GRACE_MINUTES;
    delete process.env.APPS_FRESHNESS_ALERT_COOLDOWN_MINUTES;
    delete process.env.APPS_FRESHNESS_ALERT_WEBHOOK_URL;
  });

  afterEach(() => {
    resetCriticalFreshnessAlertCooldowns();
    if (originalMaxAge === undefined) {
      delete process.env.APPS_CRITICAL_FRESHNESS_MAX_AGE_MINUTES;
    } else {
      process.env.APPS_CRITICAL_FRESHNESS_MAX_AGE_MINUTES = originalMaxAge;
    }
    if (originalGrace === undefined) {
      delete process.env.APPS_CRITICAL_FRESHNESS_GRACE_MINUTES;
    } else {
      process.env.APPS_CRITICAL_FRESHNESS_GRACE_MINUTES = originalGrace;
    }
    if (originalStartGrace === undefined) {
      delete process.env.APPS_CRITICAL_FRESHNESS_START_GRACE_MINUTES;
    } else {
      process.env.APPS_CRITICAL_FRESHNESS_START_GRACE_MINUTES =
        originalStartGrace;
    }
    if (originalCooldown === undefined) {
      delete process.env.APPS_FRESHNESS_ALERT_COOLDOWN_MINUTES;
    } else {
      process.env.APPS_FRESHNESS_ALERT_COOLDOWN_MINUTES = originalCooldown;
    }
    if (originalWebhook === undefined) {
      delete process.env.APPS_FRESHNESS_ALERT_WEBHOOK_URL;
    } else {
      process.env.APPS_FRESHNESS_ALERT_WEBHOOK_URL = originalWebhook;
    }
  });

  describe("env var configuration", () => {
    it("defaults maxAgeMinutes to 75 and ignores invalid values", () => {
      expect(getCriticalFreshnessMaxAgeMinutes()).toBe(
        DEFAULT_CRITICAL_FRESHNESS_MAX_AGE_MINUTES,
      );

      process.env.APPS_CRITICAL_FRESHNESS_MAX_AGE_MINUTES = "90";
      expect(getCriticalFreshnessMaxAgeMinutes()).toBe(90);

      for (const invalid of ["0", "-10", "abc", "NaN", "Infinity", ""]) {
        process.env.APPS_CRITICAL_FRESHNESS_MAX_AGE_MINUTES = invalid;
        expect(getCriticalFreshnessMaxAgeMinutes()).toBe(75);
      }
    });

    it("defaults cooldownMinutes to 60 and accepts 0 or positive finite values", () => {
      expect(getFreshnessAlertCooldownMinutes()).toBe(
        DEFAULT_FRESHNESS_ALERT_COOLDOWN_MINUTES,
      );

      process.env.APPS_FRESHNESS_ALERT_COOLDOWN_MINUTES = "30";
      expect(getFreshnessAlertCooldownMinutes()).toBe(30);

      process.env.APPS_FRESHNESS_ALERT_COOLDOWN_MINUTES = "0";
      expect(getFreshnessAlertCooldownMinutes()).toBe(0);

      for (const invalid of ["-5", "nope", "Infinity"]) {
        process.env.APPS_FRESHNESS_ALERT_COOLDOWN_MINUTES = invalid;
        expect(getFreshnessAlertCooldownMinutes()).toBe(60);
      }
    });

    it("defaults startGraceMinutes to 15 and ignores invalid values", () => {
      expect(getCriticalFreshnessStartGraceMinutes()).toBe(
        DEFAULT_CRITICAL_FRESHNESS_START_GRACE_MINUTES,
      );
      expect(DEFAULT_CRITICAL_FRESHNESS_START_GRACE_MINUTES).toBe(15);

      process.env.APPS_CRITICAL_FRESHNESS_START_GRACE_MINUTES = "20";
      expect(getCriticalFreshnessStartGraceMinutes()).toBe(20);

      process.env.APPS_CRITICAL_FRESHNESS_START_GRACE_MINUTES = "0";
      expect(getCriticalFreshnessStartGraceMinutes()).toBe(0);

      for (const invalid of ["-1", "bad", "NaN", "Infinity", ""]) {
        process.env.APPS_CRITICAL_FRESHNESS_START_GRACE_MINUTES = invalid;
        expect(getCriticalFreshnessStartGraceMinutes()).toBe(15);
      }
    });
  });

  describe("evaluateCriticalBindingFreshness", () => {
    it("marks never-materialized bindings as stale with ageMinutes null", () => {
      const result = evaluateCriticalBindingFreshness({
        workspaceId: "ws-1",
        projectId: "app-1",
        appSlug: "exec-kpi",
        binding: "revenue",
        state: null,
        now: BASE_NOW,
      });

      expect(result.stale).toBe(true);
      expect(result.reason).toBe("never_materialized");
      expect(result.ageMinutes).toBeNull();
      expect(result.lastFreshAt).toBeNull();
      expect(result.lastStatus).toBeNull();
      expect(result.lastError).toBeNull();
      expect(result.maxAgeMinutes).toBe(75);
    });

    it("falls back to state.lastRunAt when history is empty and lastStatus is ready or skipped", () => {
      const readyFallback = evaluateCriticalBindingFreshness({
        workspaceId: "ws-1",
        projectId: "app-1",
        appSlug: "exec-kpi",
        binding: "revenue",
        state: {
          lastRunAt: minutesAgo(30),
          lastStatus: "ready",
        },
        now: BASE_NOW,
      });
      expect(readyFallback.stale).toBe(false);
      expect(readyFallback.ageMinutes).toBe(30);

      const skippedFallback = evaluateCriticalBindingFreshness({
        workspaceId: "ws-1",
        projectId: "app-1",
        appSlug: "exec-kpi",
        binding: "revenue",
        state: {
          lastRunAt: minutesAgo(25),
          lastStatus: "skipped",
        },
        now: BASE_NOW,
      });
      expect(skippedFallback.stale).toBe(false);
      expect(skippedFallback.ageMinutes).toBe(25);
    });
  });

  describe("checkCriticalAppsFreshness", () => {
    it("80-minute stale test (dry-run proof): triggers alert with slug, binding, age, and lastError without calling webhook", async () => {
      const logger = makeLogger();
      const fetchMock = vi.fn();

      const entries: ScheduledAppIndexEntry[] = [
        {
          workspaceId: "ws-1",
          appId: "app-exec",
          path: "sales/exec-dashboard",
          schedules: [
            {
              binding: "daily_kpis",
              cron: "*/30 * * * *",
              refreshTier: "critical",
            },
          ],
        },
      ];

      const state: CriticalBindingStateInput = {
        lastMaterializedAt: minutesAgo(80),
        history: [
          {
            at: minutesAgo(5),
            status: "error",
            error: "BigQuery slot contention timeout",
          },
          {
            at: minutesAgo(80),
            status: "ready",
            rowCount: 1200,
          },
        ],
      };

      const result = await checkCriticalAppsFreshness({
        now: BASE_NOW,
        dryRun: true,
        webhookUrl: "https://hooks.slack.com/services/T00/B00/XXX",
        fetchImpl: fetchMock as unknown as typeof fetch,
        logger,
        listSchedules: async () => entries,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => state,
      });

      expect(result.checked).toBe(1);
      expect(result.stale).toHaveLength(1);
      expect(result.stale[0]).toMatchObject({
        workspaceId: "ws-1",
        projectId: "app-exec",
        appSlug: "exec-dashboard",
        binding: "daily_kpis",
        reason: "stale",
        ageMinutes: 80,
        lastStatus: "error",
        lastError: "BigQuery slot contention timeout",
        maxAgeMinutes: 75,
      });

      expect(result.logged).toBe(1);
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        "Critical app binding stale",
        expect.objectContaining({
          appSlug: "exec-dashboard",
          binding: "daily_kpis",
          ageMinutes: 80,
          lastError: "BigQuery slot contention timeout",
          dryRun: true,
        }),
      );

      expect(result.webhookSent).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();

      expect(result.alertPayload).not.toBeNull();
      expect(result.alertPayload?.text).toContain("exec-dashboard");
      expect(result.alertPayload?.text).toContain("daily_kpis");
      expect(result.alertPayload?.text).toContain("80m");
      expect(result.alertPayload?.text).toContain(
        "BigQuery slot contention timeout",
      );
    });

    it("70-minute fresh test (0 false positives): does NOT trigger alert", async () => {
      const logger = makeLogger();
      const fetchMock = vi.fn();

      const result = await checkCriticalAppsFreshness({
        now: BASE_NOW,
        webhookUrl: "https://hooks.slack.com/services/T00/B00/XXX",
        fetchImpl: fetchMock as unknown as typeof fetch,
        logger,
        listSchedules: async () => [
          {
            workspaceId: "ws-1",
            appId: "app-1",
            appSlug: "ops-board",
            schedules: [
              {
                binding: "orders",
                cron: "0 * * * *",
                refreshTier: "critical",
              },
            ],
          },
        ],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => ({
          lastMaterializedAt: minutesAgo(70),
          history: [{ at: minutesAgo(70), status: "ready", rowCount: 500 }],
        }),
      });

      expect(result.checked).toBe(1);
      expect(result.stale).toHaveLength(0);
      expect(result.logged).toBe(0);
      expect(result.webhookSent).toBe(0);
      expect(result.alertPayload).toBeNull();
      expect(logger.error).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('treats status: "skipped" (unchanged upstream) 20m ago as fresh', async () => {
      const logger = makeLogger();

      const result = await checkCriticalAppsFreshness({
        now: BASE_NOW,
        logger,
        listSchedules: async () => [
          {
            workspaceId: "ws-1",
            appId: "app-1",
            appSlug: "finance-pulse",
            schedules: [
              {
                binding: "gl_summary",
                cron: "*/30 * * * *",
                refreshTier: "critical",
              },
            ],
          },
        ],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => ({
          lastMaterializedAt: minutesAgo(180),
          history: [
            {
              at: minutesAgo(20),
              status: "skipped",
              skipReason: "upstream_unchanged",
            },
            {
              at: minutesAgo(180),
              status: "ready",
              rowCount: 42,
            },
          ],
        }),
      });

      expect(result.checked).toBe(1);
      expect(result.stale).toHaveLength(0);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('failed latest run (status: "error" 10m ago) after a "ready" run 85m ago triggers alert with ageMinutes 85 and lastError', async () => {
      const logger = makeLogger();

      const result = await checkCriticalAppsFreshness({
        now: BASE_NOW,
        dryRun: true,
        logger,
        listSchedules: async () => [
          {
            workspaceId: "ws-1",
            appId: "app-1",
            appSlug: "leads-live",
            schedules: [
              {
                binding: "pipeline",
                cron: "*/15 * * * *",
                refreshTier: "critical",
              },
            ],
          },
        ],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => ({
          lastMaterializedAt: minutesAgo(85),
          history: [
            {
              at: minutesAgo(10),
              status: "error",
              error: "Syntax error near FROM",
            },
            {
              at: minutesAgo(85),
              status: "ready",
              rowCount: 300,
            },
          ],
        }),
      });

      expect(result.stale).toHaveLength(1);
      expect(result.stale[0].ageMinutes).toBe(85);
      expect(result.stale[0].lastStatus).toBe("error");
      expect(result.stale[0].lastError).toBe("Syntax error near FROM");
      expect(result.stale[0].lastFreshAt?.toISOString()).toBe(
        minutesAgo(85).toISOString(),
      );
    });

    it("ignores non-critical (standard / low / unset) bindings even when 200m old", async () => {
      const logger = makeLogger();
      const readBindingState = vi.fn(async () => ({
        lastMaterializedAt: minutesAgo(200),
        history: [{ at: minutesAgo(200), status: "ready" as const }],
      }));

      const result = await checkCriticalAppsFreshness({
        now: BASE_NOW,
        logger,
        listSchedules: async () => [
          {
            workspaceId: "ws-1",
            appId: "app-non-critical",
            appSlug: "weekly-report",
            schedules: [
              {
                binding: "std_binding",
                cron: "0 * * * *",
                refreshTier: "standard",
              },
              {
                binding: "low_binding",
                cron: "0 6 * * *",
                refreshTier: "low",
              },
              {
                binding: "unset_binding",
                cron: "0 * * * *",
              },
            ],
          },
        ],
        listPausedAppIds: async () => new Set(),
        readBindingState,
      });

      expect(result.checked).toBe(0);
      expect(result.stale).toHaveLength(0);
      expect(readBindingState).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("skips paused apps (pausedScheduleAppIds)", async () => {
      const logger = makeLogger();
      const readBindingState = vi.fn(async () => ({
        lastMaterializedAt: minutesAgo(200),
        history: [{ at: minutesAgo(200), status: "ready" as const }],
      }));

      const result = await checkCriticalAppsFreshness({
        now: BASE_NOW,
        logger,
        listSchedules: async () => [
          {
            workspaceId: "ws-1",
            appId: "app-paused",
            appSlug: "dormant-critical-app",
            schedules: [
              {
                binding: "metrics",
                cron: "*/15 * * * *",
                refreshTier: "critical",
              },
            ],
          },
        ],
        listPausedAppIds: async () => new Set(["app-paused"]),
        readBindingState,
      });

      expect(result.checked).toBe(0);
      expect(result.stale).toHaveLength(0);
      expect(readBindingState).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("webhook delivery + cooldown: fires once, suppresses within 60m, fires after cooldown, and resets after recovery", async () => {
      const logger = makeLogger();
      const webhookUrl = "https://hooks.slack.com/services/T00/B00/TEST";
      const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));

      const schedules: ScheduledAppIndexEntry[] = [
        {
          workspaceId: "ws-1",
          appId: "app-crit",
          appSlug: "core-metrics",
          schedules: [
            {
              binding: "kpi",
              cron: "*/15 * * * *",
              refreshTier: "critical",
            },
          ],
        },
      ];

      const t0 = new Date("2026-12-07T14:00:00.000Z");
      const staleStateAt = (refTime: Date): CriticalBindingStateInput => ({
        lastMaterializedAt: minutesAgo(90, refTime),
        history: [{ at: minutesAgo(90, refTime), status: "ready" }],
      });
      const freshStateAt = (refTime: Date): CriticalBindingStateInput => ({
        lastMaterializedAt: minutesAgo(10, refTime),
        history: [{ at: minutesAgo(10, refTime), status: "ready" }],
      });

      // 1. dryRun does NOT call webhook or prime cooldown
      const dryRes = await checkCriticalAppsFreshness({
        now: t0,
        dryRun: true,
        webhookUrl,
        fetchImpl: fetchMock as unknown as typeof fetch,
        logger,
        listSchedules: async () => schedules,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => staleStateAt(t0),
      });
      expect(dryRes.stale).toHaveLength(1);
      expect(dryRes.webhookSent).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();

      // 2. First real stale tick posts to webhook
      const tick1 = await checkCriticalAppsFreshness({
        now: t0,
        webhookUrl,
        fetchImpl: fetchMock as unknown as typeof fetch,
        logger,
        listSchedules: async () => schedules,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => staleStateAt(t0),
      });
      expect(tick1.webhookSent).toBe(1);
      expect(tick1.webhookSuppressed).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const firstCallBody = JSON.parse(
        String(
          (fetchMock.mock.calls[0] as unknown[])[1] &&
            ((fetchMock.mock.calls[0] as unknown[])[1] as RequestInit).body,
        ),
      ) as { text: string };
      expect(firstCallBody.text).toContain("core-metrics");
      expect(firstCallBody.text).toContain("kpi");
      expect(firstCallBody.text).toContain("90m");

      // 3. 30 minutes later (within 60m cooldown): suppressed
      const t30 = new Date(t0.getTime() + 30 * 60_000);
      const tick2 = await checkCriticalAppsFreshness({
        now: t30,
        webhookUrl,
        fetchImpl: fetchMock as unknown as typeof fetch,
        logger,
        listSchedules: async () => schedules,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => staleStateAt(t30),
      });
      expect(tick2.stale).toHaveLength(1);
      expect(tick2.webhookSent).toBe(0);
      expect(tick2.webhookSuppressed).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 4. 60 minutes later (cooldown elapsed): fires again
      const t60 = new Date(t0.getTime() + 60 * 60_000);
      const tick3 = await checkCriticalAppsFreshness({
        now: t60,
        webhookUrl,
        fetchImpl: fetchMock as unknown as typeof fetch,
        logger,
        listSchedules: async () => schedules,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => staleStateAt(t60),
      });
      expect(tick3.webhookSent).toBe(1);
      expect(tick3.webhookSuppressed).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // 5. 15 minutes later: recovers to fresh (clears cooldown)
      const t75 = new Date(t0.getTime() + 75 * 60_000);
      const tick4 = await checkCriticalAppsFreshness({
        now: t75,
        webhookUrl,
        fetchImpl: fetchMock as unknown as typeof fetch,
        logger,
        listSchedules: async () => schedules,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => freshStateAt(t75),
      });
      expect(tick4.stale).toHaveLength(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // 6. 15 minutes after recovery (only 30m after tick3, < 60m cooldown,
      //    but cooldown was reset by recovery): fires immediately
      const t90 = new Date(t0.getTime() + 90 * 60_000);
      const tick5 = await checkCriticalAppsFreshness({
        now: t90,
        webhookUrl,
        fetchImpl: fetchMock as unknown as typeof fetch,
        logger,
        listSchedules: async () => schedules,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => staleStateAt(t90),
      });
      expect(tick5.webhookSent).toBe(1);
      expect(tick5.webhookSuppressed).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("catches webhook delivery errors without failing the check", async () => {
      const logger = makeLogger();
      const fetchMock = vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      });

      const result = await checkCriticalAppsFreshness({
        now: BASE_NOW,
        webhookUrl: "https://hooks.slack.com/services/T00/B00/FAIL",
        fetchImpl: fetchMock as unknown as typeof fetch,
        logger,
        listSchedules: async () => [
          {
            workspaceId: "ws-1",
            appId: "app-1",
            appSlug: "sales-app",
            schedules: [
              {
                binding: "kpi",
                cron: "*/15 * * * *",
                refreshTier: "critical",
              },
            ],
          },
        ],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => ({
          lastMaterializedAt: minutesAgo(95),
          history: [{ at: minutesAgo(95), status: "ready" }],
        }),
      });

      expect(result.stale).toHaveLength(1);
      expect(result.webhookSent).toBe(0);
      expect(result.webhookError).toBe("ECONNREFUSED");
      expect(logger.warn).toHaveBeenCalledWith(
        "Failed to deliver critical freshness webhook alert",
        expect.objectContaining({ error: "ECONNREFUSED" }),
      );
    });

    it("scales threshold to daily/weekly cron cadence inside critical apps (0 false positives on daily morning runs)", async () => {
      expect(
        resolveBindingMaxAgeMinutes(75, "0 * * * *", "UTC", BASE_NOW),
      ).toBe(75);
      expect(
        resolveBindingMaxAgeMinutes(75, "*/15 * * * *", "UTC", BASE_NOW),
      ).toBe(75);
      expect(
        resolveBindingMaxAgeMinutes(75, "0 6 * * *", "UTC", BASE_NOW),
      ).toBe(1475);
      expect(
        resolveBindingMaxAgeMinutes(75, "0 6 * * 1", "UTC", BASE_NOW),
      ).toBe(10115);
      expect(
        resolveBindingMaxAgeMinutes(75, "not-a-cron", "UTC", BASE_NOW),
      ).toBe(75);

      const logger = makeLogger();
      const result = await checkCriticalAppsFreshness({
        now: BASE_NOW,
        dryRun: true,
        logger,
        listSchedules: async () => [
          {
            workspaceId: "ws-1",
            appId: "app-1",
            appSlug: "intl-sales-dashboard",
            schedules: [
              {
                binding: "intl_calls_2025_q1",
                cron: "0 6 * * *",
                refreshTier: "critical",
              },
              {
                binding: "intl_calls_broken_daily",
                cron: "0 6 * * *",
                refreshTier: "critical",
              },
              {
                binding: "intl_live_hourly",
                cron: "0 * * * *",
                refreshTier: "critical",
              },
            ],
          },
        ],
        listPausedAppIds: async () => new Set(),
        readBindingState: async (_projectId, binding) => {
          if (binding === "intl_calls_2025_q1") {
            return {
              lastMaterializedAt: minutesAgo(576),
              history: [{ at: minutesAgo(576), status: "ready" }],
            };
          }
          if (binding === "intl_calls_broken_daily") {
            return {
              lastMaterializedAt: minutesAgo(1480),
              history: [{ at: minutesAgo(1480), status: "ready" }],
            };
          }
          return {
            lastMaterializedAt: minutesAgo(40),
            history: [{ at: minutesAgo(40), status: "ready" }],
          };
        },
      });

      expect(result.checked).toBe(3);
      expect(result.stale).toHaveLength(1);
      expect(result.stale[0]?.binding).toBe("intl_calls_broken_daily");
      expect(result.stale[0]?.maxAgeMinutes).toBe(1475);
      expect(result.stale[0]?.ageMinutes).toBe(1480);
    });

    it("business-hours cron (45 7-19 * * * Europe/Zurich): raises 0 alerts overnight after 19:45 CET success", async () => {
      const scheduleEntry: ScheduledAppIndexEntry = {
        workspaceId: "ws-1",
        appId: "app-1",
        appSlug: "intl-sales-dashboard",
        schedules: [
          {
            binding: "intl_offers_recent",
            cron: "45 7-19 * * *",
            timezone: "Europe/Zurich",
            refreshTier: "critical",
          },
        ],
      };

      const overnight = await checkCriticalAppsFreshness({
        now: new Date("2026-12-07T20:15:00.000Z"),
        dryRun: true,
        logger: makeLogger(),
        listSchedules: async () => [scheduleEntry],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => ({
          lastMaterializedAt: new Date("2026-12-07T18:46:30.000Z"),
          history: [
            { at: new Date("2026-12-07T18:46:30.000Z"), status: "ready" },
          ],
        }),
      });
      expect(overnight.checked).toBe(1);
      expect(overnight.stale).toHaveLength(0);
    });

    it("business-hours cron (45 7-19 * * * Europe/Zurich): missed 07:45 CET run stays quiet at 08:15 CET and alerts by 08:20+ CET (35m grace)", async () => {
      expect(getCriticalFreshnessGraceMinutes()).toBe(
        DEFAULT_CRITICAL_FRESHNESS_GRACE_MINUTES,
      );
      expect(DEFAULT_CRITICAL_FRESHNESS_GRACE_MINUTES).toBe(35);

      const scheduleEntry: ScheduledAppIndexEntry = {
        workspaceId: "ws-1",
        appId: "app-1",
        appSlug: "intl-sales-dashboard",
        schedules: [
          {
            binding: "intl_offers_recent",
            cron: "45 7-19 * * *",
            timezone: "Europe/Zurich",
            refreshTier: "critical",
          },
        ],
      };

      const staleState = {
        lastMaterializedAt: new Date("2026-12-07T18:46:30.000Z"),
        history: [
          {
            at: new Date("2026-12-07T18:46:30.000Z"),
            status: "ready" as const,
          },
        ],
      };

      // At 08:15 CET (07:15Z, 30m after 07:45 CET): still within 35m grace -> 0 alert.
      const withinGrace = await checkCriticalAppsFreshness({
        now: new Date("2026-12-08T07:15:00.000Z"),
        dryRun: true,
        logger: makeLogger(),
        listSchedules: async () => [scheduleEntry],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => staleState,
      });
      expect(withinGrace.stale).toHaveLength(0);

      // At 08:20 CET (07:20Z, 35m after 07:45 CET) / 08:30 CET tick: past 35m grace -> alerts.
      const missedMorning = await checkCriticalAppsFreshness({
        now: new Date("2026-12-08T07:30:00.000Z"),
        dryRun: true,
        logger: makeLogger(),
        listSchedules: async () => [scheduleEntry],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => staleState,
      });
      expect(missedMorning.checked).toBe(1);
      expect(missedMorning.stale).toHaveLength(1);
      expect(missedMorning.stale[0]?.binding).toBe("intl_offers_recent");
    });

    it("business-hours cron (45 7-19 * * * Europe/Zurich): 07:45 CET run that started and failed alerts by 08:20+ CET", async () => {
      const scheduleEntry: ScheduledAppIndexEntry = {
        workspaceId: "ws-1",
        appId: "app-1",
        appSlug: "intl-sales-dashboard",
        schedules: [
          {
            binding: "intl_offers_recent",
            cron: "45 7-19 * * *",
            timezone: "Europe/Zurich",
            refreshTier: "critical",
          },
        ],
      };

      const failedMorning = await checkCriticalAppsFreshness({
        now: new Date("2026-12-08T07:30:00.000Z"),
        dryRun: true,
        logger: makeLogger(),
        listSchedules: async () => [scheduleEntry],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => ({
          lastMaterializedAt: new Date("2026-12-07T18:46:30.000Z"),
          history: [
            {
              at: new Date("2026-12-08T06:46:00.000Z"),
              status: "error",
              error: "BigQuery timeout",
            },
            { at: new Date("2026-12-07T18:46:30.000Z"), status: "ready" },
          ],
        }),
      });
      expect(failedMorning.checked).toBe(1);
      expect(failedMorning.stale).toHaveLength(1);
      expect(failedMorning.stale[0]?.lastStatus).toBe("error");
      expect(failedMorning.stale[0]?.lastError).toBe("BigQuery timeout");
    });

    it("business-hours cron: check at the exact cron second (06:45:00.000Z = 07:45:00.000 CET) stays fresh under 35m grace and alerts at grace=0 despite strict prev()", async () => {
      const state = {
        lastMaterializedAt: new Date("2026-12-07T18:46:30.000Z"),
        history: [
          {
            at: new Date("2026-12-07T18:46:30.000Z"),
            status: "ready" as const,
          },
        ],
      };

      const withGrace = evaluateCriticalBindingFreshness({
        workspaceId: "ws-1",
        projectId: "app-1",
        appSlug: "intl-sales-dashboard",
        binding: "intl_offers_recent",
        cron: "45 7-19 * * *",
        timezone: "Europe/Zurich",
        now: new Date("2026-12-08T06:45:00.000Z"),
        state,
      });
      expect(withGrace.stale).toBe(false);

      const zeroGrace = evaluateCriticalBindingFreshness({
        workspaceId: "ws-1",
        projectId: "app-1",
        appSlug: "intl-sales-dashboard",
        binding: "intl_offers_recent",
        cron: "45 7-19 * * *",
        timezone: "Europe/Zurich",
        now: new Date("2026-12-08T06:45:00.000Z"),
        graceMinutes: 0,
        state,
      });
      expect(zeroGrace.stale).toBe(true);
      expect(zeroGrace.reason).toBe("stale");
    });

    it("business-hours cron: check at the exact cron+grace second (08:20:00.000 CET = 07:45:00.000 + 35m) alerts despite strict prev()", async () => {
      const evaluation = evaluateCriticalBindingFreshness({
        workspaceId: "ws-1",
        projectId: "app-1",
        appSlug: "intl-sales-dashboard",
        binding: "intl_offers_recent",
        cron: "45 7-19 * * *",
        timezone: "Europe/Zurich",
        now: new Date("2026-12-08T07:20:00.000Z"),
        state: {
          lastMaterializedAt: new Date("2026-12-07T18:46:30.000Z"),
          history: [
            { at: new Date("2026-12-07T18:46:30.000Z"), status: "ready" },
          ],
        },
      });
      expect(evaluation.stale).toBe(true);
      expect(evaluation.reason).toBe("stale");
    });

    it("Stage 1 (not_started at +15m): missed 07:45 CET run with Valkey start tracking alerts at 08:00 CET with reason not_started", () => {
      const evaluation = evaluateCriticalBindingFreshness({
        workspaceId: "ws-1",
        projectId: "app-1",
        appSlug: "intl-sales-dashboard",
        binding: "intl_offers_recent",
        cron: "45 7-19 * * *",
        timezone: "Europe/Zurich",
        now: new Date("2026-12-08T07:00:00.000Z"),
        startTrackingAvailable: true,
        lastStartedAt: null,
        state: {
          lastMaterializedAt: new Date("2026-12-07T18:46:30.000Z"),
          history: [
            { at: new Date("2026-12-07T18:46:30.000Z"), status: "ready" },
          ],
        },
      });
      expect(evaluation.stale).toBe(true);
      expect(evaluation.reason).toBe("not_started");
    });

    it("Stage 1 suppressed when run started: 07:45 CET started at 07:55 CET stays quiet at 08:00 and 08:15 CET, then alerts at 08:30 CET", () => {
      const state: CriticalBindingStateInput = {
        lastMaterializedAt: new Date("2026-12-07T18:46:30.000Z"),
        history: [
          { at: new Date("2026-12-07T18:46:30.000Z"), status: "ready" },
        ],
      };
      const baseInput = {
        workspaceId: "ws-1",
        projectId: "app-1",
        appSlug: "intl-sales-dashboard",
        binding: "intl_offers_recent",
        cron: "45 7-19 * * *",
        timezone: "Europe/Zurich",
        startTrackingAvailable: true,
        lastStartedAt: new Date("2026-12-08T06:55:00.000Z"),
        state,
      };

      const at0800 = evaluateCriticalBindingFreshness({
        ...baseInput,
        now: new Date("2026-12-08T07:00:00.000Z"),
      });
      expect(at0800.stale).toBe(false);
      expect(at0800.reason).toBe("fresh");

      const at0815 = evaluateCriticalBindingFreshness({
        ...baseInput,
        now: new Date("2026-12-08T07:15:00.000Z"),
      });
      expect(at0815.stale).toBe(false);
      expect(at0815.reason).toBe("fresh");

      const at0830 = evaluateCriticalBindingFreshness({
        ...baseInput,
        now: new Date("2026-12-08T07:30:00.000Z"),
      });
      expect(at0830.stale).toBe(true);
      expect(at0830.reason).toBe("stale");
    });

    it("Stage 1 graceful degradation when Valkey unavailable: stays quiet at 08:00 and 08:15 CET, alerts at 08:30 CET (+35m)", () => {
      const state: CriticalBindingStateInput = {
        lastMaterializedAt: new Date("2026-12-07T18:46:30.000Z"),
        history: [
          { at: new Date("2026-12-07T18:46:30.000Z"), status: "ready" },
        ],
      };
      const baseInput = {
        workspaceId: "ws-1",
        projectId: "app-1",
        appSlug: "intl-sales-dashboard",
        binding: "intl_offers_recent",
        cron: "45 7-19 * * *",
        timezone: "Europe/Zurich",
        startTrackingAvailable: false,
        lastStartedAt: null,
        state,
      };

      expect(
        evaluateCriticalBindingFreshness({
          ...baseInput,
          now: new Date("2026-12-08T07:00:00.000Z"),
        }).stale,
      ).toBe(false);

      expect(
        evaluateCriticalBindingFreshness({
          ...baseInput,
          now: new Date("2026-12-08T07:15:00.000Z"),
        }).stale,
      ).toBe(false);

      const at0830 = evaluateCriticalBindingFreshness({
        ...baseInput,
        now: new Date("2026-12-08T07:30:00.000Z"),
      });
      expect(at0830.stale).toBe(true);
      expect(at0830.reason).toBe("stale");
    });

    it("failed run after 07:45 CET (status: error at 06:46Z) alerts promptly at 08:00 CET (+15m) with reason stale and lastError", () => {
      const evaluation = evaluateCriticalBindingFreshness({
        workspaceId: "ws-1",
        projectId: "app-1",
        appSlug: "intl-sales-dashboard",
        binding: "intl_offers_recent",
        cron: "45 7-19 * * *",
        timezone: "Europe/Zurich",
        now: new Date("2026-12-08T07:00:00.000Z"),
        startTrackingAvailable: true,
        lastStartedAt: new Date("2026-12-08T06:45:30.000Z"),
        state: {
          lastMaterializedAt: new Date("2026-12-07T18:46:30.000Z"),
          history: [
            {
              at: new Date("2026-12-08T06:46:00.000Z"),
              status: "error",
              error: "BigQuery timeout",
            },
            { at: new Date("2026-12-07T18:46:30.000Z"), status: "ready" },
          ],
        },
      });
      expect(evaluation.stale).toBe(true);
      expect(evaluation.reason).toBe("stale");
      expect(evaluation.lastError).toBe("BigQuery timeout");
    });

    it("per-app Stage 1 (0 of 2 due bindings started at +15m): fires Stage 1 not_started and includes reason in alert payload", async () => {
      const scheduleEntry: ScheduledAppIndexEntry = {
        workspaceId: "ws-1",
        appId: "app-1",
        appSlug: "intl-sales-dashboard",
        schedules: [
          {
            binding: "offers_a",
            cron: "45 7-19 * * *",
            timezone: "Europe/Zurich",
            refreshTier: "critical",
          },
          {
            binding: "offers_b",
            cron: "45 7-19 * * *",
            timezone: "Europe/Zurich",
            refreshTier: "critical",
          },
        ],
      };
      const yesterdayState: CriticalBindingStateInput = {
        lastMaterializedAt: new Date("2026-12-07T18:46:30.000Z"),
        history: [
          { at: new Date("2026-12-07T18:46:30.000Z"), status: "ready" },
        ],
      };

      const result = await checkCriticalAppsFreshness({
        now: new Date("2026-12-08T07:00:00.000Z"),
        dryRun: true,
        logger: makeLogger(),
        listSchedules: async () => [scheduleEntry],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => yesterdayState,
        readBindingRunStartedAt: async () => ({
          available: true,
          startedAt: null,
        }),
      });

      expect(result.checked).toBe(2);
      expect(result.stale).toHaveLength(2);
      expect(result.stale.map(s => s.reason)).toEqual([
        "not_started",
        "not_started",
      ]);
      expect(result.alertPayload?.text).toContain("reason: not_started");
    });

    it("per-app Stage 1 (1 of 2 due bindings started at +2m): suppresses Stage 1 at +15m, then Stage 2 fires on the unfinished 2nd binding at +35m", async () => {
      const scheduleEntry: ScheduledAppIndexEntry = {
        workspaceId: "ws-1",
        appId: "app-1",
        appSlug: "intl-sales-dashboard",
        schedules: [
          {
            binding: "offers_a",
            cron: "45 7-19 * * *",
            timezone: "Europe/Zurich",
            refreshTier: "critical",
          },
          {
            binding: "offers_b",
            cron: "45 7-19 * * *",
            timezone: "Europe/Zurich",
            refreshTier: "critical",
          },
        ],
      };
      const yesterdayState: CriticalBindingStateInput = {
        lastMaterializedAt: new Date("2026-12-07T18:46:30.000Z"),
        history: [
          { at: new Date("2026-12-07T18:46:30.000Z"), status: "ready" },
        ],
      };
      const readRunStartedAt = async (_projectId: string, binding: string) => ({
        available: true,
        startedAt:
          binding === "offers_a" ? new Date("2026-12-08T06:47:00.000Z") : null,
      });

      // At 08:00 CET (+15m): offers_a started at +2m, offers_b still queued -> 0 Stage 1 alerts.
      const atPlus15 = await checkCriticalAppsFreshness({
        now: new Date("2026-12-08T07:00:00.000Z"),
        dryRun: true,
        logger: makeLogger(),
        listSchedules: async () => [scheduleEntry],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => yesterdayState,
        readBindingRunStartedAt: readRunStartedAt,
      });
      expect(atPlus15.checked).toBe(2);
      expect(atPlus15.stale).toHaveLength(0);

      // At 08:30 CET (+45m, past +35m finish grace): offers_a finished, offers_b never finished -> Stage 2 fires on offers_b.
      const atPlus45 = await checkCriticalAppsFreshness({
        now: new Date("2026-12-08T07:30:00.000Z"),
        dryRun: true,
        logger: makeLogger(),
        listSchedules: async () => [scheduleEntry],
        listPausedAppIds: async () => new Set(),
        readBindingState: async (_projectId, binding) =>
          binding === "offers_a"
            ? {
                lastMaterializedAt: new Date("2026-12-08T06:50:00.000Z"),
                history: [
                  { at: new Date("2026-12-08T06:50:00.000Z"), status: "ready" },
                ],
              }
            : yesterdayState,
        readBindingRunStartedAt: readRunStartedAt,
      });
      expect(atPlus45.stale).toHaveLength(1);
      expect(atPlus45.stale[0]?.binding).toBe("offers_b");
      expect(atPlus45.stale[0]?.reason).toBe("stale");
    });

    it("shared Valkey cooldown across 2 replicas: atomic SET NX suppresses replica 2, releases on webhook failure and on recovery", async () => {
      const storeMap = new Map<string, number>();
      const tryAcquireSpy = vi.fn(
        async (key: string, ttlMs: number, now: Date) => {
          const expiresAt = storeMap.get(key);
          if (expiresAt !== undefined && now.getTime() < expiresAt) {
            return false;
          }
          storeMap.set(key, now.getTime() + ttlMs);
          return true;
        },
      );
      const releaseSpy = vi.fn(async (key: string) => {
        storeMap.delete(key);
      });
      const sharedCooldownStore: FreshnessAlertCooldownStore = {
        tryAcquire: tryAcquireSpy,
        release: releaseSpy,
      };

      const webhookUrl = "https://hooks.slack.com/services/T00/B00/SHARED";
      const schedules: ScheduledAppIndexEntry[] = [
        {
          workspaceId: "ws-1",
          appId: "app-shared",
          appSlug: "core-metrics",
          schedules: [
            {
              binding: "kpi",
              cron: "*/15 * * * *",
              refreshTier: "critical",
            },
          ],
        },
      ];
      const staleStateAt = (ref: Date): CriticalBindingStateInput => ({
        lastMaterializedAt: minutesAgo(90, ref),
        history: [{ at: minutesAgo(90, ref), status: "ready" }],
      });
      const freshStateAt = (ref: Date): CriticalBindingStateInput => ({
        lastMaterializedAt: minutesAgo(5, ref),
        history: [{ at: minutesAgo(5, ref), status: "ready" }],
      });

      const t0 = new Date("2026-12-07T14:00:00.000Z");
      const okFetch = vi.fn(async () => new Response("ok", { status: 200 }));

      // Replica 1 acquires cooldown and sends webhook
      const replica1 = await checkCriticalAppsFreshness({
        now: t0,
        webhookUrl,
        cooldownStore: sharedCooldownStore,
        fetchImpl: okFetch as unknown as typeof fetch,
        logger: makeLogger(),
        listSchedules: async () => schedules,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => staleStateAt(t0),
      });
      expect(replica1.webhookSent).toBe(1);
      expect(replica1.webhookSuppressed).toBe(0);
      expect(okFetch).toHaveBeenCalledTimes(1);

      // Replica 2 runs concurrently / immediately after -> suppressed by shared store
      const replica2 = await checkCriticalAppsFreshness({
        now: new Date(t0.getTime() + 1_000),
        webhookUrl,
        cooldownStore: sharedCooldownStore,
        fetchImpl: okFetch as unknown as typeof fetch,
        logger: makeLogger(),
        listSchedules: async () => schedules,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => staleStateAt(t0),
      });
      expect(replica2.webhookSent).toBe(0);
      expect(replica2.webhookSuppressed).toBe(1);
      expect(okFetch).toHaveBeenCalledTimes(1);

      // Recovery releases cooldown key so a subsequent outage alerts immediately
      const t15 = new Date(t0.getTime() + 15 * 60_000);
      const recovered = await checkCriticalAppsFreshness({
        now: t15,
        webhookUrl,
        cooldownStore: sharedCooldownStore,
        fetchImpl: okFetch as unknown as typeof fetch,
        logger: makeLogger(),
        listSchedules: async () => schedules,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => freshStateAt(t15),
      });
      expect(recovered.stale).toHaveLength(0);
      expect(releaseSpy).toHaveBeenCalledWith("app-shared:kpi");

      // Webhook failure releases cooldown so the next 15m tick retries
      const t30 = new Date(t0.getTime() + 30 * 60_000);
      const failFetch = vi.fn(
        async () => new Response("error", { status: 503 }),
      );
      const failedTick = await checkCriticalAppsFreshness({
        now: t30,
        webhookUrl,
        cooldownStore: sharedCooldownStore,
        fetchImpl: failFetch as unknown as typeof fetch,
        logger: makeLogger(),
        listSchedules: async () => schedules,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => staleStateAt(t30),
      });
      expect(failedTick.webhookSent).toBe(0);
      expect(failedTick.webhookError).toBe("Webhook returned HTTP 503");
      expect(releaseSpy).toHaveBeenCalledTimes(2);

      // Next 15m tick retries immediately and succeeds
      const t45 = new Date(t0.getTime() + 45 * 60_000);
      const retryTick = await checkCriticalAppsFreshness({
        now: t45,
        webhookUrl,
        cooldownStore: sharedCooldownStore,
        fetchImpl: okFetch as unknown as typeof fetch,
        logger: makeLogger(),
        listSchedules: async () => schedules,
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => staleStateAt(t45),
      });
      expect(retryTick.webhookSent).toBe(1);
      expect(retryTick.webhookSuppressed).toBe(0);
      expect(okFetch).toHaveBeenCalledTimes(2);
    });

    it("two-stage daytime slot (10:45Z after 09:50Z ready run, age 70m <= 75m): alerts at 11:00Z (+15m) for both dead scheduler and 10:46Z error", async () => {
      const scheduleEntry: ScheduledAppIndexEntry = {
        workspaceId: "ws-1",
        appId: "app-1",
        appSlug: "intl-sales-dashboard",
        schedules: [
          {
            binding: "intl_offers_recent",
            cron: "45 7-19 * * *",
            timezone: "Europe/Zurich",
            refreshTier: "critical",
          },
        ],
      };

      // Dead scheduler on 10:45Z slot (age = 70m <= 75m): alerts at 11:00Z (+15m) with reason=not_started.
      const deadScheduler = await checkCriticalAppsFreshness({
        now: new Date("2026-12-08T11:00:00.000Z"),
        dryRun: true,
        logger: makeLogger(),
        listSchedules: async () => [scheduleEntry],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => ({
          lastMaterializedAt: new Date("2026-12-08T09:50:00.000Z"),
          history: [
            { at: new Date("2026-12-08T09:50:00.000Z"), status: "ready" },
          ],
        }),
        readBindingRunStartedAt: async () => ({
          available: true,
          startedAt: new Date("2026-12-08T09:46:00.000Z"),
        }),
      });
      expect(deadScheduler.stale).toHaveLength(1);
      expect(deadScheduler.stale[0]?.reason).toBe("not_started");

      // Failed run at 10:46Z (age = 70m <= 75m): alerts at 11:00Z (+15m) with reason=stale and lastError.
      const failedDaytime = await checkCriticalAppsFreshness({
        now: new Date("2026-12-08T11:00:00.000Z"),
        dryRun: true,
        logger: makeLogger(),
        listSchedules: async () => [scheduleEntry],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => ({
          lastMaterializedAt: new Date("2026-12-08T09:50:00.000Z"),
          history: [
            {
              at: new Date("2026-12-08T10:46:00.000Z"),
              status: "error",
              error: "BQ slot timeout",
            },
            { at: new Date("2026-12-08T09:50:00.000Z"), status: "ready" },
          ],
        }),
        readBindingRunStartedAt: async () => ({
          available: true,
          startedAt: new Date("2026-12-08T10:45:30.000Z"),
        }),
      });
      expect(failedDaytime.stale).toHaveLength(1);
      expect(failedDaytime.stale[0]?.reason).toBe("stale");
      expect(failedDaytime.stale[0]?.lastError).toBe("BQ slot timeout");
    });

    it("two-stage daily cron (0 6 * * *): alerts at 06:15Z (+15m) when 0 run started", async () => {
      const res = await checkCriticalAppsFreshness({
        now: new Date("2026-12-08T06:15:00.000Z"),
        dryRun: true,
        logger: makeLogger(),
        listSchedules: async () => [
          {
            workspaceId: "ws-1",
            appId: "app-1",
            appSlug: "intl-sales-dashboard",
            schedules: [
              {
                binding: "intl_calls_2025_q1",
                cron: "0 6 * * *",
                timezone: "UTC",
                refreshTier: "critical",
              },
            ],
          },
        ],
        listPausedAppIds: async () => new Set(),
        readBindingState: async () => ({
          lastMaterializedAt: new Date("2026-12-07T06:02:00.000Z"),
          history: [
            { at: new Date("2026-12-07T06:02:00.000Z"), status: "ready" },
          ],
        }),
        readBindingRunStartedAt: async () => ({
          available: true,
          startedAt: new Date("2026-12-07T06:00:30.000Z"),
        }),
      });
      expect(res.stale).toHaveLength(1);
      expect(res.stale[0]?.reason).toBe("not_started");
    });
  });
});
