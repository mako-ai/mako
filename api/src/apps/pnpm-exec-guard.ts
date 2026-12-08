import { PNPM_STORE_MATCHES, installCommand } from "./package-manager";

/** Max seconds a guarded pnpm heal waits for another heal on the same app. */
export const PNPM_HEAL_LOCK_WAIT_S = 60;

/**
 * Per-app exclusive `flock` snippet keyed on `$PWD` (`cksum` of physical path),
 * bounded by `waitSeconds` so a stuck holder never blocks for 120-300 s.
 */
function perAppHealLock(waitSeconds = PNPM_HEAL_LOCK_WAIT_S): string {
  const secs = Math.max(1, Math.floor(waitSeconds));
  return (
    `_mako_lock="/tmp/mako-pnpm-heal-$(pwd -P | cksum | awk '{print $1}').lock"; ` +
    `if command -v flock >/dev/null 2>&1; then exec 8>"$_mako_lock" && ` +
    `{ flock -w ${secs} -x 8 || { echo "mako: timed out waiting ${secs}s for pnpm heal lock" >&2; exit 1; }; }; fi`
  );
}

/**
 * Shell command used by dev-server boot (`startDevPreview`) to install missing
 * `node_modules` or heal a mismatched pnpm `storeDir` under a bounded per-app
 * `flock`.
 */
export function ensureDevDepsShell(
  waitSeconds = PNPM_HEAL_LOCK_WAIT_S,
): string {
  return `( ${perAppHealLock(waitSeconds)}; ( [ -d node_modules ] && ${PNPM_STORE_MATCHES} ) || ${installCommand()} )`;
}

/** Matches `pnpm` invoked as a shell command (skips filenames like `pnpm-lock.yaml`). */
const PNPM_COMMAND_RE = /(?:^|[\s;&|(`])pnpm(?=$|[\s;&|)])/;

/**
 * Wrap sandbox shell commands that invoke `pnpm` with a `pnpm()` shell function
 * that heals a mismatched `node_modules/.modules.yaml` `storeDir` in `$PWD`
 * under the same bounded per-app `flock` as `ensureDevDepsShell()` before
 * invoking the real `pnpm` binary.
 */
export function guardPnpmExecCommand(
  command: string,
  waitSeconds = PNPM_HEAL_LOCK_WAIT_S,
): string {
  if (!PNPM_COMMAND_RE.test(command)) return command;
  return (
    `pnpm() { ( ${PNPM_STORE_MATCHES} || { ${perAppHealLock(waitSeconds)}; ${PNPM_STORE_MATCHES} || { command pnpm install --no-frozen-lockfile --config.confirmModulesPurge=false >/dev/null || ` +
    `{ _rc=$?; echo "mako: pnpm store heal failed (exit $_rc)" >&2; exit "$_rc"; }; }; } ) && command pnpm "$@"; }\n` +
    command
  );
}
