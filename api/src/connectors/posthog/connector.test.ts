import assert from "node:assert/strict";
import {
  PosthogConnector,
  POSTHOG_BUILTIN_ENTITIES,
  buildEventsHogqlQuery,
  buildPersonsHogqlQuery,
  scrubPosthogSecrets,
} from "./connector";
import { resolvePosthogEntitySchema } from "./schema";

function createConnector(config: Record<string, unknown> = {}) {
  return new PosthogConnector({
    id: "ds_posthog",
    name: "PostHog",
    type: "posthog",
    config: {
      api_base_url: "https://us.posthog.com",
      project_id: "12345",
      api_key: "phx_test_key",
      auth_type: "personal_api_key",
      ...config,
    },
  } as any);
}

function testConfigValidationRequiresProjectAndKey() {
  const connector = createConnector({ project_id: "", api_key: "" });
  const result = connector.validateConfig();
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(e => e.includes("project_id")));
  assert.ok(result.errors.some(e => e.includes("api_key")));
}

function testBuiltinEntitiesAlwaysAvailable() {
  const connector = createConnector();
  const entities = connector.getAvailableEntities();
  assert.deepEqual(entities, [...POSTHOG_BUILTIN_ENTITIES]);

  const withQueries = createConnector({
    queries: [
      { name: "events_7d", query: "SELECT 1" },
      { name: "  ", query: "SELECT 1" },
      { name: "broken", query: "" },
    ],
  });
  assert.deepEqual(withQueries.getAvailableEntities(), [
    "surveys",
    "survey_responses",
    "feature_flags",
    "experiments",
    "annotations",
    "events",
    "persons",
    "events_7d",
  ]);
}

function testEntityMetadataIncludesSurveys() {
  const connector = createConnector();
  const metadata = connector.getEntityMetadata();
  const names = metadata.map(m => m.name);
  assert.ok(names.includes("surveys"));
  assert.ok(names.includes("survey_responses"));
  const surveys = metadata.find(m => m.name === "surveys");
  assert.equal(surveys?.layoutSuggestion?.partitionField, "created_at");
  const responses = metadata.find(m => m.name === "survey_responses");
  assert.equal(responses?.layoutSuggestion?.partitionField, "submitted_at");
  for (const name of [
    "feature_flags",
    "experiments",
    "annotations",
    "persons",
  ]) {
    const entry = metadata.find(m => m.name === name);
    assert.equal(entry?.layoutSuggestion?.partitionField, "created_at");
  }
  const events = metadata.find(m => m.name === "events");
  assert.equal(events?.layoutSuggestion?.partitionField, "timestamp");
  assert.deepEqual(events?.layoutSuggestion?.clusterFields, [
    "_dataSourceId",
    "event",
    "id",
  ]);
  const persons = metadata.find(m => m.name === "persons");
  assert.deepEqual(persons?.layoutSuggestion?.clusterFields, [
    "_dataSourceId",
    "person_id",
    "id",
  ]);
}

