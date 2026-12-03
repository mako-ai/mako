import {
  type ConnectorEntitySchema,
  type ConnectorFieldSchema,
  MAKO_SYSTEM_FIELDS,
} from "../base/BaseConnector";

export const BING_ADS_OBJECT_ENTITIES = [
  "accounts",
  "campaigns",
  "ad_groups",
] as const;

export const BING_ADS_REPORT_ENTITIES = [
  "account_performance_report_daily",
  "campaign_performance_report_daily",
  "ad_group_performance_report_daily",
] as const;

export const BING_ADS_ENTITIES = [
  ...BING_ADS_OBJECT_ENTITIES,
  ...BING_ADS_REPORT_ENTITIES,
] as const;

export type BingAdsObjectEntity = (typeof BING_ADS_OBJECT_ENTITIES)[number];
export type BingAdsReportEntity = (typeof BING_ADS_REPORT_ENTITIES)[number];
export type BingAdsEntity = (typeof BING_ADS_ENTITIES)[number];

const s = (nullable = true): ConnectorFieldSchema => ({
  type: "string",
  nullable,
});
const n = (nullable = true): ConnectorFieldSchema => ({
  type: "number",
  nullable,
});
const i = (nullable = true): ConnectorFieldSchema => ({
  type: "integer",
  nullable,
});
const b = (nullable = true): ConnectorFieldSchema => ({
  type: "boolean",
  nullable,
});
const ts = (nullable = true): ConnectorFieldSchema => ({
  type: "timestamp",
  nullable,
});
const j = (nullable = true): ConnectorFieldSchema => ({
  type: "json",
  nullable,
});

export const ACCOUNTS_SCHEMA: Record<string, ConnectorFieldSchema> = {
  Id: { type: "integer", required: true },
  Name: s(),
  Number: s(),
  AccountLifeCycleStatus: s(),
  CurrencyCode: s(),
  TimeZone: s(),
  Language: s(),
  ParentCustomerId: i(),
  BillToCustomerId: i(),
  PrimaryUserId: i(),
  PaymentMethodId: i(),
  PaymentMethodType: s(),
  AccountFinancialStatus: s(),
  PauseReason: i(),
  AutoTagType: s(),
  LastModifiedByUserId: i(),
  LastModifiedTime: ts(),
  ForwardCompatibilityMap: j(),
  ...MAKO_SYSTEM_FIELDS,
};

export const CAMPAIGNS_SCHEMA: Record<string, ConnectorFieldSchema> = {
  Id: { type: "integer", required: true },
  AccountId: { type: "integer", required: true },
  Name: s(),
  Status: s(),
  CampaignType: s(),
  BudgetType: s(),
  DailyBudget: n(),
  BudgetId: i(),
  BiddingScheme: j(),
  Languages: j(),
  TimeZone: s(),
  TrackingUrlTemplate: s(),
  FinalUrlSuffix: s(),
  UrlCustomParameters: j(),
  Settings: j(),
  AudienceAdsBidAdjustment: i(),
  ExperimentId: i(),
  SubType: s(),
  ...MAKO_SYSTEM_FIELDS,
};

export const AD_GROUPS_SCHEMA: Record<string, ConnectorFieldSchema> = {
  Id: { type: "integer", required: true },
  AccountId: { type: "integer", required: true },
  CampaignId: { type: "integer", required: true },
  Name: s(),
  Status: s(),
  Network: s(),
  Language: s(),
  PrivacyStatus: s(),
  StartDate: j(),
  EndDate: j(),
  CpcBid: j(),
  BiddingScheme: j(),
  AdRotation: j(),
  TrackingUrlTemplate: s(),
  FinalUrlSuffix: s(),
  UrlCustomParameters: j(),
  Settings: j(),
  AudienceAdsBidAdjustment: i(),
  UseOptimizedTargeting: b(),
  ...MAKO_SYSTEM_FIELDS,
};

export const ACCOUNT_PERFORMANCE_REPORT_COLUMNS = [
  "TimePeriod",
  "AccountId",
  "AccountName",
  "AccountNumber",
  "AccountStatus",
  "CurrencyCode",
  "DeviceType",
  "Network",
  "Spend",
  "Clicks",
  "Impressions",
  "Ctr",
  "AverageCpc",
  "Conversions",
  "Revenue",
  "Assists",
  "AllConversions",
  "AllRevenue",
] as const;

export const CAMPAIGN_PERFORMANCE_REPORT_COLUMNS = [
  "TimePeriod",
  "AccountId",
  "AccountName",
  "CampaignId",
  "CampaignName",
  "CampaignStatus",
  "CampaignType",
  "CurrencyCode",
  "DeviceType",
  "DeviceOS",
  "Network",
  "Spend",
  "Clicks",
  "Impressions",
  "Ctr",
  "Conversions",
  "Revenue",
  "Assists",
  "AllRevenue",
] as const;

export const AD_GROUP_PERFORMANCE_REPORT_COLUMNS = [
  "TimePeriod",
  "AccountId",
  "AccountName",
  "CampaignId",
  "CampaignName",
  "AdGroupId",
  "AdGroupName",
  "AdGroupStatus",
  "CurrencyCode",
  "DeviceType",
  "Network",
  "Spend",
  "Clicks",
  "Impressions",
  "Ctr",
  "AverageCpc",
  "Conversions",
  "Revenue",
  "Assists",
  "AllConversions",
  "AllRevenue",
] as const;

