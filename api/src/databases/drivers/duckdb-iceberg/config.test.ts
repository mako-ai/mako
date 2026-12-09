import { describe, expect, it } from "vitest";
import {
  buildBootstrapSql,
  escapeDuckDBString,
  ICEBERG_CATALOG_ALIAS,
  parseDuckDBIcebergConfig,
  quoteDuckDBIdentifier,
  redactConfigSecrets,
} from "./config";

describe("duckdb-iceberg config", () => {
  it("parses OAuth2 config with default oauth2ServerUri and optional scope", () => {
    const config = parseDuckDBIcebergConfig({
      catalogUrl: "https://polaris.realadvisor.com/api/catalog/",
      warehouse: "polaris_prod",
      clientId: "svc-mako",
      clientSecret: "super-secret-value",
      oauth2Scope: "PRINCIPAL_ROLE:ALL",
      memoryLimitMb: 4096,
    });

    expect(config).toEqual({
      catalogUrl: "https://polaris.realadvisor.com/api/catalog",
      warehouse: "polaris_prod",
      authMethod: "oauth2",
      oauth2ServerUri:
        "https://polaris.realadvisor.com/api/catalog/v1/oauth/tokens",
      clientId: "svc-mako",
      clientSecret: "super-secret-value",
      oauth2Scope: "PRINCIPAL_ROLE:ALL",
      memoryLimitMb: 4096,
      catalogAlias: ICEBERG_CATALOG_ALIAS,
    });
  });

  it("supports custom oauth2ServerUri and snake_case fields", () => {
    const config = parseDuckDBIcebergConfig({
      catalog_url: "https://catalog.example.com/iceberg",
      warehouse: "analytics",
      auth_method: "oauth2",
      oauth2_server_uri: "https://auth.example.com/oauth2/token",
      client_id: "cid",
      client_secret: "csec",
      oauth2_scope: "catalog",
    });

    expect(config.oauth2ServerUri).toBe(
      "https://auth.example.com/oauth2/token",
    );
    expect(config.clientId).toBe("cid");
    expect(config.clientSecret).toBe("csec");
    expect(config.oauth2Scope).toBe("catalog");
  });

  it("parses bearer auth and generates TOKEN secret bootstrap SQL", () => {
    const config = parseDuckDBIcebergConfig({
      catalogUrl: "https://unity.example.com/api/2.1/unity-catalog/iceberg",
      warehouse: "main",
      authMethod: "bearer",
      token: "dapi-token-123",
    });

    const sql = buildBootstrapSql(config);
    expect(sql).toEqual([
      "SET allow_persistent_secrets = false",
      "SET allow_community_extensions = false",
      "CREATE OR REPLACE SECRET mako_iceberg_auth (TYPE ICEBERG, TOKEN 'dapi-token-123')",
      `ATTACH 'main' AS "lake" (TYPE ICEBERG, ENDPOINT 'https://unity.example.com/api/2.1/unity-catalog/iceberg', SECRET mako_iceberg_auth)`,
    ]);
  });

  it("parses none auth and attaches with AUTHORIZATION_TYPE 'none'", () => {
    const config = parseDuckDBIcebergConfig({
      catalogUrl: "http://localhost:8181",
      warehouse: "dev_wh",
      authMethod: "none",
    });

    const sql = buildBootstrapSql(config);
    expect(sql).toEqual([
      "SET allow_persistent_secrets = false",
      "SET allow_community_extensions = false",
      `ATTACH 'dev_wh' AS "lake" (TYPE ICEBERG, ENDPOINT 'http://localhost:8181', AUTHORIZATION_TYPE 'none')`,
    ]);

    expect(buildBootstrapSql(config, "lake.iceberg_it").at(-1)).toBe(
      `USE "lake"."iceberg_it"`,
    );
    expect(buildBootstrapSql(config, "iceberg_it").at(-1)).toBe(
      `USE "lake"."iceberg_it"`,
    );
    expect(buildBootstrapSql(config, "lake")).toEqual(sql);
  });

  it("resolves custom HTTP headers (including Cloudflare Access) into HTTP secret MAP", () => {
    const config = parseDuckDBIcebergConfig({
      catalogUrl: "https://polaris.realadvisor.com/api/catalog",
      warehouse: "polaris_prod",
      authMethod: "oauth2",
      clientId: "id",
      clientSecret: "sec",
      httpHeaders: [
        { name: "CF-Access-Client-Id", value: "cf-id.access", secret: false },
        {
          name: "CF-Access-Client-Secret",
          value: "cf-secret-xyz",
          secret: true,
        },
      ],
    });

    const sql = buildBootstrapSql(config);
    expect(sql[2]).toBe(
      "CREATE OR REPLACE SECRET mako_iceberg_http (TYPE HTTP, EXTRA_HTTP_HEADERS MAP { 'CF-Access-Client-Id': 'cf-id.access', 'CF-Access-Client-Secret': 'cf-secret-xyz' })",
    );
    expect(sql[3]).toContain("CREATE OR REPLACE SECRET mako_iceberg_auth");
  });

  it("supports legacy cf_access_client_id / cf_access_client_secret fallback", () => {
    const config = parseDuckDBIcebergConfig({
      catalogUrl: "https://polaris.realadvisor.com/api/catalog",
      warehouse: "polaris_prod",
      authMethod: "none",
      cf_access_client_id: "legacy-id",
      cf_access_client_secret: "legacy-secret",
    });

    expect(config.httpHeaders).toEqual({
      "CF-Access-Client-Id": "legacy-id",
      "CF-Access-Client-Secret": "legacy-secret",
    });
  });

  it("safely escapes single quotes in SQL literals to prevent SQL injection", () => {
    const config = parseDuckDBIcebergConfig({
      catalogUrl: "https://polaris.example.com/api/catalog",
      warehouse: "prod'); DROP TABLE users; --",
      authMethod: "oauth2",
      clientId: "user'1",
      clientSecret: "pass'word",
      httpHeaders: [{ name: "X-Custom", value: "a'b'c" }],
    });

    const sql = buildBootstrapSql(config);
    expect(sql[2]).toContain("'X-Custom': 'a''b''c'");
    expect(sql[3]).toContain("CLIENT_ID 'user''1'");
    expect(sql[3]).toContain("CLIENT_SECRET 'pass''word'");
    expect(sql[4]).toContain("ATTACH 'prod''); DROP TABLE users; --'");
  });

  it("rejects NUL bytes, invalid URLs, header injection, and missing credentials", () => {
    expect(() => escapeDuckDBString("abc\0def")).toThrow(/NUL/);
    expect(() => quoteDuckDBIdentifier("bad\0ident")).toThrow(/NUL/);
    expect(() => quoteDuckDBIdentifier("")).toThrow(/empty/);
    expect(quoteDuckDBIdentifier('weird"name')).toBe('"weird""name"');

    expect(() =>
      parseDuckDBIcebergConfig({
        catalogUrl: "file:///etc/passwd",
        warehouse: "wh",
        authMethod: "none",
      }),
    ).toThrow(/http:\/\/ and https:\/\//);

    expect(() =>
      parseDuckDBIcebergConfig({
        catalogUrl: "https://polaris.example.com",
        warehouse: "wh",
        authMethod: "oauth2",
        clientId: "only-id",
      }),
    ).toThrow(/clientId and clientSecret/);

    expect(() =>
      parseDuckDBIcebergConfig({
        catalogUrl: "https://polaris.example.com",
        warehouse: "wh",
        authMethod: "bearer",
      }),
    ).toThrow(/token/);

    expect(() =>
      parseDuckDBIcebergConfig({
        catalogUrl: "https://polaris.example.com",
        warehouse: "wh",
        authMethod: "none",
        httpHeaders: [{ name: "X-Bad", value: "ok\r\nInjected: true" }],
      }),
    ).toThrow(/control characters/);
  });

  it("redacts clientSecret, token, and sensitive HTTP headers from error messages", () => {
    const config = parseDuckDBIcebergConfig({
      catalogUrl: "https://polaris.example.com",
      warehouse: "wh",
      authMethod: "oauth2",
      clientId: "public-id",
      clientSecret: "top-secret-42",
      httpHeaders: [
        { name: "CF-Access-Client-Id", value: "cf-public-id" },
        { name: "CF-Access-Client-Secret", value: "cf-top-secret-99" },
      ],
    });

    const redacted = redactConfigSecrets(
      "Auth failed for public-id with top-secret-42 and header cf-top-secret-99 (id cf-public-id)",
      config,
    );
    expect(redacted).toBe(
      "Auth failed for public-id with [REDACTED] and header [REDACTED] (id cf-public-id)",
    );
  });
});
