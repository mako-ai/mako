import { describe, it, expect, vi, beforeEach } from "vitest";
import { requestContextStorage, type RequestContext } from "../logging/context";

const langfuseMocks = vi.hoisted(() => {
  const obsUpdate = vi.fn();
  const startActiveObservation = vi.fn(
    async (
      _name: string,
      fn: (obs: { update: typeof obsUpdate }) => Promise<unknown>,
      _opts?: unknown,
    ) => fn({ update: obsUpdate }),
  );
  const propagateAttributes = vi.fn((_params: unknown, fn: () => unknown) =>
    fn(),
  );
  const isLangfuseEnabled = vi.fn(() => false);
  return {
    obsUpdate,
    startActiveObservation,
    propagateAttributes,
    isLangfuseEnabled,
  };
});

vi.mock("@langfuse/tracing", () => ({
  startActiveObservation: langfuseMocks.startActiveObservation,
  propagateAttributes: langfuseMocks.propagateAttributes,
}));

vi.mock("../observability/langfuse", () => ({
  isLangfuseEnabled: langfuseMocks.isLangfuseEnabled,
}));

import {
  MCP_INTENT_MAX_CHARS,
  instrumentMcpTool,
  recordMcpToolRejection,
  resolveMcpClient,
  sanitizeMcpIntent,
  sanitizeMcpPayload,
  type McpObservabilityContext,
} from "./observability";

function runInRequestContext<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const ctx: RequestContext = {
    requestId: "req_test_1",
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    method: "POST",
    path: "/api/mcp",
    startTime: Date.now(),
    wideEvent: {},
  };
  return requestContextStorage.run(ctx, fn);
}

const baseContext: McpObservabilityContext = {
  workspaceId: "ws_123",
  workspaceName: "Acme Analytics",
  userId: "user_456",
  credential: {
    oauthClientId: "claude-code",
  },
};

