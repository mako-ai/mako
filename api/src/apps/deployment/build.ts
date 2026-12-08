/**
 * Building an app in the publish box (install + build, one place) and
 * deploying the result.
 */
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { type IAppProject } from "../../database/workspace-schema";
import { markDeployStage } from "../deploy-progress";
import { loggers } from "../../logging";
import {
  PUBLISH_ACTOR,
  boxCtx,
  execInWorktree,
  handleProject,
  type WorktreeHandle,
} from "../worktree.service";
import { readBoxDir } from "../box";
import { sh } from "../box/shell";
import { assertSafeRelPath } from "../git";
import { resolveAppEnv } from "../env.service";
import {
  ensureInstalledCommand,
  installCommand,
  updateMakoPackagesCommand,
} from "../package-manager";
import { PublishResult, uploadDeployment } from "./store";
import { setPublishedSha } from "./pointer";
import { ensureDeploymentBindings } from "./bindings";
import { killByEnvScript } from "../sandbox/kill-by-env";
import {
  BoxLowMemoryError,
  MEM_AVAILABLE_SCRIPT,
  parseAvailableMb,
} from "../sandbox/box-memory";

export { parseAvailableMb };

const logger = loggers.api("apps-deployment");

/**
 * Install if needed and produce a production build in the app's sandbox.
 *
 * The single place that knows how an app is built. Publishing, deploy-on-push
 * and the preview all need exactly this, and having each keep its own copy is
 * how they drift — one gains a flag, another does not, and the thing you
 * previewed stops being the thing you shipped.
 *
 * `--base=./` because a deployment is always served under a path prefix
 * (`/live/`, `/api/share/<token>/app/`), never at a domain root.
 */
/**
 * The build's live log inside the sandbox. `buildApp` tees `npm install` and
 * `npm run build` into it (truncating first), so the client can tail it via
 * the `build/log` route and watch the build run — the same pattern the dev
 * boot log uses.
 */
export function buildLogPath(handle: WorktreeHandle): string {
  // By app id: slugs are not unique per workspace once apps nest, and two
  // same-named apps building in the shared publish box would truncate and
  // interleave one log.
  return `/tmp/mako-build-${handleProject(handle)._id.toString()}.log`;
}

/** Percent of the box disk in use above which the publish box prunes. */
const PUBLISH_DISK_PRUNE_PERCENT = 80;

/**
 * Keep the publish box from filling its disk.
 *
 * The publish box builds every app in the workspace and keeps each one's
 * `node_modules` and `dist` so the next publish can skip the install. Nothing
 * ever removed them, so a workspace with several apps ended in "No space left
 * on device". Pruning only when the disk is nearly full keeps normal publishes
 * fast; it is safe because this box is write-free and `main` is the source of
 * truth — a pruned app just reinstalls on its next publish.
 *
 * Only the publish box: a user's box holds their running dev servers, and
 * deleting a sibling app's `node_modules` would break them.
 */
/** Lock file coordinating exclusive 80% disk prunes and shared publish builds. */
export const PUBLISH_BOX_LOCK_FILE = "/tmp/mako-publish-box.lock";

/**
 * Build the shell script that prunes other apps' build caches when the publish
 * box disk usage is at or above `PUBLISH_DISK_PRUNE_PERCENT`.
 *
 * - Acquires a non-blocking exclusive `flock` on `lockFile` so two builds
 *   starting together cannot both prune and a prune never overlaps a running
 *   build holding a shared `flock`.
 * - Also skips pruning when any `MAKO_BUILD_APP=*` process is alive in `/proc`.
 * - `-maxdepth 7` covers `apps/<app>` (depth 3), `users/<handle>/apps/<app>`
 *   (depth 5), and 1-level nested groups (depth 6); `.mako-installed` uses
 *   `-maxdepth 8` so stamps are always deleted before `rm -rf`.
 */