function testSchemaResolution() {
  const surveys = resolvePosthogEntitySchema("surveys");
  assert.ok(surveys);
  assert.equal(surveys.keyColumns?.[0], "id");
  assert.equal(surveys.fields.id?.type, "string");
  assert.equal(surveys.fields.created_at?.type, "timestamp");

  const responses = resolvePosthogEntitySchema("survey_responses");
  assert.ok(responses);
  assert.equal(responses.fields.survey_id?.type, "string");
  assert.equal(responses.fields.submitted_at?.type, "timestamp");

  const flags = resolvePosthogEntitySchema("feature_flags");
  assert.ok(flags);
  assert.equal(flags.fields.id?.type, "number");
  assert.equal(flags.fields.key?.type, "string");
  assert.equal(flags.fields.filters?.type, "json");

  const experiments = resolvePosthogEntitySchema("experiments");
  assert.ok(experiments);
  assert.equal(experiments.fields.start_date?.type, "timestamp");
  assert.equal(experiments.fields.feature_flag_key?.type, "string");

  const annotations = resolvePosthogEntitySchema("annotations");
  assert.ok(annotations);
  assert.equal(annotations.fields.date_marker?.type, "timestamp");
  assert.equal(annotations.fields.content?.type, "string");

  const events = resolvePosthogEntitySchema("events");
  assert.ok(events);
  assert.deepEqual(events.keyColumns, ["id"]);
  assert.equal(events.fields.uuid?.type, "string");
  assert.equal(events.fields.event?.type, "string");
  assert.equal(events.fields.distinct_id?.type, "string");
  assert.equal(events.fields.timestamp?.type, "timestamp");
  assert.equal(events.fields.properties?.type, "json");
  assert.equal(events.fields.elements_chain?.type, "string");
  assert.equal(events.fields.elements?.type, "string");
  assert.equal(events.fields.person_id?.type, "string");
  assert.equal(events.fields.created_at?.type, "timestamp");
  assert.equal(events.fields.team_id?.type, "number");

  const persons = resolvePosthogEntitySchema("persons");
  assert.ok(persons);
  assert.deepEqual(persons.keyColumns, ["id"]);
  assert.equal(persons.fields.person_id?.type, "string");
  assert.equal(persons.fields.distinct_id?.type, "string");
  assert.equal(persons.fields.properties?.type, "json");
  assert.equal(persons.fields.is_deleted?.type, "boolean");
  assert.equal(persons.fields.person_version?.type, "number");
  assert.equal(persons.fields.person_distinct_id_version?.type, "number");
  assert.equal(persons.fields.created_at?.type, "timestamp");
  assert.equal(persons.fields.team_id?.type, "number");

  assert.equal(resolvePosthogEntitySchema("events_7d"), null);
}

function testIncrementalCapabilitiesPerEntity() {
  const connector = createConnector();
  const caps = connector.getIncrementalCapabilities();
  assert.equal(caps.supported, true);
  assert.equal(caps.mode, "native");
  assert.equal(caps.anchorField, "$since");
  assert.equal(caps.perEntity?.surveys?.mode, "created-anchor");
  assert.equal(caps.perEntity?.survey_responses?.mode, "native");
  assert.equal(caps.perEntity?.survey_responses?.anchorField, "since");
  for (const name of [
    "feature_flags",
    "experiments",
    "annotations",
    "persons",
  ]) {
    assert.equal(caps.perEntity?.[name]?.mode, "created-anchor");
    assert.equal(caps.perEntity?.[name]?.anchorField, "created_at");
  }
  assert.equal(caps.perEntity?.events?.mode, "native");
  assert.equal(caps.perEntity?.events?.anchorField, "timestamp");
}

function testTransferQueriesOptional() {
  const schema = PosthogConnector.getConfigSchema() as {
    transferQueries?: { required?: boolean };
  };
  assert.equal(schema.transferQueries?.required, false);
}

async function testFetchSurveysChunkPaginatesAndFiltersSince() {
  const connector = createConnector();
  const client = (connector as any).getHttpClient();
  const calls: Array<{ url: string; params: Record<string, unknown> }> = [];

  const originalGet = client.get.bind(client);
  client.get = async (
    url: string,
    config?: { params?: Record<string, unknown> },
  ) => {
    calls.push({ url, params: config?.params || {} });
    if (calls.length === 1) {
      return {
        data: {
          count: 3,
          next: "https://us.posthog.com/api/projects/12345/surveys/?offset=2",
          results: [
            {
              id: "s1",
              name: "Old",
              created_at: "2020-01-01T00:00:00Z",
            },
            {
              id: "s2",
              name: "New",
              created_at: "2026-01-15T00:00:00Z",
            },
          ],
        },
      };
    }
    return {
      data: {
        count: 3,
        next: null,
        results: [
          {
            id: "s3",
            name: "Newest",
            created_at: "2026-06-01T00:00:00Z",
          },
        ],
      },
    };
  };

  try {
    const batches: unknown[][] = [];
    const since = new Date("2026-01-01T00:00:00Z");
    const state = await connector.fetchEntityChunk({
      entity: "surveys",
      since,
      maxIterations: 10,
      batchSize: 2,
      rateLimitDelay: 0,
      onBatch: async rows => {
        batches.push(rows);
      },
    });

    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.includes("/api/projects/12345/surveys/"));
    assert.equal(calls[0].params.limit, 2);
    assert.equal(calls[0].params.offset, 0);
    assert.equal(calls[1].params.offset, 2);

    // First page: only s2 passes since filter; second page: s3
    assert.equal(batches.length, 2);
    assert.equal((batches[0][0] as { id: string }).id, "s2");
    assert.equal((batches[1][0] as { id: string }).id, "s3");
    assert.equal(state.hasMore, false);
    assert.equal(state.totalProcessed, 2);
  } finally {
    client.get = originalGet;
  }
}

