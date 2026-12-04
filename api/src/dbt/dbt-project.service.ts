/**
 * dbt project snapshot loading + ad-hoc execution helpers.
 *
 * Shared by the routes (compile / command endpoints), the Inngest
 * executor, and the agent's server-side verification tools so they all go
 * through identical validation: workspace scoping, environment resolution,
 * connection decryption, and command allowlisting.
 */

import {
  dbtRepo,
  type DbtEnvironmentRecord,
  type DbtProjectRecord,
} from "../repositories/dbt";
import type { IDatabaseConnection } from "../database/workspace-schema";
import { connectionsRepo } from "../repositories/connections";
import {
  getCheckoutBranch,
  classifySkippedFiles,
  loadWorkingTreeContents,
} from "./dbt-working-tree.service";
import { applyLocalOverlay, type LocalOverlay } from "./local-overlay";
import { ensureCommitLocally } from "../apps/cloud-repo.service";
import { renderDbtProfile, type RenderedProfile } from "./adapter-map";
import {
  dbtRunPriority,
  type DbtPriorityTrigger,
} from "../services/bigquery-job-priority";
import { userLabel } from "../services/bigquery-labels";
import { assertAdhocDbtRunAllowed } from "./dbt-environments.service";
import { parseDbtCommand, type ParsedDbtCommand } from "./commands";
import {
  materializeDbtProject,
  parseStepResults,
  runDbt,
  seedDbtCaches,
  type DbtLogLine,
  type DbtRunResult,
} from "./runner.service";
import {
  dbtEngineEnabled,
  engineCompile,
  enginePrepare,
} from "./dbt-engine.service";
import {
  computePackagesHash,
  loadDbtCaches,
  saveParseCache,
  savePackagesCache,
} from "./dbt-cache.service";
import { warmDirsEnabled, withProjectDir } from "./workspace-dir.service";
import { loggers } from "../logging";

const logger = loggers.app();

export interface DbtProjectSnapshot {
  project: DbtProjectRecord;
  environment: DbtEnvironmentRecord;
  files: Array<{ path: string; content: string }>;
  profile: RenderedProfile;
  /**
   * Files of the tree the loader skipped that dbt does not read. Every run
   * result carries them (log lines + `warnings`), so a skip is never silent.
   * Skipped files dbt reads throw DbtTreeFilesSkippedError instead.
   */
  warnings: string[];
}