export const ACCOUNT_PERFORMANCE_REPORT_DAILY_SCHEMA: Record<
  string,
  ConnectorFieldSchema
> = {
  TimePeriod: { type: "timestamp", required: true },
  AccountId: { type: "integer", required: true },
  AccountName: s(),
  AccountNumber: s(),
  AccountStatus: s(),
  CurrencyCode: { type: "string", required: true },
  DeviceType: { type: "string", required: true },
  Network: { type: "string", required: true },
  Spend: n(),
  Clicks: i(),
  Impressions: i(),
  Ctr: n(),
  AverageCpc: n(),
  Conversions: n(),
  Revenue: n(),
  Assists: i(),
  AllConversions: n(),
  AllRevenue: n(),
  ...MAKO_SYSTEM_FIELDS,
};

export const CAMPAIGN_PERFORMANCE_REPORT_DAILY_SCHEMA: Record<
  string,
  ConnectorFieldSchema
> = {
  TimePeriod: { type: "timestamp", required: true },
  AccountId: { type: "integer", required: true },
  AccountName: s(),
  CampaignId: { type: "integer", required: true },
  CampaignName: s(),
  CampaignStatus: s(),
  CampaignType: s(),
  CurrencyCode: s(),
  DeviceType: { type: "string", required: true },
  DeviceOS: { type: "string", required: true },
  Network: { type: "string", required: true },
  Spend: n(),
  Clicks: i(),
  Impressions: i(),
  Ctr: n(),
  Conversions: n(),
  Revenue: n(),
  Assists: i(),
  AllRevenue: n(),
  ...MAKO_SYSTEM_FIELDS,
};

export const AD_GROUP_PERFORMANCE_REPORT_DAILY_SCHEMA: Record<
  string,
  ConnectorFieldSchema
> = {
  TimePeriod: { type: "timestamp", required: true },
  AccountId: { type: "integer", required: true },
  AccountName: s(),
  CampaignId: { type: "integer", required: true },
  CampaignName: s(),
  AdGroupId: { type: "integer", required: true },
  AdGroupName: s(),
  AdGroupStatus: s(),
  CurrencyCode: s(),
  DeviceType: { type: "string", required: true },
  Network: { type: "string", required: true },
  Spend: n(),
  Clicks: i(),
  Impressions: i(),
  Ctr: n(),
  AverageCpc: n(),
  Conversions: n(),
  Revenue: n(),
  Assists: i(),
  AllConversions: n(),
  AllRevenue: n(),
  ...MAKO_SYSTEM_FIELDS,
};

export const BING_ADS_ENTITY_SCHEMAS: Record<
  BingAdsEntity,
  {
    fields: Record<string, ConnectorFieldSchema>;
    keyColumns: string[];
  }
> = {
  accounts: {
    fields: ACCOUNTS_SCHEMA,
    keyColumns: ["Id"],
  },
  campaigns: {
    fields: CAMPAIGNS_SCHEMA,
    keyColumns: ["Id"],
  },
  ad_groups: {
    fields: AD_GROUPS_SCHEMA,
    keyColumns: ["Id"],
  },
  account_performance_report_daily: {
    fields: ACCOUNT_PERFORMANCE_REPORT_DAILY_SCHEMA,
    keyColumns: [
      "AccountId",
      "TimePeriod",
      "CurrencyCode",
      "DeviceType",
      "Network",
    ],
  },
  campaign_performance_report_daily: {
    fields: CAMPAIGN_PERFORMANCE_REPORT_DAILY_SCHEMA,
    keyColumns: [
      "AccountId",
      "CampaignId",
      "TimePeriod",
      "DeviceType",
      "DeviceOS",
      "Network",
    ],
  },
  ad_group_performance_report_daily: {
    fields: AD_GROUP_PERFORMANCE_REPORT_DAILY_SCHEMA,
    keyColumns: [
      "AccountId",
      "CampaignId",
      "AdGroupId",
      "TimePeriod",
      "DeviceType",
      "Network",
    ],
  },
};

export const REPORT_ENTITY_CONFIG: Record<
  BingAdsReportEntity,
  {
    reportRequestType: string;
    columns: readonly string[];
  }
> = {
  account_performance_report_daily: {
    reportRequestType: "AccountPerformanceReportRequest",
    columns: ACCOUNT_PERFORMANCE_REPORT_COLUMNS,
  },
  campaign_performance_report_daily: {
    reportRequestType: "CampaignPerformanceReportRequest",
    columns: CAMPAIGN_PERFORMANCE_REPORT_COLUMNS,
  },
  ad_group_performance_report_daily: {
    reportRequestType: "AdGroupPerformanceReportRequest",
    columns: AD_GROUP_PERFORMANCE_REPORT_COLUMNS,
  },
};

export function isBingAdsEntity(entity: string): entity is BingAdsEntity {
  return (BING_ADS_ENTITIES as readonly string[]).includes(entity);
}

export function isBingAdsReportEntity(
  entity: string,
): entity is BingAdsReportEntity {
  return (BING_ADS_REPORT_ENTITIES as readonly string[]).includes(entity);
}

export function resolveBingAdsEntitySchema(
  entity: string,
): ConnectorEntitySchema | null {
  if (!isBingAdsEntity(entity)) return null;
  const entry = BING_ADS_ENTITY_SCHEMAS[entity];
  return {
    entity,
    fields: { ...entry.fields },
    unknownFieldPolicy: "string",
    keyColumns: [...entry.keyColumns],
  };
}
