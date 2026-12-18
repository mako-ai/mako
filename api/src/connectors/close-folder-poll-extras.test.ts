/**
 * What the Close folder (`connectors/close/`) reads by polling, which the
 * deleted in-process connector got only from webhooks (the harness's
 * `FOLDER_ONLY`):
 *
 * - `custom_fields` reads all 6 custom-field lists, activity and
 *   custom-object fields included, each typed;
 * - `users` reads the organization's memberships: `is_active` on every
 *   user, and a deactivated user marked deleted with name and email kept.
 *
 * It runs the folder's own modules against the harness's Close emulator
 * over the synthetic dataset (users 6 and 7 deactivated), then the users
 * rows through the box path's schema translation and the engine's payload
 * normalization, to the columns the warehouse writes. Nothing calls Close.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  FOLDER,
  FOLDER_ONLY,
  startRecordingServer,
  withoutFolderOnly,
} from "../../../connectors/close/fixtures/harness.mjs";
import { buildDataset } from "../../../connectors/close/fixtures/dataset.mjs";
import { jsonSchemaToEntitySchema } from "./workspace/spec-translation";
import { normalizePayloadBySchema } from "../sync-cdc/normalization";

/** The folder's modules: they import with `.ts` extensions. */
const load = (file: string) =>
  import(pathToFileURL(path.join(FOLDER, file)).href);

type Row = Record<string, unknown>;
interface Client {
  get<T = any>(endpoint: string, params?: Record<string, unknown>): Promise<T>;
}

let createCloseClient: (options: {
  apiKey: string;
  baseUrl: string;
  minDelayMs: number;
}) => Client;
let readMembershipStatus: (api: Client) => Promise<Map<string, boolean>>;
let withMembershipStatus: (
  records: unknown[],
  status: Map<string, boolean>,
) => Row[];
let readAllCustomFields: (
  api: Client,
  log: (message: string) => void,
) => Promise<Row[]>;
let readCustomObjectEvents: (options: {
  api: Client;
  fillApi: Client;
  since?: Date;
  pageSize: number;
  pause: () => Promise<void>;
  startActionIndex?: number;
  startCursor?: string;
  log?: (message: string) => void;
}) => AsyncGenerator<{
  records: Row[];
  state: Record<string, unknown>;
  hasMore: boolean;
}>;
let readDeleteEvents: (options: {
  api: Client;
  entity: string;
  objectType: string;
  since: Date;
  pageSize: number;
  pause: () => Promise<void>;
  startCursor?: string;
}) => AsyncGenerator<{
  records: Row[];
  state: Record<string, unknown>;
  hasMore: boolean;
}>;
let closeJsonSchema: (entity: string) => Record<string, unknown>;

type Server = Awaited<ReturnType<typeof startRecordingServer>>;
let server: Server;
const dataset = buildDataset() as {
  lists: Record<string, Row[]>;
  organization: {
    memberships: Array<{ user_id: string }>;
    inactive_memberships: Array<{ user_id: string }>;
  };
};

const client = (apiKey: string, baseUrl = server.url) =>
  createCloseClient({ apiKey, baseUrl, minDelayMs: 0 });

before(async () => {
  ({ createCloseClient } = await load("client.ts"));
  ({ readMembershipStatus, withMembershipStatus } =
    await load("memberships.ts"));
  ({ readAllCustomFields } = await load("lists.ts"));
  ({ readCustomObjectEvents, readDeleteEvents } = await load("events.ts"));
  ({ closeJsonSchema } = await load("schema.ts"));
  server = await startRecordingServer(dataset);
});

after(async () => {
  await server?.close();
});

