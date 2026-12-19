import { createRoute, z } from "@hono/zod-openapi";
import fs from "fs";
import path from "path";
import { databaseRegistry } from "../databases/registry";
import {
  createRouter,
  errorJson,
  jsonContent,
  successEnvelope,
} from "../openapi/core";

/**
 * Database connection-form schema + icon endpoints. Public (no auth): they
 * expose only static connection-field schemas and SVG icons.
 */
export const databaseSchemaRoutes = createRouter();

const DatabaseTypeParam = z.object({
  type: z.string().openapi({ param: { name: "type", in: "path" } }),
});

const FieldSchemaSchema = z
  .object({
    name: z.string(),
    label: z.string(),
    type: z.enum([
      "string",
      "number",
      "boolean",
      "password",
      "textarea",
      "select",
      "headers",
    ]),
    required: z.boolean().optional(),
    default: z.any().optional(),
    helperText: z.string().optional(),
    placeholder: z.string().optional(),
    rows: z.number().optional(),
    options: z
      .array(z.object({ label: z.string(), value: z.any() }))
      .optional(),
    path: z.string().optional(),
    advanced: z.boolean().optional(),
    group: z.string().optional(),
    visibleWhen: z.object({ field: z.string(), equals: z.any() }).optional(),
  })
  .openapi("DatabaseField");

const DatabaseTypeSchema = z
  .object({
    type: z.string(),
    displayName: z.string(),
    consoleLanguage: z.string(),
    iconUrl: z.string(),
    defaultTemplate: z.string(),
  })
  .openapi("DatabaseType");

// In a larger system, these could be moved to separate files or loaded dynamically
// Each database type exposes a simple schema describing the connection fields

type FieldType =
  | "string"
  | "number"
  | "boolean"
  | "password"
  | "textarea"
  | "select"
  | "headers";

interface FieldSchema {
  name: string;
  label: string;
  type: FieldType;
  required?: boolean;
  default?: any;
  helperText?: string;
  placeholder?: string;
  rows?: number;
  options?: Array<{ label: string; value: any }>;
  /** Dot-path for nested fields (e.g. "sshTunnel.host" → stored as connection.sshTunnel.host) */
  path?: string;
  /** If true, rendered in a collapsible advanced section */
  advanced?: boolean;
  /** Group label for advanced sections (e.g. "SSH Tunnel") */
  group?: string;
  /** Show this field only when another field matches a value */
  visibleWhen?: { field: string; equals: unknown };
}

interface DatabaseSchemaResponse {
  fields: FieldSchema[];
}

