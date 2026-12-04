/**
 * Sync writes run at BigQuery BATCH priority, reads stay INTERACTIVE
 * (services/bigquery-job-priority.ts).
 *
 * Pins, through the real engine with a fake REST client:
 * - CDC MERGEs, hard deletes, truncates, soft-delete purges and
 *   DestinationWriter writes start a jobs.insert with priority BATCH;
 * - app bindings, consoles and agents start a jobs.query (INTERACTIVE);
 * - BQ_SYNC_WRITE_PRIORITY=INTERACTIVE puts sync writes back on jobs.query;
 * - a BATCH job queued in PENDING longer than its run budget still succeeds,
 *   and one queued past BQ_BATCH_PENDING_MAX_WAIT_MS is cancelled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const purgeMocks = vi.hoisted(() => ({
  flow: null as Record<string, unknown> | null,
  destination: null as Record<string, unknown> | null,
}));

vi.mock("../../../database/workspace-schema", async importOriginal => {
  const actual =
    await importOriginal<typeof import("../../../database/workspace-schema")>();
  return {
    ...actual,
    Flow: {
      findOne: () => ({ lean: async () => purgeMocks.flow }),
    },
  };
});

vi.mock("../../../repositories/connections", () => ({
  connectionsRepo: {
    findDatabaseConnectionById: async () => purgeMocks.destination,
  },
}));

import { bigQueryEngine, batchJobInsertBody } from "./engine";
import { BigQueryDatabaseDriver } from "./driver";
import { databaseRegistry } from "../../registry";
import { DestinationWriter } from "../../../services/destination-writer.service";
import { BigQueryDestinationAdapter } from "../../../sync-cdc/adapters/bigquery";
import type { BigQueryTarget } from "../../../sync-cdc/adapters/bigquery-target";
import { purgeSoftDeletesAfterBackfill } from "../../../sync-cdc/backfill/completion";
import { withQueryLabels } from "../../../services/bigquery-labels";
import {
  asScheduledBinding,
  asSyncWrite,
  dbtRunPriority,
  resolveBigQueryJobPriority,
  resolveBigQueryReservation,
  scheduledBindingPriority,
  syncWritePriority,
  withBigQueryJobPriority,
} from "../../../services/bigquery-job-priority";
import {
  FAKE_BIGQUERY_SERVICE_ACCOUNT,
  makeFakeConnection,
} from "../../test-support";
import type { IDatabaseConnection } from "../../../database/workspace-schema";

interface Call {
  method: "post" | "get";
  url: string;
  body?: Record<string, unknown>;
}

/** How the fake answers jobs.get: one state per call, the last repeats. */
let jobStates: string[] = [];
let calls: Call[] = [];

const fakeClient = {
  post: async (url: string, body: Record<string, unknown>) => {
    calls.push({ method: "post", url, body });
    if (url.endsWith("/jobs")) {
      return {
        data: {
          jobReference: { jobId: "batch_job", location: "EU" },
          status: { state: "PENDING" },
        },
      };
    }
    if (url.endsWith("/cancel")) return { data: {} };
    return {
      data: {
        jobComplete: true,
        jobReference: { jobId: "interactive_job", location: "EU" },
        numDmlAffectedRows: "1",
      },
    };
  },
  get: async (url: string) => {
    calls.push({ method: "get", url });
    if (/\/jobs\/[^/]+$/.test(url)) {
      const state =
        jobStates.length > 1 ? jobStates.shift() : (jobStates[0] ?? "DONE");
      return { data: { status: { state } } };
    }
    return { data: { jobComplete: true, numDmlAffectedRows: "1" } };
  },
};

const engine = bigQueryEngine as unknown as {
  getHttpClient: (...args: unknown[]) => Promise<unknown>;
};
const originalGetHttpClient = engine.getHttpClient;

const database = makeFakeConnection("bigquery", {
  project_id: "proj",
  service_account_json: FAKE_BIGQUERY_SERVICE_ACCOUNT,
  location: "EU",
}) as IDatabaseConnection & { workspaceId: string };
(database as { workspaceId: string }).workspaceId = "665f00000000000000000001";

/** The priority each started job ran at: jobs.insert says, jobs.query is INTERACTIVE. */
function startedPriorities(): string[] {
  return calls
    .filter(
      c =>
        c.method === "post" &&
        (c.url.endsWith("/jobs") || c.url.endsWith("/queries")),
    )
    .map(c =>
      c.url.endsWith("/jobs")
        ? String(
            (
              (c.body?.configuration as Record<string, unknown>)
                ?.query as Record<string, unknown>
            )?.priority,
          )
        : "INTERACTIVE",
    );
}

