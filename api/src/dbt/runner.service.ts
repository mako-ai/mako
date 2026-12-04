/**
 * dbt runner — materializes a project snapshot to a temp dir and executes
 * dbt commands as a subprocess with JSON log streaming.
 *
 * Security: credentials are passed only through the child-process env
 * (profiles.yml references {{ env_var(...) }}); file paths are validated
 * against traversal; commands are pre-validated by commands.ts.
 */

import { spawn } from "child_process";
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "fs/promises";
import { tmpdir } from "os";
import { dirname, join, normalize, relative, sep } from "path";
import { loggers } from "../logging";
import type { ParsedDbtCommand } from "./commands";
import { DBT_BQ_LABELS_ENV, type RenderedProfile } from "./adapter-map";
import { buildDbtBaseEnv, resolveDbtBin } from "./dbt-bin";

const logger = loggers.app();

export interface DbtLogLine {
  ts: Date;
  level: string;
  line: string;
}

export interface DbtRunRequest {
  files: Array<{ path: string; content: string }>;
  profile: RenderedProfile;
  commands: ParsedDbtCommand[];
  dbtVersion?: string;
  /**
   * Environment-level dbt variables, injected as `--vars <json>` into every
   * command (except `retry`, and commands that already declare their own
   * `--vars`). Powers `{{ var('key') }}` in project code.
   */
  vars?: Record<string, unknown>;
  /** Per-command timeout (ms). Defaults to 9 minutes (Cloud Run is 600s). */
  commandTimeoutMs?: number;
  /**
   * Artifacts to seed into target/ before commands run. Used by retry-from-
   * failure: `dbt retry` reads target/run_results.json to resume at the
   * failed/skipped nodes.
   */
  restoreTarget?: {
    runResults?: Buffer;
    manifest?: Buffer;
  };
  /**
   * Prod manifest.json for Slim CI. When set, commands run with
   * `--defer --state <dir>` so unselected refs resolve to prod and
   * `--select state:modified+` only builds what changed.
   */
  deferState?: Buffer;
  /**
   * dbt's partial-parse manifest from a previous run. Seeded into
   * target/partial_parse.msgpack so dbt re-parses only changed files. dbt
   * validates it against file checksums + config and full-parses on mismatch,
   * so a stale buffer is always safe.
   */
  seedPartialParse?: Buffer;
  /**
   * tgz of a previously-installed dbt_packages/ (+ package-lock.yml). Extracted
   * into the project dir before commands so `dbt deps` can be skipped.
   */
  seedPackagesArchive?: Buffer;
  /**
   * Skip `dbt deps` (used together with seedPackagesArchive when the cached
   * packages tree is still valid for the current packages.yml).
   */
  skipDeps?: boolean;
  /**
   * Reuse a stable warm directory instead of a throwaway temp dir. The caller
   * owns its lifecycle (serialization + eviction); runDbt syncs files in place
   * (write-if-changed + delete reconciliation) and does NOT delete it on exit.
   */
  workingDir?: string;
  /**
   * Hash of the dependency declarations. With a warm `workingDir`, lets runDbt
   * skip `dbt deps` when the on-disk dbt_packages/ tree already matches.
   */
  packagesHash?: string | null;
  signal?: AbortSignal;
  onLog?: (line: DbtLogLine) => void;
}

export interface RunResultsArtifact {
  results: Array<{
    unique_id: string;
    status: string;
    execution_time: number;
    message?: string | null;
    adapter_response?: { rows_affected?: number };
  }>;
  elapsed_time?: number;
}

export interface DbtCommandResult {
  command: string;
  exitCode: number;
  logLines: DbtLogLine[];
  runResults?: RunResultsArtifact;
}

