/**
 * Connection type → dbt adapter mapping + profiles.yml target renderers.
 *
 * Each renderer takes the DECRYPTED connection (Mongoose getters already
 * applied via .toObject({ getters: true })) and emits a profile target where
 * secrets are referenced as {{ env_var('DBT_SECRET_...') }}. The actual
 * secret values are only ever passed via the child-process env — credentials
 * are never written to disk.
 */

import { dump as yamlDump } from "js-yaml";
import {
  checkServiceAccount,
  GOOGLE_TOKEN_URI,
} from "../connections/google-service-account";
import type {
  IDatabaseConnection,
  IDbtEnvironment,
} from "../database/workspace-schema";
import {
  dbtRunPriority,
  resolveBigQueryReservation,
  type BigQueryJobPriority,
} from "../services/bigquery-job-priority";
import {
  bigQueryJobLabels,
  type QueryLabels,
} from "../services/bigquery-labels";

/**
 * A credential file the runner must materialize before invoking dbt. The
 * content is written to `<runDir>/<filename>` with 0600 perms and its absolute
 * path is exported as `envVar`, which the profile references via env_var().
 * Used for adapters (BigQuery) whose secrets are a file/dict, not a scalar.
 */
export interface ProfileKeyfile {
  /** Env var that will hold the absolute path to the written file. */
  envVar: string;
  /** Relative filename within the runner's ephemeral project dir. */
  filename: string;
  /** File content (never logged). */
  content: string;
}

export interface RenderedProfile {
  /** profiles.yml text to write into the runner temp dir. */
  profilesYml: string;
  /** Secret env vars to pass to the dbt child process. */
  secretEnv: Record<string, string>;
  /**
   * Non-secret runtime env vars to pass to the dbt child process (e.g.
   * `MAKO_DBT_BQ_LABELS` for BigQuery job labeling). Never redacted as secrets.
   */
  runtimeEnv?: Record<string, string>;
  /** dbt adapter package, e.g. "dbt-postgres". */
  adapterPackage: string;
  /** Credential files the runner writes to disk (0600) before running dbt. */
  keyfiles: ProfileKeyfile[];
}

export interface DbtProfileRenderOptions {
  /** BigQuery job priority for this run ("INTERACTIVE" or "BATCH"). */
  bigQueryPriority?: BigQueryJobPriority;
  /** Optional BigQuery reservation resource override for this run. */
  bigQueryReservation?: string;
  /** Extra BigQuery job labels (merged with mako_source: "dbt" & workspace). */
  bigQueryLabels?: QueryLabels;
}

export const DBT_PROFILE_NAME = "mako";

/** Env var holding JSON-encoded BigQuery job labels for dbt-bigquery. */
export const DBT_BQ_LABELS_ENV = "MAKO_DBT_BQ_LABELS";

interface AdapterEntry {
  adapterPackage: string;
  renderTarget: (
    connection: IDatabaseConnection,
    env: Pick<IDbtEnvironment, "targetSchema" | "threads">,
    secretEnv: Record<string, string>,
    keyfiles: ProfileKeyfile[],
    runtimeEnv: Record<string, string>,
    options?: DbtProfileRenderOptions,
  ) => Record<string, unknown>;
}

function secretRef(
  secretEnv: Record<string, string>,
  name: string,
  value: string,
): string {
  const envName = `DBT_SECRET_${name.toUpperCase()}`;
  secretEnv[envName] = value;
  return `{{ env_var('${envName}') }}`;
}

const postgresLike =
  (defaultPort: number) =>
  (
    connection: IDatabaseConnection,
    env: Pick<IDbtEnvironment, "targetSchema" | "threads">,
    secretEnv: Record<string, string>,
  ): Record<string, unknown> => {
    const c = connection.connection;
    return {
      type: connection.type === "redshift" ? "redshift" : "postgres",
      host: c.host ?? "localhost",
      port: c.port ?? defaultPort,
      user: c.username ?? "",
      password: secretRef(secretEnv, "password", c.password ?? ""),
      dbname: c.database ?? "",
      schema: env.targetSchema,
      threads: env.threads,
      ...(c.ssl ? { sslmode: "require" } : {}),
    };
  };

