import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppBindingStateDoc } from "../../apps/bindings.service";
import {
  DEFAULT_BINDING_STAGGER_MS,
  bindingStaggerOffsetMs,
  findDueScheduledBindings,
  getBindingStaggerWindowMs,
  isBindingDueAt,
} from "./apps-binding-refresh";

const daily = { schedule: "0 3 * * *", timezone: "UTC" };
const at = (iso: string) => new Date(iso);

describe("isBindingDueAt (binding history is newest-first)", () => {
  it("is due when it has never been attempted", () => {
    expect(isBindingDueAt(daily, null, at("2026-08-31T10:00:00Z"))).toBe(true);
  });

  it("reads the NEWEST attempt, not the oldest — a binding built this morning is not due again", () => {
    const state = {
      lastMaterializedAt: at("2026-08-31T09:11:00Z"),
      history: [
        { at: at("2026-08-31T09:11:00Z"), status: "ready" as const },
        { at: at("2026-08-30T01:30:00Z"), status: "ready" as const },
      ],
    };
    expect(isBindingDueAt(daily, state, at("2026-08-31T10:00:00Z"))).toBe(
      false,
    );
    expect(isBindingDueAt(daily, state, at("2026-09-01T03:01:00Z"))).toBe(true);
  });

  it("backs off from a failed attempt instead of retrying every tick", () => {
    const state = {
      lastMaterializedAt: at("2026-08-30T03:00:00Z"),
      history: [
        {
          at: at("2026-08-31T09:11:00Z"),
          status: "error" as const,
          error: "boom",
        },
        { at: at("2026-08-30T03:00:00Z"), status: "ready" as const },
      ],
    };
    expect(isBindingDueAt(daily, state, at("2026-08-31T09:30:00Z"))).toBe(
      false,
    );
  });

  it("a 15-minute binding is due again 15 minutes after its last attempt", () => {
    const state = {
      history: [{ at: at("2026-08-31T09:11:00Z"), status: "ready" as const }],
    };
    const q = { schedule: "*/15 * * * *", timezone: "UTC" };
    expect(isBindingDueAt(q, state, at("2026-08-31T09:14:00Z"))).toBe(false);
    expect(isBindingDueAt(q, state, at("2026-08-31T09:16:00Z"))).toBe(true);
  });

  it("is never due without a schedule", () => {
    expect(isBindingDueAt({ schedule: undefined }, null)).toBe(false);
  });

  it("advances past a skipped check without re-triggering on the same tick", () => {
    const state = {
      lastMaterializedAt: at("2026-08-31T08:00:00Z"),
      history: [
        {
          at: at("2026-08-31T09:15:02Z"),
          status: "skipped" as const,
          skipReason: "upstream_unchanged",
        },
        { at: at("2026-08-31T08:00:00Z"), status: "ready" as const },
      ],
    };
    const q = { schedule: "*/15 * * * *", timezone: "UTC" };
    expect(isBindingDueAt(q, state, at("2026-08-31T09:20:00Z"))).toBe(false);
    expect(isBindingDueAt(q, state, at("2026-08-31T09:30:01Z"))).toBe(true);
  });
});

describe("bindingStaggerOffsetMs (deterministic jitter)", () => {
  const originalEnv = process.env.APPS_BINDING_STAGGER_MS;
  afterEach(() => {
    if (originalEnv === undefined) delete process.env.APPS_BINDING_STAGGER_MS;
    else process.env.APPS_BINDING_STAGGER_MS = originalEnv;
  });

  it("is deterministic for a given (projectId, binding) and bounded to [0, spreadWindowMs)", () => {
    const a1 = bindingStaggerOffsetMs("proj-1", "sales", 600_000);
    const a2 = bindingStaggerOffsetMs("proj-1", "sales", 600_000);
    expect(a1).toBe(a2);
    expect(a1).toBeGreaterThanOrEqual(0);
    expect(a1).toBeLessThan(600_000);
  });

  it("spreads distinct bindings across the window instead of clustering at 0", () => {
    const offsets = Array.from({ length: 50 }, (_, i) =>
      bindingStaggerOffsetMs(`proj-${i}`, `binding-${i % 5}`, 600_000),
    );
    const unique = new Set(offsets);
    expect(unique.size).toBeGreaterThan(40);
    expect(Math.min(...offsets)).toBeLessThan(150_000);
    expect(Math.max(...offsets)).toBeGreaterThan(450_000);
  });

  it("returns 0 when spreadWindowMs is 0 or negative", () => {
    expect(bindingStaggerOffsetMs("proj-1", "sales", 0)).toBe(0);
    expect(bindingStaggerOffsetMs("proj-1", "sales", -100)).toBe(0);
  });

  it("reads APPS_BINDING_STAGGER_MS from env with a 10-minute default", () => {
    delete process.env.APPS_BINDING_STAGGER_MS;
    expect(getBindingStaggerWindowMs()).toBe(DEFAULT_BINDING_STAGGER_MS);

    process.env.APPS_BINDING_STAGGER_MS = "120000";
    expect(getBindingStaggerWindowMs()).toBe(120_000);

    process.env.APPS_BINDING_STAGGER_MS = "0";
    expect(getBindingStaggerWindowMs()).toBe(0);

    process.env.APPS_BINDING_STAGGER_MS = "not-a-number";
    expect(getBindingStaggerWindowMs()).toBe(DEFAULT_BINDING_STAGGER_MS);
  });
});

describe("findDueScheduledBindings (refreshTier filtering)", () => {
  it("skips refreshTier === 'low' on the 15-min background cron while enqueuing critical, standard, and unset", async () => {
    const readBindingState = vi.fn<
      (
        projectId: string,
        binding: string,
        workspaceId?: string,
      ) => Promise<AppBindingStateDoc | null>
    >(async () => null);

    const due = await findDueScheduledBindings(
      [
        {
          workspaceId: "ws-1",
          appId: "app-1",
          schedules: [
            { binding: "crit", cron: "0 * * * *", refreshTier: "critical" },
            { binding: "std", cron: "0 3 * * *", refreshTier: "standard" },
            { binding: "unset", cron: "0 4 * * *" },
            { binding: "low_only", cron: "*/15 * * * *", refreshTier: "low" },
          ],
        },
      ],
      {
        now: at("2026-08-31T10:00:00Z"),
        readBindingState,
      },
    );

    expect(due).toEqual([
      {
        workspaceId: "ws-1",
        projectId: "app-1",
        binding: "crit",
        key: "app-1:crit",
      },
      {
        workspaceId: "ws-1",
        projectId: "app-1",
        binding: "std",
        key: "app-1:std",
      },
      {
        workspaceId: "ws-1",
        projectId: "app-1",
        binding: "unset",
        key: "app-1:unset",
      },
    ]);
    // Low-tier binding should not even read binding state during the cron scan.
    expect(readBindingState).toHaveBeenCalledTimes(3);
    expect(readBindingState).not.toHaveBeenCalledWith(
      "app-1",
      "low_only",
      "ws-1",
    );
  });
});