export interface DbtRunResult {
  success: boolean;
  commandResults: DbtCommandResult[];
  /**
   * Whether materialization wrote or pruned any project file this run. False
   * means the warm dir was already in sync, so the parse cache the caller
   * seeded is still current and need not be re-uploaded.
   */
  projectChanged: boolean;
  /** Raw artifact contents collected from target/ after the last command. */
  artifacts: {
    manifest?: Buffer;
    /**
     * MetricFlow's view of the project (semantic models, metrics, time
     * spines), written by every parse next to manifest.json.
     */
    semanticManifest?: Buffer;
    runResults?: Buffer;
    catalog?: Buffer;
    /** Written by `dbt source freshness`. */
    sources?: Buffer;
    /** dbt's partial-parse manifest — cache for the next run's parse. */
    partialParse?: Buffer;
    /** tgz of dbt_packages/ — only present when `dbt deps` ran this command. */
    packagesArchive?: Buffer;
  };
}

/**
 * True when the project declares at least one dbt package (ignoring the
 * commented scaffold). Drives whether we run `dbt deps` before commands.
 */
function projectHasPackages(
  files: Array<{ path: string; content: string }>,
): boolean {
  const pkg = files.find(
    file => file.path === "packages.yml" || file.path === "dependencies.yml",
  );
  if (!pkg) return false;
  return pkg.content
    .split("\n")
    .map(line => line.trim())
    .some(line => line.length > 0 && !line.startsWith("#"));
}

function ensureSafeRelativePath(path: string): string {
  const normalized = normalize(path).replace(/\\/g, "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.startsWith("..") ||
    normalized.split("/").includes("..")
  ) {
    throw new Error(`Invalid dbt file path: ${path}`);
  }
  return normalized;
}

interface DbtJsonLogEvent {
  info?: {
    ts?: string;
    level?: string;
    msg?: string;
  };
}

/**
 * Python's `warnings` module prints to stderr as
 * `/path/mod.py:12: FutureWarning: message`, followed by indented source
 * lines (`  warnings.warn(...)`). Those are warnings, not errors: labelling
 * them `error` made every run with google-cloud packages on Python 3.11 look
 * failed.
 */
const PY_WARNING_LINE = /^\S.*:\d+: [A-Za-z]*Warning: /;

/**
 * Stateful level for stderr lines: a Python warning header and the indented
 * lines that follow it are `warn`; everything else stays `error`.
 */
export function createStderrClassifier(): (line: string) => "warn" | "error" {
  let inWarning = false;
  return line => {
    if (PY_WARNING_LINE.test(line)) {
      inWarning = true;
      return "warn";
    }
    if (inWarning && /^\s/.test(line)) return "warn";
    inWarning = false;
    return "error";
  };
}

function parseLogLine(raw: string): DbtLogLine {
  try {
    const event = JSON.parse(raw) as DbtJsonLogEvent;
    if (event.info) {
      return {
        ts: event.info.ts ? new Date(event.info.ts) : new Date(),
        level: event.info.level ?? "info",
        line: event.info.msg ?? raw,
      };
    }
  } catch {
    // Non-JSON output (e.g. tracebacks) — keep the raw line.
  }
  return { ts: new Date(), level: "info", line: raw };
}

async function readArtifact(
  projectDir: string,
  name: string,
): Promise<Buffer | undefined> {
  try {
    return await readFile(join(projectDir, "target", name));
  } catch {
    return undefined;
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/** Run `tar` as a subprocess; rejects on non-zero exit. */
function runTar(args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", args, {
      cwd,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve();
      else reject(new Error(`tar exited ${code}: ${stderr.slice(0, 500)}`));
    });
  });
}

/** gzip-tar the given entries (those that exist) under projectDir into a Buffer. */
async function archiveEntries(
  projectDir: string,
  entries: string[],
): Promise<Buffer | undefined> {
  const present: string[] = [];
  for (const entry of entries) {
    if (await pathExists(join(projectDir, entry))) present.push(entry);
  }
  if (present.length === 0) return undefined;
  const tarPath = join(projectDir, ".mako-cache-out.tgz");
  try {
    await runTar(["-czf", tarPath, ...present], projectDir);
    return await readFile(tarPath);
  } catch (error) {
    logger.warn("Failed to archive dbt cache entries", {
      error: String(error),
    });
    return undefined;
  } finally {
    await rm(tarPath, { force: true }).catch(() => {});
  }
}