void test("users: is_active from the memberships, deactivated users marked deleted", async () => {
  const api = client("api_test_memberships");
  const status = await readMembershipStatus(api);
  const users = dataset.lists["/user/"];
  const rows = withMembershipStatus(users, status);

  assert.equal(rows.length, 7);
  const inactive = new Set(
    dataset.organization.inactive_memberships.map(m => m.user_id),
  );
  assert.equal(inactive.size, 2);
  for (const [i, row] of rows.entries()) {
    const deactivated = inactive.has(String(row.id));
    assert.equal(row.is_active, !deactivated, String(row.id));
    assert.equal(row.is_deleted, deactivated ? true : undefined);
    // The user's own `date_updated`: stable from one poll to the next. Null
    // on every other user, so a reactivation clears the mark.
    assert.equal(
      row._mako_deleted_at,
      deactivated ? users[i].date_updated : null,
    );
    // Real data stays: a deactivated user keeps name and email.
    assert.equal(row.first_name, users[i].first_name);
    assert.equal(row.email, users[i].email);
  }
  // `/me/` for the organization, then one organization read.
  assert.deepEqual(server.requests("api_test_memberships"), [
    "GET /me/",
    "GET /organization/orga_fixture000000000000000000000000000000/?_fields=id,memberships,inactive_memberships",
  ]);
  // The input rows are not mutated.
  assert.equal("is_active" in users[0], false);
});

void test("users: a user in neither membership list has is_active null", () => {
  const rows = withMembershipStatus(
    [{ id: "user_other" }, { id: "user_a" }],
    new Map([["user_a", true]]),
  );
  assert.deepEqual(rows, [
    { id: "user_other", is_active: null, _mako_deleted_at: null },
    { id: "user_a", is_active: true, _mako_deleted_at: null },
  ]);
});

void test("users: the deleted mark is the same on every poll", () => {
  const user = { id: "user_b", date_updated: "2026-09-25T08:00:44+00:00" };
  const status = new Map([["user_b", false]]);
  const first = withMembershipStatus([user], status);
  const second = withMembershipStatus([user], status);
  assert.deepEqual(first, second);
  assert.equal(first[0]._mako_deleted_at, user.date_updated);
});

