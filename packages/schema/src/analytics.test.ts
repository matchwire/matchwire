import { describe, expect, it } from "vitest";
import {
  employerActivitySummarySchema,
  employerActivityWindowSchema,
  jobFunnelSummarySchema,
} from "./analytics";
import { candidacyStateCountsSchema } from "./pipeline";

/**
 * Analytics output-mirror unit tests: the mirrors are
 * strict at every level, the enum-keyed records are exhaustive over the
 * locked vocabularies (the `satisfies` pins make a missing kind/state a
 * BUILD error; these runtime tests guard the schema side), the window
 * shape's key set carries no field for suppressed signals, and `reached`
 * REUSES the pipeline's 8-state mirror instead of forking it.
 */

const window = () => ({
  impressions: { total: 3, bySurface: { match: 2, "mcp:job-search": 1 } },
  interestsReceived: 2,
  interestsSent: 1,
  applications: 4,
  outcomes: { mutual_interest: 1, agreed: 0, hired: 1, withdrawn: 0, declined: 0 },
});

const summary = () => ({ total: window(), last30d: window() });

const funnel = () => ({
  jobId: "11111111-1111-4111-8111-111111111111",
  title: "Founding Engineer",
  published: true,
  reached: {
    applied: 2,
    screening_passed: 1,
    interviewing: 1,
    offered: 1,
    accepted: 0,
    converted: 0,
    withdrawn: 0,
    declined: 0,
  },
});

describe("employerActivityWindowSchema", () => {
  it("parses a representative window, bySurface being a free-vocabulary record", () => {
    expect(employerActivityWindowSchema.parse(window())).toEqual(window());
    const emptySurfaces = { ...window(), impressions: { total: 0, bySurface: {} } };
    expect(employerActivityWindowSchema.parse(emptySurfaces)).toEqual(emptySurfaces);
  });

  it("is strict at every level: unknown keys rejected in the window, impressions, and records", () => {
    expect(employerActivityWindowSchema.safeParse({ ...window(), extra: 1 }).success).toBe(false);
    expect(
      employerActivityWindowSchema.safeParse({
        ...window(),
        impressions: { total: 1, bySurface: {}, extra: 1 },
      }).success,
    ).toBe(false);
    expect(
      employerActivityWindowSchema.safeParse({
        ...window(),
        outcomes: { ...window().outcomes, ghosted: 1 },
      }).success,
    ).toBe(false);
  });

  it("rejects negative and non-integer counts, including inside bySurface", () => {
    expect(
      employerActivityWindowSchema.safeParse({ ...window(), interestsReceived: -1 }).success,
    ).toBe(false);
    expect(employerActivityWindowSchema.safeParse({ ...window(), applications: 1.5 }).success).toBe(
      false,
    );
    expect(
      employerActivityWindowSchema.safeParse({
        ...window(),
        impressions: { total: 1, bySurface: { match: -1 } },
      }).success,
    ).toBe(false);
  });

  it("enum-keyed records are exhaustive: a missing kind fails the parse", () => {
    const { hired: _droppedOutcome, ...outcomesMissing } = window().outcomes;
    expect(
      employerActivityWindowSchema.safeParse({ ...window(), outcomes: outcomesMissing }).success,
    ).toBe(false);
  });

  it("accepts only the activity fields and rejects extra counts", () => {
    expect(Object.keys(employerActivityWindowSchema.shape).sort()).toEqual([
      "applications",
      "impressions",
      "interestsReceived",
      "interestsSent",
      "outcomes",
    ]);
    expect(
      employerActivityWindowSchema.safeParse({
        ...window(),
        extraCounts: { opened: 0, closed: 0, deferred: 0 },
      }).success,
    ).toBe(false);
    // And no *Token key anywhere (opaque tokens never cross the tool boundary).
    for (const shape of [employerActivityWindowSchema.shape, jobFunnelSummarySchema.shape]) {
      expect(Object.keys(shape).filter((key) => key.toLowerCase().includes("token"))).toEqual([]);
    }
  });
});

describe("employerActivitySummarySchema", () => {
  it("parses both fixed windows and rejects a third window or a missing one", () => {
    expect(employerActivitySummarySchema.parse(summary())).toEqual(summary());
    expect(
      employerActivitySummarySchema.safeParse({ ...summary(), last7d: window() }).success,
    ).toBe(false);
    expect(employerActivitySummarySchema.safeParse({ total: window() }).success).toBe(false);
  });
});

describe("jobFunnelSummarySchema", () => {
  it("parses a representative funnel row", () => {
    expect(jobFunnelSummarySchema.parse(funnel())).toEqual(funnel());
  });

  it("is strict and rejects a non-uuid job id", () => {
    expect(jobFunnelSummarySchema.safeParse({ ...funnel(), extra: 1 }).success).toBe(false);
    expect(jobFunnelSummarySchema.safeParse({ ...funnel(), jobId: "not-a-uuid" }).success).toBe(
      false,
    );
  });

  it("reuses the pipeline's exhaustive 8-state mirror for reached counts", () => {
    expect(jobFunnelSummarySchema.shape.reached.shape).toBe(candidacyStateCountsSchema.shape);
    const { applied: _dropped, ...missing } = funnel().reached;
    expect(jobFunnelSummarySchema.safeParse({ ...funnel(), reached: missing }).success).toBe(false);
    expect(
      jobFunnelSummarySchema.safeParse({ ...funnel(), reached: { ...funnel().reached, hired: 1 } })
        .success,
    ).toBe(false);
  });
});