beforeEach(() => {
  calls = [];
  jobStates = ["RUNNING"];
  engine.getHttpClient = async () => fakeClient;
  vi.stubEnv("BIGQUERY_QUERY_POLL_INTERVAL_MS", "100");
});

afterEach(() => {
  engine.getHttpClient = originalGetHttpClient;
  vi.unstubAllEnvs();
});

describe("priority resolution", () => {
  it("sync writes default to BATCH; the env rolls them back", () => {
    expect(syncWritePriority()).toBe("BATCH");
    vi.stubEnv("BQ_SYNC_WRITE_PRIORITY", "interactive");
    expect(syncWritePriority()).toBe("INTERACTIVE");
    vi.stubEnv("BQ_SYNC_WRITE_PRIORITY", "nonsense");
    expect(syncWritePriority()).toBe("BATCH");
  });

  it("an explicit option beats the context, the context beats INTERACTIVE", () => {
    expect(resolveBigQueryJobPriority()).toBe("INTERACTIVE");
    withBigQueryJobPriority("BATCH", () => {
      expect(resolveBigQueryJobPriority()).toBe("BATCH");
      expect(resolveBigQueryJobPriority("INTERACTIVE")).toBe("INTERACTIVE");
    });
  });

  it("builds a jobs.insert body with labels, location and caps in place", () => {
    expect(
      batchJobInsertBody("proj", {
        query: "MERGE x",
        location: "EU",
        labels: { mako_source: "cdc" },
        maximumBytesBilled: "100",
        jobTimeoutMs: "5000",
      }),
    ).toEqual({
      jobReference: { projectId: "proj", location: "EU" },
      configuration: {
        query: {
          query: "MERGE x",
          useLegacySql: false,
          priority: "BATCH",
          maximumBytesBilled: "100",
        },
        labels: { mako_source: "cdc" },
        jobTimeoutMs: "5000",
      },
    });
  });
});

describe("read paths stay INTERACTIVE", () => {
  it("app bindings, consoles and agents start a jobs.query", async () => {
    for (const source of ["app_binding", "console", "agent", "notebook"]) {
      const result = await withQueryLabels({ mako_source: source }, () =>
        bigQueryEngine.executeQuery(database, "SELECT 1"),
      );
      expect(result.success).toBe(true);
    }
    expect(startedPriorities()).toEqual([
      "INTERACTIVE",
      "INTERACTIVE",
      "INTERACTIVE",
      "INTERACTIVE",
    ]);
    expect(calls.some(c => c.url.endsWith("/jobs"))).toBe(false);
  });
});

