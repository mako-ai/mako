import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPS_BINDING_MATERIALIZE_EVENT } from "../inngest/functions/apps-binding-concurrency";
import type { AppIndexScheduleJson } from "../repositories/apps-metadata";
import type { AppBindingStateDoc } from "./bindings.service";
import {
  DEFAULT_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES,
  getLowTierOnOpenCooldownMinutes,
  resetLowTierOnOpenBurstGuard,
  triggerLowTierOnOpenRefreshes,
  type LowTierOnOpenEvent,
  type LowTierOnOpenLogger,
} from "./low-tier-on-open";

const WS = "ws-1";
const APP = "app-1";
const NOW = new Date("2026-12-07T12:00:00Z");

type FindIndexEntryFn = (
  appId: string,
  workspaceId?: string,
) => Promise<{
  appId: string;
  workspaceId: string;
  schedules: AppIndexScheduleJson[];
} | null>;

type ReadBindingStateFn = (
  projectId: string,
  binding: string,
  workspaceId?: string,
) => Promise<AppBindingStateDoc | null>;

type SendEventsFn = (events: LowTierOnOpenEvent[]) => Promise<unknown>;

function makeEntry(schedules: AppIndexScheduleJson[]) {
  return {
    appId: APP,
    workspaceId: WS,
    schedules,
  };
}

function minutesAgo(minutes: number, from: Date = NOW): Date {
  return new Date(from.getTime() - minutes * 60_000);
}

describe("getLowTierOnOpenCooldownMinutes", () => {
  const originalEnv = process.env.APPS_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.APPS_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES;
    } else {
      process.env.APPS_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES = originalEnv;
    }
  });

  it("defaults to 60 minutes and ignores invalid/non-positive values", () => {
    delete process.env.APPS_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES;
    expect(getLowTierOnOpenCooldownMinutes()).toBe(
      DEFAULT_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES,
    );

    process.env.APPS_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES = "30";
    expect(getLowTierOnOpenCooldownMinutes()).toBe(30);

    process.env.APPS_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES = "0";
    expect(getLowTierOnOpenCooldownMinutes()).toBe(60);

    process.env.APPS_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES = "-15";
    expect(getLowTierOnOpenCooldownMinutes()).toBe(60);

    process.env.APPS_LOW_TIER_ON_OPEN_COOLDOWN_MINUTES = "not-a-number";
    expect(getLowTierOnOpenCooldownMinutes()).toBe(60);
  });
});

