import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { RepoRequiredError } from "../apps/config";
import { WorktreeConflictError } from "../apps/worktree.service";
import type { AuthenticatedContext } from "../middleware/workspace.middleware";
import { handleWorkspaceRepoError } from "./workspace-repo";

async function main() {
  const app = new Hono();
  app.get("/repo-required", c =>
    handleWorkspaceRepoError(
      c as unknown as AuthenticatedContext,
      new RepoRequiredError(),
    ),
  );
  app.get("/conflict", c =>
    handleWorkspaceRepoError(
      c as unknown as AuthenticatedContext,
      new WorktreeConflictError("branch conflict"),
    ),
  );
  app.get("/generic-error", c =>
    handleWorkspaceRepoError(
      c as unknown as AuthenticatedContext,
      new Error("boom"),
    ),
  );

  {
    const res = await app.request("/repo-required");
    assert.equal(
      res.status,
      412,
      "workspace-repo handleError must map RepoRequiredError to 412",
    );
    const body = (await res.json()) as {
      success: boolean;
      error: string;
      code?: string;
    };
    assert.equal(body.success, false);
    assert.equal(body.code, "github_required");
    assert.match(body.error, /Connect a GitHub repository first/);
  }

  {
    const res = await app.request("/conflict");
    assert.equal(res.status, 409);
    const body = (await res.json()) as { success: boolean; error: string };
    assert.equal(body.success, false);
    assert.equal(body.error, "branch conflict");
  }

  {
    const res = await app.request("/generic-error");
    assert.equal(res.status, 500);
    const body = (await res.json()) as { success: boolean; error: string };
    assert.equal(body.success, false);
    assert.equal(body.error, "boom");
  }

  // Ensure RepoRequiredError is intercepted before logger.error so missing
  // repo bindings do not emit 500s or ERROR-level logs.
  const workspaceRepoSource = readFileSync(
    join(__dirname, "workspace-repo.ts"),
    "utf8",
  );
  const handleErrorBody =
    /export function handleWorkspaceRepoError\([\s\S]*?\n}/.exec(
      workspaceRepoSource,
    )?.[0] ?? "";
  const repoIdx = handleErrorBody.indexOf("error instanceof RepoRequiredError");
  const logIdx = handleErrorBody.indexOf("logger.error");
  assert.ok(
    repoIdx > -1 && logIdx > -1 && repoIdx < logIdx,
    "handleWorkspaceRepoError must return 412 for RepoRequiredError before logging an error",
  );

  console.info("workspace-repo RepoRequiredError 412 tests passed");
}

void main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
