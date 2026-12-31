import { describe, expect, it } from "vitest";
import { resolveBusyWindow } from "./busy-window";

const DAY_MS = 24 * 60 * 60 * 1000;
// An arbitrary epoch instant — the contract is relative to it, never to today.
const NOW = 1_800_000_000_000;

const url = (from: string | null, to: string | null): URL => {
  const target = new URL("http://localhost/org/calendar/window");
  if (from !== null) target.searchParams.set("from", from);
  if (to !== null) target.searchParams.set("to", to);
  return target;
};
const iso = (ms: number): string => new Date(ms).toISOString();
const resolve = (from: number, to: number) => resolveBusyWindow(url(iso(from), iso(to)), NOW);

describe("resolveBusyWindow — invalid: malformed, reversed, empty, oversized", () => {
  it("a missing or unparsable bound is invalid", () => {
    expect(resolveBusyWindow(url(null, iso(NOW + DAY_MS)), NOW)).toEqual({ kind: "invalid" });
    expect(resolveBusyWindow(url(iso(NOW), null), NOW)).toEqual({ kind: "invalid" });
    expect(resolveBusyWindow(url("yesterday", iso(NOW + DAY_MS)), NOW)).toEqual({
      kind: "invalid",
    });
  });

  it("from == to and to < from are invalid", () => {
    expect(resolve(NOW, NOW)).toEqual({ kind: "invalid" });
    expect(resolve(NOW + DAY_MS, NOW)).toEqual({ kind: "invalid" });
  });

  it("14 days is the widest window: exactly 14 days resolves, 14 days + 1ms is invalid", () => {
    const widestTo = NOW + 14 * DAY_MS;
    expect(resolve(NOW, widestTo)).toMatchObject({ kind: "window" });
    expect(resolve(NOW, widestTo + 1)).toEqual({ kind: "invalid" });
  });
});

describe("resolveBusyWindow — outside: past 8 days back or 92 days ahead", () => {
  it("from = now − 8d is on the horizon; now − 8d − 1ms is outside", () => {
    const horizonFrom = NOW - 8 * DAY_MS;
    expect(resolve(horizonFrom, NOW - 7 * DAY_MS)).toMatchObject({ kind: "window" });
    expect(resolve(horizonFrom - 1, NOW - 7 * DAY_MS)).toEqual({ kind: "outside" });
  });

  it("to = now + 92d is on the horizon; now + 92d + 1ms is outside", () => {
    const horizonTo = NOW + 92 * DAY_MS;
    expect(resolve(NOW + 91 * DAY_MS, horizonTo)).toMatchObject({ kind: "window" });
    expect(resolve(NOW + 91 * DAY_MS, horizonTo + 1)).toEqual({ kind: "outside" });
  });

  it("invalid outranks outside: a reversed ask far in the future is still the typed refusal", () => {
    expect(resolve(NOW + 200 * DAY_MS, NOW + 199 * DAY_MS)).toEqual({ kind: "invalid" });
  });
});

describe("resolveBusyWindow — window carries the parsed bounds", () => {
  it("returns the instants it parsed, as Dates", () => {
    const resolved = resolve(NOW + DAY_MS, NOW + 3 * DAY_MS);
    expect(resolved).toEqual({
      kind: "window",
      from: new Date(NOW + DAY_MS),
      to: new Date(NOW + 3 * DAY_MS),
    });
  });
});