/** Extract a gzip-tar buffer into projectDir. Best-effort. */
async function extractArchive(
  buffer: Buffer,
  projectDir: string,
): Promise<void> {
  const tarPath = join(projectDir, ".mako-cache-in.tgz");
  try {
    await writeFile(tarPath, buffer);
    await runTar(["-xzf", tarPath], projectDir);
  } finally {
    await rm(tarPath, { force: true }).catch(() => {});
  }
}

/** Write only when content differs — avoids needless mtime bumps that would
 * defeat dbt's checksum-based partial parsing in a warm dir. Returns true when
 * it actually wrote (i.e. content changed or the file was missing). */
export async function writeFileIfChanged(
  absolute: string,
  content: string,
  mode?: number,
): Promise<boolean> {
  try {
    const existing = await readFile(absolute, "utf8");
    if (existing === content) return false;
  } catch {
    // Missing — fall through to write.
  }
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(
    absolute,
    content,
    mode ? { encoding: "utf8", mode } : "utf8",
  );
  return true;
}

// Top-level entries dbt (or we) own — never pruned during reconciliation.
const RECONCILE_PRESERVED_DIRS = new Set([
  "target",
  "dbt_packages",
  "logs",
  "state",
]);
const RECONCILE_PRESERVED_FILES = new Set(["profiles.yml", "package-lock.yml"]);

async function listFilesRecursive(
  root: string,
  current: string,
  out: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = join(current, entry.name);
    const rel = relative(root, abs).split(sep).join("/");
    const top = rel.split("/")[0];
    if (RECONCILE_PRESERVED_DIRS.has(top)) continue;
    if (entry.isDirectory()) {
      await listFilesRecursive(root, abs, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

/**
 * Delete files in a warm dir that are no longer part of the project snapshot
 * (e.g. a model the user deleted), so a stale file can never be built. Keeps
 * dbt-owned dirs, profiles.yml, keyfiles, and our dotfiles.
 */
async function reconcileWarmDir(
  projectDir: string,
  keep: Set<string>,
): Promise<boolean> {
  const present: string[] = [];
  await listFilesRecursive(projectDir, projectDir, present);
  let deleted = false;
  for (const rel of present) {
    if (keep.has(rel)) continue;
    if (RECONCILE_PRESERVED_FILES.has(rel)) continue;
    if (rel.startsWith(".")) continue; // our markers / cache scratch
    await rm(join(projectDir, ...rel.split("/")), { force: true }).catch(
      () => {},
    );
    deleted = true;
  }
  return deleted;
}

/**
 * How long a dbt subprocess gets to exit after SIGTERM before we escalate to
 * SIGKILL. dbt traps SIGTERM to flush partial run_results.json / logs, so we
 * give it a window to shut down cleanly, then force-kill so a cancel always
 * frees the slot promptly even if dbt is wedged. Read per-call (not at module
 * load) so DBT_KILL_GRACE_MS can be shortened in tests without import ordering.
 */
function killGraceMs(): number {
  return Number(process.env.DBT_KILL_GRACE_MS) || 15_000;
}

function execDbtCommand(params: {
  bin: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  onLog: (line: DbtLogLine) => void;
}): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(params.bin, params.args, {
      cwd: params.cwd,
      env: params.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdoutBuffer = "";
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const graceMs = killGraceMs();

    // Graceful stop: SIGTERM, then SIGKILL if the process is still alive after
    // KILL_GRACE_MS. Used by both the per-command timeout and an external abort
    // (run cancellation). Idempotent — the close handler clears killTimer.
    const terminate = (cause: string) => {
      params.onLog({
        ts: new Date(),
        level: "error",
        line: `${cause} — sending SIGTERM`,
      });
      child.kill("SIGTERM");
      if (killTimer) return;
      killTimer = setTimeout(() => {
        if (settled) return;
        params.onLog({
          ts: new Date(),
          level: "error",
          line: `Process did not exit ${Math.round(graceMs / 1000)}s after SIGTERM — sending SIGKILL`,
        });
        child.kill("SIGKILL");
      }, graceMs);
    };

    const timeout = setTimeout(() => {
      terminate(
        `Command timed out after ${Math.round(params.timeoutMs / 1000)}s`,
      );
    }, params.timeoutMs);

    const onAbort = () => terminate("Run cancellation requested");
    if (params.signal?.aborted) {
      // Already aborted before spawn settled — stop the child immediately.
      onAbort();
    } else {
      params.signal?.addEventListener("abort", onAbort, { once: true });
    }

    const classifyStderr = createStderrClassifier();
    const flushLines = (chunk: string, isStderr: boolean) => {
      if (isStderr) {
        for (const line of chunk.split("\n")) {
          if (line.trim()) {
            params.onLog({ ts: new Date(), level: classifyStderr(line), line });
          }
        }
        return;
      }
      stdoutBuffer += chunk;
      let newlineIdx = stdoutBuffer.indexOf("\n");
      while (newlineIdx >= 0) {
        const raw = stdoutBuffer.slice(0, newlineIdx).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        if (raw) params.onLog(parseLogLine(raw));
        newlineIdx = stdoutBuffer.indexOf("\n");
      }
    };

    child.stdout.on("data", (data: Buffer) =>
      flushLines(data.toString("utf8"), false),
    );
    child.stderr.on("data", (data: Buffer) =>
      flushLines(data.toString("utf8"), true),
    );

    child.on("error", error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      params.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });

    child.on("close", code => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      params.signal?.removeEventListener("abort", onAbort);
      if (stdoutBuffer.trim()) params.onLog(parseLogLine(stdoutBuffer.trim()));
      resolve(code ?? 1);
    });
  });
}

