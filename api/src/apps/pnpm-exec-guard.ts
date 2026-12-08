import { PNPM_STORE_MATCHES, installCommand } from "./package-manager";

/**
 * Per-app exclusive `flock` snippet keyed on `$PWD` (`cksum` of physical path).
 * Serializes concurrent dev-boot and `app_bash` heals on the same app folder
 * while allowing different apps to heal in parallel.
 */
const PER_APP_HEAL_LOCK =
  `_mako_lock="/tmp/mako-pnpm-heal-$(pwd -P | cksum | awk '{print $1}').lock"; ` +
  `if command -v flock >/dev/null 2>&1; then exec 8>"$_mako_lock" && flock -x 8; fi`;

/**
 * Shell command used by dev-server boot (`startDevPreview`) to install missing
 * `node_modules` or heal a mismatched pnpm `storeDir` under a per-app `flock`.
 */
export function ensureDevDepsShell(): string {
  return `( ${PER_APP_HEAL_LOCK}; ( [ -d node_modules ] && ${PNPM_STORE_MATCHES} ) || ${installCommand()} )`;
}

/** Matches `pnpm` invoked as a shell command (skips filenames like `pnpm-lock.yaml`). */
const PNPM_COMMAND_RE = /(?:^|[\s;&|(`])pnpm(?=$|[\s;&|)])/;

/**
 * Wrap sandbox shell commands that invoke `pnpm` with a `pnpm()` shell function
 * that heals a mismatched `node_modules/.modules.yaml` `storeDir` in `$PWD`
 * under the same per-app `flock` as `ensureDevDepsShell()` before invoking the
 * real `pnpm` binary.
 *
 * - Skips commands that never invoke `pnpm` as a command (e.g. `cat pnpm-lock.yaml`).
 * - Evaluates `PNPM_STORE_MATCHES` in `$PWD` at invocation time, so commands
 *   like `cd ../other-app && pnpm add ms` heal `../other-app/node_modules`.
 * - Double-checks `PNPM_STORE_MATCHES` inside the per-app `flock` so concurrent
 *   heals on the same tree run `pnpm install` at most once.
 * - If the heal fails, stderr stays visible, a diagnostic line is written to
 *   stderr, and the heal's non-zero exit code stops `command pnpm "$@"`.
 */
export function guardPnpmExecCommand(command: string): string {
  if (!PNPM_COMMAND_RE.test(command)) return command;
  return (
    `pnpm() { ( ${PNPM_STORE_MATCHES} || { ${PER_APP_HEAL_LOCK}; ${PNPM_STORE_MATCHES} || { command pnpm install --no-frozen-lockfile --config.confirmModulesPurge=false >/dev/null || ` +
    `{ _rc=$?; echo "mako: pnpm store heal failed (exit $_rc)" >&2; exit "$_rc"; }; }; } ) && command pnpm "$@"; }\n` +
    command
  );
}
