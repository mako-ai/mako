/**
 * Apps in real folders: the index that reads the tree at main, the identity
 * that rides in `mako.json`, and the moves that keep it.
 *
 * Real bare repos under a temp APPS_GIT_ROOT and PGlite. The claims under test:
 *
 *  - an app is any folder with a manifest under apps/ or users/<id>/apps/,
 *    at any depth, and nothing inside an app is a second app;
 *  - an app without a manifest id keeps the id it always had (derived from
 *    `apps/<slug>`), so existing deployments and artifacts do not move;
 *  - a move is a commit that keeps the id — stamping it into the manifest
 *    when it was missing — and an app that already had one keeps the same
 *    tree oid, so deploy-on-push sees nothing to rebuild;
 *  - a copied folder that declares another app's id does not steal it.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose, { Types } from "mongoose";
import { Hono } from "hono";
import { MongoMemoryServer } from "mongodb-memory-server";
import { and, eq } from "drizzle-orm";
import { generateUuidv7, objectIdToUuid } from "../database/pg/id-codec";
import { appIndex, appIndexHeads } from "../database/pg/schema";
import { appsMetadataRepo } from "../repositories/apps-metadata";
import { authRepo } from "../repositories/auth";
import { workspaceRepo } from "../repositories/workspaces";
import { createAppsTools } from "../agent-lib/tools/apps-tools";
import type { AuthEnv } from "../openapi/core";
import { appsHomeRoutes } from "../routes/apps/home";
import { appsProjectRoutes } from "../routes/apps/projects";
import {
  ensureTestUser,
  ensureTestWorkspace,
  setupPgTestDb,
  type PgTestDb,
} from "../test-support/pg-test";
import { invalidateOwnerDirectory } from "./user-handles.service";
import { invalidatePeopleDirectory } from "./app-owner.service";
import {
  DEFAULT_BRANCH,
  commitBlobsOnBranch,
  initRepo,
  readBlob,
  repoDirFor,
  resolveCommit,
} from "./repository.service";
import {
  bindTestWorkspaceRepo,
  unbindTestWorkspaceRepo,
} from "./bind-test-workspace-repo";
import {
  assignAppIds,
  discoverApps,
  invalidateAppsIndexCache,
  loadAppsIndex,
  resolveAppRef,
} from "./app-index.service";
import { derivedAppId, parseAppManifest } from "./app-paths";
import {
  createAppFolder,
  createProject,
  deleteAppFolder,
  PUBLISH_ACTOR,
  ensureProjectRow,
  moveAppFolder,
  moveProject,
  resolveProjectRef,
  readFile,
  globFiles,
  stampAppId,
} from "./worktree.service";
import { appFolderChanged } from "./deploy-on-push";
import { getAppAuthors, visibleIndexedAppIds } from "./app-usage.service";
import {
  listDiscoveryApps,
  searchDiscoveryApps,
} from "./app-discovery.service";
import { readThumbnailBlob, thumbnailHeaders } from "./app-thumbnail";
import { runGit } from "./git";
import { listVisibleApps } from "./app-listing.service";
import { invalidateAppsHomeBase } from "./app-home-base.service";
import { canReadResource } from "../utils/resource-acl";
import { up as isolateAppIds } from "../migrations/2026-09-16-190000_app_identity_isolation";

let pg: PgTestDb;
let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "apps-index-test-"));
  process.env.APPS_GIT_ROOT = path.join(tmpRoot, "repos");
  process.env.APPS_SESSIONS_ROOT = path.join(tmpRoot, "sessions");
  process.env.APPS_SANDBOX_PROVIDER = "local";
  pg = await setupPgTestDb();
});

afterAll(async () => {
  await pg?.close();
  await fs.rm(tmpRoot, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
});

const WS = new Types.ObjectId().toString();
const USER = generateUuidv7();
/** USER's personal folder name: `users/<handle>/`, never their id. */
const HANDLE = "alice";
const MAIN = `refs/heads/${DEFAULT_BRANCH}`;
const B_ID = new Types.ObjectId().toHexString();

const manifest = (title: string, id?: string) =>
  JSON.stringify({ ...(id ? { id } : {}), schemaVersion: 1, title }, null, 2) +
  "\n";

