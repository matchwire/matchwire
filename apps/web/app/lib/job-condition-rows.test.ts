import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  candidateProfileSchema,
  type JobConditionRule,
  type OccupationNamesById,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { type JobConditionRowSource, jobConditionRowViews } from "./job-condition-rows";

const profile = (overrides: Record<string, unknown> = {}): CandidateProfile =>
  candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Hana Condition" },
    ...overrides,
  });

const NO_FULL_REMOTE: JobConditionRule = {
  when: [{ field: "remote", anyOf: ["full"] }],
};
const HOKKAIDO: JobConditionRule = {
  when: [{ field: "location", anyOf: ["JP-01"] }],
};
const NO_ENGINEERS: JobConditionRule = {
  when: [{ field: "occupation", anyOfTerms: ["エンジニア", "engineer"] }],
};

const ENGINEER_ID = "00000000-0000-4000-8000-0000000000e1";
const SALES_ID = "00000000-0000-4000-8000-0000000000a1";
/** A number the map does not carry — a deleted row, or one that never existed. */
const ROWLESS_ID = "00000000-0000-4000-8000-0000000000ff";
const NAMES: OccupationNamesById = new Map([
  [
    ENGINEER_ID,
    {
      en: "Software Engineer",
      ja: "ソフトウェアエンジニア",
      zhHans: "软件工程师",
      zhHant: "軟體工程師",
    },
  ],
  [
    SALES_ID,
    { en: "Sales Manager", ja: "営業マネージャー", zhHans: "销售经理", zhHant: "銷售經理" },
  ],
]);

const row = (
  id: string,
  overrides: Partial<JobConditionRowSource> = {},
): JobConditionRowSource => ({
  id,
  text: `Condition ${id}`,
  classification: "auto",
  enabled: true,
  rule: NO_FULL_REMOTE,
  ...overrides,
});

describe("jobConditionRowViews state projection", () => {
  it("classifies enabled auto rows as matching, nonmatching or unknown", () => {
    const remoteOnly = profile({
      desiredOfficeFrequency: { min: "remote_only", max: "remote_only" },
    });
    const officeDaily = profile({
      desiredOfficeFrequency: { min: "office_daily", max: "office_daily" },
    });
    expect(jobConditionRowViews(remoteOnly, [row("a")], NAMES)[0]?.state).toBe("applies");
    expect(jobConditionRowViews(officeDaily, [row("a")], NAMES)[0]?.state).toBe("does_not_apply");
    expect(jobConditionRowViews(profile(), [row("a")], NAMES)[0]?.state).toBe("unknown");
  });

  it("compares occupations by display name for known ids and marks missing ids unknown", () => {
    const engineer = profile({ desiredOccupations: [{ id: ENGINEER_ID, name: "Sales" }] });
    const sales = profile({ desiredOccupations: [{ id: SALES_ID, name: "engineer" }] });
    const rowless = profile({ desiredOccupations: [{ id: ROWLESS_ID, name: "engineer" }] });
    const occupationRow = row("o", { rule: NO_ENGINEERS });
    // The stored names above are deliberately the WRONG word: the row decides, never the document.
    expect(jobConditionRowViews(engineer, [occupationRow], NAMES)[0]?.state).toBe("applies");
    expect(jobConditionRowViews(sales, [occupationRow], NAMES)[0]?.state).toBe("does_not_apply");
    expect(jobConditionRowViews(rowless, [occupationRow], NAMES)[0]?.state).toBe("unknown");
    // No registered occupation at all is the axis's own unknown, whatever the map says.
    expect(jobConditionRowViews(profile(), [occupationRow], NAMES)[0]?.state).toBe("unknown");
  });

  it("marks disabled auto rows paused without evaluating them", () => {
    const remoteOnly = profile({
      desiredOfficeFrequency: { min: "remote_only", max: "remote_only" },
    });
    expect(jobConditionRowViews(remoteOnly, [row("a", { enabled: false })], NAMES)[0]?.state).toBe(
      "paused",
    );
  });

  it("returns not_automated for the other four classes without reading profiles even with a rule", () => {
    // A profile whose every axis read would THROW if touched — the projection
    // must not reach it for a non-auto row.
    const poisoned = new Proxy(profile(), {
      get() {
        throw new Error("profile read for a non-auto row");
      },
    }) as CandidateProfile;
    for (const classification of ["unsupported", "subjective", "ambiguous", "protected"] as const) {
      expect(
        jobConditionRowViews(poisoned, [row("a", { classification, rule: null })], NAMES)[0]?.state,
        classification,
      ).toBe("not_automated");
      // Even a rule left on the row does not turn a non-auto row automatic.
      expect(
        jobConditionRowViews(poisoned, [row("a", { classification })], NAMES)[0]?.state,
        `${classification} with a rule`,
      ).toBe("not_automated");
    }
    // An `auto` row with no rule (a coherence hole) is not judged either.
    expect(jobConditionRowViews(poisoned, [row("a", { rule: null })], NAMES)[0]?.state).toBe(
      "not_automated",
    );
  });

  it("keeps input order and exposes only id, text and state without rule or classification", () => {
    const tokyo = profile({ desiredLocations: ["JP-13"] });
    const views = jobConditionRowViews(
      tokyo,
      [
        row("c", { rule: HOKKAIDO, text: "Can work in Hokkaido" }),
        row("a", {
          classification: "unsupported",
          rule: null,
          text: "At least three years of professional Go experience",
        }),
        row("b", { enabled: false }),
      ],
      NAMES,
    );
    expect(views).toEqual([
      { id: "c", text: "Can work in Hokkaido", state: "does_not_apply" },
      {
        id: "a",
        text: "At least three years of professional Go experience",
        state: "not_automated",
      },
      { id: "b", text: "Condition b", state: "paused" },
    ]);
    for (const view of views) {
      expect(Object.keys(view).sort()).toEqual(["id", "state", "text"]);
    }
    expect(jobConditionRowViews(tokyo, [], NAMES)).toEqual([]);
  });
});
