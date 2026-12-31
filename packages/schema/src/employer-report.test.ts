import { describe, expect, it } from "vitest";
import {
  EMPLOYER_REPORT_FUNNEL_STAGES,
  employerFlowOutputSchema,
  employerMarketSnapshotSchema,
  employerReportEventKindSchema,
  employerReportEventsOutputSchema,
  employerTrendOutputSchema,
} from "./employer-report";

/**
 * The MCP-boundary output schemas mirror the database report shapes with
 * ISO datetimes where the database schemas carry `z.date()`, strict
 * everywhere, and the market schema reused as-is (no dates, no twin). The
 * compile pin to the db types lives at the consumer (`@matchwire/mcp`'s
 * converters).
 */

const stages = (measurableCount: number | null) =>
  EMPLOYER_REPORT_FUNNEL_STAGES.map((stage) =>
    stage === "considered"
      ? { stage, measurable: false, count: null, rateFromPrevious: null }
      : { stage, measurable: true, count: measurableCount ?? 0, rateFromPrevious: null },
  );

const JOB_ID = "0d9c1f8e-2b3a-4c5d-8e7f-a9b8c7d6e222";

describe("employerFlowOutputSchema", () => {
  const flow = {
    window: "m1",
    windowStart: "2026-06-19T00:00:00.000Z",
    generatedAt: "2026-07-19T04:00:00.000Z",
    jobs: [{ jobId: JOB_ID, cohortSize: 2, stages: stages(1) }],
    total: { cohortSize: 2, stages: stages(1) },
  };

  it("parses the representative value and stays strict", () => {
    expect(employerFlowOutputSchema.parse(flow)).toEqual(flow);
    expect(employerFlowOutputSchema.safeParse({ ...flow, unknownKey: 1 }).success).toBe(false);
  });

  it("refuses non-ISO instants — the boundary speaks strings, never Date", () => {
    expect(employerFlowOutputSchema.safeParse({ ...flow, windowStart: new Date() }).success).toBe(
      false,
    );
    expect(employerFlowOutputSchema.safeParse({ ...flow, generatedAt: "yesterday" }).success).toBe(
      false,
    );
  });

  it("pins the stage-row count: every job carries all funnel stages", () => {
    const short = {
      ...flow,
      jobs: [{ jobId: JOB_ID, cohortSize: 0, stages: stages(0).slice(1) }],
    };
    expect(employerFlowOutputSchema.safeParse(short).success).toBe(false);
  });
});

describe("employerTrendOutputSchema", () => {
  it("parses the Stage1 honest empty vessel and a filled point (ISO start)", () => {
    const empty = { granularity: "week", measurable: false, points: [] };
    expect(employerTrendOutputSchema.parse(empty)).toEqual(empty);
    const filled = {
      granularity: "month",
      measurable: true,
      points: [{ start: "2026-07-01T00:00:00.000Z", count: 3 }],
    };
    expect(employerTrendOutputSchema.parse(filled)).toEqual(filled);
    expect(
      employerTrendOutputSchema.safeParse({
        ...filled,
        points: [{ start: new Date(), count: 3 }],
      }).success,
    ).toBe(false);
  });
});

describe("employerReportEventKindSchema", () => {
  it("is the closed list of kinds eventsForJobs emits — the dormant delegation-start kind is gone", () => {
    expect(employerReportEventKindSchema.options).toEqual([
      "published",
      "interested",
      "replied",
      "applied",
      "interview_confirmed",
      "transition",
    ]);
    expect(employerReportEventKindSchema.safeParse("delegation_" + "started").success).toBe(false);
  });
});

describe("employerReportEventsOutputSchema", () => {
  const events = {
    items: [
      {
        kind: "transition",
        occurredAt: "2026-07-10T09:00:00.000Z",
        jobId: JOB_ID,
        candidateName: "Hana Applicant",
        deciderName: null,
        toState: "interviewing",
        bad: false,
      },
      {
        kind: "published",
        occurredAt: "2026-07-01T00:00:00.000Z",
        jobId: JOB_ID,
        candidateName: null,
        deciderName: null,
        toState: null,
        bad: false,
      },
    ],
    totalCount: 5,
  };

  it("parses the representative value (capped items + uncapped totalCount) and refuses Date instants", () => {
    expect(employerReportEventsOutputSchema.parse(events)).toEqual(events);
    expect(
      employerReportEventsOutputSchema.safeParse({
        ...events,
        items: [{ ...events.items[0], occurredAt: new Date() }],
      }).success,
    ).toBe(false);
  });
});

describe("employerMarketSnapshotSchema is the market tool's schema AS-IS (no dates, no twin)", () => {
  it("parses a representative snapshot — the same schema the db read model parses with", () => {
    const snapshot = {
      jobs: [{ jobId: JOB_ID, fit: 4, new7d: 1, bands: { below: 1, within: 2, above: 1 } }],
      union: null,
    };
    expect(employerMarketSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  });
});