beforeEach(async () => {
  await pg.reset();
  await ensureTestWorkspace(pg.db, { id: WS });
  await ensureTestUser(pg.db, { id: USER, email: "alice@acme.test" });
  await workspaceRepo.insertHandlesBestEffort(WS, [
    { userId: USER, handle: HANDLE },
  ]);
  invalidateOwnerDirectory();
  invalidatePeopleDirectory();
  invalidateAppsIndexCache();
  await fs.rm(path.join(tmpRoot, "repos"), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
  await initRepo(repoDirFor(WS), {
    "README.md": "x\n",
    "apps/a/mako.json": manifest("A"),
    "apps/a/src/main.tsx": "export {}\n",
    // Something inside an app that looks like an app must not split it.
    "apps/a/fixtures/mako.json": manifest("Not an app"),
    "apps/Sales/CH/b/mako.json": manifest("B", B_ID),
    "apps/Sales/CH/b/bindings/rows.sql":
      "-- connection: c1\n-- schedule: 0 * * * *\nselect 1\n",
    "apps/Empty/.gitkeep": "",
    "apps/README.md": "stray file, not an app\n",
    [`users/${HANDLE}/apps/c/mako.json`]: manifest("C"),
    "consoles/x.sql": "select 1\n",
  });
  await bindTestWorkspaceRepo(WS);
});

async function externalCommit(
  writes: Record<string, string>,
  deletes: string[] = [],
  message = "external edit",
) {
  const result = await commitBlobsOnBranch(
    repoDirFor(WS),
    DEFAULT_BRANCH,
    { writes, deletes },
    { message, author: { name: "Laptop", email: "laptop@example.com" } },
  );
  invalidateAppsIndexCache(WS);
  return result;
}

async function fileAt(rel: string): Promise<string | null> {
  try {
    return (await readBlob(repoDirFor(WS), MAIN, rel)).contents;
  } catch {
    return null;
  }
}

async function treeOidOf(rel: string, ref = MAIN): Promise<string> {
  const { stdout } = await runGit([
    "-C",
    repoDirFor(WS),
    "rev-parse",
    `${ref}:${rel}`,
  ]);
  return stdout.trim();
}

describe("discoverApps", () => {
  it("does not promote a manifest-less project's directories to folders", () => {
    const out = discoverApps([
      { type: "tree", oid: "t1", path: "apps" },
      { type: "tree", oid: "t2", path: "apps/legacy" },
      { type: "blob", oid: "b1", path: "apps/legacy/package.json" },
      { type: "tree", oid: "t3", path: "apps/legacy/src" },
      { type: "blob", oid: "b2", path: "apps/legacy/src/main.tsx" },
      { type: "tree", oid: "t4", path: "apps/Sales" },
      { type: "blob", oid: "b3", path: "apps/Sales/.gitkeep" },
    ]);
    expect(out.apps).toEqual([]);
    expect(out.folders).toEqual(["apps/Sales"]);
  });

  it("is pure over a tree listing: apps at any depth, folders, nothing inside an app", () => {
    const out = discoverApps([
      { type: "tree", oid: "t1", path: "apps" },
      { type: "tree", oid: "t2", path: "apps/a" },
      { type: "blob", oid: "b1", path: "apps/a/mako.json" },
      { type: "tree", oid: "t3", path: "apps/a/fixtures" },
      { type: "blob", oid: "b2", path: "apps/a/fixtures/mako.json" },
      { type: "tree", oid: "t4", path: "apps/Sales" },
      { type: "tree", oid: "t5", path: "apps/Sales/CH" },
      { type: "tree", oid: "t6", path: "apps/Sales/CH/b" },
      { type: "blob", oid: "b3", path: "apps/Sales/CH/b/mako.json" },
      { type: "blob", oid: "b4", path: "apps/Sales/CH/b/bindings/rows.sql" },
      { type: "tree", oid: "t7", path: "apps/Empty" },
      { type: "blob", oid: "b5", path: "apps/Empty/.gitkeep" },
      { type: "blob", oid: "b6", path: "apps/README.md" },
      { type: "tree", oid: "t8", path: "users" },
      { type: "tree", oid: "t9", path: "users/u1" },
      { type: "tree", oid: "t10", path: "users/u1/apps" },
      { type: "tree", oid: "t11", path: "users/u1/apps/c" },
      { type: "blob", oid: "b7", path: "users/u1/apps/c/mako.json" },
      { type: "tree", oid: "t12", path: "users/u1/consoles" },
    ]);
    // Sorted by path, locale-aware (so "a" sorts before "Sales").
    // Discovery is pure: it reports the folder's handle, not an owner.
    expect(
      out.apps.map(a => [a.path, a.scope, a.ownerHandle, a.treeOid]),
    ).toEqual([
      ["apps/a", "workspace", undefined, "t2"],
      ["apps/Sales/CH/b", "workspace", undefined, "t6"],
      ["users/u1/apps/c", "private", "u1", "t11"],
    ]);
    expect(out.apps[1].bindingBlobs.get("rows")).toBe("b4");
    expect(out.folders).toEqual(["apps/Empty", "apps/Sales", "apps/Sales/CH"]);
  });
});

describe("personal trees resolve through the handle mapping only", () => {
  it("a folder's name makes nobody its owner; the mapping does", async () => {
    const { id: OTHER } = await ensureTestUser(pg.db);
    await workspaceRepo.insertHandlesBestEffort(WS, [
      { userId: OTHER, handle: "bob" },
    ]);
    invalidateOwnerDirectory();
    await externalCommit({
      // Named by USER's raw id: not a handle → nobody's (the pre-migration
      // shape, and what anyone could push to claim USER's tree).
      [`users/${USER}/apps/by-id/mako.json`]: manifest("By id"),
      // Named after someone else's handle: Bob's, whoever pushed it.
      "users/bob/apps/planted/mako.json": manifest("Planted"),
      // A handle nobody holds.
      "users/ghost/apps/g/mako.json": manifest("Ghost"),
    });
    const snapshot = await loadAppsIndex(WS);
    const owner = (p: string) =>
      snapshot.apps.find(a => a.path === p)?.ownerId ?? null;
    expect(owner(`users/${HANDLE}/apps/c`)).toBe(USER);
    expect(owner("users/bob/apps/planted")).toBe(OTHER);
    expect(owner(`users/${USER}/apps/by-id`)).toBeNull();
    expect(owner("users/ghost/apps/g")).toBeNull();
    // Synthesized projects follow: private, owned by the mapping's answer.
    const planted = await resolveProjectRef(WS, "users/bob/apps/planted");
    expect(planted?.access).toBe("private");
    expect(planted?.owner_id).toBe(OTHER);
    const byId = await resolveProjectRef(WS, `users/${USER}/apps/by-id`);
    expect(byId?.access).toBe("private");
    expect(byId?.owner_id).toBeUndefined();
  });

  it("a personal app first persisted by the push-deploy worker keeps its owner", async () => {
    // A users/<handle>/apps folder arriving by git push: deploy-on-push
    // resolves it (no row yet) and persists the row as PUBLISH_ACTOR. The
    // row must carry the mapping's owner, or the app is private to nobody.
    const personal = (await resolveProjectRef(WS, `users/${HANDLE}/apps/c`))!;
    expect(personal.owner_id).toBe(USER);
    const row = await ensureProjectRow(personal, PUBLISH_ACTOR);
    expect(row.access).toBe("private");
    expect(row.owner_id).toBe(USER);
    expect(canReadResource(row, USER, "member")).toBe(true);
    expect(canReadResource(row, "someone-else", "member")).toBe(false);
    const stored = await appsMetadataRepo.findProjectById(
      personal._id.toString(),
    );
    expect(stored?.owner_id).toBe(USER);
    expect(stored?.access).toBe("private");

    // A later worker run or another actor leaves the owner alone.
    const again = (await resolveProjectRef(WS, `users/${HANDLE}/apps/c`))!;
    expect((await ensureProjectRow(again, PUBLISH_ACTOR)).owner_id).toBe(USER);
    const other = new Types.ObjectId().toString();
    expect((await ensureProjectRow(again, other)).owner_id).toBe(USER);

    // A workspace app is unaffected: workspace access, ownerless until a
    // human claims it.
    const shared = (await resolveProjectRef(WS, "a"))!;
    const sharedRow = await ensureProjectRow(shared, PUBLISH_ACTOR);
    expect(sharedRow.access).toBe("workspace");
    expect(sharedRow.owner_id ?? undefined).toBeUndefined();
  });

  it("usage surfaces (/usage, /recent) and authorship follow the mapping, not the folder name", async () => {
    const { id: OTHER } = await ensureTestUser(pg.db);
    await workspaceRepo.insertHandlesBestEffort(WS, [
      { userId: OTHER, handle: "bob" },
    ]);
    invalidateOwnerDirectory();
    // A folder spelled like OTHER's raw id: not a handle, so not OTHER's.
    await externalCommit({
      [`users/${OTHER}/apps/by-id/mako.json`]: manifest("By id"),
    });
    const snapshot = await loadAppsIndex(WS);
    const idOf = (p: string) => snapshot.apps.find(a => a.path === p)!.appId;
    const alices = idOf(`users/${HANDLE}/apps/c`);
    const byId = idOf(`users/${OTHER}/apps/by-id`);

    const forOwner = await visibleIndexedAppIds(WS, USER, "member");
    const forOther = await visibleIndexedAppIds(WS, OTHER, "admin");
    expect(forOwner.has(alices)).toBe(true);
    // Another member — even an admin — never sees a personal app's numbers.
    expect(forOther.has(alices)).toBe(false);
    // …nor gains a tree by its folder being named after their id.
    expect(forOther.has(byId)).toBe(false);
    expect(forOwner.has(byId)).toBe(false);
    // Workspace apps stay visible to everyone.
    expect(forOther.has(idOf("apps/a"))).toBe(true);

    // The mapped owner counts as the app's author (their views are not
    // popularity); the id-named folder has no tree owner at all.
    const authors = await getAppAuthors(WS);
    expect(authors.get(alices)?.has(USER)).toBe(true);
    expect(authors.get(alices)?.has(OTHER) ?? false).toBe(false);
    expect(authors.get(byId)?.has(OTHER) ?? false).toBe(false);
  });

  it("refuses to file an app under a handle that is not the owner's", async () => {
    await expect(
      createProject({
        workspaceId: WS,
        title: "Sneaky",
        userId: USER,
        folder: {
          scope: "private",
          ownerId: USER,
          ownerHandle: "ghost",
          folderSegments: [],
        },
      }),
    ).rejects.toThrow(/does not belong/);
    // Personal by default lands under the handle, never the id.
    const mine = await createProject({
      workspaceId: WS,
      title: "Mine",
      userId: USER,
      folder: { scope: "private", folderSegments: [] },
    });
    expect(mine.path).toBe(`users/${HANDLE}/apps/mine`);
  });
});

describe("discovery facts", () => {
  it("indexes the tables bindings read and who added each app, and keeps the date across a move", async () => {
    await externalCommit({
      "apps/Sales/CH/b/bindings/leads.sql":
        "-- connection: c1\nSELECT * FROM analytics.fct_leads l JOIN dim_agents a ON a.id = l.agent\n",
      "apps/d/mako.json": manifest("D"),
    });
    const snapshot = await loadAppsIndex(WS);
    const b = snapshot.apps.find(a => a.path === "apps/Sales/CH/b");
    expect(b?.tables).toEqual(["analytics.fct_leads", "dim_agents"]);
    // Which binding reads which table (model_readers); `rows` reads none.
    expect(b?.bindingTables).toEqual([
      { binding: "leads", tables: ["analytics.fct_leads", "dim_agents"] },
    ]);
    expect(b?.bindings).toEqual(["leads", "rows"]);
    const d = snapshot.apps.find(a => a.path === "apps/d");
    expect(d?.authorEmail).toBe("laptop@example.com");
    expect(d?.firstCommitAt).toBeTruthy();
    // The seed commit dated the others.
    expect(
      snapshot.apps.find(a => a.path === "apps/a")?.firstCommitAt,
    ).toBeTruthy();

    const firstAt = b?.firstCommitAt;
    await externalCommit(
      {
        "apps/Moved/b/mako.json": manifest("B", B_ID),
        "apps/Moved/b/bindings/rows.sql": "select 1\n",
      },
      [
        "apps/Sales/CH/b/mako.json",
        "apps/Sales/CH/b/bindings/rows.sql",
        "apps/Sales/CH/b/bindings/leads.sql",
      ],
    );
    const moved = (await loadAppsIndex(WS)).apps.find(a => a.appId === B_ID);
    expect(moved?.path).toBe("apps/Moved/b");
    // A move is not a new app.
    expect(moved?.firstCommitAt).toBe(firstAt);
    expect(moved?.tables).toEqual([]);
    expect(moved?.bindings).toEqual(["rows"]);

    // Freshness reads only the bindings the app still has: the deleted
    // `leads` binding's months-old state row must not age the app.
    const fresh = new Date(Date.now() - 60_000);
    const stale = new Date("2026-08-01T00:00:00Z");
    await appsMetadataRepo.recordBindingRun(
      B_ID,
      "rows",
      { at: fresh, status: "ready" },
      WS,
    );
    await appsMetadataRepo.recordBindingRun(
      B_ID,
      "leads",
      { at: stale, status: "ready" },
      WS,
    );
    await appsMetadataRepo.recordBindingRun(
      B_ID,
      "leads",
      { at: new Date("2026-08-02T00:00:00Z"), status: "error" },
      WS,
    );
    const deleted = await appsMetadataRepo.getBindingState(B_ID, "leads", WS);
    expect(deleted?.lastMaterializedAt).toEqual(stale);
    expect(deleted?.history?.[0]?.status).toBe("error");
    const discovered = (await listDiscoveryApps(WS, USER, "member")).find(
      a => a.id === B_ID,
    );
    expect(discovered?.dataRefreshedAt).toBe(fresh.toISOString());
    expect(discovered?.health.bindingErrors).toEqual([]);
  });

  it("credits the first human, not the platform commit that created the folder", async () => {
    await commitBlobsOnBranch(
      repoDirFor(WS),
      DEFAULT_BRANCH,
      { writes: { "apps/e/mako.json": manifest("E") }, deletes: [] },
      {
        message: "import",
        author: { name: "Mako", email: "bot@mako.ai" },
      },
    );
    await externalCommit({ "apps/e/src/main.tsx": "export {}\n" });
    invalidateAppsIndexCache(WS);
    const e = (await loadAppsIndex(WS)).apps.find(a => a.path === "apps/e");
    expect(e?.authorEmail).toBe("laptop@example.com");
    expect(e?.firstCommitAt).toBeTruthy();
  });

  it("shows each app's owner as the workspace member, not a commit email", async () => {
    const { id: joan } = await ensureTestUser(pg.db, {
      email: "joan@acme.test",
    });
    const { id: tim } = await ensureTestUser(pg.db, { email: "tim@acme.test" });
    for (const [userId, role, joinedAt] of [
      [USER, "owner", new Date(1)],
      [joan, "member", new Date(2)],
      [tim, "member", new Date(3)],
    ] as const) {
      await workspaceRepo.addMember({
        workspaceId: WS,
        userId,
        role,
        joinedAt,
      });
    }
    // Joan signs in with GitHub (id 42) whose email is his gmail.
    await authRepo.createOAuthAccount({
      userId: joan,
      provider: "github",
      providerUserId: "42",
      email: "rodriguezjoan@gmail.com",
    });
    const commitAs = async (email: string, writes: Record<string, string>) => {
      await commitBlobsOnBranch(
        repoDirFor(WS),
        DEFAULT_BRANCH,
        { writes, deletes: [] },
        { message: "laptop", author: { name: "Someone", email } },
      );
      invalidateAppsIndexCache(WS);
    };
    await commitAs("rodriguezjoan@gmail.com", {
      "apps/alias/mako.json": manifest("Alias"),
    });
    await commitAs("42+joan-gh@users.noreply.github.com", {
      "apps/noreply/mako.json": manifest("Noreply"),
    });
    await commitAs("tim@personal.example", {
      "apps/local/mako.json": manifest("Local part"),
    });
    await commitAs("165400805+t-m-v@users.noreply.github.com", {
      "apps/stranger/mako.json": manifest("Stranger"),
    });
    await commitAs("alice@gmail.com", {
      "apps/gmail/mako.json": manifest("Gmail"),
    });
    invalidateOwnerDirectory();
    invalidatePeopleDirectory();
    const apps = await listDiscoveryApps(WS, USER, "owner");
    const owner = (p: string) => apps.find(a => a.path === p)?.owner;
    const joanHandle = (await workspaceRepo.listHandles(WS)).find(
      row => row.userId === joan,
    )?.handle;
    expect(joanHandle).toBe("joan");
    expect(owner("apps/alias")).toMatchObject({ userId: joan, name: "joan" });
    expect(owner("apps/noreply")).toMatchObject({
      userId: joan,
      name: "joan",
    });
    // The workspace's domain is acme.test; tim@ there is the only `tim`.
    expect(owner("apps/local")).toMatchObject({ userId: tim, name: "tim" });
    // Nobody here: the GitHub login, never the numeric prefix.
    expect(owner("apps/stranger")).toEqual({ name: "t-m-v" });
    // A public mail domain never matches by local part.
    expect(owner("apps/gmail")).toEqual({ name: "alice" });
    // The personal app: its tree's owner.
    expect(owner(`users/${HANDLE}/apps/c`)).toMatchObject({
      userId: USER,
      name: HANDLE,
      email: "alice@acme.test",
    });
    // Search finds an app by its owner's member handle.
    expect(
      searchDiscoveryApps(apps, "joan")
        .map(a => a.path)
        .sort(),
    ).toEqual(["apps/alias", "apps/noreply"]);
  });

  it("indexes the app's own thumbnail (png before svg) and serves it inert", async () => {
    await externalCommit({
      "apps/a/thumbnail.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
      "apps/a/thumbnail.png": "PNGBYTES",
      // Not at the app root: not the app's thumbnail.
      "apps/Sales/CH/b/public/thumbnail.png": "nope",
    });
    const snapshot = await loadAppsIndex(WS);
    const a = snapshot.apps.find(x => x.path === "apps/a");
    expect(a?.thumbnail?.file).toBe("thumbnail.png");
    expect(
      snapshot.apps.find(x => x.path === "apps/Sales/CH/b")?.thumbnail,
    ).toBeUndefined();
    const bytes = await readThumbnailBlob(repoDirFor(WS), a!.thumbnail!);
    expect(bytes?.toString()).toBe("PNGBYTES");
    const discovered = await listDiscoveryApps(WS, USER, "member");
    expect(discovered.find(x => x.path === "apps/a")?.thumbnail?.oid).toBe(
      a?.thumbnail?.oid,
    );
    const svg = thumbnailHeaders("thumbnail.svg", 10);
    expect(svg["Content-Type"]).toBe("image/svg+xml");
    expect(svg["Content-Security-Policy"]).toContain("sandbox");
    expect(svg["Content-Security-Policy"]).toContain("default-src 'none'");
  });

  it("indexes the app's own icon (svg before png) for the explorer list", async () => {
    await externalCommit({
      "apps/a/icon.png": "PNGICON",
      "apps/a/icon.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
      // Not at the app root: not the app's icon.
      "apps/Sales/CH/b/src/icon.svg": "nope",
    });
    const snapshot = await loadAppsIndex(WS);
    const a = snapshot.apps.find(x => x.path === "apps/a");
    expect(a?.icon?.file).toBe("icon.svg");
    expect(
      snapshot.apps.find(x => x.path === "apps/Sales/CH/b")?.icon,
    ).toBeUndefined();
    const bytes = await readThumbnailBlob(repoDirFor(WS), a!.icon!);
    expect(bytes?.toString()).toContain("<svg");
    const listed = await listVisibleApps(WS, USER, "member");
    expect(listed.apps.find(x => x.path === "apps/a")?.icon?.oid).toBe(
      a?.icon?.oid,
    );
    expect(
      listed.apps.find(x => x.path === "apps/Sales/CH/b")?.icon,
    ).toBeUndefined();
  });

  it("lists and searches with the list's visibility", async () => {
    const other = new Types.ObjectId().toString();
    const mine = await listDiscoveryApps(WS, USER, "member");
    expect(mine.map(a => a.path).sort()).toEqual([
      "apps/Sales/CH/b",
      "apps/a",
      `users/${HANDLE}/apps/c`,
    ]);
    // Someone else's personal tree is not theirs to discover.
    const theirs = await listDiscoveryApps(WS, other, "member");
    expect(theirs.map(a => a.path)).not.toContain(`users/${HANDLE}/apps/c`);
    const c = mine.find(a => a.path === `users/${HANDLE}/apps/c`);
    expect(c?.ownerId).toBe(USER);
    expect(c?.ownerHandle).toBe(HANDLE);
    expect(searchDiscoveryApps(mine, HANDLE).map(a => a.path)).toEqual([
      `users/${HANDLE}/apps/c`,
    ]);
    expect(c?.health.bindingErrors).toEqual([]);
    expect(c?.verified).toBe(false);

    expect(searchDiscoveryApps(theirs, "laptop").map(a => a.path)).toEqual([]);
    expect(searchDiscoveryApps(mine, "sales").map(a => a.path)).toEqual([
      "apps/Sales/CH/b",
    ]);
  });

  it.each(["owner", "admin"] as const)(
    "reads fresh ACLs with an unshared workspace %s and keeps Git-only apps visible",
    async role => {
      invalidateAppsHomeBase(WS);
      const other = generateUuidv7();
      const email = "other@acme.test";
      await ensureTestUser(pg.db, { id: other, email });
      await workspaceRepo.addMember({
        workspaceId: WS,
        userId: other,
        role,
        joinedAt: new Date(1),
      });
      const api = new Hono<AuthEnv>();
      api.use("*", async (c, next) => {
        c.set("user", { id: other, email });
        c.set("memberRole", role);
        await next();
      });
      const paths = "/workspaces/:workspaceId/apps";
      api.route(paths, appsProjectRoutes);
      api.route(paths, appsHomeRoutes);
      const list = createAppsTools({
        workspaceId: WS,
        userId: other,
      }).app_list_apps;
      type AppRef = { id: string; path: string };
      type AppResult = {
        success: boolean;
        apps: Array<AppRef & { publicShare?: unknown }>;
      };
      const byPath = (apps: AppRef[]) =>
        apps
          .map(({ id, path }) => ({ id, path }))
          .sort((left, right) => left.path.localeCompare(right.path));
      const listForOther = async (expected: AppRef[]) => {
        const prefix = `/workspaces/${WS}/apps`;
        const [explorerResponse, homeResponse, mcpResponse] = await Promise.all(
          [
            api.request(prefix),
            api.request(`${prefix}/discovery`),
            list.execute?.(
              {},
              { toolCallId: "list-fixture", messages: [], context: undefined },
            ),
          ],
        );
        expect(explorerResponse.status).toBe(200);
        expect(homeResponse.status).toBe(200);
        const explorer = (await explorerResponse.json()) as AppResult;
        const home = (await homeResponse.json()) as AppResult;
        for (const response of [explorer, home]) {
          expect(response.success).toBe(true);
          expect(byPath(response.apps)).toEqual(byPath(expected));
        }
        const mcp = mcpResponse as {
          success: boolean;
          apps: Array<{ app: string; path: string }>;
        };
        expect(mcp.success).toBe(true);
        expect(
          byPath(mcp.apps.map(({ app, path }) => ({ id: app, path }))),
        ).toEqual(byPath(expected));
        return { explorer, home };
      };

      const gitOnly = {
        id: derivedAppId(WS, "a").toHexString(),
        path: "apps/a",
      };
      const creatorOnly = { id: generateUuidv7(), path: "apps/creator-only" };
      const privateApp = { id: B_ID, path: "apps/Sales/CH/b" };
      const unresolved = "users/unmapped/apps/unresolved";
      await externalCommit({
        [`${creatorOnly.path}/mako.json`]: manifest(
          "Creator Only",
          creatorOnly.id,
        ),
        [`${unresolved}/mako.json`]: manifest("Unresolved Owner"),
      });
      const creatorRow = await appsMetadataRepo.createProject({
        ...creatorOnly,
        workspaceId: WS,
        title: "Creator Only",
        slug: "creator-only",
        access: "private",
        createdBy: other,
      });
      expect(creatorRow.owner_id).toBeUndefined();
      const snapshot = await loadAppsIndex(WS);
      const unresolvedFolder = snapshot.apps.find(
        app => app.path === unresolved,
      );
      expect(unresolvedFolder?.scope).toBe("private");
      expect(unresolvedFolder?.ownerId).toBeUndefined();

      const readyAt = new Date("2026-09-01T00:00:00Z");
      await appsMetadataRepo.recordBindingRun(
        B_ID,
        "rows",
        { at: readyAt, status: "ready" },
        WS,
      );
      await appsMetadataRepo.recordBindingRun(
        B_ID,
        "rows",
        {
          at: new Date("2026-09-02T00:00:00Z"),
          status: "error",
        },
        WS,
      );
      const visibleWithShare = [gitOnly, creatorOnly, privateApp];
      const visibleWithoutShare = [gitOnly, creatorOnly];
      const before = await listForOther(visibleWithShare);
      expect(before.home.apps.find(app => app.id === B_ID)).toMatchObject({
        dataRefreshedAt: readyAt.toISOString(),
        health: { bindingErrors: ["rows"] },
      });
      const sha = snapshot.sha;
      const createdAt = new Date("2026-09-03T00:00:00Z");
      await appsMetadataRepo.createProject({
        ...privateApp,
        workspaceId: WS,
        slug: "b",
        title: "B",
        access: "private",
        owner_id: USER,
        createdBy: USER,
        publishedSha: sha,
        publishedAt: createdAt,
        chatEnabled: true,
        lastDeployError: {
          sha,
          stage: "build",
          message: "fixture build error",
          at: createdAt,
        },
        publicShare: {
          enabled: true,
          token: "fixture-share",
          passwordHash: "fixture-hash",
          passwordEncrypted: "fixture-encrypted",
          createdAt,
          allowLiveQueries: true,
        },
      });
      await listForOther(visibleWithoutShare);

      await appsMetadataRepo.updateProjectSharing(WS, B_ID, {
        sharedWith: [{ userId: other, role: "viewer", addedAt: createdAt }],
      });
      const granted = await listForOther(visibleWithShare);
      const shared = granted.explorer.apps.find(app => app.id === B_ID);
      expect(shared).toMatchObject({
        access: "private",
        owner_id: USER,
        publishedSha: sha,
        publishedAt: createdAt.toISOString(),
        chatEnabled: true,
      });
      expect(shared?.publicShare).toEqual({
        enabled: true,
        token: "fixture-share",
        hasPassword: true,
        createdAt: createdAt.toISOString(),
        allowLiveQueries: true,
      });
      expect(granted.home.apps.find(app => app.id === B_ID)).toMatchObject({
        access: "private",
        publishedSha: sha,
        dataRefreshedAt: readyAt.toISOString(),
        health: {
          bindingErrors: ["rows"],
          deployError: { stage: "build", at: createdAt.toISOString() },
        },
      });

      await appsMetadataRepo.updateProjectSharing(WS, B_ID, { sharedWith: [] });
      await listForOther(visibleWithoutShare);
      expect((await loadAppsIndex(WS)).sha).toBe(sha);
      expect(await appsMetadataRepo.findProjectById(gitOnly.id, WS)).toBeNull();
    },
  );
});

describe("the index", () => {
  it("rebuilds an older index at the same git sha before serving legacy permissions", async () => {
    const legacy = await appsMetadataRepo.createProject({
      workspaceId: WS,
      slug: "a",
      title: "A",
      access: "private",
      createdBy: USER,
    });
    await loadAppsIndex(WS);
    const wsUuid = objectIdToUuid(WS);
    await pg.db
      .update(appIndex)
      .set({ appId: objectIdToUuid(derivedAppId(WS, "a").toHexString()) })
      .where(
        and(eq(appIndex.workspaceId, wsUuid), eq(appIndex.path, "apps/a")),
      );
    await pg.db
      .update(appIndexHeads)
      .set({ schemaVersion: null })
      .where(eq(appIndexHeads.workspaceId, wsUuid));
    invalidateAppsIndexCache();
    const resolved = (await resolveProjectRef(WS, "a"))!;
    expect(resolved._id.toString()).toBe(legacy.id);
    expect(canReadResource(resolved, "someone-else", "member")).toBe(false);
  });

  it("clears duplicate legacy index identities without touching app state, and migrates twice", async () => {
    const mongo = await MongoMemoryServer.create();
    const connection = mongoose.createConnection(mongo.getUri());
    try {
      const db = (await connection.asPromise()).db;
      if (!db) throw new Error("Missing legacy migration database");
      const workspaceId = new Types.ObjectId(WS);
      const id = new Types.ObjectId();
      const state = {
        _id: id,
        workspaceId,
        slug: "a",
        title: "A",
        access: "private" as const,
        createdBy: USER,
      };
      await db.collection("app_projects").insertOne(state);
      const legacyIndex = {
        appId: B_ID,
        path: "apps/Sales/CH/b",
        slug: "b",
        scope: "workspace" as const,
        treeOid: "0".repeat(40),
        title: "B",
        hasManifestId: true,
        schedules: [],
        indexedSha: "0".repeat(40),
      };
      await db
        .collection("app_index")
        .createIndex({ workspaceId: 1, appId: 1 }, { unique: true });
      await db.collection("app_index").insertMany([
        { ...legacyIndex, workspaceId },
        { ...legacyIndex, workspaceId: new Types.ObjectId() },
      ]);
      await db
        .collection("app_index_heads")
        .insertOne({ workspaceId, sha: legacyIndex.indexedSha });
      await isolateAppIds(db);
      await isolateAppIds(db);
      expect(await db.collection("app_index").countDocuments()).toBe(0);
      expect(await db.collection("app_index_heads").countDocuments()).toBe(0);
      expect(
        (await db.collection("app_projects").findOne({ _id: id }))?.access,
      ).toBe("private");

      await appsMetadataRepo.createProject({
        id: id.toHexString(),
        workspaceId: WS,
        slug: state.slug,
        title: state.title,
        access: state.access,
        createdBy: state.createdBy,
      });
      expect((await resolveProjectRef(WS, "a"))?._id.toString()).toBe(
        id.toHexString(),
      );
    } finally {
      await connection.close();
      await mongo.stop();
    }
  });

  it("preserves a legacy private app's random id, permissions and deployment", async () => {
    const legacy = await appsMetadataRepo.createProject({
      workspaceId: WS,
      slug: "a",
      title: "A",
      access: "private",
      owner_id: USER,
      createdBy: USER,
      publishedSha: "a".repeat(40),
    });
    const resolved = (await resolveProjectRef(WS, "a"))!;
    expect(resolved._id.toString()).toBe(legacy.id);
    expect(resolved.publishedSha).toBe(legacy.publishedSha);
    expect(canReadResource(resolved, "another-user", "member")).toBe(false);
    expect((await ensureProjectRow(resolved, USER))._id.toString()).toBe(
      legacy.id,
    );
    await moveProject(resolved, {
      scope: "workspace",
      folderSegments: ["Legacy"],
    });
    expect(
      parseAppManifest(await fileAt("apps/Legacy/a/mako.json"), "a").id,
    ).toBe(legacy.id);
    expect((await resolveProjectRef(WS, legacy.id))?.access).toBe("private");
  });

  it("gives a manifest claiming another workspace's state a separate id", async () => {
    const workspace = await ensureTestWorkspace(pg.db);
    const owner = await ensureTestUser(pg.db);
    const foreign = await appsMetadataRepo.createProject({
      id: B_ID,
      workspaceId: workspace.id,
      slug: "foreign",
      title: "Foreign",
      access: "private",
      createdBy: owner.id,
    });
    const resolved = (await resolveProjectRef(WS, "b"))!;
    expect(resolved._id.toString()).not.toBe(B_ID);
    const persisted = await ensureProjectRow(resolved, USER);
    expect(persisted.workspaceId.toString()).toBe(WS);
    expect((await appsMetadataRepo.findProjectById(B_ID))?.workspaceId).toEqual(
      foreign.workspaceId,
    );
    // Defense in depth: even a stale/forged caller shape cannot return foreign state.
    await expect(
      ensureProjectRow(
        { ...resolved, _id: new Types.ObjectId(foreign.id) } as typeof resolved,
        USER,
      ),
    ).rejects.toThrow();
  });

  it("arbitrates concurrent manifest claims from two workspaces atomically", async () => {
    const otherWS = new Types.ObjectId().toString();
    await initRepo(repoDirFor(otherWS), {
      "apps/copy/mako.json": manifest("Copy", B_ID),
    });
    await bindTestWorkspaceRepo(otherWS);
    try {
      const [first, second] = await Promise.all([
        loadAppsIndex(WS),
        loadAppsIndex(otherWS),
      ]);
      const original = first.apps.find(a => a.slug === "b")!;
      expect(original.appId).not.toBe(second.apps[0].appId);
      expect([original.appId, second.apps[0].appId]).toContain(B_ID);
    } finally {
      await unbindTestWorkspaceRepo(otherWS);
    }
  });

  it("does not give a duplicate fallback an id claimed by another app", () => {
    const fallback = derivedAppId(WS, "copy").toHexString();
    const ids = assignAppIds(
      WS,
      [
        { path: "apps/original", declaredId: B_ID },
        { path: "apps/copy", declaredId: B_ID },
        { path: "apps/third", declaredId: fallback },
      ],
      new Map([[B_ID, "apps/original"]]),
    );
    expect(new Set([...ids.values()].map(a => a.appId)).size).toBe(3);
  });

  it("lists every app folder with its identity, scope and schedules", async () => {
    const snapshot = await loadAppsIndex(WS);
    expect(snapshot.sha).toBe(await resolveCommit(repoDirFor(WS), MAIN));
    expect(snapshot.apps.map(a => a.path)).toEqual([
      "apps/a",
      "apps/Sales/CH/b",
      `users/${HANDLE}/apps/c`,
    ]);
    const a = snapshot.apps.find(x => x.slug === "a")!;
    const b = snapshot.apps.find(x => x.slug === "b")!;
    const c = snapshot.apps.find(x => x.slug === "c")!;
    // No manifest id: the id every top-level app already had.
    expect(a.appId).toBe(derivedAppId(WS, "a").toHexString());
    expect(a.hasManifestId).toBe(false);
    expect(b.appId).toBe(B_ID);
    expect(b.hasManifestId).toBe(true);
    expect(b.schedules).toEqual([{ binding: "rows", cron: "0 * * * *" }]);
    expect(c.scope).toBe("private");
    expect(c.ownerId).toBe(USER);
    expect(snapshot.folders).toEqual([
      "apps/Empty",
      "apps/Sales",
      "apps/Sales/CH",
    ]);
    // Persisted, so every instance and the scheduler read the same rows.
    expect(await appsMetadataRepo.listIndexEntriesByWorkspace(WS)).toHaveLength(
      3,
    );
    const head = await appsMetadataRepo.findIndexHeadByWorkspace(WS);
    expect(head?.sha).toBe(snapshot.sha);
  });

  it("resolves a ref by id, by path (with or without apps/), and by slug", async () => {
    const b = (await resolveAppRef(WS, B_ID))!;
    expect(b.path).toBe("apps/Sales/CH/b");
    expect((await resolveAppRef(WS, "apps/Sales/CH/b"))?.appId).toBe(B_ID);
    expect((await resolveAppRef(WS, "Sales/CH/b"))?.appId).toBe(B_ID);
    expect((await resolveAppRef(WS, "b"))?.appId).toBe(B_ID);
    expect((await resolveAppRef(WS, "a"))?.path).toBe("apps/a");
    expect(await resolveAppRef(WS, "nope")).toBeNull();
    // A shared slug is ambiguous unless one of them is the top-level app.
    await externalCommit({ "apps/Other/a/mako.json": manifest("Other A") });
    expect((await resolveAppRef(WS, "a"))?.path).toBe("apps/a");
    await externalCommit({ "apps/Other/b/mako.json": manifest("Other B") });
    expect(await resolveAppRef(WS, "b")).toBeNull();
    expect((await resolveAppRef(WS, "Other/b"))?.path).toBe("apps/Other/b");
  });

  it("drops rows whose folder left main, and follows a manual git mv by id", async () => {
    await loadAppsIndex(WS);
    await externalCommit({}, [
      "apps/a/mako.json",
      "apps/a/src/main.tsx",
      "apps/a/fixtures/mako.json",
    ]);
    let snapshot = await loadAppsIndex(WS);
    expect(snapshot.apps.map(a => a.slug)).toEqual(["b", "c"]);

    // A `git mv` from a laptop: b's manifest carries its id, so the row
    // (and any project row) follows it to the new path.
    const row = await ensureProjectRow(
      (await resolveProjectRef(WS, B_ID))!,
      USER,
    );
    expect(row.path).toBe("apps/Sales/CH/b");
    await externalCommit(
      {
        "apps/Ops/b/mako.json": manifest("B", B_ID),
        "apps/Ops/b/bindings/rows.sql":
          "-- connection: c1\n-- schedule: 0 * * * *\nselect 1\n",
      },
      ["apps/Sales/CH/b/mako.json", "apps/Sales/CH/b/bindings/rows.sql"],
      "git mv apps/Sales/CH/b apps/Ops/b",
    );
    snapshot = await loadAppsIndex(WS);
    expect(snapshot.apps.find(a => a.appId === B_ID)?.path).toBe("apps/Ops/b");
    expect((await appsMetadataRepo.findProjectById(B_ID))?.path).toBe(
      "apps/Ops/b",
    );
  });

  it("does not let a copied folder steal its source's id", async () => {
    await loadAppsIndex(WS);
    await externalCommit({ "apps/b-copy/mako.json": manifest("B copy", B_ID) });
    const snapshot = await loadAppsIndex(WS);
    const original = snapshot.apps.find(a => a.path === "apps/Sales/CH/b")!;
    const copy = snapshot.apps.find(a => a.path === "apps/b-copy")!;
    expect(original.appId).toBe(B_ID);
    expect(copy.appId).toBe(derivedAppId(WS, "b-copy").toHexString());
    expect(copy.duplicateOf).toBe(B_ID);

    // Stamping gives the copy an identity of its own.
    await stampAppId(WS, copy, { userId: USER });
    const stamped = parseAppManifest(
      await fileAt("apps/b-copy/mako.json"),
      "b-copy",
    );
    expect(stamped.id).toBe(copy.appId);
    const after = (await loadAppsIndex(WS)).apps.find(
      a => a.path === "apps/b-copy",
    )!;
    expect(after.duplicateOf).toBeUndefined();
    expect(after.hasManifestId).toBe(true);
  });
});

describe("moves", () => {
  it("keep the id: stamped into the manifest when missing, and the project row follows", async () => {
    const a = (await resolveProjectRef(WS, "a"))!;
    const id = a._id.toString();
    expect(id).toBe(derivedAppId(WS, "a").toHexString());
    const row = await ensureProjectRow(a, USER);
    expect(row.path).toBe("apps/a");

    const moved = await moveProject(
      a,
      { scope: "workspace", folderSegments: ["Sales"] },
      { userId: USER },
    );
    expect(moved).toEqual({ from: "apps/a", to: "apps/Sales/a" });
    expect(await fileAt("apps/a/mako.json")).toBeNull();
    expect(
      parseAppManifest(await fileAt("apps/Sales/a/mako.json"), "a").id,
    ).toBe(id);
    // The nested fixture manifest moved along, untouched, and is still not an app.
    expect(await fileAt("apps/Sales/a/fixtures/mako.json")).not.toBeNull();
    const snapshot = await loadAppsIndex(WS);
    expect(snapshot.apps.find(x => x.appId === id)?.path).toBe("apps/Sales/a");
    expect(snapshot.apps.map(x => x.slug).sort()).toEqual(["a", "b", "c"]);
    expect((await appsMetadataRepo.findProjectById(id))?.path).toBe(
      "apps/Sales/a",
    );
    // Every ref still resolves to the same app.
    expect((await resolveProjectRef(WS, id))?._id.toString()).toBe(id);
    expect((await resolveProjectRef(WS, "apps/Sales/a"))?._id.toString()).toBe(
      id,
    );
    expect((await resolveProjectRef(WS, "a"))?._id.toString()).toBe(id);
  });

  it("leave the tree oid alone when the manifest already has an id, so nothing rebuilds", async () => {
    const before = await resolveCommit(repoDirFor(WS), MAIN);
    const oid = await treeOidOf("apps/Sales/CH/b");
    const b = (await resolveProjectRef(WS, B_ID))!;
    await moveProject(b, {
      scope: "workspace",
      folderSegments: ["Ops"],
      slug: "b-renamed",
    });
    expect(await treeOidOf("apps/Ops/b-renamed")).toBe(oid);
    expect(
      await globFiles(b, "bindings/*.sql", undefined, undefined, before!),
    ).toEqual(["bindings/rows.sql"]);
    expect(
      (await readFile(b, "bindings/rows.sql", undefined, before!)).contents,
    ).toContain("select 1");
    const after = await resolveCommit(repoDirFor(WS), MAIN);
    expect(
      await appFolderChanged(WS, repoDirFor(WS), B_ID, before!, after!),
    ).toBe(false);
    await externalCommit({ "apps/Ops/b-renamed/src/new.ts": "changed" });
    const changed = await resolveCommit(repoDirFor(WS), MAIN);
    expect(
      await appFolderChanged(WS, repoDirFor(WS), B_ID, after!, changed!),
    ).toBe(true);
    await expect(
      appFolderChanged(WS, repoDirFor(WS), B_ID, "f".repeat(40), changed!),
    ).rejects.toThrow();
    expect(
      (await loadAppsIndex(WS)).apps.find(a => a.appId === B_ID)?.slug,
    ).toBe("b-renamed");
  });

  it("can file an app into (and out of) a personal tree", async () => {
    const b = (await resolveProjectRef(WS, B_ID))!;
    await moveProject(b, {
      scope: "private",
      ownerId: USER,
      folderSegments: ["Scratch"],
    });
    let row = (await loadAppsIndex(WS)).apps.find(a => a.appId === B_ID)!;
    expect(row.path).toBe(`users/${HANDLE}/apps/Scratch/b`);
    expect(row.scope).toBe("private");
    expect((await resolveProjectRef(WS, B_ID))?.access).toBe("private");
    await moveProject(b, { scope: "workspace", folderSegments: [] });
    row = (await loadAppsIndex(WS)).apps.find(a => a.appId === B_ID)!;
    expect(row.path).toBe("apps/b");
    expect(row.scope).toBe("workspace");
  });

  it("refuse to land on an occupied path or inside another app", async () => {
    const b = (await resolveProjectRef(WS, B_ID))!;
    await expect(
      moveProject(b, { scope: "workspace", folderSegments: [], slug: "a" }),
    ).rejects.toThrow(/already exists/);
    await expect(
      moveProject(b, { scope: "workspace", folderSegments: ["a"] }),
    ).rejects.toThrow(/is an app, not a folder/);
    await expect(
      moveProject(b, {
        scope: "workspace",
        folderSegments: ["Empty"],
        slug: "../x",
      }),
    ).rejects.toThrow(/Invalid/);
  });
});

describe("folders", () => {
  it("are created as .gitkeep markers, renamed with their apps, and deleted only when empty", async () => {
    await createAppFolder(
      WS,
      { scope: "workspace", folderSegments: ["Marketing"] },
      { userId: USER },
    );
    expect(await fileAt("apps/Marketing/.gitkeep")).toBe("");
    expect((await loadAppsIndex(WS)).folders).toContain("apps/Marketing");
    await expect(
      createAppFolder(WS, {
        scope: "workspace",
        folderSegments: ["Marketing"],
      }),
    ).rejects.toThrow(/already exists/);

    const moved = await moveAppFolder(
      WS,
      { scope: "workspace", folderSegments: ["Sales"] },
      { scope: "workspace", folderSegments: ["Revenue"] },
      { userId: USER },
    );
    expect(moved).toEqual({ from: "apps/Sales", to: "apps/Revenue", apps: 1 });
    const snapshot = await loadAppsIndex(WS);
    expect(snapshot.apps.find(a => a.appId === B_ID)?.path).toBe(
      "apps/Revenue/CH/b",
    );
    expect(snapshot.folders).toEqual([
      "apps/Empty",
      "apps/Marketing",
      "apps/Revenue",
      "apps/Revenue/CH",
    ]);

    await expect(
      deleteAppFolder(WS, { scope: "workspace", folderSegments: ["Revenue"] }),
    ).rejects.toThrow(/still holds 1 app/);
    await deleteAppFolder(WS, {
      scope: "workspace",
      folderSegments: ["Empty"],
    });
    expect(await fileAt("apps/Empty/.gitkeep")).toBeNull();
    expect((await loadAppsIndex(WS)).folders).not.toContain("apps/Empty");
  });

  it("a folder move stamps ids into every un-stamped app it carries", async () => {
    await externalCommit({ "apps/Sales/d/mako.json": manifest("D") });
    const dId = derivedAppId(WS, "Sales/d").toHexString();
    await moveAppFolder(
      WS,
      { scope: "workspace", folderSegments: ["Sales"] },
      { scope: "workspace", folderSegments: ["Revenue"] },
    );
    expect(
      parseAppManifest(await fileAt("apps/Revenue/d/mako.json"), "d").id,
    ).toBe(dId);
    expect(
      (await loadAppsIndex(WS)).apps.find(a => a.appId === dId)?.path,
    ).toBe("apps/Revenue/d");
  });
});

describe("identity across laptop moves", () => {
  it("follows an UNSTAMPED legacy app by tree oid when its folder is renamed from a checkout", async () => {
    // `apps/a` predates manifest ids: its identity is derived from its
    // path, and nothing in git names it. A laptop `git mv` keeps the tree.
    const aId = derivedAppId(WS, "a").toHexString();
    await loadAppsIndex(WS);
    const row = await ensureProjectRow(
      (await resolveProjectRef(WS, "a"))!,
      USER,
    );
    expect(row.path).toBe("apps/a");
    const oid = await treeOidOf("apps/a");
    const before = (await resolveCommit(repoDirFor(WS), MAIN))!;
    await externalCommit(
      {
        "apps/Sales/a/mako.json": manifest("A"),
        "apps/Sales/a/src/main.tsx": "export {}\n",
        "apps/Sales/a/fixtures/mako.json": manifest("Not an app"),
      },
      ["apps/a/mako.json", "apps/a/src/main.tsx", "apps/a/fixtures/mako.json"],
      "git mv apps/a apps/Sales/a",
    );
    const snapshot = await loadAppsIndex(WS);
    const moved = snapshot.apps.find(a => a.path === "apps/Sales/a");
    expect(moved?.appId).toBe(aId);
    expect(moved?.hasManifestId).toBe(false);
    expect(snapshot.apps.some(a => a.path === "apps/a")).toBe(false);
    expect((await appsMetadataRepo.findProjectById(aId))?.path).toBe(
      "apps/Sales/a",
    );
    expect(await treeOidOf("apps/Sales/a")).toBe(oid);
    // Deploy-on-push sees the same app with the same tree: nothing to do.
    const after = (await resolveCommit(repoDirFor(WS), MAIN))!;
    expect(await appFolderChanged(WS, repoDirFor(WS), aId, before, after)).toBe(
      false,
    );
  });

  it("gives a plain COPY of an unstamped app its own id while the original stays", async () => {
    const aId = derivedAppId(WS, "a").toHexString();
    await loadAppsIndex(WS);
    await externalCommit({
      "apps/a-copy/mako.json": manifest("A"),
      "apps/a-copy/src/main.tsx": "export {}\n",
      "apps/a-copy/fixtures/mako.json": manifest("Not an app"),
    });
    const snapshot = await loadAppsIndex(WS);
    expect(snapshot.apps.find(a => a.path === "apps/a")?.appId).toBe(aId);
    const copy = snapshot.apps.find(a => a.path === "apps/a-copy");
    expect(copy?.appId).toBe(derivedAppId(WS, "a-copy").toHexString());
    expect(copy?.duplicateOf).toBeUndefined();
  });

  it("survives two stamped apps swapping folders in one commit", async () => {
    const d = await createProject({
      workspaceId: WS,
      title: "D",
      userId: USER,
      folder: { scope: "workspace", folderSegments: [] },
    });
    const dId = d._id.toString();
    const dManifest = (await fileAt("apps/d/mako.json"))!;
    const bManifest = (await fileAt("apps/Sales/CH/b/mako.json"))!;
    await ensureProjectRow((await resolveProjectRef(WS, B_ID))!, USER);
    // git mv apps/d tmp; git mv apps/Sales/CH/b apps/d; git mv tmp apps/Sales/CH/b
    await externalCommit(
      {
        "apps/d/mako.json": bManifest,
        "apps/d/bindings/rows.sql":
          "-- connection: c1\n-- schedule: 0 * * * *\nselect 1\n",
        "apps/Sales/CH/b/mako.json": dManifest,
      },
      ["apps/Sales/CH/b/bindings/rows.sql"],
      "swap b and d",
    );
    const snapshot = await loadAppsIndex(WS);
    expect(snapshot.apps.find(a => a.appId === B_ID)?.path).toBe("apps/d");
    expect(snapshot.apps.find(a => a.appId === dId)?.path).toBe(
      "apps/Sales/CH/b",
    );
    expect((await appsMetadataRepo.findProjectById(B_ID))?.path).toBe("apps/d");
    expect((await appsMetadataRepo.findProjectById(dId))?.path).toBe(
      "apps/Sales/CH/b",
    );
  });

  it("frees a legacy row's path when a stamped manifest with another id lands there", async () => {
    const aId = derivedAppId(WS, "a").toHexString();
    await loadAppsIndex(WS);
    await ensureProjectRow((await resolveProjectRef(WS, "a"))!, USER);
    const newId = new Types.ObjectId().toHexString();
    await externalCommit({ "apps/a/mako.json": manifest("A2", newId) });
    const snapshot = await loadAppsIndex(WS);
    expect(snapshot.apps.find(a => a.path === "apps/a")?.appId).toBe(newId);
    expect((await appsMetadataRepo.findProjectById(aId))?.path).toBeUndefined();
    // The new identity can now take the folder's state row.
    const row = await ensureProjectRow(
      (await resolveProjectRef(WS, newId))!,
      USER,
    );
    expect(row.path).toBe("apps/a");
  });

  it("never rebuilds the index backwards from an instance whose main is behind", async () => {
    const before = (await resolveCommit(repoDirFor(WS), MAIN))!;
    await externalCommit({ "apps/new/mako.json": manifest("New") });
    const fresh = await loadAppsIndex(WS);
    expect(fresh.apps.some(a => a.path === "apps/new")).toBe(true);
    // Another instance, still on the older commit, serves a read.
    await runGit(["-C", repoDirFor(WS), "update-ref", MAIN, before]);
    invalidateAppsIndexCache(WS);
    const stale = await loadAppsIndex(WS);
    expect(stale.sha).toBe(fresh.sha);
    expect(stale.apps.some(a => a.path === "apps/new")).toBe(true);
    expect((await appsMetadataRepo.findIndexHeadByWorkspace(WS))?.sha).toBe(
      fresh.sha,
    );
  });
});

describe("schema bump during a rolling deploy", () => {
  it("rebuilds at the indexed commit, not backwards, when this clone is behind", async () => {
    const before = (await resolveCommit(repoDirFor(WS), MAIN))!;
    await externalCommit({ "apps/new/mako.json": manifest("New") });
    const fresh = await loadAppsIndex(WS);
    // An older revision wrote the head: its schema version is not ours.
    await pg.db
      .update(appIndexHeads)
      .set({ schemaVersion: 3 })
      .where(eq(appIndexHeads.workspaceId, objectIdToUuid(WS)));
    // This instance's clone is still on the older commit.
    await runGit(["-C", repoDirFor(WS), "update-ref", MAIN, before]);
    invalidateAppsIndexCache(WS);
    const rebuilt = await loadAppsIndex(WS);
    expect(rebuilt.sha).toBe(fresh.sha);
    expect(rebuilt.apps.some(a => a.path === "apps/new")).toBe(true);
    const head = await appsMetadataRepo.findIndexHeadByWorkspace(WS);
    expect(head?.sha).toBe(fresh.sha);
    expect(head?.schemaVersion).not.toBe(3);
  });
});

describe("identity across laptop moves, second round", () => {
  it("follows an unstamped legacy app that was moved AND edited in one push (git rename detection)", async () => {
    const aId = derivedAppId(WS, "a").toHexString();
    await loadAppsIndex(WS);
    await ensureProjectRow((await resolveProjectRef(WS, "a"))!, USER);
    const before = (await resolveCommit(repoDirFor(WS), MAIN))!;
    await externalCommit(
      {
        "apps/Sales/a/mako.json": manifest("A"),
        "apps/Sales/a/src/main.tsx": "export const edited = true;\n",
        "apps/Sales/a/fixtures/mako.json": manifest("Not an app"),
      },
      ["apps/a/mako.json", "apps/a/src/main.tsx", "apps/a/fixtures/mako.json"],
      "git mv apps/a apps/Sales/a + edit",
    );
    const snapshot = await loadAppsIndex(WS);
    const moved = snapshot.apps.find(a => a.path === "apps/Sales/a");
    expect(moved?.appId).toBe(aId);
    expect((await appsMetadataRepo.findProjectById(aId))?.path).toBe(
      "apps/Sales/a",
    );
    // Edited, so it IS changed — under the same id, never as a new app.
    const after = (await resolveCommit(repoDirFor(WS), MAIN))!;
    expect(await appFolderChanged(WS, repoDirFor(WS), aId, before, after)).toBe(
      true,
    );
  });

  it("stamps an id once: a second stamp writes no commit", async () => {
    await loadAppsIndex(WS);
    await externalCommit({ "apps/b-copy/mako.json": manifest("B copy", B_ID) });
    const copy = (await loadAppsIndex(WS)).apps.find(
      a => a.path === "apps/b-copy",
    )!;
    await stampAppId(WS, copy, { userId: USER });
    const once = await resolveCommit(repoDirFor(WS), MAIN);
    const stamped = (await loadAppsIndex(WS)).apps.find(
      a => a.path === "apps/b-copy",
    )!;
    await stampAppId(WS, stamped, { userId: USER });
    expect(await resolveCommit(repoDirFor(WS), MAIN)).toBe(once);
  });

  it("refuses to scaffold inside another app", async () => {
    await expect(
      createProject({
        workspaceId: WS,
        title: "Inner",
        userId: USER,
        folder: { scope: "workspace", folderSegments: ["Sales", "CH", "b"] },
      }),
    ).rejects.toThrow(/is an app, not a folder/);
  });

  it("rewrites a pre-npm file: SDK dependency when the app moves deeper", async () => {
    await externalCommit({
      "apps/a/package.json": JSON.stringify(
        {
          name: "a",
          dependencies: { "@makoai/app-sdk": "file:../../packages/app-sdk" },
        },
        null,
        2,
      ),
    });
    const a = (await resolveProjectRef(WS, "a"))!;
    await moveProject(a, { scope: "workspace", folderSegments: ["Sales"] });
    const pkg = JSON.parse(
      (await fileAt("apps/Sales/a/package.json")) ?? "{}",
    ) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies["@makoai/app-sdk"]).toMatch(/^\^\d/);
  });
});