describe("sync write paths run at BATCH", () => {
  function cdcAdapter(): BigQueryDestinationAdapter {
    const adapter = new BigQueryDestinationAdapter({
      destinationDatabaseId: "conn-1",
      workspaceId: "665f00000000000000000001",
      tableDestination: {
        connectionId: "conn-1",
        schema: "ds",
        tableName: "users",
      },
    });
    const target = {
      bq: {},
      projectId: "proj",
      dataset: "ds",
      destination: database,
      datasetLocation: "EU",
    } as unknown as BigQueryTarget;
    (
      adapter as unknown as { resolveBqClient: () => Promise<BigQueryTarget> }
    ).resolveBqClient = async () => target;
    return adapter;
  }

  const layout = {
    tableName: "users",
    keyColumns: ["id"],
    deleteMode: "hard",
  } as never;

  it("CDC hard deletes and truncates start a BATCH jobs.insert", async () => {
    const adapter = cdcAdapter();
    await adapter.applyEvents({
      events: [
        {
          recordId: "r1",
          operation: "delete",
          ingestSeq: 1,
          sourceTs: new Date().toISOString(),
          payload: {},
        },
      ] as never,
      layout,
      flow: { _id: "f1", deleteMode: "hard" } as never,
    });
    await adapter.truncateLiveTable(layout);
    expect(startedPriorities()).toEqual(["BATCH", "BATCH"]);
    const insert = calls.find(c => c.url === "/projects/proj/jobs");
    expect(insert?.body?.configuration).toMatchObject({
      query: { priority: "BATCH" },
    });
    expect(insert?.body?.jobReference).toEqual({
      projectId: "proj",
      location: "EU",
    });
  });

  it("BQ_SYNC_WRITE_PRIORITY=INTERACTIVE puts CDC writes back on jobs.query", async () => {
    vi.stubEnv("BQ_SYNC_WRITE_PRIORITY", "INTERACTIVE");
    await cdcAdapter().truncateLiveTable(layout);
    expect(startedPriorities()).toEqual(["INTERACTIVE"]);
  });

  it("DestinationWriter writes run at BATCH; the env restores INTERACTIVE", async () => {
    const writer = new DestinationWriter({
      workspaceId: "665f00000000000000000001",
      tableDestination: {
        connectionId: "conn-1",
        tableName: "users",
        schema: "ds",
      } as never,
    });
    writer._injectForTest(new BigQueryDatabaseDriver(), database);
    await writer.deleteByKeys({ id: 1 });
    expect(startedPriorities()).toEqual(["BATCH"]);

    calls = [];
    vi.stubEnv("BQ_SYNC_WRITE_PRIORITY", "INTERACTIVE");
    await writer.deleteByKeys({ id: 1 });
    expect(startedPriorities()).toEqual(["INTERACTIVE"]);
  });

  it("the soft-delete purge after a backfill runs at BATCH", async () => {
    purgeMocks.flow = {
      _id: "665f000000000000000000aa",
      workspaceId: "665f00000000000000000001",
      deleteMode: "hard",
      tableDestination: { connectionId: "conn-1", schema: "ds" },
      entityFilter: ["users"],
    };
    purgeMocks.destination = database as unknown as Record<string, unknown>;
    databaseRegistry.getOrRegister(
      "bigquery",
      () => new BigQueryDatabaseDriver(),
    );
    await purgeSoftDeletesAfterBackfill({
      workspaceId: "665f00000000000000000001",
      flowId: "665f000000000000000000aa",
    });
    const priorities = startedPriorities();
    expect(priorities.length).toBeGreaterThan(0);
    expect(new Set(priorities)).toEqual(new Set(["BATCH"]));
  });

  it("asSyncWrite reaches driver helpers that take no options", async () => {
    await asSyncWrite(() =>
      bigQueryEngine.executeQuery(database, "DELETE FROM t WHERE TRUE"),
    );
    expect(startedPriorities()).toEqual(["BATCH"]);
  });
});