/** A Close that answers `/me/` and fails `/organization/` with `status`. */
async function failingClose(status: number) {
  const srv = http.createServer((req, res) => {
    const body =
      req.url?.startsWith("/api/v1/me/") === true
        ? { organizations: [{ id: "orga_x" }] }
        : { error: "nope" };
    res.writeHead(req.url?.startsWith("/api/v1/me/") ? 200 : status, {
      "content-type": "application/json",
    });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/api/v1`,
    close: () => new Promise(resolve => srv.close(resolve)),
  };
}

void test("users: a membership read that fails fails the chunk, 403 and 404 included", async () => {
  // A row without the status would reset is_deleted to false in the
  // warehouse, un-deleting every deactivated user.
  for (const status of [401, 403, 404]) {
    const close = await failingClose(status);
    try {
      await assert.rejects(
        readMembershipStatus(client(`api_test_${status}`, close.url)),
        String(status),
      );
    } finally {
      await close.close();
    }
  }
});

void test("users: the deleted mark reaches the warehouse columns through the box path", () => {
  const schema = jsonSchemaToEntitySchema("users", {
    name: "users",
    json_schema: closeJsonSchema("users"),
  } as any);
  assert.equal(schema.fields.is_active?.type, "boolean");
  const DEACTIVATED_AT = "2026-09-25T08:00:44.000Z";
  const [active, deactivated] = withMembershipStatus(
    [
      { id: "user_a" },
      { id: "user_b", first_name: "B", date_updated: DEACTIVATED_AT },
    ],
    new Map([
      ["user_a", true],
      ["user_b", false],
    ]),
  ).map(row => normalizePayloadBySchema(row, schema).payload);

  // Every column on the active row too, so an upsert clears a stale mark.
  assert.equal(active.is_active, true);
  assert.equal(active.is_deleted, false);
  assert.ok("_mako_deleted_at" in active);
  assert.equal(active._mako_deleted_at, null);
  assert.equal(active.deleted_at, null);

  assert.equal(deactivated.is_active, false);
  assert.equal(deactivated.is_deleted, true);
  assert.equal(
    new Date(deactivated._mako_deleted_at as string).toISOString(),
    DEACTIVATED_AT,
  );
  assert.equal(
    new Date(deactivated.deleted_at as string).toISOString(),
    DEACTIVATED_AT,
  );
  assert.equal(deactivated.first_name, "B");
});

void test("custom_fields: all 6 lists, activity and custom-object fields typed", async () => {
  const rows = await readAllCustomFields(client("api_test_cf"), () => {});
  const byType = (type: string) =>
    rows.filter(row => row.custom_field_type === type).map(row => row.id);
  for (const [type, route] of [
    ["lead", "/custom_field/lead/"],
    ["contact", "/custom_field/contact/"],
    ["opportunity", "/custom_field/opportunity/"],
    ["shared", "/custom_field/shared/"],
    ["activity", "/custom_field/activity/"],
    ["custom_object", "/custom_field/custom_object_type/"],
  ]) {
    const expected = dataset.lists[route].map(f => f.id);
    assert.ok(expected.length > 0, route);
    assert.deepEqual(byType(type), expected, type);
  }
  assert.deepEqual(server.requests("api_test_cf"), [
    "GET /custom_field/lead/",
    "GET /custom_field/contact/",
    "GET /custom_field/opportunity/",
    "GET /custom_field/shared/",
    "GET /custom_field/activity/",
    "GET /custom_field/custom_object_type/",
  ]);
});

void test("the harness holds the folder's extras apart and requires them", () => {
  assert.deepEqual(Object.keys(FOLDER_ONLY).sort(), ["custom_fields", "users"]);
  const inProcess = {
    rows: [{ id: "u1", first_name: "A" }],
    chunks: [],
    requests: ["GET /user/?_limit=100&_skip=0"],
  };
  const folder = {
    rows: [
      { id: "u1", first_name: "A", is_active: true, _mako_deleted_at: null },
    ],
    chunks: [],
    requests: [
      "GET /me/",
      "GET /organization/o/?_fields=x",
      "GET /user/?_limit=100&_skip=0",
    ],
  };
  const { run, folderOnly } = withoutFolderOnly("users", folder);
  assert.deepEqual(run.rows, inProcess.rows);
  assert.deepEqual(run.requests, inProcess.requests);
  assert.deepEqual(folderOnly, {
    rows: 0,
    columns: ["is_active", "_mako_deleted_at"],
    requests: 2,
    ok: true,
  });
  // Without the membership read, the extras are missing: not ok.
  const bare = withoutFolderOnly("users", {
    ...folder,
    rows: inProcess.rows,
    requests: inProcess.requests,
  });
  assert.equal(bare.folderOnly?.ok, false);
  // Activity fields are dropped from the comparison, and required.
  const cf = withoutFolderOnly("custom_fields", {
    rows: [
      { id: "cf_1", custom_field_type: "lead" },
      { id: "cf_2", custom_field_type: "activity" },
    ],
    chunks: [],
    requests: ["GET /custom_field/lead/", "GET /custom_field/activity/"],
  });
  assert.deepEqual(
    cf.run.rows.map(r => r.id),
    ["cf_1"],
  );
  assert.equal(cf.folderOnly?.ok, true);
  assert.equal(withoutFolderOnly("groups", folder).folderOnly, undefined);
});

void test("custom_objects: polls /event/ + GET /custom_object/{id}/ and emits tombstones", async () => {
  const api = client("api_test_custom_objects");
  const batches: Array<{
    records: Row[];
    state: Record<string, unknown>;
    hasMore: boolean;
  }> = [];
  for await (const batch of readCustomObjectEvents({
    api,
    fillApi: api,
    pageSize: 2,
    pause: async () => {},
  })) {
    batches.push(batch);
  }
  // 3 actions walked in order: created (1 row), updated (1 row), deleted (1 tombstone).
  assert.equal(batches.length, 3);
  assert.equal(batches[0].hasMore, true);
  assert.deepEqual(batches[0].state, { actionIndex: 1 });
  assert.equal(batches[1].hasMore, true);
  assert.deepEqual(batches[1].state, { actionIndex: 2 });
  assert.equal(batches[2].hasMore, false);
  assert.deepEqual(batches[2].state, {});

  const rows = batches.flatMap(b => b.records);
  assert.equal(rows.length, 3);
  // First 2 are live objects (created -> Stack 002, updated -> Stack 001).
  assert.equal(rows[0].name, "Commercial Stack 002");
  assert.equal(rows[0]._mako_deleted_at, null);
  assert.equal(rows[0].is_deleted, undefined);
  assert.equal(rows[1].name, "Commercial Stack 001");
  assert.equal(rows[1]._mako_deleted_at, null);
  // 3rd is a deleted tombstone with previous_data preserved.
  assert.equal(rows[2].name, "Deleted Stack 003");
  assert.equal(rows[2].is_deleted, true);
  assert.equal(rows[2]._mako_deleted_at, "2026-10-22T08:00:00.000Z");
  assert.equal(rows[2].date_updated, "2026-10-22T08:00:00.000Z");

  // Every /event/ request passed BOTH object_type and action.
  const eventReqs = server
    .requests("api_test_custom_objects")
    .filter(r => r.startsWith("GET /event/"));
  assert.equal(eventReqs.length, 3);
  assert.ok(
    eventReqs.every(
      r => r.includes("object_type=custom_object") && r.includes("action="),
    ),
  );

  // Verify warehouse schema normalization for both live and tombstone rows.
  const schema = jsonSchemaToEntitySchema("custom_objects", {
    name: "custom_objects",
    json_schema: closeJsonSchema("custom_objects"),
  } as any);
  const liveNorm = normalizePayloadBySchema(rows[0], schema).payload;
  assert.equal(liveNorm.is_deleted, false);
  assert.equal(liveNorm._mako_deleted_at, null);
  const delNorm = normalizePayloadBySchema(rows[2], schema).payload;
  assert.equal(delNorm.is_deleted, true);
  assert.equal(
    new Date(delNorm._mako_deleted_at as string).toISOString(),
    "2026-10-22T08:00:00.000Z",
  );
  assert.equal(
    new Date(delNorm.deleted_at as string).toISOString(),
    "2026-10-22T08:00:00.000Z",
  );
});

void test("custom_objects: deduplicates page events, tombstones 404s, skips bad ids, throws on 500", async () => {
  const calls: string[] = [];
  const srv = http.createServer((req, res) => {
    const url = req.url ?? "/";
    calls.push(url);
    if (url.startsWith("/api/v1/event/")) {
      const parsed = new URL(url, "http://close.local");
      const action = parsed.searchParams.get("action");
      res.writeHead(200, { "content-type": "application/json" });
      if (action === "updated") {
        res.end(
          JSON.stringify({
            data: [
              // Older edit + newer edit of same object -> only 1 GET
              {
                id: "ev_a",
                object_type: "custom_object",
                object_id: "cobj_live1",
                action: "updated",
                date_updated: "2026-12-15T10:00:00Z",
              },
              {
                id: "ev_b",
                object_type: "custom_object",
                object_id: "cobj_live1",
                action: "updated",
                date_updated: "2026-12-15T11:00:00Z",
              },
              // Object deleted between event and GET -> 404 becomes tombstone
              {
                id: "ev_c",
                object_type: "custom_object",
                object_id: "cobj_gone404",
                action: "updated",
                date_updated: "2026-12-15T12:00:00Z",
                previous_data: { id: "cobj_gone404", name: "Gone" },
              },
              // Invalid path-traversal object_id -> skipped, never fetched
              {
                id: "ev_d",
                object_type: "custom_object",
                object_id: "../lead/lead_evil",
                action: "updated",
                date_updated: "2026-12-15T12:30:00Z",
              },
            ],
            cursor_next: null,
          }),
        );
      } else {
        res.end(JSON.stringify({ data: [], cursor_next: null }));
      }
      return;
    }
    if (url === "/api/v1/custom_object/cobj_live1/") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cobj_live1",
          name: "Live 1",
          "custom.cf_abc": "val",
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;
  const logs: string[] = [];
  try {
    const api = client("api_test_cobj_edge", baseUrl);
    const rows: Row[] = [];
    for await (const batch of readCustomObjectEvents({
      api,
      fillApi: api,
      since: new Date("2026-12-12T00:00:00Z"),
      pageSize: 100,
      pause: async () => {},
      log: m => logs.push(m),
    })) {
      rows.push(...batch.records);
    }
    assert.equal(rows.length, 2);
    assert.equal(rows[0].id, "cobj_live1");
    assert.equal(rows[0].custom_cf_abc, "val");
    assert.equal(rows[0]._mako_deleted_at, null);
    assert.equal(rows[1].id, "cobj_gone404");
    assert.equal(rows[1].is_deleted, true);
    assert.equal(rows[1]._mako_deleted_at, "2026-12-15T12:00:00.000Z");
    assert.equal(
      rows[1].name,
      undefined,
      "404 on updated event must not spread stale previous_data",
    );
    assert.equal(
      calls.filter(u => u.includes("cobj_live1")).length,
      1,
      "deduplicated to 1 GET",
    );
    assert.equal(
      calls.some(u => u.includes("lead_evil")),
      false,
      "invalid object_id never fetched",
    );
    assert.ok(logs.some(m => m.includes("unexpected object_id")));
  } finally {
    await new Promise(resolve => srv.close(resolve));
  }

  // Non-404 failure (e.g. 403) must fail the chunk, never silently tombstone.
  const errSrv = http.createServer((req, res) => {
    if ((req.url ?? "").startsWith("/api/v1/event/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "ev_e",
              object_type: "custom_object",
              object_id: "cobj_err403",
              action: "updated",
              date_updated: "2026-12-15T12:00:00Z",
            },
          ],
          cursor_next: null,
        }),
      );
      return;
    }
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Forbidden" }));
  });
  await new Promise<void>(resolve => errSrv.listen(0, "127.0.0.1", resolve));
  const errPort = (errSrv.address() as { port: number }).port;
  try {
    const api = client(
      "api_test_cobj_403",
      `http://127.0.0.1:${errPort}/api/v1`,
    );
    await assert.rejects(async () => {
      for await (const _ of readCustomObjectEvents({
        api,
        fillApi: api,
        pageSize: 100,
        pause: async () => {},
      })) {
        // should throw
      }
    }, /403/);
  } finally {
    await new Promise(resolve => errSrv.close(resolve));
  }
});