/**
 * Sync a dbt project onto disk: project files + profiles.yml + credential
 * keyfiles (0600). Writes only changed files (so warm dirs keep dbt's
 * checksum-based partial parsing valid) and, when `reconcile` is set, prunes
 * files no longer in the snapshot so a deleted model can never be built.
 *
 * Returns the keyfile env map (absolute paths the profile's env_var()
 * references resolve to) and `changed` — whether any file was written or
 * pruned this call. `changed` lets callers skip redundant work (e.g. re-saving
 * the parse cache) when a warm dir was already in sync. Shared by
 * {@link runDbt} (subprocess) and the resident engine's prepare so both
 * operate on an identical tree.
 */
/**
 * Inject `query-comment` with `job-label: true` into `dbt_project.yml` when
 * running against BigQuery and the project does not already define one.
 *
 * dbt-bigquery 1.12 attaches BigQuery job labels by parsing a JSON
 * `query-comment` when `job-label: true` is set. Reading the JSON from
 * `env_var('MAKO_DBT_BQ_LABELS', '{}')` keeps `dbt_project.yml` byte-identical
 * across runs (so warm-dir partial parsing stays warm) while tagging every
 * BigQuery job with per-run `mako_*` labels.
 */
export function injectBigQueryQueryComment(dbtProjectYml: string): string {
  if (/^\s*query-comment\s*:/m.test(dbtProjectYml)) {
    return dbtProjectYml;
  }
  const suffix =
    `\nquery-comment:\n` +
    `  comment: "{{ env_var('${DBT_BQ_LABELS_ENV}', '{}') }}"\n` +
    `  job-label: true\n`;
  return dbtProjectYml.endsWith("\n")
    ? `${dbtProjectYml}${suffix.slice(1)}`
    : `${dbtProjectYml}${suffix}`;
}

