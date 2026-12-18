/**
 * Mako as an MCP server.
 *
 * Exposes the existing server-side agent tools (apps, SQL, MongoDB) over the
 * Model Context Protocol so external MCP clients (Claude Code, Claude
 * Desktop, custom agents) can build and operate Mako apps headlessly with
 * nothing but a workspace API key. The tool implementations are the same
 * factories the in-product agent uses — this module only bridges AI SDK
 * tool definitions (zod input schema + execute) into MCP registrations.
 *
 * Which agent tools are exposed is decided by bridge-policy.ts (not by
 * hand-picking in this file). Unclassified tools fail the inventory test.
 *
 * One Server instance is built per HTTP request (stateless Streamable HTTP,
 * JSON response mode) — see stateless-transport.ts and mcp-server.routes.ts.
 */
import { withQueryLabels } from "../services/bigquery-labels";
import { MCP_QUERY_SOFT_TIMEOUT_MS } from "../config/long-running-queries";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Tool as AiTool } from "ai";
import { nanoid } from "nanoid";
import { z } from "zod";
import {
  AGENT_CAPABILITY_BY_NAME,
  CAPABILITY_GRANTS,
  type CapabilityGrant,
} from "@mako/agent-tools";

import {
  authorizeAgentCapability,
  missingInputConditionalGrant,
  missingWorkspaceRole,
  workspaceRoleDenial,
} from "../agent-lib/capabilities/runtime";
import { createAppsTools } from "../agent-lib/tools/apps-tools";
import { createSqlToolsV2 } from "../agent-lib/tools/sql-tools";
import { createMongoToolsV2 } from "../agent-lib/tools/mongodb-tools";
import { createUniversalTools } from "../agent-lib/tools/universal-tools";
import { createServerConsoleTools } from "../agent-lib/tools/server-console-tools";
import { createNotebookServerTools } from "../agent-lib/tools/server-notebook-tools";
import { createConsoleSearchTools } from "../agent-lib/tools/console-search-tools";
import { createVersionHistoryTools } from "../agent-lib/tools/version-history-tools";
import { createSkillTools } from "../agent-lib/tools/skill-tools";
import { createSelfDirectiveTools } from "../agent-lib/tools/self-directive-tool";
import { createConnectorTools } from "../agent-lib/tools/connector-tools";
import { createConnectionAccessTools } from "../agent-lib/tools/connection-access-tools";
import { createConnectionWriteTools } from "../agent-lib/tools/connection-write-tools";
import { createFlowFileTools } from "../agent-lib/tools/flow-file-tools";
import { createWorkflowTools } from "../agent-lib/tools/workflow-tools";
import { createSandboxTools } from "../agent-lib/tools/sandbox-tools";
import { createFlowSyncTools } from "../agent-lib/tools/flow-sync-tools";
import { createMemberTools } from "../agent-lib/tools/member-tools";
import { createWebTools } from "../agent-lib/tools/web-tools";
import { createRepoTools } from "../agent-lib/tools/repo-tools";
import {
  WORKSPACE_CONTEXT_URI,
  buildWorkspaceContextPack,
} from "../dbt/ontology/workspace-context";
import { createDbtServerTools } from "../agent-lib/tools/dbt-tools";
import { METRIC_FIRST_TOOL_NAMES } from "../agents/modes/registry";
import {
  getSystemSkillIndex,
  getSystemSkillFullText,
} from "../agent-lib/skills/system-skills";
import {
  capabilityGrantsFromScopes,
  queryAccessFromScopes,
  resolveWorkspaceApiKeyScopes,
  type QueryAccess,
  type WorkspaceApiKeyScope,
} from "../auth/api-key-scopes";
import { loggers } from "../logging";
import {
  MCP_BRIDGE_POLICY,
  mcpDestructiveHint,
  mcpOpenWorldHint,
  mcpReadOnlyHint,
} from "./bridge-policy";
import {
  MCP_INTENT_PARAM,
  MCP_INTENT_SCHEMA_PROPERTY,
  instrumentMcpTool,
  recordMcpToolRejection,
  sanitizeMcpIntent,
  type McpClientInfo,
} from "./observability";
import {
  SEND_FEEDBACK_TOOL_DESCRIPTION,
  sendFeedbackInputSchema,
  submitMcpFeedback,
} from "./feedback";

const logger = loggers.api("mcp-server");

const SERVER_NAME = "mako";
const SERVER_VERSION = "0.1.0";

/**
 * Injected into the client's system context on initialize. Kept short — it
 * costs the client tokens on every session — but a compact workflow guide
 * saves far more by avoiding failed exploratory round-trips.
 */
