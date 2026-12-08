import assert from "node:assert/strict";
import { PNPM_STORE_MATCHES, installCommand } from "../../apps/package-manager";
import { guardPnpmExecCommand } from "./files";

// Non-pnpm commands pass through byte-for-byte untouched.
for (const cmd of [
  "git status --short",
  "ls -la",
  "npm run build",
  "echo pnpmfile",
]) {
  assert.equal(guardPnpmExecCommand(cmd), cmd);
}

// Commands invoking pnpm prepend the store-mismatch heal and surface stderr +
// exit code if the heal fails instead of swallowing errors.
for (const cmd of [
  "pnpm add ms",
  "pnpm update '@makoai/*'",
  "pnpm install",
  "# install a package\npnpm add lodash",
]) {
  const guarded = guardPnpmExecCommand(cmd);
  assert.ok(
    guarded.startsWith(
      `( ${PNPM_STORE_MATCHES} || { ${installCommand()} >/dev/null || { _rc=$?; echo "mako: pnpm store heal failed (exit $_rc)" >&2; exit "$_rc"; }; } ) && {\n`,
    ),
  );
  assert.ok(guarded.endsWith(`\n${cmd}\n}`));
  assert.ok(!guarded.includes(") >/dev/null 2>&1"));
}

console.info("files-pnpm-guard: ok");
