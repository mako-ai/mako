import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardPnpmExecCommand } from "../../apps/pnpm-exec-guard";

// Non-pnpm commands pass through byte-for-byte untouched.
for (const cmd of [
  "git status --short",
  "ls -la",
  "npm run build",
  "echo pnpmfile",
]) {
  assert.equal(guardPnpmExecCommand(cmd), cmd);
}

// Real bash execution tests with a fake `pnpm` binary on PATH.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mako-pnpm-guard-"));
try {
  const binDir = path.join(tmp, "bin");
  const appA = path.join(tmp, "apps", "a");
  const appB = path.join(tmp, "apps", "b");
  const callsLog = path.join(tmp, "calls.log");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(appA, "node_modules"), { recursive: true });
  fs.mkdirSync(path.join(appB, "node_modules"), { recursive: true });

  fs.writeFileSync(
    path.join(appA, "pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\n",
  );
  fs.writeFileSync(
    path.join(appA, "node_modules/.modules.yaml"),
    '  "storeDir": "/home/mako/.local/share/pnpm/store/v10",\n',
  );
  fs.writeFileSync(
    path.join(appB, "node_modules/.modules.yaml"),
    '  "storeDir": "/home/mako/.local/share/pnpm/store/v10",\n',
  );

  // Fake pnpm records "$PWD|$*" to callsLog; fails on install if FAIL_HEAL=1.
  const fakePnpm = path.join(binDir, "pnpm");
  fs.writeFileSync(
    fakePnpm,
    `#!/usr/bin/env bash
echo "$PWD|$*" >> "${callsLog}"
if [ "$1" = "install" ] && [ "\${FAIL_HEAL:-0}" = "1" ]; then
  echo "ERR_REGISTRY_DOWN" >&2
  exit 7
fi
if [ "$1" = "install" ]; then
  printf '  "storeDir": "%s/v10",\\n' "$npm_config_store_dir" > node_modules/.modules.yaml
fi
exit 0
`,
    { mode: 0o755 },
  );

  const baseEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    npm_config_store_dir: "/workspace/.pnpm-store",
  };

  // 1. `cat pnpm-lock.yaml` never invokes `pnpm()` -> 0 heals, 0 pnpm calls.
  fs.writeFileSync(callsLog, "");
  const catRes = spawnSync(
    "bash",
    ["-c", guardPnpmExecCommand("cat pnpm-lock.yaml")],
    {
      cwd: appA,
      env: baseEnv,
      encoding: "utf8",
    },
  );
  assert.equal(catRes.status, 0);
  assert.equal(fs.readFileSync(callsLog, "utf8").trim(), "");

  // 2. `cd ../b && pnpm add ms` heals in `apps/b` ($PWD) then runs `pnpm add ms`.
  fs.writeFileSync(callsLog, "");
  const cdRes = spawnSync(
    "bash",
    ["-c", guardPnpmExecCommand("cd ../b && pnpm add ms")],
    {
      cwd: appA,
      env: baseEnv,
      encoding: "utf8",
    },
  );
  assert.equal(cdRes.status, 0);
  const cdCalls = fs.readFileSync(callsLog, "utf8").trim().split("\n");
  assert.equal(cdCalls.length, 2);
  assert.equal(
    cdCalls[0],
    `${appB}|install --no-frozen-lockfile --config.confirmModulesPurge=false`,
  );
  assert.equal(cdCalls[1], `${appB}|add ms`);

  // 3. Second `pnpm add` in healed `apps/b` skips heal (only 1 pnpm call).
  fs.writeFileSync(callsLog, "");
  const warmRes = spawnSync(
    "bash",
    ["-c", guardPnpmExecCommand("pnpm add lodash")],
    {
      cwd: appB,
      env: baseEnv,
      encoding: "utf8",
    },
  );
  assert.equal(warmRes.status, 0);
  assert.deepEqual(fs.readFileSync(callsLog, "utf8").trim().split("\n"), [
    `${appB}|add lodash`,
  ]);

  // 4. Failed heal surfaces stderr + exit code 7 and does NOT run `pnpm add`.
  fs.writeFileSync(callsLog, "");
  const failRes = spawnSync(
    "bash",
    ["-c", guardPnpmExecCommand("pnpm add ms")],
    {
      cwd: appA,
      env: { ...baseEnv, FAIL_HEAL: "1" },
      encoding: "utf8",
    },
  );
  assert.equal(failRes.status, 7);
  assert.match(failRes.stderr, /ERR_REGISTRY_DOWN/);
  assert.match(failRes.stderr, /mako: pnpm store heal failed \(exit 7\)/);
  assert.deepEqual(fs.readFileSync(callsLog, "utf8").trim().split("\n"), [
    `${appA}|install --no-frozen-lockfile --config.confirmModulesPurge=false`,
  ]);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.info("files-pnpm-guard: ok");
