import { describe, expect, it } from "vitest";
import type { IDatabaseConnection } from "../../../database/workspace-schema";
import {
  TRINO_DEFAULT_REQUEST_TIMEOUT_MS,
  buildTrinoClientConfig,
  buildTrinoHeaders,
  escapeTrinoStringLiteral,
  parseSessionProperties,
  quoteTrinoIdentifier,
} from "./config";

function makeConnection(
  fields: Record<string, unknown> = {},
): IDatabaseConnection {
  return {
    _id: "6577f0f0f0f0f0f0f0f0f0f0",
    name: "trino-lakehouse",
    type: "trino",
    connection: { ...fields },
  } as unknown as IDatabaseConnection;
}

describe("parseSessionProperties", () => {
  it("parses comma and newline delimited key=value pairs", () => {
    expect(
      parseSessionProperties(
        "query_max_run_time=5m, optimize_hash_generation=true\njoin_distribution_type = AUTOMATIC",
      ),
    ).toBe(
      "query_max_run_time=5m,optimize_hash_generation=true,join_distribution_type=AUTOMATIC",
    );
  });

  it("parses a Record<string, string> of session properties", () => {
    expect(
      parseSessionProperties({
        query_max_run_time: "5m",
        "  execution_policy  ": "  all-at-once  ",
      }),
    ).toBe("query_max_run_time=5m,execution_policy=all-at-once");
  });

  it("returns undefined for empty input", () => {
    expect(parseSessionProperties(undefined)).toBeUndefined();
    expect(parseSessionProperties("   \n , ")).toBeUndefined();
    expect(parseSessionProperties({})).toBeUndefined();
  });

  it("rejects malformed entries without '='", () => {
    expect(() => parseSessionProperties("query_max_run_time")).toThrow(
      /expected key=value/,
    );
  });
});

describe("buildTrinoClientConfig", () => {
  it("uses sensible defaults (http, port 8080, username 'mako', 300s timeout)", () => {
    const config = buildTrinoClientConfig(
      makeConnection({ host: "trino.internal" }),
    );

    expect(config.baseUrl).toBe("http://trino.internal:8080");
    expect(config.username).toBe("mako");
    expect(config.password).toBe("");
    expect(config.catalog).toBeUndefined();
    expect(config.schema).toBeUndefined();
    expect(config.requestTimeoutMs).toBe(TRINO_DEFAULT_REQUEST_TIMEOUT_MS);
    expect(config.headers).toEqual({
      "X-Trino-User": "mako",
      "X-Trino-Source": "mako",
    });
  });

  it("defaults port to 443 when ssl: true or https:// url is provided", () => {
    const sslConfig = buildTrinoClientConfig(
      makeConnection({ host: "trino.example.com", ssl: true }),
    );
    expect(sslConfig.baseUrl).toBe("https://trino.example.com:443");

    const urlConfig = buildTrinoClientConfig(
      makeConnection({ url: "https://trino.example.com/proxy/" }),
    );
    expect(urlConfig.baseUrl).toBe("https://trino.example.com:443/proxy");
  });

  it("preserves explicit ports in url/host over port field and defaults", () => {
    const explicitPort = buildTrinoClientConfig(
      makeConnection({
        url: "https://trino.example.com:8443",
        port: 443,
      }),
    );
    expect(explicitPort.baseUrl).toBe("https://trino.example.com:8443");

    const explicitDefault443 = buildTrinoClientConfig(
      makeConnection({
        host: "https://trino.example.com:443",
        port: 8080,
      }),
    );
    expect(explicitDefault443.baseUrl).toBe("https://trino.example.com:443");

    const customPortField = buildTrinoClientConfig(
      makeConnection({
        host: "trino.internal",
        port: 9090,
        ssl: false,
      }),
    );
    expect(customPortField.baseUrl).toBe("http://trino.internal:9090");
  });

  it("attaches Basic auth, catalog, schema, session properties, and custom HTTP headers (Cloudflare Access)", () => {
    const config = buildTrinoClientConfig(
      makeConnection({
        host: "https://trino-lake.example.com",
        ssl: true,
        username: "analyst",
        password: "super-secret",
        catalog: "iceberg",
        schema: "analytics",
        sessionProperties: "query_max_memory=10GB\nuse_mark_distinct=false",
        requestTimeoutMs: "45000",
        httpHeaders: [
          {
            name: "CF-Access-Client-Id",
            value: "cf-id.access",
            secret: false,
          },
          {
            name: "CF-Access-Client-Secret",
            value: "cf-secret",
            secret: true,
          },
        ],
      }),
    );

    expect(config.baseUrl).toBe("https://trino-lake.example.com:443");
    expect(config.requestTimeoutMs).toBe(45_000);
    expect(config.headers).toEqual({
      "X-Trino-User": "analyst",
      "X-Trino-Source": "mako",
      "X-Trino-Catalog": "iceberg",
      "X-Trino-Schema": "analytics",
      "X-Trino-Session": "query_max_memory=10GB,use_mark_distinct=false",
      Authorization: `Basic ${Buffer.from("analyst:super-secret").toString("base64")}`,
      "CF-Access-Client-Id": "cf-id.access",
      "CF-Access-Client-Secret": "cf-secret",
    });
  });

  it("does not overwrite Authorization when custom httpHeaders already provides one (case-insensitive)", () => {
    const config = buildTrinoClientConfig(
      makeConnection({
        host: "https://trino.example.com",
        username: "analyst",
        password: "ignored-password",
        httpHeaders: [
          { name: "authorization", value: "Bearer my-jwt-token", secret: true },
        ],
      }),
    );

    expect(config.headers["authorization"]).toBe("Bearer my-jwt-token");
    expect(config.headers["Authorization"]).toBeUndefined();
  });

  it("supports legacy cf_access_client_id / cf_access_client_secret fallback via resolveConnectionHttpHeaders", () => {
    const config = buildTrinoClientConfig(
      makeConnection({
        host: "https://trino.example.com",
        cf_access_client_id: "legacy-id.access",
        cf_access_client_secret: "legacy-secret",
      }),
    );

    expect(config.headers["CF-Access-Client-Id"]).toBe("legacy-id.access");
    expect(config.headers["CF-Access-Client-Secret"]).toBe("legacy-secret");
  });

  it("respects catalogOverride over connection.catalog", () => {
    const config = buildTrinoClientConfig(
      makeConnection({
        host: "trino.internal",
        catalog: "hive",
      }),
      "iceberg",
    );

    expect(config.catalog).toBe("iceberg");
    expect(config.headers["X-Trino-Catalog"]).toBe("iceberg");
  });

  it("allows custom headers to override X-Trino-Source cleanly without duplicates", () => {
    const headers = buildTrinoHeaders({
      username: "mako",
      customHeaders: { "x-trino-source": "custom-bi" },
    });

    expect(headers["x-trino-source"]).toBe("custom-bi");
    expect(headers["X-Trino-Source"]).toBeUndefined();
  });
});

describe("SQL escaping helpers", () => {
  it("quotes Trino identifiers with ANSI double-quote escaping", () => {
    expect(quoteTrinoIdentifier("iceberg")).toBe('"iceberg"');
    expect(quoteTrinoIdentifier('my"weird"table')).toBe('"my""weird""table"');
  });

  it("escapes Trino string literals with single-quote doubling", () => {
    expect(escapeTrinoStringLiteral("public")).toBe("'public'");
    expect(escapeTrinoStringLiteral("o'brien")).toBe("'o''brien'");
  });
});
