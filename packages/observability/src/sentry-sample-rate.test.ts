import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { resolveTracesSampleRate } from "./sentry-sample-rate";

describe("resolveTracesSampleRate", () => {
  it.each([
    ["undefined", undefined],
    ["empty string", ""],
    ["whitespace only", "   "],
    ["tab/newline whitespace", " \t\n "],
  ])("returns the 1.0 default for %s", (_name, input) => {
    expect(resolveTracesSampleRate(input)).toBe(1.0);
  });

  it.each([
    ["zero", "0", 0],
    ["one", "1", 1],
    ["decimal with leading dot", ".5", 0.5],
    ["padded", " 0.1 ", 0.1],
    ["scientific notation", "1e-2", 0.01],
  ])("passes through in-range %s", (_name, input, expected) => {
    expect(resolveTracesSampleRate(input)).toBe(expected);
  });

  it.each([
    ["letters", "abc"],
    ["NaN literal", "NaN"],
    ["Infinity", "Infinity"],
    ["negative Infinity", "-Infinity"],
    ["mixed", "0.1x"],
  ])("falls back to 1.0 for unparseable %s", (_name, input) => {
    expect(resolveTracesSampleRate(input)).toBe(1.0);
  });

  it("maps any finite numeric string into [0, 1], clamped", () => {
    fc.assert(
      fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), (n) => {
        const result = resolveTracesSampleRate(String(n));
        expect(result).toBeGreaterThanOrEqual(0);
        expect(result).toBeLessThanOrEqual(1);
        expect(result).toBe(Math.min(1, Math.max(0, n)));
      }),
    );
  });

  it("never throws and always returns a value in [0, 1] for any string", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.constant(undefined)), (s) => {
        const result = resolveTracesSampleRate(s);
        expect(Number.isFinite(result)).toBe(true);
        expect(result).toBeGreaterThanOrEqual(0);
        expect(result).toBeLessThanOrEqual(1);
      }),
    );
  });
});
