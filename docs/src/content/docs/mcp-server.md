---
title: MCP Server (Use Mako from Claude Code)
description: Connect Claude Code, Cursor, Codex, or ChatGPT to your Mako workspace over MCP — explore data, run read-only queries, and build Mako apps headlessly with your own AI agent and your own AI subscription.
---

Mako is itself an [MCP](https://modelcontextprotocol.io) **server**: point Claude Code, Cursor, Codex, ChatGPT, or any MCP client at your workspace and your agent can explore your databases, validate queries, and build full Mako apps — using **your** AI subscription's tokens, not Mako's in-product agent.

Where [MCP Connectors](/mcp-connectors/) let Mako's agent use _other_ systems' tools, the MCP server is the reverse: it lets _your_ agent use Mako.

Want Claude Code or Codex **inside** the Mako UI instead? See [Coding Agents (ACP)](/coding-agents-acp/).

**Connecting a client gives it everything your workspace role allows** — there are no per-permission opt-ins on the sign-in page. That includes running governed dbt models and jobs (which can create, replace or modify warehouse relations) and creating source connections; a viewer stays read-only because those tools require at least the member role, checked live on every call. Raw SQL stays read-only: SQL writes remain a narrower, double-gated API-key opt-in requiring **both** a key with `query:write` and a connection explicitly marked _Allow agent writes_. Inviting workspace members is the other explicit API-key opt-in (`members:write`).

## Connect by signing in (no API key)

Give your client one URL — `https://your-mako-host/api/mcp` — and it discovers the OAuth sign-in flow itself. Your browser opens once: sign in with your Mako account, pick a workspace, and approve. The page lists what the connection can do; there is nothing to tick.

Inside the app, everything lives at **Settings → Connect Agents**: per-client setup with one-click **Add to Claude** / **Add to Cursor** buttons, plus a **Connected agents** list showing every agent with access (who connected it, when it was last used) with one-click disconnect.

**Claude Code**

```bash
claude mcp add --transport http mako https://your-mako-host/api/mcp
```

Then type `/mcp` inside a session to trigger the sign-in.

**Claude (web / desktop)** — **Settings → Connect Agents** has a one-click **Add to Claude** button that opens claude.ai with the connector prefilled (you review and confirm, then click **Connect** and sign in). Manually: **Settings → Connectors → Add custom connector**, name it `mako`, paste the URL. The install-link format, if you want to share it, is:

```text
https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=mako&connectorUrl=<percent-encoded MCP URL>
```

**ChatGPT** — Mako implements ChatGPT's connector contract (top-level `search` / `fetch` tools), so it can be added as a ChatGPT connector and used in regular chat and deep research with citations back into your workspace. In ChatGPT (Plus/Pro/Business/Enterprise): **Settings → Connectors → Create** — if you don't see the option, enable **Developer mode** under **Settings → Connectors → Advanced settings** first. Name it `mako`, paste `https://your-mako-host/api/mcp`, choose **OAuth** authentication, and sign in when prompted (same consent flow: pick a workspace, read-only). In chat and deep research ChatGPT uses `search` / `fetch` to find and cite saved consoles, apps, and skills; with developer mode on, the full Mako tool surface (SQL exploration, the apps loop, dbt) is available too.

**Cursor** — add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global); Cursor prompts you to sign in on first use. **Settings → Connect Agents** also has a one-click **Add to Cursor** button.

```json
{
  "mcpServers": {
    "mako": { "url": "https://your-mako-host/api/mcp" }
  }
}
```

**Codex** — add to `~/.codex/config.toml`; Codex opens your browser to sign in on first use:

```toml
[mcp_servers.mako]
url = "https://your-mako-host/api/mcp"
```

Verify the connection (Claude Code): `claude mcp list` should show `mako … ✓ Connected`.

CLI and external MCP sign-ins stay connected while you use them. Access tokens
last 8 hours and clients renew them automatically with a rotating refresh
token; each renewal extends the sign-in, and a connection left unused for 30
days expires and asks you to sign in again. You can revoke a connection from
your workspace settings, and removing someone from a workspace revokes theirs.