export async function materializeDbtProject(
  projectDir: string,
  params: {
    files: Array<{ path: string; content: string }>;
    profile: RenderedProfile;
    reconcile?: boolean;
  },
): Promise<{ keyfileEnv: Record<string, string>; changed: boolean }> {
  // Refuse to materialize a tree that cannot be a dbt project. Without this
  // guard an empty/broken snapshot (e.g. a branch whose committed base tree
  // is missing) would reconcile-delete dbt_project.yml and every model out of
  // a shared warm dir, and dbt would fail with the far more confusing
  // "No dbt_project.yml found at expected path <dir>/dbt_project.yml".
  if (!params.files.some(file => file.path === "dbt_project.yml")) {
    throw new Error(
      "dbt project snapshot has no dbt_project.yml — refusing to materialize " +
        "(the project's file tree is empty or not synced)",
    );
  }

  // Preserve list for reconciliation (profiles.yml + every snapshot file +
  // keyfiles get added below).
  const keep = new Set<string>(["profiles.yml"]);
  let changed = false;

  const injectBqLabels =
    params.profile.adapterPackage === "dbt-bigquery" &&
    Boolean(params.profile.runtimeEnv?.[DBT_BQ_LABELS_ENV]);

  for (const file of params.files) {
    const safePath = ensureSafeRelativePath(file.path);
    keep.add(safePath);
    const content =
      injectBqLabels && safePath === "dbt_project.yml"
        ? injectBigQueryQueryComment(file.content)
        : file.content;
    if (
      await writeFileIfChanged(
        join(projectDir, ...safePath.split("/")),
        content,
      )
    ) {
      changed = true;
    }
  }
  if (
    await writeFileIfChanged(
      join(projectDir, "profiles.yml"),
      params.profile.profilesYml,
    )
  ) {
    changed = true;
  }

  // Credential files (e.g. BigQuery service-account JSON) with restrictive
  // perms; their absolute paths are exported so env_var() keyfile refs resolve.
  const keyfileEnv: Record<string, string> = {};
  for (const keyfile of params.profile.keyfiles ?? []) {
    const safePath = ensureSafeRelativePath(keyfile.filename);
    keep.add(safePath);
    const absolute = join(projectDir, ...safePath.split("/"));
    if (await writeFileIfChanged(absolute, keyfile.content, 0o600)) {
      changed = true;
    }
    keyfileEnv[keyfile.envVar] = absolute;
  }

  if (params.reconcile && (await reconcileWarmDir(projectDir, keep))) {
    changed = true;
  }
  return { keyfileEnv, changed };
}

/**
 * Remove per-run result artifacts from a (warm) project dir's target/.
 * Warm dirs keep target/ across runs so partial parsing stays warm, but a
 * command that fails before writing its own run_results.json would otherwise
 * have the PREVIOUS run's file collected and misattributed to it (an errored
 * run "showing" passing node results). The parse cache and manifest stay.
 */
export async function pruneStaleRunArtifacts(
  projectDir: string,
): Promise<void> {
  for (const name of ["run_results.json", "sources.json", "catalog.json"]) {
    await rm(join(projectDir, "target", name), { force: true }).catch(() => {});
  }
}

/**
 * Seed artifact-store caches into a cold project dir so the resident engine's
 * first parse is incremental (partial-parse manifest) and package-aware
 * (dbt_packages/ present, so `dbt parse` resolves package macros without a
 * `dbt deps` install). No-op when the dir already has fresher on-disk state.
 */
export async function seedDbtCaches(
  projectDir: string,
  caches: { partialParse?: Buffer; packagesArchive?: Buffer },
): Promise<void> {
  if (caches.partialParse) {
    const pp = join(projectDir, "target", "partial_parse.msgpack");
    if (!(await pathExists(pp))) {
      await mkdir(join(projectDir, "target"), { recursive: true });
      await writeFile(pp, caches.partialParse).catch(() => {});
    }
  }
  if (
    caches.packagesArchive &&
    !(await pathExists(join(projectDir, "dbt_packages")))
  ) {
    await extractArchive(caches.packagesArchive, projectDir).catch(() => {});
  }
}

/**
 * Materialize project files + profiles.yml into a temp dir, run each
 * pre-validated command in order (stopping at the first failure), collect
 * target/ artifacts, and always clean up the temp dir.
 */