describe("visibility follows the tree", () => {
  it("a workspace app filed into a personal tree becomes private, and public again on the way back", async () => {
    const a = (await resolveProjectRef(WS, "a"))!;
    await ensureProjectRow(a, USER);
    await moveProject(
      a,
      { scope: "private", ownerId: USER, folderSegments: [] },
      { userId: USER },
    );
    let row = (await appsMetadataRepo.findProjectById(a._id.toString()))!;
    expect(row.path).toBe(`users/${HANDLE}/apps/a`);
    expect(row.access).toBe("private");
    expect(row.owner_id).toBe(USER);
    expect(canReadResource(row, "someone-else", "member")).toBe(false);
    await moveProject(
      (await resolveProjectRef(WS, a._id.toString()))!,
      { scope: "workspace", folderSegments: [] },
      { userId: USER },
    );
    row = (await appsMetadataRepo.findProjectById(a._id.toString()))!;
    expect(row.path).toBe("apps/a");
    expect(row.access).toBe("workspace");
  });

  it("a laptop move into a personal tree is private too", async () => {
    const aId = derivedAppId(WS, "a").toHexString();
    await loadAppsIndex(WS);
    await ensureProjectRow((await resolveProjectRef(WS, "a"))!, USER);
    await externalCommit(
      {
        [`users/${HANDLE}/apps/a/mako.json`]: manifest("A"),
        [`users/${HANDLE}/apps/a/src/main.tsx`]: "export {}\n",
        [`users/${HANDLE}/apps/a/fixtures/mako.json`]: manifest("Not an app"),
      },
      ["apps/a/mako.json", "apps/a/src/main.tsx", "apps/a/fixtures/mako.json"],
    );
    await loadAppsIndex(WS);
    const row = (await appsMetadataRepo.findProjectById(aId))!;
    expect(row.path).toBe(`users/${HANDLE}/apps/a`);
    expect(row.access).toBe("private");
    expect(row.owner_id).toBe(USER);
  });
});

