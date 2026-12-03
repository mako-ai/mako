import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import type { AxiosInstance } from "axios";
import {
  BingAdsConnector,
  buildDateWindows,
  parseConfiguredAccountIds,
} from "./connector";
import {
  BING_ADS_ENDPOINTS,
  BING_ADS_OAUTH_SCOPE,
  BingAdsClient,
} from "./client";
import {
  BING_ADS_ENTITIES,
  CAMPAIGN_PERFORMANCE_REPORT_COLUMNS,
  resolveBingAdsEntitySchema,
} from "./schema";
import { extractCsvFromZip, parseBingAdsReportCsv } from "./zip-csv";

const SECRETS = {
  client_secret: "super-secret-client-value-XYZ",
  refresh_token: "super-secret-refresh-token-ABC",
  developer_token: "DEV-TOKEN-999-SECRET",
  access_token: "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.secret-access-token",
};

/**
 * Build a minimal valid ZIP archive containing a single file for testing.
 */
function buildTestZip(
  fileName: string,
  content: string | Buffer,
  options: { method?: 0 | 8; useDataDescriptor?: boolean } = {},
): Buffer {
  const method = options.method ?? 8;
  const useDataDescriptor = options.useDataDescriptor ?? false;
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const compressed = method === 8 ? deflateRawSync(raw) : raw;
  const nameBuf = Buffer.from(fileName, "utf8");

  // Local file header (30 bytes + filename)
  const lfh = Buffer.alloc(30 + nameBuf.length);
  lfh.writeUInt32LE(0x04034b50, 0); // signature
  lfh.writeUInt16LE(20, 4); // version needed
  lfh.writeUInt16LE(useDataDescriptor ? 0x0008 : 0, 6); // general purpose bit flag
  lfh.writeUInt16LE(method, 8); // compression method
  lfh.writeUInt32LE(0, 14); // crc32 (unused by reader)
  lfh.writeUInt32LE(useDataDescriptor ? 0 : compressed.length, 18);
  lfh.writeUInt32LE(useDataDescriptor ? 0 : raw.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);
  nameBuf.copy(lfh, 30);

  const dataDescriptor = useDataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
  if (useDataDescriptor) {
    dataDescriptor.writeUInt32LE(0x08074b50, 0);
    dataDescriptor.writeUInt32LE(0, 4);
    dataDescriptor.writeUInt32LE(compressed.length, 8);
    dataDescriptor.writeUInt32LE(raw.length, 12);
  }

  const centralDirOffset =
    lfh.length + compressed.length + dataDescriptor.length;

  // Central directory header (46 bytes + filename)
  const cdh = Buffer.alloc(46 + nameBuf.length);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(useDataDescriptor ? 0x0008 : 0, 8);
  cdh.writeUInt16LE(method, 10);
  cdh.writeUInt32LE(0, 16); // crc32
  cdh.writeUInt32LE(compressed.length, 20);
  cdh.writeUInt32LE(raw.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt16LE(0, 30);
  cdh.writeUInt16LE(0, 32);
  cdh.writeUInt32LE(0, 42); // local header offset
  nameBuf.copy(cdh, 46);

  // End of central directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdh.length, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([lfh, compressed, dataDescriptor, cdh, eocd]);
}

function createConnector(config: Record<string, unknown> = {}) {
  return new BingAdsConnector({
    _id: "ds_bing_ads",
    name: "Bing Ads",
    type: "bing_ads",
    config: {
      client_id: "client-id-123",
      client_secret: SECRETS.client_secret,
      refresh_token: SECRETS.refresh_token,
      developer_token: SECRETS.developer_token,
      tenant_id: "common",
      ...config,
    },
    settings: {},
  } as any);
}

interface MockCall {
  method: "POST" | "GET";
  url: string;
  body?: unknown;
  headers?: Record<string, unknown>;
}

function createMockClient(
  handler: (call: MockCall) => Promise<unknown> | unknown,
  overrides: Partial<ConstructorParameters<typeof BingAdsClient>[0]> = {},
) {
  const calls: MockCall[] = [];
  const fakeHttp = {
    post: async (
      url: string,
      body?: unknown,
      config?: { headers?: Record<string, unknown> },
    ) => {
      const call: MockCall = {
        method: "POST",
        url,
        body,
        headers: config?.headers,
      };
      calls.push(call);
      const data = await handler(call);
      return { data, status: 200, headers: {} };
    },
    get: async (
      url: string,
      config?: { headers?: Record<string, unknown> },
    ) => {
      const call: MockCall = { method: "GET", url, headers: config?.headers };
      calls.push(call);
      const data = await handler(call);
      return { data, status: 200, headers: {} };
    },
  } as unknown as AxiosInstance;

  const client = new BingAdsClient({
    clientId: "client-id-123",
    clientSecret: SECRETS.client_secret,
    refreshToken: SECRETS.refresh_token,
    developerToken: SECRETS.developer_token,
    tenantId: "common",
    pollIntervalMs: 0,
    maxPollAttempts: 10,
    maxRetries: 0,
    sleep: async () => {},
    httpClient: fakeHttp,
    ...overrides,
  });

  return { client, calls };
}

function testConfigSchemaAndEncryptionMarkers() {
  const schema = BingAdsConnector.getConfigSchema();
  const byName = new Map(schema.fields.map(f => [f.name, f]));

  assert.equal(byName.get("client_id")?.required, true);
  assert.equal(byName.get("tenant_id")?.default, "common");
  assert.equal(byName.get("lookback_days")?.default, 7);

  for (const secretField of [
    "client_secret",
    "refresh_token",
    "developer_token",
  ]) {
    const field = byName.get(secretField);
    assert.ok(field, `missing field ${secretField}`);
    assert.equal(field.type, "password", `${secretField} must be password`);
    assert.equal(
      (field as { encrypted?: boolean }).encrypted,
      true,
      `${secretField} must be encrypted: true`,
    );
    assert.equal(field.required, true, `${secretField} must be required`);
  }
}

function testValidateConfig() {
  const valid = createConnector({ start_date: "2025-01-15", lookback_days: 7 });
  assert.deepEqual(valid.validateConfig(), { valid: true, errors: [] });

  const missing = createConnector({
    client_id: "",
    client_secret: "",
    refresh_token: "",
    developer_token: "",
  });
  const missingResult = missing.validateConfig();
  assert.equal(missingResult.valid, false);
  assert.ok(missingResult.errors.some(e => e.includes("client_id")));
  assert.ok(missingResult.errors.some(e => e.includes("client_secret")));
  assert.ok(missingResult.errors.some(e => e.includes("refresh_token")));
  assert.ok(missingResult.errors.some(e => e.includes("developer_token")));

  const badDate = createConnector({ start_date: "2025-02-30" });
  assert.equal(badDate.validateConfig().valid, false);

  const badLookback = createConnector({ lookback_days: -3 });
  assert.equal(badLookback.validateConfig().valid, false);
}

async function testMetadataEntitiesAndSchemas() {
  const connector = createConnector();
  const meta = connector.getMetadata();
  assert.equal(meta.name, "Bing Ads");
  assert.deepEqual(meta.supportedEntities, [...BING_ADS_ENTITIES]);
  assert.equal(connector.supportsResumableFetching(), true);

  const entityMeta = connector.getEntityMetadata();
  assert.equal(entityMeta.length, 6);
  for (const name of ["accounts", "campaigns", "ad_groups"]) {
    const em = entityMeta.find(e => e.name === name);
    assert.equal(em?.layoutSuggestion?.partitionField, "_syncedAt");
  }
  for (const name of [
    "account_performance_report_daily",
    "campaign_performance_report_daily",
    "ad_group_performance_report_daily",
  ]) {
    const em = entityMeta.find(e => e.name === name);
    assert.equal(em?.layoutSuggestion?.partitionField, "TimePeriod");
  }

  const campReportSchema = await connector.resolveSchema(
    "campaign_performance_report_daily",
  );
  assert.ok(campReportSchema);
  assert.deepEqual(campReportSchema.keyColumns, [
    "AccountId",
    "CampaignId",
    "TimePeriod",
    "DeviceType",
    "DeviceOS",
    "Network",
  ]);
  for (const col of CAMPAIGN_PERFORMANCE_REPORT_COLUMNS) {
    assert.ok(
      campReportSchema.fields[col],
      `campaign_performance_report_daily missing field ${col}`,
    );
  }

  assert.equal(await connector.resolveEntitySchema("nonexistent"), null);

  const caps = connector.getIncrementalCapabilities();
  assert.equal(caps.supported, true);
  assert.equal(caps.mode, "none");
  assert.equal(caps.perEntity?.accounts?.mode, "none");
  assert.equal(
    caps.perEntity?.campaign_performance_report_daily?.mode,
    "native",
  );
  assert.equal(
    caps.perEntity?.campaign_performance_report_daily?.anchorField,
    "TimePeriod",
  );
}

async function testOAuthTokenRefreshCachingAnd401Retry() {
  let tokenFetches = 0;
  let userCalls = 0;
  const { client, calls } = createMockClient(call => {
    if (call.url.includes("/oauth2/v2.0/token")) {
      tokenFetches++;
      const bodyStr = String(call.body);
      assert.ok(bodyStr.includes("grant_type=refresh_token"));
      assert.ok(
        bodyStr.includes(
          `scope=${encodeURIComponent(BING_ADS_OAUTH_SCOPE).replace(/%20/g, "+")}`,
        ),
      );
      return {
        access_token: `${SECRETS.access_token}-${tokenFetches}`,
        expires_in: 3600,
      };
    }
    if (call.url.endsWith("/User/Query")) {
      userCalls++;
      if (userCalls === 2) {
        const err = new Error("Unauthorized") as Error & { status?: number };
        err.status = 401;
        throw err;
      }
      return {
        User: { Id: 1, CustomerId: 9001, UserName: "ads@realadvisor.com" },
      };
    }
    throw new Error(`Unexpected call: ${call.url}`);
  });

  // First call fetches token and caches it.
  await client.getUser();
  assert.equal(tokenFetches, 1);

  // Second call hits 401 -> clears cache -> refreshes token -> retries and succeeds.
  const user = await client.getUser();
  assert.equal(user.User?.CustomerId, 9001);
  assert.equal(tokenFetches, 2);
  assert.equal(userCalls, 3);

  // Third call reuses cached token.
  await client.getUser();
  assert.equal(tokenFetches, 2);
  assert.ok(
    calls[0].url === `${BING_ADS_ENDPOINTS.oauthBase}/common/oauth2/v2.0/token`,
  );
}

async function testConnectionSuccessAndAutoDiscoverCustomerId() {
  const connector = createConnector();
  const { client } = createMockClient(call => {
    if (call.url.includes("/oauth2/v2.0/token")) {
      return { access_token: SECRETS.access_token, expires_in: 3600 };
    }
    if (call.url.endsWith("/User/Query")) {
      return {
        User: { Id: 10, CustomerId: 555123, UserName: "ops@example.com" },
      };
    }
    if (call.url.endsWith("/Accounts/Search")) {
      return { Accounts: [{ Id: 1001, Name: "FR Main" }] };
    }
    throw new Error(`Unexpected call: ${call.url}`);
  });
  connector.setClientForTesting(client);

  const result = await connector.testConnection();
  assert.equal(result.success, true);
  assert.equal(result.details?.customerId, "555123");
  assert.equal(result.details?.sampleAccountCount, 1);
}

async function testSecretScrubbingOnErrors() {
  const connector = createConnector();
  const { client } = createMockClient(call => {
    if (call.url.includes("/oauth2/v2.0/token")) {
      throw new Error(
        `AADSTS7000215 invalid client_secret=${SECRETS.client_secret} refresh=${SECRETS.refresh_token} dev=${SECRETS.developer_token}`,
      );
    }
    throw new Error(`Unexpected call: ${call.url}`);
  });
  connector.setClientForTesting(client);

  const result = await connector.testConnection();
  assert.equal(result.success, false);
  const detailsStr = String(result.details);
  assert.ok(!detailsStr.includes(SECRETS.client_secret));
  assert.ok(!detailsStr.includes(SECRETS.refresh_token));
  assert.ok(!detailsStr.includes(SECRETS.developer_token));
  assert.ok(detailsStr.includes("[REDACTED]"));
}

async function testFetchObjectEntitiesAccountsCampaignsAdGroups() {
  const connector = createConnector({ customer_id: "777" });
  const { client } = createMockClient(call => {
    if (call.url.includes("/oauth2/v2.0/token")) {
      return { access_token: SECRETS.access_token, expires_in: 3600 };
    }
    if (call.url.endsWith("/Accounts/Search")) {
      return {
        Accounts: [
          { Id: 101, Name: "Account A", CurrencyCode: "EUR" },
          { Id: 102, Name: "Account B", CurrencyCode: "CHF" },
        ],
      };
    }
    if (call.url.endsWith("/Campaigns/QueryByAccountId")) {
      const body = call.body as { AccountId: number };
      if (body.AccountId === 101) {
        return {
          Campaigns: [{ Id: 201, Name: "Search FR", Status: "Active" }],
        };
      }
      if (body.AccountId === 102) {
        return { Campaigns: [{ Id: 202, Name: "Brand CH", Status: "Paused" }] };
      }
    }
    if (call.url.endsWith("/AdGroups/QueryByCampaignId")) {
      const body = call.body as { CampaignId: number };
      return {
        AdGroups: [
          { Id: body.CampaignId * 10 + 1, Name: `AG for ${body.CampaignId}` },
        ],
      };
    }
    throw new Error(`Unexpected call: ${call.url}`);
  });
  connector.setClientForTesting(client);

  // 1. accounts
  const accounts: Record<string, unknown>[] = [];
  const accState = await connector.fetchEntityChunk({
    entity: "accounts",
    onBatch: async batch => {
      accounts.push(...batch);
    },
  });
  assert.equal(accState.hasMore, false);
  assert.equal(accounts.length, 2);
  assert.equal(accounts[0].Id, 101);

  // 2. campaigns with resumable chunking (maxIterations: 1)
  const campaigns: Record<string, unknown>[] = [];
  const c1 = await connector.fetchEntityChunk({
    entity: "campaigns",
    maxIterations: 1,
    onBatch: async batch => {
      campaigns.push(...batch);
    },
  });
  assert.equal(c1.hasMore, true);
  assert.equal(campaigns.length, 1);
  assert.equal(campaigns[0].AccountId, 101);

  const c2 = await connector.fetchEntityChunk({
    entity: "campaigns",
    maxIterations: 1,
    state: c1,
    onBatch: async batch => {
      campaigns.push(...batch);
    },
  });
  assert.equal(c2.hasMore, false);
  assert.equal(campaigns.length, 2);
  assert.equal(campaigns[1].AccountId, 102);

  // 3. ad_groups
  const adGroups: Record<string, unknown>[] = [];
  await connector.fetchEntity({
    entity: "ad_groups",
    onBatch: async batch => {
      adGroups.push(...batch);
    },
  });
  assert.equal(adGroups.length, 2);
  assert.equal(adGroups[0].CampaignId, 201);
  assert.equal(adGroups[0].AccountId, 101);
  assert.equal(adGroups[1].CampaignId, 202);
}

async function testFetchCampaignPerformanceReportDailyZipFlow() {
  const csv = [
    CAMPAIGN_PERFORMANCE_REPORT_COLUMNS.join(","),
    "2026-11-28,101,Account A,201,Search FR,Active,Search,EUR,Computer,Windows,Bing and Yahoo! search,123.45,50,1000,5.00%,4,890.50,2,950.00",
    "2026-11-29,101,Account A,201,Search FR,Active,Search,EUR,Smartphone,iOS,Syndicated search partners,42.10,12,300,--,0,0,0,0",
  ].join("\n");
  const zipBuf = buildTestZip("campaign_report.csv", csv, {
    method: 8,
    useDataDescriptor: true,
  });

  let pollCount = 0;
  let submittedBody: any = null;

  const connector = createConnector({
    customer_id: "777",
    account_ids: "101",
    start_date: "2026-11-25",
    lookback_days: 7,
  });
  const { client } = createMockClient(call => {
    if (call.url.includes("/oauth2/v2.0/token")) {
      return { access_token: SECRETS.access_token, expires_in: 3600 };
    }
    if (call.url.endsWith("/GenerateReport/Submit")) {
      submittedBody = call.body;
      return { ReportRequestId: "req-42" };
    }
    if (call.url.endsWith("/GenerateReport/Poll")) {
      pollCount++;
      if (pollCount === 1) {
        return { ReportRequestStatus: { Status: "Pending" } };
      }
      return {
        ReportRequestStatus: {
          Status: "Success",
          ReportDownloadUrl:
            "https://bingads.blob.core.windows.net/report.zip?sig=abc",
        },
      };
    }
    if (call.url.startsWith("https://bingads.blob.core.windows.net/")) {
      return zipBuf;
    }
    throw new Error(`Unexpected call: ${call.url}`);
  });
  connector.setClientForTesting(client);

  const rows: Record<string, unknown>[] = [];
  const state = await connector.fetchEntityChunk({
    entity: "campaign_performance_report_daily",
    since: new Date("2026-11-29T00:00:00Z"),
    onBatch: async batch => {
      rows.push(...batch);
    },
  });

  assert.equal(state.hasMore, false);
  assert.equal(pollCount, 2);
  assert.equal(
    submittedBody.ReportRequest.Type,
    "CampaignPerformanceReportRequest",
  );
  assert.deepEqual(submittedBody.ReportRequest.Scope.AccountIds, [101]);
  // since=2026-11-29 minus 7 lookback = 2026-11-22, clamped to start_date=2026-11-25
  assert.deepEqual(submittedBody.ReportRequest.Time.CustomDateRangeStart, {
    Year: 2026,
    Month: 11,
    Day: 25,
  });

  assert.equal(rows.length, 2);
  assert.equal(rows[0].TimePeriod, "2026-11-28");
  assert.equal(rows[0].AccountId, 101);
  assert.equal(rows[0].CampaignId, 201);
  assert.equal(rows[0].Spend, 123.45);
  assert.equal(rows[0].Clicks, 50);
  assert.equal(rows[0].Impressions, 1000);
  assert.equal(rows[0].Ctr, 0.05);
  assert.equal(rows[0].Conversions, 4);
  assert.equal(rows[0].Revenue, 890.5);
  assert.equal(rows[0].Assists, 2);
  assert.equal(rows[0].AllRevenue, 950);
  assert.equal(rows[1].Ctr, null);
}

async function testEmptyReportAndErrorStatus() {
  const connector = createConnector({
    customer_id: "777",
    account_ids: "101",
    start_date: "2026-12-01",
  });

  const { client: emptyClient } = createMockClient(call => {
    if (call.url.includes("/oauth2/v2.0/token")) {
      return { access_token: SECRETS.access_token, expires_in: 3600 };
    }
    if (call.url.endsWith("/GenerateReport/Submit")) {
      return { ReportRequestId: "req-empty" };
    }
    if (call.url.endsWith("/GenerateReport/Poll")) {
      return {
        ReportRequestStatus: { Status: "Success", ReportDownloadUrl: null },
      };
    }
    throw new Error(`Unexpected call: ${call.url}`);
  });
  connector.setClientForTesting(emptyClient);

  const rows: Record<string, unknown>[] = [];
  const state = await connector.fetchEntityChunk({
    entity: "account_performance_report_daily",
    onBatch: async batch => {
      rows.push(...batch);
    },
  });
  assert.equal(rows.length, 0);
  assert.equal(state.hasMore, false);

  const { client: errClient } = createMockClient(call => {
    if (call.url.includes("/oauth2/v2.0/token")) {
      return { access_token: SECRETS.access_token, expires_in: 3600 };
    }
    if (call.url.endsWith("/GenerateReport/Submit")) {
      return { ReportRequestId: "req-err" };
    }
    if (call.url.endsWith("/GenerateReport/Poll")) {
      return { ReportRequestStatus: { Status: "Error" } };
    }
    throw new Error(`Unexpected call: ${call.url}`);
  });
  connector.setClientForTesting(errClient);

  await assert.rejects(
    () =>
      connector.fetchEntityChunk({
        entity: "ad_group_performance_report_daily",
        onBatch: async () => {},
      }),
    /Status=Error/,
  );
}

function testZipAndCsvEdgeCases() {
  const sampleCsv = "\uFEFFTimePeriod,AccountId,Spend\n2026-12-01,101,10.5\n";

  // Stored ZIP (method 0)
  const storedZip = buildTestZip("report.csv", sampleCsv, { method: 0 });
  assert.equal(
    extractCsvFromZip(storedZip),
    "TimePeriod,AccountId,Spend\n2026-12-01,101,10.5\n",
  );

  // Plain CSV fallback
  assert.equal(
    extractCsvFromZip(Buffer.from(sampleCsv, "utf8")),
    "TimePeriod,AccountId,Spend\n2026-12-01,101,10.5\n",
  );

  const schema = resolveBingAdsEntitySchema("account_performance_report_daily");
  assert.ok(schema);
  const parsed = parseBingAdsReportCsv(sampleCsv, schema.fields);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].AccountId, 101);
  assert.equal(parsed[0].Spend, 10.5);
}

