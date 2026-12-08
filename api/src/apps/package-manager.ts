/**
 * Which package manager installs an app, decided by the app itself.
 *
 * Every app folder is its own npm-style project, and the lockfile it commits
 * says how it was resolved. Installing a `pnpm-lock.yaml` app with npm ignores
 * that lockfile (and writes a second, competing `package-lock.json`), so the
 * install command is chosen per app, in the sandbox, from what the folder
 * holds:
 *
 *   1. `pnpm-lock.yaml`                    → pnpm
 *   2. `"packageManager": "pnpm@…"`        → pnpm (a new app before its first
 *                                            install has no lockfile yet)
 *   3. anything else (`package-lock.json`,
 *      no lockfile at all)                 → npm, exactly as before
 *
 * pnpm wins when both lockfiles exist: an agent's habitual `npm install` in a
 * pnpm app leaves a stray `package-lock.json`, and that must not flip the app
 * back to npm.
 *
 * Why pnpm is preferred for new apps: one content-addressed store per box,
 * hard-linked into every app's `node_modules`, instead of a full copy of vite,
 * react and typescript per app — the publish box builds every app in the
 * workspace and filled its disk with exactly those copies.
 *
 * Both commands are shell, evaluated inside the app's folder in the sandbox:
 * the API host has no checkout to look at.
 */

/**
 * The pnpm the sandbox image installs, and the version new apps pin in
 * `packageManager` (corepack wants an exact version there).
 */
export const PNPM_VERSION = "10.33.3";

/** Shell test that succeeds when the app in the cwd is a pnpm app. */
export const IS_PNPM_APP = `{ [ -f pnpm-lock.yaml ] || grep -Eq '"packageManager"[[:space:]]*:[[:space:]]*"pnpm@' package.json 2>/dev/null; }`;

/**
 * pnpm, or a pinned one through npx where the box has none (a self-hosted
 * local sandbox). The E2B template installs pnpm globally.
 */
const PNPM = `$(command -v pnpm >/dev/null 2>&1 && echo pnpm || echo "npx --yes pnpm@${PNPM_VERSION}")`;

/**
 * The install command for the app in the cwd.
 *
 * `verbose` streams progress for a client tailing the log: npm is near-silent
 * when its stdout is a pipe without `--loglevel=http`, and
 * `--foreground-scripts` shows lifecycle-script output. pnpm's
 * `append-only` reporter is the pipe-friendly equivalent.
 *
 * pnpm flags:
 * - `--no-frozen-lockfile`: match `npm install`, which reconciles a lockfile
 *   that is behind package.json instead of failing (pnpm turns frozen on by
 *   itself when it detects CI).
 * - `--config.confirmModulesPurge=false`: a `node_modules` that npm built is
 *   replaced without the interactive prompt, which has no TTY to answer it.
 */
export function installCommand(options: { verbose?: boolean } = {}): string {
  const npm = options.verbose
    ? "npm install --no-audit --no-fund --loglevel=http --foreground-scripts"
    : "npm install --no-audit --no-fund";
  const pnpm =
    `${PNPM} install --no-frozen-lockfile --config.confirmModulesPurge=false` +
    (options.verbose ? " --reporter=append-only" : "");
  return `if ${IS_PNPM_APP}; then ${pnpm}; else ${npm}; fi`;
}

/** Shell test that succeeds when the app in the cwd depends on a `@makoai/*` package. */
export const DEPENDS_ON_MAKO_PACKAGES = `grep -q '"@makoai/' package.json 2>/dev/null`;

/**
 * Move the app's `@makoai/*` dependencies to the newest release INSIDE the
 * range its package.json declares (`^2.7.0` → newest 2.x), after the install.
 *
 * Why: every app commits a lockfile, and a lockfile freezes a caret range at
 * whatever version it first resolved — 83 apps sat on SDK 2.4.0 while 2.6 was
 * out. Our own packages follow semver, so floating them inside the declared
 * range is what lets SDK fixes and the house style reach apps without a
 * per-app bump commit or a vendored copy. Third-party dependencies stay
 * exactly as locked.
 *
 * Best effort: a registry hiccup must not fail a deploy, so a failed update
 * is logged and the build uses the versions the install put there. The
 * box's lockfile change is never committed back.
 */