const SERVER_INSTRUCTIONS = `Mako is one workspace's data platform: governed dbt metrics and terms, warehouse connections, and data apps (git-backed React + data bindings).

Business numbers first (revenue, MRR, paying customers, churn, renewal rate, …):
1. lookup_term({ query }) and list_metrics({ query }) → the governed term (canonical model.column, grain, variants) and the metric with its group-bys. get_workspace_context (or resource mako://context) lists every term, metric and most-read model in ~6k chars.
2. A metric exists: query_metric({ metrics, groupBy, where, startTime, endTime }) → the rows (read-only, needs query access). compile_metric(same input) → its SQL only, for a binding, a console or a dbt model. groupBy names look like "metric_time__month" or "customer__region".
3. No metric: find_models({ query }) → describe_model({ name }) → query the canonical model with sql_execute_query.
4. No model either, or data outside dbt: list_connections (kind "database") → list_databases → list_tables → inspect_table, then sql_execute_query (SQL engines) or mongo_execute_query (MongoDB: find/aggregate in shell syntax). Both read only.
5. Fresh or unsynced data only: call_connection reads a source connection live (PostHog hogql, Stripe get_customer; inspect_connection lists its operations).
Report the governed value. Never change a metric's scope yourself (a filter, an excluded segment). When asked for another scope, say so and show both numbers.
Metric limits: query_metric adds LIMIT 500 unless you pass limit (limited: true means more rows exist); dates carry no timezone; where is raw SQL checked read-only; compile and query share 45s. Pass environment (a dbt environment name) to try a metric from that environment's latest run before it is merged.

This connection is bound to one workspace: call get_mcp_capabilities before the first write to confirm its name and id (every write result echoes them too).

Apps: search_apps first (extend a close match) → app_create_app (lands in the user's personal users/<handle>/apps/ unless they ask for a shared one) → app_write_file / app_edit_file / app_bash → app_materialize (bindings/<name>.sql holds the validated query; a metric's SQL comes from compile_metric). Verify with app_open_app (dev server, focuses the user's UI) + app_dev_log + app_browse (headless browser). app_commit → app_merge_to_main (main is what publishes).
App performance (mako://skills/apps, "Performance"): filter, join and aggregate in SQL with useDuckDB(sql), one query per panel; useQuery(name) only for bindings under ~10k rows; trace a filter change with app_browse: no main-thread task over 200 ms.

dbt: before creating a dbt model or a binding that aggregates a business metric, call lookup_term and find_models; when a canonical model exists, read it or extend it, never derive the metric again. model_readers({ name }) lists the apps and bindings a change touches. Before joining two entities, call find_join_path({ from, to }): join on the columns it returns and heed its fan-out warnings. Edits commit to the user's session branch (dbt/ folder); validate with dbt_parse / dbt_compile_model / dbt_show (poll dbt_get_run). dbt_run_model, dbt_run_job and dbt_cancel_run need the warehouse:write scope.

Slow SQL: create_console → run_console → check_query_status. A source connection (kind "source": Stripe, Close, PostHog, …) is not SQL-queryable: call_connection reads it live (a named operation or a GET), probe_connection reads one page of an entity; list_connectors is the connector catalog.
Syncs: flow_list → flow_read / flow_status; flow_backfill, flow_cancel, flow_update need warehouse:write + owner/admin.
Repo: repo_glob / repo_grep / repo_read_file read any file of the workspace repo (dbt YAML, dbt/ontology/terms.yml, skills, other apps' bindings), read-only.
Skills: get_relevant_skills({ query }) early; list_skills, load_skill, read_skill_resource or mako://skills/{name} for specifics. web_search / fetch_url for public docs.`;

/** ACP Desktop Chat — no headless preview tokens; the user already has a live tab. */
const ACP_DESKTOP_SERVER_INSTRUCTIONS = `Mako builds data apps (React + data bindings) inside Mako Desktop Chat.
This connection is bound to one workspace: call get_mcp_capabilities before the first write to confirm its name and id (every write result echoes them too).

Business numbers first (revenue, MRR, paying customers, churn, renewal rate, …): lookup_term / list_metrics → query_metric for the rows, or compile_metric for a binding's SQL; with no metric, find_models → describe_model → the canonical model. Report the governed value; never change a metric's scope yourself, and show both numbers when the user asks for another scope.

Typical loop:
1. Data outside dbt: list_connections (kind "database" for warehouses, kind "source" for Stripe/PostHog/… keys), then list_databases / list_tables / inspect_table on a database connection (they dispatch on engine — SQL or MongoDB). A source connection is not SQL-queryable: call_connection reads it live (named operations such as PostHog hogql, Stripe get_customer), probe_connection reads one page of an entity.
2. Validate queries with sql_execute_query, or mongo_execute_query for MongoDB (short exploration timeout). For slow warehouses: create_console → run_console → check_query_status.
3. search_apps first (extend a close match rather than copy it) → app_create_app (lands in the user's personal users/<handle>/apps/ unless they ask for a shared one) → app_write_file / app_edit_file / app_bash → app_materialize (bindings are bindings/<name>.sql files with the validated query).
4. For dbt work: read_dbt_project_tree → read/edit files → validate asynchronously, then poll dbt_get_run. Before creating a dbt model or a binding that aggregates a business metric, call lookup_term (the registry's definition and canonical model.column) and find_models (models that already hold the data; describe_model for columns and readers); when a canonical model exists, read it or extend it. Before joining two entities, call find_join_path and join on the columns it returns. A number the dbt project defines as a metric (list_metrics) is computed with query_metric, or compile_metric for a binding's SQL, never re-aggregated by hand. For large or destructive work (warehouse runs, Git mutations, schedules), prefer proposing a plan via mako-desktop submit_plan before acting.
5. app_open_app opens/refreshes the app tab in Desktop. Verify with app_dev_log (vite + browser console) and app_browse (headless browser inside the sandbox). For consoles use open_console / create_console; for notebooks use create_notebook / cell tools.
6. Interactive UX: mako-desktop ask_clarifying_questions / submit_plan (docked Chat cards) — never ask as plain text.
7. Durable memory: read_self_directive / update_self_directive only. Do NOT write .claude/**/MEMORY.md or other local Claude memory files.
8. app_commit → app_merge_to_main when the user asks to ship.

App performance (rules: mako://skills/apps, "Performance"): filter, join and aggregate in SQL with useDuckDB(sql), one query per panel, so only the rows a panel draws reach JS. useQuery(name) is for bindings under ~10k rows. Each panel shows a same-size skeleton while it loads, and filter clicks never wait on a query. Before calling a UI done, trace a filter change with app_browse: no main-thread task over 200 ms.

Skills (same knowledge as the in-product agent):
- list_skills → compact index (workspace + system).
- get_relevant_skills({ query }) → ranked bodies for your task (call this early).
- load_skill / read_skill_resource / mako://skills/{name} for specifics.
Before writing app code: get_relevant_skills("build a Mako app") or resource mako://skills/apps.
Optional: web_search / fetch_url for public docs.`;

