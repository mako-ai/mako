import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../client", () => ({
  inngest: {
    createFunction: vi.fn(
      (_options: unknown, handler: (ctx: unknown) => unknown) => ({ handler }),
    ),
  },
}));

const mocks = vi.hoisted(() => ({
  sweepIdleBoxes: vi.fn(),
  realSweepDeps: vi.fn(),
  logBoxUsage: vi.fn(),
  gcIdlePvcs: vi.fn(),
}));

vi.mock("../../apps/sandbox/k8s-provider", async importOriginal => {
  const actual =
    await importOriginal<typeof import("../../apps/sandbox/k8s-provider")>();
  return {
    ...actual,
    k8sAppsSandboxProvider: {
      ...actual.k8sAppsSandboxProvider,
      id: "k8s" as const,
      gcIdlePvcs: mocks.gcIdlePvcs,
    },
  };
});

vi.mock("../../apps/box-idle.service", async importOriginal => {
  const actual =
    await importOriginal<typeof import("../../apps/box-idle.service")>();
  return {
    ...actual,
    sweepIdleBoxes: mocks.sweepIdleBoxes,
    realSweepDeps: mocks.realSweepDeps,
    logBoxUsage: mocks.logBoxUsage,
  };
});

import {
  appsBoxIdleSweepFunction,
  appsBoxPausedReaperFunction,
} from "./apps-box-idle";

type HandlerFn = (ctx: {
  step: { run: <T>(name: string, fn: () => Promise<T> | T) => Promise<T> };
}) => Promise<unknown>;

function runHandler(fn: unknown) {
  return (fn as { handler: HandlerFn }).handler({
    step: {
      run: async (_name, cb) => cb(),
    },
  });
}

const ENV_KEYS = [
  "APPS_SANDBOX_PROVIDER",
  "E2B_API_KEY",
  "APPS_BOX_IDLE_SWEEP",
  "APPS_BOX_REAPER",
] as const;

describe("apps-box-idle Inngest functions under k8s provider", () => {
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("appsBoxIdleSweepFunction sweeps idle k8s pods even without E2B_API_KEY", async () => {
    process.env.APPS_SANDBOX_PROVIDER = "k8s";
    mocks.realSweepDeps.mockReturnValue({ listBoxes: vi.fn() });
    mocks.sweepIdleBoxes.mockResolvedValue({
      running: 2,
      paused: 1,
      pausedNow: [
        {
          sessionKey: "6846e6a01b05af0948070582:6846e6a01b05af0",
          sandboxId: "uid-1",
          idleMinutes: 14,
        },
      ],
      kept: [],
      skipped: [
        {
          sessionKey: "6846e6a01b05af0948070582:2ej8m72pihz87dy",
          reason: "not idle yet: due in 6 min",
        },
      ],
      usage: [],
    });

    const out = await runHandler(appsBoxIdleSweepFunction);

    expect(mocks.realSweepDeps).toHaveBeenCalledTimes(1);
    expect(mocks.sweepIdleBoxes).toHaveBeenCalledTimes(1);
    expect(out).toEqual({
      running: 2,
      paused: 1,
      pausedNow: 1,
      kept: 0,
      skipped: 1,
    });
  });

  it("appsBoxPausedReaperFunction invokes gcIdlePvcs() under k8s without E2B_API_KEY", async () => {
    process.env.APPS_SANDBOX_PROVIDER = "k8s";
    process.env.APPS_BOX_REAPER = "on";
    mocks.gcIdlePvcs.mockResolvedValue({
      scanned: 3,
      deleted: ["sbox-pvc-old-1"],
      kept: ["sbox-pvc-live-1", "sbox-pvc-recent-1"],
      errors: [],
    });

    const out = await runHandler(appsBoxPausedReaperFunction);

    expect(mocks.gcIdlePvcs).toHaveBeenCalledTimes(1);
    expect(mocks.gcIdlePvcs).toHaveBeenCalledWith({ dryRun: false });
    expect(out).toEqual({
      provider: "k8s",
      mode: "on",
      scanned: 3,
      deleted: 1,
      kept: 2,
      errors: 0,
    });
  });

  it("appsBoxPausedReaperFunction passes dryRun: true when APPS_BOX_REAPER=dryrun", async () => {
    process.env.APPS_SANDBOX_PROVIDER = "k8s";
    process.env.APPS_BOX_REAPER = "dryrun";
    mocks.gcIdlePvcs.mockResolvedValue({
      scanned: 2,
      deleted: ["sbox-pvc-old-1"],
      kept: ["sbox-pvc-live-1"],
      errors: [],
    });

    const out = await runHandler(appsBoxPausedReaperFunction);

    expect(mocks.gcIdlePvcs).toHaveBeenCalledWith({ dryRun: true });
    expect(out).toEqual({
      provider: "k8s",
      mode: "dryrun",
      scanned: 2,
      deleted: 1,
      kept: 1,
      errors: 0,
    });
  });
});
