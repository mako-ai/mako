---
title: Connect Databases
description: How to connect your databases to Mako.
---

Mako connects to your databases directly — no data leaves your infrastructure. You get AI-powered SQL, schema exploration, and query collaboration on top of your existing databases.

## Supported Databases

| Database                 | Protocol             | Query Language  |
| ------------------------ | -------------------- | --------------- |
| **PostgreSQL**           | TCP (port 5432)      | SQL             |
| **MySQL**                | TCP (port 3306)      | SQL             |
| **MongoDB**              | MongoDB protocol     | MongoDB queries |
| **BigQuery**             | Google Cloud API     | SQL             |
| **ClickHouse**           | HTTP / native        | SQL             |
| **Trino**                | HTTP(S)              | SQL             |
| **DuckDB (Iceberg)**     | Iceberg REST catalog | SQL             |
| **Amazon Redshift**      | TCP (port 5439)      | SQL             |
| **Cloud SQL (Postgres)** | Cloud SQL Auth Proxy | SQL             |
| **Cloudflare D1**        | Cloudflare API       | SQL             |
| **Cloudflare KV**        | Cloudflare API       | JavaScript      |

## Adding a Database

1. Go to **Settings → Databases** in your workspace
2. Select the database type
3. Enter your connection details (host, port, credentials, database name)
4. Click **Save** — Mako tests the connection first and only persists it if the test passes. If the test fails, you can fix the details or choose **Save anyways**.
5. Once saved, Mako discovers your schema automatically

You can also click **Test Connection** at any point to check reachability without saving.

## Who can write

Everyone in the workspace can read every connection. Writing (INSERT, UPDATE,
MERGE, CREATE, DROP) is for the people and workflows listed in the
connection's **Access** tab, each either anywhere or only in one schema or
table (a BigQuery dataset, a Postgres schema, or `schema.table`).

- **Who changes the list:** the workspace owner and admins, in the app. API
  keys, MCP clients and agents cannot.
- **Not concerned:** syncs, flows and dbt, which write as Mako itself.
- **A workflow** writes as itself, so a connection can allow one workflow to
  write one table without allowing anyone else. Its sandbox runs write as
  the person running them.
- **A scheduled console** writes as its owner.
- **Apps** only read: a binding that would write is refused, whoever views
  the app, MongoDB and Cloudflare KV included.
- **Writing to one place only** needs a single statement that names its table
  as `schema.table`; anything else is refused for that writer.

### Who tried to write

The Access tab lists who wrote, or tried to write, through the connection in
the last 30 days and what the list does not cover yet, with an **Allow**
button for each. Someone refused finds themselves there, so an admin adds
them in one click. Only the target table is recorded, never the statement.

### What the database enforces

Mako tells reads from writes by reading the statement, which cannot see a
write hidden inside a function (`SELECT f()`). A read by anyone not allowed
to write anywhere therefore runs read-only, and the database itself refuses
such a write:

- **PostgreSQL, Cloud SQL, Redshift:** a read-only transaction, sent with the
  query in one round trip.
- **MySQL:** a read-only transaction (two extra round trips per read).
- Syncs, flows and dbt are not concerned, and their reads are unchanged.
- **ClickHouse:** the `readonly` setting.
- **BigQuery, Cloudflare D1:** a `SELECT` cannot change a table.
- **MongoDB, SQL Server:** no read-only mode for a single request; commands
  (`runCommand`, `adminCommand`) count as writes, but a write hidden in
  JavaScript cannot be seen. Connect with a read-only database user where
  that matters.

A function that opens its own connection (Postgres `dblink`) escapes a
read-only transaction. A read-only database user closes every case.

## Local Databases (localhost)

Mako Cloud can't reach databases on your local machine or private network. Use [Mako Desktop](/desktop/) instead: local addresses (`localhost`, `127.x`, private LAN ranges) are detected automatically and connect through the bundled Mako Agent. Credentials for local connections stay on your machine and are never sent to Mako Cloud.

## IP Whitelisting

If your database requires IP whitelisting, add the following address to your allowlist:

```
34.79.190.46
```

This is the static outbound IP used by Mako's cloud service for all database connections.

## Database-Specific Notes

### PostgreSQL

Standard connection string format:

```
postgresql://user:password@host:5432/database
```

Works with any Postgres-compatible database (Supabase, Neon, etc.). SSL connections are supported.

**TLS options:**

- **Use SSL/TLS** (`ssl`): encrypts the connection but does not verify the server certificate.
- **CA Certificate (PEM)** (`sslCa`, optional): when set, Mako verifies the server certificate chain against this CA (`rejectUnauthorized: true`). Any `sslmode` in a connection string is ignored in this case.
- **TLS Server Name (SNI)** (`sslServername`, optional): hostname used for SNI and SAN certificate verification, for example when connecting by IP address to a database whose certificate is issued for a DNS name.

### MySQL

Standard connection string format:

