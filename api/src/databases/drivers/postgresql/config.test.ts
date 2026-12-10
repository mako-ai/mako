import { describe, expect, it } from "vitest";
import type { IDatabaseConnection } from "../../../database/workspace-schema";
import {
  SECRET_KEPT,
  redactConnectionSecrets,
  restoreKeptSecrets,
} from "../../../utils/connection-secrets";
import { buildPostgreSQLConfig } from "./config";

const FAKE_CA =
  "-----BEGIN CERTIFICATE-----\nMIIBFAKECA\n-----END CERTIFICATE-----";

function makeConn(
  fields: Record<string, unknown>,
  type: IDatabaseConnection["type"] = "postgresql",
): IDatabaseConnection {
  return {
    type,
    connection: fields,
  } as unknown as IDatabaseConnection;
}

describe("buildPostgreSQLConfig SSL/TLS options", () => {
  it("preserves legacy defaults on fields form when sslCa is absent", () => {
    const noSsl = buildPostgreSQLConfig(
      makeConn({ host: "db.example.com", port: 5432, ssl: false }),
    );
    expect(noSsl.ssl).toBe(false);

    const sslNoCa = buildPostgreSQLConfig(
      makeConn({ host: "db.example.com", port: 5432, ssl: true }),
    );
    expect(sslNoCa.ssl).toEqual({ rejectUnauthorized: false });
  });

  it("enables strict certificate verification with sslCa and optional sslServername on fields form", () => {
    const withCa = buildPostgreSQLConfig(
      makeConn({
        host: "1.2.3.4",
        port: 5434,
        database: "realadvisor",
        username: "mako_ro",
        password: "pw",
        ssl: true,
        sslCa: `  ${FAKE_CA}  `,
      }),
    );
    expect(withCa.ssl).toEqual({
      ca: FAKE_CA,
      rejectUnauthorized: true,
    });

    const withCaAndSni = buildPostgreSQLConfig(
      makeConn({
        host: "1.2.3.4",
        port: 5434,
        ssl: true,
        sslCa: FAKE_CA,
        sslServername: "crm-db.theseus-bm.realadvisor.com",
      }),
    );
    expect(withCaAndSni.ssl).toEqual({
      ca: FAKE_CA,
      rejectUnauthorized: true,
      servername: "crm-db.theseus-bm.realadvisor.com",
    });
  });

  it("preserves legacy defaults and supports sslCa + sslServername on connection-string form", () => {
    const uriNoSsl = buildPostgreSQLConfig(
      makeConn({
        connectionString: "postgresql://u:p@db.example.com:5432/app",
        ssl: false,
      }),
    );
    expect(uriNoSsl.ssl).toBeUndefined();

    const uriSslNoCa = buildPostgreSQLConfig(
      makeConn({
        connectionString: "postgresql://u:p@db.example.com:5432/app",
        ssl: true,
      }),
    );
    expect(uriSslNoCa.ssl).toEqual({ rejectUnauthorized: false });

    const uriWithCa = buildPostgreSQLConfig(
      makeConn({
        connectionString:
          "postgresql://u:p@1.2.3.4:5434/realadvisor?sslmode=no-verify&application_name=mako",
        ssl: true,
        sslCa: FAKE_CA,
        sslServername: "crm-db.theseus-bm.realadvisor.com",
      }),
    );
    expect(uriWithCa.ssl).toEqual({
      ca: FAKE_CA,
      rejectUnauthorized: true,
      servername: "crm-db.theseus-bm.realadvisor.com",
    });
    expect("connectionString" in uriWithCa).toBe(true);
    if ("connectionString" in uriWithCa) {
      expect(uriWithCa.connectionString).not.toContain("sslmode=");
      expect(uriWithCa.connectionString).toContain("application_name=mako");
    }
  });

  it("keeps sslCa and sslServername unredacted while masking password in connection-secrets round-trip", () => {
    const stored = {
      host: "1.2.3.4",
      port: 5434,
      username: "mako_ro",
      password: "super-secret-password",
      ssl: true,
      sslCa: FAKE_CA,
      sslServername: "crm-db.theseus-bm.realadvisor.com",
    };
    const redacted = redactConnectionSecrets(stored);
    expect(redacted.password).toBe(SECRET_KEPT);
    expect(redacted.sslCa).toBe(FAKE_CA);
    expect(redacted.sslServername).toBe("crm-db.theseus-bm.realadvisor.com");

    const restored = restoreKeptSecrets(redacted, stored);
    expect(restored.password).toBe("super-secret-password");
    expect(restored.sslCa).toBe(FAKE_CA);
    expect(restored.sslServername).toBe("crm-db.theseus-bm.realadvisor.com");
  });
});
