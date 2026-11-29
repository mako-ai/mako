import { afterEach, expect, it, vi } from "vitest";

vi.mock("./pg.repo", () => ({
  PgDbtRepository: class {
    workspaceHasProject() {
      return "pg_direct";
    }
  },
}));
vi.mock("./mongo.repo", () => ({ MongoDbtRepository: class {} }));

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["mako", undefined],
  ["mako-canary", undefined],
  [undefined, undefined],
  ["mako-pr-1571", undefined],
  ["mako-pr-1571", "1"],
] as const)(
  "routes service %s (marker=%s) directly to PgDbtRepository after cutover retirement",
  async (service, marker) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("K_SERVICE", service);
    vi.stubEnv("MAKO_DBT_FENCE_V1", marker);
    vi.resetModules();
    const { dbtRepo } = await import("./index");
    expect(await dbtRepo.workspaceHasProject("workspace")).toBe("pg_direct");
  },
);
