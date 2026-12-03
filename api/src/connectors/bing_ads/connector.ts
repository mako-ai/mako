import {
  BaseConnector,
  type ConnectionTestResult,
  type ConnectorEntitySchema,
  type EntityMetadata,
  type FetchOptions,
  type FetchState,
  type IncrementalCapabilities,
  type NormalizedCdcRecord,
  type ResumableFetchOptions,
} from "../base/BaseConnector";
import { loggers } from "../../logging";
import {
  BingAdsClient,
  type BingAdsDateParts,
  type BingAdsUserResponse,
} from "./client";
import {
  BING_ADS_ENTITIES,
  BING_ADS_ENTITY_SCHEMAS,
  type BingAdsReportEntity,
  isBingAdsEntity,
  isBingAdsReportEntity,
  REPORT_ENTITY_CONFIG,
  resolveBingAdsEntitySchema,
} from "./schema";
import { extractCsvFromZip, parseBingAdsReportCsv } from "./zip-csv";

const logger = loggers.connector("bing_ads");

const DEFAULT_LOOKBACK_DAYS = 7;
const DEFAULT_START_LOOKBACK_DAYS = 30;
const ACCOUNTS_PAGE_SIZE = 100;
const MAX_REPORT_WINDOW_DAYS = 31;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface DateWindow {
  start: string; // YYYY-MM-DD
  end: string; // YYYY-MM-DD
}

function toUtcDateString(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseUtcDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function addDaysUtc(dateStr: string, days: number): string {
  const dt = parseUtcDate(dateStr);
  dt.setUTCDate(dt.getUTCDate() + days);
  return toUtcDateString(dt);
}

function toBingDateParts(dateStr: string): BingAdsDateParts {
  const [Year, Month, Day] = dateStr.split("-").map(Number);
  return { Year, Month, Day };
}

/**
 * Split an inclusive `[startDate, endDate]` range into consecutive windows
 * of at most `maxWindowDays` days each.
 */
export function buildDateWindows(
  startDate: string,
  endDate: string,
  maxWindowDays: number = MAX_REPORT_WINDOW_DAYS,
): DateWindow[] {
  if (startDate > endDate) {
    return [];
  }
  const windows: DateWindow[] = [];
  let cursor = startDate;
  while (cursor <= endDate) {
    const candidateEnd = addDaysUtc(cursor, maxWindowDays - 1);
    const windowEnd = candidateEnd < endDate ? candidateEnd : endDate;
    windows.push({ start: cursor, end: windowEnd });
    cursor = addDaysUtc(windowEnd, 1);
  }
  return windows;
}

export function parseConfiguredAccountIds(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map(v => String(v ?? "").trim()).filter(v => v.length > 0);
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map(v => v.trim())
      .filter(v => v.length > 0);
  }
  return [];
}

