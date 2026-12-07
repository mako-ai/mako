/**
 * Refresh tier parsing, precedence, artifact-key stability, and `mako_tier`
 * BigQuery job label emission (Step 1: labels & schema only, 0 behavior change).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";

const mockState = vi.hoisted(() => ({
  manifestContents: null as string | null,
  manifestError: false,
  capturedLabels: [] as Array<Record<string, string>>,
  capturedJobLabels: [] as Array<Record<string, string>>,
}));

vi.mock("./worktree.service", () => ({
  globFiles: vi.fn(async () => []),
  readFile: vi.fn(async (_project: unknown, relPath: string) => {
    if (relPath === "mako.json") {
      if (mockState.manifestError || mockState.manifestContents === null) {
        throw new Error("ENOENT: no such file mako.json");
      }
      return {
        path: "mako.json",
        contents: mockState.manifestContents,
        isBinary: false,
        size: mockState.manifestContents.length,
      };
    }
    throw new Error(`Unexpected readFile: ${relPath}`);
  }),
}));

vi.mock("../repositories/connections", () => ({
  connectionsRepo: {
    findDatabaseConnectionById: vi.fn(async (id: string, wsId: string) => ({
      _id: new Types.ObjectId(id),
      workspaceId: new Types.ObjectId(wsId),
      type: "bigquery",
      name: "BQ",
    })),
  },
}));

vi.mock("../dbt/dbt-environments.service", () => ({
  resolveDbtBoundCode: vi.fn(async ({ code }: { code: string }) => code),
}));

vi.mock("../services/parquet-build.service", async importOriginal => {
  const actual =
    await importOriginal<typeof import("../services/parquet-build.service")>();
  const { bigQueryJobLabels, currentQueryLabels } =
    await import("../services/bigquery-labels");
  return {
    ...actual,
    buildQueryParquetFile: vi.fn(async () => {
      mockState.capturedLabels.push(currentQueryLabels());
      mockState.capturedJobLabels.push(
        bigQueryJobLabels({ workspaceId: "ws-1", priority: "BATCH" }),
      );
      return {
        filePath: "/tmp/fake.parquet",
        rowCount: 3,
        byteSize: 128,
        compression: "ZSTD",
        encodeDurationMs: 1,
      };
    }),
    storeParquetArtifactFile: vi.fn(async () => undefined),
  };
});

vi.mock("../services/binding-snapshot", () => ({
  snapshotFromParquetBestEffort: vi.fn(async () => null),
  storeParquetWithSnapshot: vi.fn(async () => undefined),
}));

vi.mock("./bindings/state", () => ({
  recordBindingRun: vi.fn(async () => undefined),
}));

import {
  bindingArtifactKey,
  bindingDefinitionHash,
  bindingFromSource,
  buildResolvedBindingParquet,
  materializeAppBinding,
  parseRefreshTier,
  resolveRefreshTier,
  sameBindingDefinition,
} from "./bindings.service";
import { parseAppManifest } from "./app-paths";
import { rowToIndex } from "./app-index/sync";
import { mongoAppIndexEntryToRecord } from "../repositories/apps-metadata/mapper";
import type {
  IAppProject,
  IDatabaseConnection,
} from "../database/workspace-schema";

const CONN_ID = new Types.ObjectId().toString();
const WS_ID = new Types.ObjectId();
const PROJECT = {
  _id: new Types.ObjectId(),
  workspaceId: WS_ID,
  slug: "sales-dashboard",
  defaultBranch: "main",
} as unknown as IAppProject;
const BQ_CONN = {
  _id: new Types.ObjectId(CONN_ID),
  workspaceId: WS_ID,
  type: "bigquery",
} as unknown as IDatabaseConnection;

function requireBinding(name: string, source: string) {
  const b = bindingFromSource(name, source);
  if (!b) throw new Error(`Expected binding "${name}" to parse`);
  return b;
}

beforeEach(() => {
  mockState.manifestContents = null;
  mockState.manifestError = false;
  mockState.capturedLabels = [];
  mockState.capturedJobLabels = [];
  vi.clearAllMocks();
});

describe("parseRefreshTier & resolveRefreshTier", () => {
  it("parses valid tiers case-insensitively and trims whitespace", () => {
    expect(parseRefreshTier("critical")).toBe("critical");
    expect(parseRefreshTier("standard")).toBe("standard");
    expect(parseRefreshTier("low")).toBe("low");
    expect(parseRefreshTier("  CRITICAL  ")).toBe("critical");
    expect(parseRefreshTier("Standard")).toBe("standard");
    expect(parseRefreshTier("\tLoW\n")).toBe("low");
  });

  it("ignores invalid or non-string values safely", () => {
    expect(parseRefreshTier(undefined)).toBeUndefined();
    expect(parseRefreshTier(null)).toBeUndefined();
    expect(parseRefreshTier("")).toBeUndefined();
    expect(parseRefreshTier("   ")).toBeUndefined();
    expect(parseRefreshTier("high")).toBeUndefined();
    expect(parseRefreshTier("p0")).toBeUndefined();
    expect(parseRefreshTier(42)).toBeUndefined();
    expect(parseRefreshTier({ tier: "critical" })).toBeUndefined();
  });

  it("enforces precedence: binding.tier > mako.json refreshTier > standard", () => {
    expect(
      resolveRefreshTier({ bindingTier: "critical", appRefreshTier: "low" }),
    ).toBe("critical");
    expect(
      resolveRefreshTier({ bindingTier: "low", appRefreshTier: "critical" }),
    ).toBe("low");
    expect(resolveRefreshTier({ appRefreshTier: "critical" })).toBe("critical");
    expect(resolveRefreshTier({ appRefreshTier: "low" })).toBe("low");
    expect(resolveRefreshTier({})).toBe("standard");
  });
});

describe("binding front matter `-- tier:`", () => {
  it("parses valid tiers, handles case-insensitivity, and ignores invalid values", () => {
    const critical = bindingFromSource(
      "revenue",
      `-- connection: ${CONN_ID}\n-- tier: CRITICAL\nSELECT 1\n`,
    );
    expect(critical?.tier).toBe("critical");

    const low = bindingFromSource(
      "archive",
      `-- connection: ${CONN_ID}\n-- tier:   low  \nSELECT 1\n`,
    );
    expect(low?.tier).toBe("low");

    const invalid = bindingFromSource(
      "weird",
      `-- connection: ${CONN_ID}\n-- tier: ultra-fast\nSELECT 1\n`,
    );
    expect(invalid).not.toBeNull();
    expect(invalid?.tier).toBeUndefined();
    expect(invalid?.code).toBe("SELECT 1\n");
  });

  it("does not alter bindingArtifactKey, bindingDefinitionHash, or sameBindingDefinition", () => {
    const plain = requireBinding(
      "revenue",
      `-- connection: ${CONN_ID}\nSELECT 1 AS n\n`,
    );
    const critical = requireBinding(
      "revenue",
      `-- connection: ${CONN_ID}\n-- tier: critical\nSELECT 1 AS n\n`,
    );
    const low = requireBinding(
      "revenue",
      `-- connection: ${CONN_ID}\n-- tier: low\nSELECT 1 AS n\n`,
    );

    expect(bindingDefinitionHash(critical)).toBe(bindingDefinitionHash(plain));
    expect(bindingDefinitionHash(low)).toBe(bindingDefinitionHash(plain));
    expect(bindingArtifactKey(critical)).toBe(bindingArtifactKey(plain));
    expect(bindingArtifactKey(low)).toBe(bindingArtifactKey(plain));
    expect(sameBindingDefinition(critical, low)).toBe(true);
    expect(sameBindingDefinition(critical, plain)).toBe(true);
  });
});

describe("mako.json refreshTier parsing & index compatibility", () => {
  it("parses refreshTier and refresh_tier alias, ignoring invalid values", () => {
    expect(
      parseAppManifest(JSON.stringify({ title: "A", refreshTier: "LOW" }), "a")
        .refreshTier,
    ).toBe("low");
    expect(
      parseAppManifest(
        JSON.stringify({ title: "A", refresh_tier: " critical " }),
        "a",
      ).refreshTier,
    ).toBe("critical");
    // Canonical refreshTier wins over refresh_tier when both are valid.
    expect(
      parseAppManifest(
        JSON.stringify({
          title: "A",
          refreshTier: "critical",
          refresh_tier: "low",
        }),
        "a",
      ).refreshTier,
    ).toBe("critical");
    // Invalid refreshTier is ignored safely.
    expect(
      parseAppManifest(
        JSON.stringify({ title: "A", refreshTier: "bogus" }),
        "a",
      ).refreshTier,
    ).toBeUndefined();
    expect(
      parseAppManifest(JSON.stringify({ title: "A" }), "a").refreshTier,
    ).toBeUndefined();
  });

  it("preserves optional refreshTier on indexed schedule entries with full backward compatibility", () => {
    const row = rowToIndex({
      appId: "6a9411eb4c8b33609a65e665",
      path: "apps/sales",
      slug: "sales",
      scope: "workspace",
      treeOid: "abc",
      title: "Sales",
      hasManifestId: true,
      schedules: [
        { binding: "kpi", cron: "0 * * * *", refreshTier: "critical" },
        { binding: "legacy", cron: "0 6 * * *" },
      ],
      tables: [],
      bindingTables: [],
      bindings: ["kpi", "legacy"],
    });
    expect(row.schedules).toEqual([
      { binding: "kpi", cron: "0 * * * *", refreshTier: "critical" },
      { binding: "legacy", cron: "0 6 * * *" },
    ]);

    const mapped = mongoAppIndexEntryToRecord({
      _id: new Types.ObjectId(),
      workspaceId: WS_ID,
      appId: "6a9411eb4c8b33609a65e665",
      path: "apps/sales",
      slug: "sales",
      scope: "workspace",
      treeOid: "abc",
      title: "Sales",
      indexedSha: "deadbeef",
      schedules: [
        { binding: "kpi", cron: "0 * * * *", refreshTier: "low" },
        { binding: "legacy", cron: "0 6 * * *" },
      ],
    });
    expect(mapped.schedules).toEqual([
      { binding: "kpi", cron: "0 * * * *", refreshTier: "low" },
      { binding: "legacy", cron: "0 6 * * *" },
    ]);
  });
});

describe("mako_tier BigQuery job label emission", () => {
  it("emits mako_tier in buildResolvedBindingParquet with binding > app > standard precedence", async () => {
    const withTier = requireBinding(
      "kpi",
      `-- connection: ${CONN_ID}\n-- tier: critical\nSELECT 1\n`,
    );
    const withoutTier = requireBinding(
      "summary",
      `-- connection: ${CONN_ID}\nSELECT 1\n`,
    );

    await buildResolvedBindingParquet(
      PROJECT,
      withTier,
      BQ_CONN,
      withTier.code,
      {
        appRefreshTier: "low",
      },
    );
    await buildResolvedBindingParquet(
      PROJECT,
      withoutTier,
      BQ_CONN,
      withoutTier.code,
      { appRefreshTier: "low" },
    );
    await buildResolvedBindingParquet(
      PROJECT,
      withoutTier,
      BQ_CONN,
      withoutTier.code,
    );

    expect(mockState.capturedLabels.map(l => l.mako_tier)).toEqual([
      "critical",
      "low",
      "standard",
    ]);
    expect(mockState.capturedJobLabels.map(l => l.mako_tier)).toEqual([
      "critical",
      "low",
      "standard",
    ]);
  });

  it("emits mako_tier from mako.json in materializeAppBinding, overridden by binding.tier, defaulting to standard", async () => {
    mockState.manifestContents = JSON.stringify({
      title: "Sales",
      refreshTier: "low",
    });

    const withoutTier = requireBinding(
      "summary",
      `-- connection: ${CONN_ID}\nSELECT 1\n`,
    );
    const withTier = requireBinding(
      "kpi",
      `-- connection: ${CONN_ID}\n-- tier: critical\nSELECT 1\n`,
    );

    // 1. Inherits mako.json refreshTier ("low")
    await materializeAppBinding(PROJECT, "summary", "scheduler", {
      binding: withoutTier,
    });
    // 2. Binding front matter ("critical") overrides mako.json ("low")
    await materializeAppBinding(PROJECT, "kpi", "scheduler", {
      binding: withTier,
    });
    // 3. Missing/unreadable mako.json falls back cleanly to "standard"
    mockState.manifestError = true;
    await materializeAppBinding(PROJECT, "summary", "scheduler", {
      binding: withoutTier,
    });

    expect(mockState.capturedLabels.map(l => l.mako_tier)).toEqual([
      "low",
      "critical",
      "standard",
    ]);
    expect(mockState.capturedJobLabels.map(l => l.mako_tier)).toEqual([
      "low",
      "critical",
      "standard",
    ]);
    expect(mockState.capturedJobLabels[0]).toMatchObject({
      mako_source: "app_binding",
      mako_app: "sales-dashboard",
      mako_binding: "summary",
      mako_tier: "low",
      mako_trigger: "scheduler",
    });
  });
});
