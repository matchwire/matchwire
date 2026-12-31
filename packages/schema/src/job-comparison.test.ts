import { describe, expect, it } from "vitest";
import {
  compareJobToDesires,
  JOB_COMPARISON_AXES,
  JOB_COMPARISON_VERDICTS,
  judgeMatchFit,
  MATCH_FIT_VALUES,
  matchFitOf,
} from "./job-comparison";

const OCCUPATION_A = "00000000-0000-4000-8000-00000000000a";
const OCCUPATION_B = "00000000-0000-4000-8000-00000000000b";

const prefs = {
  desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" as const }],
  desiredOfficeFrequency: { min: "remote_only" as const, max: "office_1_2_days" as const },
  desiredLocations: ["JP-13"],
  desiredOccupations: [{ id: OCCUPATION_A, name: "SRE" }],
};

describe("compareJobToDesires — the four-axis verdict, one derivation for every face", () => {
  it("compares yearly maxima to desired minima, annualizes monthly pay and distinguishes hourly or currency mismatch from undisclosed pay", () => {
    const base = { title: "SRE" };
    expect(
      compareJobToDesires(prefs, {
        ...base,
        baseSalary: { currency: "JPY", min: 5_000_000, max: 7_000_000, unit: "YEAR" },
      }).salary,
    ).toBe("inside");
    expect(
      compareJobToDesires(prefs, {
        ...base,
        baseSalary: { currency: "JPY", min: 4_000_000, max: 5_000_000, unit: "YEAR" },
      }).salary,
    ).toBe("outside");
    expect(
      compareJobToDesires(prefs, {
        ...base,
        baseSalary: { currency: "JPY", min: 500_000, unit: "MONTH" },
      }).salary,
    ).toBe("inside");
    expect(
      compareJobToDesires(prefs, {
        ...base,
        baseSalary: { currency: "JPY", min: 3_000, unit: "HOUR" },
      }).salary,
    ).toBe("unknown");
    expect(
      compareJobToDesires(prefs, {
        ...base,
        baseSalary: { currency: "USD", min: 100_000, unit: "YEAR" },
      }).salary,
    ).toBe("unknown");
    expect(compareJobToDesires(prefs, base).salary).toBe("undisclosed");
    expect(
      compareJobToDesires(
        { ...prefs, desiredSalaries: [] },
        { ...base, baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" } },
      ).salary,
    ).toBe("unknown");
  });

  it("office frequency distinguishes matches, step-five clarification, remote-only mismatch and undisclosed requirements", () => {
    expect(compareJobToDesires(prefs, { title: "x", remote: "full" }).workstyle).toBe("match");
    expect(compareJobToDesires(prefs, { title: "x", remote: "hybrid" }).workstyle).toBe("match");
    expect(
      compareJobToDesires(
        {
          ...prefs,
          desiredOfficeFrequency: { min: "remote_only", max: "office_daily_remote_ok" },
        },
        { title: "x", remote: "none" },
      ).workstyle,
    ).toBe("confirm");
    expect(compareJobToDesires(prefs, { title: "x", remote: "none" }).workstyle).toBe("outside");
    expect(compareJobToDesires(prefs, { title: "x" }).workstyle).toBe("undisclosed");
  });

  it("compares occupation IDs by overlap, distinguishes missing job data and accepts unrestricted preferences", () => {
    const occupation = (id: string) => ({ id, name: "x" });
    expect(
      compareJobToDesires(prefs, { title: "x", occupations: [occupation(OCCUPATION_A)] })
        .occupation,
    ).toBe("match");
    expect(
      compareJobToDesires(prefs, { title: "x", occupations: [occupation(OCCUPATION_B)] })
        .occupation,
    ).toBe("outside");
    expect(compareJobToDesires(prefs, { title: "x", occupations: [] }).occupation).toBe("unknown");
    expect(compareJobToDesires(prefs, { title: "x" }).occupation).toBe("unknown");
    expect(
      compareJobToDesires(
        { ...prefs, desiredOccupations: [] },
        { title: "x", occupations: [occupation(OCCUPATION_B)] },
      ).occupation,
    ).toBe("match");
    // A reference without a display name still compares — identity is the number alone.
    expect(
      compareJobToDesires(
        { ...prefs, desiredOccupations: [{ id: OCCUPATION_A }] },
        { title: "x", occupations: [{ id: OCCUPATION_A }] },
      ).occupation,
    ).toBe("match");
  });

  it("uses region containment, distinguishes hidden locations and accepts unrestricted location preferences", () => {
    expect(compareJobToDesires(prefs, { title: "x", jobLocation: "JP-13" }).location).toBe("match");
    expect(compareJobToDesires(prefs, { title: "x", jobLocations: ["JP-27"] }).location).toBe(
      "outside",
    );
    expect(compareJobToDesires(prefs, { title: "x" }).location).toBe("undisclosed");
    expect(
      compareJobToDesires({ ...prefs, desiredLocations: [] }, { title: "x", jobLocation: "JP-27" })
        .location,
    ).toBe("match");
  });

  it("closes the set of axes and verdicts", () => {
    expect([...JOB_COMPARISON_AXES]).toEqual(["salary", "workstyle", "occupation", "location"]);
    expect([...JOB_COMPARISON_VERDICTS]).toEqual([
      "inside",
      "match",
      "outside",
      "confirm",
      "undisclosed",
      "unknown",
    ]);
  });
});

describe("matchFitOf / judgeMatchFit — the match card's chips (D-087)", () => {
  it("maps inside and matching to fit, confirmation to close and outside to mismatch, omitting hidden or incomparable chips", () => {
    expect([...MATCH_FIT_VALUES]).toEqual(["fit", "near", "out", "none"]);
    expect(JOB_COMPARISON_VERDICTS.map(matchFitOf)).toEqual([
      "fit",
      "fit",
      "out",
      "near",
      "none",
      "none",
    ]);
  });

  it("combines all four axes in one pass", () => {
    expect(
      judgeMatchFit(
        {
          ...prefs,
          desiredOfficeFrequency: { min: "remote_only", max: "office_daily_remote_ok" },
        },
        {
          title: "SRE",
          baseSalary: { currency: "JPY", min: 7_000_000, max: 9_000_000, unit: "YEAR" },
          remote: "none",
          jobLocation: "JP-13",
          occupations: [{ id: OCCUPATION_B, name: "x" }],
        },
      ),
    ).toEqual({ salary: "fit", workstyle: "near", occupation: "out", location: "fit" });
    expect(judgeMatchFit(prefs, { title: "x" })).toEqual({
      salary: "none",
      workstyle: "none",
      occupation: "none",
      location: "none",
    });
  });
});
