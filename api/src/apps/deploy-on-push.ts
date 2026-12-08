/**
 * Deploy on push to `main` (apps.md §13).
 *
 * `main` is production, so the act that makes something live should be the act
 * of putting it on `main` — `git push` from a checkout, a merge on GitHub, the
 * Publish button, anything. GitHub is where every one of those paths
 * converges: a local clone pushes straight there, and Mako mirrors its own
 * commits there too. So one webhook covers all of them, and a person working
 * the way §11.3 describes never has to open a browser to ship.
 *
 * `publishedSha` stops being a pointer somebody sets and becomes what it
 * always meant: the last commit of `main` that built.
 *
 * "Changed" is decided by the app folder's git TREE oid, not by which paths a
 * diff lists: a folder moved to another place has the same tree, so filing an
 * app under `apps/sales/` rebuilds nothing — the deployment is keyed by the
 * app's id, which the manifest carries along.
 */
import { loggers } from "../logging";
import { commitIsAncestor, isAncestorCommit, runGit } from "./git";
import {
  PUBLISH_ACTOR,
  appRootFor,
  checkoutInBox,
  ensureProjectRow,
  ensureWorktree,
  execInWorktree,
  repoForWorkspace,
  resolveProjectRef,
} from "./worktree.service";
import { loadAppsIndex, readIndexedAppsAt } from "./app-index.service";
import {
  buildApp,
  clearPublishedSha,
  deployBuild,
  deploymentExists,
  ensureDeploymentBindings,
  prunePublishAppArtifacts,
  recordDeployFailure,
  setPublishedSha,
} from "./deployment.service";
import { ensureCommitLocally } from "./cloud-repo.service";
import { clearDeployProgress, markDeployStage } from "./deploy-progress";
import { DEFAULT_BRANCH, resolveCommit } from "./repository.service";
import { holdDeploysForDbtRun, planDbtBeforeDeploy } from "./dbt-before-deploy";

const logger = loggers.api("apps-deploy-on-push");

/**
 * Is the app's folder present in the tree at `sha`? Throws when the commit
 * itself is not here — that is a fetch problem to retry, never "the app is
 * gone" (which would unpublish a live app over a stale mirror).
 */
async function appFolderExistsAt(
  repoDir: string,
  appPath: string,
  sha: string,
): Promise<boolean> {
  await runGit(["-C", repoDir, "cat-file", "-e", `${sha}^{commit}`]);
  return runGit(["-C", repoDir, "cat-file", "-e", `${sha}:${appPath}`])
    .then(() => true)
    .catch(() => false);
}

/**
 * Apps whose content differs between two commits, by id. An app that only
 * moved keeps its tree oid and is not listed; an app whose folder vanished IS
 * listed, so the deploy can unpublish it.
 */
async function changedApps(
  workspaceId: string,
  repoDir: string,
  before: string | undefined,
  after: string,
): Promise<string[]> {
  // Diff AT the delivery's own commits, never at "main's current head": two
  // deliveries handled out of order (or a webhook that arrives after a later
  // push was already fetched) would otherwise attribute the newer commit's
  // changes to the older sha and deploy a rollback under a fresh event.
  // The index is refreshed first so identities (stamped ids, moved folders)
  // are the ones it currently knows.
  await loadAppsIndex(workspaceId);
  const now = await readIndexedAppsAt(workspaceId, repoDir, after);
  const range =
    before && /^[0-9a-f]{40}$/.test(before) && !/^0+$/.test(before)
      ? before
      : // First push, or a force-push we cannot diff against: treat every app
        // as changed rather than silently deploying none.
        null;
  if (!range) return now.map(a => a.appId);

  // The same identity rules at `before` as at `after`, so a moved app
  // matches itself across the two commits.
  const oidBefore = new Map(
    (await readIndexedAppsAt(workspaceId, repoDir, range)).map(a => [
      a.appId,
      a.treeOid,
    ]),
  );
  const changed = new Set<string>();
  for (const app of now) {
    if (oidBefore.get(app.appId) !== app.treeOid) changed.add(app.appId);
  }
  // Gone: present before, absent now.
  for (const id of oidBefore.keys()) {
    if (!now.some(a => a.appId === id)) changed.add(id);
  }
  return [...changed];
}

