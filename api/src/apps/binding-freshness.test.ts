import { describe, expect, it, vi } from "vitest";
import type { IDatabaseConnection } from "../database/workspace-schema";
import {
  BINDING_MAX_SKIP_AGE_MS,
  checkBindingFreshness,
  createMemoryFreshnessCache,
  hasTimeRollingFunction,
  hasWildcardTableRef,
  parseBigQueryTableRef,
  type BindingFreshnessDeps,
} from "./binding-freshness";
import { bindingArtifactKey, bindingFromSource } from "./bindings/definition";
import type { AppBindingStateDoc } from "./bindings/state";

const bqConnection = {
  _id: "507f1f77bcf86cd799439011",
  type: "bigquery",
  name: "prod-bq",
} as unknown as IDatabaseConnection;

const pgConnection = {
  _id: "507f1f77bcf86cd799439012",
  type: "postgresql",
  name: "prod-pg",
} as unknown as IDatabaseConnection;

function makeBinding(sql: string, extraFrontMatter = "") {
  const source = [
    "-- connection: 507f1f77bcf86cd799439011",
    "-- schedule: */15 * * * *",
    extraFrontMatter,
    sql,
  ]
    .filter(Boolean)
    .join("\n");
  const binding = bindingFromSource("sales", source);
  if (!binding) throw new Error("Expected valid binding");
  return binding;
}

const t0 = new Date("2026-12-04T10:00:00Z"); // last materialized
const now = new Date("2026-12-04T10:15:00Z"); // 15 min later

function stateFor(
  binding: ReturnType<typeof makeBinding>,
  overrides: Partial<AppBindingStateDoc> = {},
): AppBindingStateDoc {
  return {
    lastMaterializedAt: t0,
    lastRowCount: 42,
    history: [
      {
        at: t0,
        status: "ready",
        artifactKey: bindingArtifactKey(binding),
        rowCount: 42,
      },
    ],
    ...overrides,
  };
}

function makeDeps(
  rowsByDataset: Record<
    string,
    Array<{
      table_name: string;
      table_type?: string;
      last_modified_time: number | string | null;
    }>
  >,
  overrides: Partial<BindingFreshnessDeps> = {},
) {
  const runQuery = vi.fn(async (_conn: IDatabaseConnection, sql: string) => {
    for (const [dataset, rows] of Object.entries(rowsByDataset)) {
      if (sql.includes(`\`${dataset}\`.INFORMATION_SCHEMA.TABLES`)) {
        return { success: true, data: rows };
      }
    }
    return { success: true, data: [] };
  });
  const cache = createMemoryFreshnessCache();
  const deps: BindingFreshnessDeps = {
    resolveConnection: vi.fn(async () => bqConnection),
    runQuery,
    cache,
    now: () => now,
    ...overrides,
  };
  return { deps, runQuery, cache };
}

