import {
  BaseConnector,
  ConnectionTestResult,
  FetchOptions,
  ResumableFetchOptions,
  FetchState,
  EntityMetadata,
  type IncrementalCapabilities,
  type ConnectorEntitySchema,
} from "../base/BaseConnector";
import axios, { AxiosInstance } from "axios";
import { resolvePosthogEntitySchema } from "./schema";
import { withHttpRetry } from "../base/http-retry";
import { filterRecordsSince } from "../base/incremental";
import { loggers } from "../../logging";

const logger = loggers.connector("posthog");

type JsonRecord = Record<string, unknown>;

/** Built-in entities (alongside user-defined HogQL query entities). */
export const POSTHOG_BUILTIN_ENTITIES = [
  "surveys",
  "survey_responses",
  "feature_flags",
  "experiments",
  "annotations",
  "events",
  "persons",
] as const;

const DEFAULT_EVENTS_LOOKBACK_MINUTES = 15;

export function escapeHogqlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function scrubPosthogSecrets(text: string, apiKey?: string): string {
  let result = text;
  if (apiKey && apiKey.length > 0) {
    result = result.split(apiKey).join("[REDACTED]");
  }
  return result.replace(/\bph[xc]_[A-Za-z0-9_-]+/g, "[REDACTED]");
}

function parseJsonProperty(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") return parsed;
      return { raw: parsed };
    } catch {
      return { raw: value };
    }
  }
  return null;
}

function parseEventNames(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map(v => String(v).trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
  }
  return [];
}

function parseOptionalDate(raw: unknown): Date | undefined {
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? undefined : raw;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = new Date(raw.trim());
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
}

function normalizeTimestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  return String(value);
}

export function buildEventsHogqlQuery(params: {
  batchSize: number;
  lowerBoundIso?: string;
  lastTimestamp?: string;
  lastUuid?: string;
  eventNames?: string[];
}): string {
  const where: string[] = [];
  if (params.lastTimestamp && params.lastUuid) {
    const tsLit = `parseDateTime64BestEffort('${escapeHogqlString(params.lastTimestamp)}', 6, 'UTC')`;
    const uuidLit = `'${escapeHogqlString(params.lastUuid)}'`;
    where.push(
      `timestamp >= ${tsLit} AND (timestamp > ${tsLit} OR (timestamp = ${tsLit} AND toString(uuid) > ${uuidLit}))`,
    );
  } else if (params.lowerBoundIso) {
    where.push(
      `timestamp >= parseDateTime64BestEffort('${escapeHogqlString(params.lowerBoundIso)}', 6, 'UTC')`,
    );
  }
  if (params.eventNames && params.eventNames.length > 0) {
    const inList = params.eventNames
      .map(name => `'${escapeHogqlString(name)}'`)
      .join(", ");
    where.push(`event IN (${inList})`);
  }
  const whereClause = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
  return (
    `SELECT toString(uuid) AS uuid, event, distinct_id, timestamp, properties, elements_chain, toString(person_id) AS person_id, created_at` +
    ` FROM events${whereClause}` +
    ` ORDER BY timestamp ASC, toString(uuid) ASC` +
    ` LIMIT ${params.batchSize}`
  );
}

export function buildPersonsHogqlQuery(params: {
  batchSize: number;
  sinceIso?: string;
  lastPersonId?: string;
  lastDistinctId?: string;
}): string {
  const where: string[] = [];
  if (params.sinceIso) {
    where.push(
      `person.created_at >= parseDateTime64BestEffort('${escapeHogqlString(params.sinceIso)}', 6, 'UTC')`,
    );
  }
  if (params.lastPersonId && params.lastDistinctId !== undefined) {
    const pidLit = `'${escapeHogqlString(params.lastPersonId)}'`;
    const didLit = `'${escapeHogqlString(params.lastDistinctId)}'`;
    where.push(
      `(toString(person_id) > ${pidLit} OR (toString(person_id) = ${pidLit} AND distinct_id > ${didLit}))`,
    );
  }
  const whereClause = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
  return (
    `SELECT toString(person_id) AS person_id, distinct_id, person.properties AS properties, person.created_at AS created_at` +
    ` FROM person_distinct_ids${whereClause}` +
    ` ORDER BY toString(person_id) ASC, distinct_id ASC` +
    ` LIMIT ${params.batchSize}`
  );
}

type BuiltinEntity = (typeof POSTHOG_BUILTIN_ENTITIES)[number];