function testDateRangeLookbackAndWindowing() {
  const connector = createConnector({
    start_date: "2026-10-01",
    lookback_days: 7,
  });
  const now = new Date("2026-12-03T12:00:00Z");

  // Full sync uses configured start_date
  assert.deepEqual(connector.computeReportDateRange(undefined, now), {
    startDate: "2026-10-01",
    endDate: "2026-12-03",
  });

  // Incremental sync subtracts lookback_days from since
  assert.deepEqual(
    connector.computeReportDateRange(new Date("2026-11-20T00:00:00Z"), now),
    {
      startDate: "2026-11-13",
      endDate: "2026-12-03",
    },
  );

  // Incremental sync clamps to configured start_date
  assert.deepEqual(
    connector.computeReportDateRange(new Date("2026-10-03T00:00:00Z"), now),
    {
      startDate: "2026-10-01",
      endDate: "2026-12-03",
    },
  );

  // Default start_date is 30 days before now
  const defaultConnector = createConnector();
  assert.deepEqual(defaultConnector.computeReportDateRange(undefined, now), {
    startDate: "2026-11-03",
    endDate: "2026-12-03",
  });

  // Multi-window splitting
  const windows = buildDateWindows("2026-10-01", "2026-12-03", 31);
  assert.deepEqual(windows, [
    { start: "2026-10-01", end: "2026-10-31" },
    { start: "2026-11-01", end: "2026-12-01" },
    { start: "2026-12-02", end: "2026-12-03" },
  ]);

  assert.deepEqual(parseConfiguredAccountIds(" 101 , 102, , 103 "), [
    "101",
    "102",
    "103",
  ]);
}