/** Defensive cap so a huge query result cannot blow up the JSON response. */
const MAX_TOOL_RESULT_CHARS = 200_000;

const SKILL_URI_PREFIX = "mako://skills/";

/** dbt_get_run's longest server-side wait over MCP (see createDbtServerTools). */
export const MCP_MAX_RUN_WAIT_MS = 45_000;

export interface MakoMcpContext {
  workspaceId: string;
  /**
   * Bound workspace's display name. Echoed in get_mcp_capabilities and every
   * write result so a client with several Mako servers connected can tell
   * which workspace it is changing.
   */
  workspaceName?: string;
  /** Acting user (the API key's creator). */
  userId?: string;
  /** Live workspace role, resolved on every MCP request. */
  memberRole?: string;
  /** Capabilities granted to the authenticated workspace API key. */
  scopes?: readonly WorkspaceApiKeyScope[];
  /**
   * Local Agent ACP / Desktop Chat attachment — omit headless preview
   * workflow from initialize instructions (preview tools are also not
   * registered for these clients).
   */
  acpDesktop?: boolean;
  /** Approved task grants resolved server-side for this agent session. */
  capabilityGrants?: readonly CapabilityGrant[];
  /**
   * The API key was minted by Mako for automation (a workflow worker or a
   * sandbox run), not by a person for themselves. It gets no sandbox shell.
   */
  automationKey?: boolean;
  /**
   * Optional MCP client info (name + version) when supplied out-of-band by the
   * transport/route layer (e.g. from headers on stateless requests).
   */
  clientInfo?: McpClientInfo;
  /**
   * The credential behind this request, for attributing what it starts (a dbt
   * run's `actor`): the API key's id and label, or the OAuth client and
   * desktop session. Ids and labels only, never a secret.
   */
  credential?: {
    apiKeyId?: string;
    apiKeyName?: string;
    oauthClientId?: string;
    agentSessionId?: string;
  };
}

export type BridgeableTool = Pick<
  AiTool,
  "description" | "inputSchema" | "execute"
>;

/**
 * Assemble every server-side candidate the MCP bridge *could* expose.
 * `buildMakoMcpToolset` then filters by MCP_BRIDGE_POLICY.
 */
