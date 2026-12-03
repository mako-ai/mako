import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { configure, reset, type LogRecord } from "@logtape/logtape";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  loggingMiddleware,
  addWideEventFields,
  incrementWideEventCounter,
  recordWideEventError,
  enrichContextWithUser,
  enrichContextWithWorkspace,
} from "./context";

describe("loggingMiddleware wide events", () => {
  let records: LogRecord[];

  beforeEach(async () => {
    records = [];
    await reset();
    await configure({
      contextLocalStorage: new AsyncLocalStorage(),
      sinks: {
        memory: record => {
          records.push(record);
        },
      },
      loggers: [
        {
          category: ["http"],
          lowestLevel: "debug",
          sinks: ["memory"],
        },
      ],
    });
  });

  it("emits a single canonical wide event with flat fields, route pattern, counters, and W3C traceparent", async () => {
    const app = new Hono();
    app.use("*", loggingMiddleware());
    app.get("/api/workspaces/:workspaceId/items/:itemId", c => {
      enrichContextWithUser("user_123");
      enrichContextWithWorkspace(c.req.param("workspaceId"));
      addWideEventFields({
        feature_flag: "v2",
        cache_hit: true,
      });
      incrementWideEventCounter("db_queries", 2);
      incrementWideEventCounter("db_queries", 1);
      return c.json({ ok: true });
    });

    const res = await app.request("/api/workspaces/ws_abc/items/item_99", {
      headers: {
        traceparent:
          "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-trace-id")).toBe(
      "4bf92f3577b34da6a3ce929d0e0e4736",
    );
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);

    expect(records).toHaveLength(1);
    const props = records[0].properties;
    expect(props.event_type).toBe("http.request");
    expect(props.outcome).toBe("ok");
    expect(props.http_method).toBe("GET");
    expect(props.http_path).toBe("/api/workspaces/ws_abc/items/item_99");
    expect(props.http_route).toBe("/api/workspaces/:workspaceId/items/:itemId");
    expect(props.http_status).toBe(200);
    expect(props.http_status_class).toBe("2xx");
    expect(props.trace_id).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(props.span_id).toBe("00f067aa0ba902b7");
    expect(props.user_id).toBe("user_123");
    expect(props.workspace_id).toBe("ws_abc");
    expect(props.feature_flag).toBe("v2");
    expect(props.cache_hit).toBe(true);
    expect(props.db_queries).toBe(3);
    expect(typeof props.duration_ms).toBe("number");
  });

  it("attaches structured error fields when app.onError handles an error", async () => {
    const app = new Hono();
    app.use("*", loggingMiddleware());
    app.onError((err, c) => {
      recordWideEventError(err, "E_BOOM");
      return c.json({ error: err.message }, 500);
    });
    app.get("/api/fail", () => {
      throw new Error("database unavailable");
    });

    const res = await app.request("/api/fail");
    expect(res.status).toBe(500);
    expect(records).toHaveLength(1);

    const props = records[0].properties;
    expect(props.event_type).toBe("http.request");
    expect(props.outcome).toBe("server_error");
    expect(props.http_status).toBe(500);
    expect(props.http_status_class).toBe("5xx");
    expect(props.error_name).toBe("Error");
    expect(props.error_message).toBe("database unavailable");
    expect(props.error_code).toBe("E_BOOM");
  });
});