/**
 * Did the app's folder change between two commits? Tree oids, so a move
 * reads as unchanged. The one question both the webhook and the hourly
 * reconcile ask.
 */
export async function appFolderChanged(
  workspaceId: string,
  repoDir: string,
  appId: string,
  from: string,
  to: string,
  cache = new Map<string, Promise<Map<string, string>>>(),
): Promise<boolean> {
  const treesAt = (sha: string) => {
    const key = `${workspaceId}:${sha}`;
    let trees = cache.get(key);
    if (!trees) {
      trees = readIndexedAppsAt(workspaceId, repoDir, sha).then(
        apps => new Map(apps.map(a => [a.appId, a.treeOid])),
      );
      cache.set(key, trees);
    }
    return trees;
  };
  const [a, b] = await Promise.all([treesAt(from), treesAt(to)]);
  return a.get(appId) !== b.get(appId);
}

/**
 * The deploy stopped because a data binding could not be materialized — a
 * warehouse query that failed or timed out, not a flaky build. Retrying it
 * immediately re-runs the same query against the same warehouse; the caller
 * treats it as final and the hourly reconcile backs off from it.
 */
export class DeployBindingsError extends Error {
  constructor(
    message: string,
    /** The app ref the deploy was asked for (its id, or a legacy slug). */
    readonly slug: string,
    readonly sha: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "DeployBindingsError";
  }
}

/**
 * commitIsAncestor, fetching on a miss: the instance running a deploy may never
 * have seen the commit another instance just made live. Throws when git still
 * cannot tell.
 */
async function isAncestorAfterFetch(
  workspaceId: string,
  repoDir: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  try {
    return await commitIsAncestor(repoDir, ancestor, descendant);
  } catch {
    await ensureCommitLocally(workspaceId, ancestor);
    await ensureCommitLocally(workspaceId, descendant);
    return commitIsAncestor(repoDir, ancestor, descendant);
  }
}

/**
 * Is `live` newer than `sha`? When git cannot place `live` after a fetch, the
 * answer depends on `sha`. Main's head proceeds: the live commit was
 * force-pushed away, garbage collected or belongs to a previous repo, and
 * refusing would block every later deploy of the app for good. An older `sha`
 * throws so Inngest retries, because a missing commit must never read as
 * "this one is newer". So does a fetch that failed, since main's head on this
 * instance then proves nothing.
 */
async function isSupersededBy(
  workspaceId: string,
  repoDir: string,
  sha: string,
  live: string,
): Promise<boolean> {
  try {
    return await commitIsAncestor(repoDir, sha, live);
  } catch {
    const fetched = await ensureCommitLocally(workspaceId, live);
    try {
      return await commitIsAncestor(repoDir, sha, live);
    } catch (error) {
      const head = await resolveCommit(repoDir, `refs/heads/${DEFAULT_BRANCH}`);
      if (fetched === false || head !== sha) throw error;
      logger.warn(
        "Apps deploy of main's head replaces an unknown live commit",
        {
          workspaceId,
          sha,
          live,
        },
      );
      return false;
    }
  }
}

/**
 * May this deploy still repoint the app? Preparing data and building take
 * minutes, and Inngest cannot stop a running step, so a cancelled deploy keeps
 * going. Yes when the pointer has not moved, or moved forward to an ancestor of
 * `sha`. No for a newer commit, for a rollback, and whenever git cannot tell.
 * Returns the pointer to repoint from, or null when overtaken.
 */
