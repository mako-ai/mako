---
title: Deployment
description: Deploy Mako to production with Docker, Google Cloud Run, or Cloudflare.
---

## Docker

Mako ships with a production-ready Dockerfile.

```bash
# Build the image from source (default)
docker build -t mako .

# Or: build packages on the host, then package only (what CI does)
pnpm run build:ci
docker build --build-arg USE_PREBUILT=1 -t mako .

# Run it
docker run -p 8080:8080 \
  -e DATABASE_URL=mongodb://your-mongodb-url/mako \
  -e ENCRYPTION_KEY=your-32-byte-hex-key \
  -e SESSION_SECRET=your-session-secret \
  -e AI_GATEWAY_API_KEY=your-gateway-key \
  mako
```

The image bundles both the API and the pre-built React frontend. The API serves the frontend from `/public`.

The runtime stage runs as the unprivileged `node` user (uid 1000) with no compilers. pnpm comes from the `packageManager` pin, production dependencies are installed with a frozen lockfile in a separate stage, and code is root-owned. The only writable in-image path is `api/.data`, the default for the filesystem artifact store; mount a volume there (or use GCS) if you rely on it.

CI (`deploy-k8s-prod.yml`) builds once on the runner with `pnpm run build:ci`, then packages with `USE_PREBUILT=1` and BuildKit registry cache so apt/dbt/pnpm layers are reused across deploys.

### Docker Compose (Development)

`docker-compose.yml` runs the whole local stack with no external cloud accounts. Copy `.env.local.example` to `.env` to point Mako at it.

| Service             | Port / URL                | Notes                                      |
| ------------------- | ------------------------- | ------------------------------------------ |
| `postgres-platform` | `localhost:5433`          | PostgreSQL 18 + pgvector (user/pass/db `mako`) |
| `mongo`             | `localhost:27017`         | MongoDB 7 as a single-node `rs0` replica set |
| `valkey`            | `localhost:6379`          | Redis-compatible; set `REDIS_URL`          |
| `inngest`           | http://localhost:8288     | Self-hosted Inngest UI/API                 |
| `notebook-kernel`   | http://localhost:8888     | Jupyter Kernel Gateway for notebook cells  |

Optional profiles:

- `workflows`: Hatchet Lite (http://localhost:8086) plus the workflow worker. `docker compose --profile workflows up -d`
- `app`: the containerized Mako API and web UI on http://localhost:8080, with no local Node or pnpm needed. `docker compose --profile app up -d`

```bash
# Start local dependencies
pnpm run docker:up

# Stop
pnpm run docker:down

# Clean (removes volumes)
pnpm run docker:clean
```

## Self-Hosted Kubernetes

`deploy/k8s/` holds manifests for running the full stack on any Kubernetes cluster with no proprietary cloud dependencies: CloudNativePG PostgreSQL with PgBouncer, Valkey, MongoDB (Percona operator), Hatchet, self-hosted Inngest and the Mako API (2 replicas, `/health` probe). Apply them in order (`00-namespace.yaml` through `06-mako-api.yaml`). See `deploy/k8s/README.md` for the step-by-step install.

`deploy/k8s/previews/preview-template.yaml` is the template for ephemeral per-PR previews.

## Google Cloud Run

> **Legacy path.** Production and PR previews now run on the self-hosted Kubernetes stack (`deploy-k8s-prod.yml` on push to `master`, `preview-k8s.yml` per PR). The Cloud Run GitHub workflow (`deploy-app.yml`) was removed in #1609, so `deploy.sh` below is the only remaining Cloud Run path and runs by hand.

Mako includes a deploy script for Cloud Run:

```bash
# Runs lint, build, local verification, then deploys
./deploy.sh
```

The script:

1. Installs dependencies
2. Runs ESLint
3. Builds both app and API
4. Starts the API locally to verify it boots
5. Builds Docker image and pushes to Google Artifact Registry
6. Deploys to Cloud Run

### Environment Variables

Set these in Cloud Run's environment configuration (`deploy.sh` generates the service's env file):

