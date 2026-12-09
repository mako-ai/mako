import { describe, expect, it } from "vitest";
import type { IDatabaseConnection } from "../../../database/workspace-schema";
import {
  buildClickHouseClientConfig,
  parseClickHouseConnectionString,
} from "./config";

function connection(fields: Record<string, unknown>): IDatabaseConnection {
  return {
    type: "clickhouse",
    connection: { use_connection_string: false, ...fields },
  } as unknown as IDatabaseConnection;
}

describe("parseClickHouseConnectionString", () => {
  it("preserves explicit default HTTPS (:443) and HTTP (:80) ports", () => {
    expect(
      parseClickHouseConnectionString("https://clickhouse-lake.example.com:443")
        .url,
    ).toBe("https://clickhouse-lake.example.com:443");

    expect(
      parseClickHouseConnectionString(
        "https://lakehouse_reader:secret@clickhouse-lake.example.com:443/polaris_prod",
      ),
    ).toEqual({
      url: "https://clickhouse-lake.example.com:443",
      username: "lakehouse_reader",
      password: "secret",
      database: "polaris_prod",
    });

    expect(
      parseClickHouseConnectionString(
        "jdbc:clickhouse://clickhouse-lake.example.com:443?user=lakehouse_reader&password=secret&ssl=true",
      ),
    ).toEqual({
      url: "https://clickhouse-lake.example.com:443",
      username: "lakehouse_reader",
      password: "secret",
      database: "default",
    });

    expect(
      parseClickHouseConnectionString("http://ch.internal:80/analytics").url,
    ).toBe("http://ch.internal:80");
  });

  it("keeps ClickHouse default ports (8443/8123) when no port is specified", () => {
    expect(
      parseClickHouseConnectionString(
        "clickhouse://abc.europe-west4.gcp.clickhouse.cloud",
      ).url,
    ).toBe("https://abc.europe-west4.gcp.clickhouse.cloud:8443");

    expect(
      parseClickHouseConnectionString("https://abc.clickhouse.cloud:8443").url,
    ).toBe("https://abc.clickhouse.cloud:8443");

    expect(parseClickHouseConnectionString("http://localhost").url).toBe(
      "http://localhost:8123",
    );
  });
});

