/**
 * Post-upload & failed-build artifact cleanup in the shared publish sandbox
 * (`PUBLISH_ACTOR`).
 *
 * Prunes `<appDir>/node_modules`, `<appDir>/dist`, and `<appDir>/.vite` ONLY
 * for `PUBLISH_ACTOR`, strictly after the static bundle upload finishes (or
 * after a failed build), while refusing unsafe paths and never failing a
 * succeeded publish.
 */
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

describe("publish sandbox artifact cleanup", () => {
  beforeEach(() => {
    mocks.events.length = 0;
    vi.clearAllMocks();
  });

  describe("validatePublishAppDir & publishPruneScript", () => {
    it("accepts safe relative app directories and quotes all three targets", () => {
      expect(validatePublishAppDir("apps/sales")).toBe("apps/sales");
      expect(validatePublishAppDir("apps/team/my app")).toBe(
        "apps/team/my app",
      );

      const script = publishPruneScript("apps/sales");
      expect(script).toContain("\"$top/\"'apps/sales/node_modules'");
      expect(script).toContain("\"$top/\"'apps/sales/dist'");
      expect(script).toContain("\"$top/\"'apps/sales/.vite'");
      expect(script).toContain("rm -rf --");
    });

    it("single-quotes shell metacharacters safely", () => {
      const script = publishPruneScript("apps/o'brien $(id)");
      expect(script).toContain(`"$top/"'apps/o'\\''brien $(id)/node_modules'`);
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
  });

  describe("prunePublishAppArtifacts", () => {
    it("prunes node_modules, dist, and .vite for PUBLISH_ACTOR", async () => {
      const exec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
      const pruned = await prunePublishAppArtifacts(
        handleFor(PUBLISH_ACTOR, "apps/sales"),
        exec,
      );
      expect(pruned).toBe(true);
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec).toHaveBeenCalledWith(
        expect.objectContaining({ appRoot: "apps/sales" }),
        publishPruneScript("apps/sales"),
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
    it("runs cleanup AFTER uploadDeployment completes for PUBLISH_ACTOR", async () => {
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
      });
      const expectedPrune = publishPruneScript("apps/sales");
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

    it("still prunes in finally when uploadDeployment fails", async () => {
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
        publishPruneScript("apps/sales"),
        { timeoutMs: 30_000 },
      );
    });
  });

  describe("buildApp failed-build cleanup", () => {
    const PREP = publishBoxPrepScript("app1");
    const EXPECTED_PRUNE = publishPruneScript("apps/sales");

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
      expect(commands).not.toContain(EXPECTED_PRUNE);
    });

    it("prunes in PUBLISH_ACTOR when dependency install fails", async () => {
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
      expect(commands.at(-1)).toBe(EXPECTED_PRUNE);
    });

    it("prunes in PUBLISH_ACTOR when vite build fails", async () => {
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
      expect(commands.at(-1)).toBe(EXPECTED_PRUNE);
    });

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
      expect(commands).not.toContain(EXPECTED_PRUNE);
    });
  });
});