| Variable                       | Required    | Purpose                                  |
| ------------------------------ | ----------- | ---------------------------------------- |
| `DATABASE_URL`                 | Yes         | MongoDB connection string                |
| `POSTGRES_URL`                 | Yes         | Platform Postgres (Neon pooled/PgBouncer URL). Migrated control-plane repositories (users and sessions, workspaces, connections, consoles, chats, apps metadata, MCP, notifications, usage stats, dbt runs) read and write here after cutover. The API throws `POSTGRES_URL is not set` on first use without it. Remote `postgres.js` connections use TLS `verify-full` |
| `POSTGRES_DIRECT_URL`          | Optional    | Direct (non-pooled) Postgres URL for `pg:migrate` and bulk backfills. These commands use TCP and fall back to `POSTGRES_URL` |
| `PG_DRIVER`                    | Optional    | Runtime driver. `postgres` (default, TCP over PgBouncer) or `neon-ws` (WebSocket over port 443, for networks that block outbound 5432). Local hosts always use `postgres` |
| `ENCRYPTION_KEY`               | Yes         | Credential encryption                    |
| `SESSION_SECRET`               | Yes         | Session security                         |
| `BASE_URL`                     | Yes         | Public URL (e.g., `https://app.mako.ai`) |
| `CLIENT_URL`                   | Yes         | Same as BASE_URL for Cloud Run           |
| `REDIS_URL`                    | Optional    | Redis pub/sub for resumable streams and realtime — **required when running more than one API instance**; in-process otherwise |
| `AI_GATEWAY_API_KEY`           | Required    | AI features (Vercel AI Gateway)          |
| `OPENAI_API_KEY`               | Optional    | Text embeddings only                     |
| `GOOGLE_CLIENT_ID` + `SECRET`  | Optional    | Google OAuth                             |
| `GH_CLIENT_ID` + `SECRET`      | Optional    | GitHub OAuth                             |
| `SLACK_MCP_CLIENT_ID` + `SECRET` | Optional  | Deployment-wide Slack app for one-click MCP connect (`mcp.slack.com`). Redirect URI must be `${PUBLIC_URL \|\| CLIENT_URL}/api/mcp/oauth/callback`. |
| `SENDGRID_API_KEY`             | Optional    | Email invitations                        |
| `EMAIL_LOGO_URL`               | Optional    | Logo for run-notification emails (default: `https://app.mako.ai/email/mako-logo.png`). Override for self-hosted/staging. |
| `BILLING_ENABLED`              | Optional    | Set `true` to enable Stripe billing (default: `false`) |
| `STRIPE_SECRET_KEY`            | Optional    | Stripe secret key (required if billing enabled) |
| `STRIPE_WEBHOOK_SECRET`        | Optional    | Stripe webhook signing secret |
| `STRIPE_PRO_PRICE_ID`          | Optional    | Stripe Price ID for the Pro monthly subscription |
| `STRIPE_METER_EVENT_NAME`      | Optional    | Stripe meter event name for usage reporting (default: `llm_usage_usd`) |
| `LANGFUSE_PUBLIC_KEY`          | Optional    | Langfuse LLM observability — public key (tracing is a no-op when unset) |
| `LANGFUSE_SECRET_KEY`          | Optional    | Langfuse LLM observability — secret key |
| `LANGFUSE_BASE_URL`            | Optional    | Langfuse region base URL (EU `https://cloud.langfuse.com`, US `https://us.cloud.langfuse.com`) |
| `LANGFUSE_TRACING_ENVIRONMENT` | Optional    | Trace environment label (defaults to `NODE_ENV`) |
| `API_RATE_LIMIT_MODE`          | Optional    | Per-caller API budget: `shadow` (default, logs who would be refused), `enforce` (429 + `Retry-After`), or `off`. The Cloud Run deploy workflow sets `enforce` |
| `API_RATE_LIMIT_PER_MINUTE`    | Optional    | Cost units per caller per minute (default `1200`) |
| `TRUSTED_PROXY_HOPS`           | Optional    | How many proxies in front of the API append to `x-forwarded-for` (default `1`, Cloud Run's front end). The client IP used for rate limits is `cf-connecting-ip` if present, else the entry that many hops from the end of `x-forwarded-for`, else the socket peer. The first entry is client-typed and never trusted |
| `QUERY_EXECUTE_MAX_ROWS`       | Optional    | Row cap for the query execute routes (default `50000`). A cut result comes back with `truncated`, `rowCount` and `rowLimit` set |
| `FLOW_EXECUTION_RETENTION_DAYS` | Optional   | Days a finished sync run (`flow_executions`) is kept before a TTL index expires it (default `90`). Running executions never expire. The API updates the index on boot when the value changes |
| `EDGE_ORIGIN_SECRET`           | Optional    | When set, requests must carry `x-mako-edge: <secret>` (set by a Cloudflare Transform Rule) so the `*.run.app` URL cannot bypass Cloudflare. Logs only until `EDGE_ORIGIN_CHECK=enforce` |
| `APPS_LIFECYCLE_ENFORCE`       | Optional    | Enforces the daily [app lifecycle job](/apps/#app-lifecycle-stale-and-archived-apps) (stale notices, archiving, paused schedules): `all` or a comma-separated list of workspace ids. Unset = dry run, the job only logs its plan |
| `PARQUET_COMPRESSION`          | Optional    | Codec for app binding parquet: `ZSTD` (default, level 3) or `SNAPPY`. CDC and sync loads always write SNAPPY. An invalid value stops the API at boot; existing files stay readable |
| `PARQUET_ZSTD_LEVEL`           | Optional    | ZSTD level for app binding parquet, 1–22 (default `3`) |
| `PARQUET_ROW_GROUP_SIZE`       | Optional    | Row-group size override for app binding parquet (default DuckDB's `122880`, minimum `2048`) |
| `PARQUET_ROW_LIMIT`            | Optional    | Default row limit for an app binding (default `2000000`). A binding whose query returns more fails its build instead of being truncated. Validated at boot |
| `PARQUET_MAX_ROW_LIMIT`        | Optional    | Ceiling a binding can raise itself to with `-- row_limit:` in its front matter (default `5000000`). Validated at boot |
| `APP_CHAT_PARQUET_DIRECT_GCS`  | Optional    | `1` lets chat-with-app read a binding's parquet straight from GCS through DuckDB httpfs instead of copying it locally first (default off). Prefers a short-lived signed URL; falls back to `gs://` with `GCS_HMAC_KEY_ID` + `GCS_HMAC_SECRET` or an OAuth token. Needs the httpfs extension baked into `DUCKDB_EXTENSION_DIRECTORY` (the Docker image does this) |
| `APPS_ORIGIN_BASE`             | Optional    | Serves each published app from `https://<appId>.<domain>` so the browser cache works. Off unless set. If the browser can't reach the app host (e.g. a proxy blocks it), the client falls back to Mako's origin. Must be a registrable domain separate from `CLIENT_URL`'s (a `mako.ai` subdomain is refused) |
| `APPS_ORIGIN_TOKEN_WINDOW_SECONDS` / `APPS_STABLE_SIGNED_URL_WINDOW_SECONDS` | Optional | How long one app view-token URL (default `3600`) and one signed parquet URL (default `21600`) stay identical. Longer = more cache hits, longer-lived bearer URLs |
| `APPS_ORIGIN_FRAME_ANCESTORS`  | Optional    | Space-separated extra origins allowed to frame app hosts besides `CLIENT_URL` |
| `APPS_BOX_IDLE_MINUTES`        | Optional    | Minutes without real use before an app sandbox is paused (default `10`). `APPS_BOX_IDLE_SWEEP=off` turns the pause sweep off |
| `APPS_BOX_REAPER`              | Optional    | Deletes a person's sandbox session whose boxes are all paused and unused for `APPS_BOX_PAUSED_RETENTION_DAYS` (default `14`): `off` (default), `dryrun` (logs the plan), or `on`. Unsaved work goes to a `mako-presave/...` branch first |
| `WORKFLOWS_AUTOSCALE`          | Optional    | `on` lets Mako set each workspace's workflow worker pod count (0–5) on GKE. Off by default. See [Workflows](/workflows/#settings) |

### API Protection

Three guards keep one noisy caller from taking an instance down:

- **Per-caller rate limit** — each session, token or client IP gets a per-minute budget of cost units, shared across instances through `REDIS_URL` (without Redis it is per-instance; if Redis is unreachable the limit fails open). Heavy routes (branch listing, sandbox and git reads, query execution, agent chat) cost more than a plain read. Inngest, provider webhooks and health checks are exempt. Over budget, enforce mode answers `429` with `Retry-After`.
- **Concurrency pool** — the git and sandbox read routes allow 12 requests at once per instance. A request that waits more than 10 seconds gets `503` with `Retry-After`, so a slow endpoint cannot starve the UI, webhooks and Inngest.
- **Edge-origin check** — optional; see `EDGE_ORIGIN_SECRET` above.

### BigQuery Cost Attribution

Mako runs every BigQuery job as one service account, so `INFORMATION_SCHEMA.JOBS` cannot split cost by user. Each job therefore carries `mako_*` labels: `mako_source` (`app_binding`, `console`, `adhoc`, `export`, `scheduled_query`, `agent`, `notebook`, `workflow`, `cdc`, `flow`, `metadata`, `connection_test` or `other`) and `mako_workspace`, plus `mako_app`, `mako_binding`, `mako_trigger`, `mako_user`, `mako_console`, `mako_flow`, `mako_table`, `mako_chat` and `mako_tool` where they apply. Group `INFORMATION_SCHEMA.JOBS` by these labels to see what an app refresh, a CDC MERGE or an agent query costs. Values are lowercased, any other character becomes `_`, and they are cut at 63 characters (BigQuery's label rules). Jobs also carry `mako_priority` (`interactive` or `batch`) and `mako_env` (from `MAKO_ENV`, else `NODE_ENV`, omitted when neither is set), and dbt runs use the `dbt` and `dbt_defer` sources. The local BigQuery emulator gets no labels.

### BigQuery Job Priority & Reservations

Interactive work (consoles, notebooks, the agent, MCP, ad-hoc queries, viewer/preview/manual/publish app refreshes, manual and agent dbt runs) runs at `INTERACTIVE` priority. Background work defaults to `BATCH`, so it yields to people's queries on shared reservations: sync and CDC writes, **scheduled** app binding refreshes, and scheduled or CI dbt runs. A `BATCH` job that stays queued in `PENDING` longer than `BQ_BATCH_PENDING_MAX_WAIT_MS` (default 10 minutes, max 6 hours) is cancelled and the query fails with a "BATCH query still queued" error.

| Variable                         | Default       | Purpose                                                                                     |
| -------------------------------- | ------------- | ------------------------------------------------------------------------------------------- |
| `BQ_SYNC_WRITE_PRIORITY`         | `BATCH`       | Sync/CDC writes. Set `INTERACTIVE` to roll back.                                            |
| `BQ_BINDING_SCHEDULED_PRIORITY`  | `BATCH`       | Scheduled app binding refreshes. Set `INTERACTIVE` to roll back.                            |
| `BQ_DBT_SCHEDULED_PRIORITY`      | `BATCH`       | Scheduled and CI dbt runs. Set `INTERACTIVE` to roll back.                                  |
| `BQ_DBT_PRIORITY`                | unset         | `BATCH` or `INTERACTIVE` overrides the priority of every dbt run.                           |
| `BQ_BATCH_RESERVATION`           | unset         | Reservation for `BATCH` jobs (`projects/{project}/locations/{location}/reservations/{name}`, or `none` for on-demand). |
| `BQ_INTERACTIVE_RESERVATION`     | unset         | Same, for `INTERACTIVE` jobs.                                                               |

A BigQuery connection can override the reservation with the `batch_reservation`, `interactive_reservation` or `reservation` field. Precedence: the tier-specific connection field (`batch_reservation` or `interactive_reservation`), then the connection's `reservation`, then the env var.

### Connector boxes on Kubernetes

Workspace connectors (folder connectors that run in a sandbox) execute in a "box". By default boxes are E2B sandboxes (`CONNECTOR_BOX_PROVIDER` unset or `e2b`, delegating to `APPS_SANDBOX_PROVIDER`). Set `CONNECTOR_BOX_PROVIDER=k8s` to run them as in-cluster gVisor pods instead. The API creates the pods and talks to a small runner in each one directly over the cluster network, authenticating with a per-pod HMAC token derived from `CONNECTOR_BOX_AUTH_SECRET`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `CONNECTOR_BOX_PROVIDER` | `e2b` | `k8s` turns on in-cluster pods |
| `CONNECTOR_BOX_AUTH_SECRET` | none | **Required in k8s mode** (for example `openssl rand -hex 32`). Boxes cannot start without it |
| `CONNECTOR_BOX_IMAGE` | none | Box image, built from `deploy/connectors/box` by `connector-box-image.yml` and published as `connector-box` |
| `CONNECTOR_BOX_NAMESPACE` | `mako-connectors` | Namespace for box pods |
| `CONNECTOR_BOX_RUNTIME_CLASS` | `gvisor` | Pod runtime class |
| `CONNECTOR_BOX_NODE_SELECTOR` | `gvisor=true,node-role.mako.ai/baremetal=true` | `key=value,...` node selector |
| `CONNECTOR_BOX_IMAGE_PULL_SECRET` | `gcp-gar-pull` | Image pull secret name (comma-separated list; empty or `none` for no secret) |
| `CONNECTOR_BOX_PORT` | `8090` | Runner port inside the pod |
| `CONNECTOR_BOX_READY_TIMEOUT_MS` | `60000` | How long to wait for a pod to become ready |
| `CONNECTOR_BOX_MAX_AGE_SECONDS` | `21600` (6h) | Pod `activeDeadlineSeconds`; idle sync and build pods are recreated 30 minutes before it |
| `CONNECTOR_BOX_CPU_REQUEST` / `CONNECTOR_BOX_CPU_LIMIT` | `250m` / `2` | Pod CPU |
| `CONNECTOR_BOX_MEMORY_REQUEST` / `CONNECTOR_BOX_MEMORY_LIMIT` | `512Mi` / `2Gi` | Pod memory |
| `CONNECTOR_BOX_EPHEMERAL_STORAGE_LIMIT` | `4Gi` | Scratch disk limit |
| `CONNECTOR_BOX_EGRESS_BANDWIDTH` / `CONNECTOR_BOX_INGRESS_BANDWIDTH` | `50M` / `100M` | Pod bandwidth caps |

The API authenticates to Kubernetes with its in-cluster ServiceAccount, so it needs permission to manage pods in the box namespace.

### App sandboxes on Kubernetes

App sandboxes (the per-person working copy, terminal and Vite dev server behind [Apps](/apps/)) run on E2B by default. Set `APPS_SANDBOX_PROVIDER=k8s` to run them as in-cluster gVisor pods instead. Each session gets a pod plus a persistent volume claim (OpenEBS ZFS) that holds `/workspace`. The API talks to a small runner in each pod directly over the cluster network, authenticating with a per-pod token derived from `APPS_SANDBOX_AUTH_SECRET`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `APPS_SANDBOX_PROVIDER` | `e2b` | `k8s` turns on in-cluster pods (`local` is for development only) |
| `APPS_SANDBOX_AUTH_SECRET` | none | **Required in k8s mode** (for example `openssl rand -hex 32`). Also signs preview URLs |
| `APPS_SANDBOX_IMAGE` | none | **Required in k8s mode.** Built from `deploy/apps/sandbox` by `apps-sandbox-image.yml` |
| `APPS_SANDBOX_NAMESPACE` | `mako-sandboxes` | Namespace for sandbox pods and PVCs |
| `APPS_SANDBOX_RUNTIME_CLASS` | `gvisor` | Pod runtime class (empty or `none` for the cluster default) |
| `APPS_SANDBOX_NODE_SELECTOR` | `gvisor=true,node-role.mako.ai/baremetal=true` | `key=value,...` node selector (empty or `none` for dev clusters) |
| `APPS_SANDBOX_IMAGE_PULL_SECRET` | `gcp-gar-pull` | Image pull secret name (comma-separated list; empty or `none` for no secret) |
| `APPS_SANDBOX_STORAGE_CLASS` | `openebs-zfs-pg` | Storage class for the workspace PVC |
| `APPS_SANDBOX_PVC_SIZE` | `2Gi` | Workspace PVC size |
| `APPS_SANDBOX_PVC_TTL_DAYS` | `14` | A PVC with no pod, unused for this long, is garbage-collected |
| `APPS_SANDBOX_PORT` | `8090` | Runner port inside the pod |
| `APPS_SANDBOX_READY_TIMEOUT_MS` | `60000` | How long to wait for a pod to become ready |
| `APPS_SANDBOX_MAX_AGE_SECONDS` | `21600` (6h) | Pod `activeDeadlineSeconds` |
| `APPS_SANDBOX_CPU_REQUEST` / `APPS_SANDBOX_CPU_LIMIT` | `250m` / `2` | Pod CPU |
| `APPS_SANDBOX_MEMORY_REQUEST` / `APPS_SANDBOX_MEMORY_LIMIT` | `512Mi` / `2Gi` | Pod memory |
| `APPS_SANDBOX_EPHEMERAL_STORAGE_LIMIT` | `4Gi` | Scratch disk limit |
| `APPS_SANDBOX_EGRESS_BANDWIDTH` / `APPS_SANDBOX_INGRESS_BANDWIDTH` | `50M` / `100M` | Pod bandwidth caps |
| `APPS_SANDBOX_PREVIEW_BASE_URL` | unset | Public base URL of the API (for example `https://app.mako.ai`). Browsers then reach the Vite preview through `<base>/api/apps-sandbox-preview/<signed-token>/` (HTTP and HMR WebSocket). Unset, previews use the pod's internal address, which only works inside the cluster |

Pausing a sandbox deletes only the pod; the PVC stays, so `/workspace` survives the next resume. The idle sweep (`APPS_BOX_IDLE_SWEEP`, `APPS_BOX_IDLE_MINUTES`) works the same as on E2B. With `APPS_BOX_REAPER` set to `dryrun` or `on`, the hourly job garbage-collects old PVCs by `APPS_SANDBOX_PVC_TTL_DAYS` instead of deleting sessions by `APPS_BOX_PAUSED_RETENTION_DAYS`. The preview proxy strips `Set-Cookie` and `WWW-Authenticate` headers and serves previews with a sandboxing CSP. The API needs a ServiceAccount that can manage pods and PVCs in the sandbox namespace.

### LLM Observability (Langfuse)

Mako can export traces of its AI calls to [Langfuse](https://langfuse.com) for
debugging, cost tracking, and quality evaluation. Tracing is **optional and
off by default** — when the Langfuse keys are unset the bootstrap is a no-op, so
local and self-hosted deployments run unaffected.

To enable it, set the keys from your Langfuse project (Settings → API Keys):

```env
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
# Region base URL — EU: https://cloud.langfuse.com  US: https://us.cloud.langfuse.com
LANGFUSE_BASE_URL=https://us.cloud.langfuse.com
# Optional: override the environment label (defaults to NODE_ENV)
# LANGFUSE_TRACING_ENVIRONMENT=production
```

Only Langfuse/GenAI/LLM spans are exported — unrelated HTTP and database spans
are filtered out and never count toward billable units. A defensive redaction
pass strips connection strings, bearer tokens, provider API keys, and card
numbers before any trace leaves the process.

### Distributed tracing (OTLP / Grafana Tempo)

Tracing starts when either the Langfuse keys or `OTEL_EXPORTER_OTLP_ENDPOINT` is set. With the OTLP endpoint set, Mako also posts spans as OTLP/HTTP JSON to `<endpoint>/v1/traces`, for example to Grafana Tempo, alongside Langfuse (if configured). Optional: `SERVICE_NAME` (default `mako-api`) and `LANGFUSE_RELEASE` (release label on Langfuse traces). MCP tool calls are traced too.

### Artifact Storage

Mako stores materialized parquet artifacts on the backend: app data bindings,
dbt outputs, and chat attachments all share one artifact store. Mako supports
three artifact storage backends:

- `filesystem` - default; stores parquet files on local disk
- `gcs` - stores parquet files in Google Cloud Storage
- `s3` - stores parquet files in an S3-compatible bucket

Select the backend with:

```env
DASHBOARD_ARTIFACT_STORE=filesystem
```

The `DASHBOARD_` prefix on these variable names (and the default
`/data/dashboard-artifacts` directory) is historical; they configure the shared
artifact store and are kept for compatibility with existing deployments.

Optional shared settings:

```env
# Prefix for artifact object keys / directories
DASHBOARD_ARTIFACT_PREFIX=dashboards

# Filesystem backend only
DASHBOARD_ARTIFACT_DIR=/data/dashboard-artifacts
```

#### Google Cloud Storage

To use GCS for parquet artifacts:

```env
DASHBOARD_ARTIFACT_STORE=gcs
GCS_DASHBOARD_BUCKET=your-gcs-bucket
DASHBOARD_ARTIFACT_PREFIX=dashboard-artifacts/prod
```

The runtime service also needs permission to upload objects, check for existing
artifacts, delete stale artifacts, and generate signed read URLs.

### Provisioning GCS for Cloud Run

1. Identify the Cloud Run runtime service account:

   ```bash
   gcloud run services describe revops-fullstack \
     --project=revops-462013 \
     --region=europe-west1 \
     --format="value(spec.template.spec.serviceAccountName)"
   ```

2. Create a bucket in the same project and region:

   ```bash
   gcloud storage buckets create gs://revops-462013-dashboard-artifacts \
     --project=revops-462013 \
     --location=europe-west1 \
     --uniform-bucket-level-access
   ```

3. Grant object read/write access to the runtime service account:

   ```bash
   gcloud storage buckets add-iam-policy-binding gs://revops-462013-dashboard-artifacts \
     --project=revops-462013 \
     --member="serviceAccount:813928377715-compute@developer.gserviceaccount.com" \
     --role="roles/storage.objectAdmin"
   ```

4. Grant signed URL capability to the same runtime service account:

   ```bash
   gcloud iam service-accounts add-iam-policy-binding \
     813928377715-compute@developer.gserviceaccount.com \
     --project=revops-462013 \
     --member="serviceAccount:813928377715-compute@developer.gserviceaccount.com" \
     --role="roles/iam.serviceAccountTokenCreator"
   ```

5. Update the Cloud Run service with the storage env vars:

   ```bash
   gcloud run services update revops-fullstack \
     --project=revops-462013 \
     --region=europe-west1 \
     --update-env-vars=DASHBOARD_ARTIFACT_STORE=gcs,GCS_DASHBOARD_BUCKET=revops-462013-dashboard-artifacts,DASHBOARD_ARTIFACT_PREFIX=dashboard-artifacts/prod
   ```

### Deployment Notes

- If `DASHBOARD_ARTIFACT_STORE` is not set, Mako falls back to `filesystem`.
- Your deploy workflow must also pass the artifact storage env vars to Cloud
  Run, or later deploys can revert the backend to local disk.
- Preview environments should use a unique prefix such as
  `dashboard-artifacts/pr-123` so all previews can safely share the same
  bucket.

## Billing (Optional)

Mako includes an optional Stripe-based subscription billing system. It is **disabled by default** — self-hosted and open-source deployments have unlimited access to all models and features.

To enable billing for a hosted/SaaS deployment, set `BILLING_ENABLED=true` and configure the Stripe env vars above.

### Plans

| Plan | Free Quota | Hard Limit | Model Access | Max Databases | Max Members |
|------|-----------|------------|-------------|--------------|------------|
| **Free** | $5 / month | $5 | Free-tier models only (≤$3/M) | 3 | 3 |
| **Pro** | $80 / month | None (overage billed) | All models | 50 | 25 |

### Billing API Endpoints

All endpoints are mounted at `/api/workspaces/:workspaceId/billing`:

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/workspaces/:wid/billing/status` | Get current plan, usage, and subscription status |
| `POST` | `/api/workspaces/:wid/billing/checkout` | Create a Stripe Checkout session (upgrade to Pro) |
| `POST` | `/api/workspaces/:wid/billing/portal` | Create a Stripe Customer Portal session (manage subscription) |

Stripe webhooks are handled at `/api/stripe-webhook` with signature verification.

### Promotion Codes

Stripe promotion codes/coupons can be applied at checkout. The Stripe Checkout UI includes a promo code input field.

## Cloudflare Workers

The `cloudflare/` directory contains Cloudflare Workers configuration for edge routing and proxy functionality.