describe("binding-freshness helpers", () => {
  it("detects time-rolling SQL functions while ignoring comments", () => {
    expect(
      hasTimeRollingFunction("SELECT * FROM ds.t WHERE d = CURRENT_DATE()"),
    ).toBe(true);
    expect(hasTimeRollingFunction("SELECT CURRENT_TIMESTAMP FROM ds.t")).toBe(
      true,
    );
    expect(
      hasTimeRollingFunction("SELECT current_datetime('UTC') FROM ds.t"),
    ).toBe(true);
    expect(hasTimeRollingFunction("SELECT NOW() FROM ds.t")).toBe(true);
    expect(
      hasTimeRollingFunction(
        "-- uses CURRENT_DATE in old version\nSELECT * FROM ds.t",
      ),
    ).toBe(false);
    expect(hasTimeRollingFunction("/* NOW() */\nSELECT * FROM ds.t")).toBe(
      false,
    );
  });

  it("detects wildcard table references (quoted and unquoted)", () => {
    expect(hasWildcardTableRef("SELECT * FROM `proj.ds.events_*`")).toBe(true);
    expect(hasWildcardTableRef("SELECT * FROM ds.events_*")).toBe(true);
    expect(hasWildcardTableRef("SELECT * FROM ds.a JOIN ds.b_* ON 1=1")).toBe(
      true,
    );
    expect(hasWildcardTableRef("SELECT * FROM ds.events")).toBe(false);
  });

  it("parses valid BigQuery table refs and rejects unsafe/ambiguous ones", () => {
    expect(parseBigQueryTableRef("proj.analytics.fct_orders")).toEqual({
      project: "proj",
      dataset: "analytics",
      table: "fct_orders",
      datasetKey: "proj.analytics",
    });
    expect(parseBigQueryTableRef("analytics.fct_orders")).toEqual({
      project: undefined,
      dataset: "analytics",
      table: "fct_orders",
      datasetKey: "analytics",
    });
    expect(parseBigQueryTableRef("fct_orders")).toBeNull();
    expect(parseBigQueryTableRef("proj.ds.events_*")).toBeNull();
    expect(parseBigQueryTableRef("{{dbt_schema}}.fct_orders")).toBeNull();
    expect(parseBigQueryTableRef("ds.information_schema.tables")).toBeNull();
    expect(parseBigQueryTableRef("ds.__tables__")).toBeNull();
  });
});