const DATABASE_SCHEMAS: Record<string, DatabaseSchemaResponse> = {
  mongodb: {
    fields: [
      {
        name: "use_connection_string",
        label: "Use Connection String",
        type: "boolean",
        default: true,
      },
      {
        name: "connectionString",
        label: "Connection String",
        type: "textarea",
        required: false,
        rows: 2,
        placeholder:
          "mongodb+srv://username:password@cluster.mongodb.net/database",
        helperText: "Recommended for MongoDB Atlas or replica sets",
      },
      {
        name: "host",
        label: "Host",
        type: "string",
        required: false,
        placeholder: "localhost",
      },
      {
        name: "port",
        label: "Port",
        type: "number",
        required: false,
        default: 27017,
      },
      {
        name: "database",
        label: "Database",
        type: "string",
        required: false,
        placeholder: "myapp",
      },
      { name: "username", label: "Username", type: "string", required: false },
      {
        name: "password",
        label: "Password",
        type: "password",
        required: false,
      },
      { name: "ssl", label: "Use SSL/TLS", type: "boolean", default: false },
      {
        name: "authSource",
        label: "Auth Source",
        type: "string",
        required: false,
        placeholder: "admin",
      },
      {
        name: "replicaSet",
        label: "Replica Set",
        type: "string",
        required: false,
        placeholder: "rs0",
      },
    ],
  },
  clickhouse: {
    fields: [
      {
        name: "use_connection_string",
        label: "Use Connection String",
        type: "boolean",
        default: true,
      },
      {
        name: "connectionString",
        label: "Connection String",
        type: "textarea",
        required: false,
        rows: 2,
        placeholder:
          "jdbc:clickhouse://host:8443?user=default&password=xxx&ssl=true",
        helperText: "JDBC URL format or ClickHouse Cloud connection string",
      },
      {
        name: "host",
        label: "Host",
        type: "string",
        required: false,
        placeholder: "localhost",
        helperText: "ClickHouse server URL (e.g. http://localhost:8123)",
      },
      {
        name: "port",
        label: "Port",
        type: "number",
        required: false,
        default: 8123,
      },
      {
        name: "database",
        label: "Database",
        type: "string",
        required: false,
        placeholder: "default",
        helperText:
          "Leave empty to browse all databases and switch between them (cluster mode)",
      },
      {
        name: "username",
        label: "Username",
        type: "string",
        required: false,
        default: "default",
      },
      {
        name: "password",
        label: "Password",
        type: "password",
        required: false,
      },
      { name: "ssl", label: "Use SSL/TLS", type: "boolean", default: false },
      {
        name: "wake_timeout_ms",
        label: "Wake timeout (ms, optional)",
        type: "number",
        required: false,
        placeholder: "600000",
        helperText:
          "How long Mako keeps retrying a server that is asleep or starting before it fails the query. Empty: 600000 (10 min) for a *.clickhouse.cloud host, which idles and wakes on the first query, else 0. 0: no wake wait (3 quick retries).",
        advanced: true,
      },
      {
        name: "httpHeaders",
        label: "Custom HTTP Headers",
        type: "headers",
        required: false,
        helperText:
          "Extra HTTP headers sent with every request (e.g. Cloudflare Access service tokens, proxy auth, API keys). Secret values are stored encrypted and write-only.",
        advanced: true,
        group: "HTTP Headers",
      },
    ],
  },
  postgresql: {
    fields: [
      {
        name: "use_connection_string",
        label: "Use Connection String",
        type: "boolean",
        default: false,
      },
      {
        name: "connectionString",
        label: "Connection String",
        type: "password",
        required: false,
        placeholder:
          "postgresql://user:password@host:5432/database?sslmode=require",
        helperText:
          "Full PostgreSQL connection URI. Editing this will update the fields below.",
      },
      {
        name: "host",
        label: "Host",
        type: "string",
        required: false,
        placeholder: "localhost",
      },
      {
        name: "port",
        label: "Port",
        type: "number",
        required: false,
        default: 5432,
      },
      {
        name: "database",
        label: "Database",
        type: "string",
        required: false,
        placeholder: "mydb",
        helperText: "Leave empty to see all available databases (cluster mode)",
      },
      { name: "username", label: "Username", type: "string", required: false },
      {
        name: "password",
        label: "Password",
        type: "password",
        required: false,
      },
      { name: "ssl", label: "Use SSL/TLS", type: "boolean", default: false },
      {
        name: "sslCa",
        label: "CA Certificate (PEM)",
        type: "textarea",
        required: false,
        placeholder:
          "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----",
        helperText:
          "Optional PEM CA certificate. When set, verifies the server certificate chain (rejectUnauthorized: true).",
      },
      {
        name: "sslServername",
        label: "TLS Server Name (SNI)",
        type: "string",
        required: false,
        placeholder: "db.internal.example.com",
        helperText:
          "Optional TLS hostname for SNI and SAN certificate verification when connecting by IP.",
      },
    ],
  },
  redshift: {
    fields: [
      {
        name: "use_connection_string",
        label: "Use Connection String",
        type: "boolean",
        default: false,
      },
      {
        name: "connectionString",
        label: "Connection String",
        type: "password",
        required: false,
        placeholder:
          "postgresql://user:password@cluster.region.redshift.amazonaws.com:5439/dev?sslmode=require",
        helperText:
          "Redshift connection URI. Use port 5439; SSL is usually required.",
      },
      {
        name: "host",
        label: "Host",
        type: "string",
        required: false,
        placeholder: "cluster.region.redshift.amazonaws.com",
      },
      {
        name: "port",
        label: "Port",
        type: "number",
        required: false,
        default: 5439,
      },
      {
        name: "database",
        label: "Database",
        type: "string",
        required: false,
        placeholder: "dev",
        helperText: "Redshift database name",
      },
      { name: "username", label: "Username", type: "string", required: false },
      {
        name: "password",
        label: "Password",
        type: "password",
        required: false,
      },
      {
        name: "ssl",
        label: "Use SSL/TLS",
        type: "boolean",
        default: true,
        helperText: "Redshift typically requires SSL",
      },
    ],
  },
  "cloudsql-postgres": {
    fields: [
      {
        name: "instanceConnectionName",
        label: "Instance Connection Name",
        type: "string",
        required: false,
        placeholder: "my-project:region:my-instance",
        helperText:
          "Provide either Instance Connection Name or Domain Name (DNS failover).",
      },
      {
        name: "domainName",
        label: "Domain Name (optional)",
        type: "string",
        required: false,
        placeholder: "prod-db.mycompany.example.com",
        helperText: "Use DNS-based instance mapping with automatic failover.",
      },
      {
        name: "database",
        label: "Database",
        type: "string",
        required: false,
        placeholder: "mydb",
        helperText: "Leave empty to list all databases (Cluster Mode)",
      },
      {
        name: "authType",
        label: "Auth Type",
        type: "select",
        required: false,
        default: "password",
        options: [
          { label: "Password", value: "password" },
          { label: "IAM", value: "IAM" },
        ],
        helperText:
          "Choose IAM to authenticate via Cloud SQL IAM Database Auth.",
      },
      {
        name: "username",
        label: "Username",
        type: "string",
        required: false,
        helperText:
          "For Password auth: postgres username. For IAM auth: leave empty (will use service-account@project.iam format automatically)",
      },
      {
        name: "password",
        label: "Password",
        type: "password",
        required: false,
      },
      {
        name: "ipType",
        label: "IP Type",
        type: "select",
        required: false,
        default: "PUBLIC",
        options: [
          { label: "Public", value: "PUBLIC" },
          { label: "Private", value: "PRIVATE" },
        ],
      },
      {
        name: "service_account_json",
        label: "Service Account JSON",
        type: "textarea",
        required: false,
        rows: 6,
        placeholder: '{\n  "type": "service_account",\n  ...\n}',
        helperText:
          "Paste the full service account JSON key. It will be stored encrypted. Required for IAM authentication.",
      },
    ],
  },
  mysql: {
    fields: [
      {
        name: "use_connection_string",
        label: "Use Connection String",
        type: "boolean",
        default: false,
      },
      {
        name: "connectionString",
        label: "Connection String",
        type: "password",
        required: false,
        placeholder: "mysql://user:password@host:3306/database?ssl=true",
        helperText:
          "Full MySQL connection URI. Editing this will update the fields below.",
      },
      {
        name: "host",
        label: "Host",
        type: "string",
        required: false,
        placeholder: "localhost",
      },
      {
        name: "port",
        label: "Port",
        type: "number",
        required: false,
        default: 3306,
      },
      {
        name: "database",
        label: "Database",
        type: "string",
        required: false,
        placeholder: "mydb",
      },
      {
        name: "username",
        label: "Username",
        type: "string",
        required: false,
      },
      {
        name: "password",
        label: "Password",
        type: "password",
        required: false,
      },
      { name: "ssl", label: "Use SSL/TLS", type: "boolean", default: false },
      // SSH Tunnel (advanced)
      {
        name: "sshTunnel.enabled",
        path: "sshTunnel.enabled",
        label: "Connect via SSH Tunnel",
        type: "boolean",
        default: false,
        advanced: true,
        group: "SSH Tunnel",
        helperText: "Route the MySQL connection through an SSH bastion host",
      },
      {
        name: "sshTunnel.host",
        path: "sshTunnel.host",
        label: "SSH Host",
        type: "string",
        required: false,
        placeholder: "bastion.example.com",
        advanced: true,
        group: "SSH Tunnel",
        visibleWhen: { field: "sshTunnel.enabled", equals: true },
      },
      {
        name: "sshTunnel.port",
        path: "sshTunnel.port",
        label: "SSH Port",
        type: "number",
        required: false,
        default: 22,
        advanced: true,
        group: "SSH Tunnel",
        visibleWhen: { field: "sshTunnel.enabled", equals: true },
      },
      {
        name: "sshTunnel.username",
        path: "sshTunnel.username",
        label: "SSH Username",
        type: "string",
        required: false,
        advanced: true,
        group: "SSH Tunnel",
        visibleWhen: { field: "sshTunnel.enabled", equals: true },
      },
      {
        name: "sshTunnel.authMethod",
        path: "sshTunnel.authMethod",
        label: "SSH Auth Method",
        type: "select",
        default: "password",
        options: [
          { label: "Password", value: "password" },
          { label: "Private Key", value: "privateKey" },
        ],
        advanced: true,
        group: "SSH Tunnel",
        visibleWhen: { field: "sshTunnel.enabled", equals: true },
      },
      {
        name: "sshTunnel.password",
        path: "sshTunnel.password",
        label: "SSH Password",
        type: "password",
        required: false,
        advanced: true,
        group: "SSH Tunnel",
        visibleWhen: { field: "sshTunnel.authMethod", equals: "password" },
      },
      {
        name: "sshTunnel.privateKey",
        path: "sshTunnel.privateKey",
        label: "SSH Private Key",
        type: "textarea",
        required: false,
        rows: 4,
        placeholder: "-----BEGIN OPENSSH PRIVATE KEY-----\n...",
        helperText: "Paste your private key contents (PEM or OpenSSH format)",
        advanced: true,
        group: "SSH Tunnel",
        visibleWhen: { field: "sshTunnel.authMethod", equals: "privateKey" },
      },
      {
        name: "sshTunnel.passphrase",
        path: "sshTunnel.passphrase",
        label: "Key Passphrase",
        type: "password",
        required: false,
        helperText: "Leave empty if the key is not passphrase-protected",
        advanced: true,
        group: "SSH Tunnel",
        visibleWhen: { field: "sshTunnel.authMethod", equals: "privateKey" },
      },
    ],
  },
  sqlite: {
    fields: [
      {
        name: "database",
        label: "Database File Path",
        type: "string",
        required: true,
        placeholder: "/path/to/database.db",
      },
    ],
  },
  mssql: {
    fields: [
      {
        name: "host",
        label: "Host",
        type: "string",
        required: true,
        placeholder: "localhost",
      },
      {
        name: "port",
        label: "Port",
        type: "number",
        required: true,
        default: 1433,
      },
      {
        name: "database",
        label: "Database",
        type: "string",
        required: true,
        placeholder: "mydb",
      },
      { name: "username", label: "Username", type: "string", required: true },
      { name: "password", label: "Password", type: "password", required: true },
      { name: "ssl", label: "Use SSL/TLS", type: "boolean", default: false },
    ],
  },
  bigquery: {
    fields: [
      {
        name: "project_id",
        label: "Project ID",
        type: "string",
        required: true,
        placeholder: "my-gcp-project",
      },
      {
        name: "service_account_json",
        label: "Service Account JSON",
        type: "textarea",
        required: true,
        rows: 8,
        placeholder: '{\n  "type": "service_account",\n  ...\n}',
        helperText:
          "Paste the full service account JSON; it will be stored encrypted",
      },
      {
        name: "location",
        label: "Location (optional)",
        type: "string",
        required: false,
        placeholder: "US",
      },
      {
        name: "api_base_url",
        label: "API Base URL (optional)",
        type: "string",
        required: false,
        default: "https://bigquery.googleapis.com",
      },
      {
        name: "agent_job_timeout_ms",
        label: "Agent query timeout (ms, optional)",
        type: "number",
        required: false,
        placeholder: "300000",
        helperText:
          "BigQuery cancels an agent or MCP query after this long. Empty: 300000 (5 min). 0: no timeout.",
        advanced: true,
      },
      {
        name: "agent_max_bytes_billed_gb",
        label: "Agent query byte cap (GiB, optional)",
        type: "number",
        required: false,
        placeholder: "500",
        helperText:
          "BigQuery refuses an agent or MCP read that would bill more, before it runs. Empty: 500 GiB. 0: no cap.",
        advanced: true,
      },
    ],
  },
  "cloudflare-d1": {
    fields: [
      {
        name: "account_id",
        label: "Account ID",
        type: "string",
        required: true,
        placeholder: "023e105f4ecef8ad9ca31a8372d0c353",
        helperText:
          "Your Cloudflare account ID (found in the URL when logged into the dashboard)",
      },
      {
        name: "api_token",
        label: "API Token",
        type: "password",
        required: true,
        placeholder: "Your Cloudflare API token",
        helperText:
          "Create an API token with D1 Edit permissions at https://dash.cloudflare.com/profile/api-tokens",
      },
      {
        name: "database_id",
        label: "Database ID (optional)",
        type: "string",
        required: false,
        placeholder: "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        helperText:
          "Leave empty to list all D1 databases in your account, or specify a database UUID to connect directly",
      },
    ],
  },
  "cloudflare-kv": {
    fields: [
      {
        name: "account_id",
        label: "Account ID",
        type: "string",
        required: true,
        placeholder: "023e105f4ecef8ad9ca31a8372d0c353",
        helperText:
          "Your Cloudflare account ID (found in the URL when logged into the dashboard)",
      },
      {
        name: "api_token",
        label: "API Token",
        type: "password",
        required: true,
        placeholder: "Your Cloudflare API token",
        helperText:
          "Create an API token with Workers KV Storage permissions at https://dash.cloudflare.com/profile/api-tokens",
      },
      {
        name: "namespace_id",
        label: "Namespace ID (optional)",
        type: "string",
        required: false,
        placeholder: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
        helperText:
          "Leave empty to list all KV namespaces in your account, or specify a namespace ID to connect directly",
      },
    ],
  },
  trino: {
    fields: [
      {
        name: "host",
        label: "Host or URL",
        type: "string",
        required: true,
        placeholder: "https://trino.example.com",
        helperText:
          "Trino coordinator host or full URL (e.g. https://trino.example.com)",
      },
      {
        name: "port",
        label: "Port",
        type: "number",
        required: false,
        default: 8080,
        helperText:
          "Defaults to 8080 (HTTP) or 443 (when SSL/HTTPS is enabled)",
      },
      {
        name: "ssl",
        label: "Use SSL/TLS",
        type: "boolean",
        default: false,
      },
      {
        name: "username",
        label: "Username",
        type: "string",
        required: false,
        default: "mako",
        helperText: "Sent as X-Trino-User (defaults to 'mako')",
      },
      {
        name: "password",
        label: "Password",
        type: "password",
        required: false,
        helperText:
          "Optional password for HTTP Basic auth (skipped if an Authorization header is set below)",
      },
      {
        name: "catalog",
        label: "Catalog",
        type: "string",
        required: false,
        placeholder: "polaris_prod",
        helperText:
          "Optional default catalog; leave empty to browse all catalogs",
      },
      {
        name: "schema",
        label: "Schema",
        type: "string",
        required: false,
        placeholder: "default",
        helperText: "Optional default schema (sent as X-Trino-Schema)",
      },
      {
        name: "sessionProperties",
        label: "Session Properties",
        type: "textarea",
        required: false,
        rows: 2,
        placeholder: "query_max_run_time=5m\njoin_distribution_type=AUTOMATIC",
        helperText:
          "Optional Trino session properties as comma- or newline-separated key=value pairs (X-Trino-Session)",
        advanced: true,
      },
      {
        name: "requestTimeoutMs",
        label: "Request Timeout (ms)",
        type: "number",
        required: false,
        placeholder: "300000",
        helperText:
          "Maximum query duration before cancelling (default 300000 ms / 5 min)",
        advanced: true,
      },
      {
        name: "httpHeaders",
        label: "Custom HTTP Headers",
        type: "headers",
        required: false,
        helperText:
          "Extra HTTP headers sent with every request (e.g. Cloudflare Access service tokens, Bearer tokens, proxy auth). Secret values are stored encrypted and write-only.",
        advanced: true,
        group: "HTTP Headers",
      },
    ],
  },
  "duckdb-iceberg": {
    fields: [
      {
        name: "catalogUrl",
        label: "Iceberg REST Catalog URL",
        type: "string",
        required: true,
        placeholder: "https://polaris.example.com/api/catalog",
        helperText:
          "Base URL of any Iceberg REST Catalog (Apache Polaris, Unity Catalog, AWS Glue Iceberg REST, Tabular)",
      },
      {
        name: "warehouse",
        label: "Warehouse",
        type: "string",
        required: true,
        placeholder: "polaris_prod",
        helperText:
          "Warehouse identifier configured in the Iceberg REST Catalog",
      },
      {
        name: "authMethod",
        label: "Authentication Method",
        type: "select",
        required: true,
        default: "oauth2",
        options: [
          { label: "OAuth2 Client Credentials", value: "oauth2" },
          { label: "Bearer Token", value: "bearer" },
          { label: "None", value: "none" },
        ],
      },
      {
        name: "clientId",
        label: "OAuth2 Client ID",
        type: "string",
        required: true,
        visibleWhen: { field: "authMethod", equals: "oauth2" },
      },
      {
        name: "clientSecret",
        label: "OAuth2 Client Secret",
        type: "password",
        required: true,
        visibleWhen: { field: "authMethod", equals: "oauth2" },
      },
      {
        name: "oauth2ServerUri",
        label: "OAuth2 Token Endpoint",
        type: "string",
        required: false,
        advanced: true,
        group: "OAuth2",
        placeholder: "Defaults to <catalogUrl>/v1/oauth/tokens",
        visibleWhen: { field: "authMethod", equals: "oauth2" },
      },
      {
        name: "oauth2Scope",
        label: "OAuth2 Scope",
        type: "string",
        required: false,
        advanced: true,
        group: "OAuth2",
        placeholder: "PRINCIPAL_ROLE:ALL",
        visibleWhen: { field: "authMethod", equals: "oauth2" },
      },
      {
        name: "token",
        label: "Bearer Token",
        type: "password",
        required: true,
        visibleWhen: { field: "authMethod", equals: "bearer" },
      },
      {
        name: "httpHeaders",
        label: "Custom HTTP Headers",
        type: "headers",
        required: false,
        advanced: true,
        group: "HTTP Headers",
        helperText:
          "Sent on every catalog & storage HTTP request (e.g. Cloudflare Access service tokens, proxy auth). Secret values are stored encrypted and write-only.",
      },
      {
        name: "memoryLimitMb",
        label: "Memory Limit (MB)",
        type: "number",
        required: false,
        advanced: true,
        group: "Performance",
        placeholder: "2048",
        helperText:
          "DuckDB memory_limit in MB on the gVisor worker pod (default 2048)",
      },
      {
        name: "s3Endpoint",
        label: "S3 Endpoint",
        type: "string",
        required: false,
        advanced: true,
        group: "Object Storage (EL Writes)",
        placeholder: "https://fsn1.your-objectstorage.com",
        helperText:
          "Optional custom S3-compatible endpoint (e.g. Hetzner fsn1, MinIO, R2). Leave blank for AWS S3 or Polaris vended credentials.",
      },
      {
        name: "s3Region",
        label: "S3 Region",
        type: "string",
        required: false,
        advanced: true,
        group: "Object Storage (EL Writes)",
        placeholder: "fsn1",
      },
      {
        name: "s3AccessKeyId",
        label: "S3 Access Key ID",
        type: "string",
        required: false,
        advanced: true,
        group: "Object Storage (EL Writes)",
        helperText:
          "Optional static S3 access key for non-STS object stores (e.g. Hetzner S3).",
      },
      {
        name: "s3SecretAccessKey",
        label: "S3 Secret Access Key",
        type: "password",
        required: false,
        advanced: true,
        group: "Object Storage (EL Writes)",
        helperText:
          "Stored encrypted and write-only. Required when using static S3 credentials.",
      },
      {
        name: "s3ForcePathStyle",
        label: "S3 Path-Style Access",
        type: "boolean",
        required: false,
        advanced: true,
        group: "Object Storage (EL Writes)",
        default: true,
        helperText:
          "Use path-style URLs (<endpoint>/<bucket>/<key>). Required for Hetzner S3 and MinIO.",
      },
      {
        name: "gcsCredentialsJson",
        label: "GCS Service Account JSON",
        type: "textarea",
        required: false,
        advanced: true,
        group: "Object Storage (EL Writes)",
        helperText:
          "Optional GCS service account JSON for gs:// warehouses when Polaris does not vend GCS OAuth tokens. Stored encrypted and write-only.",
      },
      {
        name: "gcsProjectId",
        label: "GCS Project ID",
        type: "string",
        required: false,
        advanced: true,
        group: "Object Storage (EL Writes)",
      },
    ],
  },
};