function testNormalizeBackfillRecord() {
  const connector = createConnector();

  const acc = connector.normalizeBackfillRecord("accounts", {
    Id: 101,
    Name: "Main",
    LastModifiedTime: "2026-12-01T10:00:00Z",
  });
  assert.ok(acc);
  assert.equal(acc.recordId, "101");
  assert.equal(acc.sourceTs.toISOString(), "2026-12-01T10:00:00.000Z");

  const rep = connector.normalizeBackfillRecord(
    "campaign_performance_report_daily",
    {
      AccountId: 101,
      CampaignId: 201,
      TimePeriod: "2026-11-28",
      DeviceType: "Computer",
      DeviceOS: "Windows",
      Network: "Bing and Yahoo! search",
      Spend: 12.34,
    },
  );
  assert.ok(rep);
  assert.equal(
    rep.recordId,
    "101|201|2026-11-28|Computer|Windows|Bing and Yahoo! search",
  );
  assert.equal(rep.sourceTs.toISOString(), "2026-11-28T00:00:00.000Z");
}

async function main() {
  testConfigSchemaAndEncryptionMarkers();
  testValidateConfig();
  await testMetadataEntitiesAndSchemas();
  await testOAuthTokenRefreshCachingAnd401Retry();
  await testConnectionSuccessAndAutoDiscoverCustomerId();
  await testSecretScrubbingOnErrors();
  await testFetchObjectEntitiesAccountsCampaignsAdGroups();
  await testFetchCampaignPerformanceReportDailyZipFlow();
  await testEmptyReportAndErrorStatus();
  testZipAndCsvEdgeCases();
  testDateRangeLookbackAndWindowing();
  testNormalizeBackfillRecord();
  console.info("BingAdsConnector tests passed");
}

main().catch((error: unknown) => {
  throw error;
});
