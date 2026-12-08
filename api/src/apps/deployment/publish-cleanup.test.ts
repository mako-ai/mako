/**
 * Publish sandbox disk & artifact cleanup tests (`PUBLISH_ACTOR`).
 *
 * Covers:
 * - `publishBoxDiskPruneScript` (`-maxdepth 6` covers both `apps/<app>` at
 *   depth 3 and `users/<handle>/apps/<app>` at depth 5, removes
 *   `node_modules/.mako-installed` before `rm -rf`, and spares `$here` / `.git`)
 * - Post-upload cleanup (`dist` and `.vite`, preserving warm `node_modules`)
 * - Failed-build cleanup (`node_modules`, `dist`, `.vite` with stamp deleted
 *   first)
 * - Concurrent / superseded build safety (exit 137/143 skip + live
 *   `MAKO_BUILD_APP=<appId>` `/proc` guard)
 * - Human sandbox isolation (`handle.doc.userId !== PUBLISH_ACTOR`)
 * - Unsafe path refusal & best-effort error handling
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IAppProject } from "../../database/workspace-schema";
import { PUBLISH_ACTOR, type WorktreeHandle } from "../worktree.service";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  readBoxDir: vi.fn(async () => {
    mocks.events.push("readBoxDir");
  }),
  uploadDeployment: vi.fn(async (_project: unknown, sha: string) => {
    mocks.events.push("uploadDeployment");
    return { sha, fileCount: 3, reused: false };
  }),
  ensureDeploymentBindings: vi.fn(async () => {
    mocks.events.push("ensureDeploymentBindings");
    return { refreshing: [] as string[] };
  }),
  setPublishedSha: vi.fn(async () => {
    mocks.events.push("setPublishedSha");
    return true;
  }),
  markDeployStage: vi.fn(async () => undefined),
  resolveAppEnv: vi.fn(async () => ({})),
  warn: vi.fn(),
}));

vi.mock("../box", () => ({
  readBoxDir: mocks.readBoxDir,
}));
vi.mock("./store", () => ({
  uploadDeployment: mocks.uploadDeployment,
}));
vi.mock("./bindings", () => ({
  ensureDeploymentBindings: mocks.ensureDeploymentBindings,
}));
vi.mock("./pointer", () => ({
  setPublishedSha: mocks.setPublishedSha,
}));
vi.mock("../deploy-progress", () => ({
  markDeployStage: mocks.markDeployStage,
}));
vi.mock("../env.service", () => ({
  resolveAppEnv: mocks.resolveAppEnv,
}));
vi.mock("../../logging", async importOriginal => {
  const actual = await importOriginal<typeof import("../../logging")>();
  return {
    ...actual,
    loggers: {
      ...actual.loggers,
      api: () => ({
        info: vi.fn(),
        warn: mocks.warn,
        error: vi.fn(),
        debug: vi.fn(),
      }),
    },
  };
});

import {
  buildApp,
  deployBuild,
  prunePublishAppArtifacts,
  PUBLISH_BUILD_APP_ENV,
  publishBoxDiskPruneScript,
  publishBoxPrepScript,
  publishPruneScript,
  validatePublishAppDir,
} from "./build";

const HUMAN_ACTOR = "665f1c2a9b1e8a0012345678";
const PROJECT = {
  _id: "app1",
  workspaceId: "ws1",
  slug: "sales",
} as unknown as IAppProject;

function handleFor(userId: string, appRoot = "apps/sales"): WorktreeHandle {
  return {
    doc: { userId, workspaceId: "ws1" },
    project: PROJECT,
    repoDir: "/tmp/repo",
    appRoot,
  } as unknown as WorktreeHandle;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

describe("publish sandbox artifact cleanup", () => {
  beforeEach(() => {
    mocks.events.length = 0;
    vi.clearAllMocks();
  });

  describe("publishBoxDiskPruneScript (-maxdepth 7/8 & live-build guard)", () => {
    it("prunes both apps/<app> (depth 3) and users/<handle>/apps/<app> (depth 5) while sparing current app and .git", async () => {
      const script = publishBoxDiskPruneScript();
      expect(script).toContain("flock -x -n 9 || exit 0");
      expect(script).toContain(`^${PUBLISH_BUILD_APP_ENV}=`);
      expect(script).toContain("-maxdepth 8");
      expect(script).toContain("-maxdepth 7");
      expect(script).toContain("-name .vite");
      expect(script.indexOf(".mako-installed")).toBeLessThan(
        script.indexOf("-exec rm -rf"),
      );

      // Run the real find commands against a temp git repo tree matching prod.
      const repo = await fs.mkdtemp(path.join(os.tmpdir(), "mako-prune-df-"));
      try {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        const dirs = [
          "apps/current/node_modules",
          "apps/current/dist",
          "apps/other/node_modules",
          "apps/other/dist",
          "users/theo/apps/funnel/node_modules",
          "users/theo/apps/funnel/dist",
          "users/theo/apps/funnel/.vite",
          "users/jonas/apps/crm/node_modules",
        ];
        for (const d of dirs) {
          await fs.mkdir(path.join(repo, d), { recursive: true });
        }
        await fs.writeFile(
          path.join(
            repo,
            "users/theo/apps/funnel/node_modules/.mako-installed",
          ),
          "",
        );
        await fs.writeFile(
          path.join(repo, "apps/current/node_modules/.mako-installed"),
          "",
        );

        // Execute the find lines directly (bypassing the 80% df threshold).
        const findLines = script
          .split("\n")
          .filter(l => l.startsWith("top=") || l.startsWith("find "))
          .join("\n");
        execFileSync("bash", ["-c", findLines], {
          cwd: path.join(repo, "apps/current"),
        });

        // Depth-3 and depth-5 other apps are pruned.
        expect(await exists(path.join(repo, "apps/other/node_modules"))).toBe(
          false,
        );
        expect(await exists(path.join(repo, "apps/other/dist"))).toBe(false);
        expect(
          await exists(path.join(repo, "users/theo/apps/funnel/node_modules")),
        ).toBe(false);
        expect(
          await exists(path.join(repo, "users/theo/apps/funnel/dist")),
        ).toBe(false);
        expect(
          await exists(path.join(repo, "users/theo/apps/funnel/.vite")),
        ).toBe(false);
        expect(
          await exists(path.join(repo, "users/jonas/apps/crm/node_modules")),
        ).toBe(false);

        // Current app and .git survive intact.
        expect(await exists(path.join(repo, "apps/current/node_modules"))).toBe(
          true,
        );
        expect(
          await exists(
            path.join(repo, "apps/current/node_modules/.mako-installed"),
          ),
        ).toBe(true);
        expect(await exists(path.join(repo, "apps/current/dist"))).toBe(true);
        expect(await exists(path.join(repo, ".git"))).toBe(true);
      } finally {
        await fs.rm(repo, { recursive: true, force: true });
      }
    });

    it.runIf(process.platform === "linux")(
      "skips pruning via flock -x -n while a shared-locked build holds the lock file",
      async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mako-flock-"));
        const lockFile = path.join(tmp, "publish.lock");
        const repo = path.join(tmp, "repo");
        await fs.mkdir(path.join(repo, "apps/current"), { recursive: true });
        await fs.mkdir(path.join(repo, "apps/other/node_modules"), {
          recursive: true,
        });
        execFileSync("git", ["init", "-q"], { cwd: repo });

        // Hold a shared lock (simulating a concurrent install/build).
        const holder = spawn(
          "bash",
          [
            "-c",
            `exec 9>'${lockFile}' && flock -s 9 && echo locked && exec sleep 30`,
          ],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        try {
          await new Promise<void>(resolve => {
            holder.stdout.once("data", () => resolve());
          });

          const script = publishBoxDiskPruneScript(lockFile)
            .split("\n")
            .filter(l => !l.includes("df -P") && !l.includes("used:-0"))
            .join("\n");

          // While shared lock is held, prune must exit 0 and leave other app intact.
          execFileSync("bash", ["-c", script], {
            cwd: path.join(repo, "apps/current"),
          });
          expect(await exists(path.join(repo, "apps/other/node_modules"))).toBe(
            true,
          );

          // Once shared lock is released, prune runs cleanly.
          holder.kill("SIGKILL");
          await new Promise(resolve => holder.once("exit", resolve));

          execFileSync("bash", ["-c", script], {
            cwd: path.join(repo, "apps/current"),
          });
          expect(await exists(path.join(repo, "apps/other/node_modules"))).toBe(
            false,
          );
        } finally {
          if (holder.exitCode === null) holder.kill("SIGKILL");
          await fs.rm(tmp, { recursive: true, force: true });
        }
      },
    );
  });

  describe("validatePublishAppDir & publishPruneScript", () => {
    it("defaults to pruning dist and .vite only (preserving warm node_modules)", () => {
      expect(validatePublishAppDir("apps/sales")).toBe("apps/sales");
      expect(validatePublishAppDir("apps/team/my app")).toBe(
        "apps/team/my app",
      );

      const script = publishPruneScript("apps/sales");
      expect(script).not.toContain("node_modules");
      expect(script).toContain("\"$top/\"'apps/sales/dist'");
      expect(script).toContain("\"$top/\"'apps/sales/.vite'");
      expect(script).toContain("rm -rf --");
    });

    it("deletes node_modules/.mako-installed BEFORE rm -rf when includeNodeModules is true", () => {
      const script = publishPruneScript("apps/sales", {
        includeNodeModules: true,
        appId: "app1",
      });
      const stampIdx = script.indexOf(
        "rm -f -- \"$top/\"'apps/sales/node_modules/.mako-installed'",
      );
      const rmDirIdx = script.indexOf("rm -rf --");
      expect(stampIdx).toBeGreaterThan(-1);
      expect(rmDirIdx).toBeGreaterThan(stampIdx);
      expect(script).toContain("\"$top/\"'apps/sales/node_modules'");
      expect(script).toContain("\"$top/\"'apps/sales/dist'");
      expect(script).toContain("\"$top/\"'apps/sales/.vite'");
      expect(script).toContain(`${PUBLISH_BUILD_APP_ENV}=app1`);
    });

    it("single-quotes shell metacharacters safely", () => {
      const script = publishPruneScript("apps/o'brien $(id)", {
        includeNodeModules: true,
      });
      expect(script).toContain(`"$top/"'apps/o'\\''brien $(id)/node_modules'`);
    });

    it("rejects unsafe appId values", () => {
      expect(() =>
        publishPruneScript("apps/sales", { appId: "app1; rm -rf /" }),
      ).toThrow();
    });

    it.each([
      "",
      "   ",
      " apps/sales",
      "apps/sales ",
      "/",
      "/workspace",
      "/workspace/apps/sales",
      ".",
      "./apps/sales",
      "..",
      "../etc",
      "apps/../etc",
      "apps/sales/..",
      "apps/sales/",
      ".git",
      "apps/.git/hooks",
      "apps/sales\0bad",
      "apps/sales\nrm -rf /",
    ])("refuses unsafe appDir %j", badDir => {
      expect(() => validatePublishAppDir(badDir)).toThrow();
      expect(() => publishPruneScript(badDir)).toThrow();
    });

    it.runIf(process.platform === "linux")(
      "skips pruning when a successor process tagged with MAKO_BUILD_APP=<appId> is alive",
      async () => {
        const repo = await fs.mkdtemp(
          path.join(os.tmpdir(), "mako-prune-race-"),
        );
        const appId = `race-${process.pid}-${Date.now()}`;
        const child = spawn("sleep", ["30"], {
          env: { ...process.env, [PUBLISH_BUILD_APP_ENV]: appId },
          stdio: "ignore",
        });
        try {
          execFileSync("git", ["init", "-q"], { cwd: repo });
          const nm = path.join(repo, "apps/sales/node_modules");
          const dist = path.join(repo, "apps/sales/dist");
          await fs.mkdir(nm, { recursive: true });
          await fs.mkdir(dist, { recursive: true });

          const script = publishPruneScript("apps/sales", {
            includeNodeModules: true,
            appId,
          });

          // While successor build is alive, prune must exit 0 and leave files intact.
          execFileSync("bash", ["-c", script], { cwd: repo });
          expect(await exists(nm)).toBe(true);
          expect(await exists(dist)).toBe(true);

          // Once successor exits, the same script prunes cleanly.
          child.kill("SIGKILL");
          await new Promise(resolve => child.once("exit", resolve));

          execFileSync("bash", ["-c", script], { cwd: repo });
          expect(await exists(nm)).toBe(false);
          expect(await exists(dist)).toBe(false);
        } finally {
          if (child.exitCode === null) child.kill("SIGKILL");
          await fs.rm(repo, { recursive: true, force: true });
        }
      },
    );
  });

  describe("prunePublishAppArtifacts", () => {
    it("prunes dist and .vite (keeping node_modules) by default for PUBLISH_ACTOR", async () => {
      const exec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
      const pruned = await prunePublishAppArtifacts(
        handleFor(PUBLISH_ACTOR, "apps/sales"),
        exec,
      );
      expect(pruned).toBe(true);
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec).toHaveBeenCalledWith(
        expect.objectContaining({ appRoot: "apps/sales" }),
        publishPruneScript("apps/sales", { appId: "app1" }),
        { timeoutMs: 30_000 },
      );
    });

    it("prunes node_modules, dist, and .vite when includeNodeModules is true", async () => {
      const exec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
      const pruned = await prunePublishAppArtifacts(
        handleFor(PUBLISH_ACTOR, "apps/sales"),
        exec,
        { includeNodeModules: true },
      );
      expect(pruned).toBe(true);
      expect(exec).toHaveBeenCalledWith(
        expect.objectContaining({ appRoot: "apps/sales" }),
        publishPruneScript("apps/sales", {
          includeNodeModules: true,
          appId: "app1",
        }),
        { timeoutMs: 30_000 },
      );
    });

    it("never prunes a human developer's interactive sandbox", async () => {
      const exec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
      const pruned = await prunePublishAppArtifacts(
        handleFor(HUMAN_ACTOR, "apps/sales"),
        exec,
      );
      expect(pruned).toBe(false);
      expect(exec).not.toHaveBeenCalled();
    });

    it("refuses path traversal and /workspace safely without calling exec", async () => {
      const exec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
      for (const badRoot of ["", "/workspace", "..", "apps/../../etc"]) {
        const pruned = await prunePublishAppArtifacts(
          handleFor(PUBLISH_ACTOR, badRoot),
          exec,
        );
        expect(pruned).toBe(false);
      }
      expect(exec).not.toHaveBeenCalled();
      expect(mocks.warn).toHaveBeenCalledTimes(4);
    });

    it("catches and logs exec errors and non-zero exits without throwing", async () => {
      const throwingExec = vi.fn(async () => {
        throw new Error("sandbox disconnected");
      });
      await expect(
        prunePublishAppArtifacts(handleFor(PUBLISH_ACTOR), throwingExec),
      ).resolves.toBe(false);
      expect(mocks.warn).toHaveBeenCalledWith(
        "Publish sandbox artifact prune failed",
        expect.objectContaining({ error: "sandbox disconnected" }),
      );

      const failingExec = vi.fn(async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "permission denied",
      }));
      await expect(
        prunePublishAppArtifacts(handleFor(PUBLISH_ACTOR), failingExec),
      ).resolves.toBe(false);
      expect(mocks.warn).toHaveBeenCalledWith(
        "Publish sandbox artifact prune exited non-zero",
        expect.objectContaining({ exitCode: 1, stderr: "permission denied" }),
      );
    });
  });

  describe("deployBuild post-upload cleanup", () => {
    it("prunes dist/.vite (keeping node_modules) AFTER uploadDeployment completes for PUBLISH_ACTOR", async () => {
      const exec = vi.fn(async (_h: WorktreeHandle, command: string) => {
        mocks.events.push(`exec:${command}`);
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      const result = await deployBuild(
        PROJECT,
        "deadbeef",
        handleFor(PUBLISH_ACTOR, "apps/sales"),
        { bindingsReady: true, refreshing: [], exec },
      );

      expect(result).toEqual({
        sha: "deadbeef",
        fileCount: 3,
        reused: false,
        repointed: true,
        timings: {
          copyOutMs: expect.any(Number),
          storeUploadMs: expect.any(Number),
          pruneMs: expect.any(Number),
        },
      });
      const expectedPrune = publishPruneScript("apps/sales", { appId: "app1" });
      expect(mocks.events).toEqual([
        "readBoxDir",
        "uploadDeployment",
        "setPublishedSha",
        `exec:${expectedPrune}`,
      ]);
    });

    it("does NOT run cleanup for a non-PUBLISH_ACTOR sandbox", async () => {
      const exec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
      await deployBuild(
        PROJECT,
        "deadbeef",
        handleFor(HUMAN_ACTOR, "apps/sales"),
        { bindingsReady: true, refreshing: [], exec },
      );
      expect(exec).not.toHaveBeenCalled();
    });

    it("does NOT fail a successful publish when cleanup throws", async () => {
      const exec = vi.fn(async () => {
        throw new Error("envd connection reset");
      });

      const result = await deployBuild(
        PROJECT,
        "deadbeef",
        handleFor(PUBLISH_ACTOR, "apps/sales"),
        { bindingsReady: true, refreshing: [], exec },
      );

      expect(result.sha).toBe("deadbeef");
      expect(result.repointed).toBe(true);
      expect(mocks.warn).toHaveBeenCalledWith(
        "Publish sandbox artifact prune failed",
        expect.objectContaining({ error: "envd connection reset" }),
      );
    });

    it("still prunes dist/.vite in finally when uploadDeployment fails", async () => {
      mocks.uploadDeployment.mockRejectedValueOnce(new Error("GCS 503"));
      const exec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));

      await expect(
        deployBuild(
          PROJECT,
          "deadbeef",
          handleFor(PUBLISH_ACTOR, "apps/sales"),
          { bindingsReady: true, refreshing: [], exec },
        ),
      ).rejects.toThrow("GCS 503");

      expect(exec).toHaveBeenCalledWith(
        expect.objectContaining({ appRoot: "apps/sales" }),
        publishPruneScript("apps/sales", { appId: "app1" }),
        { timeoutMs: 30_000 },
      );
    });
  });

  describe("buildApp failed-build cleanup & superseded build safety", () => {
    const PREP = publishBoxPrepScript("app1");
    const FULL_PRUNE = publishPruneScript("apps/sales", {
      includeNodeModules: true,
      appId: "app1",
    });

    it("does NOT prune inside buildApp when the build succeeds (dist must remain for upload)", async () => {
      const commands: string[] = [];
      const exec = vi.fn(async (_h: WorktreeHandle, command: string) => {
        commands.push(command);
        if (command === PREP) {
          return { exitCode: 0, stdout: "avail 1500\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      const res = await buildApp(handleFor(PUBLISH_ACTOR, "apps/sales"), exec);
      expect(res.ok).toBe(true);
      expect(res.timings).toEqual({
        installMs: expect.any(Number),
        updateMs: expect.any(Number),
        buildMs: expect.any(Number),
      });
      expect(commands).not.toContain(FULL_PRUNE);
      const buildCmd = commands.find(c => c.includes("npm run build"));
      expect(buildCmd).toContain("flock -s 9");
      expect(buildCmd).toContain("[ -f node_modules/.mako-installed ]");
      expect(buildCmd).not.toContain("-nt package-lock.json");
      const installCmd = commands.find(
        c =>
          c.includes("createHash") &&
          c.includes("node_modules/.mako-installed"),
      );
      expect(installCmd).toBeDefined();
      expect(installCmd).toContain("flock -s 9");
      const pruneScript = publishBoxDiskPruneScript();
      expect(pruneScript).toContain('! -path "$top/.pnpm-store/*"');
      expect(pruneScript).toContain("pnpm store prune");
    });

    it("prunes node_modules, dist, and .vite in PUBLISH_ACTOR when dependency install fails", async () => {
      const commands: string[] = [];
      const exec = vi.fn(async (_h: WorktreeHandle, command: string) => {
        commands.push(command);
        if (command === PREP) {
          return { exitCode: 0, stdout: "avail 1500\n", stderr: "" };
        }
        if (command.includes(".mako-installed")) {
          return { exitCode: 1, stdout: "", stderr: "ERESOLVE" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      const res = await buildApp(handleFor(PUBLISH_ACTOR, "apps/sales"), exec);
      expect(res.ok).toBe(false);
      expect(commands.at(-1)).toBe(FULL_PRUNE);
    });

    it("prunes node_modules, dist, and .vite in PUBLISH_ACTOR when vite build fails", async () => {
      const commands: string[] = [];
      const exec = vi.fn(async (_h: WorktreeHandle, command: string) => {
        commands.push(command);
        if (command === PREP) {
          return { exitCode: 0, stdout: "avail 1500\n", stderr: "" };
        }
        if (command.includes("npm run build")) {
          return { exitCode: 1, stdout: "", stderr: "TS2322" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      const res = await buildApp(handleFor(PUBLISH_ACTOR, "apps/sales"), exec);
      expect(res.ok).toBe(false);
      expect(commands.at(-1)).toBe(FULL_PRUNE);
    });

    it.each([137, 143])(
      "skips pruning when a superseding build kills install with exit %d",
      async exitCode => {
        const commands: string[] = [];
        const exec = vi.fn(async (_h: WorktreeHandle, command: string) => {
          commands.push(command);
          if (command === PREP) {
            return { exitCode: 0, stdout: "avail 1500\n", stderr: "" };
          }
          if (command.includes(".mako-installed")) {
            return { exitCode, stdout: "", stderr: "Killed" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        });

        const res = await buildApp(
          handleFor(PUBLISH_ACTOR, "apps/sales"),
          exec,
        );
        expect(res.ok).toBe(false);
        expect(commands).not.toContain(FULL_PRUNE);
      },
    );

    it.each([137, 143])(
      "skips pruning when a superseding build kills vite build with exit %d",
      async exitCode => {
        const commands: string[] = [];
        const exec = vi.fn(async (_h: WorktreeHandle, command: string) => {
          commands.push(command);
          if (command === PREP) {
            return { exitCode: 0, stdout: "avail 1500\n", stderr: "" };
          }
          if (command.includes("npm run build")) {
            return { exitCode, stdout: "", stderr: "Killed" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        });

        const res = await buildApp(
          handleFor(PUBLISH_ACTOR, "apps/sales"),
          exec,
        );
        expect(res.ok).toBe(false);
        expect(commands).not.toContain(FULL_PRUNE);
      },
    );

    it("never prunes a human sandbox even when buildApp fails", async () => {
      const commands: string[] = [];
      const exec = vi.fn(async (_h: WorktreeHandle, command: string) => {
        commands.push(command);
        if (command.includes("npm run build")) {
          return { exitCode: 1, stdout: "", stderr: "TS2322" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      const res = await buildApp(handleFor(HUMAN_ACTOR, "apps/sales"), exec);
      expect(res.ok).toBe(false);
      expect(commands).not.toContain(FULL_PRUNE);
    });
  });
});
