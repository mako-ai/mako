import type { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate as drizzlePgliteMigrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { MakoPgDb } from "../database/pg/client";
import {
  generateUuidv7,
  newDualId,
  objectIdToUuid,
} from "../database/pg/id-codec";
import { resolveMigrationsFolder } from "../database/pg/migrate";
import * as schema from "../database/pg/schema";
import { users } from "../database/pg/schema/auth";
import { mcpFeedback } from "../database/pg/schema/mcp";
import { workspaces } from "../database/pg/schema/workspaces";
import { createTestPglite } from "../database/pg/test-pglite";
import {
  MCP_FEEDBACK_USER_LIMIT_PER_MIN,
  MCP_FEEDBACK_WORKSPACE_LIMIT_PER_HOUR,
  sendFeedbackInputSchema,
  submitMcpFeedback,
} from "./feedback";

describe("MCP send_feedback (mcp_feedback table + rate limits)", () => {
  let pg: PGlite;
  let db: MakoPgDb;

  const user1Uuid = generateUuidv7();
  const user2Uuid = generateUuidv7();
  const wsId = newDualId().oid;
  const wsUuid = objectIdToUuid(wsId);

  beforeAll(async () => {
    pg = createTestPglite();
    db = drizzle(pg, { schema }) as unknown as MakoPgDb;
    const migrationsFolder = resolveMigrationsFolder();
    await drizzlePgliteMigrate(drizzle(pg), { migrationsFolder });

    await db.insert(users).values([
      { id: user1Uuid, email: "u1@example.com" },
      { id: user2Uuid, email: "u2@example.com" },
    ]);
    await db.insert(workspaces).values({
      id: wsUuid,
      name: "Test Workspace",
      slug: "test-ws-feedback",
      createdBy: user1Uuid,
    });
  });

  afterAll(async () => {
    await pg?.close();
  });

  beforeEach(async () => {
    await db.delete(mcpFeedback);
  });

  it("persists structured feedback with server-injected metadata", async () => {
    const res = await submitMcpFeedback(
      {
        category: "bug",
        tool_name: "query_metric",
        what_tried: "Called query_metric with metric_time__month",
        error_text: "500 internal error",
        suggestion: "Return a clearer validation message",
      },
      {
        workspaceId: wsId,
        userId: user1Uuid,
        clientName: "Antigravity",
        clientVersion: "1.2.3",
        requestId: "req-abc-123",
      },
      { db },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const rows = await db
      .select()
      .from(mcpFeedback)
      .where(eq(mcpFeedback.id, res.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workspaceId: wsUuid,
      userId: user1Uuid,
      category: "bug",
      toolName: "query_metric",
      whatTried: "Called query_metric with metric_time__month",
      errorText: "500 internal error",
      suggestion: "Return a clearer validation message",
      clientName: "Antigravity",
      clientVersion: "1.2.3",
      requestId: "req-abc-123",
    });
  });

  it("rejects callers without a signed-in userId", async () => {
    const res = await submitMcpFeedback(
      { category: "doc_gap", what_tried: "Tried to find metric docs" },
      { workspaceId: wsId },
      { db },
    );
    expect(res).toMatchObject({
      ok: false,
      error: "authentication_required",
    });
  });

  it("enforces per-user rate limit (5/min) without blocking other users", async () => {
    const baseTime = new Date("2026-12-09T19:00:00Z");
    const now = () => baseTime;

    for (let i = 0; i < MCP_FEEDBACK_USER_LIMIT_PER_MIN; i++) {
      const r = await submitMcpFeedback(
        { category: "bug", what_tried: `attempt ${i}` },
        { workspaceId: wsId, userId: user1Uuid },
        { db, now },
      );
      expect(r.ok).toBe(true);
    }

    const blocked = await submitMcpFeedback(
      { category: "bug", what_tried: "6th attempt" },
      { workspaceId: wsId, userId: user1Uuid },
      { db, now },
    );
    expect(blocked).toMatchObject({
      ok: false,
      error: "rate_limited",
      retryAfterSeconds: 60,
    });

    // Different user in the same workspace is still allowed.
    const otherUser = await submitMcpFeedback(
      { category: "missing_feature", what_tried: "user 2 report" },
      { workspaceId: wsId, userId: user2Uuid },
      { db, now },
    );
    expect(otherUser.ok).toBe(true);
  });

  it("enforces per-workspace rate limit (60/hr)", async () => {
    const baseTime = new Date("2026-12-09T19:00:00Z");
    const seedRows = Array.from(
      { length: MCP_FEEDBACK_WORKSPACE_LIMIT_PER_HOUR },
      (_, i) => ({
        workspaceId: wsUuid,
        userId: user2Uuid,
        category: "other" as const,
        whatTried: `seed ${i}`,
        createdAt: new Date(baseTime.getTime() - 10 * 60 * 1000),
      }),
    );
    await db.insert(mcpFeedback).values(seedRows);

    const blocked = await submitMcpFeedback(
      { category: "bug", what_tried: "61st report in workspace" },
      { workspaceId: wsId, userId: user1Uuid },
      { db, now: () => baseTime },
    );
    expect(blocked).toMatchObject({
      ok: false,
      error: "rate_limited",
      retryAfterSeconds: 3600,
    });
  });

  it("rejects empty what_tried and overlong fields at schema validation", () => {
    expect(
      sendFeedbackInputSchema.safeParse({ category: "bug", what_tried: "   " })
        .success,
    ).toBe(false);
    expect(
      sendFeedbackInputSchema.safeParse({
        category: "bug",
        what_tried: "x".repeat(2001),
      }).success,
    ).toBe(false);
  });
});
