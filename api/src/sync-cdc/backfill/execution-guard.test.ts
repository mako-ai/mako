import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelInngestFlowRuns } from "./execution-guard";

describe("cancelInngestFlowRuns", () => {
  const origBaseUrl = process.env.INNGEST_BASE_URL;
  const origSigningKey = process.env.INNGEST_SIGNING_KEY;
  const origFetch = globalThis.fetch;

  afterEach(() => {
    if (origBaseUrl === undefined) delete process.env.INNGEST_BASE_URL;
    else process.env.INNGEST_BASE_URL = origBaseUrl;
    if (origSigningKey === undefined) delete process.env.INNGEST_SIGNING_KEY;
    else process.env.INNGEST_SIGNING_KEY = origSigningKey;
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it("skips Cloud bulk-cancel REST API when INNGEST_BASE_URL is self-hosted", async () => {
    process.env.INNGEST_BASE_URL =
      "http://mako-inngest.mako-prod.svc.cluster.local:8288";
    process.env.INNGEST_SIGNING_KEY = "signkey-selfhosted-test";
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const ok = await cancelInngestFlowRuns("flow-123");
    expect(ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("calls Cloud bulk-cancel REST API when INNGEST_BASE_URL is unset", async () => {
    delete process.env.INNGEST_BASE_URL;
    process.env.INNGEST_SIGNING_KEY = "signkey-cloud-test";
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "cancel-1" }),
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const ok = await cancelInngestFlowRuns("flow-456");
    expect(ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://api.inngest.com/v1/cancellations",
    );
  });
});