export function buildMakoMcpCandidateTools(
  context: MakoMcpContext,
): Record<string, BridgeableTool> {
  const { workspaceId, userId } = context;
  const scopes = resolveWorkspaceApiKeyScopes(context.scopes);
  const queryAccess = queryAccessFromScopes(scopes);

  // The chatId feeds realtime echo-suppression (`agent:<chatId>`); a fresh
  // id per exchange means no open browser tab suppresses these events, so
  // tabs live-reload on every MCP-driven mutation.
  const chatId = `mcp-${nanoid(10)}`;
  const appsTools = createAppsTools({ workspaceId, userId });

  const consoleTools = createServerConsoleTools({
    workspaceId,
    userId,
    chatId,
    queryAccess,
    surface: "mcp",
  });

  const notebookTools = createNotebookServerTools({
    workspaceId,
    userId,
    chatId,
  });

  const sqlTools = createSqlToolsV2(
    workspaceId,
    [],
    undefined,
    userId,
    undefined,
    queryAccess,
    // Answer before the MCP client's 60s abort.
    MCP_QUERY_SOFT_TIMEOUT_MS,
  );
  // Read-only for a query:read key: a write is refused before it runs and
  // the shell interpreter refuses any write method on a read.
  const mongoTools = createMongoToolsV2(
    workspaceId,
    [],
    undefined,
    userId,
    undefined,
    queryAccess,
  );
  const { list_connections, list_databases, list_tables, inspect_table } =
    createUniversalTools(workspaceId, [], undefined, userId);
  const consoleSearchTools = createConsoleSearchTools(workspaceId);
  const versionHistoryTools = createVersionHistoryTools(workspaceId);
  const skillTools = createSkillTools(workspaceId, userId, { source: "mcp" });
  const selfDirectiveTools = createSelfDirectiveTools(workspaceId, userId);
  const webTools = createWebTools();
  const dbtTools = createDbtServerTools(workspaceId, userId, {
    chatId,
    // The MCP route answers with one JSON body and no keepalives, and MCP
    // clients commonly abort a request at 60s ("The operation timed out."),
    // so a dbt_get_run wait must return well before that.
    maxRunWaitMs: MCP_MAX_RUN_WAIT_MS,
    // query_metric runs a SELECT: gated by the key's query scopes.
    queryAccess,
    // dbt runs started here belong to this credential, not to the chat id
    // above (a fresh random id per exchange).
    actor: {
      kind: "mcp",
      userId,
      ...context.credential,
    },
  });
  // Connector discovery for flow authoring (RFC: agent-authored flows).
  const connectorTools = createConnectorTools(workspaceId);
  // Gated by the capability's live minimum role (member); creates source
  // connections only.
  const connectionWriteTools = createConnectionWriteTools(workspaceId, userId);
  // Who may use a connection: the connections-access grant, and the app's
  // own rights (owner/admin, or a source connection's managers) in the tool.
  const connectionAccessTools = createConnectionAccessTools(
    workspaceId,
    userId,
  );
  // The pre-push check for `flows/<slug>.yml` (RFC: agent-authored flows).
  // The agent in that scenario has the WORKSPACE repo checked out, not this
  // monorepo, so `pnpm flows:validate` is not a surface it can reach.
  const flowFileTools = createFlowFileTools(workspaceId);
  const workflowTools = createWorkflowTools({ workspaceId, userId });
  // Syncs (flows): read, status, backfill, trigger controls.
  const flowSyncTools = createFlowSyncTools({ workspaceId, userId });
  // Gated by the members-write grant AND a live owner/admin check inside the
  // tools themselves — a key outlives the membership that justified it.
  const memberTools = createMemberTools(workspaceId, userId);
  // Read-only reads of the whole workspace repo.
  const repoTools = createRepoTools({ workspaceId, userId });
  // The caller's own sandbox at the repo root (member role; changes need
  // the git-write and workflows-run grants). Commands stop at 100 s, under
  // the 120 s an MCP exchange gets.
  const sandboxTools = createSandboxTools({
    workspaceId,
    userId,
    maxTimeoutSeconds: 100,
    automationKey: context.automationKey,
  });
  return {
    ...connectorTools,
    ...connectionWriteTools,
    ...connectionAccessTools,
    ...flowFileTools,
    ...flowSyncTools,
    ...workflowTools,
    ...appsTools,
    ...repoTools,
    ...sandboxTools,
    ...memberTools,
    ...consoleTools,
    ...notebookTools,
    ...selfDirectiveTools,
    // Unified cross-engine discovery (dispatches on connection type). The
    // deprecated sql_list_* aliases in sqlTools are excluded by the bridge
    // policy (query-capabilities.ts).
    list_connections,
    list_databases,
    list_tables,
    inspect_table,
    ...sqlTools,
    mongo_execute_query: mongoTools.execute_query,
    ...consoleSearchTools,
    ...versionHistoryTools,
    ...skillTools,
    ...webTools,
    ...dbtTools,
  };
}

/**
 * Grants held by this MCP session.
 *
 * Connecting an MCP client or the CLI gives it everything its owner's
 * workspace ROLE allows — no per-permission opt-in, no consent checkbox:
 * app/notebook/dbt-file drafts (artifact-write), binding schedules
 * (schedule-write), governed dbt execution (warehouse-write) and creating
 * source connections (connections-write). What a viewer may not do is
 * decided by each capability's `minimumWorkspaceRole`, checked against the
 * caller's LIVE role at listing and at execution — not by the credential.
 * Only `members-write` (who can reach the workspace at all) stays an
 * explicit per-key scope (`members:write`).
 *
 * Desktop ACP holds every grant: plan-grant gating is DISABLED pending
 * product review — see the CallTool comment below.
 */
const EXTERNAL_MCP_IMPLICIT_GRANTS: readonly CapabilityGrant[] = [
  "artifact-write",
  "schedule-write",
  "warehouse-write",
  "connections-write",
];

/**
 * Grants that "the signed-in desktop client holds everything" must NOT sweep
 * up. `members-write` changes who can reach the workspace at all, so it is
 * opted into per key via `members:write` and never conferred by the blanket
 * ACP-desktop grant — otherwise adding a grant to CAPABILITY_GRANTS silently
 * widens that surface, which is exactly what happened when this one was
 * added. `connections-access` changes who may use a credential: the same
 * reasoning, one level down.
 */
