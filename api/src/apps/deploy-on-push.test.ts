import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  deploymentExists: true,
  readinessError: null as Error | null,
  buildOk: true,
  commitPresent: true,
  folderPresent: true,
  events: [] as string[],
  /** Head of main in the (mocked) bare repo; null = unknown. */
  mainHead: null as string | null,
  /** "ancestor>descendant" pairs the mocked history knows. */
  ancestry: new Set<string>(),
  project: {
    _id: { toString: () => "6a9411eb4c8b33609a65e665" },
    workspaceId: { toString: () => "6a9411eb4c8b33609a65e666" },
    slug: "sales",
    defaultBranch: "main",
    publishedSha: "1111111111111111111111111111111111111111",
  },
}));

vi.mock("../database/workspace-schema", () => ({
  AppProject: { findOne: vi.fn(async () => state.project) },
}));

vi.mock("./cloud-repo.service", () => ({
  ensureCommitLocally: vi.fn(async () => state.events.push("ensure-commit")),
}));

vi.mock("./git", () => ({
  isAncestorCommit: vi.fn(async (_dir: string, a: string, b: string) =>
    state.ancestry.has(`${a}>${b}`),
  ),
  commitIsAncestor: vi.fn(async (_dir: string, a: string, b: string) =>
    state.ancestry.has(`${a}>${b}`),
  ),
  runGit: vi.fn(async (args: string[]) => {
    const spec = args[args.length - 1];
    // `merge-base --is-ancestor <sha> <publishedSha>`: never an ancestor
    // here — every test deploys a commit newer than what is published.
    if (args.includes("merge-base")) throw new Error("not an ancestor");
    if (spec.endsWith("^{commit}")) {
      if (!state.commitPresent) throw new Error("fatal: Not a valid object");
      return { stdout: "", stderr: "" };
    }
    if (spec.includes(":apps/")) {
      if (!state.folderPresent) throw new Error("fatal: path does not exist");
      return { stdout: "", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  }),
}));

vi.mock("./repository.service", () => ({
  DEFAULT_BRANCH: "main",
  resolveCommit: vi.fn(async () => state.mainHead),
}));

vi.mock("./worktree.service", () => ({
  PUBLISH_ACTOR: "publish",
  appRootFor: vi.fn((p: { slug: string }) => `apps/${p.slug}`),
  checkoutInBox: vi.fn(async () => state.events.push("checkout")),
  ensureProjectRow: vi.fn(async project => project),
  ensureWorktree: vi.fn(async () => {
    state.events.push("worktree");
    return { project: state.project, appRoot: "apps/sales" };
  }),
  execInWorktree: vi.fn(async () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
  })),
  repoForWorkspace: vi.fn(async () => "/repo"),
  resolveProjectRef: vi.fn(async () => state.project),
}));

vi.mock("./app-index.service", () => ({
  assignAppIds: vi.fn(() => new Map()),
  loadAppsIndex: vi.fn(async () => ({ sha: "", apps: [], folders: [] })),
  // The app's folder at the deployed commit: present, or gone.
  readIndexedAppsAt: vi.fn(async () =>
    state.folderPresent
      ? [
          {
            appId: "6a9411eb4c8b33609a65e665",
            path: "apps/sales",
            treeOid: "t",
          },
        ]
      : [],
  ),
  readAppsAt: vi.fn(async () => ({
    apps: [],
    folders: [],
    manifests: new Map(),
    schedules: new Map(),
  })),
}));

vi.mock("./deployment.service", () => ({
  buildApp: vi.fn(async () => {
    state.events.push("build");
    return state.buildOk
      ? { ok: true, output: "" }
      : { ok: false, output: "vite: boom" };
  }),
  clearPublishedSha: vi.fn(async () => state.events.push("unpublish")),
  deployBuild: vi.fn(async () => {
    state.events.push("deploy");
  }),
  deploymentExists: vi.fn(async () => state.deploymentExists),
  ensureDeploymentBindings: vi.fn(async () => {
    state.events.push("bindings");
    if (state.readinessError) throw state.readinessError;
  }),
  prunePublishAppArtifacts: vi.fn(async () => true),
  recordDeployFailure: vi.fn(async (_p, _sha, stage: string) =>
    state.events.push(`record:${stage}`),
  ),
  setPublishedSha: vi.fn(async () => state.events.push("publish")),
}));

vi.mock("./deploy-progress", () => ({
  markDeployStage: vi.fn(async (_p, _sha, stage: string) =>
    state.events.push(`stage:${stage}`),
  ),
  clearDeployProgress: vi.fn(async () => state.events.push("clear-progress")),
}));

import { deployOneApp, deployTargetForPush } from "./deploy-on-push";
import {
  buildApp,
  clearPublishedSha,
  deployBuild,
  ensureDeploymentBindings,
  prunePublishAppArtifacts,
  recordDeployFailure,
  setPublishedSha,
} from "./deployment.service";
import { ensureWorktree } from "./worktree.service";

const workspaceId = "6a9411eb4c8b33609a65e666";
const sha = "38ce8e7b28e8ace0c1d83bdacb95e28df3d5175b";

beforeEach(() => {
  state.deploymentExists = true;
  state.readinessError = null;
  state.buildOk = true;
  state.commitPresent = true;
  state.folderPresent = true;
  state.events = [];
  state.project.publishedSha = "1111111111111111111111111111111111111111";
  state.ancestry.clear();
  vi.clearAllMocks();
});