const ADAPTERS: Record<string, AdapterEntry> = {
  postgresql: {
    adapterPackage: "dbt-postgres",
    renderTarget: postgresLike(5432),
  },
  "cloudsql-postgres": {
    adapterPackage: "dbt-postgres",
    renderTarget: postgresLike(5432),
  },
  redshift: {
    adapterPackage: "dbt-redshift",
    renderTarget: postgresLike(5439),
  },
  bigquery: {
    adapterPackage: "dbt-bigquery",
    renderTarget: (
      connection,
      env,
      _secretEnv,
      keyfiles,
      runtimeEnv,
      options,
    ) => {
      const c = connection.connection as Record<string, unknown>;
      // Credentials may be stored as a JSON string or an already-parsed object
      // (the BigQuery query driver accepts both — mirror that here). Only a
      // validated service_account key is written: dbt-bigquery reads `type`,
      // `credential_source` and `token_uri` from the keyfile, so the file
      // carries the safe fields and Google's fixed token endpoint, never the
      // stored JSON. A stored key that fails validation stops the render.
      const checked = checkServiceAccount(c.service_account_json);
      let keyfileContent = "";
      let saProjectId: string | undefined;
      if (!checked.ok && c.service_account_json) {
        throw new Error(`BigQuery keyfile refused: ${checked.reason}`);
      }
      if (checked.ok) {
        saProjectId = checked.key.project_id;
        keyfileContent = JSON.stringify({
          type: "service_account",
          client_email: checked.key.client_email,
          private_key: checked.key.private_key,
          token_uri: GOOGLE_TOKEN_URI,
          ...(saProjectId ? { project_id: saProjectId } : {}),
        });
      }

      // Prefer the connection's configured project (what the query driver uses
      // via getProjectId), falling back to the service account's own project.
      const project =
        (typeof c.project_id === "string" && c.project_id) || saProjectId || "";
      const location =
        typeof c.location === "string" && c.location ? c.location : undefined;

      // dbt-bigquery's `service-account-json`/`keyfile_json` wants a parsed
      // dict, which can't be supplied via env_var without mangling the private
      // key's newlines. Write the keyfile to a 0600 temp file and reference its
      // path with `method: service-account` + `keyfile` instead.
      const KEYFILE_ENV = "DBT_BQ_KEYFILE";
      keyfiles.push({
        envVar: KEYFILE_ENV,
        filename: ".dbt-bq-keyfile.json",
        content: keyfileContent,
      });

      const priority = options?.bigQueryPriority ?? dbtRunPriority("adhoc");
      const reservation = resolveBigQueryReservation(
        priority,
        c,
        options?.bigQueryReservation,
      );
      const labels = bigQueryJobLabels({
        workspaceId: connection.workspaceId,
        priority,
        explicit: {
          mako_source: "dbt",
          ...options?.bigQueryLabels,
        },
      });
      runtimeEnv[DBT_BQ_LABELS_ENV] = JSON.stringify(labels);

      return {
        type: "bigquery",
        method: "service-account",
        project,
        dataset: env.targetSchema,
        threads: env.threads,
        keyfile: `{{ env_var('${KEYFILE_ENV}') }}`,
        priority: priority.toLowerCase(),
        ...(location ? { location } : {}),
        ...(reservation ? { reservation } : {}),
      };
    },
  },
  clickhouse: {
    adapterPackage: "dbt-clickhouse",
    renderTarget: (connection, env, secretEnv) => {
      const c = connection.connection;
      return {
        type: "clickhouse",
        host: c.host ?? "localhost",
        port: c.port ?? 8443,
        user: c.username ?? "default",
        password: secretRef(secretEnv, "password", c.password ?? ""),
        schema: env.targetSchema,
        threads: env.threads,
        secure: c.ssl !== false,
      };
    },
  },
  mysql: {
    adapterPackage: "dbt-mysql",
    renderTarget: (connection, env, secretEnv) => {
      const c = connection.connection;
      return {
        type: "mysql",
        server: c.host ?? "localhost",
        port: c.port ?? 3306,
        username: c.username ?? "",
        password: secretRef(secretEnv, "password", c.password ?? ""),
        // dbt-mysql has no schema/database split — the target schema is the
        // database dbt builds into.
        schema: env.targetSchema,
        database: env.targetSchema,
        threads: env.threads,
      };
    },
  },
  mssql: {
    adapterPackage: "dbt-sqlserver",
    renderTarget: (connection, env, secretEnv) => {
      const c = connection.connection;
      return {
        type: "sqlserver",
        driver: "ODBC Driver 18 for SQL Server",
        server: c.host ?? "localhost",
        port: c.port ?? 1433,
        user: c.username ?? "",
        password: secretRef(secretEnv, "password", c.password ?? ""),
        database: c.database ?? "",
        schema: env.targetSchema,
        threads: env.threads,
        trust_cert: true,
      };
    },
  },
};

/** Connection types that can be used as dbt targets. */
export const DBT_COMPATIBLE_CONNECTION_TYPES = Object.keys(ADAPTERS);

export function isDbtCompatibleConnectionType(type: string): boolean {
  return type in ADAPTERS;
}

export function getDbtAdapterPackage(type: string): string | undefined {
  return ADAPTERS[type]?.adapterPackage;
}

/**
 * Render profiles.yml + secret env for a project environment. The caller is
 * responsible for fetching + decrypting the connection within the workspace.
 */
export function renderDbtProfile(
  connection: IDatabaseConnection,
  environment: Pick<IDbtEnvironment, "name" | "targetSchema" | "threads">,
  options?: DbtProfileRenderOptions,
): RenderedProfile {
  const adapter = ADAPTERS[connection.type];
  if (!adapter) {
    throw new Error(
      `Connection type "${connection.type}" is not dbt-compatible. ` +
        `Supported: ${DBT_COMPATIBLE_CONNECTION_TYPES.join(", ")}`,
    );
  }

  const secretEnv: Record<string, string> = {};
  const runtimeEnv: Record<string, string> = {};
  const keyfiles: ProfileKeyfile[] = [];
  const target = adapter.renderTarget(
    connection,
    environment,
    secretEnv,
    keyfiles,
    runtimeEnv,
    options,
  );

  const profile = {
    [DBT_PROFILE_NAME]: {
      target: environment.name,
      outputs: {
        [environment.name]: target,
      },
    },
  };

  return {
    // js-yaml quotes the {{ env_var(...) }} strings, which dbt parses fine.
    profilesYml: yamlDump(profile, { lineWidth: 200 }),
    secretEnv,
    ...(Object.keys(runtimeEnv).length > 0 ? { runtimeEnv } : {}),
    adapterPackage: adapter.adapterPackage,
    keyfiles,
  };
}