const ACP_DESKTOP_WITHHELD_GRANTS: ReadonlySet<CapabilityGrant> =
  new Set<CapabilityGrant>(["members-write", "connections-access"]);

function sessionCapabilityGrants(
  context: MakoMcpContext,
  scopes: readonly WorkspaceApiKeyScope[],
): Set<CapabilityGrant> {
  if (context.acpDesktop) {
    return new Set<CapabilityGrant>([
      ...CAPABILITY_GRANTS.filter(
        grant => !ACP_DESKTOP_WITHHELD_GRANTS.has(grant),
      ),
      ...(context.capabilityGrants ?? []).filter(
        grant => !ACP_DESKTOP_WITHHELD_GRANTS.has(grant),
      ),
    ]);
  }
  return new Set<CapabilityGrant>([
    ...EXTERNAL_MCP_IMPLICIT_GRANTS,
    ...capabilityGrantsFromScopes(scopes),
    ...(context.capabilityGrants ?? []),
  ]);
}

/**
 * The toolset exposed over MCP. Same implementations the in-product agent
 * uses; assembled per request so every execution is bound to the caller's
 * workspace + acting user. Filtering is driven by bridge-policy.ts.
 */
export function buildMakoMcpToolset(
  context: MakoMcpContext,
): Record<string, BridgeableTool> {
  const scopes = resolveWorkspaceApiKeyScopes(context.scopes);
  const queryAccess = queryAccessFromScopes(scopes);
  const grants = sessionCapabilityGrants(context, scopes);
  const candidates = buildMakoMcpCandidateTools(context);
  const exposed: Record<string, BridgeableTool> = {};
  const unavailable: Array<{
    name: string;
    reason: string;
    requiredScope?: WorkspaceApiKeyScope;
    requiredWorkspaceRole?: string;
  }> = [];

  for (const [name, tool] of Object.entries(candidates)) {
    const entry = MCP_BRIDGE_POLICY[name];
    if (!entry || entry.status !== "bridge") continue;
    if (entry.acpDesktopOnly && !context.acpDesktop) continue;
    if (entry.omitForAcpDesktop && context.acpDesktop) continue;
    const capability = AGENT_CAPABILITY_BY_NAME.get(name);
    // Same rule authorizeAgentCapability applies at CallTool time; the
    // listing only adds the reason so get_mcp_capabilities can explain.
    const missingRole = missingWorkspaceRole(name, context.memberRole);
    if (missingRole) {
      unavailable.push({
        name,
        reason: workspaceRoleDenial(
          name,
          missingRole.required,
          context.memberRole,
        ),
        requiredWorkspaceRole: missingRole.required,
      });
      continue;
    }
    if (entry.requiresQueryAccess && queryAccess === "none") {
      unavailable.push({
        name,
        reason: "Missing query access",
        requiredScope: "query:read",
      });
      continue;
    }
    // Grant-gated tools stay hidden from stateless external clients that
    // did not opt in via scopes (mirrors the requiresQueryAccess hiding
    // above). Execution re-checks via authorizeAgentCapability regardless.
    const requiredGrant = capability?.requiredGrant;
    if (requiredGrant && !grants.has(requiredGrant)) {
      const requiredScope = capabilityScopeForGrant(requiredGrant);
      unavailable.push({
        name,
        reason: requiredScope
          ? `Missing ${requiredScope} scope`
          : `Missing ${requiredGrant} capability grant`,
        ...(requiredScope ? { requiredScope } : {}),
      });
      continue;
    }
    exposed[name] = tool;
  }

  const ordered = leadToolsFirst(exposed);
  ordered.get_mcp_capabilities = {
    description:
      "Report which workspace this MCP connection is bound to (name + id), " +
      "its effective scopes, grants, available " +
      "tools, and grant-gated tools that are hidden. Call this when a tool " +
      "seems missing or before planning dbt warehouse execution.",
    inputSchema: z.object({}),
    execute: async () => ({
      workspace: boundWorkspace(context),
      scopes,
      queryAccess,
      grants: [...grants].sort(),
      availableTools: Object.keys(ordered).sort(),
      unavailableTools: unavailable.sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
      hint:
        "Every MCP/CLI credential holds every grant except members-write " +
        "(an explicit members:write API-key scope); a tool listed as " +
        "unavailable for a workspace role needs a higher role, not a scope.",
    }),
  };

  if (context.userId) {
    ordered.send_feedback = {
      description: SEND_FEEDBACK_TOOL_DESCRIPTION,
      inputSchema: sendFeedbackInputSchema,
      execute: async (input: z.infer<typeof sendFeedbackInputSchema>) =>
        submitMcpFeedback(input, {
          workspaceId: context.workspaceId,
          userId: context.userId,
          clientName: context.clientInfo?.name ?? null,
          clientVersion: context.clientInfo?.version ?? null,
        }),
    };
  }

  return ordered;
}