describe("buildClickHouseClientConfig", () => {
  it("omits http_headers when Cloudflare Access fields are absent or blank", () => {
    const individual = buildClickHouseClientConfig(
      connection({
        host: "http://10.0.0.5",
        port: 8123,
        username: "default",
        password: "",
      }),
    );
    expect("http_headers" in individual).toBe(false);
    expect(individual.url).toBe("http://10.0.0.5:8123");

    const blank = buildClickHouseClientConfig(
      connection({
        host: "http://10.0.0.5",
        port: 8123,
        cf_access_client_id: "   ",
        cf_access_client_secret: "",
      }),
    );
    expect("http_headers" in blank).toBe(false);

    const connString = buildClickHouseClientConfig(
      connection({
        connectionString: "https://abc.clickhouse.cloud:8443",
      }),
    );
    expect("http_headers" in connString).toBe(false);
  });

  it("attaches Cloudflare Access headers in individual-fields mode and trims values", () => {
    const config = buildClickHouseClientConfig(
      connection({
        host: "https://clickhouse-lake.example.com",
        port: 443,
        ssl: true,
        username: "lakehouse_reader",
        password: "secret",
        cf_access_client_id: "  token-id.access  ",
        cf_access_client_secret: "  token-secret  ",
      }),
    );

    expect(config.url).toBe("https://clickhouse-lake.example.com:443");
    expect(config.username).toBe("lakehouse_reader");
    expect(config.password).toBe("secret");
    expect(config.http_headers).toEqual({
      "CF-Access-Client-Id": "token-id.access",
      "CF-Access-Client-Secret": "token-secret",
    });
  });

  it("attaches Cloudflare Access headers in connectionString mode", () => {
    const config = buildClickHouseClientConfig(
      connection({
        connectionString:
          "https://lakehouse_reader:secret@clickhouse-lake.example.com:443/default",
        cf_access_client_id: "token-id.access",
        cf_access_client_secret: "token-secret",
      }),
      "polaris_prod",
    );

    expect(config.url).toBe("https://clickhouse-lake.example.com:443");
    expect(config.username).toBe("lakehouse_reader");
    expect(config.password).toBe("secret");
    expect(config.database).toBe("polaris_prod");
    expect(config.http_headers).toEqual({
      "CF-Access-Client-Id": "token-id.access",
      "CF-Access-Client-Secret": "token-secret",
    });
  });

  it("fails fast if only one Cloudflare Access field is provided", () => {
    const expectedError =
      "Both cf_access_client_id and cf_access_client_secret must be set together";

    expect(() =>
      buildClickHouseClientConfig(
        connection({
          host: "https://clickhouse-lake.example.com",
          port: 443,
          cf_access_client_id: "token-id.access",
        }),
      ),
    ).toThrow(expectedError);

    expect(() =>
      buildClickHouseClientConfig(
        connection({
          host: "https://clickhouse-lake.example.com",
          port: 443,
          cf_access_client_id: "token-id.access",
          cf_access_client_secret: "   ",
        }),
      ),
    ).toThrow(expectedError);

    expect(() =>
      buildClickHouseClientConfig(
        connection({
          connectionString: "https://clickhouse-lake.example.com:443",
          cf_access_client_secret: "token-secret",
        }),
      ),
    ).toThrow(expectedError);
  });

  it("builds https://host:443 cleanly when port is omitted, 443, or embedded in host", () => {
    expect(
      buildClickHouseClientConfig(
        connection({ host: "https://clickhouse-lake.example.com" }),
      ).url,
    ).toBe("https://clickhouse-lake.example.com:443");

    expect(
      buildClickHouseClientConfig(
        connection({
          host: "https://clickhouse-lake.example.com",
          port: Number.NaN,
        }),
      ).url,
    ).toBe("https://clickhouse-lake.example.com:443");

    expect(
      buildClickHouseClientConfig(
        connection({
          host: "https://clickhouse-lake.example.com/",
          port: 443,
        }),
      ).url,
    ).toBe("https://clickhouse-lake.example.com:443");

    expect(
      buildClickHouseClientConfig(
        connection({
          host: "https://clickhouse-lake.example.com:443",
          port: 8123,
        }),
      ).url,
    ).toBe("https://clickhouse-lake.example.com:443");

    expect(
      buildClickHouseClientConfig(
        connection({
          host: "clickhouse-lake.example.com",
          ssl: true,
        }),
      ).url,
    ).toBe("https://clickhouse-lake.example.com:443");

    expect(
      buildClickHouseClientConfig(connection({ host: "http://10.0.0.5" })).url,
    ).toBe("http://10.0.0.5:8123");
  });

  it("passes generic httpHeaders array through to http_headers in individual and connectionString modes", () => {
    const individual = buildClickHouseClientConfig(
      connection({
        host: "https://clickhouse-lake.example.com",
        port: 443,
        httpHeaders: [
          {
            name: " CF-Access-Client-Id ",
            value: " token-id.access ",
            secret: false,
          },
          {
            name: "CF-Access-Client-Secret",
            value: "token-secret",
            secret: true,
          },
          { name: "Authorization", value: "Bearer abc123", secret: true },
          { name: "  ", value: "  ", secret: true },
        ],
      }),
    );

    expect(individual.http_headers).toEqual({
      "CF-Access-Client-Id": "token-id.access",
      "CF-Access-Client-Secret": "token-secret",
      Authorization: "Bearer abc123",
    });

    const connString = buildClickHouseClientConfig(
      connection({
        connectionString:
          "https://lakehouse_reader:secret@clickhouse-lake.example.com:443/default",
        httpHeaders: [{ name: "X-Custom-Header", value: "custom-val" }],
      }),
    );

    expect(connString.http_headers).toEqual({
      "X-Custom-Header": "custom-val",
    });
  });

  it("passes generic httpHeaders record through to http_headers", () => {
    const config = buildClickHouseClientConfig(
      connection({
        host: "https://clickhouse-lake.example.com",
        port: 443,
        httpHeaders: {
          "X-Api-Key": "  my-key  ",
          "X-Tenant": "acme",
        },
      }),
    );

    expect(config.http_headers).toEqual({
      "X-Api-Key": "my-key",
      "X-Tenant": "acme",
    });
  });

  it("lets explicit httpHeaders override legacy cf_access_client_* fields case-insensitively", () => {
    const config = buildClickHouseClientConfig(
      connection({
        host: "https://clickhouse-lake.example.com",
        port: 443,
        cf_access_client_id: "legacy-id.access",
        cf_access_client_secret: "legacy-secret",
        httpHeaders: [
          {
            name: "cf-access-client-id",
            value: "override-id.access",
            secret: false,
          },
          {
            name: "CF-Access-Client-Secret",
            value: "override-secret",
            secret: true,
          },
          {
            name: "X-Extra",
            value: "extra-value",
            secret: false,
          },
        ],
      }),
    );

    expect(config.http_headers).toEqual({
      "cf-access-client-id": "override-id.access",
      "CF-Access-Client-Secret": "override-secret",
      "X-Extra": "extra-value",
    });
  });
});