describe("ambiguous slugs", () => {
  it("resolve to nothing rather than to whichever row the database returns first", async () => {
    await externalCommit({ "apps/Ops/c/mako.json": manifest("Ops C") });
    await loadAppsIndex(WS);
    // "c" now names users/<HANDLE>/apps/c and apps/Ops/c; neither is top-level.
    await ensureProjectRow((await resolveProjectRef(WS, "apps/Ops/c"))!, USER);
    expect(await resolveProjectRef(WS, "c")).toBeNull();
    expect((await resolveProjectRef(WS, "apps/Ops/c"))?.path).toBe(
      "apps/Ops/c",
    );
  });
});

describe("folder names", () => {
  it("accept non-ASCII letters, so apps/café is listed and manageable", async () => {
    await externalCommit({ "apps/café/mako.json": manifest("Café") });
    const snapshot = await loadAppsIndex(WS);
    expect(snapshot.apps.find(a => a.path === "apps/café")?.slug).toBe("café");
  });
});

describe("createProject", () => {
  it("scaffolds into a folder with the row's id in the manifest", async () => {
    const project = await createProject({
      workspaceId: WS,
      title: "Hello",
      userId: USER,
      folder: { scope: "workspace", folderSegments: ["Sales", "CH"] },
    });
    expect(project.path).toBe("apps/Sales/CH/hello");
    expect(project.access).toBe("workspace");
    expect((await resolveProjectRef(WS, project._id.toString()))?.access).toBe(
      "workspace",
    );
    const m = parseAppManifest(
      await fileAt("apps/Sales/CH/hello/mako.json"),
      "hello",
    );
    expect(m.id).toBe(project._id.toString());
    const pkg = JSON.parse(
      (await fileAt("apps/Sales/CH/hello/package.json")) ?? "{}",
    ) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies["@makoai/app-sdk"]).toMatch(/^\^\d/);
    expect(
      (await loadAppsIndex(WS)).apps.find(
        a => a.appId === project._id.toString(),
      )?.hasManifestId,
    ).toBe(true);

    // A second "Hello" in the same folder gets -2; in another folder, not.
    const second = await createProject({
      workspaceId: WS,
      title: "Hello",
      userId: USER,
      folder: { scope: "workspace", folderSegments: ["Sales", "CH"] },
    });
    expect(second.slug).toBe("hello-2");
    const personal = await createProject({
      workspaceId: WS,
      title: "Hello",
      userId: USER,
      folder: { scope: "private", folderSegments: [] },
    });
    expect(personal.path).toBe(`users/${HANDLE}/apps/hello`);
    expect((await resolveProjectRef(WS, personal._id.toString()))?.access).toBe(
      "private",
    );
  });
});