async function testFetchSurveyResponsesNestsAndAppliesSince() {
  const connector = createConnector();
  const client = (connector as any).getHttpClient();
  const calls: Array<{ url: string; params: Record<string, unknown> }> = [];

  client.get = async (
    url: string,
    config?: { params?: Record<string, unknown> },
  ) => {
    calls.push({ url, params: config?.params || {} });

    if (url.includes("/responses/")) {
      const surveyId = url.match(/surveys\/([^/]+)\/responses/)?.[1];
      if (surveyId === "surv-a" && config?.params?.offset === 0) {
        return {
          data: {
            results: [
              {
                uuid: "r1",
                distinct_id: "user-1",
                submitted_at: "2026-02-01T00:00:00Z",
                answers: [],
              },
            ],
            has_more: false,
          },
        };
      }
      if (surveyId === "surv-b") {
        return {
          data: {
            results: [
              {
                uuid: "r2",
                distinct_id: "user-2",
                submitted_at: "2026-03-01T00:00:00Z",
                answers: [{ question_id: "q1", answer: "yes" }],
              },
            ],
            has_more: false,
          },
        };
      }
      return { data: { results: [], has_more: false } };
    }

    // Survey list pages (limit 1)
    const offset = Number(config?.params?.offset ?? 0);
    if (offset === 0) {
      return { data: { results: [{ id: "surv-a", name: "A" }], next: "x" } };
    }
    if (offset === 1) {
      return { data: { results: [{ id: "surv-b", name: "B" }], next: null } };
    }
    return { data: { results: [], next: null } };
  };

  const batches: Array<Record<string, unknown>[]> = [];
  const since = new Date("2026-01-01T00:00:00Z");
  const state = await connector.fetchEntityChunk({
    entity: "survey_responses",
    since,
    maxIterations: 20,
    batchSize: 100,
    rateLimitDelay: 0,
    onBatch: async rows => {
      batches.push(rows as Record<string, unknown>[]);
    },
  });

  const responseCalls = calls.filter(c => c.url.includes("/responses/"));
  assert.ok(responseCalls.length >= 2);
  assert.equal(responseCalls[0].params.since, since.toISOString());
  assert.ok(responseCalls[0].url.includes("/surveys/surv-a/responses/"));
  assert.ok(responseCalls[1].url.includes("/surveys/surv-b/responses/"));

  const all = batches.flat();
  assert.equal(all.length, 2);
  assert.equal(all[0].id, "r1");
  assert.equal(all[0].survey_id, "surv-a");
  assert.equal(all[1].id, "r2");
  assert.equal(all[1].survey_id, "surv-b");
  assert.equal(state.hasMore, false);
  assert.equal(state.totalProcessed, 2);
}

async function testFetchSurveyResponsesResumesAcrossChunks() {
  const connector = createConnector();
  const client = (connector as any).getHttpClient();

  client.get = async (
    url: string,
    config?: { params?: Record<string, unknown> },
  ) => {
    if (url.includes("/responses/")) {
      return {
        data: {
          results: [
            {
              uuid: `r-${config?.params?.offset ?? 0}`,
              submitted_at: "2026-02-01T00:00:00Z",
            },
          ],
          has_more: (config?.params?.offset ?? 0) === 0,
        },
      };
    }
    const offset = Number(config?.params?.offset ?? 0);
    if (offset === 0) {
      return { data: { results: [{ id: "surv-a" }], next: null } };
    }
    return { data: { results: [], next: null } };
  };

  const first = await connector.fetchEntityChunk({
    entity: "survey_responses",
    maxIterations: 2, // pick survey + first response page
    batchSize: 1,
    rateLimitDelay: 0,
    onBatch: async () => undefined,
  });

  assert.equal(first.hasMore, true);
  assert.equal(first.metadata?.currentSurveyId, "surv-a");
  assert.equal(first.metadata?.responseOffset, 1);

  const rows: unknown[] = [];
  const second = await connector.fetchEntityChunk({
    entity: "survey_responses",
    maxIterations: 10,
    batchSize: 1,
    rateLimitDelay: 0,
    state: first,
    onBatch: async batch => {
      rows.push(...batch);
    },
  });

  assert.equal(second.hasMore, false);
  assert.ok(rows.length >= 1);
}