export function publishBoxDiskPruneScript(
  lockFile = PUBLISH_BOX_LOCK_FILE,
): string {
  return [
    // Exclusive non-blocking lock: skip immediately if another prune or any
    // shared-locked build is active in the publish box.
    `if command -v flock >/dev/null 2>&1; then exec 9>${sh(lockFile)} && flock -x -n 9 || exit 0; fi`,
    // Belt-and-suspenders: never prune while another tagged build is alive.
    `for p in /proc/[0-9]*; do grep -qz '^${PUBLISH_BUILD_APP_ENV}=' "$p/environ" 2>/dev/null && exit 0; done`,
    // Other apps = every node_modules/dist/.vite in the repo except this app's own.
    `top="$(git rev-parse --show-toplevel)"; here="$(pwd -P)"`,
    `used="$(df -P "$top" | awk 'NR==2 { gsub("%","",$5); print $5 }')"`,
    `[ "\${used:-0}" -ge ${PUBLISH_DISK_PRUNE_PERCENT} ] || exit 0`,
    `find "$top" -maxdepth 8 -type f -name .mako-installed ! -path "$here/*" ! -path "$top/.git/*" ! -path "$top/.pnpm-store/*" -delete 2>/dev/null`,
    `find "$top" -maxdepth 7 -type d \\( -name node_modules -o -name dist -o -name .vite \\) -prune ! -path "$here/*" ! -path "$top/.git/*" ! -path "$top/.pnpm-store/*" -exec rm -rf {} + 2>/dev/null`,
    `if command -v pnpm >/dev/null 2>&1; then pnpm store prune 2>/dev/null || true; fi`,
    `rm -rf "$HOME/.npm/_cacache" "$HOME/.cache" /tmp/mako-build-*.log 2>/dev/null`,
    `echo pruned`,
  ].join("\n");
}

async function prunePublishBoxIfFull(
  handle: WorktreeHandle,
  exec: Parameters<typeof buildApp>[1],
): Promise<void> {
  if (handle.doc.userId !== PUBLISH_ACTOR) return;
  const result = await exec(handle, publishBoxDiskPruneScript(), {
    timeoutMs: 60_000,
  }).catch(() => undefined);
  if (result?.stdout.includes("pruned")) {
    logger.warn("Publish box disk nearly full; pruned other apps' builds", {
      workspaceId: handle.doc.workspaceId.toString(),
    });
  }
}

/**
 * MiB of MemAvailable the publish box must have before a build starts. The box
 * has 2,079 MB; idle it uses about 330 MB, and one vite build peaks well under
 * the rest. Two builds run at once per workspace (apps-deploy.ts), so a build
 * that cannot find this much is starting into a box that will thrash.
 */
export const PUBLISH_BUILD_MIN_FREE_MB = 600;

/**
 * Age past which a build tool in the publish box is an orphan: longer than the
 * longest exec timeout (APPS_EXEC_MAX_TIMEOUT_MS, 10 min), so whatever
 * started it has given up on it.
 */
export const PUBLISH_ORPHAN_AGE_S = 15 * 60;

/** The publish box has too little free memory to start a build. */
export class PublishBoxLowMemoryError extends BoxLowMemoryError {
  constructor(availableMb: number) {
    super(
      `The publish box has ${availableMb} MB of memory free; a build needs ${PUBLISH_BUILD_MIN_FREE_MB} MB. Retrying shortly.`,
      availableMb,
      PUBLISH_BUILD_MIN_FREE_MB,
    );
    this.name = "PublishBoxLowMemoryError";
  }
}

/**
 * The env var every build command of an app carries, set to the app's id. A
 * retry finds the previous attempt's processes by it: when a Cloud Run
 * rollout cuts off the step mid-build (23:30 and 23:51 UTC on 18 Nov 2026),
 * nothing kills that attempt's npm or vite, and Inngest retries the step into
 * the same app folder of the same box.
 */
