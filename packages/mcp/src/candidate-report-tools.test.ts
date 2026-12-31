import {
  type CandidateReport,
  candidateReportOutputSchema,
  candidateReportSchema,
  reportEventOutputSchema,
  reportEventSchema,
  reportHighlightOutputSchema,
  reportHighlightSchema,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { toCandidateReportOutput } from "./candidate-report-tools";

/**
 * The mirror round-trip (spec AC19): `toCandidateReportOutput` over a
 * representative canonical report parses under `candidateReportOutputSchema`,
 * and converting the ISO strings back to `Date`s reproduces the canonical
 * report EXACTLY — so every non-instant field passed through unchanged and every
 * instant changed only its type. The fixtures parse under the canonical
 * schema first, so the claim is about real report shapes, not hand-invented
 * ones.
 */

const JOB_A = "11111111-1111-4111-8111-111111111111";
const JOB_B = "22222222-2222-4222-8222-222222222222";
const CANDIDACY_A = "33333333-3333-4333-8333-333333333333";

const NOW = new Date("2026-07-14T12:00:00.000Z");
const WINDOW_START = new Date("2026-06-15T00:00:00.000Z");
const EVENT_AT = new Date("2026-07-01T09:30:00.000Z");
const EARLIER_AT = new Date("2026-06-20T08:00:00.000Z");

/** A rich canonical report: highlight present, normal status. */
function richReport(): CandidateReport {
  return candidateReportSchema.parse({
    window: "m1",
    windowStart: WINDOW_START,
    generatedAt: NOW,
    events: {
      items: [
        {
          kind: "candidacy_transition",
          occurredAt: EVENT_AT,
          jobId: JOB_A,
          candidacyId: CANDIDACY_A,
          toState: "screening_passed",
        },
        { kind: "mutual", occurredAt: EARLIER_AT, jobId: JOB_B, candidacyId: null, toState: null },
      ],
      totalCount: 5,
    },
    highlight: {
      jobId: JOB_A,
      candidacyId: CANDIDACY_A,
      stage: "applied",
      entries: [
        { stage: "considered", occurredAt: EARLIER_AT },
        { stage: "applied", occurredAt: EVENT_AT },
      ],
    },
    status: "normal",
    quietBreakdown: null,
  } satisfies CandidateReport);
}

/** The null-arm canonical report: no highlight, quiet breakdown present. */
function quietReport(): CandidateReport {
  return candidateReportSchema.parse({
    window: "m6",
    windowStart: WINDOW_START,
    generatedAt: NOW,
    events: { items: [], totalCount: 0 },
    highlight: null,
    status: "quiet",
    quietBreakdown: { active: 2 },
  } satisfies CandidateReport);
}

/** ISO → Date, the inverse of the converter, for the round-trip identity. */
function fromOutput(out: ReturnType<typeof toCandidateReportOutput>): unknown {
  return {
    ...out,
    windowStart: new Date(out.windowStart),
    generatedAt: new Date(out.generatedAt),
    events: {
      ...out.events,
      items: out.events.items.map((item) => ({ ...item, occurredAt: new Date(item.occurredAt) })),
    },
    highlight:
      out.highlight === null
        ? null
        : {
            ...out.highlight,
            entries: out.highlight.entries.map((entry) => ({
              ...entry,
              occurredAt: new Date(entry.occurredAt),
            })),
          },
  };
}

describe("candidateReportOutputSchema mirrors the canonical schema", () => {
  it("carries the canonical key sets at every nesting level", () => {
    expect(Object.keys(candidateReportOutputSchema.shape).sort()).toEqual(
      Object.keys(candidateReportSchema.shape).sort(),
    );
    expect(Object.keys(reportEventOutputSchema.shape).sort()).toEqual(
      Object.keys(reportEventSchema.shape).sort(),
    );
    expect(Object.keys(reportHighlightOutputSchema.shape).sort()).toEqual(
      Object.keys(reportHighlightSchema.shape).sort(),
    );
  });
});

describe("toCandidateReportOutput round-trip (AC19)", () => {
  it("a rich report (highlight, dated events) survives the round trip exactly", () => {
    const report = richReport();
    const out = toCandidateReportOutput(report);
    // The wire shape is exactly the published contract.
    candidateReportOutputSchema.parse(out);
    // Every instant is the canonical one's ISO form…
    expect(out.windowStart).toBe(WINDOW_START.toISOString());
    expect(out.generatedAt).toBe(NOW.toISOString());
    expect(out.events.items[1]?.occurredAt).toBe(EARLIER_AT.toISOString());
    // …and converting them back reproduces the canonical report EXACTLY,
    // so no non-instant field was reshaped, dropped, or re-derived on the way.
    expect(candidateReportSchema.parse(fromOutput(out))).toEqual(report);
  });

  it("the null arm (no highlight, quiet breakdown) survives too", () => {
    const report = quietReport();
    const out = toCandidateReportOutput(report);
    candidateReportOutputSchema.parse(out);
    expect(out.highlight).toBeNull();
    expect(out.quietBreakdown).toEqual({ active: 2 });
    expect(candidateReportSchema.parse(fromOutput(out))).toEqual(report);
  });
});
