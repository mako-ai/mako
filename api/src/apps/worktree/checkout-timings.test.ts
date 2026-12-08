import { describe, expect, it } from "vitest";
import { parseCheckoutTimings } from "./branches";

describe("parseCheckoutTimings", () => {
  it("parses fetchMs, resetMs, cleanMs, repoBytes, commitsFetched from stdout", () => {
    const out =
      "some git notice\n__MAKO_CHECKOUT_TIMINGS__ 1240 830 1920 148201920 3\n";
    expect(parseCheckoutTimings(out, 412)).toEqual({
      ensureBoxMs: 412,
      fetchMs: 1240,
      resetMs: 830,
      cleanMs: 1920,
      repoBytes: 148201920,
      commitsFetched: 3,
    });
  });

  it("returns undefined when marker is missing or malformed", () => {
    expect(parseCheckoutTimings("", 10)).toBeUndefined();
    expect(
      parseCheckoutTimings("__MAKO_CHECKOUT_TIMINGS__ 10 NaN 20 0 0", 10),
    ).toBeUndefined();
    expect(
      parseCheckoutTimings("__MAKO_CHECKOUT_TIMINGS__ -1 10 20 0 0", 10),
    ).toBeUndefined();
  });
});