// Plain limit/offset list endpoints sharing the surveys pagination shape.
// None expose an updated-since filter, so incremental is created-anchor on
// created_at and edits rely on the periodic full reconcile.
const REST_LIST_PATHS: Partial<Record<BuiltinEntity, string>> = {
  surveys: "surveys",
  feature_flags: "feature_flags",
  experiments: "experiments",
  annotations: "annotations",
};

type PaginatedList<T> = {
  results: T[];
  count?: number;
  next?: string | null;
  has_more?: boolean;
  limit?: number;
  offset?: number;
};

function isBuiltinEntity(entity: string): entity is BuiltinEntity {
  return (POSTHOG_BUILTIN_ENTITIES as readonly string[]).includes(entity);
}

export class PosthogConnector extends BaseConnector {
  private httpClient: AxiosInstance | null = null;

  static getConfigSchema() {
    return {
      fields: [
        {
          name: "api_base_url",
          label: "API Base URL",
          type: "string",
          required: false,
          default: "https://app.posthog.com",
          helperText:
            "Base URL for PostHog API (e.g. https://us.posthog.com or https://eu.posthog.com)",
        },
        {
          name: "project_id",
          label: "Project ID",
          type: "string",
          required: true,
          helperText: "PostHog Project ID (numeric)",
        },
        {
          name: "api_key",
          label: "API Key",
          type: "password",
          required: true,
          helperText:
            "Personal API key (recommended) or Project API key depending on Auth Type",
        },
        {
          name: "auth_type",
          label: "Auth Type",
          type: "select",
          required: false,
          default: "personal_api_key",
          options: [
            { label: "Personal API Key (Bearer)", value: "personal_api_key" },
            {
              label: "Project API Key (POSTHOG-API-TOKEN)",
              value: "project_api_key",
            },
          ],
        },
        {
          name: "start_date",
          label: "Start Date",
          type: "string",
          required: false,
          helperText:
            "Optional ISO 8601 lower bound for initial events sync (e.g. 2024-01-01T00:00:00Z)",
        },
        {
          name: "events_lookback_minutes",
          label: "Events Lookback (Minutes)",
          type: "number",
          required: false,
          default: DEFAULT_EVENTS_LOOKBACK_MINUTES,
          helperText:
            "Overlap window subtracted from the incremental cursor when syncing events to catch late-arriving events (default: 15)",
        },
        {
          name: "event_names",
          label: "Event Names Filter",
          type: "string",
          required: false,
          helperText:
            "Optional comma-separated list of event names to include when syncing events (leave blank for all events)",
        },
      ],
      // Queries are configured at the Transfer level, not Connector level
      // This schema tells the UI what query fields to show
      transferQueries: {
        label: "HogQL Queries",
        // Built-in entities (surveys) can sync without any HogQL queries.
        required: false,
        fields: [
          {
            name: "name",
            label: "Entity Name",
            type: "string",
            required: true,
            placeholder: "events_7d",
            helperText: "Name used as entity and collection name",
          },
          {
            name: "query",
            label: "HogQL Query",
            type: "textarea",
            required: true,
            rows: 8,
            placeholder:
              "SELECT event, count() AS cnt FROM events WHERE timestamp > now() - interval 7 day GROUP BY event ORDER BY cnt DESC",
            helperText:
              "Optional placeholders: $limit, $offset, and $since / {{since}}. If limit/offset are omitted, pagination will be appended automatically.",
          },
          {
            name: "batch_size",
            label: "Batch Size",
            type: "number",
            required: false,
            default: 100,
            placeholder: "100",
            helperText: "Number of records per request",
          },
        ],
      },
    };
  }

  getMetadata() {
    return {
      name: "PostHog",
      version: "1.3.0",
      description:
        "Connector for PostHog built-in entities (events, persons, surveys, feature flags, experiments, annotations) and custom HogQL Query API entities",
      supportedEntities: this.getAvailableEntities(),
    };
  }

  validateConfig() {
    const base = super.validateConfig();
    const errors = [...base.errors];

    if (!this.sourceConnection.config.project_id) {
      errors.push("PostHog project_id is required");
    }
    if (!this.sourceConnection.config.api_key) {
      errors.push("PostHog api_key is required");
    }
    // Note: queries are now configured at the Transfer level, not Connector level
    // Validation happens at sync time when queries are injected

    return { valid: errors.length === 0, errors };
  }