void test("leads: delete-tombstone polling via /event/?action=deleted reaches warehouse columns", async () => {
  const api = client("api_test_lead_deletes");
  const batches: Array<{
    records: Row[];
    state: Record<string, unknown>;
    hasMore: boolean;
  }> = [];
  for await (const batch of readDeleteEvents({
    api,
    entity: "leads",
    objectType: "lead",
    since: new Date("2026-09-01T00:00:00Z"),
    pageSize: 100,
    pause: async () => {},
  })) {
    batches.push(batch);
  }
  assert.equal(batches.length, 1);
  assert.equal(batches[0].hasMore, false);
  assert.equal(batches[0].records.length, 1);
  const row = batches[0].records[0];
  assert.equal(row.name, "Merged Away Lead");
  assert.equal(row.is_deleted, true);
  assert.equal(row._mako_deleted_at, "2026-10-25T12:00:00.000Z");
  assert.equal(row.date_updated, "2026-10-25T12:00:00.000Z");

  const schema = jsonSchemaToEntitySchema("leads", {
    name: "leads",
    json_schema: closeJsonSchema("leads"),
  } as any);
  const norm = normalizePayloadBySchema(row, schema).payload;
  assert.equal(norm.is_deleted, true);
  assert.equal(
    new Date(norm._mako_deleted_at as string).toISOString(),
    "2026-10-25T12:00:00.000Z",
  );
  assert.equal(
    new Date(norm.deleted_at as string).toISOString(),
    "2026-10-25T12:00:00.000Z",
  );
});