databaseSchemaRoutes.openapi(
  createRoute({
    method: "get",
    path: "/types",
    tags: ["Databases"],
    summary: "List database types",
    description:
      "Returns the supported database types with display metadata and default console templates. Public — no authentication required.",
    security: [],
    responses: {
      200: jsonContent(
        successEnvelope(z.array(DatabaseTypeSchema)),
        "Supported database types.",
      ),
    },
  }),
  c => {
    // Registered driver metadata (preferred)
    const registeredMeta = new Map(
      databaseRegistry.getAllMetadata().map(m => [m.type, m]),
    );

    // Union of schema-defined types and registered driver types
    const typeKeys = Array.from(
      new Set<string>([
        ...Object.keys(DATABASE_SCHEMAS),
        ...registeredMeta.keys(),
      ]),
    ).sort();

    const toDisplayName = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

    const toConsoleLanguage = (t: string): string => {
      // Default sensible mapping; drivers may override
      if (t === "mongodb") return "mongodb";
      if (t === "clickhouse") return "sql";
      if (t === "bigquery") return "sql";
      if (t === "redshift") return "sql";
      if (t === "cloudflare-d1") return "sql";
      if (t === "cloudflare-kv") return "javascript";
      return "sql";
    };

    const types = typeKeys.map(t => {
      const meta = registeredMeta.get(t);
      const displayName = meta?.displayName || toDisplayName(t);
      const consoleLanguage = meta?.consoleLanguage || toConsoleLanguage(t);
      const iconUrl = `/api/databases/${t}/icon.svg`;
      // Provide a stable default console template pattern per type
      // Use placeholder tokens to be filled by the client: {collection}, {project}, {dataset}, {table}
      const defaultTemplate =
        t === "mongodb"
          ? 'db.getCollection("{collection}").find({}).limit(500)'
          : t === "clickhouse"
            ? "SELECT * FROM {table} LIMIT 500;"
            : t === "bigquery"
              ? "SELECT * FROM `{project}.{dataset}.{table}` LIMIT 500;"
              : t === "cloudflare-d1"
                ? "SELECT * FROM {table} LIMIT 500;"
                : t === "cloudflare-kv"
                  ? "kv.list({ limit: 100 })"
                  : "SELECT * FROM {table} LIMIT 500;";
      return {
        type: t,
        displayName,
        consoleLanguage,
        iconUrl,
        defaultTemplate,
      };
    });

    return c.json({ success: true as const, data: types }, 200);
  },
);