  private getHttpClient(): AxiosInstance {
    if (!this.httpClient) {
      const baseURL =
        this.sourceConnection.config.api_base_url || "https://app.posthog.com";
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };

      const authType =
        this.sourceConnection.config.auth_type || "personal_api_key";
      const apiKey = this.sourceConnection.config.api_key as string;
      if (authType === "project_api_key") {
        headers["POSTHOG-API-TOKEN"] = apiKey;
      } else {
        headers["Authorization"] = `Bearer ${apiKey}`;
      }

      this.httpClient = axios.create({ baseURL, headers });
    }
    return this.httpClient;
  }

  private getProjectId(): string {
    return String(this.sourceConnection.config.project_id);
  }

  async testConnection(): Promise<ConnectionTestResult> {
    try {
      const validation = this.validateConfig();
      if (!validation.valid) {
        return {
          success: false,
          message: "Invalid configuration",
          details: validation.errors,
        };
      }

      // Prefer a lightweight surveys list probe (validates survey:read too).
      // Fall back to a trivial HogQL query for keys without survey scope.
      try {
        await this.executeWithRetry(() =>
          this.getHttpClient().get(
            `/api/projects/${this.getProjectId()}/surveys/`,
            { params: { limit: 1 }, timeout: 15000 },
          ),
        );
      } catch {
        await this.executeQuery("SELECT 1 LIMIT 1");
      }

      return {
        success: true,
        message: "Successfully connected to PostHog API",
      };
    } catch (error) {
      const rawMessage = axios.isAxiosError(error)
        ? error.message
        : String(error);
      return {
        success: false,
        message: "Failed to connect to PostHog API",
        details: scrubPosthogSecrets(
          rawMessage,
          typeof this.sourceConnection.config.api_key === "string"
            ? this.sourceConnection.config.api_key
            : undefined,
        ),
      };
    }
  }

  private getQueryEntityNames(): string[] {
    const list = this.sourceConnection.config.queries || [];
    return list
      .filter((q: { name?: unknown; query?: unknown }) => {
        const nameOk = typeof q?.name === "string" && q.name.trim().length > 0;
        const queryOk =
          typeof q?.query === "string" && q.query.trim().length > 0;
        return nameOk && queryOk;
      })
      .map((q: { name: string }) => q.name);
  }

  getAvailableEntities(): string[] {
    return [...POSTHOG_BUILTIN_ENTITIES, ...this.getQueryEntityNames()];
  }

  getEntityMetadata(): EntityMetadata[] {
    const layoutSuggestion = {
      partitionField: "_syncedAt",
      partitionGranularity: "day" as const,
      clusterFields: ["_dataSourceId", "id"],
    };

    const builtins: EntityMetadata[] = [
      {
        name: "surveys",
        label: "Surveys",
        description:
          "PostHog survey definitions (questions, targeting, status)",
        layoutSuggestion: {
          partitionField: "created_at",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "id"],
        },
      },
      {
        name: "survey_responses",
        label: "Survey Responses",
        description:
          "Individual survey responses across all surveys (answers + metadata)",
        layoutSuggestion: {
          partitionField: "submitted_at",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "survey_id", "id"],
        },
      },
      {
        name: "feature_flags",
        label: "Feature Flags",
        description:
          "PostHog feature flag definitions (key, filters, rollout, status)",
        layoutSuggestion: {
          partitionField: "created_at",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "id"],
        },
      },
      {
        name: "experiments",
        label: "Experiments",
        description:
          "PostHog experiments / A-B tests (metrics, linked flags, dates, conclusions)",
        layoutSuggestion: {
          partitionField: "created_at",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "id"],
        },
      },
      {
        name: "annotations",
        label: "Annotations",
        description:
          "PostHog annotations (release markers and notes pinned to dates)",
        layoutSuggestion: {
          partitionField: "created_at",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "id"],
        },
      },
      {
        name: "events",
        label: "Events",
        description:
          "PostHog events queried via HogQL with deterministic (timestamp, uuid) keyset pagination",
        layoutSuggestion: {
          partitionField: "timestamp",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "event", "id"],
        },
      },
      {
        name: "persons",
        label: "Persons",
        description:
          "PostHog person profiles and distinct_id mappings queried via HogQL",
        layoutSuggestion: {
          partitionField: "created_at",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "person_id", "id"],
        },
      },
    ];

    const queryEntities: EntityMetadata[] = this.getQueryEntityNames().map(
      name => ({
        name,
        label: name,
        description: "HogQL query entity",
        layoutSuggestion,
      }),
    );

    return [...builtins, ...queryEntities];
  }

  async resolveSchema(entity: string): Promise<ConnectorEntitySchema | null> {
    return resolvePosthogEntitySchema(entity);
  }

  supportsResumableFetching(): boolean {
    return true;
  }

  async fetchEntityChunk(options: ResumableFetchOptions): Promise<FetchState> {
    const { entity } = options;

    if (entity === "survey_responses") {
      return this.fetchSurveyResponsesChunk(options);
    }
    if (entity === "events") {
      return this.fetchEventsChunk(options);
    }
    if (entity === "persons") {
      return this.fetchPersonsChunk(options);
    }
    if (isBuiltinEntity(entity) && REST_LIST_PATHS[entity]) {
      return this.fetchRestListChunk(options, REST_LIST_PATHS[entity]);
    }

    return this.fetchHogqlChunk(options);
  }

  async fetchEntity(options: FetchOptions): Promise<void> {
    await this.fetchEntityChunk({
      ...options,
      maxIterations: Number.MAX_SAFE_INTEGER,
    });
  }

  // --- REST list entities (surveys, feature flags, experiments, annotations) ---

  private async fetchListPage(
    path: string,
    options: { limit: number; offset: number },
  ): Promise<PaginatedList<JsonRecord>> {
    const response = await this.executeWithRetry(() =>
      this.getHttpClient().get(
        `/api/projects/${this.getProjectId()}/${path}/`,
        {
          params: { limit: options.limit, offset: options.offset },
          timeout: this.sourceConnection.settings?.timeout_ms || 30000,
        },
      ),
    );
    const data = response.data as PaginatedList<JsonRecord>;
    return {
      results: Array.isArray(data?.results) ? data.results : [],
      count: data?.count,
      next: data?.next ?? null,
    };
  }

  private async fetchSurveysPage(options: {
    limit: number;
    offset: number;
  }): Promise<PaginatedList<JsonRecord>> {
    return this.fetchListPage("surveys", options);
  }

  private async fetchRestListChunk(
    options: ResumableFetchOptions,
    path: string,
  ): Promise<FetchState> {
    const { onBatch, onProgress, since, state } = options;
    const maxIterations = options.maxIterations || 10;
    const batchSize = options.batchSize || this.getBatchSize();
    const rateDelay = options.rateLimitDelay || this.getRateLimitDelay();

    let offset = state?.offset || 0;
    let processed = state?.totalProcessed || 0;
    let iterations = 0;
    let hasMore = state?.hasMore !== false;
    const totalCount = state?.metadata?.totalCount as number | undefined;

    if (!state && onProgress) {
      onProgress(0, undefined);
    }

    while (hasMore && iterations < maxIterations) {
      const page = await this.fetchListPage(path, { limit: batchSize, offset });
      let records = page.results;

      // These list endpoints have no updated-since filter; optional client
      // filter on created_at only (misses later edits — declared as
      // created-anchor).
      if (since instanceof Date) {
        records = filterRecordsSince(records, since, "created_at");
      }

      if (records.length > 0) {
        await onBatch(records);
        processed += records.length;
        if (onProgress) onProgress(processed, page.count ?? totalCount);
      }

      hasMore = Boolean(page.next) || page.results.length === batchSize;
      if (!hasMore) {
        return {
          offset,
          totalProcessed: processed,
          hasMore: false,
          iterationsInChunk: iterations + 1,
          metadata: { totalCount: page.count ?? totalCount },
        };
      }

      offset += batchSize;
      iterations += 1;
      await this.sleep(rateDelay);
    }

    return {
      offset,
      totalProcessed: processed,
      hasMore,
      iterationsInChunk: iterations,
      metadata: { totalCount },
    };
  }

  // --- Survey responses (REST, nested per survey) ---

  private async fetchSurveyResponsesPage(options: {
    surveyId: string;
    limit: number;
    offset: number;
    since?: Date;
  }): Promise<PaginatedList<JsonRecord>> {
    const params: Record<string, string | number | boolean> = {
      limit: options.limit,
      offset: options.offset,
      exclude_archived: false,
    };
    if (options.since instanceof Date) {
      params.since = options.since.toISOString();
    }

    const response = await this.executeWithRetry(() =>
      this.getHttpClient().get(
        `/api/projects/${this.getProjectId()}/surveys/${options.surveyId}/responses/`,
        {
          params,
          timeout: this.sourceConnection.settings?.timeout_ms || 30000,
        },
      ),
    );
    const data = response.data as PaginatedList<JsonRecord>;
    return {
      results: Array.isArray(data?.results) ? data.results : [],
      has_more: data?.has_more,
      limit: data?.limit,
      offset: data?.offset,
      next: data?.next ?? null,
    };
  }

  private normalizeSurveyResponse(
    surveyId: string,
    row: JsonRecord,
  ): JsonRecord {
    const uuid =
      typeof row.uuid === "string"
        ? row.uuid
        : typeof row.id === "string"
          ? row.id
          : undefined;
    return {
      ...row,
      id: uuid ?? `${surveyId}:${String(row.submitted_at ?? "")}`,
      uuid: uuid ?? null,
      survey_id: surveyId,
    };
  }

  private async fetchSurveyResponsesChunk(
    options: ResumableFetchOptions,
  ): Promise<FetchState> {
    const { onBatch, onProgress, since, state } = options;
    const maxIterations = options.maxIterations || 10;
    const batchSize = options.batchSize || this.getBatchSize();
    const rateDelay = options.rateLimitDelay || this.getRateLimitDelay();

    // Resume: walk surveys by offset, then responses within the current survey.
    let surveyOffset = (state?.metadata?.surveyOffset as number) ?? 0;
    let responseOffset = (state?.metadata?.responseOffset as number) ?? 0;
    let currentSurveyId =
      (state?.metadata?.currentSurveyId as string | undefined) ?? undefined;
    const surveysDone =
      (state?.metadata?.surveysDone as boolean | undefined) ?? false;
    let processed = state?.totalProcessed || 0;
    let iterations = 0;

    if (!state && onProgress) {
      onProgress(0, undefined);
    }

    while (iterations < maxIterations) {
      if (!currentSurveyId) {
        if (surveysDone) {
          return {
            totalProcessed: processed,
            hasMore: false,
            iterationsInChunk: iterations,
            metadata: {
              surveyOffset,
              responseOffset: 0,
              currentSurveyId: null,
              surveysDone: true,
            },
          };
        }

        const surveysPage = await this.fetchSurveysPage({
          limit: 1,
          offset: surveyOffset,
        });
        if (surveysPage.results.length === 0) {
          return {
            totalProcessed: processed,
            hasMore: false,
            iterationsInChunk: iterations + 1,
            metadata: {
              surveyOffset,
              responseOffset: 0,
              currentSurveyId: null,
              surveysDone: true,
            },
          };
        }

        const nextSurvey = surveysPage.results[0];
        const nextId =
          typeof nextSurvey?.id === "string" ? nextSurvey.id : null;
        if (!nextId) {
          surveyOffset += 1;
          iterations += 1;
          continue;
        }

        currentSurveyId = nextId;
        responseOffset = 0;
        // Advance survey cursor now so a crash after finishing responses
        // resumes on the next survey, not the current one again.
        surveyOffset += 1;
        iterations += 1;
        await this.sleep(rateDelay);
        if (iterations >= maxIterations) break;
      }

      const page = await this.fetchSurveyResponsesPage({
        surveyId: currentSurveyId,
        limit: batchSize,
        offset: responseOffset,
        since: since instanceof Date ? since : undefined,
      });

      const records = page.results.map(row =>
        this.normalizeSurveyResponse(currentSurveyId as string, row),
      );

      if (records.length > 0) {
        await onBatch(records);
        processed += records.length;
        if (onProgress) onProgress(processed, undefined);
      }

      const pageHasMore =
        typeof page.has_more === "boolean"
          ? page.has_more
          : Boolean(page.next) || page.results.length === batchSize;

      iterations += 1;

      if (pageHasMore) {
        responseOffset += batchSize;
      } else {
        // Move to next survey; empty surveys page on the next loop ends the run.
        currentSurveyId = undefined;
        responseOffset = 0;
      }

      await this.sleep(rateDelay);
    }

    return {
      totalProcessed: processed,
      hasMore: !surveysDone || Boolean(currentSurveyId),
      iterationsInChunk: iterations,
      metadata: {
        surveyOffset,
        responseOffset,
        currentSurveyId: currentSurveyId ?? null,
        surveysDone,
      },
    };
  }

  // --- Built-in HogQL entities (events, persons) ---

  private getTeamId(): number | null {
    const parsed = Number(this.getProjectId());
    return Number.isFinite(parsed) ? parsed : null;
  }

  private getEventsLookbackMinutes(): number {
    const raw = this.sourceConnection.config.events_lookback_minutes;
    if (raw === undefined || raw === null || raw === "") {
      return DEFAULT_EVENTS_LOOKBACK_MINUTES;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0
      ? parsed
      : DEFAULT_EVENTS_LOOKBACK_MINUTES;
  }

  private normalizeEventRow(
    row: JsonRecord,
    teamId: number | null,
  ): JsonRecord {
    const uuid = String(row.uuid ?? "");
    const elementsChain =
      row.elements_chain !== null && row.elements_chain !== undefined
        ? String(row.elements_chain)
        : null;
    const personId =
      row.person_id !== null &&
      row.person_id !== undefined &&
      String(row.person_id).length > 0
        ? String(row.person_id)
        : null;
    return {
      id: uuid,
      uuid,
      event: String(row.event ?? ""),
      distinct_id: String(row.distinct_id ?? ""),
      timestamp: normalizeTimestamp(row.timestamp),
      properties: parseJsonProperty(row.properties),
      elements_chain: elementsChain,
      elements: elementsChain,
      person_id: personId,
      created_at: normalizeTimestamp(row.created_at),
      team_id: teamId,
    };
  }

  private normalizePersonRow(
    row: JsonRecord,
    teamId: number | null,
  ): JsonRecord {
    const personId = String(row.person_id ?? "");
    const distinctId = String(row.distinct_id ?? "");
    return {
      id: `${personId}:${distinctId}`,
      person_id: personId,
      distinct_id: distinctId,
      properties: parseJsonProperty(row.properties),
      is_deleted: Boolean(row.is_deleted ?? false),
      person_version:
        typeof row.person_version === "number" ? row.person_version : null,
      person_distinct_id_version:
        typeof row.person_distinct_id_version === "number"
          ? row.person_distinct_id_version
          : null,
      created_at: normalizeTimestamp(row.created_at),
      team_id: teamId,
    };
  }

  private async fetchEventsChunk(
    options: ResumableFetchOptions,
  ): Promise<FetchState> {
    const { onBatch, onProgress, since, state } = options;
    const maxIterations = options.maxIterations || 10;
    const batchSize = options.batchSize || this.getBatchSize();
    const rateDelay = options.rateLimitDelay || this.getRateLimitDelay();
    const teamId = this.getTeamId();
    const eventNames = parseEventNames(
      this.sourceConnection.config.event_names,
    );

    let lowerBoundIso: string | undefined;
    if (since instanceof Date) {
      const lookbackMs = this.getEventsLookbackMinutes() * 60_000;
      lowerBoundIso = new Date(since.getTime() - lookbackMs).toISOString();
    } else {
      const startDate = parseOptionalDate(
        this.sourceConnection.config.start_date,
      );
      if (startDate) lowerBoundIso = startDate.toISOString();
    }

    let lastTimestamp =
      typeof state?.metadata?.lastTimestamp === "string"
        ? (state.metadata.lastTimestamp as string)
        : undefined;
    let lastUuid =
      typeof state?.metadata?.lastUuid === "string"
        ? (state.metadata.lastUuid as string)
        : undefined;
    let processed = state?.totalProcessed || 0;
    let iterations = 0;
    let hasMore = state?.hasMore !== false;

    if (!state && onProgress) {
      onProgress(0, undefined);
    }

    while (hasMore && iterations < maxIterations) {
      const sql = buildEventsHogqlQuery({
        batchSize,
        lowerBoundIso,
        lastTimestamp,
        lastUuid,
        eventNames,
      });
      const response = await this.executeWithRetry(() =>
        this.executeQuery(sql),
      );
      const rows = this.extractRows(response);
      const objects = this.mapRowsToObjects(rows, response) as JsonRecord[];
      const records = objects.map(row => this.normalizeEventRow(row, teamId));

      if (records.length > 0) {
        await onBatch(records);
        processed += records.length;
        if (onProgress) onProgress(processed, undefined);
        const last = objects[objects.length - 1];
        if (last?.timestamp != null && last?.uuid != null) {
          lastTimestamp = String(last.timestamp);
          lastUuid = String(last.uuid);
        }
      }

      hasMore = objects.length === batchSize;
      iterations += 1;
      if (!hasMore) break;
      await this.sleep(rateDelay);
    }

    return {
      totalProcessed: processed,
      hasMore,
      iterationsInChunk: iterations,
      metadata: {
        lastTimestamp: lastTimestamp ?? null,
        lastUuid: lastUuid ?? null,
      },
    };
  }

  private async fetchPersonsChunk(
    options: ResumableFetchOptions,
  ): Promise<FetchState> {
    const { onBatch, onProgress, since, state } = options;
    const maxIterations = options.maxIterations || 10;
    const batchSize = options.batchSize || this.getBatchSize();
    const rateDelay = options.rateLimitDelay || this.getRateLimitDelay();
    const teamId = this.getTeamId();
    const sinceIso = since instanceof Date ? since.toISOString() : undefined;

    let lastPersonId =
      typeof state?.metadata?.lastPersonId === "string"
        ? (state.metadata.lastPersonId as string)
        : undefined;
    let lastDistinctId =
      typeof state?.metadata?.lastDistinctId === "string"
        ? (state.metadata.lastDistinctId as string)
        : undefined;
    let processed = state?.totalProcessed || 0;
    let iterations = 0;
    let hasMore = state?.hasMore !== false;

    if (!state && onProgress) {
      onProgress(0, undefined);
    }

    while (hasMore && iterations < maxIterations) {
      const sql = buildPersonsHogqlQuery({
        batchSize,
        sinceIso,
        lastPersonId,
        lastDistinctId,
      });
      const response = await this.executeWithRetry(() =>
        this.executeQuery(sql),
      );
      const rows = this.extractRows(response);
      const objects = this.mapRowsToObjects(rows, response) as JsonRecord[];
      const records = objects.map(row => this.normalizePersonRow(row, teamId));

      if (records.length > 0) {
        await onBatch(records);
        processed += records.length;
        if (onProgress) onProgress(processed, undefined);
        const last = objects[objects.length - 1];
        if (last?.person_id != null && last?.distinct_id != null) {
          lastPersonId = String(last.person_id);
          lastDistinctId = String(last.distinct_id);
        }
      }

      hasMore = objects.length === batchSize;
      iterations += 1;
      if (!hasMore) break;
      await this.sleep(rateDelay);
    }

    return {
      totalProcessed: processed,
      hasMore,
      iterationsInChunk: iterations,
      metadata: {
        lastPersonId: lastPersonId ?? null,
        lastDistinctId: lastDistinctId ?? null,
      },
    };
  }

  // --- HogQL query entities ---

  private async fetchHogqlChunk(
    options: ResumableFetchOptions,
  ): Promise<FetchState> {
    const { entity, onBatch, onProgress, since, state } = options;
    const maxIterations = options.maxIterations || 10;

    const q = this.getQueryConfig(entity);
    if (!q || !q.query || q.query.trim().length === 0) {
      if (isBuiltinEntity(entity)) {
        throw new Error(`Unsupported PostHog entity: ${entity}`);
      }
      // Treat as empty/incomplete configuration; skip gracefully
      if (onProgress) onProgress(0, undefined);
      return {
        offset: state?.offset || 0,
        totalProcessed: state?.totalProcessed || 0,
        hasMore: false,
        iterationsInChunk: 0,
      };
    }

    const batchSize = Number(
      q.batch_size || options.batchSize || this.getBatchSize(),
    );
    const rateDelay = options.rateLimitDelay || this.getRateLimitDelay();

    let offset = state?.offset || 0;
    let processed = state?.totalProcessed || 0;
    let iterations = 0;
    let hasMore = state?.hasMore !== false;

    // PostHog Query API does not expose total counts easily; progress uses current only
    if (!state && onProgress) onProgress(0, undefined);

    while (hasMore && iterations < maxIterations) {
      const paginated = this.buildPaginatedQuery(
        q.query,
        batchSize,
        offset,
        since instanceof Date ? since : undefined,
      );
      const response = await this.executeWithRetry(() =>
        this.executeQuery(paginated),
      );

      const rows = this.extractRows(response);
      const objects = this.mapRowsToObjects(rows, response);

      if (objects.length > 0) {
        await onBatch(objects);
        processed += objects.length;
        if (onProgress) onProgress(processed, undefined);
      }

      hasMore = objects.length === batchSize;
      if (!hasMore) break;

      offset += batchSize;
      iterations += 1;
      await this.sleep(rateDelay);
    }

    return {
      offset,
      totalProcessed: processed,
      hasMore,
      iterationsInChunk: iterations,
    };
  }

  // --- Helpers ---
  private getQueryConfig(
    name: string,
  ): { name: string; query: string; batch_size?: number } | undefined {
    const queries = this.sourceConnection.config.queries || [];
    const found = queries.find((q: { name?: string }) => q.name === name);
    if (!found) return undefined;
    return {
      name: found.name,
      query: found.query,
      batch_size:
        Number(
          (found as { batch_size?: number; batchSize?: number })[
            "batch_size"
          ] || (found as { batchSize?: number })["batchSize"],
        ) || undefined,
    };
  }

  private buildPaginatedQuery(
    baseQuery: string,
    limit: number,
    offset: number,
    since?: Date,
  ): string {
    let q = baseQuery;

    // Replace common placeholders first
    q = q.replace(/\$limit\b/gi, String(limit));
    q = q.replace(/\$offset\b/gi, String(offset));
    q = q.replace(/\{\{\s*limit\s*\}\}/gi, String(limit));
    q = q.replace(/\{\{\s*offset\s*\}\}/gi, String(offset));

    const sinceValue =
      since instanceof Date ? since.toISOString() : "1970-01-01T00:00:00.000Z";
    if (/\$since\b|\{\{\s*since\s*\}\}/i.test(q)) {
      q = q.replace(/\$since\b/gi, sinceValue);
      q = q.replace(/\{\{\s*since\s*\}\}/gi, sinceValue);
    }

    const hasExplicitLimit = /\blimit\b\s+\d+/i.test(q);
    const hasExplicitOffset = /\boffset\b\s+\d+/i.test(q);

    // If user didn't specify limit/offset explicitly or with placeholders, append them
    if (!hasExplicitLimit && !/\$limit|\{\{\s*limit\s*\}\}/i.test(baseQuery)) {
      q = `${q} LIMIT ${limit}`;
    }
    if (
      !hasExplicitOffset &&
      !/\$offset|\{\{\s*offset\s*\}\}/i.test(baseQuery)
    ) {
      q = `${q} OFFSET ${offset}`;
    }

    return q;
  }

  private async executeQuery(hogqlQuery: string): Promise<unknown> {
    const client = this.getHttpClient();
    const projectId = this.getProjectId();

    const body: JsonRecord = {
      query: {
        kind: "HogQLQuery",
        query: hogqlQuery,
      },
    };

    const res = await client.post(`/api/projects/${projectId}/query/`, body, {
      timeout: this.sourceConnection.settings?.timeout_ms || 30000,
    });
    return res.data;
  }

  private extractRows(response: unknown): unknown[] {
    if (!response || typeof response !== "object") return [];
    const rows = (response as { results?: unknown }).results;
    return Array.isArray(rows) ? rows : [];
  }

  private mapRowsToObjects(rows: unknown[], response: unknown): unknown[] {
    const columns: string[] = Array.isArray(
      (response as { columns?: unknown })?.columns,
    )
      ? (response as { columns: string[] }).columns
      : [];

    if (columns.length === 0) {
      // Fallback: wrap raw rows
      return rows.map(r => ({ value: r }));
    }

    return rows.map(row => {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < columns.length; i++) {
        const key = columns[i] || `col_${i}`;
        obj[key] = Array.isArray(row) ? row[i] : (row as unknown[])?.[i];
      }
      return obj;
    });
  }

  /**
   * Shared policy (backoff with jitter, Retry-After in seconds or as a
   * date, 429/5xx/network only). Previously every error was retried,
   * including 4xx that can never succeed.
   */
  private async executeWithRetry<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await withHttpRetry(operation, {
        maxRetries: this.sourceConnection.settings?.max_retries || 3,
        baseDelayMs: 1_000,
        sleep: ms => this.sleep(ms),
        onRetry: ({ status, attempt, delayMs }) =>
          logger.warn("PostHog API rate limited or server error, retrying", {
            status,
            attempt,
            delayMs,
          }),
      });
    } catch (error) {
      const apiKey =
        typeof this.sourceConnection.config.api_key === "string"
          ? this.sourceConnection.config.api_key
          : undefined;
      if (error instanceof Error) {
        error.message = scrubPosthogSecrets(error.message, apiKey);
      }
      throw error;
    }
  }

  getIncrementalCapabilities(): IncrementalCapabilities {
    return {
      supported: true,
      // HogQL query entities substitute $since when the placeholder is present.
      mode: "native",
      anchorField: "$since",
      perEntity: {
        // The REST list endpoints have no updated-since filter; client filter
        // on created_at misses later edits to existing records.
        surveys: { mode: "created-anchor", anchorField: "created_at" },
        feature_flags: { mode: "created-anchor", anchorField: "created_at" },
        experiments: { mode: "created-anchor", anchorField: "created_at" },
        annotations: { mode: "created-anchor", anchorField: "created_at" },
        // Responses API accepts a real `since` query parameter.
        survey_responses: { mode: "native", anchorField: "since" },
        // Events are immutable and filtered natively by `timestamp` (with optional lookback overlap).
        events: { mode: "native", anchorField: "timestamp" },
        // Persons have `created_at` but no `updated_at`; edits to existing persons rely on full reconcile.
        persons: { mode: "created-anchor", anchorField: "created_at" },
      },
      warning:
        "Incremental substitutes $since/{{since}} in your HogQL. Queries without that placeholder still full-repull every poll — add the placeholder or use Full Refresh. Surveys, feature flags, experiments, annotations, and persons only filter by created_at (edits need a full reconcile).",
    };
  }
}
