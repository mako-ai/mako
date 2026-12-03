import axios, { type AxiosInstance, type AxiosRequestConfig } from "axios";
import { getErrorStatus, withHttpRetry } from "../base/http-retry";

export const BING_ADS_OAUTH_SCOPE =
  "https://ads.microsoft.com/msads.manage offline_access";

export const BING_ADS_ENDPOINTS = {
  oauthBase: "https://login.microsoftonline.com",
  customerManagement:
    "https://clientcenter.api.bingads.microsoft.com/CustomerManagement/v13",
  campaignManagement:
    "https://campaign.api.bingads.microsoft.com/CampaignManagement/v13",
  reporting: "https://reporting.api.bingads.microsoft.com/Reporting/v13",
} as const;

export const CAMPAIGN_TYPES =
  "Search Shopping DynamicSearchAds Audience PerformanceMax";

export interface BingAdsClientConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  developerToken: string;
  tenantId?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  httpClient?: AxiosInstance;
}

export interface BingAdsDateParts {
  Year: number;
  Month: number;
  Day: number;
}

export interface BingAdsUserResponse {
  User?: {
    Id?: number | string;
    CustomerId?: number | string;
    UserName?: string;
  };
  CustomerRoles?: Array<{
    CustomerId?: number | string;
    RoleId?: number;
    AccountIds?: Array<number | string>;
  }>;
}

export interface BingAdsReportPollStatus {
  Status: "Pending" | "Success" | "Error" | string;
  ReportDownloadUrl?: string | null;
}

export interface SubmitReportParams {
  customerId: string;
  accountIds: number[];
  reportRequestType: string;
  columns: readonly string[];
  startDate: BingAdsDateParts;
  endDate: BingAdsDateParts;
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

const TOKEN_EXPIRY_BUFFER_MS = 60_000;

export class BingAdsClient {
  private readonly config: BingAdsClientConfig;
  private readonly http: AxiosInstance;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private tokenCache: CachedToken | null = null;

  constructor(config: BingAdsClientConfig) {
    this.config = config;
    this.http = config.httpClient ?? axios.create();
    this.sleepFn =
      config.sleep ??
      (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  }

  /**
   * Replace all known secrets (raw and URL-encoded) in a string with `[REDACTED]`.
   */
  scrubSecrets(input: string): string {
    if (!input) return input;
    const secrets = [
      this.config.clientSecret,
      this.config.refreshToken,
      this.config.developerToken,
      this.tokenCache?.accessToken,
    ].filter((v): v is string => typeof v === "string" && v.length > 0);

    let out = input;
    for (const secret of secrets) {
      out = out.split(secret).join("[REDACTED]");
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) {
        out = out.split(encoded).join("[REDACTED]");
      }
    }
    return out;
  }

  /**
   * Format an unknown error safely with all secrets redacted.
   */
  formatSafeError(error: unknown, context: string): Error {
    const status = getErrorStatus(error);
    let detail: string;
    if (axios.isAxiosError(error)) {
      const data = error.response?.data;
      if (typeof data === "string" && data.trim()) {
        detail = data.slice(0, 500);
      } else if (data && typeof data === "object") {
        try {
          detail = JSON.stringify(data).slice(0, 500);
        } catch {
          detail = error.message;
        }
      } else {
        detail = error.message;
      }
    } else if (error instanceof Error) {
      detail = error.message;
    } else {
      detail = String(error);
    }

    const statusPart = status !== undefined ? ` (HTTP ${status})` : "";
    const message = this.scrubSecrets(
      `${context}${statusPart}: ${detail || "unknown error"}`,
    );
    const wrapped = new Error(message);
    if (status !== undefined) {
      (wrapped as Error & { status?: number }).status = status;
    }
    return wrapped;
  }

  /**
   * Exchange the configured OAuth2 refresh token for a Microsoft Advertising
   * access token, caching it in memory until shortly before expiry.
   */
  async getAccessToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.tokenCache &&
      now < this.tokenCache.expiresAtMs - TOKEN_EXPIRY_BUFFER_MS
    ) {
      return this.tokenCache.accessToken;
    }

