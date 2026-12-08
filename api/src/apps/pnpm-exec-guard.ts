import { PNPM_STORE_MATCHES } from "./package-manager";

/**
 * Wrap sandbox shell commands that reference `pnpm` with a `pnpm()` shell
 * function that heals a mismatched `node_modules/.modules.yaml` `storeDir`
 * in `$PWD` before invoking the real `pnpm` binary.
 *
 * Why a shell function instead of a pre-command:
 * - Only runs when `pnpm` is actually invoked as a command (`cat pnpm-lock.yaml`
 *   defines the function and never calls it -> 0 reinstalls).
 * - Evaluates `PNPM_STORE_MATCHES` in `$PWD` at invocation time, so commands
 *   like `cd ../other-app && pnpm add ms` heal `../other-app/node_modules`.
 * - If the heal fails, stderr stays visible, a diagnostic line is written to
 *   stderr, and the heal's non-zero exit code stops `command pnpm "$@"`.
 */
export function guardPnpmExecCommand(command: string): string {
  if (!/\bpnpm\b/.test(command)) return command;
  return (
    `pnpm() { ( ${PNPM_STORE_MATCHES} || { command pnpm install --no-frozen-lockfile --config.confirmModulesPurge=false >/dev/null || ` +
    `{ _rc=$?; echo "mako: pnpm store heal failed (exit $_rc)" >&2; exit "$_rc"; }; } ) && command pnpm "$@"; }\n` +
    command
  );
}