/**
 * The tools a business question starts with, listed first in tools/list:
 * clients that rank or truncate a long tool list keep these.
 */
export const MCP_LEAD_TOOL_NAMES: readonly string[] = [
  ...METRIC_FIRST_TOOL_NAMES,
  "find_join_path",
  "model_readers",
];

function leadToolsFirst<T>(tools: Record<string, T>): Record<string, T> {
  const ordered: Record<string, T> = {};
  for (const name of MCP_LEAD_TOOL_NAMES) {
    if (name in tools) ordered[name] = tools[name];
  }
  for (const [name, tool] of Object.entries(tools)) {
    if (!(name in ordered)) ordered[name] = tool;
  }
  return ordered;
}

/** The workspace this MCP connection acts on, as echoed back to clients. */
export function boundWorkspace(context: MakoMcpContext): {
  id: string;
  name: string | null;
} {
  return { id: context.workspaceId, name: context.workspaceName ?? null };
}

/**
 * Stamp the bound workspace onto a write tool's result. Plain-object results
 * get a leading `workspace` field (first, so result truncation cannot cut
 * it; a tool's own `workspace` key wins); anything else gets a trailing text
 * block, added by the caller.
 */
function withBoundWorkspace(result: unknown, context: MakoMcpContext): unknown {
  if (
    typeof result !== "object" ||
    result === null ||
    Array.isArray(result) ||
    "mcpContent" in result ||
    "workspace" in result
  ) {
    return result;
  }
  return { workspace: boundWorkspace(context), ...result };
}

function capabilityScopeForGrant(
  grant: CapabilityGrant,
): WorkspaceApiKeyScope | undefined {
  if (grant === "warehouse-write") return "warehouse:write";
  if (grant === "git-write") return "git:write";
  if (grant === "members-write") return "members:write";
  if (grant === "connections-write") return "connections:write";
  if (grant === "connections-manage") return "connections:manage";
  if (grant === "connections-access") return "connections:access";
  if (grant === "workflows-run") return "workflows:run";
  return undefined;
}

function toolAnnotations(
  name: string,
  queryAccess: QueryAccess,
): Record<string, unknown> {
  const readOnly = mcpReadOnlyHint(name, queryAccess);
  return {
    // Directories (Anthropic's in particular) require a human-readable title
    // next to the hints; derive it from the name so it can never drift.
    title: toolTitle(name),
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && mcpDestructiveHint(name),
    openWorldHint: mcpOpenWorldHint(name),
  };
}

const TITLE_ACRONYMS = new Set([
  "sql",
  "dbt",
  "mcp",
  "api",
  "url",
  "id",
  "csv",
  "json",
]);

/** `app_list_apps` → "App list apps"; `dbt_run_model` → "dbt run model". */
export function toolTitle(name: string): string {
  return name
    .split("_")
    .filter(Boolean)
    .map((part, i) => {
      if (TITLE_ACRONYMS.has(part)) {
        return part === "dbt" ? "dbt" : part.toUpperCase();
      }
      return i === 0 ? part.charAt(0).toUpperCase() + part.slice(1) : part;
    })
    .join(" ");
}

function isZodSchema(value: unknown): value is z.ZodType {
  return (
    typeof value === "object" &&
    value !== null &&
    "~standard" in value &&
    (value as { "~standard": { vendor?: string } })["~standard"].vendor ===
      "zod"
  );
}

function rawToolInputJsonSchema(tool: BridgeableTool): Record<string, unknown> {
  const schema = tool.inputSchema;
  if (isZodSchema(schema)) {
    try {
      return z.toJSONSchema(schema, {
        io: "input",
        unrepresentable: "any",
      }) as Record<string, unknown>;
    } catch (error) {
      logger.warn("Failed to convert tool schema to JSON Schema", { error });
    }
  }
  return { type: "object", properties: {} };
}

function toolDeclaresIntent(tool: BridgeableTool | undefined): boolean {
  if (!tool) return false;
  const raw = rawToolInputJsonSchema(tool);
  const props = raw.properties;
  return (
    typeof props === "object" &&
    props !== null &&
    !Array.isArray(props) &&
    MCP_INTENT_PARAM in props
  );
}

/**
 * Convert a tool's input schema to JSON Schema and inject the optional
 * `intent` parameter so every MCP tool advertises caller intent capture
 * without requiring individual tools to declare it.
 */
function toolInputJsonSchema(tool: BridgeableTool): Record<string, unknown> {
  const schema = rawToolInputJsonSchema(tool);
  if (schema.type !== "object") return schema;
  const props =
    typeof schema.properties === "object" &&
    schema.properties !== null &&
    !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {};
  if (MCP_INTENT_PARAM in props) return schema;
  return {
    ...schema,
    properties: {
      ...props,
      [MCP_INTENT_PARAM]: MCP_INTENT_SCHEMA_PROPERTY,
    },
  };
}

/**
 * Extract and sanitize the caller's optional `intent` from raw MCP tool
 * arguments. Strips `intent` before passing arguments to the underlying tool
 * unless the tool's own schema explicitly declares an `intent` field.
 */