export async function loadDbtProjectSnapshot(params: {
  workspaceId: string;
  projectId: string;
  environmentName?: string;
  /**
   * Acting user for repo-bound projects: the snapshot becomes that user's
   * working tree (their checkout branch base overlaid with their drafts).
   * Omitted → the committed base tree only (deploy/CI runs).
   */
  userId?: string;
  /** Explicit branch (CI runs building a PR head). */
  branch?: string;
  /**
   * Exactly this commit (a run's pinned `sourceSha`), fetched from the
   * mirror when this instance lacks it. Wins over `userId` / `branch`, which
   * then only say where to fetch it from.
   */
  commit?: string;
  /**
   * A laptop checkout (`mako dbt run`): the tree at `overlay.baseSha` with
   * the uploaded files laid over it, or the uploaded tree alone. Wins over
   * `userId` / `branch`.
   */
  overlay?: LocalOverlay;
  /**
   * Run metadata used to choose BigQuery job priority (BATCH for schedule/ci,
   * INTERACTIVE for manual/agent/adhoc) and attach cost-attribution labels.
   */
  runContext?: {
    trigger?: DbtPriorityTrigger;
    jobId?: string;
    runId?: string;
    userId?: string;
  };
}): Promise<DbtProjectSnapshot> {
  const project = await dbtRepo.findProjectById(
    params.projectId,
    params.workspaceId,
  );
  if (!project) {
    throw new Error("dbt project not found");
  }

  const envName = params.environmentName ?? project.defaultEnvironment;
  const environment = project.environments.find(env => env.name === envName);
  if (!environment) {
    throw new Error(
      `Environment "${envName}" not found on project "${project.name}"`,
    );
  }

  const connectionDoc = await connectionsRepo.findDatabaseConnectionById(
    environment.connectionId.toString(),
    project.workspaceId.toString(),
  );
  if (!connectionDoc) {
    throw new Error(
      `Connection for environment "${envName}" not found or access denied`,
    );
  }
  const connection = connectionDoc as unknown as IDatabaseConnection;

  const trigger = params.runContext?.trigger ?? "adhoc";
  const profile = renderDbtProfile(connection, environment, {
    bigQueryPriority: dbtRunPriority(trigger),
    bigQueryLabels: {
      mako_source: "dbt",
      mako_workspace: project.workspaceId.toString(),
      mako_dbt_project: project.name,
      mako_dbt_env: environment.name,
      mako_dbt_job: params.runContext?.jobId,
      mako_dbt_run: params.runContext?.runId,
      mako_trigger: trigger,
      mako_user: userLabel(params.runContext?.userId ?? params.userId),
    },
  });

  // The dbt tree is the `dbt/` folder of the workspace repo at the caller's
  // session branch (apps.md §20). A missing dbt_project.yml means the folder
  // is not there (pre-cutover, or someone deleted it) — fail with a message
  // that says so instead of handing dbt an empty tree.
  const overlay = params.overlay;
  if (overlay?.baseSha) {
    await ensureCommitLocally(params.workspaceId, overlay.baseSha);
  }
  if (!overlay && params.commit) {
    await ensureCommitLocally(
      params.workspaceId,
      params.commit,
      params.branch ?? (await getCheckoutBranch(project, params.userId)),
    );
  }
  const tree = overlay
    ? overlay.baseSha
      ? await loadWorkingTreeContents(project, {
          commit: overlay.baseSha,
          deferSkipped: true,
        })
      : { files: [], warnings: [] }
    : await loadWorkingTreeContents(
        project,
        params.commit
          ? { commit: params.commit }
          : { userId: params.userId, branch: params.branch },
      );
  let files = tree.files;
  let warnings = tree.warnings;
  if (overlay) {
    // Judge the base commit's skipped files against the merged tree: a file
    // the overlay deletes or replaces is no longer in the run, and the
    // overlay's own dbt_project.yml decides which paths dbt reads.
    const merged = applyLocalOverlay(tree.files, overlay);
    const deleted = new Set(overlay.deletes);
    const stillSkipped = (tree.skipped ?? []).filter(
      f => !deleted.has(f.path) && !(f.path in overlay.files),
    );
    const judged = classifySkippedFiles(merged, stillSkipped);
    files = judged.files;
    warnings = judged.warnings;
  }
  if (!files.some(f => f.path === "dbt_project.yml")) {
    throw new Error(
      "No dbt project found: the workspace repo has no dbt/dbt_project.yml on this branch",
    );
  }

  // Environment vars (environment.vars) are injected as `--vars` by runDbt for
  // every command, so callers just forward snapshot.environment.vars.

  return { project, environment, files, profile, warnings };
}

/**
 * Read the project's last production manifest for `--defer --state`, or
 * `undefined` when no prod build exists yet. Never throws — a missing
 * manifest just disables defer for this invocation.
 */
export async function loadDbtDeferState(project: {
  lastProdManifestKey?: string;
}): Promise<Buffer | undefined> {
  const key = project.lastProdManifestKey;
  if (!key) return undefined;
  try {
    const { getArtifactStore } =
      await import("../services/artifact-store.service");
    const stream = await getArtifactStore().openReadStream(key);
    if (!stream) return undefined;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } catch (error) {
    logger.warn("Failed to load dbt defer state manifest", { error, key });
    return undefined;
  }
}

export interface AdhocDbtResult {
  success: boolean;
  /** Skipped tree files dbt does not read (see DbtProjectSnapshot). */
  warnings: string[];
  exitCode: number;
  logs: DbtLogLine[];
  stepResults: ReturnType<typeof parseStepResults>;
  compiledSql?: string;
  raw: DbtRunResult;
}

/** One `warn` log line per skipped-file warning, ahead of dbt's own output. */
export function warningLogLines(warnings: string[]): DbtLogLine[] {
  const ts = new Date();
  return warnings.map(line => ({ ts, level: "warn", line: `[mako] ${line}` }));
}

