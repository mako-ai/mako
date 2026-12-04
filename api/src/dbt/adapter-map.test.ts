import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DBT_BQ_LABELS_ENV,
  getDbtAdapterPackage,
  isDbtCompatibleConnectionType,
  renderDbtProfile,
} from "./adapter-map";
import { injectBigQueryQueryComment } from "./runner.service";
import type {
  IDatabaseConnection,
  IDbtEnvironment,
} from "../database/workspace-schema";

function connection(
  type: string,
  overrides: Record<string, unknown> = {},
): IDatabaseConnection {
  return {
    type,
    connection: {
      host: "db.internal",
      port: 5432,
      username: "analytics",
      password: "s3cr3t-do-not-leak",
      database: "warehouse",
      ...overrides,
    },
  } as unknown as IDatabaseConnection;
}

const env: IDbtEnvironment = {
  name: "prod",
  connectionId: "000000000000000000000000",
  targetSchema: "analytics",
  threads: 4,
} as unknown as IDbtEnvironment;

describe("renderDbtProfile secret isolation", () => {
  const secretBearingTypes = [
    "postgresql",
    "cloudsql-postgres",
    "redshift",
    "clickhouse",
    "mysql",
    "mssql",
  ];

  it.each(secretBearingTypes)(
    "%s keeps the password out of profiles.yml and in the env map",
    type => {
      const { profilesYml, secretEnv } = renderDbtProfile(
        connection(type),
        env,
      );
      expect(profilesYml).not.toContain("s3cr3t-do-not-leak");
      expect(profilesYml).toContain("DBT_SECRET_PASSWORD");
      expect(secretEnv.DBT_SECRET_PASSWORD).toBe("s3cr3t-do-not-leak");
    },
  );

  it("bigquery writes the service-account JSON to a keyfile, not profiles.yml", () => {
    const sa = JSON.stringify({
      type: "service_account",
      project_id: "my-proj",
      client_email: "svc@my-proj.iam.gserviceaccount.com",
      private_key:
        "-----BEGIN PRIVATE KEY-----\nPK\n-----END PRIVATE KEY-----\n",
    });
    const { profilesYml, secretEnv, keyfiles } = renderDbtProfile(
      connection("bigquery", { service_account_json: sa }),
      env,
    );
    // Private key never appears in the rendered profile…
    expect(profilesYml).not.toContain("BEGIN PRIVATE KEY");
    // …the project id is surfaced and the keyfile is referenced via env_var.
    expect(profilesYml).toContain("my-proj");
    expect(profilesYml).toContain("DBT_BQ_KEYFILE");
    // The SA JSON is not placed in the secret-env map…
    expect(secretEnv.DBT_SECRET_BQ_KEYFILE_JSON).toBeUndefined();
    // …it is written to a keyfile referenced by env_var('DBT_BQ_KEYFILE').
    const keyfile = keyfiles.find(k => k.envVar === "DBT_BQ_KEYFILE");
    // Only the validated fields, with Google's fixed token endpoint.
    expect(JSON.parse(keyfile?.content ?? "{}")).toEqual({
      ...JSON.parse(sa),
      token_uri: "https://oauth2.googleapis.com/token",
    });
  });

  it("emits the correct adapter package per type", () => {
    expect(getDbtAdapterPackage("postgresql")).toBe("dbt-postgres");
    expect(getDbtAdapterPackage("redshift")).toBe("dbt-redshift");
    expect(getDbtAdapterPackage("bigquery")).toBe("dbt-bigquery");
    expect(getDbtAdapterPackage("clickhouse")).toBe("dbt-clickhouse");
    expect(getDbtAdapterPackage("mysql")).toBe("dbt-mysql");
    expect(getDbtAdapterPackage("mssql")).toBe("dbt-sqlserver");
  });

  it("rejects non-dbt-compatible connection types", () => {
    expect(isDbtCompatibleConnectionType("mongodb")).toBe(false);
    expect(() => renderDbtProfile(connection("mongodb"), env)).toThrow();
  });
});

describe("BigQuery dbt priority, reservation, and job labels", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const sa = JSON.stringify({
    type: "service_account",
    project_id: "my-proj",
    client_email: "svc@my-proj.iam.gserviceaccount.com",
    private_key: "-----BEGIN PRIVATE KEY-----\nPK\n-----END PRIVATE KEY-----\n",
  });

  it("defaults to priority: interactive and emits sanitized MAKO_DBT_BQ_LABELS", () => {
    vi.stubEnv("MAKO_ENV", "production");
    const conn = {
      ...connection("bigquery", { service_account_json: sa }),
      workspaceId: "ws-123",
    } as unknown as IDatabaseConnection;

    const { profilesYml, runtimeEnv } = renderDbtProfile(conn, env);
    expect(profilesYml).toContain("priority: interactive");
    expect(profilesYml).not.toContain("reservation:");
    expect(runtimeEnv?.[DBT_BQ_LABELS_ENV]).toBeDefined();
    expect(JSON.parse(runtimeEnv![DBT_BQ_LABELS_ENV])).toEqual({
      mako_source: "dbt",
      mako_workspace: "ws-123",
      mako_priority: "interactive",
      mako_env: "production",
    });
  });

  it("emits priority: batch, reservation, and job labels for scheduled dbt runs", () => {
    vi.stubEnv("MAKO_ENV", "prod");
    vi.stubEnv(
      "BQ_BATCH_RESERVATION",
      "projects/my-proj/locations/EU/reservations/dbt-batch",
    );
    const conn = {
      ...connection("bigquery", { service_account_json: sa }),
      workspaceId: "ws-999",
    } as unknown as IDatabaseConnection;

    const { profilesYml, runtimeEnv } = renderDbtProfile(conn, env, {
      bigQueryPriority: "BATCH",
      bigQueryLabels: {
        mako_dbt_project: "Analytics Core",
        mako_dbt_job: "nightly-build",
        mako_trigger: "schedule",
      },
    });
    expect(profilesYml).toContain("priority: batch");
    expect(profilesYml).toContain(
      "reservation: projects/my-proj/locations/EU/reservations/dbt-batch",
    );
    expect(JSON.parse(runtimeEnv![DBT_BQ_LABELS_ENV])).toEqual({
      mako_source: "dbt",
      mako_dbt_project: "analytics_core",
      mako_dbt_job: "nightly-build",
      mako_trigger: "schedule",
      mako_workspace: "ws-999",
      mako_priority: "batch",
      mako_env: "prod",
    });
  });

  it("injectBigQueryQueryComment adds job-label config when absent and preserves custom query-comment", () => {
    const plain = "name: analytics\nversion: '1.0.0'\nprofile: mako\n";
    const injected = injectBigQueryQueryComment(plain);
    expect(injected).toContain("query-comment:");
    expect(injected).toContain(`env_var('${DBT_BQ_LABELS_ENV}', '{}')`);
    expect(injected).toContain("job-label: true");

    const custom =
      "name: analytics\nquery-comment:\n  comment: custom\n  job-label: false\n";
    expect(injectBigQueryQueryComment(custom)).toBe(custom);
  });
});
