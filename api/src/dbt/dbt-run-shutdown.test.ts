/**
 * Graceful shutdown (`SIGTERM`/`SIGINT`) aborts in-flight dbt runs and
 * immediately releases their project lane locks so queued runs are not
 * stalled for the 60-minute sweeper window during rolling deploys.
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
import { claimDbtRunSlot } from "./dbt-run-queue";
import {
  drainActiveRuns,
  isRunActiveLocally,
  registerActiveRun,
} from "./dbt-run-registry";
import { shutdownActiveDbtRuns } from "./dbt-run.service";

const WS = new Types.ObjectId();
const PROJECT = new Types.ObjectId();

const makeRun = (
  status: "queued" | "running",
  extra: { cancelledAt?: Date; cancelledBy?: string } = {},
) =>
  DbtRun.create({
    workspaceId: WS,
    projectId: PROJECT,
    environment: "prod",
    commands: ["build"],
    status,
    trigger: "schedule",
    triggeredBy: "scheduler",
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
    expect(result).toEqual({ aborted: 0, released: 0 });
  });

  it("aborts active runs, marks them interrupted, and immediately releases the project lane lock", async () => {
    const running = await makeRun("running");
    const queued = await makeRun("queued");

    // Sanity check: the queued run is blocked while `running` holds the lane.
    expect(await claimDbtRunSlot(queued._id)).toEqual({
      state: "busy",
      holderId: running._id.toString(),
    });

    const abort = vi.fn();
    const cancelWarehouseJobs = vi.fn(async () => undefined);
    registerActiveRun(running._id.toString(), { abort, cancelWarehouseJobs });
    expect(isRunActiveLocally(running._id.toString())).toBe(true);

    const summary = await shutdownActiveDbtRuns("SIGTERM");

    expect(summary).toEqual({ aborted: 1, released: 1 });
    expect(abort).toHaveBeenCalledWith("Process shutting down (SIGTERM)");
    expect(cancelWarehouseJobs).toHaveBeenCalledTimes(1);
    expect(isRunActiveLocally(running._id.toString())).toBe(false);

    const updated = await DbtRun.findById(running._id).lean();
    expect(updated?.status).toBe("error");
    expect(updated?.error).toBe("Run interrupted by worker shutdown (SIGTERM)");
    expect(updated?.completedAt).toBeInstanceOf(Date);
    expect(updated?.durationMs).toBeGreaterThanOrEqual(0);

    // The project lane lock is now free for the queued run immediately.
    const claim = await claimDbtRunSlot(queued._id);
    expect(claim.state).toBe("claimed");
  });

  it("finalizes an already-cancelled run as cancelled instead of error", async () => {
    const running = await makeRun("running", {
      cancelledAt: new Date(),
      cancelledBy: "user-123",
    });
    const queued = await makeRun("queued");

    const abort = vi.fn();
    registerActiveRun(running._id.toString(), {
      abort,
      cancelWarehouseJobs: async () => undefined,
    });

    const summary = await shutdownActiveDbtRuns("SIGTERM");
    expect(summary).toEqual({ aborted: 1, released: 1 });

    const updated = await DbtRun.findById(running._id).lean();
    expect(updated?.status).toBe("cancelled");
    expect(updated?.cancelledBy).toBe("user-123");

    const claim = await claimDbtRunSlot(queued._id);
    expect(claim.state).toBe("claimed");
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