function isValidCalendarDate(dateStr: string): boolean {
  if (!DATE_RE.test(dateStr)) return false;
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export class BingAdsConnector extends BaseConnector {
  private client: BingAdsClient | null = null;
  private discoveredCustomerId: string | null = null;

  static getConfigSchema() {
    return {
      fields: [
        {
          name: "client_id",
          label: "OAuth Client ID",
          type: "string",
          required: true,
          helperText:
            "Microsoft Entra ID (Azure AD) application (client) ID registered for Microsoft Advertising API",
        },
        {
          name: "client_secret",
          label: "OAuth Client Secret",
          type: "password",
          encrypted: true,
          required: true,
          helperText: "Client secret for the Microsoft Entra ID application",
        },
        {
          name: "refresh_token",
          label: "OAuth Refresh Token",
          type: "password",
          encrypted: true,
          required: true,
          helperText:
            "OAuth2 refresh token authorized with scope https://ads.microsoft.com/msads.manage offline_access",
        },
        {
          name: "developer_token",
          label: "Developer Token",
          type: "password",
          encrypted: true,
          required: true,
          helperText: "Microsoft Advertising API developer token",
        },
        {
          name: "tenant_id",
          label: "Tenant ID",
          type: "string",
          required: false,
          default: "common",
          helperText:
            'Microsoft Entra tenant ID (defaults to "common" for multi-tenant / personal Microsoft accounts)',
        },
        {
          name: "customer_id",
          label: "Customer ID",
          type: "string",
          required: false,
          helperText:
            "Optional Microsoft Advertising Customer ID. Auto-discovered via Customer Management API if omitted.",
        },
        {
          name: "account_ids",
          label: "Account IDs",
          type: "string",
          required: false,
          helperText:
            "Optional comma-separated list of Account IDs to sync. If omitted, all accounts for the customer are discovered.",
        },
        {
          name: "start_date",
          label: "Start Date",
          type: "string",
          required: false,
          placeholder: "2025-01-01",
          helperText:
            "Initial report start date in YYYY-MM-DD format (defaults to 30 days ago)",
        },
        {
          name: "lookback_days",
          label: "Lookback Days",
          type: "number",
          required: false,
          default: DEFAULT_LOOKBACK_DAYS,
          helperText:
            "Number of days to re-fetch on incremental syncs to capture Bing Ads attribution/click restatements (default: 7)",
        },
      ],
    };
  }

  getMetadata() {
    return {
      name: "Bing Ads",
      version: "1.0.0",
      description:
        "Microsoft Advertising (Bing Ads) API v13 connector for accounts, campaigns, ad groups, and daily performance reports",
      supportedEntities: this.getAvailableEntities(),
    };
  }

  validateConfig(): { valid: boolean; errors: string[] } {
    const base = super.validateConfig();
    const errors = [...base.errors];
    const config = (this.sourceConnection.config || {}) as Record<
      string,
      unknown
    >;

    if (!String(config.client_id ?? "").trim()) {
      errors.push("Bing Ads client_id is required");
    }
    if (!String(config.client_secret ?? "").trim()) {
      errors.push("Bing Ads client_secret is required");
    }
    if (!String(config.refresh_token ?? "").trim()) {
      errors.push("Bing Ads refresh_token is required");
    }
    if (!String(config.developer_token ?? "").trim()) {
      errors.push("Bing Ads developer_token is required");
    }

    const startDate = String(config.start_date ?? "").trim();
    if (startDate && !isValidCalendarDate(startDate)) {
      errors.push("Bing Ads start_date must be a valid YYYY-MM-DD date");
    }

    if (
      config.lookback_days !== undefined &&
      config.lookback_days !== null &&
      config.lookback_days !== ""
    ) {
      const lookback = Number(config.lookback_days);
      if (
        !Number.isFinite(lookback) ||
        lookback < 0 ||
        !Number.isInteger(lookback)
      ) {
        errors.push("Bing Ads lookback_days must be a non-negative integer");
      }
    }

    return { valid: errors.length === 0, errors };
  }

  protected getClient(): BingAdsClient {
    if (!this.client) {
      const config = (this.sourceConnection.config || {}) as Record<
        string,
        unknown
      >;
      this.client = new BingAdsClient({
        clientId: String(config.client_id ?? "").trim(),
        clientSecret: String(config.client_secret ?? "").trim(),
        refreshToken: String(config.refresh_token ?? "").trim(),
        developerToken: String(config.developer_token ?? "").trim(),
        tenantId: String(config.tenant_id ?? "common").trim() || "common",
        timeoutMs: this.sourceConnection.settings?.timeout_ms || 30_000,
        sleep: ms => this.sleep(ms),
      });
    }
    return this.client;
  }

  /** Test seam for injecting a mocked `BingAdsClient`. */
  setClientForTesting(client: BingAdsClient): void {
    this.client = client;
  }

  private getLookbackDays(): number {
    const raw = (this.sourceConnection.config as Record<string, unknown>)
      ?.lookback_days;
    if (raw === undefined || raw === null || raw === "") {
      return DEFAULT_LOOKBACK_DAYS;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0
      ? Math.trunc(parsed)
      : DEFAULT_LOOKBACK_DAYS;
  }

  private getConfiguredStartDate(now: Date = new Date()): string {
    const raw = String(
      (this.sourceConnection.config as Record<string, unknown>)?.start_date ??
        "",
    ).trim();
    if (raw && isValidCalendarDate(raw)) {
      return raw;
    }
    return addDaysUtc(toUtcDateString(now), -DEFAULT_START_LOOKBACK_DAYS);
  }

  /**
   * Compute inclusive `[startDate, endDate]` for a daily performance report,
   * applying `lookback_days` when `since` is supplied for incremental syncs.
   */
  computeReportDateRange(
    since?: Date,
    now: Date = new Date(),
  ): { startDate: string; endDate: string } {
    const todayUtc = toUtcDateString(now);
    const configuredStart = this.getConfiguredStartDate(now);

    if (!since) {
      const startDate =
        configuredStart <= todayUtc ? configuredStart : todayUtc;
      return { startDate, endDate: todayUtc };
    }

    const lookbackDays = this.getLookbackDays();
    const sinceDate = toUtcDateString(since);
    let startDate = addDaysUtc(sinceDate, -lookbackDays);

    const rawConfigured = String(
      (this.sourceConnection.config as Record<string, unknown>)?.start_date ??
        "",
    ).trim();
    if (
      rawConfigured &&
      isValidCalendarDate(rawConfigured) &&
      startDate < rawConfigured
    ) {
      startDate = rawConfigured;
    }

    if (startDate > todayUtc) {
      startDate = todayUtc;
    }

    return { startDate, endDate: todayUtc };
  }

  private extractCustomerIdFromUser(
    userResp: BingAdsUserResponse,
  ): string | null {
    const direct = userResp.User?.CustomerId;
    if (direct !== undefined && direct !== null && String(direct).trim()) {
      return String(direct).trim();
    }
    const roleCustomer = userResp.CustomerRoles?.find(
      r => r.CustomerId !== undefined && r.CustomerId !== null,
    )?.CustomerId;
    if (roleCustomer !== undefined && roleCustomer !== null) {
      return String(roleCustomer).trim();
    }
    return null;
  }

  private async resolveCustomerId(): Promise<string> {
    const configured = String(
      (this.sourceConnection.config as Record<string, unknown>)?.customer_id ??
        "",
    ).trim();
    if (configured) {
      return configured;
    }
    if (this.discoveredCustomerId) {
      return this.discoveredCustomerId;
    }
    const userResp = await this.getClient().getUser();
    const discovered = this.extractCustomerIdFromUser(userResp);
    if (!discovered) {
      throw new Error(
        "Unable to auto-discover Bing Ads customer_id from GetUser response; please specify customer_id in configuration",
      );
    }
    this.discoveredCustomerId = discovered;
    return discovered;
  }

  private async resolveAccountIds(customerId: string): Promise<string[]> {
    const configured = parseConfiguredAccountIds(
      (this.sourceConnection.config as Record<string, unknown>)?.account_ids,
    );
    if (configured.length > 0) {
      return configured;
    }

    const client = this.getClient();
    const accountIds: string[] = [];
    for (let page = 0; ; page++) {
      const accounts = await client.searchAccounts(
        customerId,
        page,
        ACCOUNTS_PAGE_SIZE,
      );
      for (const account of accounts) {
        if (account.Id !== undefined && account.Id !== null) {
          accountIds.push(String(account.Id));
        }
      }
      if (accounts.length < ACCOUNTS_PAGE_SIZE) {
        break;
      }
    }
    return accountIds;
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const validation = this.validateConfig();
    if (!validation.valid) {
      return {
        success: false,
        message: "Invalid configuration",
        details: validation.errors,
      };
    }

    const client = this.getClient();
    try {
      const userResp = await client.getUser();
      const configuredCustomerId = String(
        (this.sourceConnection.config as Record<string, unknown>)
          ?.customer_id ?? "",
      ).trim();
      const customerId =
        configuredCustomerId || this.extractCustomerIdFromUser(userResp);

      if (!customerId) {
        return {
          success: false,
          message:
            "Authenticated with Microsoft Advertising, but could not determine customer_id",
        };
      }

      const accounts = await client.searchAccounts(customerId, 0, 10);
      return {
        success: true,
        message:
          "Successfully connected to Microsoft Advertising (Bing Ads) API",
        details: {
          customerId,
          userName: userResp.User?.UserName,
          sampleAccountCount: accounts.length,
        },
      };
    } catch (error) {
      const safe = client.formatSafeError(
        error,
        "Failed to connect to Microsoft Advertising (Bing Ads) API",
      );
      logger.warn("Bing Ads testConnection failed", { error: safe.message });
      return {
        success: false,
        message: "Failed to connect to Microsoft Advertising (Bing Ads) API",
        details: safe.message,
      };
    }
  }

  getAvailableEntities(): string[] {
    return [...BING_ADS_ENTITIES];
  }

  getEntityMetadata(): EntityMetadata[] {
    return [
      {
        name: "accounts",
        label: "Accounts",
        description: "Microsoft Advertising accounts under the customer",
        layoutSuggestion: {
          partitionField: "_syncedAt",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "Id"],
        },
      },
      {
        name: "campaigns",
        label: "Campaigns",
        description: "Campaigns across synced Bing Ads accounts",
        layoutSuggestion: {
          partitionField: "_syncedAt",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "AccountId", "Id"],
        },
      },
      {
        name: "ad_groups",
        label: "Ad Groups",
        description: "Ad groups across synced Bing Ads campaigns",
        layoutSuggestion: {
          partitionField: "_syncedAt",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "AccountId", "CampaignId", "Id"],
        },
      },
      {
        name: "account_performance_report_daily",
        label: "Account Performance Report (Daily)",
        description:
          "Daily account-level performance metrics (spend, clicks, impressions, conversions, revenue)",
        layoutSuggestion: {
          partitionField: "TimePeriod",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "AccountId"],
        },
      },
      {
        name: "campaign_performance_report_daily",
        label: "Campaign Performance Report (Daily)",
        description:
          "Daily campaign-level performance metrics segmented by device type, device OS, and network",
        layoutSuggestion: {
          partitionField: "TimePeriod",
          partitionGranularity: "day",
          clusterFields: ["_dataSourceId", "AccountId", "CampaignId"],
        },
      },
      {
        name: "ad_group_performance_report_daily",
        label: "Ad Group Performance Report (Daily)",
        description:
          "Daily ad group-level performance metrics segmented by device type and network",
        layoutSuggestion: {
          partitionField: "TimePeriod",
          partitionGranularity: "day",
          clusterFields: [
            "_dataSourceId",
            "AccountId",
            "CampaignId",
            "AdGroupId",
          ],
        },
      },
    ];
  }

  async resolveSchema(entity: string): Promise<ConnectorEntitySchema | null> {
    return resolveBingAdsEntitySchema(entity);
  }

  /** Alias matching connector helper convention. */
  async resolveEntitySchema(
    entity: string,
  ): Promise<ConnectorEntitySchema | null> {
    return this.resolveSchema(entity);
  }

  getIncrementalCapabilities(): IncrementalCapabilities {
    return {
      supported: true,
      mode: "none",
      perEntity: {
        accounts: { mode: "none" },
        campaigns: { mode: "none" },
        ad_groups: { mode: "none" },
        account_performance_report_daily: {
          mode: "native",
          anchorField: "TimePeriod",
        },
        campaign_performance_report_daily: {
          mode: "native",
          anchorField: "TimePeriod",
        },
        ad_group_performance_report_daily: {
          mode: "native",
          anchorField: "TimePeriod",
        },
      },
      warning:
        "Daily performance reports filter natively by TimePeriod with a configurable lookback_days restatement window; object entities (accounts, campaigns, ad_groups) always fetch full snapshots.",
    };
  }

  supportsResumableFetching(): boolean {
    return true;
  }

  async fetchEntity(options: FetchOptions): Promise<void> {
    await this.fetchEntityChunk({
      ...options,
      maxIterations: Number.MAX_SAFE_INTEGER,
    });
  }

  async fetchEntityChunk(options: ResumableFetchOptions): Promise<FetchState> {
    const { entity } = options;
    if (!isBingAdsEntity(entity)) {
      throw new Error(`Unsupported Bing Ads entity: ${entity}`);
    }

    if (entity === "accounts") {
      return this.fetchAccountsChunk(options);
    }
    if (entity === "campaigns") {
      return this.fetchCampaignsChunk(options);
    }
    if (entity === "ad_groups") {
      return this.fetchAdGroupsChunk(options);
    }
    if (isBingAdsReportEntity(entity)) {
      return this.fetchReportChunk(entity, options);
    }

    throw new Error(`Unsupported Bing Ads entity: ${entity}`);
  }

  private async emitInBatches(
    records: Record<string, unknown>[],
    batchSize: number,
    onBatch: FetchOptions["onBatch"],
  ): Promise<void> {
    if (records.length === 0) return;
    const size = Math.max(1, batchSize);
    for (let i = 0; i < records.length; i += size) {
      await onBatch(records.slice(i, i + size));
    }
  }

  private async fetchAccountsChunk(
    options: ResumableFetchOptions,
  ): Promise<FetchState> {
    const {
      onBatch,
      onProgress,
      onLog,
      batchSize = this.getBatchSize(),
      maxIterations = 10,
      state,
    } = options;

    const client = this.getClient();
    const customerId =
      (state?.metadata?.customerId as string | undefined) ??
      (await this.resolveCustomerId());
    const allowedAccountIds = new Set(
      parseConfiguredAccountIds(
        (this.sourceConnection.config as Record<string, unknown>)?.account_ids,
      ),
    );

    let page = state?.page ?? 0;
    let totalProcessed = state?.totalProcessed ?? 0;
    let iterationsInChunk = 0;
    let hasMore = true;

    while (iterationsInChunk < maxIterations && hasMore) {
      const accounts = await client.searchAccounts(
        customerId,
        page,
        ACCOUNTS_PAGE_SIZE,
      );
      iterationsInChunk++;

      const filtered =
        allowedAccountIds.size > 0
          ? accounts.filter(a => allowedAccountIds.has(String(a.Id ?? "")))
          : accounts;

      if (filtered.length > 0) {
        await this.emitInBatches(filtered, batchSize, onBatch);
        totalProcessed += filtered.length;
        onProgress?.(totalProcessed);
      }

      if (accounts.length < ACCOUNTS_PAGE_SIZE) {
        hasMore = false;
      } else {
        page++;
      }
    }

    onLog?.("info", `Fetched Bing Ads accounts chunk`, {
      customerId,
      totalProcessed,
      hasMore,
      iterationsInChunk,
    });

    return {
      page,
      totalProcessed,
      hasMore,
      iterationsInChunk,
      metadata: { customerId },
    };
  }

  private async fetchCampaignsChunk(
    options: ResumableFetchOptions,
  ): Promise<FetchState> {
    const {
      onBatch,
      onProgress,
      onLog,
      batchSize = this.getBatchSize(),
      maxIterations = 10,
      state,
    } = options;

    const client = this.getClient();
    const customerId =
      (state?.metadata?.customerId as string | undefined) ??
      (await this.resolveCustomerId());
    const accountIds: string[] =
      (state?.metadata?.accountIds as string[] | undefined) ??
      (await this.resolveAccountIds(customerId));

    let accountIndex = (state?.offset as number | undefined) ?? 0;
    let totalProcessed = state?.totalProcessed ?? 0;
    let iterationsInChunk = 0;

    while (
      accountIndex < accountIds.length &&
      iterationsInChunk < maxIterations
    ) {
      const accountId = accountIds[accountIndex];
      const campaigns = await client.getCampaignsByAccountId(
        customerId,
        accountId,
      );
      iterationsInChunk++;
      accountIndex++;

      const numericAccountId = Number(accountId);
      const enriched = campaigns.map(c => ({
        ...c,
        AccountId:
          c.AccountId ??
          (Number.isFinite(numericAccountId) ? numericAccountId : accountId),
      }));

      if (enriched.length > 0) {
        await this.emitInBatches(enriched, batchSize, onBatch);
        totalProcessed += enriched.length;
        onProgress?.(totalProcessed);
      }
    }

    const hasMore = accountIndex < accountIds.length;
    onLog?.("info", `Fetched Bing Ads campaigns chunk`, {
      customerId,
      accountsProcessed: accountIndex,
      totalAccounts: accountIds.length,
      totalProcessed,
      hasMore,
    });

    return {
      offset: accountIndex,
      totalProcessed,
      hasMore,
      iterationsInChunk,
      metadata: { customerId, accountIds },
    };
  }

  private async fetchAdGroupsChunk(
    options: ResumableFetchOptions,
  ): Promise<FetchState> {
    const {
      onBatch,
      onProgress,
      onLog,
      batchSize = this.getBatchSize(),
      maxIterations = 10,
      state,
    } = options;

    const client = this.getClient();
    const customerId =
      (state?.metadata?.customerId as string | undefined) ??
      (await this.resolveCustomerId());

    let campaignRefs: Array<{ accountId: string; campaignId: string }> =
      state?.metadata?.campaignRefs;

    if (!campaignRefs) {
      const accountIds = await this.resolveAccountIds(customerId);
      campaignRefs = [];
      for (const accountId of accountIds) {
        const campaigns = await client.getCampaignsByAccountId(
          customerId,
          accountId,
        );
        for (const campaign of campaigns) {
          if (campaign.Id !== undefined && campaign.Id !== null) {
            campaignRefs.push({
              accountId,
              campaignId: String(campaign.Id),
            });
          }
        }
      }
    }

    let refIndex = (state?.offset as number | undefined) ?? 0;
    let totalProcessed = state?.totalProcessed ?? 0;
    let iterationsInChunk = 0;

    while (
      refIndex < campaignRefs.length &&
      iterationsInChunk < maxIterations
    ) {
      const { accountId, campaignId } = campaignRefs[refIndex];
      const adGroups = await client.getAdGroupsByCampaignId(
        customerId,
        accountId,
        campaignId,
      );
      iterationsInChunk++;
      refIndex++;

      const numericAccountId = Number(accountId);
      const numericCampaignId = Number(campaignId);
      const enriched = adGroups.map(ag => ({
        ...ag,
        AccountId:
          ag.AccountId ??
          (Number.isFinite(numericAccountId) ? numericAccountId : accountId),
        CampaignId:
          ag.CampaignId ??
          (Number.isFinite(numericCampaignId) ? numericCampaignId : campaignId),
      }));

      if (enriched.length > 0) {
        await this.emitInBatches(enriched, batchSize, onBatch);
        totalProcessed += enriched.length;
        onProgress?.(totalProcessed);
      }
    }

    const hasMore = refIndex < campaignRefs.length;
    onLog?.("info", `Fetched Bing Ads ad_groups chunk`, {
      customerId,
      campaignsProcessed: refIndex,
      totalCampaigns: campaignRefs.length,
      totalProcessed,
      hasMore,
    });

    return {
      offset: refIndex,
      totalProcessed,
      hasMore,
      iterationsInChunk,
      metadata: { customerId, campaignRefs },
    };
  }

  private async fetchReportChunk(
    entity: BingAdsReportEntity,
    options: ResumableFetchOptions,
  ): Promise<FetchState> {
    const {
      onBatch,
      onProgress,
      onLog,
      since,
      batchSize = this.getBatchSize(),
      maxIterations = 10,
      state,
    } = options;

    const client = this.getClient();
    const customerId =
      (state?.metadata?.customerId as string | undefined) ??
      (await this.resolveCustomerId());
    const accountIds: string[] =
      (state?.metadata?.accountIds as string[] | undefined) ??
      (await this.resolveAccountIds(customerId));

    const numericAccountIds = accountIds
      .map(id => Number(id))
      .filter(id => Number.isFinite(id));

    if (numericAccountIds.length === 0) {
      onLog?.(
        "info",
        `No Bing Ads accounts found for ${entity}; skipping report`,
      );
      return {
        totalProcessed: state?.totalProcessed ?? 0,
        hasMore: false,
        iterationsInChunk: 0,
        cursor: state?.cursor,
        metadata: { customerId, accountIds, windows: [] },
      };
    }

    let windows: DateWindow[] = state?.metadata?.windows;
    if (!windows) {
      const { startDate, endDate } = this.computeReportDateRange(since);
      windows = buildDateWindows(startDate, endDate, MAX_REPORT_WINDOW_DAYS);
    }

    const reportConfig = REPORT_ENTITY_CONFIG[entity];
    const schemaFields = BING_ADS_ENTITY_SCHEMAS[entity].fields;

    let windowIndex = (state?.offset as number | undefined) ?? 0;
    let totalProcessed = state?.totalProcessed ?? 0;
    let latestCursor = state?.cursor;
    let iterationsInChunk = 0;

    while (windowIndex < windows.length && iterationsInChunk < maxIterations) {
      const win = windows[windowIndex];
      const reportRequestId = await client.submitGenerateReport({
        customerId,
        accountIds: numericAccountIds,
        reportRequestType: reportConfig.reportRequestType,
        columns: reportConfig.columns,
        startDate: toBingDateParts(win.start),
        endDate: toBingDateParts(win.end),
      });

      const downloadUrl = await client.waitForReportDownloadUrl(
        customerId,
        reportRequestId,
      );

      iterationsInChunk++;
      windowIndex++;

      if (downloadUrl) {
        const archiveBuffer = await client.downloadReport(downloadUrl);
        const csvText = extractCsvFromZip(archiveBuffer);
        const records = parseBingAdsReportCsv(csvText, schemaFields);

        for (const rec of records) {
          const tp = rec.TimePeriod;
          if (typeof tp === "string" && (!latestCursor || tp > latestCursor)) {
            latestCursor = tp;
          }
        }

        if (records.length > 0) {
          await this.emitInBatches(records, batchSize, onBatch);
          totalProcessed += records.length;
          onProgress?.(totalProcessed);
        }
      }

      if (!latestCursor || win.end > latestCursor) {
        latestCursor = win.end;
      }
    }

    const hasMore = windowIndex < windows.length;
    onLog?.("info", `Fetched Bing Ads report chunk for ${entity}`, {
      customerId,
      windowsProcessed: windowIndex,
      totalWindows: windows.length,
      totalProcessed,
      cursor: latestCursor,
      hasMore,
    });

    return {
      offset: windowIndex,
      cursor: latestCursor,
      totalProcessed,
      hasMore,
      iterationsInChunk,
      metadata: { customerId, accountIds, windows },
    };
  }

  override normalizeBackfillRecord(
    entity: string,
    record: Record<string, unknown>,
  ): NormalizedCdcRecord | null {
    const schema = resolveBingAdsEntitySchema(entity);
    let recordId = "";

    if (schema?.keyColumns?.length) {
      const parts = schema.keyColumns.map(col => record[col]);
      if (parts.every(v => v !== undefined && v !== null && String(v) !== "")) {
        recordId = parts.map(v => String(v)).join("|");
      }
    }

    if (!recordId) {
      recordId = String(record.Id ?? record.id ?? record._id ?? "");
    }
    if (!recordId) {
      return null;
    }

    const sourceTs = this.resolveBingRecordTimestamp(record);
    return {
      entity,
      recordId,
      operation: "upsert",
      payload: record,
      sourceTs,
      source: "backfill",
    };
  }

  private resolveBingRecordTimestamp(record: Record<string, unknown>): Date {
    const candidates = [
      record.TimePeriod,
      record.LastModifiedTime,
      record._syncedAt,
    ];
    for (const candidate of candidates) {
      if (!candidate) continue;
      const date =
        candidate instanceof Date ? candidate : new Date(String(candidate));
      if (!Number.isNaN(date.getTime())) {
        return date;
      }
    }
    return this.resolveRecordTimestamp(record);
  }
}
