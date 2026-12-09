/**
 * One materialize event, one decision. A scheduled event follows the binding's
 * scheduler state. An after-publish event follows the artifact's write time,
 * because that state can say "ran today" for another text of the query (#992).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  project: { id: "app", workspaceId: "ws", publishedSha: "" } as {
    id: string;
    workspaceId: string;
    publishedSha: string;
  } | null,
  binding: {
    name: "sales",
    connectionId: "warehouse",
    schedule: "55 * * * *",
    timezone: "UTC",
  } as Record<string, unknown> | null,
  artifactReady: false,
  bindingState: null as null | {
    lastMaterializedAt?: Date;
    history: Array<{ at: Date; status: string }>;
  },
  freshness: { skip: false, reason: "never_materialized" } as Record<
    string,
    unknown
  >,
}));

vi.mock("../client", () => ({
  inngest: { createFunction: vi.fn(() => ({})), send: vi.fn(async () => ({})) },
}));
vi.mock("../../repositories/apps-metadata", async importOriginal => ({
  ...(await importOriginal<
    typeof import("../../repositories/apps-metadata")
  >()),
  appsMetadataRepo: {
    findProjectById: vi.fn(async () => state.project),
    setBindingRefreshError: vi.fn(),
    clearBindingRefreshError: vi.fn(),
  },
}));
vi.mock("../../apps/app-index.service", () => ({ loadAppsIndex: vi.fn() }));
vi.mock("../../apps/app-lifecycle.service", () => ({
  pausedScheduleAppIds: vi.fn(),
}));
vi.mock("../../apps/worktree.service", () => ({ PUBLISH_ACTOR: "publish" }));
vi.mock("../../apps/deployment.service", () => ({
  isBindingArtifactReady: vi.fn(async () => state.artifactReady),
}));
vi.mock("../../apps/bindings.service", () => ({
  getBindingState: vi.fn(async () => state.bindingState),
  materializeAppBinding: vi.fn(async () => ({ rowCount: 7 })),
  readCommittedBinding: vi.fn(async () => state.binding),
  recordBindingRun: vi.fn(async () => undefined),
}));
vi.mock("../../apps/binding-freshness", () => ({
  checkBindingFreshness: vi.fn(async () => state.freshness),
}));

import { inngest } from "../client";
import { appsMetadataRepo } from "../../repositories/apps-metadata";
import {
  materializeAppBinding,
  readCommittedBinding,
  recordBindingRun,
} from "../../apps/bindings.service";
import { checkBindingFreshness } from "../../apps/binding-freshness";
import { resolveBigQueryJobPriority } from "../../services/bigquery-job-priority";
import { currentQueryLabels } from "../../services/bigquery-labels";
import {
  AFTER_PUBLISH_MAX_ATTEMPTS,
  APPS_BINDING_MATERIALIZE_EVENT,
  FRESHNESS_RECHECK_DELAY_MS,
  FRESHNESS_RECHECK_MAX_ATTEMPTS,
  RESOURCE_RETRY_DELAY_MS,
  requestBindingRefreshes,
  runBindingMaterializeEvent,
} from "./apps-binding-refresh";

const sha = "9c375532a6e2cddf972c9356c43d3f3c36e31da7";
const scheduled = {
  workspaceId: "ws",
  projectId: "app",
  binding: "sales",
  key: "app:sales",
};
const afterPublish = { ...scheduled, at: sha, afterPublish: true };

beforeEach(() => {
  state.project = { id: "app", workspaceId: "ws", publishedSha: sha };
  state.binding = {
    name: "sales",
    connectionId: "warehouse",
    schedule: "55 * * * *",
    timezone: "UTC",
  };
  state.artifactReady = false;
  state.bindingState = null;
  state.freshness = { skip: false, reason: "never_materialized" };
  vi.clearAllMocks();
});

describe("runBindingMaterializeEvent", () => {
  it("builds a due scheduled binding from its one file, without re-reading the app", async () => {
    await expect(runBindingMaterializeEvent(scheduled)).resolves.toEqual({
      ok: true,
      rowCount: 7,
    });

    expect(readCommittedBinding).toHaveBeenCalledTimes(1);
    expect(materializeAppBinding).toHaveBeenCalledWith(
      expect.objectContaining({ ...state.project, _id: "app" }),
      "sales",
      "scheduler",
      { at: undefined, binding: state.binding },
    );
  });

  it("skips a scheduled binding that ran and whose artifact is current", async () => {
    state.artifactReady = true;
    state.bindingState = {
      history: [{ at: new Date(), status: "ready" }],
    };

    await expect(runBindingMaterializeEvent(scheduled)).resolves.toEqual({
      skipped: "not-due",
    });
    expect(materializeAppBinding).not.toHaveBeenCalled();
  });

  it("still backs off a broken query: a failed attempt is not retried every tick", async () => {
    state.bindingState = {
      history: [{ at: new Date(), status: "error" }],
    };

    await expect(runBindingMaterializeEvent(scheduled)).resolves.toEqual({
      skipped: "not-due",
    });
    expect(materializeAppBinding).not.toHaveBeenCalled();
  });

  it("#992: an after-publish refresh ignores that state and builds at the release's commit", async () => {
    state.bindingState = {
      history: [{ at: new Date(), status: "ready" }],
    };

    await expect(runBindingMaterializeEvent(afterPublish)).resolves.toEqual({
      ok: true,
      rowCount: 7,
    });

    expect(readCommittedBinding).toHaveBeenCalledWith(
      expect.objectContaining({ ...state.project, _id: "app" }),
      "sales",
      undefined,
      sha,
    );
    expect(materializeAppBinding).toHaveBeenCalledWith(
      expect.objectContaining({ ...state.project, _id: "app" }),
      "sales",
      "publish",
      { at: sha, binding: state.binding },
    );
  });

  it("skips an after-publish refresh when another build already refreshed the artifact", async () => {
    state.artifactReady = true;

    await expect(runBindingMaterializeEvent(afterPublish)).resolves.toEqual({
      skipped: "not-due",
    });
    expect(materializeAppBinding).not.toHaveBeenCalled();
  });

  it("runs scheduled refreshes at BATCH priority and after-publish refreshes at INTERACTIVE priority", async () => {
    const seenPriorities: string[] = [];
    vi.mocked(materializeAppBinding).mockImplementation(async () => {
      seenPriorities.push(resolveBigQueryJobPriority());
      return { rowCount: 7 } as never;
    });

    await runBindingMaterializeEvent(scheduled);
    await runBindingMaterializeEvent(afterPublish);

    expect(seenPriorities).toEqual(["BATCH", "INTERACTIVE"]);
  });

  it("labels trigger === 'open_refresh' with mako_trigger=open_refresh and bypasses the cron moot gate", async () => {
    state.artifactReady = true;
    state.bindingState = {
      history: [{ at: new Date(), status: "ready" }],
    };
    let seenLabels: Record<string, string> = {};
    vi.mocked(materializeAppBinding).mockImplementationOnce(async () => {
      seenLabels = currentQueryLabels();
      return { rowCount: 7 } as never;
    });

    await expect(
      runBindingMaterializeEvent({ ...scheduled, trigger: "open_refresh" }),
    ).resolves.toEqual({ ok: true, rowCount: 7 });

    expect(seenLabels.mako_trigger).toBe("open_refresh");
    expect(checkBindingFreshness).toHaveBeenCalledTimes(1);
  });

  it("skips a binding that is gone at that commit", async () => {
    state.binding = null;

    await expect(runBindingMaterializeEvent(afterPublish)).resolves.toEqual({
      skipped: "binding-gone",
    });
  });

  it("a failed refresh goes on the app row and retries in 10 minutes", async () => {
    vi.mocked(materializeAppBinding).mockRejectedValueOnce(new Error("boom"));

    await expect(runBindingMaterializeEvent(afterPublish)).resolves.toEqual({
      ok: false,
    });

    expect(appsMetadataRepo.setBindingRefreshError).toHaveBeenCalledWith(
      "ws",
      "app",
      "sales",
      expect.objectContaining({ sha, message: "boom", attempts: 1 }),
    );
    const retry = vi.mocked(inngest.send).mock.calls[0][0] as {
      ts: number;
      data: { attempt: number };
    };
    expect(retry.data.attempt).toBe(2);
    expect(retry.ts).toBeGreaterThan(Date.now() + 9 * 60_000);
  });

  it("stops retrying at the last attempt and keeps the failure on the row", async () => {
    vi.mocked(materializeAppBinding).mockRejectedValueOnce(new Error("boom"));

    await runBindingMaterializeEvent({
      ...afterPublish,
      attempt: AFTER_PUBLISH_MAX_ATTEMPTS,
    });

    expect(inngest.send).not.toHaveBeenCalled();
    expect(appsMetadataRepo.setBindingRefreshError).toHaveBeenCalledTimes(1);
  });

  it("a read error is a failure to retry, not a binding that is gone", async () => {
    vi.mocked(readCommittedBinding).mockRejectedValueOnce(
      new Error("fatal: not a tree object"),
    );

    await expect(runBindingMaterializeEvent(afterPublish)).resolves.toEqual({
      ok: false,
    });
    expect(inngest.send).toHaveBeenCalledTimes(1);
  });

  it("a success clears the binding's recorded failure", async () => {
    await runBindingMaterializeEvent(afterPublish);

    expect(appsMetadataRepo.clearBindingRefreshError).toHaveBeenCalledWith(
      "ws",
      "app",
      "sales",
    );
  });

  it("stands down when its commit is no longer live", async () => {
    state.project = {
      id: "app",
      workspaceId: "ws",
      publishedSha: "e".repeat(40),
    };

    await expect(runBindingMaterializeEvent(afterPublish)).resolves.toEqual({
      skipped: "superseded",
    });
    expect(materializeAppBinding).not.toHaveBeenCalled();
  });

  it("short-circuits a scheduled build when upstream BigQuery tables are unchanged", async () => {
    state.freshness = {
      skip: true,
      reason: "upstream_unchanged",
      artifactKey: "apps/bindings/warehouse/abc123.parquet",
      maxLastModifiedAt: new Date("2026-12-04T09:00:00Z"),
      lastMaterializedAt: new Date("2026-12-04T10:00:00Z"),
      tables: ["proj.ds.orders"],
    };

    await expect(runBindingMaterializeEvent(scheduled)).resolves.toEqual({
      skipped: "upstream_unchanged",
    });
    expect(materializeAppBinding).not.toHaveBeenCalled();
    expect(recordBindingRun).toHaveBeenCalledWith(
      "app",
      "sales",
      expect.objectContaining({
        status: "skipped",
        artifactKey: "apps/bindings/warehouse/abc123.parquet",
        skipReason: "upstream_unchanged",
      }),
      "ws",
    );
  });

  it("does not run the freshness no-op gate for after-publish refreshes", async () => {
    state.freshness = {
      skip: true,
      reason: "upstream_unchanged",
      artifactKey: "apps/bindings/warehouse/abc123.parquet",
      maxLastModifiedAt: new Date("2026-12-04T09:00:00Z"),
      lastMaterializedAt: new Date("2026-12-04T10:00:00Z"),
      tables: ["proj.ds.orders"],
    };

    await expect(runBindingMaterializeEvent(afterPublish)).resolves.toEqual({
      ok: true,
      rowCount: 7,
    });
    expect(checkBindingFreshness).not.toHaveBeenCalled();
    expect(materializeAppBinding).toHaveBeenCalledTimes(1);
  });

  it("fails open and builds normally if checkBindingFreshness throws", async () => {
    vi.mocked(checkBindingFreshness).mockRejectedValueOnce(
      new Error("redis timeout"),
    );

    await expect(runBindingMaterializeEvent(scheduled)).resolves.toEqual({
      ok: true,
      rowCount: 7,
    });
    expect(materializeAppBinding).toHaveBeenCalledTimes(1);
  });
});

describe("delayed freshness re-check on upstream_unchanged skip", () => {
  const upstreamUnchanged = {
    skip: true,
    reason: "upstream_unchanged",
    artifactKey: "apps/bindings/warehouse/abc123.parquet",
    maxLastModifiedAt: new Date("2026-12-08T06:30:16Z"),
    lastMaterializedAt: new Date("2026-12-08T06:54:32Z"),
    tables: ["realadvisor-prod.dbt_prod.fct_requalification_base_daily"],
  };

  it("queues one 60-minute re-check for a daily binding skipped as upstream_unchanged", async () => {
    state.binding = {
      name: "sales",
      connectionId: "warehouse",
      schedule: "45 6 * * *",
      timezone: "UTC",
    };
    state.freshness = upstreamUnchanged;

    await expect(runBindingMaterializeEvent(scheduled)).resolves.toEqual({
      skipped: "upstream_unchanged",
    });

    expect(inngest.send).toHaveBeenCalledTimes(1);
    const recheck = vi.mocked(inngest.send).mock.calls[0][0] as {
      id: string;
      name: string;
      ts: number;
      data: Record<string, unknown>;
    };
    expect(recheck.name).toBe(APPS_BINDING_MATERIALIZE_EVENT);
    expect(recheck.id).toMatch(/^binding-freshness-recheck-app:sales-1-/);
    expect(recheck.data).toMatchObject({
      ...scheduled,
      freshnessRecheck: true,
      freshnessRecheckAttempt: 1,
    });
    expect(typeof recheck.data.freshnessRecheckQueuedAt).toBe("number");
    expect(recheck.ts).toBeGreaterThanOrEqual(
      Date.now() + FRESHNESS_RECHECK_DELAY_MS - 1_000,
    );
  });

  it("does not queue a re-check when the next cron tick is within 60 minutes", async () => {
    state.binding = {
      name: "sales",
      connectionId: "warehouse",
      schedule: "55 * * * *",
      timezone: "UTC",
    };
    state.freshness = upstreamUnchanged;

    await expect(runBindingMaterializeEvent(scheduled)).resolves.toEqual({
      skipped: "upstream_unchanged",
    });
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it("does not queue a re-check for open_refresh triggers", async () => {
    state.binding = {
      name: "sales",
      connectionId: "warehouse",
      schedule: "45 6 * * *",
      timezone: "UTC",
    };
    state.freshness = upstreamUnchanged;

    await expect(
      runBindingMaterializeEvent({ ...scheduled, trigger: "open_refresh" }),
    ).resolves.toEqual({ skipped: "upstream_unchanged" });
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it("bypasses the 24h ceiling on re-check and materializes when upstream tables updated", async () => {
    state.binding = {
      name: "sales",
      connectionId: "warehouse",
      schedule: "45 6 * * *",
      timezone: "UTC",
    };
    const queuedAt = Date.now() - 60 * 60 * 1000;
    state.bindingState = {
      lastMaterializedAt: new Date(queuedAt - 10_000),
      history: [{ at: new Date(queuedAt), status: "skipped" }],
    };
    state.freshness = { skip: false, reason: "upstream_modified" };

    await expect(
      runBindingMaterializeEvent({
        ...scheduled,
        freshnessRecheck: true,
        freshnessRecheckAttempt: 1,
        freshnessRecheckQueuedAt: queuedAt,
      }),
    ).resolves.toEqual({ ok: true, rowCount: 7 });
    expect(checkBindingFreshness).toHaveBeenCalledWith(
      expect.objectContaining({ ignoreMaxSkipAge: true }),
    );
    expect(materializeAppBinding).toHaveBeenCalledTimes(1);
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it("queues subsequent re-checks up to FRESHNESS_RECHECK_MAX_ATTEMPTS and stops after", async () => {
    state.binding = {
      name: "sales",
      connectionId: "warehouse",
      schedule: "45 6 * * *",
      timezone: "UTC",
    };
    const queuedAt = Date.now() - 60 * 60 * 1000;
    state.bindingState = {
      lastMaterializedAt: new Date(queuedAt - 10_000),
      history: [{ at: new Date(queuedAt), status: "skipped" }],
    };
    state.freshness = upstreamUnchanged;

    // Attempt 1 still unchanged -> queues attempt 2
    await expect(
      runBindingMaterializeEvent({
        ...scheduled,
        freshnessRecheck: true,
        freshnessRecheckAttempt: 1,
        freshnessRecheckQueuedAt: queuedAt,
      }),
    ).resolves.toEqual({ skipped: "upstream_unchanged" });
    expect(inngest.send).toHaveBeenCalledTimes(1);
    expect(
      (
        vi.mocked(inngest.send).mock.calls[0][0] as {
          data: Record<string, unknown>;
        }
      ).data.freshnessRecheckAttempt,
    ).toBe(2);

    vi.mocked(inngest.send).mockClear();

    // Final attempt still unchanged -> stops (0 loop)
    await expect(
      runBindingMaterializeEvent({
        ...scheduled,
        freshnessRecheck: true,
        freshnessRecheckAttempt: FRESHNESS_RECHECK_MAX_ATTEMPTS,
        freshnessRecheckQueuedAt: queuedAt,
      }),
    ).resolves.toEqual({ skipped: "upstream_unchanged" });
    expect(materializeAppBinding).not.toHaveBeenCalled();
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it("stands down on the re-check when a newer build landed after it was queued", async () => {
    const queuedAt = Date.now() - 60 * 60 * 1000;
    state.bindingState = {
      lastMaterializedAt: new Date(queuedAt + 5_000),
      history: [{ at: new Date(queuedAt + 5_000), status: "ready" }],
    };

    await expect(
      runBindingMaterializeEvent({
        ...scheduled,
        freshnessRecheck: true,
        freshnessRecheckAttempt: 1,
        freshnessRecheckQueuedAt: queuedAt,
      }),
    ).resolves.toEqual({ skipped: "not-due" });
    expect(checkBindingFreshness).not.toHaveBeenCalled();
    expect(materializeAppBinding).not.toHaveBeenCalled();
  });

  it("queues a re-check after a 24h ceiling-forced build when upstream was still unchanged", async () => {
    state.binding = {
      name: "sales",
      connectionId: "warehouse",
      schedule: "45 6 * * *",
      timezone: "UTC",
    };
    vi.mocked(checkBindingFreshness)
      .mockResolvedValueOnce({
        skip: false,
        reason: "max_skip_age_exceeded",
      } as never)
      .mockResolvedValueOnce(upstreamUnchanged as never);

    await expect(runBindingMaterializeEvent(scheduled)).resolves.toEqual({
      ok: true,
      rowCount: 7,
    });
    expect(materializeAppBinding).toHaveBeenCalledTimes(1);
    expect(checkBindingFreshness).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ ignoreMaxSkipAge: true }),
    );
    expect(inngest.send).toHaveBeenCalledTimes(1);
    expect(
      (
        vi.mocked(inngest.send).mock.calls[0][0] as {
          data: Record<string, unknown>;
        }
      ).data,
    ).toMatchObject({
      ...scheduled,
      freshnessRecheck: true,
      freshnessRecheckAttempt: 1,
    });
  });

  it("does not queue a re-check after a 24h ceiling-forced build when upstream already updated", async () => {
    state.binding = {
      name: "sales",
      connectionId: "warehouse",
      schedule: "45 6 * * *",
      timezone: "UTC",
    };
    vi.mocked(checkBindingFreshness)
      .mockResolvedValueOnce({
        skip: false,
        reason: "max_skip_age_exceeded",
      } as never)
      .mockResolvedValueOnce({
        skip: false,
        reason: "upstream_modified",
      } as never);

    await expect(runBindingMaterializeEvent(scheduled)).resolves.toEqual({
      ok: true,
      rowCount: 7,
    });
    expect(materializeAppBinding).toHaveBeenCalledTimes(1);
    expect(inngest.send).not.toHaveBeenCalled();
  });
});

describe("scheduled build that ran out of warehouse resources", () => {
  const clickhouseOom = new Error(
    "Code: 241. DB::Exception: (total) memory limit exceeded: would use 14.04 GiB (attempt to allocate chunk of 4.00 MiB), maximum: 14.40 GiB. OvercommitTracker decision: Query was selected to stop by OvercommitTracker. (MEMORY_LIMIT_EXCEEDED)",
  );

  it("retries once, 10 minutes later, on a ClickHouse memory error", async () => {
    vi.mocked(materializeAppBinding).mockRejectedValueOnce(clickhouseOom);

    await expect(runBindingMaterializeEvent(scheduled)).resolves.toEqual({
      ok: false,
    });

    expect(inngest.send).toHaveBeenCalledTimes(1);
    const retry = vi.mocked(inngest.send).mock.calls[0][0] as {
      name: string;
      ts: number;
      data: Record<string, unknown>;
    };
    expect(retry.name).toBe(APPS_BINDING_MATERIALIZE_EVENT);
    expect(retry.data).toEqual({ ...scheduled, resourceRetry: true });
    expect(retry.ts).toBeGreaterThanOrEqual(
      Date.now() + RESOURCE_RETRY_DELAY_MS - 1_000,
    );
  });

  it.each([
    "Resources exceeded during query execution: The query could not be executed in the allotted memory.",
    "out of memory",
    "canceling statement due to statement timeout",
  ])("retries on %s", async message => {
    vi.mocked(materializeAppBinding).mockRejectedValueOnce(new Error(message));

    await runBindingMaterializeEvent(scheduled);

    expect(inngest.send).toHaveBeenCalledTimes(1);
  });

  it("does not retry a broken query", async () => {
    vi.mocked(materializeAppBinding).mockRejectedValueOnce(
      new Error("Code: 47. DB::Exception: Unknown column 'amount'"),
    );

    await runBindingMaterializeEvent(scheduled);

    expect(inngest.send).not.toHaveBeenCalled();
  });

  it("the retry builds despite the failed attempt that made the binding look not due", async () => {
    state.bindingState = { history: [{ at: new Date(), status: "error" }] };

    await expect(
      runBindingMaterializeEvent({ ...scheduled, resourceRetry: true }),
    ).resolves.toEqual({ ok: true, rowCount: 7 });
  });

  it("a second resource failure logs and queues nothing", async () => {
    state.bindingState = { history: [{ at: new Date(), status: "error" }] };
    vi.mocked(materializeAppBinding).mockRejectedValueOnce(clickhouseOom);

    await expect(
      runBindingMaterializeEvent({ ...scheduled, resourceRetry: true }),
    ).resolves.toEqual({ ok: false });
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it("the retry stands down when a build landed since the failure", async () => {
    state.bindingState = { history: [{ at: new Date(), status: "ready" }] };

    await expect(
      runBindingMaterializeEvent({ ...scheduled, resourceRetry: true }),
    ).resolves.toEqual({ skipped: "not-due" });
    expect(materializeAppBinding).not.toHaveBeenCalled();
  });
});

describe("requestBindingRefreshes", () => {
  it("sends one after-publish event per binding, with the per-binding concurrency key", async () => {
    await requestBindingRefreshes({ _id: "app", workspaceId: "ws" }, sha, [
      "a",
      "b",
    ]);

    expect(inngest.send).toHaveBeenCalledWith([
      {
        id: expect.stringMatching(/^binding-refresh-app-.+-a-\d+-1$/),
        name: APPS_BINDING_MATERIALIZE_EVENT,
        data: {
          workspaceId: "ws",
          projectId: "app",
          binding: "a",
          key: "app:a",
          at: sha,
          afterPublish: true,
          attempt: 1,
          release: expect.any(Number),
        },
      },
      {
        id: expect.stringMatching(/^binding-refresh-app-.+-b-\d+-1$/),
        name: APPS_BINDING_MATERIALIZE_EVENT,
        data: {
          workspaceId: "ws",
          projectId: "app",
          binding: "b",
          key: "app:b",
          at: sha,
          afterPublish: true,
          attempt: 1,
          release: expect.any(Number),
        },
      },
    ]);
  });

  it("sends nothing for an empty list", async () => {
    await requestBindingRefreshes({ _id: "app", workspaceId: "ws" }, sha, []);
    expect(inngest.send).not.toHaveBeenCalled();
  });
});
