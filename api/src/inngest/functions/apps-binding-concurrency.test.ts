/**
 * Flow-control configuration for scheduled (`appsBindingMaterializeFunction`)
 * and on-demand async (`appsBindingJobFunction`) binding builds:
 *   - Shared per-workspace env concurrency cap (4) across both functions.
 *   - Global env concurrency cap (8) + per-binding singleton(skip) + per-workspace
 *     throttle (15 / 1m) on scheduled materializations.
 *   - Per-binding env concurrency cap (1) on on-demand async jobs.
 */
import { describe, expect, it } from "vitest";
import {
  APPS_BINDING_BUILD_CONCURRENCY,
  APPS_BINDING_GLOBAL_CONCURRENCY,
  APPS_BINDING_MATERIALIZE_CONCURRENCY,
  APPS_BINDING_MATERIALIZE_SINGLETON,
  APPS_BINDING_MATERIALIZE_THROTTLE,
  APPS_BINDING_PER_BINDING_CONCURRENCY,
  APPS_BINDING_WORKSPACE_CONCURRENCY,
} from "./apps-binding-concurrency";
import { appsBindingMaterializeFunction } from "./apps-binding-refresh";
import { appsBindingJobFunction } from "./apps-binding-job";

function optsOf(fn: unknown): {
  concurrency?: unknown;
  singleton?: unknown;
  throttle?: unknown;
} {
  return (
    fn as {
      opts: { concurrency?: unknown; singleton?: unknown; throttle?: unknown };
    }
  ).opts;
}

describe("binding build flow control", () => {
  it("uses env-scoped concurrency caps with global (8), workspace (4), and per-binding (1)", () => {
    for (const limit of [
      APPS_BINDING_GLOBAL_CONCURRENCY,
      APPS_BINDING_WORKSPACE_CONCURRENCY,
      APPS_BINDING_PER_BINDING_CONCURRENCY,
    ]) {
      expect(limit.scope).toBe("env");
      expect(limit.key).toMatch(/^"apps-binding[-a-z]*:?"/);
    }
    expect(APPS_BINDING_MATERIALIZE_CONCURRENCY.map(l => l.limit)).toEqual([
      8, 4,
    ]);
    expect(APPS_BINDING_BUILD_CONCURRENCY.map(l => l.limit)).toEqual([4, 1]);
    // Both functions share the exact same workspace concurrency budget.
    expect(APPS_BINDING_MATERIALIZE_CONCURRENCY[1]).toBe(
      APPS_BINDING_WORKSPACE_CONCURRENCY,
    );
    expect(APPS_BINDING_BUILD_CONCURRENCY[0]).toBe(
      APPS_BINDING_WORKSPACE_CONCURRENCY,
    );
  });

  it("configures singleton(skip) and per-workspace throttle on appsBindingMaterializeFunction", () => {
    const opts = optsOf(appsBindingMaterializeFunction);
    expect(opts.concurrency).toBe(APPS_BINDING_MATERIALIZE_CONCURRENCY);
    expect(opts.singleton).toEqual(APPS_BINDING_MATERIALIZE_SINGLETON);
    expect(opts.singleton).toEqual({ key: "event.data.key", mode: "skip" });
    expect(opts.throttle).toEqual(APPS_BINDING_MATERIALIZE_THROTTLE);
    expect(opts.throttle).toEqual({
      limit: 15,
      period: "1m",
      key: "event.data.workspaceId",
    });
  });

  it("wires shared workspace + per-binding concurrency onto appsBindingJobFunction", () => {
    expect(optsOf(appsBindingJobFunction).concurrency).toBe(
      APPS_BINDING_BUILD_CONCURRENCY,
    );
  });
});