export const PUBLISH_BUILD_APP_ENV = "MAKO_BUILD_APP";

/**
 * Run before every publish-box build. Kills what an earlier attempt to build
 * THIS app left running, then build tools (npm, pnpm, vite, esbuild, rollup,
 * tsc) older than PUBLISH_ORPHAN_AGE_S, then prints `avail <MiB>`.
 */
export function publishBoxPrepScript(appId: string): string {
  return [
    killByEnvScript(PUBLISH_BUILD_APP_ENV, appId),
    `ps -eo pid=,etimes=,args= 2>/dev/null | awk -v max=${PUBLISH_ORPHAN_AGE_S} '$2 > max && $0 ~ /(^|[ \\/])(npm|pnpm|npx|vite|esbuild|rollup|tsc)( |$)/ { print $1 }' | while read -r p; do kill -KILL "$p" 2>/dev/null; done`,
    MEM_AVAILABLE_SCRIPT,
  ].join("\n");
}

/**
 * Never start a build in a publish box that is out of memory. On 18 Nov 2026
 * the box sat at 2,018 of 2,079 MB for 34 min, and 19 deploys each failed
 * with deadline_exceeded because envd could not start even a 15 s probe.
 * Reap orphaned build tools first; if memory is still short, throw a
 * retriable error instead of piling one more build onto the box.
 */
async function ensurePublishBoxMemory(
  handle: WorktreeHandle,
  exec: Parameters<typeof buildApp>[1],
): Promise<void> {
  if (handle.doc.userId !== PUBLISH_ACTOR) return;
  const result = await exec(
    handle,
    publishBoxPrepScript(handleProject(handle)._id.toString()),
    // As the box user, like the builds it sweeps: their environ is readable.
    { timeoutMs: 30_000 },
  );
  const availableMb = parseAvailableMb(result.stdout);
  if (availableMb === null || availableMb >= PUBLISH_BUILD_MIN_FREE_MB) return;
  logger.warn("Publish box low on memory; not starting a build", {
    workspaceId: handle.doc.workspaceId.toString(),
    availableMb,
  });
  throw new PublishBoxLowMemoryError(availableMb);
}

/**
 * Exit 124 is a command that hit its deadline (e2b-provider). Say so in words
 * the reconcile reads as an infra failure (isInfraDeployFailure), so a build
 * starved of CPU retries at the next sweep instead of backing off for 6 h.
 * Appended, not prepended: recordDeployFailure keeps the message's tail.
 */
function timedOutNote(exitCode: number, what: string, seconds: number): string {
  return exitCode === 124
    ? `\nTimeoutError: ${what} did not finish in ${seconds} s`
    : "";
}