async function testFetchFeatureFlagsChunkUsesEndpoint() {
  const connector = createConnector();
  const client = (connector as any).getHttpClient();
  const calls: Array<{ url: string; params: Record<string, unknown> }> = [];

  client.get = async (
    url: string,
    config?: { params?: Record<string, unknown> },
  ) => {
    calls.push({ url, params: config?.params || {} });
    return {
      data: {
        count: 1,
        next: null,
        results: [
          { id: 42, key: "new-onboarding", created_at: "2026-05-01T00:00:00Z" },
        ],
      },
    };
  };

  const batches: unknown[][] = [];
  const state = await connector.fetchEntityChunk({
    entity: "feature_flags",
    maxIterations: 5,
    batchSize: 100,
    rateLimitDelay: 0,
    onBatch: async rows => {
      batches.push(rows);
    },
  });

  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes("/api/projects/12345/feature_flags/"));
  assert.equal(batches.length, 1);
  assert.equal((batches[0][0] as { key: string }).key, "new-onboarding");
  assert.equal(state.hasMore, false);
  assert.equal(state.totalProcessed, 1);
}

async function testHogqlEntityStillWorks() {
  const connector = createConnector({
    queries: [{ name: "events_7d", query: "SELECT event FROM events" }],
  });

  // Stub axios post used by executeQuery
  const client = (connector as any).getHttpClient();
  client.post = async () => ({
    data: {
      columns: ["event"],
      results: [["pageview"], ["click"]],
    },
  });

  const batches: unknown[][] = [];
  const state = await connector.fetchEntityChunk({
    entity: "events_7d",
    maxIterations: 1,
    batchSize: 10,
    rateLimitDelay: 0,
    onBatch: async rows => {
      batches.push(rows);
    },
  });

  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [{ event: "pageview" }, { event: "click" }]);
  assert.equal(state.hasMore, false);
}

function testBuildEventsAndPersonsHogqlQueries() {
  const initialEvents = buildEventsHogqlQuery({
    batchSize: 500,
    lowerBoundIso: "2026-01-01T00:00:00.000Z",
    eventNames: ["$pageview", "user's_click"],
  });
  assert.ok(
    initialEvents.includes(
      "timestamp >= parseDateTime64BestEffort('2026-01-01T00:00:00.000Z', 6, 'UTC')",
    ),
  );
  assert.ok(initialEvents.includes("event IN ('$pageview', 'user\\'s_click')"));
  assert.ok(
    initialEvents.includes("ORDER BY timestamp ASC, toString(uuid) ASC"),
  );
  assert.ok(initialEvents.endsWith("LIMIT 500"));

  const keysetEvents = buildEventsHogqlQuery({
    batchSize: 250,
    lastTimestamp: "2026-01-02T10:00:00.000000Z",
    lastUuid: "uuid-1",
  });
  assert.ok(
    keysetEvents.includes(
      "timestamp > parseDateTime64BestEffort('2026-01-02T10:00:00.000000Z', 6, 'UTC')",
    ),
  );
  assert.ok(keysetEvents.includes("toString(uuid) > 'uuid-1'"));

  const personsSql = buildPersonsHogqlQuery({
    batchSize: 100,
    sinceIso: "2026-01-01T00:00:00.000Z",
    lastPersonId: "p-1",
    lastDistinctId: "d-1",
  });
  assert.ok(personsSql.includes("FROM person_distinct_ids"));
  assert.ok(
    personsSql.includes(
      "person.created_at >= parseDateTime64BestEffort('2026-01-01T00:00:00.000Z', 6, 'UTC')",
    ),
  );
  assert.ok(
    personsSql.includes(
      "(toString(person_id) > 'p-1' OR (toString(person_id) = 'p-1' AND distinct_id > 'd-1'))",
    ),
  );
  assert.ok(
    personsSql.includes("ORDER BY toString(person_id) ASC, distinct_id ASC"),
  );
}

