/**
 * Graceful shutdown (`SIGTERM`/`SIGINT`) aborts in-flight dbt runs, immediately
 * releases their project lane locks so queued runs are not stalled for the
 * 60-minute sweeper window during rolling deploys, and — on `SIGTERM` —
 * automatically requeues eligible non-cancelled runs (up to MAX_DEPLOY_RETRIES)
 * with a delayed, idempotent Inngest event.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock(
  import("../repositories/dbt"),
  () => import("../test-support/dbt-mongo"),
);

vi.mock("../inngest/client", () => ({
  inngest: {
    send: vi.fn(async () => ({ ids: [] })),
  },
}));

vi.mock("../inngest/functions/apps-deploy", () => ({
  requestAppDeploys: vi.fn(async () => undefined),
}));

import mongoose, { Types } from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { DbtRun } from "../database/workspace-schema";
import { inngest } from "../inngest/client";
import { claimDbtRunSlot } from "./dbt-run-queue";
import {
  drainActiveRuns,
  isRunActiveLocally,
  registerActiveRun,
} from "./dbt-run-registry";
import {
  DBT_SIGTERM_REQUEUE_DELAY_MS,
  MAX_DEPLOY_RETRIES,
  requestDbtRunCancel,
  shutdownActiveDbtRuns,
} from "./dbt-run.service";

const WS = new Types.ObjectId();
const PROJECT = new Types.ObjectId();
const JOB = new Types.ObjectId();

const sendMock = vi.mocked(inngest.send);

const makeRun = (
  status: "queued" | "running",
  extra: {
    jobId?: Types.ObjectId;
    trigger?: "schedule" | "manual" | "agent" | "ci";
    triggeredBy?: string;
    environment?: string;
    commands?: string[];
    lane?: "default" | "fast";
    sourceSha?: string;
    cancelledAt?: Date;
    cancelledBy?: string;
    workingTreeUserId?: string;
    deploysAfterRun?: { workspaceId: string; appIds: string[]; sha: string };
  } = {},
) =>
  DbtRun.create({
    workspaceId: WS,
    projectId: PROJECT,
    environment: extra.environment ?? "prod",
    commands: extra.commands ?? ["build"],
    status,
    trigger: extra.trigger ?? "schedule",
    triggeredBy: extra.triggeredBy ?? "scheduler",
    ...(status === "running"
      ? { startedAt: new Date(Date.now() - 5_000) }
      : {}),
    ...extra,
  });

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  vi.clearAllMocks();
  drainActiveRuns();
  await DbtRun.deleteMany({});
});

describe("shutdownActiveDbtRuns", () => {
  it("is a fast no-op when no dbt runs are active locally", async () => {
    const result = await shutdownActiveDbtRuns("SIGTERM");
    expect(result).toEqual({ aborted: 0, released: 0, requeued: 0 });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("aborts active scheduled run on SIGTERM, releases lane lock, and emits a delayed requeue event", async () => {
    const running = await makeRun("running", {
      jobId: JOB,
      environment: "prod",
      commands: ["build --select fct_dark_mode_v1__readout"],
      lane: "default",
      sourceSha: "abc123def",
    });
    const queued = await makeRun("queued");

    // Sanity check: the queued run is blocked while `running` holds the lane.
    expect(await claimDbtRunSlot(queued._id)).toEqual({
      state: "busy",
      holderId: running._id.toString(),
    });

    const abort = vi.fn();
    const cancelWarehouseJobs = vi.fn(async () => undefined);
    registerActiveRun(running._id.toString(), {
      abort,
      cancelWarehouseJobs,
      deployRetryCount: 0,
    });
    expect(isRunActiveLocally(running._id.toString())).toBe(true);

    const beforeShutdown = Date.now();
    const summary = await shutdownActiveDbtRuns("SIGTERM");
    const afterShutdown = Date.now();

    expect(summary).toEqual({ aborted: 1, released: 1, requeued: 1 });
    expect(abort).toHaveBeenCalledWith("Process shutting down (SIGTERM)");
    expect(cancelWarehouseJobs).toHaveBeenCalledTimes(1);
    expect(isRunActiveLocally(running._id.toString())).toBe(false);

    const updated = await DbtRun.findById(running._id).lean();
    expect(updated?.status).toBe("error");
    expect(updated?.error).toBe(
      "Interrupted by server restart (SIGTERM); automatically requeued",
    );
    expect(updated?.completedAt).toBeInstanceOf(Date);
    expect(updated?.durationMs).toBeGreaterThanOrEqual(0);

    // A replacement queued run was created preserving all run parameters.
    const replacement = await DbtRun.findOne({
      retryOfRunId: running._id,
    }).lean();
    expect(replacement).toBeTruthy();
    expect(replacement?.status).toBe("queued");
    expect(replacement?.workspaceId.toString()).toBe(WS.toString());
    expect(replacement?.projectId.toString()).toBe(PROJECT.toString());
    expect(replacement?.jobId?.toString()).toBe(JOB.toString());
    expect(replacement?.environment).toBe("prod");
    expect(replacement?.commands).toEqual([
      "build --select fct_dark_mode_v1__readout",
    ]);
    expect(replacement?.trigger).toBe("schedule");
    expect(replacement?.sourceSha).toBe("abc123def");

    // Inngest received a delayed, idempotent replacement event with deployRetryCount = 1.
    expect(sendMock).toHaveBeenCalledTimes(1);
    const sent = sendMock.mock.calls[0][0] as {
      id: string;
      name: string;
      ts: number;
      data: Record<string, unknown>;
    };
    expect(sent.id).toBe(`dbt-run-sigterm-requeue:${running._id.toString()}:1`);
    expect(sent.name).toBe("dbt/run.requested");
    expect(sent.ts).toBeGreaterThanOrEqual(
      beforeShutdown + DBT_SIGTERM_REQUEUE_DELAY_MS,
    );
    expect(sent.ts).toBeLessThanOrEqual(
      afterShutdown + DBT_SIGTERM_REQUEUE_DELAY_MS,
    );
    expect(sent.data).toMatchObject({
      workspaceId: WS.toString(),
      projectId: PROJECT.toString(),
      runId: replacement?._id.toString(),
      jobId: JOB.toString(),
      laneKey: `${PROJECT.toString()}:default`,
      jobKey: `job:${JOB.toString()}`,
      deployRetryCount: 1,
    });

    // The project lane lock is now free for the queued run immediately.
    const claim = await claimDbtRunSlot(queued._id);
    expect(claim.state).toBe("claimed");
  });

  it("increments deployRetryCount on subsequent SIGTERM for manual/API runs", async () => {
    const running = await makeRun("running", {
      jobId: JOB,
      trigger: "manual",
      triggeredBy: "api-user",
      commands: ["run --select +mart_revenue"],
    });
    registerActiveRun(running._id.toString(), {
      abort: vi.fn(),
      cancelWarehouseJobs: async () => undefined,
      deployRetryCount: 1,
    });

    const summary = await shutdownActiveDbtRuns("SIGTERM");
    expect(summary).toEqual({ aborted: 1, released: 1, requeued: 1 });

    expect(sendMock).toHaveBeenCalledTimes(1);
    const sent = sendMock.mock.calls[0][0] as {
      id: string;
      name: string;
      data: Record<string, unknown>;
    };
    expect(sent.id).toBe(`dbt-run-sigterm-requeue:${running._id.toString()}:2`);
    expect(sent.data.deployRetryCount).toBe(2);
  });

  it("does NOT requeue when deployRetryCount has reached MAX_DEPLOY_RETRIES", async () => {
    const running = await makeRun("running", { jobId: JOB });
    const queued = await makeRun("queued");

    registerActiveRun(running._id.toString(), {
      abort: vi.fn(),
      cancelWarehouseJobs: async () => undefined,
      deployRetryCount: MAX_DEPLOY_RETRIES,
    });

    const summary = await shutdownActiveDbtRuns("SIGTERM");
    expect(summary).toEqual({ aborted: 1, released: 1, requeued: 0 });
    expect(sendMock).not.toHaveBeenCalled();

    const updated = await DbtRun.findById(running._id).lean();
    expect(updated?.status).toBe("error");
    expect(updated?.error).toBe(
      `Run interrupted by worker shutdown (SIGTERM); max auto-requeue retries (${MAX_DEPLOY_RETRIES}) reached`,
    );

    const replacement = await DbtRun.findOne({ retryOfRunId: running._id });
    expect(replacement).toBeNull();

    // Lane lock is still released cleanly.
    const claim = await claimDbtRunSlot(queued._id);
    expect(claim.state).toBe("claimed");
  });

  it("finalizes an already-cancelled run as cancelled and does NOT requeue on SIGTERM", async () => {
    const running = await makeRun("running", {
      cancelledAt: new Date(),
      cancelledBy: "user-123",
    });
    const queued = await makeRun("queued");

    const abort = vi.fn();
    registerActiveRun(running._id.toString(), {
      abort,
      cancelWarehouseJobs: async () => undefined,
      deployRetryCount: 0,
    });

    const summary = await shutdownActiveDbtRuns("SIGTERM");
    expect(summary).toEqual({ aborted: 1, released: 1, requeued: 0 });
    expect(sendMock).not.toHaveBeenCalled();

    const updated = await DbtRun.findById(running._id).lean();
    expect(updated?.status).toBe("cancelled");
    expect(updated?.cancelledBy).toBe("user-123");

    const replacement = await DbtRun.findOne({ retryOfRunId: running._id });
    expect(replacement).toBeNull();

    const claim = await claimDbtRunSlot(queued._id);
    expect(claim.state).toBe("claimed");
  });

  it("does NOT requeue on user-initiated cancel (requestDbtRunCancel)", async () => {
    const running = await makeRun("running", { jobId: JOB });
    const abort = vi.fn();
    registerActiveRun(running._id.toString(), {
      abort,
      cancelWarehouseJobs: async () => undefined,
      deployRetryCount: 0,
    });

    await requestDbtRunCancel({
      workspaceId: WS.toString(),
      runId: running._id.toString(),
      cancelledBy: "user-456",
    });

    expect(abort).toHaveBeenCalledWith("Cancelled by user-456");
    // Only dbt/run.cancel is sent — never a dbt/run.requested requeue event.
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][0]).toEqual({
      name: "dbt/run.cancel",
      data: { runId: running._id.toString(), cancelledBy: "user-456" },
    });

    const replacement = await DbtRun.findOne({ retryOfRunId: running._id });
    expect(replacement).toBeNull();
  });

  it("does NOT requeue agent runs or SIGINT shutdowns", async () => {
    const agentRun = await makeRun("running", {
      trigger: "agent",
      triggeredBy: "agent",
    });
    registerActiveRun(agentRun._id.toString(), {
      abort: vi.fn(),
      cancelWarehouseJobs: async () => undefined,
      deployRetryCount: 0,
    });

    const sigtermSummary = await shutdownActiveDbtRuns("SIGTERM");
    expect(sigtermSummary).toEqual({ aborted: 1, released: 1, requeued: 0 });
    expect(sendMock).not.toHaveBeenCalled();

    const scheduledRun = await makeRun("running", { trigger: "schedule" });
    registerActiveRun(scheduledRun._id.toString(), {
      abort: vi.fn(),
      cancelWarehouseJobs: async () => undefined,
      deployRetryCount: 0,
    });

    const sigintSummary = await shutdownActiveDbtRuns("SIGINT");
    expect(sigintSummary).toEqual({ aborted: 1, released: 1, requeued: 0 });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("marks replacement run failed if inngest.send throws during requeue", async () => {
    const running = await makeRun("running", { jobId: JOB });
    sendMock.mockRejectedValueOnce(new Error("Inngest unreachable"));
    registerActiveRun(running._id.toString(), {
      abort: vi.fn(),
      cancelWarehouseJobs: async () => undefined,
      deployRetryCount: 0,
    });

    const summary = await shutdownActiveDbtRuns("SIGTERM");
    expect(summary).toEqual({ aborted: 1, released: 1, requeued: 0 });

    const original = await DbtRun.findById(running._id).lean();
    expect(original?.error).toBe(
      "Run interrupted by worker shutdown (SIGTERM)",
    );

    const replacement = await DbtRun.findOne({
      retryOfRunId: running._id,
    }).lean();
    expect(replacement?.status).toBe("error");
    expect(replacement?.error).toContain("Inngest unreachable");
  });

  it("does NOT requeue pre-deploy builds (deploysAfterRun) or crash-triggered shutdowns", async () => {
    const preDeployRun = await makeRun("running", {
      trigger: "schedule",
      deploysAfterRun: {
        workspaceId: WS.toString(),
        appIds: ["app-1"],
        sha: "deadbeef",
      },
    });
    registerActiveRun(preDeployRun._id.toString(), {
      abort: vi.fn(),
      cancelWarehouseJobs: async () => undefined,
      deployRetryCount: 0,
    });

    const preDeploySummary = await shutdownActiveDbtRuns("SIGTERM");
    expect(preDeploySummary).toEqual({ aborted: 1, released: 1, requeued: 0 });
    expect(sendMock).not.toHaveBeenCalled();

    const scheduledRun = await makeRun("running", {
      jobId: JOB,
      trigger: "schedule",
    });
    registerActiveRun(scheduledRun._id.toString(), {
      abort: vi.fn(),
      cancelWarehouseJobs: async () => undefined,
      deployRetryCount: 0,
    });

    const crashSummary = await shutdownActiveDbtRuns("SIGTERM", {
      crashed: true,
    });
    expect(crashSummary).toEqual({ aborted: 1, released: 1, requeued: 0 });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("does not hang shutdown when warehouse cancellation stalls past timeoutMs", async () => {
    const running = await makeRun("running");
    const abort = vi.fn();
    registerActiveRun(running._id.toString(), {
      abort,
      cancelWarehouseJobs: () => new Promise<void>(() => {}),
    });

    const startedAt = Date.now();
    const summary = await shutdownActiveDbtRuns("SIGTERM", { timeoutMs: 50 });
    const elapsedMs = Date.now() - startedAt;

    expect(abort).toHaveBeenCalledTimes(1);
    expect(summary.aborted).toBe(1);
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
