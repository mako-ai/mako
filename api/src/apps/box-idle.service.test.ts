/**
 * The app-box idle policy, offline: no E2B box is created, paused or killed.
 * Every E2B call is a mock; the terminal probe runs against a fake `ps`.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

vi.mock("./sandbox/e2b-fleet", () => ({
  listAppBoxes: vi.fn(),
  openAppBoxById: vi.fn(),
  pauseAppBox: vi.fn(),
  killAppBox: vi.fn(),
}));
vi.mock("./sandbox/e2b-provider", () => ({
  noteSessionPaused: vi.fn(),
  e2bSandboxProvider: { id: "e2b" },
  isSandboxGone: (error: unknown) =>
    error instanceof Error && error.name === "SandboxNotFoundError",
}));
vi.mock("./box-state.service", () => ({ markBoxOffline: vi.fn() }));
vi.mock("./terminal/sessions", () => ({ forgetTerminalCaches: vi.fn() }));
vi.mock("./worktree/box-session", () => ({
  resolveActorIdentity: vi.fn(),
  forgetBoxCaches: vi.fn(),
}));

import type { BoxActivity } from "./box-activity";
import { isPersonActorId, isSystemActor } from "./worktree/worktrees";
import {
  RUNNING_WORK_PROBE,
  boxIdleConfig,
  boxIdleSweepAvailable,
  idleDeadline,
  isPersonSession,
  lastUseOf,
  parseRunningWork,
  planReap,
  realSweepDeps,
  reapPausedBoxes,
  reapSession,
  sweepIdleBoxes,
  usageByWorkspace,
  type ReapDeps,
  type SweepDeps,
} from "./box-idle.service";
import type { RescueResult } from "./box/rescue-commit";
import {
  listAppBoxes,
  openAppBoxById,
  pauseAppBox,
  type AppBoxInfo,
} from "./sandbox/e2b-fleet";
import { k8sAppsSandboxProvider } from "./sandbox/k8s-provider";

const WS = "6846e6a01b05af0948070582";
// Real Mako user ids: 15 characters (auth.service.ts generateId). Hex today,
// base36 for older accounts. The old 24-hex fixture hid a production bug
// where no real user counted as a person.
const USER = "6846e6a01b05af0";
const BASE36_USER = "2ej8m72pihz87dy";
const KEY = `${WS}:${USER}`;
const MIN = 60_000;
const DAY = 86_400_000;
const NOW = Date.parse("2026-11-16T12:00:00Z");
const config = boxIdleConfig({});
const reaperOn = boxIdleConfig({ APPS_BOX_REAPER: "on" });

function appBox(
  overrides: Partial<AppBoxInfo> & { startedMinutesAgo?: number } = {},
): AppBoxInfo {
  const { startedMinutesAgo = 60, ...rest } = overrides;
  return {
    sandboxId: "sbx-1",
    sessionKey: KEY,
    state: "running",
    startedAt: new Date(NOW - startedMinutesAgo * MIN),
    cpuCount: 2,
    memoryMB: 2048,
    ...rest,
  };
}

function activity(
  lastMinutesAgo: number | null,
  extra: Partial<BoxActivity> = {},
): BoxActivity {
  return {
    known: true,
    lastActivityAt:
      lastMinutesAgo === null ? null : new Date(NOW - lastMinutesAgo * MIN),
    activeUntil: null,
    ...extra,
  };
}

const unknown: BoxActivity = {
  known: false,
  lastActivityAt: null,
  activeUntil: null,
};

function mapOf(acts: Record<string, BoxActivity>) {
  return async (keys: string[]) =>
    new Map(keys.map(k => [k, acts[k] ?? unknown]));
}

function sweepDeps(
  boxes: AppBoxInfo[],
  acts: Record<string, BoxActivity>,
  overrides: Partial<SweepDeps> = {},
) {
  const calls: string[] = [];
  const deps: SweepDeps = {
    listBoxes: async () => boxes,
    getActivity: mapOf(acts),
    trackingSince: async () => new Date(NOW - 30 * DAY),
    runningWork: vi.fn(async () => null),
    announceAsleep: vi.fn(async (key: string) => {
      calls.push(`asleep:${key}`);
    }),
    pause: vi.fn(async (id: string) => {
      calls.push(`pause:${id}`);
      return true;
    }),
    pauseHistory: vi.fn(async () => ({ pausedAt: [], holdUntil: null })),
    recordPause: vi.fn(async () => undefined),
    holdPausing: vi.fn(async () => undefined),
    lastResumeCaller: vi.fn(async () => "routes/workflows/workspace.ts:271"),
    now: () => NOW,
    ...overrides,
  };
  return { deps, calls };
}

describe("config", () => {
  it("defaults: 10 idle minutes, 14 days, 10 per run, 2 h hold cap, pause on, reaper OFF", () => {
    expect(config).toEqual({
      enabled: true,
      reaperMode: "off",
      idleMs: 10 * MIN,
      pausedRetentionMs: 14 * DAY,
      reapBatch: 10,
      maxHoldMs: 120 * MIN,
    });
  });

  it("reads the knobs and both switches", () => {
    expect(
      boxIdleConfig({
        APPS_BOX_IDLE_MINUTES: "5",
        APPS_BOX_PAUSED_RETENTION_DAYS: "3",
        APPS_BOX_REAP_BATCH: "2",
        APPS_BOX_IDLE_SWEEP: "off",
        APPS_BOX_REAPER: "on",
        APPS_BOX_MAX_HOLD_MINUTES: "30",
      }),
    ).toEqual({
      enabled: false,
      reaperMode: "on",
      idleMs: 5 * MIN,
      pausedRetentionMs: 3 * DAY,
      reapBatch: 2,
      maxHoldMs: 30 * MIN,
    });
    expect(boxIdleConfig({ APPS_BOX_REAPER: "dryrun" }).reaperMode).toBe(
      "dryrun",
    );
    expect(boxIdleConfig({ APPS_BOX_REAPER: "yes" }).reaperMode).toBe("off");
  });

  it("ignores junk values", () => {
    expect(boxIdleConfig({ APPS_BOX_IDLE_MINUTES: "-1" }).idleMs).toBe(
      10 * MIN,
    );
  });
});

describe("idle detection", () => {
  const since = new Date(NOW - 30 * MIN);

  it("counts from the last real activity", () => {
    expect(lastUseOf(activity(3), since)).toBe(NOW - 3 * MIN);
    expect(idleDeadline(activity(3), since, 10 * MIN)).toBe(NOW + 7 * MIN);
  });

  it("with no record, counts from the start of tracking, never from a box start", () => {
    expect(lastUseOf(activity(null), since)).toBe(since.getTime());
    expect(lastUseOf(undefined, since)).toBe(since.getTime());
  });

  it("a hold for a long command outlasts the idle window", () => {
    const hold = activity(20, { activeUntil: new Date(NOW + 5 * MIN) });
    expect(idleDeadline(hold, since, 10 * MIN)).toBe(NOW + 5 * MIN);
  });
});

describe("sweepIdleBoxes: pause after idle", () => {
  it("pauses a box idle past the window, telling tabs first", async () => {
    const { deps, calls } = sweepDeps([appBox()], { [KEY]: activity(11) });
    const result = await sweepIdleBoxes(deps, config);
    expect(result.pausedNow).toEqual([
      { sessionKey: KEY, sandboxId: "sbx-1", idleMinutes: 11 },
    ]);
    expect(calls).toEqual([`asleep:${KEY}`, "pause:sbx-1"]);
  });

  it("pauses an open-but-idle tab's box even though it is being polled", async () => {
    const { deps } = sweepDeps([appBox({ startedMinutesAgo: 57 })], {
      [KEY]: activity(45),
    });
    expect((await sweepIdleBoxes(deps, config)).pausedNow).toHaveLength(1);
  });

  it("a recent resume is not use: no record + box started 1 minute ago still pauses", async () => {
    const { deps } = sweepDeps([appBox({ startedMinutesAgo: 1 })], {
      [KEY]: activity(null),
    });
    expect((await sweepIdleBoxes(deps, config)).pausedNow).toHaveLength(1);
  });

  it("a resume minutes after the last use does not restart the clock", async () => {
    const { deps } = sweepDeps([appBox({ startedMinutesAgo: 2 })], {
      [KEY]: activity(30),
    });
    expect((await sweepIdleBoxes(deps, config)).pausedNow).toHaveLength(1);
  });

  it("pauses every duplicate box of an idle session", async () => {
    const { deps } = sweepDeps([appBox(), appBox({ sandboxId: "sbx-2" })], {
      [KEY]: activity(30),
    });
    const result = await sweepIdleBoxes(deps, config);
    expect(result.pausedNow.map(p => p.sandboxId)).toEqual(["sbx-1", "sbx-2"]);
  });

  it("honours a shorter configured window", async () => {
    const { deps } = sweepDeps([appBox()], { [KEY]: activity(6) });
    const result = await sweepIdleBoxes(
      deps,
      boxIdleConfig({ APPS_BOX_IDLE_MINUTES: "5" }),
    );
    expect(result.pausedNow).toHaveLength(1);
  });
});

describe("real user ids", () => {
  it("15-char hex, 15-char base36 and legacy 24-hex users are persons", () => {
    for (const user of [USER, BASE36_USER, "6846e6a01b05af0948070999"]) {
      expect(isPersonActorId(user)).toBe(true);
      expect(isPersonSession(`${WS}:${user}`)).toBe(true);
    }
  });

  it("system actors are not", () => {
    for (const actor of [
      "publish",
      "api-key",
      "",
      "API-KEY-X",
      "2EJ8M72PIHZ87DY",
    ]) {
      expect(isPersonActorId(actor)).toBe(false);
      expect(isSystemActor(actor)).toBe(true);
    }
  });

  it("the sweep pauses an idle base36 user's box", async () => {
    const key = `${WS}:${BASE36_USER}`;
    const { deps } = sweepDeps([appBox({ sessionKey: key })], {
      [key]: activity(30),
    });
    expect((await sweepIdleBoxes(deps, config)).pausedNow).toHaveLength(1);
  });

  it("12 boxes of real users, all idle: 12 paused (the production miss)", async () => {
    const keys = Array.from(
      { length: 12 },
      (_, i) =>
        `${WS}:${BASE36_USER.slice(0, 13)}${String(i).padStart(2, "0")}`,
    );
    const { deps } = sweepDeps(
      keys.map((sessionKey, i) =>
        appBox({ sessionKey, sandboxId: `sbx-${i}` }),
      ),
      Object.fromEntries(keys.map(k => [k, activity(30)])),
    );
    expect((await sweepIdleBoxes(deps, config)).pausedNow).toHaveLength(12);
  });
});

describe("sweepIdleBoxes: every skip has a reason", () => {
  it("names a system actor and a session not due yet", async () => {
    const publish = `${WS}:publish`;
    const { deps } = sweepDeps(
      [appBox({ sessionKey: publish, sandboxId: "pub" }), appBox()],
      { [KEY]: activity(4) },
    );
    const result = await sweepIdleBoxes(deps, config);
    expect(result.skipped).toEqual([
      { sessionKey: publish, reason: "not a person session (actor publish)" },
      { sessionKey: KEY, reason: "not idle yet: due in 6 min" },
    ]);
  });
});

describe("sweepIdleBoxes: safety valve", () => {
  const pausesAgo = (...minutes: number[]) =>
    minutes.map(m => new Date(NOW - m * MIN));

  it("3 pauses in 30 min with no use between: hold 30 min, warn with the caller, do not pause", async () => {
    const { deps } = sweepDeps(
      [appBox()],
      { [KEY]: activity(60) },
      {
        pauseHistory: vi.fn(async () => ({
          pausedAt: pausesAgo(25, 14, 3),
          holdUntil: null,
        })),
      },
    );
    const result = await sweepIdleBoxes(deps, config);
    expect(deps.pause).not.toHaveBeenCalled();
    expect(deps.holdPausing).toHaveBeenCalledWith(
      KEY,
      new Date(NOW + 30 * MIN),
    );
    expect(result.kept[0].reason).toBe(
      "safety valve: 3 pauses in 30 min without use; last resume by routes/workflows/workspace.ts:271",
    );
  });

  it("real use between the pauses resets the count", async () => {
    const { deps } = sweepDeps(
      [appBox()],
      { [KEY]: activity(12) },
      {
        pauseHistory: vi.fn(async () => ({
          pausedAt: pausesAgo(25, 20, 15),
          holdUntil: null,
        })),
      },
    );
    const result = await sweepIdleBoxes(deps, config);
    expect(result.pausedNow).toHaveLength(1);
    expect(deps.recordPause).toHaveBeenCalledWith(KEY, new Date(NOW));
  });

  it("pauses older than 30 min do not count", async () => {
    const { deps } = sweepDeps(
      [appBox()],
      { [KEY]: activity(120) },
      {
        pauseHistory: vi.fn(async () => ({
          pausedAt: pausesAgo(50, 40, 35),
          holdUntil: null,
        })),
      },
    );
    expect((await sweepIdleBoxes(deps, config)).pausedNow).toHaveLength(1);
  });

  it("a failed or no-op pause is not recorded, so it cannot trip the valve", async () => {
    for (const pause of [
      vi.fn(async () => {
        throw new Error("E2B 500");
      }),
      vi.fn(async () => false),
    ]) {
      const { deps } = sweepDeps(
        [appBox()],
        { [KEY]: activity(30) },
        { pause },
      );
      await sweepIdleBoxes(deps, config);
      expect(deps.recordPause).not.toHaveBeenCalled();
    }
  });

  it("a pause-history error keeps that session and the tick goes on", async () => {
    const other = `${WS}:${BASE36_USER}`;
    const { deps } = sweepDeps(
      [appBox(), appBox({ sessionKey: other, sandboxId: "sbx-2" })],
      { [KEY]: activity(30), [other]: activity(30) },
      {
        pauseHistory: vi.fn(async (key: string) => {
          if (key === KEY) throw new Error("mongo timeout");
          return { pausedAt: [], holdUntil: null };
        }),
      },
    );
    const result = await sweepIdleBoxes(deps, config);
    expect(result.kept).toEqual([
      { sessionKey: KEY, reason: "pause history unavailable: mongo timeout" },
    ]);
    expect(result.pausedNow.map(p => p.sessionKey)).toEqual([other]);
  });

  it("a failed hold write does not throw out of the tick", async () => {
    const { deps } = sweepDeps(
      [appBox()],
      { [KEY]: activity(60) },
      {
        pauseHistory: vi.fn(async () => ({
          pausedAt: pausesAgo(25, 14, 3),
          holdUntil: null,
        })),
        holdPausing: vi.fn(async () => {
          throw new Error("mongo down");
        }),
      },
    );
    const result = await sweepIdleBoxes(deps, config);
    expect(result.kept[0].reason).toMatch(/^safety valve: 3 pauses/);
  });

  it("real use after the hold was set lifts it", async () => {
    // Hold set 20 min ago until 10 min from now; used 15 min ago; idle since.
    const { deps } = sweepDeps(
      [appBox()],
      { [KEY]: activity(15) },
      {
        pauseHistory: vi.fn(async () => ({
          pausedAt: [],
          holdUntil: new Date(NOW + 10 * MIN),
          holdSetAt: new Date(NOW - 20 * MIN),
        })),
      },
    );
    expect((await sweepIdleBoxes(deps, config)).pausedNow).toHaveLength(1);
  });

  it("while held, the session is kept", async () => {
    const { deps } = sweepDeps(
      [appBox()],
      { [KEY]: activity(60) },
      {
        pauseHistory: vi.fn(async () => ({
          pausedAt: [],
          holdUntil: new Date(NOW + 5 * MIN),
        })),
      },
    );
    const result = await sweepIdleBoxes(deps, config);
    expect(deps.pause).not.toHaveBeenCalled();
    expect(result.kept[0].reason).toMatch(/^safety valve: pausing held until/);
  });
});

describe("sweepIdleBoxes: no pause while active", () => {
  it("keeps a box used 3 minutes ago", async () => {
    const { deps } = sweepDeps([appBox()], { [KEY]: activity(3) });
    const result = await sweepIdleBoxes(deps, config);
    expect(result.pausedNow).toEqual([]);
    expect(deps.pause).not.toHaveBeenCalled();
    expect(deps.announceAsleep).not.toHaveBeenCalled();
  });

  it("keeps a box under a command hold", async () => {
    const { deps } = sweepDeps([appBox()], {
      [KEY]: activity(20, { activeUntil: new Date(NOW + MIN) }),
    });
    expect((await sweepIdleBoxes(deps, config)).pausedNow).toEqual([]);
  });

  it("keeps a box with a workflow run or a terminal command going", async () => {
    for (const work of ["workflow run", "terminal command npm"]) {
      const { deps } = sweepDeps(
        [appBox()],
        { [KEY]: activity(30) },
        {
          runningWork: vi.fn(async () => work),
        },
      );
      const result = await sweepIdleBoxes(deps, config);
      expect(result.pausedNow).toEqual([]);
      expect(result.kept).toEqual([{ sessionKey: KEY, reason: work }]);
    }
  });

  it("2 h cap: a terminal left in vim stops holding the box", async () => {
    const { deps } = sweepDeps(
      [appBox()],
      { [KEY]: activity(121) },
      {
        runningWork: vi.fn(async () => "terminal command vim"),
      },
    );
    const result = await sweepIdleBoxes(deps, config);
    expect(result.kept).toEqual([]);
    expect(result.pausedNow).toEqual([
      {
        sessionKey: KEY,
        sandboxId: "sbx-1",
        idleMinutes: 121,
        note: "terminal command vim ignored: no real use for 120 min",
      },
    ]);
  });

  it("the kept entry names the pty that held the box", async () => {
    const { deps } = sweepDeps(
      [appBox()],
      { [KEY]: activity(30) },
      {
        runningWork: vi.fn(async () => ({
          reason: "terminal command npm",
          pty: "pts/1 (mako-term-t1)",
        })),
      },
    );
    expect((await sweepIdleBoxes(deps, config)).kept).toEqual([
      {
        sessionKey: KEY,
        reason: "terminal command npm",
        pty: "pts/1 (mako-term-t1)",
      },
    ]);
  });

  it("2 h cap: inside the cap, the same command still holds the box", async () => {
    const { deps } = sweepDeps(
      [appBox()],
      { [KEY]: activity(119) },
      {
        runningWork: vi.fn(async () => "terminal command tail"),
      },
    );
    const result = await sweepIdleBoxes(deps, config);
    expect(result.pausedNow).toEqual([]);
    expect(result.kept).toEqual([
      { sessionKey: KEY, reason: "terminal command tail" },
    ]);
  });

  it("keeps a box when the work probe fails", async () => {
    const { deps } = sweepDeps(
      [appBox()],
      { [KEY]: activity(30) },
      {
        runningWork: vi.fn(async () => {
          throw new Error("exec timed out");
        }),
      },
    );
    const result = await sweepIdleBoxes(deps, config);
    expect(deps.pause).not.toHaveBeenCalled();
    expect(result.kept[0].reason).toMatch(/work probe failed/);
  });

  it("re-checks that one session right before pausing", async () => {
    let reads = 0;
    const { deps } = sweepDeps(
      [appBox()],
      {},
      {
        getActivity: async keys => {
          reads += 1;
          // Idle at the first read; someone typed while the probe ran.
          return new Map(
            keys.map(k => [k, reads === 1 ? activity(30) : activity(0)]),
          );
        },
      },
    );
    const result = await sweepIdleBoxes(deps, config);
    expect(reads).toBe(2);
    expect(deps.announceAsleep).not.toHaveBeenCalled();
    expect(deps.pause).not.toHaveBeenCalled();
    expect(result.kept).toEqual([
      { sessionKey: KEY, reason: "used during the sweep" },
    ]);
  });

  it("never touches a box another environment's database owns", async () => {
    const { deps } = sweepDeps([appBox()], {});
    const result = await sweepIdleBoxes(deps, config);
    expect(deps.pause).not.toHaveBeenCalled();
    expect(result.kept[0].reason).toBe("not a session of this database");
  });

  it("never pauses the publish box or an api-key actor's box", async () => {
    const publish = `${WS}:publish`;
    const apiKey = `${WS}:api-key`;
    const { deps } = sweepDeps(
      [
        appBox({ sessionKey: publish, sandboxId: "pub" }),
        appBox({ sessionKey: apiKey, sandboxId: "key" }),
      ],
      { [publish]: activity(600), [apiKey]: activity(600) },
    );
    const result = await sweepIdleBoxes(deps, config);
    expect(deps.pause).not.toHaveBeenCalled();
    expect(deps.runningWork).not.toHaveBeenCalled();
    // Still counted in the usage metrics.
    expect(result.running).toBe(2);
  });

  it("leaves paused boxes alone", async () => {
    const { deps } = sweepDeps([appBox({ state: "paused" })], {
      [KEY]: activity(600),
    });
    const result = await sweepIdleBoxes(deps, config);
    expect(deps.pause).not.toHaveBeenCalled();
    expect(result).toMatchObject({ running: 0, paused: 1 });
  });
});

describe("terminal work probe", () => {
  async function probeWith(psOutput: string, tmuxPanes?: string) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ps-"));
    try {
      const ps = path.join(dir, "ps");
      await fs.writeFile(ps, `#!/bin/sh\ncat <<'EOF'\n${psOutput}\nEOF\n`);
      await fs.chmod(ps, 0o755);
      // `tmux list-panes -a -F '#{pane_tty} #{session_name}'`; no server
      // (exit 1, no output) unless the case gives panes.
      const tmux = path.join(dir, "tmux");
      await fs.writeFile(
        tmux,
        tmuxPanes === undefined
          ? "#!/bin/sh\nexit 1\n"
          : `#!/bin/sh\ncat <<'EOF'\n${tmuxPanes}\nEOF\n`,
      );
      await fs.chmod(tmux, 0o755);
      const { stdout } = await promisify(execFile)(
        "bash",
        ["-c", RUNNING_WORK_PROBE],
        {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        },
      );
      return parseRunningWork(stdout);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  // `ps -eo pid=,ppid=,stat=,tty=,args=` as an E2B app box prints it: the
  // system's getty on tty1 and on the console (both foreground, `+`), the
  // box agent, a Mako terminal (dtach > script > bash) and a dev server.
  const BASE = [
    "    1     0 Ss   ?        /sbin/init",
    "  412     1 Ss+  tty1     /sbin/agetty -o -p -- \\u --noclear tty1 linux",
    "  413     1 Ss+  console  /sbin/agetty -o -p -- \\u --noclear --keep-baud console 115200,38400,9600 vt220",
    "  420     1 Ss+  ttyS0    /sbin/getty -L ttyS0 115200 vt100",
    "  610     1 Sl   ?        node /tmp/mako-box-agent.mjs",
    "  700     1 Ss   ?        dtach -A /tmp/mako-term-t1.sock -r winch script -qf -c bash -l /tmp/mako-hist-t1.raw",
    "  701   700 Ss+  pts/0    script -qf -c bash -l /tmp/mako-hist-t1.raw",
    "  702   701 Ss+  pts/1    bash -l",
    "  800     1 Ss   ?        dtach -n /tmp/mako-term-dev-abc.sock -r winch node /tmp/mako-dev-abc.mjs",
    "  801   800 Ss   pts/2    sh -c node /tmp/mako-dev-abc.mjs",
    "  802   801 Sl+  pts/2    node /tmp/mako-dev-abc.mjs",
  ];

  it("agetty on tty1 and the console, a getty, an idle terminal and a dev server: not work", async () => {
    expect(await probeWith(BASE.join("\n"))).toBeNull();
  });

  it("a foreground command in our dtach terminal is work, and names its pty", async () => {
    expect(
      await probeWith(
        [
          ...BASE.filter(l => !l.includes(" 702 ")),
          "  702   701 Ss   pts/1    bash -l",
          "  730   702 Sl+  pts/1    npm run build",
        ].join("\n"),
      ),
    ).toEqual({
      reason: "terminal command npm",
      pty: "pts/1 (mako-term-t1)",
    });
  });

  it("a foreground command in a tmux-backed terminal is work", async () => {
    expect(
      await probeWith(
        [
          ...BASE,
          "  900     1 Ss   ?        tmux new -A -s mako-t2",
          "  901   900 Ss   pts/3    -bash",
          "  902   901 S+   pts/3    vim notes.md",
        ].join("\n"),
      ),
    ).toEqual({ reason: "terminal command vim", pty: "pts/3 (mako-t2)" });
  });

  it("a tmux-fallback dev server is not work", async () => {
    expect(
      await probeWith(
        [
          ...BASE,
          "  960     1 Ss   ?        tmux new-session -d -s mako-dev-xyz node /tmp/mako-dev-xyz.mjs 2>&1 | tee -a /tmp/mako-dev-xyz.log",
          "  961   960 Ss   pts/4    sh -c node /tmp/mako-dev-xyz.mjs 2>&1 | tee -a /tmp/mako-dev-xyz.log",
          "  962   961 Sl+  pts/4    node /tmp/mako-dev-xyz.mjs",
          "  963   961 S+   pts/4    tee -a /tmp/mako-dev-xyz.log",
        ].join("\n"),
        "/dev/pts/4 mako-dev-xyz",
      ),
    ).toBeNull();
  });

  it("tmux: a dev server under a server a terminal started is not work", async () => {
    expect(
      await probeWith(
        [
          ...BASE,
          "  900     1 Ss   ?        tmux new -A -s mako-t2",
          "  901   900 Ss   pts/3    -bash",
          "  961   900 Ss   pts/4    sh -c node /tmp/launch.mjs 2>&1 | tee -a /tmp/dev.log",
          "  962   961 Sl+  pts/4    node /tmp/launch.mjs",
        ].join("\n"),
        "/dev/pts/3 mako-t2\n/dev/pts/4 mako-dev-xyz",
      ),
    ).toBeNull();
  });

  it("tmux: a terminal under a server a dev server started is work, named by its pane", async () => {
    expect(
      await probeWith(
        [
          ...BASE,
          "  960     1 Ss   ?        tmux new-session -d -s mako-dev-xyz node /tmp/launch.mjs",
          "  901   960 Ss   pts/3    -bash",
          "  902   901 S+   pts/3    vim notes.md",
        ].join("\n"),
        "/dev/pts/3 mako-t2\n/dev/pts/4 mako-dev-xyz",
      ),
    ).toEqual({ reason: "terminal command vim", pty: "pts/3 (mako-t2)" });
  });

  it("a foreground process on a tty outside our sessions is not work", async () => {
    expect(
      await probeWith(
        [
          ...BASE,
          "  950     1 Ss   pts/5    bash",
          "  951   950 S+   pts/5    sleep 1000",
        ].join("\n"),
      ),
    ).toBeNull();
  });

  it("system processes never count, even under our session", async () => {
    expect(
      await probeWith(
        [
          ...BASE.filter(l => !l.includes(" 702 ")),
          "  702   701 Ss   pts/1    bash -l",
          "  740   702 S+   pts/1    /sbin/agetty --noclear tty2",
          "  741   702 S+   pts/1    login -f user",
        ].join("\n"),
      ),
    ).toBeNull();
  });

  it("a workflow-run line still parses", () => {
    expect(parseRunningWork("busy workflow run\n")).toEqual({
      reason: "workflow run",
    });
  });
});

describe("metrics", () => {
  it("counts running and paused boxes and box-seconds per workspace", () => {
    const other = "6846e6a01b05af0948070111";
    const usage = usageByWorkspace(
      [
        appBox({ startedMinutesAgo: 40 }),
        appBox({
          sandboxId: "sbx-2",
          sessionKey: `${WS}:u2`,
          startedMinutesAgo: 10,
        }),
        appBox({ sandboxId: "sbx-3", state: "paused" }),
        appBox({
          sandboxId: "sbx-4",
          sessionKey: `${other}:u3`,
          state: "paused",
        }),
      ],
      NOW,
      120,
    );
    expect(usage).toEqual([
      {
        workspaceId: WS,
        running: 2,
        paused: 1,
        boxSeconds: 240,
        vcpuSeconds: 480,
        uptimeSeconds: 50 * 60,
      },
      {
        workspaceId: other,
        running: 0,
        paused: 1,
        boxSeconds: 0,
        vcpuSeconds: 0,
        uptimeSeconds: 0,
      },
    ]);
  });
});

const saved = (id: string): RescueResult => ({
  status: "saved",
  branch: `mako-presave/${USER}/2026-11-16`,
  commitOid: id.padEnd(40, "0"),
  files: 1,
  excluded: [],
  ignored: [],
});
const clean: RescueResult = { status: "clean", excluded: [], ignored: [] };

function reapDeps(
  boxes: AppBoxInfo[],
  acts: Record<string, BoxActivity>,
  overrides: Partial<ReapDeps> = {},
) {
  const calls: string[] = [];
  const deps: ReapDeps = {
    listBoxes: async () => boxes,
    getActivity: mapOf(acts),
    trackingSince: async () => new Date(NOW - 30 * DAY),
    settle: vi.fn(async (_key: string, id: string) => {
      calls.push(`settle:${id}`);
      return clean;
    }),
    pause: vi.fn(async (id: string) => {
      calls.push(`pause:${id}`);
      return true;
    }),
    kill: vi.fn(async (id: string) => {
      calls.push(`kill:${id}`);
    }),
    forget: vi.fn(async (key: string) => {
      calls.push(`forget:${key}`);
    }),
    now: () => NOW,
    ...overrides,
  };
  return { deps, calls };
}

const paused = (
  extra: Partial<AppBoxInfo> & { startedMinutesAgo?: number } = {},
) => appBox({ state: "paused", startedMinutesAgo: 60 * 24 * 40, ...extra });

describe("planReap: grace rule", () => {
  it("is due when the recorded last use is 15 days old", async () => {
    const { deps } = reapDeps([paused()], { [KEY]: activity(15 * 24 * 60) });
    expect((await planReap(deps, reaperOn)).due).toEqual([
      { sessionKey: KEY, sandboxIds: ["sbx-1"], lastUse: NOW - 15 * DAY },
    ]);
  });

  it("is not due at 13 days", async () => {
    const { deps } = reapDeps([paused()], { [KEY]: activity(13 * 24 * 60) });
    expect((await planReap(deps, reaperOn)).due).toEqual([]);
  });

  it("no record: never due before tracking has run D days, whatever the box's age", async () => {
    const { deps } = reapDeps(
      [paused()],
      { [KEY]: activity(null) },
      {
        trackingSince: async () => new Date(NOW - 2 * DAY),
      },
    );
    expect((await planReap(deps, reaperOn)).due).toEqual([]);
  });

  it("no record and no tracking start: never due", async () => {
    const { deps } = reapDeps(
      [paused()],
      { [KEY]: activity(null) },
      {
        trackingSince: async () => null,
      },
    );
    expect((await planReap(deps, reaperOn)).due).toEqual([]);
  });

  it("no record: due once tracking has run D days", async () => {
    const { deps } = reapDeps(
      [paused()],
      { [KEY]: activity(null) },
      {
        trackingSince: async () => new Date(NOW - 15 * DAY),
      },
    );
    expect((await planReap(deps, reaperOn)).due).toHaveLength(1);
  });

  it("no record + a recent resume: still never counts the box start", async () => {
    const { deps } = reapDeps(
      [paused({ startedMinutesAgo: 5 })],
      { [KEY]: activity(null) },
      { trackingSince: async () => new Date(NOW - 15 * DAY) },
    );
    // Due by tracking age; the 5-minute-old start neither helps nor blocks.
    expect((await planReap(deps, reaperOn)).due[0].lastUse).toBe(
      NOW - 15 * DAY,
    );
  });

  it("never plans a session with a running box", async () => {
    const { deps } = reapDeps([paused(), appBox({ sandboxId: "sbx-2" })], {
      [KEY]: activity(40 * 24 * 60),
    });
    expect((await planReap(deps, reaperOn)).due).toEqual([]);
  });

  it("never plans the publish box or a non-person actor", async () => {
    const pub = `${WS}:publish`;
    const { deps } = reapDeps(
      [
        paused({ sessionKey: pub }),
        paused({ sessionKey: `${WS}:api-key`, sandboxId: "k" }),
      ],
      { [pub]: activity(40 * 24 * 60) },
    );
    const plan = await planReap(deps, reaperOn);
    // Never due, and each one logged with its reason.
    expect(plan).toEqual({
      due: [],
      skipped: [
        { sessionKey: pub, reason: "not a person session (actor publish)" },
        {
          sessionKey: `${WS}:api-key`,
          reason: "not a person session (actor api-key)",
        },
      ],
    });
  });

  it("skips another environment's session", async () => {
    const { deps } = reapDeps([paused()], {});
    expect((await planReap(deps, reaperOn)).skipped).toEqual([
      { sessionKey: KEY, reason: "not a session of this database" },
    ]);
  });

  it("drains a backlog oldest first, a batch per run", async () => {
    const keys = [20, 40, 30].map((days, i) => ({
      key: `${WS}:${USER.slice(0, 14)}${i}`,
      days,
    }));
    const { deps } = reapDeps(
      keys.map(({ key }, i) =>
        paused({ sandboxId: `sbx-${i}`, sessionKey: key }),
      ),
      Object.fromEntries(
        keys.map(({ key, days }) => [key, activity(days * 24 * 60)]),
      ),
    );
    const plan = await planReap(
      deps,
      boxIdleConfig({ APPS_BOX_REAP_BATCH: "2" }),
    );
    expect(plan.due.map(d => (NOW - d.lastUse) / DAY)).toEqual([40, 30]);
  });
});

const candidate = (ids = ["sbx-1"]) => ({
  sessionKey: KEY,
  sandboxIds: ids,
  lastUse: NOW - 20 * DAY,
});

describe("reapSession", () => {
  it("settles every box by id before killing any, then forgets the session", async () => {
    const { deps, calls } = reapDeps(
      [],
      { [KEY]: activity(20 * 24 * 60) },
      {
        settle: vi.fn(async (_k: string, id: string) => {
          calls.push(`settle:${id}`);
          return saved(id);
        }),
      },
    );
    const outcome = await reapSession(deps, candidate(["sbx-1", "sbx-2"]));
    expect(calls).toEqual([
      "settle:sbx-1",
      "settle:sbx-2",
      "kill:sbx-1",
      "kill:sbx-2",
      `forget:${KEY}`,
    ]);
    expect(outcome.action).toBe("deleted");
    expect(deps.settle).toHaveBeenCalledWith(KEY, "sbx-1");
  });

  it("skip on dirty failure: keeps every box, re-pauses what it woke, kills nothing", async () => {
    const { deps, calls } = reapDeps(
      [],
      { [KEY]: activity(20 * 24 * 60) },
      {
        settle: vi.fn(async (_k: string, id: string) => {
          calls.push(`settle:${id}`);
          return id === "sbx-2"
            ? {
                status: "manual" as const,
                reason: "merge_head in progress",
                excluded: [],
                ignored: [],
              }
            : saved(id);
        }),
      },
    );
    const outcome = await reapSession(
      deps,
      candidate(["sbx-1", "sbx-2", "sbx-3"]),
    );
    expect(calls).toEqual([
      "settle:sbx-1",
      "settle:sbx-2",
      "pause:sbx-1",
      "pause:sbx-2",
    ]);
    expect(deps.kill).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      action: "kept",
      reason: "sbx-2: merge_head in progress",
    });
  });

  it("a settle that throws keeps the box", async () => {
    const { deps } = reapDeps(
      [],
      { [KEY]: activity(20 * 24 * 60) },
      {
        settle: vi.fn(async () => {
          throw new Error("Paused sandbox sbx-1 not found");
        }),
      },
    );
    const outcome = await reapSession(deps, candidate());
    expect(deps.kill).not.toHaveBeenCalled();
    expect(outcome.reason).toMatch(/settle failed: Paused sandbox/);
  });

  it("a kill that throws does not stop the others or the step", async () => {
    const { deps, calls } = reapDeps(
      [],
      { [KEY]: activity(20 * 24 * 60) },
      {
        kill: vi.fn(async (id: string) => {
          calls.push(`kill:${id}`);
          if (id === "sbx-1") throw new Error("lease held");
        }),
        forget: vi.fn(async () => {
          throw new Error("redis down");
        }),
      },
    );
    const outcome = await reapSession(deps, candidate(["sbx-1", "sbx-2"]));
    expect(calls).toContain("kill:sbx-2");
    expect(outcome.action).toBe("deleted");
    expect(outcome.killFailures).toEqual([
      "sbx-1: lease held",
      "forget: redis down",
    ]);
  });

  it("keeps a session used since planning, without settling it", async () => {
    const { deps } = reapDeps([], { [KEY]: activity(1) });
    const outcome = await reapSession(deps, candidate());
    expect(deps.settle).not.toHaveBeenCalled();
    expect(outcome.reason).toBe("used since planning");
  });

  it("keeps a session used during the settle, killing nothing", async () => {
    let reads = 0;
    const { deps } = reapDeps(
      [],
      {},
      {
        getActivity: async keys => {
          reads += 1;
          return new Map(
            keys.map(k => [
              k,
              reads === 1 ? activity(20 * 24 * 60) : activity(0),
            ]),
          );
        },
      },
    );
    const outcome = await reapSession(deps, candidate());
    expect(deps.kill).not.toHaveBeenCalled();
    expect(outcome.reason).toBe("used during the settle");
  });

  it("APPS_BOX_REAPER=dryrun plans every due session and touches none", async () => {
    const keys = Array.from(
      { length: 12 },
      (_, i) => `${WS}:${USER.slice(0, 13)}${String(i).padStart(2, "0")}`,
    );
    const { deps } = reapDeps(
      keys.map((key, i) => paused({ sandboxId: `sbx-${i}`, sessionKey: key })),
      Object.fromEntries(keys.map(key => [key, activity(20 * 24 * 60)])),
    );
    const { plan, outcomes } = await reapPausedBoxes(
      deps,
      boxIdleConfig({ APPS_BOX_REAPER: "dryrun" }),
    );
    // All 12, past the batch of 10: the logs show the whole backlog.
    expect(plan.due).toHaveLength(12);
    expect(outcomes).toEqual([]);
    // No resume, no rescue push, no pause, no kill.
    expect(deps.settle).not.toHaveBeenCalled();
    expect(deps.pause).not.toHaveBeenCalled();
    expect(deps.kill).not.toHaveBeenCalled();
    expect(deps.forget).not.toHaveBeenCalled();
  });

  it("plan + reap end to end", async () => {
    const { deps } = reapDeps([paused()], { [KEY]: activity(20 * 24 * 60) });
    const { plan, outcomes } = await reapPausedBoxes(deps, reaperOn);
    expect(plan.due).toHaveLength(1);
    expect(outcomes[0].action).toBe("deleted");
  });
});

describe("k8s provider idle sweep", () => {
  it("boxIdleSweepAvailable() returns true for k8s even without E2B_API_KEY", () => {
    const prevProvider = process.env.APPS_SANDBOX_PROVIDER;
    const prevKey = process.env.E2B_API_KEY;
    try {
      delete process.env.E2B_API_KEY;
      process.env.APPS_SANDBOX_PROVIDER = "k8s";
      expect(boxIdleSweepAvailable()).toBe(true);

      process.env.APPS_SANDBOX_PROVIDER = "local";
      expect(boxIdleSweepAvailable()).toBe(false);

      process.env.APPS_SANDBOX_PROVIDER = "e2b";
      expect(boxIdleSweepAvailable()).toBe(false);

      process.env.E2B_API_KEY = "e2b-test-key";
      expect(boxIdleSweepAvailable()).toBe(true);
    } finally {
      if (prevProvider === undefined) delete process.env.APPS_SANDBOX_PROVIDER;
      else process.env.APPS_SANDBOX_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.E2B_API_KEY;
      else process.env.E2B_API_KEY = prevKey;
    }
  });

  it("realSweepDeps() uses k8s provider (never E2B) to pause idle pods and keep active pods", async () => {
    const prevProvider = process.env.APPS_SANDBOX_PROVIDER;
    const prevKey = process.env.E2B_API_KEY;
    vi.mocked(listAppBoxes).mockClear();
    vi.mocked(openAppBoxById).mockClear();
    vi.mocked(pauseAppBox).mockClear();

    const activeKey = `${WS}:${BASE36_USER}`;
    const listSpy = vi
      .spyOn(k8sAppsSandboxProvider, "listAppBoxes")
      .mockResolvedValue([
        appBox({ sandboxId: "uid-idle", sessionKey: KEY }),
        appBox({ sandboxId: "uid-active", sessionKey: activeKey }),
      ]);
    const execSpy = vi
      .spyOn(k8sAppsSandboxProvider, "execIfReady")
      .mockResolvedValue({
        exitCode: 0,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 10,
        truncated: false,
        sandboxId: "uid-idle",
      });
    const pauseSpy = vi
      .spyOn(k8sAppsSandboxProvider, "pause")
      .mockResolvedValue(true);

    try {
      delete process.env.E2B_API_KEY;
      process.env.APPS_SANDBOX_PROVIDER = "k8s";

      const base = realSweepDeps();
      const result = await sweepIdleBoxes(
        {
          ...base,
          getActivity: mapOf({
            [KEY]: activity(15),
            [activeKey]: activity(3),
          }),
          trackingSince: async () => new Date(NOW - 30 * DAY),
          pauseHistory: vi.fn(async () => ({ pausedAt: [], holdUntil: null })),
          recordPause: vi.fn(async () => undefined),
          holdPausing: vi.fn(async () => undefined),
          lastResumeCaller: vi.fn(async () => null),
          now: () => NOW,
        },
        config,
      );

      expect(listAppBoxes).not.toHaveBeenCalled();
      expect(openAppBoxById).not.toHaveBeenCalled();
      expect(pauseAppBox).not.toHaveBeenCalled();

      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(execSpy).toHaveBeenCalledWith(KEY, RUNNING_WORK_PROBE, {
        timeoutMs: 15_000,
        expectSandboxId: "uid-idle",
      });
      expect(pauseSpy).toHaveBeenCalledTimes(1);
      expect(pauseSpy).toHaveBeenCalledWith(KEY, "uid-idle");
      expect(result.pausedNow).toEqual([
        { sessionKey: KEY, sandboxId: "uid-idle", idleMinutes: 15 },
      ]);
      expect(result.skipped).toContainEqual({
        sessionKey: activeKey,
        reason: "not idle yet: due in 7 min",
      });
    } finally {
      listSpy.mockRestore();
      execSpy.mockRestore();
      pauseSpy.mockRestore();
      if (prevProvider === undefined) delete process.env.APPS_SANDBOX_PROVIDER;
      else process.env.APPS_SANDBOX_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.E2B_API_KEY;
      else process.env.E2B_API_KEY = prevKey;
    }
  });
});