async function testFetchEventsKeysetPaginatesAcrossChunks() {
  const connector = createConnector({
    start_date: "2026-01-01T00:00:00Z",
    event_names: "$pageview, lead_created",
  });
  const client = (connector as any).getHttpClient();
  const queries: string[] = [];

  const columns = [
    "uuid",
    "event",
    "distinct_id",
    "timestamp",
    "properties",
    "elements_chain",
    "person_id",
    "created_at",
  ];
  const pages = [
    [
      [
        "evt-1",
        "$pageview",
        "user-1",
        "2026-02-01T10:00:00.000000Z",
        '{"$current_url":"https://example.com"}',
        'button:attr__id="buy"',
        "person-1",
        "2026-02-01T10:00:01.000000Z",
      ],
      [
        "evt-2",
        "lead_created",
        "user-2",
        "2026-02-01T10:00:00.000000Z",
        '{"source":"crm"}',
        "",
        "person-2",
        "2026-02-01T10:00:02.000000Z",
      ],
    ],
    [
      [
        "evt-3",
        "$pageview",
        "user-1",
        "2026-02-01T11:00:00.000000Z",
        null,
        null,
        null,
        "2026-02-01T11:00:01.000000Z",
      ],
    ],
  ];

  client.post = async (_url: string, body: { query: { query: string } }) => {
    const idx = queries.length;
    queries.push(body.query.query);
    return { data: { columns, results: pages[idx] ?? [] } };
  };

  const rows: Record<string, unknown>[] = [];
  const first = await connector.fetchEntityChunk({
    entity: "events",
    maxIterations: 1,
    batchSize: 2,
    rateLimitDelay: 0,
    onBatch: async batch => {
      rows.push(...(batch as Record<string, unknown>[]));
    },
  });

  assert.equal(first.hasMore, true);
  assert.equal(first.metadata?.lastTimestamp, "2026-02-01T10:00:00.000000Z");
  assert.equal(first.metadata?.lastUuid, "evt-2");
  assert.ok(
    queries[0].includes(
      "timestamp >= parseDateTime64BestEffort('2026-01-01T00:00:00.000Z', 6, 'UTC')",
    ),
  );
  assert.ok(queries[0].includes("event IN ('$pageview', 'lead_created')"));

  const second = await connector.fetchEntityChunk({
    entity: "events",
    maxIterations: 5,
    batchSize: 2,
    rateLimitDelay: 0,
    state: first,
    onBatch: async batch => {
      rows.push(...(batch as Record<string, unknown>[]));
    },
  });

  assert.equal(second.hasMore, false);
  assert.equal(second.totalProcessed, 3);
  assert.equal(queries.length, 2);
  assert.ok(
    queries[1].includes(
      "timestamp > parseDateTime64BestEffort('2026-02-01T10:00:00.000000Z', 6, 'UTC')",
    ),
  );
  assert.ok(queries[1].includes("toString(uuid) > 'evt-2'"));

  assert.equal(rows.length, 3);
  assert.equal(rows[0].id, "evt-1");
  assert.equal(rows[0].uuid, "evt-1");
  assert.deepEqual(rows[0].properties, { $current_url: "https://example.com" });
  assert.equal(rows[0].elements_chain, 'button:attr__id="buy"');
  assert.equal(rows[0].elements, 'button:attr__id="buy"');
  assert.equal(rows[0].team_id, 12345);
  assert.equal(rows[2].properties, null);
  assert.equal(rows[2].person_id, null);
}

async function testFetchEventsIncrementalLookback() {
  const connector = createConnector({ events_lookback_minutes: 30 });
  const client = (connector as any).getHttpClient();
  const queries: string[] = [];

  client.post = async (_url: string, body: { query: { query: string } }) => {
    queries.push(body.query.query);
    return { data: { columns: ["uuid"], results: [] } };
  };

  await connector.fetchEntityChunk({
    entity: "events",
    since: new Date("2026-05-01T12:00:00.000Z"),
    maxIterations: 1,
    batchSize: 100,
    rateLimitDelay: 0,
    onBatch: async () => undefined,
  });

  assert.equal(queries.length, 1);
  assert.ok(
    queries[0].includes(
      "timestamp >= parseDateTime64BestEffort('2026-05-01T11:30:00.000Z', 6, 'UTC')",
    ),
  );
}

