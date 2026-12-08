import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { IAppProject } from "../../database/workspace-schema";
import type { ArtifactStore } from "../../services/artifact-store.service";
import {
  DEPLOYMENT_UPLOAD_CONCURRENCY,
  deploymentKey,
  uploadDeployment,
} from "./store";

function fakeProject(id = "proj123"): IAppProject {
  return { _id: { toString: () => id } } as unknown as IAppProject;
}

function fakeStore(onPut: (localPath: string, key: string) => Promise<void>): {
  store: ArtifactStore;
  keys: Set<string>;
} {
  const keys = new Set<string>();
  const store: ArtifactStore = {
    type: "filesystem",
    exists: async key => keys.has(key),
    put: async (localPath, key) => {
      await onPut(localPath, key);
      keys.add(key);
    },
    putBuffer: async () => undefined,
    getSignedUrl: async () => null,
    openReadStream: async () => null,
    getSize: async () => null,
    getLastModified: async () => null,
    delete: async key => {
      keys.delete(key);
    },
  };
  return { store, keys };
}

describe("uploadDeployment", () => {
  it("uploads assets with bounded concurrency (<= 16), puts index.html strictly last, and reports totalBytes", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mako-upload-test-"));
    try {
      await fs.mkdir(path.join(dir, "assets"), { recursive: true });
      const indexContent = "<!doctype html><title>ok</title>";
      await fs.writeFile(path.join(dir, "index.html"), indexContent);
      let expectedBytes = Buffer.byteLength(indexContent);
      const assetCount = 39;
      for (let i = 0; i < assetCount; i++) {
        const body = `chunk-${i}-${"x".repeat(i * 10)}`;
        await fs.writeFile(path.join(dir, "assets", `chunk-${i}.js`), body);
        expectedBytes += Buffer.byteLength(body);
      }

      let inFlight = 0;
      let maxInFlight = 0;
      let completedAssetsWhenIndexStarted = -1;
      const completedKeys = new Set<string>();
      const sha = "a".repeat(40);
      const indexKey = deploymentKey("proj123", sha, "index.html");

      const { store } = fakeStore(async (_localPath, key) => {
        if (key === indexKey) {
          completedAssetsWhenIndexStarted = completedKeys.size;
        }
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 5));
        inFlight -= 1;
        completedKeys.add(key);
      });

      const res = await uploadDeployment(fakeProject(), sha, dir, { store });

      expect(res.reused).toBe(false);
      expect(res.fileCount).toBe(assetCount + 1);
      expect(res.totalBytes).toBe(expectedBytes);
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(DEPLOYMENT_UPLOAD_CONCURRENCY);
      expect(completedAssetsWhenIndexStarted).toBe(assetCount);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("fails the deployment and never uploads index.html if any asset put rejects", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mako-upload-fail-"));
    try {
      await fs.mkdir(path.join(dir, "assets"), { recursive: true });
      await fs.writeFile(path.join(dir, "index.html"), "<html></html>");
      for (let i = 0; i < 25; i++) {
        await fs.writeFile(
          path.join(dir, "assets", `f-${i}.js`),
          `export const n = ${i};`,
        );
      }

      const sha = "b".repeat(40);
      const failKey = deploymentKey("proj123", sha, "assets/f-7.js");
      const indexKey = deploymentKey("proj123", sha, "index.html");
      let indexAttempted = false;

      const { store, keys } = fakeStore(async (_localPath, key) => {
        if (key === indexKey) indexAttempted = true;
        await new Promise(resolve => setTimeout(resolve, 2));
        if (key === failKey) {
          throw new Error("simulated GCS upload failure");
        }
      });

      await expect(
        uploadDeployment(fakeProject(), sha, dir, { store }),
      ).rejects.toThrow("simulated GCS upload failure");

      expect(indexAttempted).toBe(false);
      expect(keys.has(indexKey)).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