void test("events: multi-page cursor_next keeps date_updated__gte on page 2+, caps _limit<=50, parses naive UTC", async () => {
  const seenUrls: string[] = [];
  const srv = http.createServer((req, res) => {
    const url = req.url ?? "/";
    seenUrls.push(url);
    const parsed = new URL(url, "http://close.local");
    if (parsed.pathname === "/api/v1/event/") {
      const limit = Number(parsed.searchParams.get("_limit"));
      const cursor = parsed.searchParams.get("_cursor");
      const hasSince = parsed.searchParams.has("date_updated__gte");
      if (limit > 50 || (cursor && !hasSince)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Close /event/ contract violated" }));
        return;
      }
      const action = parsed.searchParams.get("action");
      const objectType = parsed.searchParams.get("object_type");
      res.writeHead(200, { "content-type": "application/json" });
      if (objectType === "custom_object" && action === "updated") {
        if (!cursor) {
          res.end(
            JSON.stringify({
              data: [
                {
                  id: "ev_p1",
                  object_type: "custom_object",
                  object_id: "cobj_p1",
                  action: "updated",
                  date_updated: "2026-12-15T12:48:23.395000",
                },
              ],
              cursor_next: "cur_page_2",
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            data: [
              {
                id: "ev_p2",
                object_type: "custom_object",
                object_id: "cobj_p2",
                action: "updated",
                date_updated: "2026-12-15T12:40:00.000000",
              },
            ],
            cursor_next: null,
          }),
        );
        return;
      }
      if (objectType === "lead" && action === "deleted") {
        if (!cursor) {
          res.end(
            JSON.stringify({
              data: [
                {
                  id: "ev_d1",
                  object_type: "lead",
                  object_id: "lead_del1",
                  action: "deleted",
                  date_updated: "2026-12-15T12:48:23.395000",
                },
              ],
              cursor_next: "del_page_2",
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            data: [
              {
                id: "ev_d2",
                object_type: "lead",
                object_id: "lead_del2",
                action: "deleted",
                date_updated: "2026-12-15T11:00:00.000000",
              },
            ],
            cursor_next: null,
          }),
        );
        return;
      }
      res.end(JSON.stringify({ data: [], cursor_next: null }));
      return;
    }
    const m = /^\/api\/v1\/custom_object\/(cobj_p[12])\/$/.exec(
      parsed.pathname,
    );
    if (m) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: m[1], name: `Obj ${m[1]}` }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;
  try {
    const api = client("api_test_cursor", baseUrl);
    // 1. Custom objects: pass pageSize=100 (must clamp to 50) + since, resume mid-action!
    const firstGen = readCustomObjectEvents({
      api,
      fillApi: api,
      since: new Date("2026-12-12T00:00:00Z"),
      pageSize: 100,
      pause: async () => {},
    });
    const b0 = (await firstGen.next()).value; // created (empty) -> actionIndex 1
    assert.ok(b0);
    assert.deepEqual(b0.state, { actionIndex: 1 });
    const b1 = (await firstGen.next()).value; // updated page 1 -> cursor cur_page_2
    assert.ok(b1);
    assert.equal(b1.records[0].id, "cobj_p1");
    assert.deepEqual(b1.state, { actionIndex: 1, eventCursor: "cur_page_2" });

    // Resume from saved chunk state { actionIndex: 1, eventCursor: "cur_page_2" }
    const resumed: Row[] = [];
    for await (const batch of readCustomObjectEvents({
      api,
      fillApi: api,
      since: new Date("2026-12-12T00:00:00Z"),
      pageSize: 100,
      pause: async () => {},
      startActionIndex: b1.state.actionIndex as number,
      startCursor: b1.state.eventCursor as string,
    })) {
      resumed.push(...batch.records);
    }
    assert.deepEqual(
      resumed.map(r => r.id),
      ["cobj_p2"],
    );

    // 2. Delete events: multi-page cursor + naive UTC timestamp parsed as exact UTC.
    const delGen = readDeleteEvents({
      api,
      entity: "leads",
      objectType: "lead",
      since: new Date("2026-12-12T00:00:00Z"),
      pageSize: 100,
      pause: async () => {},
    });
    const d1 = (await delGen.next()).value;
    assert.ok(d1);
    assert.equal(d1.hasMore, true);
    assert.deepEqual(d1.state, { phase: "deletes", eventCursor: "del_page_2" });
    assert.equal(d1.records[0]._mako_deleted_at, "2026-12-15T12:48:23.395Z");

    const dResumed: Row[] = [];
    for await (const batch of readDeleteEvents({
      api,
      entity: "leads",
      objectType: "lead",
      since: new Date("2026-12-12T00:00:00Z"),
      pageSize: 100,
      pause: async () => {},
      startCursor: d1.state.eventCursor as string,
    })) {
      dResumed.push(...batch.records);
    }
    assert.deepEqual(
      dResumed.map(r => r.id),
      ["lead_del2"],
    );
    assert.equal(dResumed[0]._mako_deleted_at, "2026-12-15T11:00:00.000Z");

    // Verify every /event/ call used _limit=50 and cursor calls kept date_updated__gte.
    const evUrls = seenUrls.filter(u => u.startsWith("/api/v1/event/"));
    assert.ok(evUrls.every(u => u.includes("_limit=50")));
    const cursorUrls = evUrls.filter(u => u.includes("_cursor="));
    assert.equal(cursorUrls.length, 2);
    assert.ok(cursorUrls.every(u => u.includes("date_updated__gte")));
  } finally {
    await new Promise(resolve => srv.close(resolve));
  }
});