    const tenantId = (this.config.tenantId || "common").trim() || "common";
    const tokenUrl = `${BING_ADS_ENDPOINTS.oauthBase}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;

    const params = new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      refresh_token: this.config.refreshToken,
      grant_type: "refresh_token",
      scope: BING_ADS_OAUTH_SCOPE,
    });

    try {
      const response = await withHttpRetry(
        () =>
          this.http.post(tokenUrl, params.toString(), {
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
            },
            timeout: this.config.timeoutMs ?? 30_000,
          }),
        {
          maxRetries: this.config.maxRetries ?? 3,
          sleep: this.sleepFn,
        },
      );

      const data = response.data as {
        access_token?: string;
        expires_in?: number;
      };
      if (!data?.access_token) {
        throw new Error("OAuth token response missing access_token");
      }

      const expiresInSec =
        typeof data.expires_in === "number" && Number.isFinite(data.expires_in)
          ? data.expires_in
          : 3600;

      this.tokenCache = {
        accessToken: data.access_token,
        expiresAtMs: Date.now() + expiresInSec * 1000,
      };
      return this.tokenCache.accessToken;
    } catch (error) {
      throw this.formatSafeError(
        error,
        "Microsoft OAuth token exchange failed",
      );
    }
  }

  clearTokenCache(): void {
    this.tokenCache = null;
  }

  private async authedPost<T>(
    url: string,
    body: Record<string, unknown>,
    options: {
      customerId?: string;
      accountId?: string;
      context: string;
    },
  ): Promise<T> {
    const execute = async (forceRefresh: boolean): Promise<T> => {
      const token = await this.getAccessToken(forceRefresh);
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        DeveloperToken: this.config.developerToken,
        "Content-Type": "application/json",
      };
      if (options.customerId) {
        headers.CustomerId = String(options.customerId);
      }
      if (options.accountId) {
        headers.CustomerAccountId = String(options.accountId);
      }

      const reqConfig: AxiosRequestConfig = {
        headers,
        timeout: this.config.timeoutMs ?? 30_000,
      };

      const response = await withHttpRetry(
        () => this.http.post<T>(url, body, reqConfig),
        {
          maxRetries: this.config.maxRetries ?? 4,
          sleep: this.sleepFn,
        },
      );
      return response.data;
    };

    try {
      return await execute(false);
    } catch (error) {
      if (getErrorStatus(error) === 401) {
        this.clearTokenCache();
        try {
          return await execute(true);
        } catch (retryError) {
          throw this.formatSafeError(retryError, options.context);
        }
      }
      throw this.formatSafeError(error, options.context);
    }
  }

  /**
   * Customer Management v13: GetUser — validates credentials and discovers CustomerId.
   */
  async getUser(): Promise<BingAdsUserResponse> {
    return this.authedPost<BingAdsUserResponse>(
      `${BING_ADS_ENDPOINTS.customerManagement}/User/Query`,
      { UserId: null },
      { context: "Bing Ads GetUser failed" },
    );
  }

  /**
   * Customer Management v13: SearchAccounts — paginated account listing for a customer.
   */
  async searchAccounts(
    customerId: string,
    pageIndex: number,
    pageSize: number,
  ): Promise<Record<string, unknown>[]> {
    const data = await this.authedPost<{
      Accounts?: Record<string, unknown>[];
    }>(
      `${BING_ADS_ENDPOINTS.customerManagement}/Accounts/Search`,
      {
        Predicates: [
          {
            Field: "CustomerId",
            Operator: "Equals",
            Value: String(customerId),
          },
        ],
        PageInfo: {
          Index: pageIndex,
          Size: pageSize,
        },
      },
      {
        customerId,
        context: `Bing Ads SearchAccounts failed (customer ${customerId}, page ${pageIndex})`,
      },
    );
    return Array.isArray(data?.Accounts) ? data.Accounts : [];
  }

  /**
   * Campaign Management v13: GetCampaignsByAccountId
   */
  async getCampaignsByAccountId(
    customerId: string,
    accountId: string,
  ): Promise<Record<string, unknown>[]> {
    const data = await this.authedPost<{
      Campaigns?: Record<string, unknown>[];
    }>(
      `${BING_ADS_ENDPOINTS.campaignManagement}/Campaigns/QueryByAccountId`,
      {
        AccountId: Number(accountId),
        CampaignType: CAMPAIGN_TYPES,
      },
      {
        customerId,
        accountId,
        context: `Bing Ads GetCampaignsByAccountId failed (account ${accountId})`,
      },
    );
    return Array.isArray(data?.Campaigns) ? data.Campaigns : [];
  }

  /**
   * Campaign Management v13: GetAdGroupsByCampaignId
   */
  async getAdGroupsByCampaignId(
    customerId: string,
    accountId: string,
    campaignId: string,
  ): Promise<Record<string, unknown>[]> {
    const data = await this.authedPost<{
      AdGroups?: Record<string, unknown>[];
    }>(
      `${BING_ADS_ENDPOINTS.campaignManagement}/AdGroups/QueryByCampaignId`,
      {
        CampaignId: Number(campaignId),
      },
      {
        customerId,
        accountId,
        context: `Bing Ads GetAdGroupsByCampaignId failed (campaign ${campaignId})`,
      },
    );
    return Array.isArray(data?.AdGroups) ? data.AdGroups : [];
  }

  /**
   * Reporting v13: SubmitGenerateReport
   */
  async submitGenerateReport(params: SubmitReportParams): Promise<string> {
    const data = await this.authedPost<{ ReportRequestId?: string }>(
      `${BING_ADS_ENDPOINTS.reporting}/GenerateReport/Submit`,
      {
        ReportRequest: {
          Type: params.reportRequestType,
          Format: "Csv",
          FormatVersion: "2.0",
          ReturnOnlyCompleteData: false,
          ExcludeColumnHeaders: false,
          ExcludeReportFooter: true,
          ExcludeReportHeader: true,
          Aggregation: "Daily",
          Columns: [...params.columns],
          Scope: {
            AccountIds: params.accountIds,
          },
          Time: {
            CustomDateRangeStart: params.startDate,
            CustomDateRangeEnd: params.endDate,
          },
        },
      },
      {
        customerId: params.customerId,
        context: `Bing Ads SubmitGenerateReport failed (${params.reportRequestType})`,
      },
    );

    if (!data?.ReportRequestId) {
      throw new Error(
        `Bing Ads SubmitGenerateReport (${params.reportRequestType}) returned no ReportRequestId`,
      );
    }
    return data.ReportRequestId;
  }

  /**
   * Reporting v13: PollGenerateReport
   */
  async pollGenerateReport(
    customerId: string,
    reportRequestId: string,
  ): Promise<BingAdsReportPollStatus> {
    const data = await this.authedPost<{
      ReportRequestStatus?: BingAdsReportPollStatus;
    }>(
      `${BING_ADS_ENDPOINTS.reporting}/GenerateReport/Poll`,
      { ReportRequestId: reportRequestId },
      {
        customerId,
        context: `Bing Ads PollGenerateReport failed (request ${reportRequestId})`,
      },
    );

    if (!data?.ReportRequestStatus) {
      throw new Error(
        `Bing Ads PollGenerateReport returned no ReportRequestStatus for ${reportRequestId}`,
      );
    }
    return data.ReportRequestStatus;
  }

  /**
   * Poll until report completes (`Success` or `Error`) or timeout is reached.
   * Returns `ReportDownloadUrl` (or `null` when Microsoft Advertising reports
   * `Success` with no data for the requested date range).
   */
  async waitForReportDownloadUrl(
    customerId: string,
    reportRequestId: string,
  ): Promise<string | null> {
    const maxAttempts = this.config.maxPollAttempts ?? 150;
    const pollIntervalMs = this.config.pollIntervalMs ?? 2_000;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const status = await this.pollGenerateReport(customerId, reportRequestId);
      if (status.Status === "Success") {
        return status.ReportDownloadUrl || null;
      }
      if (status.Status === "Error") {
        throw new Error(
          `Bing Ads report generation failed with Status=Error (request ${reportRequestId})`,
        );
      }
      if (attempt < maxAttempts - 1) {
        await this.sleepFn(pollIntervalMs);
      }
    }

    throw new Error(
      `Bing Ads report generation timed out after ${maxAttempts} poll attempts (request ${reportRequestId})`,
    );
  }

  /**
   * Download report ZIP/CSV bytes from the signed ReportDownloadUrl.
   */
  async downloadReport(downloadUrl: string): Promise<Buffer> {
    try {
      const response = await withHttpRetry(
        () =>
          this.http.get<ArrayBuffer | Buffer | Uint8Array | string>(
            downloadUrl,
            {
              responseType: "arraybuffer",
              timeout: Math.max(this.config.timeoutMs ?? 30_000, 120_000),
            },
          ),
        {
          maxRetries: this.config.maxRetries ?? 3,
          sleep: this.sleepFn,
        },
      );

      const data = response.data;
      if (Buffer.isBuffer(data)) return data;
      if (data instanceof ArrayBuffer) return Buffer.from(data);
      if (ArrayBuffer.isView(data)) {
        return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      }
      if (typeof data === "string") return Buffer.from(data, "utf8");
      return Buffer.alloc(0);
    } catch (error) {
      throw this.formatSafeError(error, "Bing Ads report download failed");
    }
  }
}
