import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type QualitySweepBudgetInput,
  type QualitySweepStart,
  qualitySweepAllowance,
} from "./quality-sweep-budget.js";

const now = Date.parse("2026-03-08T16:00:00Z");
const start: QualitySweepStart = {
  startId: "operation:first",
  unit: "https://github.com/example/fixture/issues/1",
  kind: "bug",
  scopes: ["old-bugs", "old-harness"],
  startedAt: "2026-03-08T15:00:00Z",
  localDate: "2026-03-09",
  timeZone: "Asia/Tokyo",
};
const input: QualitySweepBudgetInput = {
  starts: [],
  historyComplete: true,
  now,
  timeZone: "Asia/Tokyo",
  remaining: 3,
  unresolvedOwnedWork: false,
};
const ready = (remaining: number, localDate = "2026-03-09", timeZone = "Asia/Tokyo") => ({
  status: "ready",
  remaining,
  localDate,
  timeZone,
});
const second = {
  ...start,
  startId: "operation:second",
  unit: "https://github.com/example/fixture/issues/2",
  kind: "harness" as const,
  scopes: ["new-bugs", "new-harness"],
  startedAt: "2026-03-08T15:30:00Z",
};

describe("quality sweep new-start allowance", () => {
  it("is invariant under reorder and repeated observation", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 20 })), (ids) => {
        const starts = ids.map((id) => ({ ...start, startId: `start:${id}` }));
        const expected = ready(Math.max(0, 2 - new Set(ids).size));
        expect(qualitySweepAllowance({ ...input, starts })).toEqual(expected);
        expect(qualitySweepAllowance({ ...input, starts: [...starts].reverse() })).toEqual(
          expected,
        );
        expect(qualitySweepAllowance({ ...input, starts: [...starts, ...starts] })).toEqual(
          expected,
        );
      }),
    );
  });
  it.each([
    { starts: [], remaining: 2 },
    { starts: [start], remaining: 1 },
    { starts: [start, second], remaining: 0 },
    { starts: [second, start], remaining: 0 },
    { starts: [start, start], remaining: 1 },
    { starts: [start, { ...start, scopes: [...start.scopes].reverse() }], remaining: 1 },
  ])(
    "counts distinct starts across kinds/scopes in any order: $remaining",
    ({ starts, remaining }) => {
      expect(qualitySweepAllowance({ ...input, starts })).toEqual(ready(remaining));
    },
  );

  it.each([0, 1, 2, 3])("caps by invocation remaining %s", (remaining) => {
    expect(qualitySweepAllowance({ ...input, remaining })).toEqual(ready(Math.min(2, remaining)));
  });

  it.each([
    { historyComplete: false },
    { unresolvedOwnedWork: true },
    { now: Date.parse("2026-03-09T15:00:00Z"), unresolvedOwnedWork: true },
    { historyComplete: false, remaining: 0 },
  ])("does not admit with unknown history or unfinished ownership: %j", (patch) => {
    expect(qualitySweepAllowance({ ...input, starts: [start], ...patch }).status).toBe("pending");
  });

  it.each([
    { unit: "different-unit" },
    { kind: "harness" as const },
    { scopes: ["different-scope"] },
    { startedAt: "2026-03-08T15:01:00Z" },
  ])("refuses conflicting observations of one identity: %j", (patch) => {
    for (const starts of [
      [start, { ...start, ...patch }],
      [{ ...start, ...patch }, start],
    ]) {
      expect(qualitySweepAllowance({ ...input, starts })).toEqual({
        status: "pending",
        reason: "conflicting start identity",
      });
    }
  });

  it("persists the old effective zone before its midnight, adopts the request at midnight", () => {
    expect(
      qualitySweepAllowance({ ...input, starts: [start], timeZone: "America/Los_Angeles" }),
    ).toEqual(ready(1));
    expect(
      qualitySweepAllowance({
        ...input,
        starts: [start],
        now: Date.parse("2026-03-09T14:59:59Z"),
        timeZone: "America/Los_Angeles",
      }),
    ).toEqual(ready(1));
    expect(
      qualitySweepAllowance({
        ...input,
        starts: [start],
        now: Date.parse("2026-03-09T15:00:00Z"),
        timeZone: "America/Los_Angeles",
      }),
    ).toEqual(ready(2, "2026-03-09", "America/Los_Angeles"));
  });

  it("does not refund a start inside the new zone's overlapping date", () => {
    const early = { ...start, startedAt: "2026-03-08T14:00:00Z", localDate: "2026-03-08" };
    expect(
      qualitySweepAllowance({ ...input, starts: [early], timeZone: "Pacific/Honolulu" }),
    ).toEqual(ready(1, "2026-03-08", "Pacific/Honolulu"));
  });

  it.each([
    // New York's spring day lasts 23 hours, and its autumn day lasts 25.
    ["2026-03-08T05:00:00Z", "2026-03-08", "2026-03-09T03:59:59Z", "2026-03-09T04:00:00Z"],
    ["2026-11-01T04:00:00Z", "2026-11-01", "2026-11-02T04:59:59Z", "2026-11-02T05:00:00Z"],
  ])("uses IANA midnight across DST: %s", (startedAt, day, before, after) => {
    const observed = { ...start, startedAt, localDate: day, timeZone: "America/New_York" };
    expect(
      qualitySweepAllowance({
        ...input,
        starts: [observed],
        now: Date.parse(before),
        timeZone: "UTC",
      }),
    ).toEqual(ready(1, day, "America/New_York"));
    expect(
      qualitySweepAllowance({
        ...input,
        starts: [observed],
        now: Date.parse(after),
        timeZone: "UTC",
      }),
    ).toEqual(ready(2, after.slice(0, 10), "UTC"));
  });

  it("uses the most recent recorded day regardless of input order", () => {
    const older = {
      ...start,
      startId: "older",
      startedAt: "2026-03-08T01:00:00Z",
      localDate: "2026-03-07",
      timeZone: "America/Los_Angeles",
    };
    for (const starts of [
      [older, start],
      [start, older],
    ]) {
      expect(qualitySweepAllowance({ ...input, starts, timeZone: "UTC" })).toEqual(ready(1));
    }
  });

  it("refuses simultaneous latest records with disagreeing effective zones", () => {
    const tied = {
      ...second,
      startedAt: start.startedAt,
      timeZone: "UTC",
      localDate: "2026-03-08",
    };
    for (const starts of [
      [start, tied],
      [tied, start],
    ]) {
      expect(qualitySweepAllowance({ ...input, starts }).status).toBe("pending");
    }
  });

  it.each([
    { now: Number.NaN },
    { now: Number.POSITIVE_INFINITY },
    { now: 1e20 },
    { timeZone: "Not/A_Zone" },
    { timeZone: "+09:00" },
    { remaining: -1 },
    { remaining: 0.5 },
    { remaining: Number.POSITIVE_INFINITY },
  ])("rejects invalid clock/zone/remaining: %j", (patch) => {
    expect(qualitySweepAllowance({ ...input, starts: [start], ...patch }).status).toBe("pending");
  });

  it.each([
    { startedAt: "tomorrow" },
    { startedAt: "2026-03-08T17:00:00Z" },
    { startedAt: "2026-02-30T15:00:00Z" },
    { localDate: "2026-03-08" },
    { timeZone: "Not/A_Zone" },
    { startId: "" },
  ])("rejects invalid/future or inconsistent start: %j", (patch) => {
    expect(qualitySweepAllowance({ ...input, starts: [{ ...start, ...patch }] }).status).toBe(
      "pending",
    );
  });
});