describe("MCP tool observability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    langfuseMocks.isLangfuseEnabled.mockReturnValue(false);
  });

  it("no-ops Langfuse when disabled while still enriching the canonical wide event", async () => {
    const reqCtx: RequestContext = {
      requestId: "req_test_disabled",
      traceId: "trace_1",
      method: "POST",
      path: "/api/mcp",
      startTime: Date.now(),
      wideEvent: {},
    };

    const result = await requestContextStorage.run(reqCtx, () =>
      instrumentMcpTool({
        toolName: "sql_execute_query",
        input: { sql: "SELECT 1" },
        context: baseContext,
        serverClientVersion: { name: "claude-code", version: "2.1.0" },
        execute: async () => ({ rows: [{ n: 1 }] }),
      }),
    );

    expect(result).toEqual({ rows: [{ n: 1 }] });
    expect(langfuseMocks.propagateAttributes).not.toHaveBeenCalled();
    expect(langfuseMocks.startActiveObservation).not.toHaveBeenCalled();

    expect(reqCtx.wideEvent).toMatchObject({
      event_type: "mcp.tool_call",
      mcp_tool: "sql_execute_query",
      mcp_client: "claude-code",
      mcp_client_version: "2.1.0",
      mcp_outcome: "ok",
      mcp_tool_calls: 1,
      user_id: "user_456",
      workspace_id: "ws_123",
    });
    expect(typeof reqCtx.wideEvent?.mcp_duration_ms).toBe("number");
  });

  it("emits a Langfuse tool observation with trace attribution when enabled", async () => {
    langfuseMocks.isLangfuseEnabled.mockReturnValue(true);

    const reqCtx: RequestContext = {
      requestId: "req_test_enabled",
      traceId: "trace_2",
      method: "POST",
      path: "/api/mcp",
      startTime: Date.now(),
      wideEvent: {},
    };

    const result = await requestContextStorage.run(reqCtx, () =>
      instrumentMcpTool({
        toolName: "query_metric",
        input: { metrics: ["mrr"], apiKey: "revops_secret123456" },
        context: {
          ...baseContext,
          credential: {
            oauthClientId: "claude-desktop",
            agentSessionId: "sess_99",
          },
        },
        serverClientVersion: { name: "claude-desktop", version: "1.4.2" },
        execute: async () => ({ rows: [{ mrr: 42000 }] }),
      }),
    );

    expect(result).toEqual({ rows: [{ mrr: 42000 }] });
    expect(langfuseMocks.propagateAttributes).toHaveBeenCalledWith(
      expect.objectContaining({
        traceName: "mcp.query_metric",
        userId: "user_456",
        sessionId: "sess_99",
        tags: ["mcp", "claude-desktop"],
        metadata: {
          mcp_tool: "query_metric",
          mcp_client: "claude-desktop",
          mcp_client_version: "1.4.2",
          workspace_id: "ws_123",
          user_id: "user_456",
        },
      }),
      expect.any(Function),
    );
    expect(langfuseMocks.startActiveObservation).toHaveBeenCalledWith(
      "mcp.query_metric",
      expect.any(Function),
      { asType: "tool" },
    );
    expect(langfuseMocks.obsUpdate).toHaveBeenNthCalledWith(1, {
      input: { metrics: ["mrr"], apiKey: "[REDACTED]" },
      metadata: expect.objectContaining({
        mcp_tool: "query_metric",
        mcp_client: "claude-desktop",
        mcp_client_version: "1.4.2",
        user_id: "user_456",
        workspace_id: "ws_123",
        workspace_name: "Acme Analytics",
        auth_type: "oauth",
        surface: "external-mcp",
      }),
    });
    expect(langfuseMocks.obsUpdate).toHaveBeenNthCalledWith(2, {
      output: { rows: [{ mrr: 42000 }] },
    });
    expect(reqCtx.wideEvent?.mcp_outcome).toBe("ok");
  });

  it("marks both Langfuse observation and wide event as error when tool throws", async () => {
    langfuseMocks.isLangfuseEnabled.mockReturnValue(true);

    const reqCtx: RequestContext = {
      requestId: "req_test_throw",
      traceId: "trace_3",
      method: "POST",
      path: "/api/mcp",
      startTime: Date.now(),
      wideEvent: {},
    };

    const err = Object.assign(
      new Error(
        "Failed connecting to postgres://alice:supersecret@db.local/prod",
      ),
      { code: "ECONNREFUSED" },
    );

    await expect(
      requestContextStorage.run(reqCtx, () =>
        instrumentMcpTool({
          toolName: "sql_execute_query",
          input: { sql: "SELECT 1" },
          context: baseContext,
          execute: async () => {
            throw err;
          },
        }),
      ),
    ).rejects.toThrow("Failed connecting");

    expect(langfuseMocks.obsUpdate).toHaveBeenLastCalledWith({
      level: "ERROR",
      statusMessage: "Failed connecting to ***REDACTED_CONNECTION_STRING***",
    });
    expect(reqCtx.wideEvent).toMatchObject({
      mcp_tool: "sql_execute_query",
      mcp_outcome: "error",
      mcp_tool_calls: 1,
      error_name: "Error",
      error_code: "ECONNREFUSED",
    });
  });

  it("classifies domain { success: false } tool results as ERROR in both Langfuse and wide events", async () => {
    langfuseMocks.isLangfuseEnabled.mockReturnValue(true);

    const reqCtx: RequestContext = {
      requestId: "req_test_domain_err",
      traceId: "trace_4",
      method: "POST",
      path: "/api/mcp",
      startTime: Date.now(),
      wideEvent: {},
    };

    const result = await requestContextStorage.run(reqCtx, () =>
      instrumentMcpTool({
        toolName: "dbt_run_model",
        input: { model: "fct_revenue" },
        context: baseContext,
        execute: async () => ({
          success: false,
          error: "Relation fct_revenue does not exist",
          code: "DBT_COMPILE_ERROR",
        }),
      }),
    );

    expect(result).toMatchObject({ success: false });
    expect(langfuseMocks.obsUpdate).toHaveBeenLastCalledWith({
      output: {
        success: false,
        error: "Relation fct_revenue does not exist",
        code: "DBT_COMPILE_ERROR",
      },
      level: "ERROR",
      statusMessage: "Relation fct_revenue does not exist",
    });
    expect(reqCtx.wideEvent).toMatchObject({
      mcp_outcome: "error",
      error_message: "Relation fct_revenue does not exist",
      error_code: "DBT_COMPILE_ERROR",
    });
  });

  it("records pre-execution rejections onto the canonical wide event", () => {
    const reqCtx: RequestContext = {
      requestId: "req_test_reject",
      traceId: "trace_5",
      method: "POST",
      path: "/api/mcp",
      startTime: Date.now(),
      wideEvent: {},
    };

    requestContextStorage.run(reqCtx, () => {
      recordMcpToolRejection({
        toolName: "members_invite",
        context: baseContext,
        outcome: "unauthorized",
        reason: "Tool members_invite is not authorized",
      });
    });

    expect(reqCtx.wideEvent).toMatchObject({
      event_type: "mcp.tool_call",
      mcp_tool: "members_invite",
      mcp_client: "claude-code",
      mcp_outcome: "unauthorized",
      mcp_tool_calls: 1,
      error_code: "unauthorized",
      error_message: "Tool members_invite is not authorized",
    });
  });

  it("resolves MCP client attribution across surfaces and credentials", () => {
    expect(
      resolveMcpClient(baseContext, { name: "cursor", version: "0.49.0" }),
    ).toEqual({ client: "cursor", version: "0.49.0" });

    expect(resolveMcpClient({ workspaceId: "ws_1", acpDesktop: true })).toEqual(
      { client: "desktop-acp" },
    );

    expect(
      resolveMcpClient({
        workspaceId: "ws_1",
        automationKey: true,
        credential: { apiKeyId: "k1" },
      }),
    ).toEqual({ client: "automation" });

    expect(
      resolveMcpClient({
        workspaceId: "ws_1",
        credential: { apiKeyId: "k1", apiKeyName: "CI" },
      }),
    ).toEqual({ client: "api-key" });

    expect(resolveMcpClient({ workspaceId: "ws_1" })).toEqual({
      client: "unknown",
    });
  });

  it("redacts secrets, strips binary image blobs, caps large payloads, and handles cycles", () => {
    const cyclic: Record<string, unknown> = {
      password: "hunter2",
      nested: {
        authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.payload12345.sig123456789",
        conn: "mongodb+srv://admin:s3cr3t@cluster.example.net/mako",
        key: "revops_live_abcdefghijklmnop",
        openai: "sk-proj-1234567890abcdef",
      },
      mcpContent: [
        {
          type: "image",
          mimeType: "image/png",
          data: "A".repeat(50_000),
        },
      ],
      hugeList: Array.from({ length: 40 }, (_, i) => i),
    };
    cyclic.self = cyclic;

    const sanitized = sanitizeMcpPayload(cyclic) as Record<string, unknown>;
    expect(sanitized.password).toBe("[REDACTED]");
    expect(sanitized.self).toBe("[Circular]");

    const nested = sanitized.nested as Record<string, unknown>;
    expect(nested.authorization).toBe("[REDACTED]");
    expect(nested.conn).toBe("***REDACTED_CONNECTION_STRING***");
    expect(nested.key).toBe("***REDACTED_API_KEY***");
    expect(nested.openai).toBe("***REDACTED_API_KEY***");

    const content = sanitized.mcpContent as Array<Record<string, unknown>>;
    expect(content[0]).toEqual({
      type: "image",
      mimeType: "image/png",
      data: "[binary image omitted: 50000 chars]",
    });

    const hugeList = sanitized.hugeList as unknown[];
    expect(hugeList).toHaveLength(26);
    expect(hugeList[25]).toBe("… [15 more items]");

    // Total serialized payload cap
    const massive: Record<string, string> = {};
    for (let i = 0; i < 20; i++) {
      massive[`k${i}`] = "x".repeat(1_000);
    }
    const capped = sanitizeMcpPayload(massive) as Record<string, unknown>;
    expect(capped._truncated).toBe(true);
    expect(typeof capped.preview).toBe("string");
    expect((capped.preview as string).length).toBeLessThanOrEqual(8_005);
  });

  it("works cleanly outside an HTTP request context (no throw)", async () => {
    const out = await runInRequestContext(() =>
      instrumentMcpTool({
        toolName: "list_metrics",
        input: {},
        context: { workspaceId: "ws_1" },
        execute: async () => ({ metrics: [] }),
      }),
    );
    expect(out).toEqual({ metrics: [] });

    const outside = await instrumentMcpTool({
      toolName: "list_metrics",
      input: {},
      context: { workspaceId: "ws_1" },
      execute: async () => ({ metrics: [] }),
    });
    expect(outside).toEqual({ metrics: [] });
  });

  it("redacts secret httpHeaders values in sanitized MCP payloads", () => {
    const sanitized = sanitizeMcpPayload({
      type: "clickhouse",
      connection: {
        host: "https://clickhouse.example.com",
        password: "secret_password_123",
        httpHeaders: [
          {
            name: "CF-Access-Client-Id",
            value: "cf_id_value",
            secret: true,
          },
          {
            name: "CF-Access-Client-Secret",
            value: "cf_secret_value",
            secret: false,
          },
          {
            name: "X-Custom-Tag",
            value: "analytics",
            secret: false,
          },
        ],
      },
    }) as { connection: Record<string, unknown> };

    expect(sanitized.connection.password).toBe("[REDACTED]");
    expect(sanitized.connection.httpHeaders).toEqual([
      { name: "CF-Access-Client-Id", secret: true, value: "[REDACTED]" },
      { name: "CF-Access-Client-Secret", secret: true, value: "[REDACTED]" },
      { name: "X-Custom-Tag", secret: false, value: "analytics" },
    ]);
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain("secret_password_123");
    expect(serialized).not.toContain("cf_id_value");
    expect(serialized).not.toContain("cf_secret_value");

    // Map-form httpHeaders: every value redacted
    const sanitizedMap = sanitizeMcpPayload({
      connection: {
        httpHeaders: {
          "CF-Access-Client-Id": "cf_id_map_val",
          "X-Auth": "x_auth_map_val",
        },
      },
    }) as { connection: Record<string, unknown> };
    expect(sanitizedMap.connection.httpHeaders).toEqual({
      "CF-Access-Client-Id": "[REDACTED]",
      "X-Auth": "[REDACTED]",
    });
    expect(JSON.stringify(sanitizedMap)).not.toContain("cf_id_map_val");
    expect(JSON.stringify(sanitizedMap)).not.toContain("x_auth_map_val");
  });

  it("sanitizes, masks secrets, and caps caller intent strings", () => {
    expect(sanitizeMcpIntent(undefined)).toBeUndefined();
    expect(sanitizeMcpIntent(42)).toBeUndefined();
    expect(sanitizeMcpIntent("   \n\t  ")).toBeUndefined();

    expect(sanitizeMcpIntent("  Investigate\nQ4\tchurn\0spike  ")).toBe(
      "Investigate Q4 churnspike",
    );

    const withSecret = sanitizeMcpIntent(
      "Debug auth using Bearer secret_tok_1234567890 and revops_abc123456789",
    );
    expect(withSecret).toBe(
      "Debug auth using Bearer ***REDACTED*** and ***REDACTED_API_KEY***",
    );
    expect(withSecret).not.toContain("secret_tok_1234567890");
    expect(withSecret).not.toContain("revops_abc123456789");

    const overlong = sanitizeMcpIntent("a".repeat(500));
    expect(overlong).toHaveLength(MCP_INTENT_MAX_CHARS);
  });

  it("persists mcp_intent onto wide events, rejections, and Langfuse metadata", async () => {
    langfuseMocks.isLangfuseEnabled.mockReturnValue(true);
    const longIntent = `Check monthly ARR breakdown for board deck ${"x".repeat(230)}`;

    const reqCtx: RequestContext = {
      requestId: "req_intent_1",
      traceId: "trace_intent_1",
      method: "POST",
      path: "/api/mcp",
      startTime: Date.now(),
      wideEvent: {},
    };

    await requestContextStorage.run(reqCtx, () =>
      instrumentMcpTool({
        toolName: "query_metric",
        input: { metrics: ["arr"] },
        context: baseContext,
        intent: longIntent,
        execute: async () => ({ rows: [] }),
      }),
    );

    expect(reqCtx.wideEvent?.mcp_intent).toBe(longIntent);

    // Langfuse propagated metadata is clamped to 200 chars; observation metadata keeps up to 300 chars
    expect(langfuseMocks.propagateAttributes).toHaveBeenCalledTimes(1);
    const propagatedArg = langfuseMocks.propagateAttributes.mock
      .calls[0][0] as {
      metadata: Record<string, string>;
    };
    expect(propagatedArg.metadata.mcp_intent).toBe(longIntent.slice(0, 200));

    const obsUpdateArg = langfuseMocks.obsUpdate.mock.calls[0][0] as {
      metadata: Record<string, unknown>;
    };
    expect(obsUpdateArg.metadata.mcp_intent).toBe(longIntent);

    // Rejections also carry mcp_intent on the wide event
    const rejCtx: RequestContext = {
      requestId: "req_intent_rej",
      traceId: "trace_intent_rej",
      method: "POST",
      path: "/api/mcp",
      startTime: Date.now(),
      wideEvent: {},
    };
    requestContextStorage.run(rejCtx, () =>
      recordMcpToolRejection({
        toolName: "bad_tool",
        context: baseContext,
        outcome: "unknown_tool",
        reason: "Unknown tool: bad_tool",
        intent: "Check churn rate",
      }),
    );
    expect(rejCtx.wideEvent?.mcp_intent).toBe("Check churn rate");

    // Batched call without intent clears earlier call's mcp_intent
    await requestContextStorage.run(reqCtx, () =>
      instrumentMcpTool({
        toolName: "list_metrics",
        input: {},
        context: baseContext,
        execute: async () => ({ metrics: [] }),
      }),
    );
    expect(reqCtx.wideEvent?.mcp_tool).toBe("list_metrics");
    expect(reqCtx.wideEvent?.mcp_intent).toBeNull();
  });
});
