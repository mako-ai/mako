import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildCheckoutInBoxCommand, parseCheckoutTimings } from "./branches";

describe("parseCheckoutTimings", () => {
  it("parses fetchMs, resetMs, cleanMs, duMs, repoBytes, commitsFetched from stdout", () => {
    const out =
      "some git notice\n__MAKO_CHECKOUT_TIMINGS__ 1240 830 1920 14 148201920 3\n";
    expect(parseCheckoutTimings(out, 412)).toEqual({
      ensureBoxMs: 412,
      fetchMs: 1240,
      resetMs: 830,
      cleanMs: 1920,
      duMs: 14,
      repoBytes: 148201920,
      commitsFetched: 3,
    });
  });

  it("returns undefined when marker is missing or malformed", () => {
    expect(parseCheckoutTimings("", 10)).toBeUndefined();
    expect(
      parseCheckoutTimings("__MAKO_CHECKOUT_TIMINGS__ 10 NaN 20 1 0 0", 10),
    ).toBeUndefined();
    expect(
      parseCheckoutTimings("__MAKO_CHECKOUT_TIMINGS__ -1 10 20 1 0 0", 10),
    ).toBeUndefined();
  });
});

describe("buildCheckoutInBoxCommand", () => {
  async function setupRepos() {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mako-checkout-cmd-"));
    const origin = path.join(tmp, "origin.git");
    const seed = path.join(tmp, "seed");
    const box = path.join(tmp, "box");
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    execFileSync("git", ["init", "--bare", origin], { env: gitEnv });
    execFileSync("git", ["clone", origin, seed], { env: gitEnv });
    await fs.writeFile(path.join(seed, "a.txt"), "v1\n");
    execFileSync("git", ["-C", seed, "add", "."], { env: gitEnv });
    execFileSync("git", ["-C", seed, "commit", "-m", "c1"], { env: gitEnv });
    execFileSync(
      "git",
      ["-C", seed, "push", "origin", "HEAD:refs/heads/main"],
      {
        env: gitEnv,
      },
    );
    execFileSync("git", ["clone", "-b", "main", origin, box], { env: gitEnv });

    await fs.writeFile(path.join(seed, "a.txt"), "v2\n");
    execFileSync("git", ["-C", seed, "add", "."], { env: gitEnv });
    execFileSync("git", ["-C", seed, "commit", "-m", "c2"], { env: gitEnv });
    execFileSync(
      "git",
      ["-C", seed, "push", "origin", "HEAD:refs/heads/main"],
      {
        env: gitEnv,
      },
    );
    const sha2 = execFileSync("git", ["-C", seed, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const bsdBin = path.join(tmp, "bsd-bin");
    await fs.mkdir(bsdBin);
    const bsdDate = path.join(bsdBin, "date");
    await fs.writeFile(bsdDate, "#!/bin/sh\necho 17967594163N\n", {
      mode: 0o755,
    });
    const bsdDu = path.join(bsdBin, "du");
    await fs.writeFile(
      bsdDu,
      "#!/bin/sh\necho 'du: illegal option -- b' >&2\nexit 1\n",
      { mode: 0o755 },
    );

    return { tmp, box, sha2, bsdBin };
  }

  it("emits parsed timings on GNU date and exits 0 without timings on BSD date/du shims, while preserving git failure exit codes", async () => {
    const { tmp, box, sha2, bsdBin } = await setupRepos();
    const unknownSha = "deadbeef".repeat(5);
    try {
      // 1) GNU date + good commit -> exit 0 + timing line
      const gnuGood = spawnSync(
        "bash",
        ["-c", buildCheckoutInBoxCommand(box, sha2)],
        { encoding: "utf8" },
      );
      expect(gnuGood.status).toBe(0);
      const parsed = parseCheckoutTimings(gnuGood.stdout, 15);
      expect(parsed).toBeDefined();
      expect(parsed?.commitsFetched).toBe(1);
      expect(parsed?.repoBytes).toBeGreaterThan(0);
      expect(parsed?.duMs).toBeGreaterThanOrEqual(0);

      // 2) BSD date/du shim + good commit -> exit 0, 0 timing lines
      const bsdEnv = {
        ...process.env,
        PATH: `${bsdBin}:${process.env.PATH ?? ""}`,
      };
      const bsdGood = spawnSync(
        "bash",
        ["-c", buildCheckoutInBoxCommand(box, sha2)],
        { encoding: "utf8", env: bsdEnv },
      );
      expect(bsdGood.status).toBe(0);
      expect(parseCheckoutTimings(bsdGood.stdout, 15)).toBeUndefined();

      // 3) GNU date + unknown commit -> non-zero exit (not masked by || true)
      const gnuBad = spawnSync(
        "bash",
        ["-c", buildCheckoutInBoxCommand(box, unknownSha)],
        { encoding: "utf8" },
      );
      expect(gnuBad.status).not.toBe(0);

      // 4) BSD date/du shim + unknown commit -> non-zero exit (not masked)
      const bsdBad = spawnSync(
        "bash",
        ["-c", buildCheckoutInBoxCommand(box, unknownSha)],
        { encoding: "utf8", env: bsdEnv },
      );
      expect(bsdBad.status).not.toBe(0);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
