import { describe, expect, it } from "vitest";
import {
  isSensitiveHeaderName,
  resolveConnectionHttpHeaders,
} from "./http-headers";

describe("resolveConnectionHttpHeaders", () => {
  it("returns undefined when no headers are configured", () => {
    expect(resolveConnectionHttpHeaders(undefined)).toBeUndefined();
    expect(resolveConnectionHttpHeaders({})).toBeUndefined();
    expect(resolveConnectionHttpHeaders({ httpHeaders: [] })).toBeUndefined();
    expect(
      resolveConnectionHttpHeaders({
        httpHeaders: [{ name: "  ", value: "  " }],
      }),
    ).toBeUndefined();
  });

  it("resolves generic httpHeaders array and trims names and values", () => {
    expect(
      resolveConnectionHttpHeaders({
        httpHeaders: [
          { name: " CF-Access-Client-Id ", value: " id-123.access " },
          {
            name: "CF-Access-Client-Secret",
            value: "secret-abc",
            secret: true,
          },
          { name: "X-Tenant", value: "es", secret: false },
        ],
      }),
    ).toEqual({
      "CF-Access-Client-Id": "id-123.access",
      "CF-Access-Client-Secret": "secret-abc",
      "X-Tenant": "es",
    });
  });

  it("accepts a plain Record<string, string>", () => {
    expect(
      resolveConnectionHttpHeaders({
        httpHeaders: {
          Authorization: "Bearer tok-123",
          "X-Custom": "value",
        },
      }),
    ).toEqual({
      Authorization: "Bearer tok-123",
      "X-Custom": "value",
    });
  });

  it("deduplicates header names case-insensitively with last entry winning", () => {
    expect(
      resolveConnectionHttpHeaders({
        httpHeaders: [
          { name: "x-api-key", value: "old" },
          { name: "X-Api-Key", value: "new" },
        ],
      }),
    ).toEqual({
      "X-Api-Key": "new",
    });
  });

  it("preserves backwards compatibility with legacy cf_access_client_* fields", () => {
    expect(
      resolveConnectionHttpHeaders({
        cf_access_client_id: "legacy-id.access",
        cf_access_client_secret: "legacy-secret",
      }),
    ).toEqual({
      "CF-Access-Client-Id": "legacy-id.access",
      "CF-Access-Client-Secret": "legacy-secret",
    });
  });

  it("lets explicit httpHeaders override legacy cf_access_client_* fields", () => {
    expect(
      resolveConnectionHttpHeaders({
        cf_access_client_id: "legacy-id.access",
        cf_access_client_secret: "legacy-secret",
        httpHeaders: [{ name: "cf-access-client-secret", value: "new-secret" }],
      }),
    ).toEqual({
      "cf-access-client-secret": "new-secret",
      "CF-Access-Client-Id": "legacy-id.access",
    });
  });

  it("throws when only one legacy Cloudflare Access field is set", () => {
    expect(() =>
      resolveConnectionHttpHeaders({ cf_access_client_id: "only-id" }),
    ).toThrow(/cf_access_client_id and cf_access_client_secret/);
  });

  it("rejects invalid header names and header injection characters", () => {
    expect(() =>
      resolveConnectionHttpHeaders({
        httpHeaders: [{ name: "Bad Header", value: "ok" }],
      }),
    ).toThrow(/Invalid HTTP header name/);

    expect(() =>
      resolveConnectionHttpHeaders({
        httpHeaders: [{ name: "X-Test", value: "foo\r\nInjected: bar" }],
      }),
    ).toThrow(/control characters/);

    expect(() =>
      resolveConnectionHttpHeaders({
        httpHeaders: [{ name: "", value: "orphan-value" }],
      }),
    ).toThrow(/cannot be empty/);
  });

  it("identifies sensitive header names", () => {
    expect(isSensitiveHeaderName("Authorization")).toBe(true);
    expect(isSensitiveHeaderName("CF-Access-Client-Secret")).toBe(true);
    expect(isSensitiveHeaderName("X-API-Key")).toBe(true);
    expect(isSensitiveHeaderName("CF-Access-Client-Id")).toBe(false);
    expect(isSensitiveHeaderName("X-Tenant-Id")).toBe(false);
  });
});