export function updateMakoPackagesCommand(): string {
  const names = `$(node -p "const p=require('./package.json');Object.keys({...p.dependencies,...p.devDependencies}).filter(n=>n.startsWith('@makoai/')).join(' ')")`;
  const pnpm = `${PNPM} update '@makoai/*' --config.confirmModulesPurge=false --reporter=append-only`;
  const npm = `npm update --no-audit --no-fund ${names}`;
  return (
    `if ${DEPENDS_ON_MAKO_PACKAGES}; then ` +
    `{ if ${IS_PNPM_APP}; then ${pnpm}; else ${npm}; fi; } || ` +
    `echo "mako: could not update @makoai packages; building with the installed versions"; fi`
  );
}

/**
 * Deterministic SHA-256 over `package.json`, `pnpm-lock.yaml`, and
 * `package-lock.json` (encoding both file presence and exact content).
 *
 * Uses `node` (always present in the sandbox) so it is identical on Linux and
 * macOS without relying on `sha256sum` vs `shasum`.
 */
export const INSTALL_MANIFEST_HASH_CMD = `node -e 'const fs=require("fs"),c=require("crypto"),h=c.createHash("sha256");for(const f of ["package.json","pnpm-lock.yaml","package-lock.json"]){h.update(f+"\\0");if(fs.existsSync(f))h.update(fs.readFileSync(f));h.update("\\0");}process.stdout.write(h.digest("hex"))'`;

/**
 * Shell test that succeeds when `node_modules` is still current: our stamp
 * (written only after a successful install) holds the SHA-256 of the committed
 * `package.json` + lockfile.
 *
 * Content-hashed rather than mtime-based (`-nt`): `updateMakoPackagesCommand`
 * floats `@makoai/*` in the box and `checkoutInBox` (`git reset --hard`) later
 * restores the committed files with a fresh mtime — mtime checks missed warm
 * caches on every repeat publish, while content hashes survive both and still
 * reinstall on any dependency or lockfile change (or legacy 0-byte stamp).
 */
export const INSTALL_IS_FRESH =
  `{ [ -s node_modules/.mako-installed ] && ` +
  `[ "$(cat node_modules/.mako-installed)" = "$(${INSTALL_MANIFEST_HASH_CMD})" ]; }`;

/**
 * Install dependencies only when `INSTALL_IS_FRESH` fails, capturing the
 * manifest hash BEFORE running the package manager so lockfile mutations
 * during `--no-frozen-lockfile` or subsequent `@makoai/*` updates do not
 * invalidate the committed-state stamp on the next publish.
 */
export function ensureInstalledCommand(
  options: { verbose?: boolean } = {},
): string {
  return `( ${INSTALL_IS_FRESH} || ( _mako_h="$(${INSTALL_MANIFEST_HASH_CMD})" && rm -rf node_modules && ${installCommand(options)} && printf '%s' "$_mako_h" > node_modules/.mako-installed ) )`;
}

/**
 * Shell test that succeeds when an existing `node_modules` does NOT conflict
 * with the active pnpm store path (`$npm_config_store_dir`).
 *
 * When a sandbox image changes the pnpm store path (e.g. from the ephemeral
 * `/home/mako/.local/share/pnpm/store` to `/workspace/.pnpm-store`), pnpm 10
 * exits 1 with `ERR_PNPM_UNEXPECTED_STORE` on `pnpm add`/`pnpm update` and
 * `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY` on a plain no-TTY `pnpm install`.
 * Checking this on dev boot lets `installCommand()` (which passes
 * `--config.confirmModulesPurge=false`) heal the folder once automatically.
 * Handles unquoted, single-quoted, and double-quoted `storeDir` lines.
 */
export const PNPM_STORE_MATCHES =
  `{ [ ! -f node_modules/.modules.yaml ] || [ -z "\${npm_config_store_dir:-}" ] || ` +
  `grep -m1 'storeDir' node_modules/.modules.yaml | grep -Fq "\${npm_config_store_dir}"; }`;