describe("a queued BATCH job does not trip the sync timeout", () => {
  it("waits out PENDING longer than its run budget, then succeeds", async () => {
    // 100 + 200 + 400 + 800 ms of PENDING: 1.5 s, over the 1 s run budget.
    jobStates = ["PENDING", "PENDING", "PENDING", "PENDING", "RUNNING"];
    const result = await bigQueryEngine.executeQuery(database, "MERGE t", {
      priority: "BATCH",
      bigQueryJobMaxWaitMs: 1000,
    });
    expect(result.success).toBe(true);
    expect(calls.some(c => c.url.endsWith("/cancel"))).toBe(false);
    expect(
      calls.filter(c => c.method === "get" && /\/jobs\/batch_job$/.test(c.url))
        .length,
    ).toBe(5);
  });

  it("gives up and cancels after BQ_BATCH_PENDING_MAX_WAIT_MS", async () => {
    vi.stubEnv("BQ_BATCH_PENDING_MAX_WAIT_MS", "1000");
    jobStates = ["PENDING"];
    const result = await bigQueryEngine.executeQuery(database, "MERGE t", {
      priority: "BATCH",
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/BATCH query still queued after 1 seconds/);
    expect(calls.some(c => c.url.endsWith("/cancel"))).toBe(true);
  });
});

describe("scheduled bindings, dbt priorities, and reservation routing", () => {
  it("scheduled bindings default to BATCH; BQ_BINDING_SCHEDULED_PRIORITY rolls back", () => {
    expect(scheduledBindingPriority()).toBe("BATCH");
    vi.stubEnv("BQ_BINDING_SCHEDULED_PRIORITY", "interactive");
    expect(scheduledBindingPriority()).toBe("INTERACTIVE");
  });

  it("dbt runs use BATCH for schedule/ci and INTERACTIVE for manual/agent/adhoc", () => {
    expect(dbtRunPriority("schedule")).toBe("BATCH");
    expect(dbtRunPriority("ci")).toBe("BATCH");
    expect(dbtRunPriority("manual")).toBe("INTERACTIVE");
    expect(dbtRunPriority("agent")).toBe("INTERACTIVE");
    expect(dbtRunPriority("adhoc")).toBe("INTERACTIVE");

    vi.stubEnv("BQ_DBT_SCHEDULED_PRIORITY", "INTERACTIVE");
    expect(dbtRunPriority("schedule")).toBe("INTERACTIVE");
    expect(dbtRunPriority("ci")).toBe("INTERACTIVE");

    vi.unstubAllEnvs();
    vi.stubEnv("BQ_DBT_PRIORITY", "BATCH");
    expect(dbtRunPriority("manual")).toBe("BATCH");
  });

  it("resolves reservation with explicit > connection tier > connection default > env", () => {
    const batchRes = "projects/p/locations/EU/reservations/batch";
    const intRes = "projects/p/locations/EU/reservations/interactive";
    const defRes = "projects/p/locations/EU/reservations/default";
    const envBatch = "projects/p/locations/EU/reservations/env-batch";
    const envInt = "projects/p/locations/EU/reservations/env-int";

    vi.stubEnv("BQ_BATCH_RESERVATION", envBatch);
    vi.stubEnv("BQ_INTERACTIVE_RESERVATION", envInt);

    expect(resolveBigQueryReservation("BATCH")).toBe(envBatch);
    expect(resolveBigQueryReservation("INTERACTIVE")).toBe(envInt);
    expect(resolveBigQueryReservation("BATCH", { reservation: defRes })).toBe(
      defRes,
    );
    expect(
      resolveBigQueryReservation("BATCH", {
        reservation: defRes,
        batch_reservation: batchRes,
      }),
    ).toBe(batchRes);
    expect(
      resolveBigQueryReservation(
        "INTERACTIVE",
        { interactive_reservation: intRes },
        "none",
      ),
    ).toBe("none");
  });

  it("batchJobInsertBody forwards reservation into configuration.reservation", () => {
    const res = "projects/proj/locations/EU/reservations/batch";
    expect(
      batchJobInsertBody("proj", {
        query: "SELECT 1",
        location: "EU",
        reservation: res,
      }),
    ).toEqual({
      jobReference: { projectId: "proj", location: "EU" },
      configuration: {
        query: {
          query: "SELECT 1",
          useLegacySql: false,
          priority: "BATCH",
        },
        reservation: res,
      },
    });
  });

  it("executeStreamingQuery runs at BATCH under asScheduledBinding with labels and reservation", async () => {
    const batchRes = "projects/proj/locations/EU/reservations/batch";
    vi.stubEnv("BQ_BATCH_RESERVATION", batchRes);
    jobStates = ["PENDING", "RUNNING"];

    const streamed: Record<string, unknown>[] = [];
    const customClient = {
      ...fakeClient,
      get: async (url: string) => {
        calls.push({ method: "get", url });
        if (/\/jobs\/[^/]+$/.test(url)) {
          const state =
            jobStates.length > 1 ? jobStates.shift() : (jobStates[0] ?? "DONE");
          return { data: { status: { state } } };
        }
        return {
          data: {
            jobComplete: true,
            schema: { fields: [{ name: "n", type: "INT64" }] },
            rows: [{ f: [{ v: "42" }] }],
          },
        };
      },
    };
    engine.getHttpClient = async () => customClient;

    const result = await asScheduledBinding(() =>
      withQueryLabels(
        { mako_source: "app_binding", mako_trigger: "scheduler" },
        () =>
          bigQueryEngine.executeStreamingQuery(database, "SELECT 42 AS n", {
            onBatch: async rows => {
              streamed.push(...rows);
            },
          }),
      ),
    );

    expect(result.success).toBe(true);
    expect(result.totalRows).toBe(1);
    expect(streamed).toEqual([{ n: 42 }]);
    expect(startedPriorities()).toEqual(["BATCH"]);
    const insertCall = calls.find(
      c => c.method === "post" && c.url.endsWith("/jobs"),
    );
    const config = insertCall?.body?.configuration as Record<string, unknown>;
    expect(config.reservation).toBe(batchRes);
    expect((config.labels as Record<string, string>).mako_priority).toBe(
      "batch",
    );
    expect((config.labels as Record<string, string>).mako_source).toBe(
      "app_binding",
    );
  });

  it("executeStreamingQuery cancels a BATCH job stuck in PENDING past BQ_BATCH_PENDING_MAX_WAIT_MS", async () => {
    vi.stubEnv("BQ_BATCH_PENDING_MAX_WAIT_MS", "1000");
    jobStates = ["PENDING"];
    const result = await asScheduledBinding(() =>
      bigQueryEngine.executeStreamingQuery(database, "SELECT 1", {
        onBatch: async () => undefined,
      }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/BATCH query still queued after 1 seconds/);
    expect(calls.some(c => c.url.endsWith("/cancel"))).toBe(true);
  });
});