describe("checkBindingFreshness", () => {
  it("skips when all referenced BigQuery base tables are older than lastMaterializedAt", async () => {
    const binding = makeBinding(
      "SELECT * FROM `my-proj.analytics.fct_orders` o JOIN `my-proj.analytics.dim_users` u ON o.uid = u.id",
    );
    const { deps, runQuery } = makeDeps({
      "my-proj.analytics": [
        {
          table_name: "fct_orders",
          table_type: "BASE TABLE",
          last_modified_time: t0.getTime() - 60_000,
        },
        {
          table_name: "dim_users",
          table_type: "BASE TABLE",
          last_modified_time: t0.getTime(), // exact equality still unchanged
        },
      ],
    });

    const decision = await checkBindingFreshness(
      { workspaceId: "ws1", binding, state: stateFor(binding) },
      deps,
    );

    expect(decision).toEqual({
      skip: true,
      reason: "upstream_unchanged",
      artifactKey: bindingArtifactKey(binding),
      maxLastModifiedAt: t0,
      lastMaterializedAt: t0,
      tables: ["my-proj.analytics.dim_users", "my-proj.analytics.fct_orders"],
    });
    expect(runQuery).toHaveBeenCalledTimes(1);
  });

  it("builds when any referenced table was modified after lastMaterializedAt", async () => {
    const binding = makeBinding(
      "SELECT * FROM `my-proj.analytics.fct_orders` o JOIN `my-proj.analytics.dim_users` u ON o.uid = u.id",
    );
    const { deps } = makeDeps({
      "my-proj.analytics": [
        {
          table_name: "fct_orders",
          table_type: "BASE TABLE",
          last_modified_time: t0.getTime() - 60_000,
        },
        {
          table_name: "dim_users",
          table_type: "BASE TABLE",
          last_modified_time: t0.getTime() + 1_000,
        },
      ],
    });

    const decision = await checkBindingFreshness(
      { workspaceId: "ws1", binding, state: stateFor(binding) },
      deps,
    );

    expect(decision).toEqual({ skip: false, reason: "upstream_modified" });
  });

  it("caches BigQuery dataset metadata for 60s across bindings on the same dataset", async () => {
    const b1 = makeBinding("SELECT * FROM `my-proj.analytics.fct_orders`");
    const b2 = makeBinding("SELECT * FROM `my-proj.analytics.dim_users`");
    const { deps, runQuery } = makeDeps({
      "my-proj.analytics": [
        {
          table_name: "fct_orders",
          table_type: "BASE TABLE",
          last_modified_time: t0.getTime() - 10_000,
        },
        {
          table_name: "dim_users",
          table_type: "BASE TABLE",
          last_modified_time: t0.getTime() - 5_000,
        },
      ],
    });

    const d1 = await checkBindingFreshness(
      { workspaceId: "ws1", binding: b1, state: stateFor(b1) },
      deps,
    );
    const d2 = await checkBindingFreshness(
      { workspaceId: "ws1", binding: b2, state: stateFor(b2) },
      deps,
    );

    expect(d1.skip).toBe(true);
    expect(d2.skip).toBe(true);
    expect(runQuery).toHaveBeenCalledTimes(1);
  });

  it("falls back to building when a referenced relation is a VIEW or EXTERNAL table", async () => {
    const binding = makeBinding("SELECT * FROM `my-proj.analytics.v_orders`");
    const { deps } = makeDeps({
      "my-proj.analytics": [
        {
          table_name: "v_orders",
          table_type: "VIEW",
          last_modified_time: t0.getTime() - 10_000,
        },
      ],
    });

    const decision = await checkBindingFreshness(
      { workspaceId: "ws1", binding, state: stateFor(binding) },
      deps,
    );
    expect(decision).toEqual({
      skip: false,
      reason: "missing_or_null_last_modified_time",
    });

    const extBinding = makeBinding("SELECT * FROM `my-proj.analytics.ext_csv`");
    const { deps: extDeps } = makeDeps({
      "my-proj.analytics": [
        {
          table_name: "ext_csv",
          table_type: "EXTERNAL",
          last_modified_time: null,
        },
      ],
    });
    await expect(
      checkBindingFreshness(
        {
          workspaceId: "ws1",
          binding: extBinding,
          state: stateFor(extBinding),
        },
        extDeps,
      ),
    ).resolves.toEqual({
      skip: false,
      reason: "missing_or_null_last_modified_time",
    });
  });

  it("falls back to building on wildcard tables", async () => {
    const binding = makeBinding("SELECT * FROM `my-proj.analytics.events_*`");
    const { deps, runQuery } = makeDeps({});
    const decision = await checkBindingFreshness(
      { workspaceId: "ws1", binding, state: stateFor(binding) },
      deps,
    );
    expect(decision).toEqual({ skip: false, reason: "wildcard_table" });
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("falls back to building on time-rolling SQL functions", async () => {
    for (const fn of [
      "CURRENT_DATE()",
      "CURRENT_TIMESTAMP()",
      "CURRENT_DATETIME()",
      "NOW()",
    ]) {
      const binding = makeBinding(
        `SELECT * FROM my_proj.analytics.orders WHERE ts >= ${fn}`,
      );
      const { deps, runQuery } = makeDeps({});
      const decision = await checkBindingFreshness(
        { workspaceId: "ws1", binding, state: stateFor(binding) },
        deps,
      );
      expect(decision).toEqual({ skip: false, reason: "time_rolling_sql" });
      expect(runQuery).not.toHaveBeenCalled();
    }
  });

  it("falls back to building when -- always_refresh: true is set", async () => {
    const binding = makeBinding(
      "SELECT * FROM `my-proj.analytics.fct_orders`",
      "-- always_refresh: true",
    );
    expect(binding.alwaysRefresh).toBe(true);
    const { deps, runQuery } = makeDeps({});
    const decision = await checkBindingFreshness(
      { workspaceId: "ws1", binding, state: stateFor(binding) },
      deps,
    );
    expect(decision).toEqual({ skip: false, reason: "always_refresh" });
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("enforces the 24h max-skip ceiling", async () => {
    const binding = makeBinding("SELECT * FROM `my-proj.analytics.fct_orders`");
    const { deps, runQuery } = makeDeps(
      {
        "my-proj.analytics": [
          {
            table_name: "fct_orders",
            table_type: "BASE TABLE",
            last_modified_time: t0.getTime() - 10_000,
          },
        ],
      },
      { now: () => new Date(t0.getTime() + BINDING_MAX_SKIP_AGE_MS) },
    );

    const decision = await checkBindingFreshness(
      { workspaceId: "ws1", binding, state: stateFor(binding) },
      deps,
    );
    expect(decision).toEqual({ skip: false, reason: "max_skip_age_exceeded" });
    expect(runQuery).not.toHaveBeenCalled();

    // Delayed freshness re-checks pass ignoreMaxSkipAge: true so they still
    // skip when upstream tables remain unchanged past the 24h ceiling.
    const recheckDecision = await checkBindingFreshness(
      {
        workspaceId: "ws1",
        binding,
        state: stateFor(binding),
        ignoreMaxSkipAge: true,
      },
      deps,
    );
    expect(recheckDecision).toMatchObject({
      skip: true,
      reason: "upstream_unchanged",
    });
    expect(runQuery).toHaveBeenCalledTimes(1);
  });

  it("falls back to building when SQL definition (artifactKey) changed", async () => {
    const oldBinding = makeBinding(
      "SELECT 1 FROM `my-proj.analytics.fct_orders`",
    );
    const newBinding = makeBinding(
      "SELECT 2 FROM `my-proj.analytics.fct_orders`",
    );
    const { deps, runQuery } = makeDeps({});

    const decision = await checkBindingFreshness(
      { workspaceId: "ws1", binding: newBinding, state: stateFor(oldBinding) },
      deps,
    );
    expect(decision).toEqual({ skip: false, reason: "definition_changed" });
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("falls back to building when extractTables is empty", async () => {
    const binding = makeBinding("SELECT 1 AS ok");
    const { deps, runQuery } = makeDeps({});
    const decision = await checkBindingFreshness(
      { workspaceId: "ws1", binding, state: stateFor(binding) },
      deps,
    );
    expect(decision).toEqual({ skip: false, reason: "no_tables_extracted" });
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("falls back to building for non-BigQuery connections", async () => {
    const binding = makeBinding("SELECT * FROM public.orders");
    const { deps, runQuery } = makeDeps(
      {},
      { resolveConnection: vi.fn(async () => pgConnection) },
    );
    const decision = await checkBindingFreshness(
      { workspaceId: "ws1", binding, state: stateFor(binding) },
      deps,
    );
    expect(decision).toEqual({ skip: false, reason: "unsupported_engine" });
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("falls back to building when BigQuery metadata query fails", async () => {
    const binding = makeBinding("SELECT * FROM `my-proj.analytics.fct_orders`");
    const { deps } = makeDeps(
      {},
      {
        runQuery: vi.fn(async () => ({
          success: false,
          error: "Access Denied",
        })),
      },
    );
    const decision = await checkBindingFreshness(
      { workspaceId: "ws1", binding, state: stateFor(binding) },
      deps,
    );
    expect(decision).toEqual({ skip: false, reason: "metadata_query_failed" });
  });

  it("resolves {{ dbt_schema }} before checking BigQuery metadata", async () => {
    const binding = makeBinding(
      "SELECT * FROM `my-proj.{{ dbt_schema }}.fct_orders`",
      "-- dbt_project: dbt_123",
    );
    const { deps } = makeDeps(
      {
        "my-proj.prod_marts": [
          {
            table_name: "fct_orders",
            table_type: "BASE TABLE",
            last_modified_time: t0.getTime() - 10_000,
          },
        ],
      },
      {
        resolveDbtCode: vi.fn(async ({ code }) =>
          code.replace(/\{\{\s*dbt_schema\s*\}\}/g, "prod_marts"),
        ),
      },
    );

    const decision = await checkBindingFreshness(
      { workspaceId: "ws1", binding, state: stateFor(binding) },
      deps,
    );
    expect(decision.skip).toBe(true);
  });
});