export async function runDbt(request: DbtRunRequest): Promise<DbtRunResult> {
  // A caller-provided warm dir is reused across runs (caller owns its
  // lifecycle); otherwise use a throwaway temp dir we clean up on exit.
  const ownsDir = !request.workingDir;
  const projectDir =
    request.workingDir ?? (await mkdtemp(join(tmpdir(), "mako-dbt-")));
  const commandResults: DbtCommandResult[] = [];
  const artifacts: DbtRunResult["artifacts"] = {};

  try {
    // Sync project files + profiles.yml + keyfiles into the dir (write-if-
    // changed + delete reconciliation for warm dirs). Shared with the resident
    // engine's prepare so both see an identical on-disk tree.
    const { keyfileEnv, changed: projectChanged } = await materializeDbtProject(
      projectDir,
      {
        files: request.files,
        profile: request.profile,
        reconcile: !ownsDir,
      },
    );

    // Warm dirs: drop the previous run's result artifacts so a command that
    // fails early can never have stale run_results/sources/catalog collected
    // and misattributed to it. `retry` is the exception — it resumes FROM the
    // prior run_results (re-seeded via restoreTarget below).
    const isRetryRun = request.commands.some(
      command => command.subcommand === "retry",
    );
    if (!ownsDir && !isRetryRun) {
      await pruneStaleRunArtifacts(projectDir);
    }

    // Seed prior artifacts into target/ for `dbt retry` (run_results.json is
    // what dbt reads to resume at the failed/skipped nodes).
    if (request.restoreTarget) {
      const targetDir = join(projectDir, "target");
      await mkdir(targetDir, { recursive: true });
      if (request.restoreTarget.runResults) {
        await writeFile(
          join(targetDir, "run_results.json"),
          request.restoreTarget.runResults,
        );
      }
      if (request.restoreTarget.manifest) {
        await writeFile(
          join(targetDir, "manifest.json"),
          request.restoreTarget.manifest,
        );
      }
    }

    // Slim CI: stage the prod manifest in a state dir for `--defer --state`.
    let stateDir: string | undefined;
    if (request.deferState) {
      stateDir = join(projectDir, "state");
      await mkdir(stateDir, { recursive: true });
      await writeFile(join(stateDir, "manifest.json"), request.deferState);
    }

    // Warm dbt's parser: seed the previous run's partial-parse manifest so
    // only changed files are re-parsed. dbt self-invalidates on checksum /
    // config mismatch, so a stale buffer just triggers a full parse. In a warm
    // dir the on-disk manifest is fresher than any seed, so only seed when the
    // dir is cold (no existing manifest).
    if (request.seedPartialParse) {
      const partialParsePath = join(
        projectDir,
        "target",
        "partial_parse.msgpack",
      );
      if (!(await pathExists(partialParsePath))) {
        await mkdir(join(projectDir, "target"), { recursive: true });
        await writeFile(partialParsePath, request.seedPartialParse).catch(
          () => {},
        );
      }
    }

    const resolved = resolveDbtBin(
      request.profile.adapterPackage,
      request.dbtVersion,
    );

    const childEnv: Record<string, string> = {
      // SECURITY: allowlisted base env only — never spread process.env, or
      // dbt's env_var() would expose server secrets. See buildDbtBaseEnv.
      ...buildDbtBaseEnv(),
      ...request.profile.secretEnv,
      ...request.profile.runtimeEnv,
      ...keyfileEnv,
      DBT_SEND_ANONYMOUS_USAGE_STATS: "false",
      HOME: projectDir,
      // HOME points at the (warm or throwaway) project dir to isolate dbt's
      // profile and config, but that also relocates uv's cache for the `uvx`
      // dev path (resolveDbtBin) into that dir — forcing a full dbt-core +
      // adapter re-download (~20s and ~1GB) on every parse/compile/show/build
      // when the dir is throwaway. Pin uv's cache to a stable shared location
      // so the first command warms it and the rest reuse it (~2s). Respect an
      // operator-provided UV_CACHE_DIR if set. No effect in production, which
      // runs a baked venv via DBT_VENV_BIN rather than uvx.
      UV_CACHE_DIR:
        process.env.UV_CACHE_DIR ?? join(tmpdir(), "mako-dbt-uv-cache"),
    };

    // Install packages first when declared. The executor runs one runDbt per
    // command, each in its own temp dir, so deps must be (re)installed here
    // before any command that depends on package macros can compile — unless
    // we can restore a cached dbt_packages/ tree and skip the network install.
    if (projectHasPackages(request.files)) {
      const packagesMarker = join(projectDir, ".mako_packages_hash");

      // Warm dir already has a matching dbt_packages/ tree → skip deps with no
      // network call and no extract.
      let warmFresh = false;
      if (!ownsDir && request.packagesHash) {
        const markerHash = await readFile(packagesMarker, "utf8")
          .then(value => value.trim())
          .catch(() => undefined);
        warmFresh =
          markerHash === request.packagesHash &&
          (await pathExists(join(projectDir, "dbt_packages")));
      }

      let packagesSeeded = false;
      if (!warmFresh && request.seedPackagesArchive) {
        try {
          await extractArchive(request.seedPackagesArchive, projectDir);
          packagesSeeded = true;
        } catch (error) {
          logger.warn("Failed to seed dbt_packages cache; running dbt deps", {
            error: String(error),
          });
        }
      }

      const skipDeps =
        warmFresh || (request.skipDeps === true && packagesSeeded);
      if (!skipDeps) {
        const depsLogLines: DbtLogLine[] = [];
        const onDepsLog = (line: DbtLogLine) => {
          depsLogLines.push(line);
          request.onLog?.(line);
        };
        onDepsLog({ ts: new Date(), level: "info", line: "$ dbt deps" });
        const depsExit = await execDbtCommand({
          bin: resolved.bin,
          args: [
            ...resolved.prefixArgs,
            "deps",
            "--profiles-dir",
            projectDir,
            "--project-dir",
            projectDir,
            "--log-format",
            "json",
            "--no-use-colors",
          ],
          cwd: projectDir,
          env: childEnv,
          timeoutMs: request.commandTimeoutMs ?? 9 * 60 * 1000,
          signal: request.signal,
          onLog: onDepsLog,
        });
        if (depsExit !== 0) {
          commandResults.push({
            command: "deps",
            exitCode: depsExit,
            logLines: depsLogLines,
            runResults: undefined,
          });
          return { success: false, commandResults, artifacts, projectChanged };
        }
        // Freshly installed — archive so the next run can skip the install.
        artifacts.packagesArchive = await archiveEntries(projectDir, [
          "dbt_packages",
          "package-lock.yml",
        ]);
        // Warm dir: record the hash so subsequent runs skip deps entirely.
        if (!ownsDir && request.packagesHash) {
          await writeFile(packagesMarker, request.packagesHash).catch(() => {});
        }
      }
    }

    let success = true;
    for (const command of request.commands) {
      if (request.signal?.aborted) {
        success = false;
        break;
      }

      const logLines: DbtLogLine[] = [];
      const onLog = (line: DbtLogLine) => {
        logLines.push(line);
        request.onLog?.(line);
      };

      // --defer/--state and environment --vars injection (pure + unit-tested).
      const extraArgs = buildExtraDbtArgs({
        subcommand: command.subcommand,
        argv: command.argv,
        stateDir,
        vars: request.vars,
      });

      const args = [
        ...resolved.prefixArgs,
        ...command.argv,
        ...extraArgs,
        "--profiles-dir",
        projectDir,
        "--project-dir",
        projectDir,
        "--profile",
        "mako",
        "--log-format",
        "json",
        "--no-use-colors",
      ];

      logger.info("Executing dbt command", {
        subcommand: command.subcommand,
        projectDir: projectDir.split(sep).pop(),
      });

      const exitCode = await execDbtCommand({
        bin: resolved.bin,
        args,
        cwd: projectDir,
        env: childEnv,
        timeoutMs: request.commandTimeoutMs ?? 9 * 60 * 1000,
        signal: request.signal,
        onLog,
      });

      let runResults: RunResultsArtifact | undefined;
      const runResultsRaw = await readArtifact(projectDir, "run_results.json");
      if (runResultsRaw) {
        try {
          runResults = JSON.parse(
            runResultsRaw.toString("utf8"),
          ) as RunResultsArtifact;
        } catch {
          // corrupt artifact — ignore
        }
      }

      commandResults.push({
        command: command.argv.join(" "),
        exitCode,
        logLines,
        runResults,
      });

      if (exitCode !== 0) {
        success = false;
        break;
      }
    }

    artifacts.manifest = await readArtifact(projectDir, "manifest.json");
    artifacts.semanticManifest = await readArtifact(
      projectDir,
      "semantic_manifest.json",
    );
    artifacts.runResults = await readArtifact(projectDir, "run_results.json");
    artifacts.catalog = await readArtifact(projectDir, "catalog.json");
    artifacts.sources = await readArtifact(projectDir, "sources.json");
    artifacts.partialParse = await readArtifact(
      projectDir,
      "partial_parse.msgpack",
    );

    return { success, commandResults, artifacts, projectChanged };
  } finally {
    // Only delete throwaway dirs. Warm dirs are owned by the caller and reused.
    if (ownsDir) {
      await rm(projectDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** Subcommands that support --defer/--state and accept node selection. */
const STATE_AWARE_SUBCOMMANDS = new Set([
  "run",
  "build",
  "test",
  "compile",
  "seed",
  "snapshot",
]);

/**
 * Build the defer/state + environment --vars argv segment injected between the
 * user command and the fixed --profiles-dir/--project-dir flags. Pure so the
 * injection rules can be unit-tested without spawning dbt:
 *
 *  - --defer/--state only for state-aware subcommands when a stateDir exists;
 *  - --vars only when the environment defines vars, the subcommand isn't
 *    `retry` (which replays prior argv), and the command didn't already pass
 *    its own --vars.
 */
export function buildExtraDbtArgs(opts: {
  subcommand: string;
  argv: string[];
  stateDir?: string | null;
  vars?: Record<string, unknown>;
}): string[] {
  const { subcommand, argv, stateDir, vars } = opts;
  const deferArgs =
    stateDir && STATE_AWARE_SUBCOMMANDS.has(subcommand)
      ? ["--defer", "--state", stateDir]
      : [];
  const varsArgs =
    vars &&
    Object.keys(vars).length > 0 &&
    subcommand !== "retry" &&
    !argv.includes("--vars")
      ? ["--vars", JSON.stringify(vars)]
      : [];
  return [...deferArgs, ...varsArgs];
}

/** Map a run_results.json artifact to the dbt_runs.stepResults shape. */
export function parseStepResults(
  runResults: RunResultsArtifact | undefined,
): Array<{
  uniqueId: string;
  name: string;
  resourceType: string;
  status: string;
  executionTimeMs: number;
  rowsAffected?: number;
  message?: string;
}> {
  if (!runResults?.results) return [];
  return runResults.results.map(result => {
    // unique_id format: "model.project_name.model_name" / "test.project.x.hash"
    const parts = result.unique_id.split(".");
    return {
      uniqueId: result.unique_id,
      name: parts[parts.length - 1] ?? result.unique_id,
      resourceType: parts[0] ?? "model",
      status: result.status,
      executionTimeMs: Math.round((result.execution_time ?? 0) * 1000),
      rowsAffected: result.adapter_response?.rows_affected,
      message: result.message ?? undefined,
    };
  });
}

interface SourceFreshnessResult {
  unique_id: string;
  status: string;
  max_loaded_at?: string;
  snapshotted_at?: string;
  max_loaded_at_time_ago_in_s?: number;
  execution_time?: number;
}

/**
 * Map a sources.json (`dbt source freshness`) artifact to the stepResults
 * shape so source freshness surfaces in the same run-detail table as models.
 */
export function parseSourceFreshness(sources: Buffer | undefined): Array<{
  uniqueId: string;
  name: string;
  resourceType: string;
  status: string;
  executionTimeMs: number;
  message?: string;
}> {
  if (!sources) return [];
  let parsed: { results?: SourceFreshnessResult[] };
  try {
    parsed = JSON.parse(sources.toString("utf8")) as {
      results?: SourceFreshnessResult[];
    };
  } catch {
    return [];
  }
  if (!parsed.results) return [];
  return parsed.results.map(result => {
    const parts = result.unique_id.split(".");
    const ageSeconds = result.max_loaded_at_time_ago_in_s;
    const ageLabel =
      typeof ageSeconds === "number"
        ? `loaded ${Math.round(ageSeconds / 60)}m ago`
        : undefined;
    return {
      uniqueId: result.unique_id,
      name: parts.slice(2).join(".") || result.unique_id,
      resourceType: "source",
      status: result.status,
      executionTimeMs: Math.round((result.execution_time ?? 0) * 1000),
      message: ageLabel,
    };
  });
}