async function liveCommitToReplace(
  workspaceId: string,
  appRef: string,
  repoDir: string,
  sha: string,
  liveAtStart: string | null,
): Promise<{ expected: string | null } | null> {
  const row = await resolveProjectRef(workspaceId, appRef);
  const live = row?.publishedSha ?? null;
  if (live === liveAtStart || live === sha) return { expected: live };
  if (!live) return null;
  try {
    const forward =
      (await isAncestorAfterFetch(workspaceId, repoDir, live, sha)) &&
      (!liveAtStart ||
        (await isAncestorAfterFetch(workspaceId, repoDir, liveAtStart, live)));
    return forward ? { expected: live } : null;
  } catch (error) {
    logger.warn("Apps deploy cannot place the live commit, standing down", {
      workspaceId,
      app: appRef,
      sha,
      live,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Build one app at `sha` and make it the live deployment. Idempotent: a
 * commit already built (the Publish button got there first) is just made
 * live. Throws on a failed build so Inngest retries and records it; `main`
 * is NOT reverted — it already moved, and rewriting a branch someone pushed
 * to would be worse than serving the previous build.
 */
export async function deployOneApp(
  workspaceId: string,
  appRef: string,
  sha: string,
): Promise<{
  app: string;
  sha: string;
  outcome: "built" | "already-built" | "gone" | "superseded";
}> {
  // Inngest can run on a different instance from the webhook or manual tool
  // that enqueued this sha. Make sure THIS commit is here — a no-op when it
  // is, one coalesced fetch when it is not — rather than an unconditional
  // mirror fetch per app per attempt (a 58-folder push fetched the same sha
  // 58 times, after the webhook had already fetched it once).
  await ensureCommitLocally(workspaceId, sha);
  const discovered = await resolveProjectRef(workspaceId, appRef);
  if (!discovered) return { app: appRef, sha, outcome: "gone" };
  const repoDir = await repoForWorkspace(workspaceId);
  // The commit itself must be here before anything below reads the tree at
  // it: a missing commit is a fetch problem to retry, never "the app is
  // gone" (which would unpublish a live app over a stale mirror).
  await runGit(["-C", repoDir, "cat-file", "-e", `${sha}^{commit}`]);
  // A delivery that arrives AFTER a newer commit of this app already went
  // live must not roll it back: Inngest's singleton cancels older runs when
  // a newer event arrives, but not the other way round.
  const liveAtStart = discovered.publishedSha ?? null;
  if (
    liveAtStart &&
    liveAtStart !== sha &&
    (await isSupersededBy(workspaceId, repoDir, sha, liveAtStart))
  ) {
    await clearDeployProgress(discovered, sha);
    return { app: appRef, sha, outcome: "superseded" };
  }
  // Where the app's folder sat AT this commit — not where main has it now. A
  // folder moved by a later push still exists at `sha` under its old path,
  // and must be built from there rather than read as deleted.
  const appId = discovered._id.toString();
  const atSha = await readIndexedAppsAt(workspaceId, repoDir, sha);
  const appPath = atSha.find(a => a.appId === appId)?.path;
  // Moved since this commit: the sandbox checkout is keyed by the CURRENT
  // path, so a build at `sha` would run in a directory that does not exist
  // there. The content is the same tree (a move changes no oid), so deploy
  // main's head under the new path instead and let this delivery go.
  if (appPath && appPath !== appRootFor(discovered)) {
    const head = await resolveCommit(repoDir, `refs/heads/${DEFAULT_BRANCH}`);
    if (head && head !== sha) {
      const { requestAppDeploys } =
        await import("../inngest/functions/apps-deploy");
      await requestAppDeploys(workspaceId, [appId], head, "push");
    }
    await clearDeployProgress(discovered, sha);
    return { app: appRef, sha, outcome: "superseded" };
  }
  // The folder may have been deleted in this very push. A row that survived
  // its folder (auto-deploy created it) must be UNPUBLISHED, not built: the
  // build would fail on a missing cwd, Inngest would retry it, and the
  // hourly reconcile — seeing publishedSha != head and the folder "changed"
  // (deleted) — would re-enqueue the same failure forever. Absent at `sha`
  // but present on main's current head means a newer push brought it back
  // (or moved it): that push's own event is the one that deploys it.
  if (!appPath || !(await appFolderExistsAt(repoDir, appPath, sha))) {
    const stillOnMain = (await loadAppsIndex(workspaceId)).apps.some(
      a => a.appId === appId,
    );
    if (discovered.publishedSha && !stillOnMain) {
      await clearPublishedSha(discovered);
      logger.info("Unpublished app whose folder left main", {
        workspaceId,
        app: appRootFor(discovered),
        sha,
      });
    }
    await clearDeployProgress(discovered, sha);
    return { app: appRef, sha, outcome: "gone" };
  }
  // Auto-deploying a repo-imported folder is a publish action, so materialize
  // its derived project row before setPublishedSha. Otherwise updateOne
  // matches nothing and the deploy reports success without staying live.
  const project = await ensureProjectRow(discovered, PUBLISH_ACTOR);

  // Data first, and sandbox-free: binding definitions are read from the bare
  // repo at `sha` and their artifacts are content-addressed, so this gate
  // costs nothing when nothing changed and never needs a box. Running it
  // BEFORE the build means a warehouse failure is reported without booting
  // a sandbox or paying for a vite build that could not go live anyway —
  // and the previous deployment keeps serving while Inngest retries.
  let refreshing: string[] | undefined;
  try {
    refreshing = (await ensureDeploymentBindings(project, sha))?.refreshing;
  } catch (error) {
    await recordDeployFailure(project, sha, "bindings", error);
    throw new DeployBindingsError(
      error instanceof Error ? error.message : String(error),
      appRef,
      sha,
      { cause: error },
    );
  }
  const overtaken = async () => {
    await clearDeployProgress(project, sha);
    return { app: appRef, sha, outcome: "superseded" as const };
  };
  const afterBindings = await liveCommitToReplace(
    workspaceId,
    appRef,
    repoDir,
    sha,
    liveAtStart,
  );
  if (!afterBindings) return overtaken();
  if (await deploymentExists(project._id.toString(), sha)) {
    // The frontend was already uploaded (the Publish button got there
    // first, or a retry after a binding failure); it is just made live.
    const moved = await setPublishedSha(project, sha, {
      expected: afterBindings.expected,
      refreshing,
    });
    if (moved === false) return overtaken();
    return { app: appRef, sha, outcome: "already-built" };
  }

  await markDeployStage(project, sha, "build");
  const handle = await ensureWorktree(project, PUBLISH_ACTOR, {
    branch: project.defaultBranch || "main",
  });
  // Build THIS commit. The publish route pins the box the same way, and for
  // the same reason: ensureBox catches a box up with a throttled pull
  // (60s), so a push soon after another one rebuilt the PREVIOUS state and
  // stored it under this sha — the app then served a build nobody made,
  // while the UI reported the new commit as live. Observed on three
  // consecutive pushes to one app, each deployment holding the content of
  // the push before it.
  const tCheckout = Date.now();
  const checkoutTimings = await checkoutInBox(handle, sha);
  const checkoutMs = Date.now() - tCheckout;
  const build = await buildApp(handle, execInWorktree);
  if (!build.ok) {
    await recordDeployFailure(project, sha, "build", build.output);
    throw new Error(build.output);
  }
  // The build took minutes too: judge the pointer again, then repoint only if
  // it still holds what this judgement saw.
  const afterBuild = await liveCommitToReplace(
    workspaceId,
    appRef,
    repoDir,
    sha,
    liveAtStart,
  );
  if (!afterBuild) {
    await prunePublishAppArtifacts(handle, execInWorktree);
    return overtaken();
  }
  const tUpload = Date.now();
  const deployed = await deployBuild(project, sha, handle, {
    bindingsReady: true,
    refreshing,
    expected: afterBuild.expected,
  });
  const uploadMs = Date.now() - tUpload;
  if (deployed?.repointed === false) return overtaken();
  logger.info("Deployed app from main", {
    workspaceId,
    app: appPath,
    sha,
    checkoutMs,
    ensureBoxMs: checkoutTimings?.ensureBoxMs,
    fetchMs: checkoutTimings?.fetchMs,
    resetMs: checkoutTimings?.resetMs,
    cleanMs: checkoutTimings?.cleanMs,
    duMs: checkoutTimings?.duMs,
    repoBytes: checkoutTimings?.repoBytes,
    commitsFetched: checkoutTimings?.commitsFetched,
    installMs: build.timings?.installMs,
    updateMs: build.timings?.updateMs,
    buildMs: build.timings?.buildMs,
    uploadMs,
    copyOutMs: deployed?.timings?.copyOutMs,
    storeUploadMs: deployed?.timings?.storeUploadMs,
    pruneMs: deployed?.timings?.pruneMs,
    fileCount: deployed?.fileCount,
    totalBytes: deployed?.totalBytes,
  });
  return { app: appRef, sha, outcome: "built" };
}

/**
 * The commit a push's deploys should build: the push itself, unless main
 * has already moved PAST it. A delivery that arrives late (redelivered, or
 * handled after a newer push) would otherwise enqueue an OLDER sha — and the
 * per-app singleton cancels the running deploy of the newer commit in its
 * favour. Main's head holds the same content for every app the old push
 * changed that nothing changed since, and the newer content for any app that
 * did change, so building head is never wrong; building the old sha is.
 */
export async function deployTargetForPush(
  repoDir: string,
  after: string,
): Promise<string> {
  const head = await resolveCommit(repoDir, `refs/heads/${DEFAULT_BRANCH}`);
  if (!head || head === after) return after;
  return (await isAncestorCommit(repoDir, after, head)) ? head : after;
}

/**
 * A push to `main` arrived: decide which apps it touched and hand each one to
 * the `apps-deploy` Inngest function. Returns the app ids enqueued. Nothing is
 * built here — the webhook delivery must return quickly, and on Cloud Run
 * work detached from a request does not reliably run to completion.
 *
 * Unless APPS_DBT_BEFORE_DEPLOY=0 rolls it back, a push that also changed dbt models holds
 * back the apps whose bindings read dbt models until one dbt run rebuilds
 * the changed models in prod (dbt-before-deploy.ts). They are still returned:
 * that run's end requests their deploys.
 */
export async function deployAppsForPush(input: {
  workspaceId: string;
  repoDir: string;
  before?: string;
  after: string;
}): Promise<string[]> {
  const { workspaceId, repoDir, before, after } = input;
  await ensureCommitLocally(workspaceId, after);
  const appIds = await changedApps(workspaceId, repoDir, before, after);
  if (appIds.length === 0) return [];
  const sha = await deployTargetForPush(repoDir, after);
  const { requestAppDeploys } =
    await import("../inngest/functions/apps-deploy");
  // A plan that cannot be made never blocks a deploy: everything goes now.
  const plan = await planDbtBeforeDeploy({
    workspaceId,
    repoDir,
    before,
    after,
    appIds,
  }).catch(error => {
    logger.warn("Could not plan a dbt build before deploy; deploying now", {
      workspaceId,
      sha,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  await requestAppDeploys(workspaceId, plan ? plan.now : appIds, sha, "push");
  if (plan) await holdDeploysForDbtRun({ workspaceId, sha, plan, repoDir });
  logger.info("Apps deploys requested from push", {
    workspaceId,
    sha,
    ...(sha !== after ? { staleDelivery: after } : {}),
    apps: appIds.length,
    ...(plan ? { heldForDbt: plan.held.length } : {}),
  });
  return appIds;
}