function findCompiledSql(
  raw: DbtRunResult,
  select: string | undefined,
): string | undefined {
  if (!select || !raw.artifacts.manifest) return undefined;
  try {
    const manifest = JSON.parse(raw.artifacts.manifest.toString("utf8")) as {
      nodes?: Record<
        string,
        { name?: string; compiled_code?: string; compiled_sql?: string }
      >;
    };
    for (const node of Object.values(manifest.nodes ?? {})) {
      if (node.name === select) {
        return node.compiled_code ?? node.compiled_sql;
      }
    }
  } catch {
    // ignore parse failures — compiled SQL is best-effort
  }
  return undefined;
}

/**
 * Run an ad-hoc dbt command (compile / parse / build --select <node>) against
 * a project environment. Synchronous path used by IDE buttons + agent tools.
 */
export async function runAdhocDbtCommand(params: {
  workspaceId: string;
  projectId: string;
  environmentName?: string;
  /**
   * Acting user: repo-bound projects compile/run that user's working tree
   * (checkout branch + draft overlay) in a per-user warm dir, so one user's
   * preview never sees another user's uncommitted work.
   */
  userId?: string;
  command: string;
  /** Used to extract compiled SQL from the manifest after compile. */
  select?: string;
  /**
   * Prod manifest.json for Slim CI. When set, the command runs with
   * `--defer --state <dir>` so unselected refs resolve to the prod build.
   */
  deferState?: Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<AdhocDbtResult> {
  const parsed: ParsedDbtCommand = parseDbtCommand(params.command);
  const snapshot = await loadDbtProjectSnapshot({
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    environmentName: params.environmentName,
    userId: params.userId,
    runContext: {
      trigger: "adhoc",
      userId: params.userId,
    },
  });

  // Ad-hoc commands build the caller's working tree (checkout + drafts);
  // refuse warehouse writes into the protected prod-like environment —
  // deploys there go through jobs/CI, which build a committed tree.
  assertAdhocDbtRunAllowed(snapshot.project, snapshot.environment.name, [
    parsed,
  ]);

  // Warm caches so parse/compile/show/build don't re-parse the whole project
  // (and skip `dbt deps` when packages are unchanged). Best-effort. The
  // artifact cache stays per (project, environment) — a shared seed the run
  // reconciles — while the on-disk warm dir below is per user.
  const cacheScope = {
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    environment: snapshot.environment.name,
  };
  const adhocDirScope = {
    ...cacheScope,
    role: "adhoc" as const,
    userId: params.userId,
  };
  const packagesHash = computePackagesHash(snapshot.files);
  const caches = await loadDbtCaches(cacheScope, packagesHash);

  // Resident-engine fast path: an offline `compile --select X` reuses an
  // in-memory manifest (no interpreter cold start, no full re-parse) — the
  // dbt Cloud "develop" feel. Held under the same adhoc warm-dir mutex so the
  // tree can't mutate while the engine reads it. Any failure (engine down,
  // package macros needing an install we don't have, introspective compile)
  // falls through to the subprocess path below, so correctness never depends
  // on the engine. Gated by DBT_ENGINE_ENABLED (default off).
  if (
    dbtEngineEnabled() &&
    warmDirsEnabled() &&
    parsed.subcommand === "compile" &&
    params.select &&
    // The engine path does not apply --vars; skip it when the environment sets
    // vars so var() resolves correctly via the subprocess path below.
    Object.keys(snapshot.environment.vars ?? {}).length === 0
  ) {
    const select = params.select;
    try {
      const engineResult = await withProjectDir(adhocDirScope, async dir => {
        const { keyfileEnv } = await materializeDbtProject(dir, {
          files: snapshot.files,
          profile: snapshot.profile,
          reconcile: true,
        });
        await seedDbtCaches(dir, {
          partialParse: caches.partialParse,
          packagesArchive: caches.packages,
        });
        const ctx = {
          adapterPackage: snapshot.profile.adapterPackage,
          dbtVersion: snapshot.project.dbtVersion,
          connectionEnv: {
            ...snapshot.profile.secretEnv,
            ...snapshot.profile.runtimeEnv,
            ...keyfileEnv,
          },
        };
        // Session key includes the acting user so one user's warm manifest is
        // never compiled against another user's overlay.
        const session = {
          key: `${params.workspaceId}:${params.projectId}:${snapshot.environment.name}:${params.userId ?? "shared"}`,
          projectDir: dir,
        };
        // Re-parse to pick up edits (cheap via partial parse), then reuse the
        // warm manifest to compile.
        await enginePrepare(ctx, session);
        return engineCompile(ctx, session, select);
      });
      if (engineResult.ok) {
        // info (not debug) so the hit rate is visible in prod once the engine
        // flag is on — pairs with the fallback warns below for a hit/miss rate.
        logger.info("dbt engine compile hit", {
          event: "dbt_engine_compile",
          outcome: "hit",
          elapsedMs: engineResult.elapsed_ms,
          projectId: cacheScope.projectId,
          environment: cacheScope.environment,
        });
        return {
          success: true,
          warnings: snapshot.warnings,
          exitCode: 0,
          logs: warningLogLines(snapshot.warnings),
          stepResults: [],
          compiledSql: engineResult.compiled_sql ?? undefined,
          raw: {
            success: true,
            commandResults: [],
            artifacts: {},
            projectChanged: false,
          },
        };
      }
      logger.warn("dbt engine compile failed; falling back to subprocess", {
        event: "dbt_engine_compile",
        outcome: "fallback",
        reason: "compile_failed",
        error: engineResult.error,
        projectId: cacheScope.projectId,
        environment: cacheScope.environment,
      });
    } catch (error) {
      logger.warn("dbt engine unavailable; falling back to subprocess", {
        event: "dbt_engine_compile",
        outcome: "fallback",
        reason: "unavailable",
        error: String(error),
        projectId: cacheScope.projectId,
        environment: cacheScope.environment,
      });
    }
  }

  // Interactive commands run in a warm dir (role=adhoc) kept separate from the
  // deploy executor's, so a long build never blocks a compile. The artifact
  // caches above seed a cold dir; thereafter the on-disk tree stays warm.
  const runOnce = (workingDir?: string) =>
    runDbt({
      files: snapshot.files,
      profile: snapshot.profile,
      commands: [parsed],
      dbtVersion: snapshot.project.dbtVersion,
      vars: snapshot.environment.vars,
      deferState: params.deferState,
      commandTimeoutMs: params.timeoutMs ?? 5 * 60 * 1000,
      seedPartialParse: caches.partialParse,
      seedPackagesArchive: caches.packages,
      skipDeps: caches.packagesFresh,
      packagesHash,
      workingDir,
      signal: params.signal,
    });

  let raw: Awaited<ReturnType<typeof runDbt>> | undefined;
  if (warmDirsEnabled()) {
    try {
      raw = await withProjectDir(adhocDirScope, dir => runOnce(dir));
      // Positive signal so warm-dir engagement is observable, not faith-based:
      // (hit count) vs the fallback warn below gives the warm-dir success rate.
      logger.info("dbt warm dir used", {
        event: "dbt_warm_dir",
        outcome: "hit",
        role: "adhoc",
        projectId: cacheScope.projectId,
        environment: cacheScope.environment,
      });
    } catch (error) {
      logger.warn("Warm dir run failed; falling back to throwaway dir", {
        event: "dbt_warm_dir",
        outcome: "fallback",
        role: "adhoc",
        error: String(error),
        projectId: cacheScope.projectId,
        environment: cacheScope.environment,
      });
    }
  }
  if (!raw) raw = await runOnce(undefined);

  // Only re-upload the parse cache when something actually changed (or the
  // store had no cache yet). A no-change run leaves the seeded cache current,
  // so skip the redundant upload — the msgpack's embedded timestamps would
  // otherwise make every run look "new".
  if (
    raw.artifacts.partialParse &&
    (raw.projectChanged || !caches.partialParse)
  ) {
    await saveParseCache(cacheScope, raw.artifacts.partialParse);
  }
  if (raw.artifacts.packagesArchive && packagesHash) {
    await savePackagesCache(
      cacheScope,
      raw.artifacts.packagesArchive,
      packagesHash,
    );
  }

  const commandResult = raw.commandResults[0];
  return {
    success: raw.success,
    warnings: snapshot.warnings,
    exitCode: commandResult?.exitCode ?? 1,
    logs: [
      ...warningLogLines(snapshot.warnings),
      ...(commandResult?.logLines ?? []),
    ],
    stepResults: parseStepResults(commandResult?.runResults),
    compiledSql: findCompiledSql(raw, params.select),
    raw,
  };
}