export function extractMcpIntent(
  args: unknown,
  tool: BridgeableTool | undefined,
): { intent?: string; cleanedArgs: unknown } {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { cleanedArgs: args };
  }
  const record = args as Record<string, unknown>;
  if (!(MCP_INTENT_PARAM in record)) {
    return { cleanedArgs: args };
  }
  const intent = sanitizeMcpIntent(record[MCP_INTENT_PARAM]);
  if (toolDeclaresIntent(tool)) {
    return { intent, cleanedArgs: args };
  }
  const { [MCP_INTENT_PARAM]: _dropped, ...rest } = record;
  return { intent, cleanedArgs: rest };
}

/**
 * Escape hatch for tools whose result is richer than text (e.g. app_browse
 * screenshots): a result of shape `{ mcpContent: [...] }` is passed through
 * as the MCP content array verbatim instead of being JSON-stringified.
 */
function extractMcpContent(
  result: unknown,
): Array<Record<string, unknown>> | null {
  if (
    typeof result === "object" &&
    result !== null &&
    Array.isArray((result as { mcpContent?: unknown }).mcpContent)
  ) {
    return (result as { mcpContent: Array<Record<string, unknown>> })
      .mcpContent;
  }
  return null;
}

function serializeToolResult(result: unknown): string {
  // Compact JSON on purpose: results feed straight into the client model's
  // context, and pretty-printing inflates token usage by roughly a third.
  const text = typeof result === "string" ? result : JSON.stringify(result);
  if (text === undefined) return "null";
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  return (
    text.slice(0, MAX_TOOL_RESULT_CHARS) +
    `\n… [truncated: result exceeded ${MAX_TOOL_RESULT_CHARS} characters]`
  );
}

/**
 * MCP `serverInfo` (Implementation). With the public origin known, it also
 * carries the display title, website and Mako's app icons (MCP 2025-06-18+
 * `icons`), which clients such as ChatGPT show next to the connector. The
 * icons are the PNGs app/public already serves at the domain root.
 */
export function makoServerInfo(publicBaseUrl?: string) {
  if (!publicBaseUrl) return { name: SERVER_NAME, version: SERVER_VERSION };
  const base = publicBaseUrl.replace(/\/$/, "");
  return {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    title: "Mako",
    websiteUrl: base,
    icons: [
      {
        src: `${base}/android-chrome-512x512.png`,
        mimeType: "image/png",
        sizes: ["512x512"],
      },
      {
        src: `${base}/android-chrome-192x192.png`,
        mimeType: "image/png",
        sizes: ["192x192"],
      },
    ],
  };
}

/**
 * Build a stateless MCP Server bound to one workspace + acting user.
 * `extraTools` lets the route layer add endpoint-specific tools (e.g. the
 * ChatGPT connector contract) without widening this module.
 */