describe("triggerLowTierOnOpenRefreshes", () => {
  beforeEach(() => {
    resetLowTierOnOpenBurstGuard();
  });

  it("returns immediately with 0 state reads when the app has no low-tier schedules", async () => {
    const findIndexEntry = vi.fn<FindIndexEntryFn>(async () =>
      makeEntry([
        { binding: "kpis", cron: "0 * * * *", refreshTier: "critical" },
        { binding: "daily", cron: "0 3 * * *", refreshTier: "standard" },
        { binding: "legacy", cron: "0 4 * * *" },
      ]),
    );
    const readBindingState = vi.fn<ReadBindingStateFn>(async () => null);
    const sendEvents = vi.fn<SendEventsFn>(async () => undefined);

    const result = await triggerLowTierOnOpenRefreshes(WS, APP, {
      now: NOW,
      findIndexEntry,
      readBindingState,
      sendEvents,
    });

    expect(result).toEqual({
      enqueued: 0,
      skippedFresh: 0,
      skippedBurst: 0,
      skippedRecentAttempt: 0,
    });
    expect(readBindingState).not.toHaveBeenCalled();
    expect(sendEvents).not.toHaveBeenCalled();
  });

  it("skips a low-tier binding that was materialized 30m ago (< 60m cooldown)", async () => {
    const findIndexEntry = vi.fn<FindIndexEntryFn>(async () =>
      makeEntry([
        { binding: "archive_stats", cron: "0 3 * * *", refreshTier: "low" },
      ]),
    );
    const readBindingState = vi.fn<ReadBindingStateFn>(async () => ({
      lastMaterializedAt: minutesAgo(30),
      history: [{ at: minutesAgo(30), status: "ready" }],
    }));
    const sendEvents = vi.fn<SendEventsFn>(async () => undefined);

    const result = await triggerLowTierOnOpenRefreshes(WS, APP, {
      now: NOW,
      findIndexEntry,
      readBindingState,
      sendEvents,
    });

    expect(result).toEqual({
      enqueued: 0,
      skippedFresh: 1,
      skippedBurst: 0,
      skippedRecentAttempt: 0,
    });
    expect(sendEvents).not.toHaveBeenCalled();
  });

  it("enqueues APPS_BINDING_MATERIALIZE_EVENT with trigger open_refresh when stale (65m ago)", async () => {
    const findIndexEntry = vi.fn<FindIndexEntryFn>(async () =>
      makeEntry([
        { binding: "archive_stats", cron: "0 3 * * *", refreshTier: "low" },
      ]),
    );
    const readBindingState = vi.fn<ReadBindingStateFn>(async () => ({
      lastMaterializedAt: minutesAgo(65),
      history: [{ at: minutesAgo(65), status: "ready" }],
    }));
    const sendEvents = vi.fn<SendEventsFn>(async () => undefined);

    const result = await triggerLowTierOnOpenRefreshes(WS, APP, {
      now: NOW,
      findIndexEntry,
      readBindingState,
      sendEvents,
    });

    expect(result).toEqual({
      enqueued: 1,
      skippedFresh: 0,
      skippedBurst: 0,
      skippedRecentAttempt: 0,
    });
    expect(sendEvents).toHaveBeenCalledTimes(1);
    expect(sendEvents).toHaveBeenCalledWith([
      {
        name: APPS_BINDING_MATERIALIZE_EVENT,
        data: {
          workspaceId: WS,
          projectId: APP,
          binding: "archive_stats",
          key: `${APP}:archive_stats`,
          trigger: "open_refresh",
        },
      },
    ]);
  });

  it("enqueues immediately when a low-tier binding has never been materialized", async () => {
    const findIndexEntry = vi.fn<FindIndexEntryFn>(async () =>
      makeEntry([
        { binding: "fresh_low", cron: "0 3 * * *", refreshTier: "low" },
      ]),
    );
    const readBindingState = vi.fn<ReadBindingStateFn>(async () => null);
    const sendEvents = vi.fn<SendEventsFn>(async () => undefined);

    const result = await triggerLowTierOnOpenRefreshes(WS, APP, {
      now: NOW,
      findIndexEntry,
      readBindingState,
      sendEvents,
    });

    expect(result.enqueued).toBe(1);
    expect(sendEvents).toHaveBeenCalledTimes(1);
    expect(sendEvents).toHaveBeenCalledWith([
      {
        name: APPS_BINDING_MATERIALIZE_EVENT,
        data: {
          workspaceId: WS,
          projectId: APP,
          binding: "fresh_low",
          key: `${APP}:fresh_low`,
          trigger: "open_refresh",
        },
      },
    ]);
  });

  it("suppresses a second open 10s later via the in-process burst guard", async () => {
    const findIndexEntry = vi.fn<FindIndexEntryFn>(async () =>
      makeEntry([
        { binding: "archive_stats", cron: "0 3 * * *", refreshTier: "low" },
      ]),
    );
    const readBindingState = vi.fn<ReadBindingStateFn>(async () => null);
    const sendEvents = vi.fn<SendEventsFn>(async () => undefined);

    const first = await triggerLowTierOnOpenRefreshes(WS, APP, {
      now: NOW,
      findIndexEntry,
      readBindingState,
      sendEvents,
    });
    const second = await triggerLowTierOnOpenRefreshes(WS, APP, {
      now: new Date(NOW.getTime() + 10_000),
      findIndexEntry,
      readBindingState,
      sendEvents,
    });

    expect(first.enqueued).toBe(1);
    expect(second).toEqual({
      enqueued: 0,
      skippedFresh: 0,
      skippedBurst: 1,
      skippedRecentAttempt: 0,
    });
    expect(readBindingState).toHaveBeenCalledTimes(1);
    expect(sendEvents).toHaveBeenCalledTimes(1);
  });

  it("skips when the latest attempt was an error 2m ago (recent-attempt guard)", async () => {
    const findIndexEntry = vi.fn<FindIndexEntryFn>(async () =>
      makeEntry([
        { binding: "broken_low", cron: "0 3 * * *", refreshTier: "low" },
      ]),
    );
    const readBindingState = vi.fn<ReadBindingStateFn>(async () => ({
      lastMaterializedAt: minutesAgo(180),
      history: [
        { at: minutesAgo(2), status: "error", error: "syntax error" },
        { at: minutesAgo(180), status: "ready" },
      ],
    }));
    const sendEvents = vi.fn<SendEventsFn>(async () => undefined);

    const result = await triggerLowTierOnOpenRefreshes(WS, APP, {
      now: NOW,
      findIndexEntry,
      readBindingState,
      sendEvents,
    });

    expect(result).toEqual({
      enqueued: 0,
      skippedFresh: 0,
      skippedBurst: 0,
      skippedRecentAttempt: 1,
    });
    expect(sendEvents).not.toHaveBeenCalled();
  });

  it("treats status 'skipped' 20m ago as fresh and does not enqueue", async () => {
    const findIndexEntry = vi.fn<FindIndexEntryFn>(async () =>
      makeEntry([
        { binding: "unchanged_low", cron: "0 3 * * *", refreshTier: "low" },
      ]),
    );
    const readBindingState = vi.fn<ReadBindingStateFn>(async () => ({
      lastMaterializedAt: minutesAgo(120),
      history: [
        {
          at: minutesAgo(20),
          status: "skipped",
          skipReason: "upstream_unchanged",
        },
        { at: minutesAgo(120), status: "ready" },
      ],
    }));
    const sendEvents = vi.fn<SendEventsFn>(async () => undefined);

    const result = await triggerLowTierOnOpenRefreshes(WS, APP, {
      now: NOW,
      findIndexEntry,
      readBindingState,
      sendEvents,
    });

    expect(result).toEqual({
      enqueued: 0,
      skippedFresh: 1,
      skippedBurst: 0,
      skippedRecentAttempt: 0,
    });
    expect(sendEvents).not.toHaveBeenCalled();
  });

  it("catches and logs errors without throwing into onAppOpened", async () => {
    const findIndexEntry = vi.fn<FindIndexEntryFn>(async () => {
      throw new Error("db unavailable");
    });
    const warn = vi.fn<LowTierOnOpenLogger["warn"]>();

    await expect(
      triggerLowTierOnOpenRefreshes(WS, APP, {
        now: NOW,
        findIndexEntry,
        logger: { warn },
      }),
    ).resolves.toEqual({
      enqueued: 0,
      skippedFresh: 0,
      skippedBurst: 0,
      skippedRecentAttempt: 0,
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