databaseSchemaRoutes.openapi(
  createRoute({
    method: "get",
    path: "/{type}/schema",
    tags: ["Databases"],
    summary: "Get database connection schema",
    description:
      "Returns the connection-form field schema for a database type. Public — no authentication required.",
    security: [],
    request: { params: DatabaseTypeParam },
    responses: {
      200: jsonContent(
        successEnvelope(z.object({ fields: z.array(FieldSchemaSchema) })),
        "Connection-form field schema.",
      ),
      404: errorJson("Database type not found"),
    },
  }),
  c => {
    const { type } = c.req.valid("param");
    const schema = DATABASE_SCHEMAS[type];
    if (!schema) {
      return c.json({ success: false, error: "Database type not found" }, 404);
    }
    return c.json({ success: true as const, data: schema }, 200);
  },
);

databaseSchemaRoutes.openapi(
  createRoute({
    method: "get",
    path: "/{type}/icon.svg",
    tags: ["Databases"],
    summary: "Get database icon",
    description:
      "Returns the SVG icon for a database type (with a generic fallback).",
    security: [],
    request: { params: DatabaseTypeParam },
    responses: {
      200: {
        description: "SVG icon.",
        content: { "image/svg+xml": { schema: z.string() } },
      },
      304: { description: "Not modified (matched `If-None-Match`)." },
    },
  }),
  c => {
    const { type } = c.req.valid("param");

    // Try filesystem icon under src/databases/icons/{type}.svg
    const tryPaths = [
      // New per-driver folder convention (compiled path first)
      path.resolve(__dirname, "..", "databases", "drivers", type, "icon.svg"),
      // When running from monorepo root in dev (ts-node/ts-node-dev)
      path.resolve(
        process.cwd(),
        "src",
        "databases",
        "drivers",
        type,
        "icon.svg",
      ),
      // When process.cwd() is the monorepo root and API code lives under api/src
      path.resolve(
        process.cwd(),
        "api",
        "src",
        "databases",
        "drivers",
        type,
        "icon.svg",
      ),
    ];

    for (const p of tryPaths) {
      if (fs.existsSync(p)) {
        const stat = fs.statSync(p);
        const etag = `"${stat.mtimeMs.toString(36)}-${stat.size.toString(36)}"`;

        // Check If-None-Match for conditional requests
        const ifNoneMatch = c.req.header("If-None-Match");
        if (ifNoneMatch === etag) {
          return c.body(null, 304);
        }

        const svgBuffer = fs.readFileSync(p);
        const isDev = process.env.NODE_ENV !== "production";
        return c.body(svgBuffer, 200, {
          "Content-Type": "image/svg+xml",
          ETag: etag,
          // In dev: always revalidate. In prod: cache for 1 day but allow revalidation.
          "Cache-Control": isDev
            ? "no-cache"
            : "public, max-age=86400, must-revalidate",
        });
      }
    }

    // Generic database fallback when no icon.svg exists in driver folder
    const svg = `<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none"><rect x="3" y="4" width="18" height="4" rx="2" fill="#90a4ae"/><rect x="3" y="10" width="18" height="4" rx="2" fill="#b0bec5"/><rect x="3" y="16" width="18" height="4" rx="2" fill="#cfd8dc"/></svg>`;

    return c.body(Buffer.from(svg, "utf8"), 200, {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=86400",
    });
  },
);