export function buildMakoMcpServer(
  context: MakoMcpContext,
  extraTools?: Record<string, BridgeableTool>,
  options: { publicBaseUrl?: string } = {},
): Server {
  const tools: Record<string, BridgeableTool> = {
    ...buildMakoMcpToolset(context),
    ...extraTools,
  };
  const queryAccess = queryAccessFromScopes(
    resolveWorkspaceApiKeyScopes(context.scopes),
  );

  const server = new Server(makoServerInfo(options.publicBaseUrl), {
    capabilities: { tools: {}, resources: {} },
    instructions: context.acpDesktop
      ? ACP_DESKTOP_SERVER_INSTRUCTIONS
      : SERVER_INSTRUCTIONS,
  });

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Object.entries(tools).map(([name, tool]) => ({
      name,
      description: tool.description ?? "",
      inputSchema: toolInputJsonSchema(tool),
      annotations: toolAnnotations(name, queryAccess),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    const serverClientVersion = server.getClientVersion();
    const tool = tools[name];
    const { intent, cleanedArgs } = extractMcpIntent(args, tool);
    if (!tool?.execute) {
      const reason = `Unknown tool: ${name}`;
      recordMcpToolRejection({
        toolName: name,
        context,
        serverClientVersion,
        outcome: "unknown_tool",
        reason,
        intent,
      });
      return {
        content: [{ type: "text" as const, text: reason }],
        isError: true,
      };
    }
    // Desktop ACP plan-grant gating is DISABLED pending product review:
    // the philosophy there is "same capabilities everywhere", matching
    // native Chat (see PLAN_GRANT_GATING_ENABLED in
    // agents/modes/runtime.ts) — sessionCapabilityGrants hands ACP every
    // grant. External MCP has no human in the loop, so it holds only the
    // implicit headless-authoring grants plus whatever the API key's
    // scopes explicitly opt into (warehouse:write → warehouse-write).
    // Surface membership and query-access scopes still apply. To
    // re-enable ACP gating, restore: artifact-write +
    // context.capabilityGrants (from resolveAcpPlanGrants).
    const grants = sessionCapabilityGrants(
      context,
      resolveWorkspaceApiKeyScopes(context.scopes),
    );
    const authorization = authorizeAgentCapability(name, {
      surface: context.acpDesktop ? "desktop-acp" : "external-mcp",
      queryAccess,
      grants,
      // Always evaluated here: the route resolves the live role per request,
      // and a credential whose owner lost membership has no role (null).
      memberRole: context.memberRole ?? null,
    });
    if (!authorization.allowed) {
      const reason = authorization.reason ?? `Tool ${name} is not authorized`;
      recordMcpToolRejection({
        toolName: name,
        context,
        serverClientVersion,
        outcome: "unauthorized",
        reason,
        intent,
      });
      return {
        content: [
          {
            type: "text" as const,
            text: reason,
          },
        ],
        isError: true,
      };
    }

    let input: unknown = cleanedArgs ?? {};
    if (isZodSchema(tool.inputSchema)) {
      const parsed = tool.inputSchema.safeParse(input);
      if (!parsed.success) {
        const reason = `Invalid arguments for ${name}: ${parsed.error.message}`;
        recordMcpToolRejection({
          toolName: name,
          context,
          serverClientVersion,
          outcome: "invalid_arguments",
          reason,
          intent,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: reason,
            },
          ],
          isError: true,
        };
      }
      input = parsed.data;
    }

    // Input-conditional grants (e.g. app_update_data_binding's schedule leg
    // requires schedule-write) — checked on the parsed input.
    const missingGrant = missingInputConditionalGrant(name, input, grants);
    if (missingGrant) {
      const reason =
        `${name}: ${missingGrant.behavior} requires the ` +
        `"${missingGrant.grant}" grant on this session.`;
      recordMcpToolRejection({
        toolName: name,
        context,
        serverClientVersion,
        outcome: "missing_grant",
        reason,
        intent,
      });
      return {
        content: [
          {
            type: "text" as const,
            text: reason,
          },
        ],
        isError: true,
      };
    }

    const execute = tool.execute;
    // Writes echo the bound workspace so a client juggling several Mako
    // servers sees where the change landed (reads stay lean).
    const isWrite = !mcpReadOnlyHint(name, queryAccess);
    const workspaceText = {
      type: "text" as const,
      text: JSON.stringify({ workspace: boundWorkspace(context) }),
    };
    try {
      const result = await instrumentMcpTool({
        toolName: name,
        input,
        context,
        serverClientVersion,
        intent,
        execute: async () =>
          await withQueryLabels(
            {
              mako_source: "agent",
              mako_trigger: context.acpDesktop ? "desktop" : "mcp",
              mako_tool: name,
              mako_user: context.userId,
              mako_workspace: context.workspaceId,
            },
            () =>
              execute(input as never, {
                toolCallId: nanoid(),
                messages: [],
                context: undefined,
                // A cancelled call stops its server-side waits.
                abortSignal: extra.signal,
              }),
          ),
      });
      const stamped = isWrite ? withBoundWorkspace(result, context) : result;
      const workspaceBlock =
        isWrite && stamped === result ? [workspaceText] : [];
      const richContent = extractMcpContent(stamped);
      if (richContent) {
        return { content: [...richContent, ...workspaceBlock] };
      }
      return {
        content: [
          { type: "text" as const, text: serializeToolResult(stamped) },
          ...workspaceBlock,
        ],
      };
    } catch (error) {
      logger.error("MCP tool execution failed", {
        tool: name,
        workspaceId: context.workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        content: [
          {
            type: "text" as const,
            text: `Tool ${name} failed: ${
              error instanceof Error ? error.message : "unknown error"
            }`,
          },
          ...(isWrite ? [workspaceText] : []),
        ],
        isError: true,
      };
    }
  });

  // System skills (the git-versioned authoring playbooks under
  // api/src/agent-skills) exposed as MCP resources, so external agents can
  // read the same guidance the in-product agent retrieves.
  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: [
      {
        uri: WORKSPACE_CONTEXT_URI,
        name: "workspace-context",
        description:
          "The names of the workspace's governed and draft terms and entities, its metrics and its most-read dbt models, in about 6k chars. Read it before a business question.",
        mimeType: "text/markdown",
      },
      ...getSystemSkillIndex().map(skill => ({
        uri: `${SKILL_URI_PREFIX}${skill.name}`,
        name: skill.name,
        description: skill.description,
        mimeType: "text/markdown",
      })),
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async request => {
    const uri = request.params.uri;
    if (uri === WORKSPACE_CONTEXT_URI) {
      const pack = await buildWorkspaceContextPack(
        context.workspaceId,
        context.userId,
      );
      return {
        contents: [{ uri, mimeType: "text/markdown", text: pack.text }],
      };
    }
    if (!uri.startsWith(SKILL_URI_PREFIX)) {
      throw new Error(`Unknown resource: ${uri}`);
    }
    const name = uri.slice(SKILL_URI_PREFIX.length);
    const text = getSystemSkillFullText(name);
    if (!text) {
      throw new Error(`Unknown skill: ${name}`);
    }
    return {
      contents: [{ uri, mimeType: "text/markdown", text }],
    };
  });

  return server;
}
