import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openInBrowser, resolveBrowserCommands } from "./browser.js";

test("resolveBrowserCommands honors $BROWSER first on every platform", () => {
  const url = "https://app.mako.ai/oauth/authorize?state=abc";
  assert.deepEqual(
    resolveBrowserCommands(url, {
      env: { BROWSER: "mac-open" },
      platform: "linux",
    }),
    [["mac-open", [url]]],
  );
  assert.deepEqual(
    resolveBrowserCommands(url, {
      env: { BROWSER: "open -a Chrome" },
      platform: "darwin",
    }),
    [["open", ["-a", "Chrome", url]]],
  );
  assert.deepEqual(
    resolveBrowserCommands(url, {
      env: { BROWSER: "missing-browser:my-open --url=%s" },
      platform: "linux",
    }),
    [
      ["missing-browser", [url]],
      ["my-open", [`--url=${url}`]],
    ],
  );
  assert.deepEqual(
    resolveBrowserCommands(url, {
      env: { BROWSER: '"C:\\Program Files\\browser.exe"' },
      platform: "win32",
    }),
    [["C:\\Program Files\\browser.exe", [url]]],
  );
});

test("resolveBrowserCommands falls back to platform opener when $BROWSER is unset", () => {
  const url = "https://app.mako.ai/oauth/authorize?state=xyz";
  assert.deepEqual(
    resolveBrowserCommands(url, { env: {}, platform: "darwin" }),
    [["open", [url]]],
  );
  assert.deepEqual(
    resolveBrowserCommands(url, { env: {}, platform: "win32" }),
    [["cmd", ["/c", "start", "", url]]],
  );
  assert.deepEqual(
    resolveBrowserCommands(url, { env: { BROWSER: "   " }, platform: "linux" }),
    [["xdg-open", [url]]],
  );
});

test("openInBrowser records URL via $BROWSER script and returns true", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mako-browser-ok-"));
  const out = path.join(dir, "recorded.txt");
  const script = path.join(dir, "opener.sh");
  const url = "https://app.mako.ai/oauth/authorize?state=ok123";
  try {
    await fs.writeFile(
      script,
      `#!/bin/sh\nprintf '%s' "$1" > ${JSON.stringify(out)}\nexit 0\n`,
      { mode: 0o755 },
    );
    const opened = await openInBrowser(url, {
      env: { BROWSER: script },
      settleMs: 300,
    });
    assert.equal(opened, true);
    assert.equal(await fs.readFile(out, "utf8"), url);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("openInBrowser returns false on spawn error or non-zero exit within settleMs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mako-browser-fail-"));
  const failScript = path.join(dir, "fail.sh");
  const url = "https://app.mako.ai/oauth/authorize?state=fail123";
  try {
    await fs.writeFile(failScript, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    assert.equal(
      await openInBrowser(url, {
        env: { BROWSER: path.join(dir, "does-not-exist") },
        settleMs: 300,
      }),
      false,
    );
    assert.equal(
      await openInBrowser(url, {
        env: { BROWSER: failScript },
        settleMs: 300,
      }),
      false,
    );
    // Fallback list: first fails, second succeeds
    const okScript = path.join(dir, "ok.sh");
    await fs.writeFile(okScript, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    assert.equal(
      await openInBrowser(url, {
        env: { BROWSER: `${failScript}:${okScript}` },
        settleMs: 300,
      }),
      true,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
