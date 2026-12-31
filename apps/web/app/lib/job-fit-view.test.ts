import type { JobBriefCriteriaPayload, JobFitReportPayload } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { buildJobFitView, fitLineOf, unconfirmedConditionsCount } from "./job-fit-view";

const criteria: JobBriefCriteriaPayload = {
  criteria: [
    { id: "meet-1", kind: "meet", text: "Can explain design decisions" },
    { id: "meet-2", kind: "meet", text: "At least three years of SRE experience" },
    { id: "decline-1", kind: "decline", text: "Seeking management only" },
  ],
};

const report: JobFitReportPayload = {
  briefVersion: 2,
  profileVersion: 3,
  disclosureLevel: "full",
  judgments: [
    { criterionId: "meet-1", verdict: "unknown", evidence: null },
    {
      criterionId: "meet-2",
      verdict: "supports",
      evidence: { text: "Seven years of SRE listed." },
    },
    {
      criterionId: "decline-1",
      verdict: "against",
      evidence: { text: "Management-only preference listed." },
    },
  ],
  reading: "weak",
};

describe("buildJobFitView joins verdicts with criteria", () => {
  it("joins by criterion id, orders matches before questions and carries stored pins", () => {
    const view = buildJobFitView(report, criteria, new Date("2026-07-30T06:00:00Z"));
    expect(view).not.toBeNull();
    if (view === null) return;
    // supports first, then against+unknown — stable within groups.
    expect(view.judgments.map((row) => row.id)).toEqual(["meet-2", "meet-1", "decline-1"]);
    expect(view.judgments[0]).toEqual({
      id: "meet-2",
      kind: "meet",
      text: "At least three years of SRE experience",
      verdict: "supports",
      evidence: "Seven years of SRE listed.",
    });
    expect(view.supports).toBe(1);
    expect(view.unknown).toBe(2);
    // The stored statement's pins — never a live re-read.
    expect(view.briefVersion).toBe(2);
    expect(view.profileVersion).toBe(3);
    expect(view.generatedAt).toBe("2026-07-30T06:00:00.000Z");
    expect(view.reading).toBe("weak");
  });

  it("drops a judgment whose criterion text is missing; all-missing = null (pending face)", () => {
    const half = buildJobFitView(report, { criteria: criteria.criteria.slice(0, 2) }, new Date());
    expect(half?.judgments.map((row) => row.id)).toEqual(["meet-2", "meet-1"]);
    expect(buildJobFitView(report, { criteria: [] }, new Date())).toBeNull();
  });
});

describe("fitLineOf / unconfirmedConditionsCount", () => {
  it("projects ready→line, everything else→null", () => {
    const view = buildJobFitView(report, criteria, new Date());
    if (view === null) throw new Error("fixture must build");
    expect(fitLineOf({ kind: "ready", fit: view })).toEqual({
      reading: "weak",
      supports: 1,
      unknown: 2,
    });
    expect(fitLineOf({ kind: "pending" })).toBeNull();
    expect(fitLineOf({ kind: "no_brief" })).toBeNull();
    expect(fitLineOf(null)).toBeNull();
  });

  it("counts not_declared and no_row_for_currency as needing review but excludes outside", () => {
    expect(
      unconfirmedConditionsCount({
        occupation: "not_declared",
        location: "outside",
        salary: "no_row_for_currency",
        workstyle: "inside",
        employment: "no_condition",
      }),
    ).toBe(2);
    // The role-reversed axis counts its unknown too — employment
    // not_declared is the POSTING's silence, still an unavailable axis.
    expect(
      unconfirmedConditionsCount({
        occupation: "match",
        location: "inside",
        salary: "inside",
        workstyle: "inside",
        employment: "not_declared",
      }),
    ).toBe(1);
    expect(
      unconfirmedConditionsCount({
        occupation: "match",
        location: "inside",
        salary: "inside",
        workstyle: "inside",
        employment: "match",
      }),
    ).toBe(0);
  });
});