async function testFetchPersonsKeysetPaginatesAndAppliesSince() {
  const connector = createConnector();
  const client = (connector as any).getHttpClient();
  const queries: string[] = [];

  const columns = ["person_id", "distinct_id", "properties", "created_at"];
  const pages = [
    [
      [
        "p-001",
        "anon-1",
        '{"email":"a@example.com"}',
        "2026-03-01T00:00:00.000000Z",
      ],
      [
        "p-001",
        "user-1",
        '{"email":"a@example.com"}',
        "2026-03-01T00:00:00.000000Z",
      ],
    ],
    [
      [
        "p-002",
        "user-2",
        '{"email":"b@example.com"}',
        "2026-03-02T00:00:00.000000Z",
      ],
    ],
  ];

  client.post = async (_url: string, body: { query: { query: string } }) => {
    const idx = queries.length;
    queries.push(body.query.query);
    return { data: { columns, results: pages[idx] ?? [] } };
  };

  const rows: Record<string, unknown>[] = [];
  const since = new Date("2026-02-01T00:00:00.000Z");
  const first = await connector.fetchEntityChunk({
    entity: "persons",
    since,
    maxIterations: 1,
    batchSize: 2,
    rateLimitDelay: 0,
    onBatch: async batch => {
      rows.push(...(batch as Record<string, unknown>[]));
    },
  });

  assert.equal(first.hasMore, true);
  assert.equal(first.metadata?.lastPersonId, "p-001");
  assert.equal(first.metadata?.lastDistinctId, "user-1");

  const second = await connector.fetchEntityChunk({
    entity: "persons",
    since,
    maxIterations: 5,
    batchSize: 2,
    rateLimitDelay: 0,
    state: first,
    onBatch: async batch => {
      rows.push(...(batch as Record<string, unknown>[]));
    },
  });

  assert.equal(second.hasMore, false);
  assert.equal(second.totalProcessed, 3);
  assert.equal(queries.length, 2);
  assert.ok(
    queries[0].includes(
      "person.created_at >= parseDateTime64BestEffort('2026-02-01T00:00:00.000Z', 6, 'UTC')",
    ),
  );
  assert.ok(
    queries[1].includes(
      "(toString(person_id) > 'p-001' OR (toString(person_id) = 'p-001' AND distinct_id > 'user-1'))",
    ),
  );

  assert.equal(rows.length, 3);
  assert.equal(rows[0].id, "p-001:anon-1");
  assert.equal(rows[1].id, "p-001:user-1");
  assert.equal(rows[2].id, "p-002:user-2");
  assert.deepEqual(rows[0].properties, { email: "a@example.com" });
  assert.equal(rows[0].is_deleted, false);
  assert.equal(rows[0].team_id, 12345);
}

async function testScrubsApiKeyFromErrors() {
  assert.equal(
    scrubPosthogSecrets(
      "Auth failed for phx_secret_12345 and phc_proj_999 and custom_key",
      "custom_key",
    ),
    "Auth failed for [REDACTED] and [REDACTED] and [REDACTED]",
  );

  const connector = createConnector({ api_key: "phx_super_secret_token" });
  const client = (connector as any).getHttpClient();
  client.get = async () => {
    throw new Error("401 Unauthorized using phx_super_secret_token");
  };
  client.post = async () => {
    throw new Error("401 Unauthorized using phx_super_secret_token");
  };

  const result = await connector.testConnection();
  assert.equal(result.success, false);
  assert.ok(!String(result.details).includes("phx_super_secret_token"));
  assert.ok(String(result.details).includes("[REDACTED]"));
}

async function main() {
  testConfigValidationRequiresProjectAndKey();
  testBuiltinEntitiesAlwaysAvailable();
  testEntityMetadataIncludesSurveys();
  testSchemaResolution();
  testIncrementalCapabilitiesPerEntity();
  testTransferQueriesOptional();
  testBuildEventsAndPersonsHogqlQueries();
  await testFetchSurveysChunkPaginatesAndFiltersSince();
  await testFetchSurveyResponsesNestsAndAppliesSince();
  await testFetchSurveyResponsesResumesAcrossChunks();
  await testFetchFeatureFlagsChunkUsesEndpoint();
  await testHogqlEntityStillWorks();
  await testFetchEventsKeysetPaginatesAcrossChunks();
  await testFetchEventsIncrementalLookback();
  await testFetchPersonsKeysetPaginatesAndAppliesSince();
  await testScrubsApiKeyFromErrors();
}

main().catch((error: unknown) => {
  throw error;
});