export type BuildExec = (
  handle: WorktreeHandle,
  command: string,
  options: { timeoutMs: number; env?: Record<string, string> },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

/** Build output directories removed after upload (keeps warm `node_modules`). */
export const PUBLISH_BUILD_OUTPUT_TARGETS = ["dist", ".vite"] as const;

/** All build artifact directories removed after a non-superseded failed build. */
export const PUBLISH_PRUNE_TARGETS = ["node_modules", "dist", ".vite"] as const;

/**
 * Exit codes produced when a superseding deploy's `publishBoxPrepScript` kills
 * an older build's processes (`SIGKILL` = 137, `SIGTERM` = 143). Never prune on
 * these exits so the killed build cannot delete its successor's working files.
 */
const SUPERSEDED_EXIT_CODES = new Set([137, 143]);

/**
 * Validate that `appDir` is a non-empty, safe, repo-relative path inside the
 * sandbox workspace (never `/workspace` itself, absolute paths, or `..`
 * traversal).
 */
export function validatePublishAppDir(appDir: string): string {
  const trimmed = appDir.trim();
  if (!trimmed || trimmed !== appDir || /[\0\r\n]/.test(trimmed)) {
    throw new Error(`Invalid publish appDir: ${JSON.stringify(appDir)}`);
  }
  return assertSafeRelPath(trimmed);
}

/**
 * Build the POSIX shell command that removes build artifacts under a validated
 * app directory inside the publish sandbox repo root.
 *
 * - When `appId` is provided, aborts cleanly (`exit 0`) if any process in
 *   `/proc` currently carries `MAKO_BUILD_APP=<appId>` — preventing a superseded
 *   deploy from deleting files out from under a newer build of the same app.
 * - When `includeNodeModules` is true, deletes `node_modules/.mako-installed`
 *   BEFORE `rm -rf` so a timed-out prune can never leave a half-deleted tree
 *   that `INSTALL_IS_FRESH` treats as valid.
 */
export function publishPruneScript(
  appDir: string,
  options: { includeNodeModules?: boolean; appId?: string } = {},
): string {
  const safeDir = validatePublishAppDir(appDir);
  const includeNodeModules = options.includeNodeModules ?? false;
  const targets = (
    includeNodeModules ? PUBLISH_PRUNE_TARGETS : PUBLISH_BUILD_OUTPUT_TARGETS
  )
    .map(name => `"$top/"${sh(`${safeDir}/${name}`)}`)
    .join(" ");

  const steps: string[] = [];
  if (options.appId !== undefined) {
    if (!/^[A-Za-z0-9-]+$/.test(options.appId)) {
      throw new Error(
        `Invalid publish appId: ${JSON.stringify(options.appId)}`,
      );
    }
    steps.push(
      `for p in /proc/[0-9]*; do grep -qzx '${PUBLISH_BUILD_APP_ENV}=${options.appId}' "$p/environ" 2>/dev/null && exit 0; done`,
    );
  }
  const rmParts: string[] = [];
  if (includeNodeModules) {
    rmParts.push(
      `rm -f -- "$top/"${sh(`${safeDir}/node_modules/.mako-installed`)}`,
    );
  }
  rmParts.push(`rm -rf -- ${targets}`);
  steps.push(
    `top="$(git rev-parse --show-toplevel)" && [ -n "$top" ] && ${rmParts.join(" && ")}`,
  );
  return steps.join("; ");
}

/**
 * Remove build artifacts for one app inside the shared publish sandbox
 * (`PUBLISH_ACTOR`).
 *
 * By default removes only `dist` and `.vite` (keeping `node_modules` warm so
 * normal publishes skip `npm install`, while `prunePublishBoxIfFull` bounds
 * `node_modules` at 80% disk across both `apps/` and `users/<handle>/apps/`).
 * Pass `{ includeNodeModules: true }` on non-superseded build failures to clear
 * partial or broken installs.
 *
 * Strictly scoped to `PUBLISH_ACTOR`: a human developer's interactive sandbox
 * keeps its `node_modules` and running dev servers untouched. Best-effort:
 * any validation refusal, non-zero exit, or exec error is logged as a warning
 * and never fails a publish.
 */
export async function prunePublishAppArtifacts(
  handle: WorktreeHandle,
  exec: BuildExec = execInWorktree,
  options: { includeNodeModules?: boolean } = {},
): Promise<boolean> {
  if (handle.doc.userId !== PUBLISH_ACTOR) return false;
  const rawAppId = handle.project?._id?.toString();
  const appId =
    rawAppId && /^[A-Za-z0-9-]+$/.test(rawAppId) ? rawAppId : undefined;
  let script: string;
  try {
    script = publishPruneScript(handle.appRoot, {
      includeNodeModules: options.includeNodeModules,
      appId,
    });
  } catch (error) {
    logger.warn("Skipping publish sandbox prune: unsafe app directory", {
      workspaceId: handle.doc.workspaceId?.toString(),
      appRoot: handle.appRoot,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  try {
    const result = await exec(handle, script, { timeoutMs: 30_000 });
    if (result.exitCode !== 0) {
      logger.warn("Publish sandbox artifact prune exited non-zero", {
        workspaceId: handle.doc.workspaceId?.toString(),
        appRoot: handle.appRoot,
        exitCode: result.exitCode,
        stderr: result.stderr.slice(-500),
      });
      return false;
    }
    return true;
  } catch (error) {
    logger.warn("Publish sandbox artifact prune failed", {
      workspaceId: handle.doc.workspaceId?.toString(),
      appRoot: handle.appRoot,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export interface BuildTimings {
  installMs: number;
  updateMs: number;
  buildMs: number;
}

export async function buildApp(
  handle: WorktreeHandle,
  exec: BuildExec,
): Promise<{ ok: boolean; output: string; timings?: BuildTimings }> {
  // Reap dead attempts of this app and 15-min orphans first so a dead tagged
  // process cannot cause `prunePublishBoxIfFull` to skip pruning.
  await ensurePublishBoxMemory(handle, exec);
  await prunePublishBoxIfFull(handle, exec);
  const log = buildLogPath(handle);
  // The app's NON-SECRET env vars (env.service): `vite build` inlines the
  // `VITE_*` ones into the bundle — which is the point, that class of key is
  // publishable — and the build target excludes secrets by construction, so
  // nothing secret can ever influence a published artifact.
  const env = await resolveAppEnv(handleProject(handle), "build");
  const tag = { [PUBLISH_BUILD_APP_ENV]: handleProject(handle)._id.toString() };
  // Shared flock in the publish box so an 80% disk prune (exclusive flock -x -n)
  // never runs concurrently with an install/build, while multiple builds still
  // run in parallel with each other.
  const sharedLock =
    handle.doc.userId === PUBLISH_ACTOR
      ? `if command -v flock >/dev/null 2>&1; then exec 9>${sh(PUBLISH_BOX_LOCK_FILE)} && flock -s 9; fi; `
      : "";
  // Fresh log per build; `pipefail` so a failing step's exit code survives the
  // `tee`, and `2>&1 | tee` puts the whole stream both on the wire (for the
  // final payload) and in the file the client tails live.
  await exec(handle, `: > ${log}`, { timeoutMs: 15_000 }).catch(
    () => undefined,
  );
  try {
    // Freshness via OUR content-hashed stamp, written only after a SUCCESSFUL
    // install: npm writes .package-lock.json early during reify, so a killed
    // install left a "fresh" stamp over a half-written tree (no vite binary).
    // Hashing package.json + lockfile before install survives both the
    // `@makoai/*` update step and `checkoutInBox`'s `git reset --hard` mtime
    // rewrite on the next publish.
    const tInstall = Date.now();
    const install = await exec(
      handle,
      // npm or pnpm, as the app's own lockfile says (package-manager.ts), in
      // its verbose form — the client is watching this log live.
      `${sharedLock}set -o pipefail; ${ensureInstalledCommand({ verbose: true })} 2>&1 | tee -a ${log}`,
      { timeoutMs: 300_000, env: tag },
    );
    const installMs = Date.now() - tInstall;
    if (install.exitCode !== 0) {
      if (!SUPERSEDED_EXIT_CODES.has(install.exitCode)) {
        await prunePublishAppArtifacts(handle, exec, {
          includeNodeModules: true,
        });
      }
      return {
        ok: false,
        output: `dependency install failed\n${(install.stdout + install.stderr).slice(-4000)}${timedOutNote(install.exitCode, "dependency install", 300)}`,
        timings: { installMs, updateMs: 0, buildMs: 0 },
      };
    }
    // Newest @makoai/* inside the app's declared range, on every build — also
    // when node_modules was fresh, or a published SDK fix would wait for the
    // app's next dependency change. Never fails the build (see the command).
    const tUpdate = Date.now();
    await exec(
      handle,
      `${sharedLock}set -o pipefail; ( ${updateMakoPackagesCommand()} ) 2>&1 | tee -a ${log}`,
      { timeoutMs: 120_000, env: tag },
    ).catch(() => undefined);
    const updateMs = Date.now() - tUpdate;
    // Guard against an 80% disk prune landing in the gap between exec calls:
    // the pruner deletes `.mako-installed` first, so test stamp EXISTENCE (not
    // `INSTALL_IS_FRESH`, because `updateMakoPackagesCommand` above may have
    // mutated `package.json` or the lockfile in the working tree).
    const tBuild = Date.now();
    const build = await exec(
      handle,
      `${sharedLock}set -o pipefail; ( ( [ -f node_modules/.mako-installed ] || (rm -rf node_modules && ${installCommand({ verbose: true })} && touch node_modules/.mako-installed) ) && npm run build -- --base=./ ) 2>&1 | tee -a ${log}`,
      { timeoutMs: 300_000, env: { ...env, ...tag } },
    );
    const buildMs = Date.now() - tBuild;
    if (build.exitCode !== 0 && !SUPERSEDED_EXIT_CODES.has(build.exitCode)) {
      await prunePublishAppArtifacts(handle, exec, {
        includeNodeModules: true,
      });
    }
    return {
      ok: build.exitCode === 0,
      output: `${(build.stdout + build.stderr).slice(-6000)}${timedOutNote(build.exitCode, "build", 300)}`,
      timings: { installMs, updateMs, buildMs },
    };
  } catch (error) {
    await prunePublishAppArtifacts(handle, exec, { includeNodeModules: true });
    throw error;
  }
}

/**
 * Store a finished build as the deployment for `sha` and point the app at it.
 *
 * Deploying is exactly these two steps, and separating them from the build is
 * what lets `main` advance only after a build has succeeded (§13.3).
 */
export async function deployBuild(
  project: IAppProject,
  sha: string,
  handle: WorktreeHandle,
  options: {
    bindingsReady?: boolean;
    /** Stale artifacts this release goes live on (see setPublishedSha). */
    refreshing?: string[];
    /** Repoint only if the live pointer is still this (see setPublishedSha). */
    expected?: string | null;
    /** Sandbox exec implementation (defaults to `execInWorktree`). */
    exec?: BuildExec;
  } = {},
): Promise<PublishResult> {
  // The build output lives in the sandbox — it is not in git, and the API
  // host no longer keeps a copy of the working tree. Copy just `dist/` out,
  // deliberately narrowly: this is the one thing publishing needs that the
  // repository cannot provide.
  await markDeployStage(project, sha, "publishing");
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), "mako-dist-"));
  const timings = {
    copyOutMs: 0,
    storeUploadMs: 0,
    pruneMs: 0,
  };
  try {
    const tCopyOut = Date.now();
    await readBoxDir(boxCtx(handle), `${handle.appRoot}/dist`, staging);
    timings.copyOutMs = Date.now() - tCopyOut;
    const tStoreUpload = Date.now();
    const result = await uploadDeployment(project, sha, staging);
    timings.storeUploadMs = Date.now() - tStoreUpload;
    // Safe by default for every present and future caller. Existing release
    // paths can prepare bindings earlier to return a more specific error and
    // pass the proof here; a new caller that forgets still cannot publish a
    // frontend whose required data artifact is absent.
    const refreshing = options.bindingsReady
      ? options.refreshing
      : (await ensureDeploymentBindings(project, sha)).refreshing;
    const repointed = await setPublishedSha(project, sha, {
      expected: options.expected,
      refreshing,
    });
    return { ...result, repointed, timings };
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
    // Prune build artifacts from the shared publish sandbox ONLY after the
    // static bundle has been read & uploaded (and never for human sandboxes).
    const tPrune = Date.now();
    await prunePublishAppArtifacts(handle, options.exec ?? execInWorktree);
    timings.pruneMs = Date.now() - tPrune;
  }
}