describe("atomic app deployment", () => {
  it("does not repoint an existing code deployment when binding readiness fails", async () => {
    state.readinessError = new Error("binding query failed");

    await expect(deployOneApp(workspaceId, "sales", sha)).rejects.toThrow(
      "binding query failed",
    );

    expect(setPublishedSha).not.toHaveBeenCalled();
    expect(state.events).toEqual([
      "ensure-commit",
      "bindings",
      "record:bindings",
    ]);
  });

  it("records a binding failure without booting a sandbox", async () => {
    state.readinessError = new Error("connection deleted");

    await expect(deployOneApp(workspaceId, "sales", sha)).rejects.toThrow();

    // The gate reads the bare repo at `sha`; a failure must not resume the
    // publish box just to write a log line (2026-09-01 retry-storm shape).
    expect(ensureWorktree).not.toHaveBeenCalled();
    expect(recordDeployFailure).toHaveBeenCalledWith(
      state.project,
      sha,
      "bindings",
      expect.any(Error),
    );
  });

  it("checks bindings before repointing an existing code deployment", async () => {
    await expect(
      deployOneApp(workspaceId, "sales", sha),
    ).resolves.toMatchObject({ outcome: "already-built" });

    expect(state.events).toEqual(["ensure-commit", "bindings", "publish"]);
    expect(ensureWorktree).not.toHaveBeenCalled();
  });

  it("gates on bindings before the build, then uploads and repoints", async () => {
    state.deploymentExists = false;

    await expect(
      deployOneApp(workspaceId, "sales", sha),
    ).resolves.toMatchObject({ outcome: "built" });

    // The build stage is recorded before the sandbox boots, so a slow box
    // reads as "build", not as an unexplained wait.
    expect(state.events).toEqual([
      "ensure-commit",
      "bindings",
      "stage:build",
      "worktree",
      "checkout",
      "build",
      "deploy",
    ]);
    expect(deployBuild).toHaveBeenCalledOnce();
  });

  it("records a failed build where app_publish_status can read it", async () => {
    state.deploymentExists = false;
    state.buildOk = false;

    await expect(deployOneApp(workspaceId, "sales", sha)).rejects.toThrow(
      "vite: boom",
    );

    expect(recordDeployFailure).toHaveBeenCalledWith(
      state.project,
      sha,
      "build",
      "vite: boom",
    );
    expect(deployBuild).not.toHaveBeenCalled();
  });
});

describe("a deploy that kept running after a newer commit went live", () => {
  it("does not repoint the app past the newer commit", async () => {
    const newer = "2".repeat(40);
    state.ancestry.add(`${sha}>${newer}`);
    vi.mocked(ensureDeploymentBindings).mockImplementationOnce(async () => {
      state.project.publishedSha = newer;
      return {} as never;
    });

    await expect(
      deployOneApp(workspaceId, "sales", sha),
    ).resolves.toMatchObject({ outcome: "superseded" });

    expect(setPublishedSha).not.toHaveBeenCalled();
    expect(deployBuild).not.toHaveBeenCalled();
    expect(state.events).toContain("clear-progress");
  });

  it("prunes build outputs when overtaken after building", async () => {
    const newer = "2".repeat(40);
    state.deploymentExists = false;
    state.ancestry.add(`${sha}>${newer}`);
    vi.mocked(buildApp).mockImplementationOnce(async () => {
      state.events.push("build");
      state.project.publishedSha = newer;
      return { ok: true, output: "" };
    });

    await expect(
      deployOneApp(workspaceId, "sales", sha),
    ).resolves.toMatchObject({ outcome: "superseded" });

    expect(deployBuild).not.toHaveBeenCalled();
    expect(prunePublishAppArtifacts).toHaveBeenCalledTimes(1);
    expect(state.events).toContain("clear-progress");
  });
});

describe("an app whose folder left main", () => {
  it("unpublishes instead of building, so the reconcile stops re-enqueuing it", async () => {
    state.folderPresent = false;

    await expect(
      deployOneApp(workspaceId, "sales", sha),
    ).resolves.toMatchObject({ outcome: "gone" });

    expect(clearPublishedSha).toHaveBeenCalledWith(state.project);
    expect(state.events).toEqual([
      "ensure-commit",
      "unpublish",
      "clear-progress",
    ]);
    expect(ensureWorktree).not.toHaveBeenCalled();
  });

  it("never mistakes a commit the mirror has not fetched for a deleted app", async () => {
    state.commitPresent = false;
    state.folderPresent = false;

    await expect(deployOneApp(workspaceId, "sales", sha)).rejects.toThrow(
      /Not a valid object/,
    );

    expect(clearPublishedSha).not.toHaveBeenCalled();
    expect(setPublishedSha).not.toHaveBeenCalled();
  });
});

// Review finding 3: a late or redelivered push must not enqueue an OLDER
// commit — the per-app singleton would cancel the newer deploy for it.
describe("deployTargetForPush", () => {
  const OLD = "1".repeat(40);
  const NEW = "2".repeat(40);
  const SIDE = "3".repeat(40);

  beforeEach(() => {
    state.mainHead = null;
    state.ancestry = new Set();
  });

  it("builds main's head when main already moved past the delivered push", async () => {
    state.mainHead = NEW;
    state.ancestry.add(`${OLD}>${NEW}`);
    expect(await deployTargetForPush("/repo", OLD)).toBe(NEW);
  });

  it("builds the push itself when it is main's head", async () => {
    state.mainHead = OLD;
    expect(await deployTargetForPush("/repo", OLD)).toBe(OLD);
  });

  it("builds the push when the local head is behind it (stale mirror)", async () => {
    state.mainHead = OLD;
    state.ancestry.add(`${OLD}>${NEW}`);
    expect(await deployTargetForPush("/repo", NEW)).toBe(NEW);
  });

  it("builds the push when main's head is unknown or unrelated", async () => {
    expect(await deployTargetForPush("/repo", OLD)).toBe(OLD);
    state.mainHead = SIDE;
    expect(await deployTargetForPush("/repo", OLD)).toBe(OLD);
  });
});