```
mysql://user:password@host:3306/database
```

#### SSH Tunnel

If your MySQL server is not directly accessible (e.g. it's behind a bastion host or inside a private VPC), Mako supports SSH tunneling. Enable it in the connection settings and provide:

| Field | Description |
|-------|-------------|
| **SSH Host** | Hostname or IP of the SSH bastion/jumphost |
| **SSH Port** | Port for SSH (default: 22) |
| **SSH Username** | Username to authenticate with on the bastion |
| **Auth Method** | `Password` or `Private Key` |
| **Password / Private Key** | Credentials for SSH authentication. Private keys can be RSA/Ed25519. Optional passphrase supported. |
| **Remote Host** | The MySQL host as seen *from* the bastion (often `127.0.0.1` or a private hostname) |
| **Remote Port** | MySQL port on the remote side (default: 3306) |

Mako opens the tunnel, forwards traffic through a local ephemeral port, and reuses the tunnel for subsequent queries (idle tunnels expire after 5 minutes).

### MongoDB

When connecting via MongoDB Atlas, the connection string format differs from what Atlas shows:

**Atlas gives you:**

```
mongodb+srv://user:password@cluster.server.mongodb.net/?appName=MyCluster
```

**Mako needs:**

```
mongodb+srv://user:password@cluster.server.mongodb.net/MyCluster
```

Note the query parameter (`?appName=`) becomes a path segment (`/MyCluster`).

**Atlas IP whitelisting:** Go to **Network Access** in your Atlas project → **Add IP Address** → enter `34.79.190.46` → **Confirm**.

### BigQuery

Requires a Google Cloud service account with BigQuery access. Upload the service account JSON key file when adding the connection.

### ClickHouse

Connects over HTTP. Default port is `8123` (HTTP) or `9000` (native). Cloud-hosted ClickHouse (e.g. ClickHouse Cloud) is supported. A connection can also carry custom HTTP headers (for example Cloudflare Access `CF-Access-Client-Id` / `CF-Access-Client-Secret` when the server sits behind Cloudflare Access); header values are stored encrypted and never shown again after saving. The schema browser lists `DataLakeCatalog` databases (such as Iceberg REST catalogs) and their tables.

### Trino

Connects over HTTP(S) with a host (or full URL), port, username (default `mako`) and optional password. Set a default `catalog` and `schema` if you want unqualified table names to resolve, and add session properties or custom HTTP headers if your cluster needs them. Queries time out after 5 minutes by default (`requestTimeoutMs`). One statement per query.

### DuckDB (Iceberg)

Queries an Apache Iceberg REST catalog (Polaris, Unity Catalog, AWS Glue Iceberg REST, Tabular and similar) with DuckDB. You provide the catalog URL, the warehouse name and an auth method: `oauth2` (client ID, secret, optional token endpoint and scope), `bearer` token, or `none`; custom HTTP headers are supported. The catalog is attached as `lake`. Queries run in an isolated gVisor pod on Kubernetes (see [Deployment](/deployment/#duckdb-iceberg-worker)), with a 5-minute query timeout and a 10,000-row result cap by default.

The same connection can also be a sync **destination**. Mako writes Iceberg v2 tables directly to the catalog: it creates the namespace and table through the Polaris REST API, writes ZSTD Parquet data files and Avro manifests to object storage itself, and commits through the catalog without going through Trino SQL. Destination syncs support the `append_dedup`, `append` and `overwrite` write modes, and new columns are added to the table schema as they appear. Writes to the catalog retry on commit conflicts (HTTP 409).

Writes need access to the warehouse's object storage. Under **Object Storage (EL Writes)** in the connection form you can set:

- **S3** (AWS S3, MinIO, Hetzner and other S3-compatible stores): endpoint, region, access key ID, secret access key and path-style access (on by default). Static keys work on stores without STS. The secret is stored encrypted and never shown again.
- **GCS**: a service account JSON (stored encrypted) and a project ID, for `gs://` warehouses where the catalog does not hand out GCS tokens.

If the catalog vends storage credentials (S3 session tokens or a GCS OAuth token), Mako uses those. Otherwise it falls back to the keys on the connection.

### Amazon Redshift

Standard Redshift connection using the Postgres wire protocol:

```
postgresql://user:password@cluster.region.redshift.amazonaws.com:5439/database
```

### Cloud SQL (Postgres)

For Google Cloud SQL instances with the Auth Proxy. Provide the instance connection name (e.g. `project:region:instance`) and credentials.

### Cloudflare D1

Connects via the Cloudflare API. Requires your Cloudflare account ID and an API token with D1 permissions.

### Cloudflare KV

Connects via the Cloudflare API. Uses JavaScript for key-value operations rather than SQL. Requires your Cloudflare account ID, namespace ID, and an API token.

## Multiple Databases

You can connect as many databases as you need — even different types. Mako handles the driver differences transparently. The AI agent knows which dialect to use for each database.