Under the hood this is standard OAuth 2.1 for MCP: RFC 9728 protected-resource discovery, dynamic client registration, PKCE, and rotating refresh tokens. Every grant carries `mcp query:read warehouse:write connections:write connections:manage workflows:run`, whatever the client requests; workspace roles decide what a viewer can do.

## Headless / CI: API keys

Where a browser sign-in isn't possible, use a workspace API key instead. Go to **Workspace Settings → API Keys → Create API Key** — new keys carry the `mcp` and `query:read` scopes and the key-created dialog shows ready-to-paste per-client snippets with the key filled in:

```bash
claude mcp add --transport http mako https://your-mako-host/api/mcp \
  --header "Authorization: Bearer revops_..."
```

Or team-shared via `.mcp.json` in your repo (key kept in an env var):

```json
{
  "mcpServers": {
    "mako": {
      "type": "http",
      "url": "https://your-mako-host/api/mcp",
      "headers": { "Authorization": "Bearer ${MAKO_API_KEY}" }
    }
  }
}
```

:::note[Older keys]
Keys created before scopes existed keep working for the REST API but cannot connect MCP clients (they'd carry more privilege than MCP allows). They're marked **Legacy** in the key list — sign in via OAuth or create a new key.
:::

## What your agent can do

Try: _"Using the mako tools, explore my data and build an app showing revenue by month, then give me a preview link."_

The server ships usage instructions with the handshake, so agents discover this workflow on their own. A business number (revenue, MRR, paying customers, churn) starts from the ontology and the semantic layer, and the tool list leads with those tools: `lookup_term` and `list_metrics` find the term and the metric, `query_metric` returns its rows and `compile_metric` its SQL, and with no metric `find_models` → `describe_model` name the canonical model. The connection tools below are for data outside dbt. `repo_glob`, `repo_grep` and `repo_read_file` read any file of the workspace repo (dbt YAML, `dbt/ontology/terms.yml`, skills, flows, other apps' bindings) on the user's session branch, else main. They are read-only, size-capped, and hide another person's private apps.

1. **Discover** — `list_connections` lists every configured credential, of two kinds: `database` connections (BigQuery, Postgres, MongoDB, …) that `list_databases` / `list_tables` / `inspect_table` describe (schemas + sample rows; they dispatch on engine), `sql_execute_query` queries (SQL engines) and `mongo_execute_query` queries (MongoDB, shell syntax), and `source` connections (a Stripe key, a Vercel key, …) that flows read from and `probe_connection` reads live. Every row names its `kind` and its `connector` — the code it was configured with. `search_consoles` finds existing workspace work. Skills: `list_skills` (index), `get_relevant_skills` (ranked bodies for your task — same retrieval as the in-product agent), then `load_skill` / `read_skill_resource` as needed. `load_skill` lists a skill's resource files (references, SQL recipes, scripts) and `read_skill_resource` returns one as text: Mako never runs it, the client does.
2. **Validate queries** — `sql_execute_query` (read-only, short exploration timeout). Results come back as one compact markdown table (column names once, long cells shortened, rows added until a size budget runs out — 50 rows by default; pass `maxRows` up to 200 for more, but prefer aggregating in SQL), with a note saying what was left out. Slow warehouse? `create_console` → `run_console` → `check_query_status` for long-running queries. Over MCP, `sql_execute_query`, `mongo_execute_query` and `run_console` answer after 45 s (`MCP_QUERY_SOFT_TIMEOUT_MS`), because MCP clients abort at about 60 s; for a longer query, `run_console` keeps running server-side and `check_query_status` reads it back. `run_console` also runs read-only MongoDB consoles under `query:read`.
3. **Build apps** — `app_list_apps` / `app_create_app` to discover or scaffold (`apps/<slug>/`, a real Vite project; `app_create_app` requires a one-line `description`), then `app_write_file` / `app_edit_file` / `app_bash` for ordinary file and shell work, and `app_materialize` to build a binding's parquet artifact (bindings are `bindings/<name>.sql` files with the validated query).
4. **Verify with real eyes** — `app_open_app` starts the dev server (and focuses the app in the user's UI), `app_dev_log` returns the boot/vite log plus browser-console output, and `app_browse` drives a headless browser against the running dev server: click, navigate, and screenshot what a user would actually see.
5. **Publish** — `app_commit` (durability, `git push` semantics) and `app_merge_to_main` (`main` is what publishes buildable state).
6. **dbt** — `dbt_create_project` and `read_dbt_project_tree` manage projects; `create_dbt_file` / `read_dbt_file` / `edit_dbt_file` / `modify_dbt_file` / `delete_dbt_file` provide model and config CRUD; `dbt_parse` / `dbt_compile_model` / `dbt_show` validate asynchronously (start a run, poll `dbt_get_run`; over MCP its `waitMs` is capped at 45 s and returns the current status when it elapses, a queued run says which run it waits behind, and a large run lists only its non-passing steps unless you page with `stepOffset`/`stepLimit` or pass `detail: "full"`); `read_dbt_project_tree` summarizes a project with more than 200 files by directory (pass `pathPrefix` or `detail: "full"` for paths); and `dbt_create_job` / `dbt_update_job` / `dbt_delete_job` manage jobs and schedules. Members may read and validate (`dbt_parse`, `dbt_compile_model`, `dbt_show`, `dbt_get_run`). File changes, builds, job runs, run cancels and environment provisioning require an admin or owner role, as do project and job mutations.
7. **Ontology (ask before writing SQL)** — `lookup_term` resolves a business term or entity ("MRR", "paying customers") from the workspace registry `dbt/ontology/terms.yml` on main: definition, owner, status, canonical model and column, grain, known variants, forbidden patterns. `find_models` searches the models, sources and seeds of the last production build by name, description, columns, tags, meta and registry synonyms, and ranks canonical models first. `describe_model` returns one model in full: columns with types and tests, lineage, exposures, the apps and bindings that read it, and a warning when it is a known variant of a term. `model_readers` lists the apps and binding files that read a model or a raw table. `find_join_path` returns the shortest declared join between two entities, models or raw tables: per hop the two canonical models, the join columns, the cardinality, the status and a fan-out warning. A path the registry curates for the pair comes first; a searched path that relates the two only through a shared third entity is marked `suspect`. Call it before joining two entities. All five are read-only metadata lookups open to every workspace role. A workspace without a registry file gets an empty registry and a message. `inspect_table` now also returns table and column descriptions, from dbt when the table is a dbt relation and from BigQuery otherwise.
8. **Metrics (the semantic layer)** — a dbt project that declares MetricFlow semantic models and metrics defines each business number once. `list_metrics` lists them (name, label, type, description; `query` narrows the list), and with `metrics: [...]` returns each one's definition and the dimensions and entities they can be grouped by through the project's declared joins. `query_metric` compiles a metric query (metrics, `groupBy` such as `metric_time__month` or `customer__region`, `where` filters, `orderBy`, `limit`, a `startTime`/`endTime` range on `metric_time`) and runs the SELECT read-only on the project's warehouse connection; it needs query access and returns the rows with the SQL that produced them. `compile_metric` takes the same input and returns the SQL only, with the `connectionId` it is written for — use it for an app binding, a console or a dbt model. Both read the semantic manifest of the last production build, never the warehouse, to compile; all three take `environment` to read a dbt environment's latest run instead (a metric on a branch, before it is merged). MetricFlow renders SQL for PostgreSQL (including Cloud SQL), Redshift and BigQuery connections. `lookup_term` marks a registry term that is also a metric with `metric`. See [Semantic layer](/transforms/#semantic-layer-metrics).
9. **Connectors and connections** — a _connector_ is code (`stripe`, `ws:vercel-ai-gateway`); a _connection_ is a credential configured with one. `list_connectors` is the catalog of code available to the workspace, with the connections configured with each; `inspect_connector` describes a type (entities, incremental support, config field names — never values); `inspect_connection` describes one configured connection of either kind — for a source connection that includes the values of its non-secret config fields (`base_url`, `auth_type`, an account id; never a key, a header or a URL with a password in it), which secret fields hold a value, and its access settings: whether live reads are on and who is on the writers list; and `probe_connection` runs a source connection _live_ against the platform behind it: the credential check plus one bounded page of an entity (default 20 records, max 200; `fields` to keep only some columns, `since` where the connector supports it), written nowhere. That is how an agent verifies a freshly configured key, sees the real shape of an entity before authoring a `flows/<slug>.yml`, or answers an exploratory question from a platform that is not in the warehouse yet. Credential values never appear in a result; the probe scrubs them even out of vendor error messages. `probe_connection` reads external data, so like `sql_execute_query` it needs the `query:read` scope. `create_connection` is the one write in this group: it stores a new _source_ connection for a connector (config keyed by `inspect_connector`'s field names, secrets encrypted by the connector's schema), runs its credential check, and returns the id — a failed check keeps nothing. Agents should leave the secret fields out: the connection is then stored inactive, without its key, and the result carries a one-time Mako link (it expires after 24 hours) where the user signs in, confirms where the key will be sent (the address and settings the agent chose), and pastes the key, so it never enters the chat transcript. Only the connection's managers can use the link; its token travels in the URL fragment, which never reaches a server log or analytics. `inspect_connection` and `list_connections` show `status: awaiting_key` until the key is set, then `ready`; it cannot be switched on before. It requires at least the member role. A new connection starts with live reads off and no writers; the result says so and links to the connection's Access tab in the app, where one of its managers turns them on, or does so with `set_connection_access`. `create_database_connection` and `update_database_connection` are the counterparts for _database_ connections (ClickHouse, Trino, Postgres, Redshift, Cloud SQL Postgres, MySQL, SQLite, SQL Server, BigQuery, DuckDB Iceberg, MongoDB, Cloudflare D1 and KV); API and SaaS sources (Stripe, PostHog, Close, `ws:*`) keep using `create_connection`. Driver settings go in a `connection` object (`host`, `port`, `database`, `username`, `password`, `ssl`, `catalog`, `url`, `connectionString`, `project_id`, `service_account_json`, `httpHeaders: [{ name, value, secret }]`, …), and names must be unique among the workspace's database connections. By default (`verify: true`) Mako tests the connection before saving, and a failed test keeps nothing; pass `verify: false` only when the database is intentionally unreachable right now. Secrets are encrypted at rest and come back redacted. `update_database_connection` takes a connection id or its exact current name, supports partial updates (omitted fields keep their stored values; `httpHeaders` merge by case-insensitive name), and re-verifies the merged configuration when `connection` changes. Address and redirect fields (`host`, `url`, `catalogUrl`, `connectionString`, `sshTunnel`, …) cannot be changed on an existing connection, so stored credentials cannot be sent to another host: change them in the Mako UI or create a new connection. Create needs the `connections:write` grant and the member role; update needs `connections:manage` and the member role. Who may use the connection stays with `set_connection_access`. `update_connection` renames a source connection or changes its description, on/off state or plain config fields; it refuses secret fields and where and how the key is sent (base URL, auth type, headers), which stay in the app. `set_connection_access` changes who may use a connection, with the rights of the app's Access tab: on a database connection, the workspace owner and admins add or remove writers (anywhere, or limited to a schema or a table); on a source connection, its managers and the workspace owner add or remove writers, switch live reads, add or remove live readers, and add or remove managers. People are named by email or `user:<id>`, workflows by `workflow:<name>` or `workflow:*`; only workspace members can be added. Two additions stay in the app, so an agent never opens a connection to itself: the credential's owner as a writer or a live reader (by name, or by opening to everyone a live readers list that leaves them out), and any workflow as a writer or a live reader, since an agent may also be able to deploy and run one. Both can be removed with the tool. Changes are additions and removals, each entry records who added it, and every change is kept (who, what was added and removed, when). A call that would change nothing in a misleading way is refused, never answered as a success: an unknown argument, a call that names no change, and a `where` added to a writer who already writes anywhere (remove the broad entry in the same call to limit them). It needs the `connections:access` scope, which no OAuth sign-in carries: an admin creates an API key with it (`scopes` on the create-key request) for the agent that should manage access. The key acts as the person who created it, so on a source connection it changes access only where that person is one of its managers, or the workspace owner. It is marked destructive, so a client that confirms on that hint asks before it runs. Renaming breaks anything that refers to the connection by its old name (workflow code calling `connection("<old name>")`, `call_connection` with a name): the result warns and names the old name to search the workspace repo for; ids never change, and flows reference the id. `delete_connection` removes one, after `confirmName` matches its current name; it is refused while a flow syncs from the connection. Changing or deleting needs at least the member role and being one of the connection's managers, or the workspace owner — the same people as in the app — and the `connections:manage` scope: OAuth sign-ins carry it, an API key only when created with it (`scopes` on the create-key request). Address fields are refused whatever the connector: a declared address field (GraphQL `endpoint`, `api_base_url`), any field named like one (`url`, `host`, `endpoint`, `domain`, …), and any field whose new or stored value is a URL or hostname. `call_connection` sends one request to a source connection's service (Close, Stripe, PostHog, Wise, a Custom API) with the key Mako holds, which the agent never sees: a raw `method` + `path`, or a named `operation` + `params` (Close `search_leads`, PostHog `hogql`, Stripe `get_customer`; `inspect_connection` lists them). It only reads, and only where a manager turned live reads on in the connection's Access tab, for everyone or the people on its live readers list, at most 30 calls per person per connection per minute; any write is refused and logged. A workflow run the agent starts only reads through connections too.
10. **Syncs** — `flow_list` / `flow_read` / `flow_status` read the workspace's syncs (flows): the `flows/<slug>.yml` shape, triggers (poll, webhook, resync), per-entity CDC state and the last runs. `flow_data_diff` lists the data-diff checks: the columns whose non-null count fell after a backfill, a reset, or a connector, connector-code or destination change. `flow_backfill` starts a backfill, `flow_cancel` cancels the running executions and a running CDC backfill, `flow_webhook_provision` creates the provider webhook subscription as the "Create in …" button does (an existing one is reported, never duplicated, and the signing secret is never returned), and `flow_update` changes the three trigger controls (and commits the flow file); all four need an owner/admin and the `warehouse:write` grant. A sync can be named by id, slug, or any unique short name. The CLI mirrors them as `mako sync ls | status | backfill | cancel | set`. See [Data Sync & Flows](/data-sync/).

If an expected tool is absent, call `get_mcp_capabilities`. It reports the workspace the connection is bound to (`workspace: { id, name }`), the connection's effective scopes and grants, every available tool, and hidden grant-gated tools with the exact scope needed to enable them.

Each connection is bound to one workspace. If your agent has several Mako servers connected (for example a sandbox workspace and production), have it call `get_mcp_capabilities` first to confirm which workspace each server writes to. Every write tool result (`create_connection`, `create_console`, `app_commit`, `workflow_commit`, dbt file writes and so on) also carries the same `workspace: { id, name }`, so the agent can check where a change landed.

**Caller intent.** Every MCP tool advertises an optional `intent` argument: a short note (up to 300 characters; longer values are truncated) on the goal behind the call. It is recorded with the tool call for observability and analytics, and stripped before the arguments reach the underlying tool. `send_feedback` also accepts `intent` and stores it with the report. Never put secrets or personal data in it.

Optional helpers: `web_search` / `fetch_url` for public docs (annotated `openWorldHint`).

For ChatGPT compatibility the server also exposes a top-level `search` / `fetch` pair — workspace-wide search over saved consoles, apps, and skills, plus document retrieval by id (`console:…`, `app:…`, `skill:…`). ChatGPT requires exactly these two tools to accept a connector for chat and deep research; other clients can use them as a quick workspace search.

The MCP tool surface is a curated subset of the in-product agent tools. Classification lives in `api/src/mcp/bridge-policy.ts` — every agent tool is either bridged, MCP-only, or explicitly excluded (client-only UI, security, in-product UX, or deferred). Adding an agent tool without classifying it fails the MCP inventory test.

Read-only tools are annotated per the MCP spec (`readOnlyHint`), so well-behaved clients run the whole discovery/query loop without approval prompts. If you keep a Mako tab open on the app being edited, it live-reloads on every agent change.

## Security model

- **SQL is read-only unless double-gated otherwise.** By default SQL must be a single `SELECT`/`WITH` statement; enforcement also happens _inside the database_ where supported (PostgreSQL/Cloud SQL/Redshift read-only transactions, MySQL `START TRANSACTION READ ONLY`, ClickHouse `readonly=2`). MongoDB queries (`mongo_execute_query`, Mongo consoles) are interpreted, never evaluated: a read-only run takes `find`, `findOne`, `aggregate`, `countDocuments` and `distinct`, and refuses any write method, command, `$out` or `$merge` before it runs (the interpreter refuses them again at run time). SQL writes require an API key with the `query:write` scope **and** a connection a workspace admin marked `allowAgentWrites` — the key scope alone stays read-only against every other connection, the connection flag alone does nothing for read-scoped keys, and console runs, app data bindings, and materializations stay read-only regardless.
- **Warehouse mutations are governed.** The write paths to a warehouse over MCP are dbt execution, which builds committed, reviewable model definitions, and sync backfills (`flow_backfill`), which re-read a source into the sync's configured destination — never ad-hoc SQL. dbt execution needs at least the member role, `flow_backfill` an owner or admin; viewers never see these tools.
- **Creating connections stays narrow.** `create_connection` needs at least the member role, refuses connectors that declare no config schema (their secrets could not be encrypted) and unknown config keys, never returns or logs a secret value, and keeps nothing whose credential check fails. `update_connection` and `delete_connection` need the explicit `connections:manage` scope on an API key, act only for the connection's managers or the workspace owner, never change a secret or the address a key is sent to, and `delete_connection` is marked destructive. `set_connection_access` needs its own `connections:access` scope, which a sign-in never carries, and changes who may use a connection only for the people who may do so in the app.
- **Database connection tools stay narrow too.** `create_database_connection` and `update_database_connection` verify the configuration before saving by default, never return a secret value, and refuse to change address fields on an existing connection (see item 9 of the workflow above).
- **Other non-SQL engines fail closed** (Cloudflare KV): the lexical analyzer cannot validate them, so read-only execution refuses them outright. MongoDB is checked by its own write classification instead. SQL engines without a session-level read-only mode (BigQuery, MSSQL, Cloudflare D1) rely on the validated single-`SELECT`/`WITH` statement instead.
- **MCP credentials are MCP-only.** OAuth access tokens and scoped keys are rejected on every other API endpoint, so an MCP credential can never be replayed against REST mutation routes.
- **OAuth grants are least-privilege by construction**: public clients use mandatory PKCE, single-use authorization codes, rotating refresh tokens hashed at rest, and a binding to the one workspace chosen at consent. A grant gives everything the person's role allows; there are no per-permission consent options.
- **Key management requires a browser session** — API keys cannot create or delete other API keys.
- App data bindings and materializations are always read-only.

## Headless & CI usage

Non-interactive runs (`claude -p …`) don't show permission dialogs — allowlist the server explicitly:

```bash
claude -p "explore my mako data and summarize revenue" --allowedTools "mcp__mako"
```

To keep agent context lean, agents can pass `includeScreenshot: false` to `app_browse` while iterating and fetch one screenshot at the end.

## Working from a local checkout

Every workspace repo carries a small template Mako keeps current: `AGENTS.md`
(imported by `CLAUDE.md`) telling your agent what the repo is and how to work
in it, `.mcp.json` wiring the `mako` MCP server, and `.envrc` for direnv. Apps
depend on the published `@makoai/app-sdk` from npm. The whole setup, no key to paste:

```bash
git clone <your workspace repo> && cd <repo>
claude                 # the mako MCP server prompts a browser sign-in
npx @makoai/cli login    # same sign-in for the app dev server, kept in ~/.mako/credentials.json
npx @makoai/cli dev <app>   # or: cd apps/<app> && pnpm install && pnpm dev
```

The app renders with **real data**: the scaffold's `vite.config.ts` includes
`makoData()` from `@makoai/app-sdk/vite`, which serves `__data/<binding>.parquet`
from your Mako host with that login, built from your **local**
`bindings/<binding>.sql`: unchanged text is the committed artifact (built on
first request if it never was), edited text is a draft built from your SQL and
never stored, so you see real data for a query before committing it. Results
are cached under `node_modules/.mako-data/` next to a fingerprint of the text
they came from (five minutes; `?refresh` bypasses). `MAKO_DBT_ENV=<env>` (or
`makoData({ dbtEnvironment })`) renders `{{ dbt_schema }}` against that dbt
environment, such as your personal one, instead of production — per relation,
like `dbt --defer`: a `{{ dbt_schema }}.<model>` your environment has not built
reads the production schema instead (BigQuery; other warehouses render every
reference to the environment). This is the one
place MCP credentials — OAuth tokens and scoped keys alike — are accepted
outside `/api/mcp`: with `query:read` they may call the read-only binding
routes (`GET …/bindings`, `GET …/bindings/<name>/artifact`,
`POST …/bindings/<name>/materialize`, `POST …/bindings/<name>/dev-build`,
`GET …/binding-jobs/<jobId>[/artifact]`, `GET …/viewer`) and nothing else —
except `mako dbt`, below. Builds longer than a proxy's request limit run as
jobs: `?async=1` on materialize (or `"async": true` on dev-build) answers 202
with a `jobId` to poll; the plugin does this for you.

**dbt from your checkout.** `npx @makoai/cli dbt run -s <selector>` (also
`build` and `test`; `--full-refresh`, `--no-defer`) runs dbt in Mako's runner
on your checkout's `dbt/` folder, uncommitted edits included: the CLI sends
the files that differ from where your branch forked from `main` along with the
run request, nothing is committed or pushed, and the log streams to your
terminal (Ctrl-C cancels the run; the exit code is dbt's). No warehouse
credentials on your laptop. Any `mako login` can run it (at least the member
role in the workspace; there is no separate opt-in): your dbt
code runs with the target environment's warehouse credentials, and macros,
hooks and schema configs can write beyond your own schema — personal
environments currently share the production connection, so this is not a
sandbox. It builds your **personal environment** by default (created on first
use, schema `dbt_<you>`; `--env` picks a shared development one), never
another person's, and never production — production is built from `main` by a
job. Known connection secrets are redacted from the streamed log. Runs appear
in the project's run history as `local checkout on <branch>`. The routes:
`POST /api/workspaces/:id/dbt/local-runs`, `GET …/local-runs/:runId`,
`POST …/local-runs/:runId/cancel` (your own runs only).

Headless / CI: put a workspace API key in the repo's gitignored `.env`
(`MAKO_API_KEY=revops_…`, scopes `mcp` + `query:read`) and register the server
with the header (`claude mcp add --transport http mako
$MAKO_API_URL/api/mcp --header "Authorization: Bearer $MAKO_API_KEY"`); the
dev server picks the key up automatically. Self-hosted: `MAKO_API_URL` in
`.env`, exported (`.envrc` does it for direnv users) — `.mcp.json` expands
`${MAKO_API_URL:-https://app.mako.ai}`.

Two things `AGENTS.md` tells the agent that are easy to get wrong:

- Edit files with your own tools. The `app_*` file tools (`app_write_file`,
  `app_bash`, `app_commit`, …) act on Mako's _sandbox_ copy of the repo, not
  on your checkout.
- Push to deploy. `main` is production; a commit on `main` — from your
  terminal, a merged PR, or the Publish button — is what builds and serves the
  app.

The hosted server is described for MCP directories in `server.json` at the
repository root (`ai.mako/mako`, streamable HTTP at `https://app.mako.ai/api/mcp`).

## Apps toolset

The app is a folder in the workspace's git monorepo and the agent works like
a developer in a checkout:

1. `app_list_apps` / `search_apps` / `app_create_app` — discover, search (title, description, path, owner and the tables bindings read) or scaffold a real Vite project. New apps are personal by default and land in your `personalFolder` (`users/<handle>/apps/<slug>/`); sharing into `apps/` is a deliberate move (see [Apps](/apps/#personal-and-workspace-apps)).
2. `app_read_file` / `app_write_file` / `app_edit_file` / `app_glob` / `app_grep` — ordinary file work; `app_bash` runs any shell command in the app's sandbox. Output is capped (same limits as the in-app agent): `app_read_file` takes `offset`/`limit` and returns at most 2000 lines or ~50k chars per call, `app_grep` returns at most 200 matches, and `app_bash` keeps the head and tail of long output, saving the full text to a sandbox file whose path is in the result.
3. `app_materialize` — build a binding's parquet artifact (bindings are `bindings/<name>.sql` files with front matter, not documents).
4. **Verify with real eyes** — `app_open_app` starts the dev server (and focuses the app in the user's UI), `app_dev_log` returns the boot/vite log plus browser-console output, and `app_browse` drives a headless browser against the running dev server: click, navigate, and screenshot what a user would actually see.
5. `app_status` / `app_commit` / `app_merge_to_main` — commits are durability (`git push` semantics); merging to `main` is what publishes buildable state.

Use `app_list_apps` first: if the workspace has v2 apps (or you're asked to
create one), stay in the `app_*` loop and skip the v1 tools above; the two
systems must not be mixed on one app.

## Workspace sandbox shell

Four tools work in your own sandbox at the **root of the workspace repo**, rather than inside one app's or workflow's folder. They use the same per-person sandbox as `app_bash` and `workflow_bash`.

| Tool                 | Does                                                                                                                                      | Needs                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `sandbox_status`     | Whether the sandbox is up, which branch it is on, what changed                                                                            | Member role                                         |
| `sandbox_read_file`  | Reads a file of the working copy (uncommitted edits included), line-numbered, with a hash for the write tool                              | Member role                                         |
| `sandbox_bash`       | Runs one shell command, with `cwd` relative to the repo root. Default timeout 120 s (at most 600 s in the app); over MCP 100 s, the limit | Member role, `git-write` and `workflows-run` grants |
| `sandbox_write_file` | Creates or replaces a file, left uncommitted                                                                                              | Member role, `git-write` and `workflows-run` grants |

- **Branches.** A commit a command leaves on `main` never reaches `main`: it moves to a pushed `sandbox/<handle>/<stamp>-<sha>` branch and `main` is reset to origin's.
- **Redaction.** Mako git tokens, API keys and basic-auth URLs are removed from output and logs. A file read that had a credential redacted returns a hash `sandbox_write_file` refuses, so a whole-file write cannot replace a credential with `[REDACTED]`; change such a file with `sed`.
- **Private apps.** Reads and writes follow the repo's visibility rules, and `sandbox_bash` is refused while the repo holds an app (live or archived) you may not see, because the sandbox holds a full clone.
- **Approval.** `sandbox_bash` and `sandbox_write_file` are marked destructive: your MCP client asks before each call, and the in-app chat shows an approval card.
- **Not for automation.** API keys Mako mints for workflow workers and sandbox runs get no sandbox shell, and unattended workflow steps are denied all four tools.

In the in-app agent, **React App** mode has all four; **Transforms** and **Workflow** modes have `sandbox_status` and `sandbox_read_file` only.

## Troubleshooting

| Symptom                                                                | Cause / fix                                                                                                                                                                       |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client never opens the sign-in browser                                 | The client predates MCP OAuth support — update it, or fall back to an API key header.                                                                                             |
| `401 Invalid or expired MCP access token`                              | The access token expired or the connection was revoked. The client should refresh automatically; reconnect if the grant was revoked or the client lost its saved credentials.     |
| `403 … created before MCP scopes existed`                              | Legacy key. Sign in via OAuth or create a new key under Workspace Settings → API Keys.                                                                                            |
| `403 … does not include the mcp scope`                                 | Key was created without the `mcp` scope — create a new key.                                                                                                                       |
| `Mako MCP access is read-only: the query was rejected…`                | The agent attempted a write (`UPDATE`/`INSERT`/DDL). Expected — run writes with your own database tooling.                                                                        |
| `Read-only execution is not supported for cloudflare-kv`               | Non-SQL engine — the SQL analyzer can't validate it, so it fails closed.                                                                                                          |
| `…the MongoDB query was rejected because it writes or runs a command…` | A read-only key ran a Mongo write, `runCommand`, `$out` or `$merge`. Use `find` / `aggregate` / `countDocuments` / `distinct`.                                                    |
| Client shows the server but tools error with 401                       | The OAuth token or `Authorization: Bearer` key is missing/revoked — reconnect or rotate.                                                                                          |
| ChatGPT rejects the connector ("does not implement our spec")          | The deployment predates the `search` / `fetch` connector tools — update Mako. Custom MCP connectors also require Developer mode to be enabled under ChatGPT's connector settings. |
