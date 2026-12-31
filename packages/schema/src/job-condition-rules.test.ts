import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { type CandidateProfile, candidateProfileSchema } from "./candidate";
import {
  evaluateJobConditionPredicate,
  type JobConditionRule,
  judgeCandidateAgainstJobConditions,
  judgeJobConditionRule,
} from "./job-condition-rules";
import type { OccupationDisplayNames, OccupationNamesById } from "./occupation";
import type { ConditionRulePredicate } from "./private-condition-rules";
import { CANDIDATE_PROFILE_VERSION } from "./version";

/** Overrides in the schema's INPUT shape (salary rows default their `unit` on parse). */
type ProfileOverrides = Partial<z.input<typeof candidateProfileSchema>>;

const profile = (overrides: ProfileOverrides = {}): CandidateProfile =>
  candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Hana Condition" },
    ...overrides,
  });

const ENGINEER: ConditionRulePredicate = {
  field: "occupation",
  anyOfTerms: ["エンジニア", "engineer"],
};
const FULL_REMOTE: ConditionRulePredicate = { field: "remote", anyOf: ["full"] };
const CONTRACTOR: ConditionRulePredicate = { field: "employmentType", anyOf: ["CONTRACTOR"] };
const TOKYO: ConditionRulePredicate = { field: "location", anyOf: ["JP-13"] };
const OVER_15M: ConditionRulePredicate = {
  field: "annualSalary",
  currency: "JPY",
  op: "gte",
  amount: 15_000_000,
};

const SOFTWARE_ENGINEER_ID = "00000000-0000-4000-8000-0000000000e1";
const BACKEND_ENGINEER_ID = "00000000-0000-4000-8000-0000000000e2";
const SALES_MANAGER_ID = "00000000-0000-4000-8000-0000000000a1";
/** A number no `occupations` row carries — a deleted row, or one that never existed. */
const ROWLESS_ID = "00000000-0000-4000-8000-0000000000ff";

const names = (en: string, ja: string, zhHans = ja, zhHant = ja): OccupationDisplayNames => ({
  en,
  ja,
  zhHans,
  zhHant,
});

/** The property fixtures' rows: user-added shape (the typed word in all four columns), one number each. */
const TERMS = ["エンジニア", "engineer", "営業", "デザイナー"] as const;
const termId = (term: (typeof TERMS)[number]) =>
  `00000000-0000-4000-8000-${String(TERMS.indexOf(term) + 1).padStart(12, "0")}`;

/**
 * The display names of every number the fixtures reference — what a caller resolves once with
 * `getOccupationNames(db, { ids, locale: "all" })`. The judge reads the ROW by number; a reference's
 * stored `name` is never consulted, and a number outside this map is a row-less number.
 */
const OCCUPATION_NAMES_BY_ID: OccupationNamesById = new Map<string, OccupationDisplayNames>([
  [
    SOFTWARE_ENGINEER_ID,
    names("Software Engineer", "ソフトウェアエンジニア", "软件工程师", "軟體工程師"),
  ],
  [
    BACKEND_ENGINEER_ID,
    names("Backend Engineer", "バックエンド開発者", "后端开发者", "後端開發者"),
  ],
  [SALES_MANAGER_ID, names("Sales Manager", "営業マネージャー", "销售经理", "銷售經理")],
  ...TERMS.map((term) => [termId(term), names(term, term)] as [string, OccupationDisplayNames]),
]);

describe("evaluateJobConditionPredicate — one row per field × hit / miss / unregistered", () => {
  it.each<[string, ConditionRulePredicate, ProfileOverrides, "true" | "false" | "unknown"]>([
    [
      "occupation hit (the row's Japanese name contains the term)",
      ENGINEER,
      { desiredOccupations: [{ id: SOFTWARE_ENGINEER_ID, name: "Software Engineer" }] },
      "true",
    ],
    [
      "occupation hit (English term, case-folded, through the row's English column — the stored name is Japanese)",
      ENGINEER,
      { desiredOccupations: [{ id: BACKEND_ENGINEER_ID, name: "バックエンド開発者" }] },
      "true",
    ],
    [
      "occupation matches by ID despite a sales label under the engineer ID",
      ENGINEER,
      { desiredOccupations: [{ id: SOFTWARE_ENGINEER_ID, name: "営業" }] },
      "true",
    ],
    [
      "occupation hit (a reference without a stored name is read by its row)",
      ENGINEER,
      { desiredOccupations: [{ id: SOFTWARE_ENGINEER_ID }] },
      "true",
    ],
    [
      "occupation miss (no column of the row contains a term)",
      ENGINEER,
      { desiredOccupations: [{ id: SALES_MANAGER_ID, name: "営業マネージャー" }] },
      "false",
    ],
    [
      "occupation unknown (a number without a row — the stored name says engineer, nobody can read it)",
      ENGINEER,
      { desiredOccupations: [{ id: ROWLESS_ID, name: "Software Engineer" }] },
      "unknown",
    ],
    [
      "occupation unknown (row-less beside a row that misses)",
      ENGINEER,
      { desiredOccupations: [{ id: ROWLESS_ID }, { id: SALES_MANAGER_ID }] },
      "unknown",
    ],
    [
      "occupation hit (row-less beside a row that hits — true dominates)",
      ENGINEER,
      { desiredOccupations: [{ id: ROWLESS_ID }, { id: SOFTWARE_ENGINEER_ID }] },
      "true",
    ],
    ["occupation unregistered (absent)", ENGINEER, {}, "unknown"],
    [
      "occupation unregistered (empty = not limiting)",
      ENGINEER,
      { desiredOccupations: [] },
      "unknown",
    ],
    // The entire range must fit within the requested remote schedule.
    [
      "remote hit (the whole range lies within full remote)",
      FULL_REMOTE,
      { desiredOfficeFrequency: { min: "remote_only", max: "office_monthly" } },
      "true",
    ],
    [
      "remote miss (the range spills past full remote — acceptance would have said hit)",
      FULL_REMOTE,
      { desiredOfficeFrequency: { min: "remote_only", max: "office_1_2_days" } },
      "false",
    ],
    [
      "remote miss (no preference does not require full remote work)",
      FULL_REMOTE,
      { desiredOfficeFrequency: { min: "remote_only", max: "office_daily" } },
      "false",
    ],
    [
      "remote miss (office-bound range)",
      FULL_REMOTE,
      { desiredOfficeFrequency: { min: "office_3_4_days", max: "office_daily" } },
      "false",
    ],
    [
      "remote hit (a mixed anyOf whose intervals abut covers the range)",
      { field: "remote", anyOf: ["hybrid", "none"] },
      { desiredOfficeFrequency: { min: "office_monthly", max: "office_daily" } },
      "true",
    ],
    [
      "remote miss (the acceptance table's confirm_point cell is a definite false: none × range ending at daily-remote-ok)",
      { field: "remote", anyOf: ["none"] },
      { desiredOfficeFrequency: { min: "remote_only", max: "office_daily_remote_ok" } },
      "false",
    ],
    ["remote unregistered", FULL_REMOTE, {}, "unknown"],
    [
      "employmentType hit",
      CONTRACTOR,
      { desiredEmploymentTypes: ["FULL_TIME", "CONTRACTOR"] },
      "true",
    ],
    ["employmentType miss", CONTRACTOR, { desiredEmploymentTypes: ["FULL_TIME"] }, "false"],
    ["employmentType unregistered", CONTRACTOR, {}, "unknown"],
    ["location hit (exact region)", TOKYO, { desiredLocations: ["JP-13"] }, "true"],
    ["location hit (person wants the whole country)", TOKYO, { desiredLocations: ["JP"] }, "true"],
    [
      "location hit (predicate names the country, person a prefecture)",
      { field: "location", anyOf: ["JP"] },
      { desiredLocations: ["JP-27"] },
      "true",
    ],
    ["location miss", TOKYO, { desiredLocations: ["JP-27", "US"] }, "false"],
    // A region can match its country even if the catalog omits that region.
    [
      "location hit (a region outside REGION_CATALOG meets the wish for its country)",
      { field: "location", anyOf: ["JP-99"] },
      { desiredLocations: ["JP"] },
      "true",
    ],
    [
      "location miss (an uncatalogued region against a sibling region, no country on either side)",
      { field: "location", anyOf: ["JP-99"] },
      { desiredLocations: ["JP-13"] },
      "false",
    ],
    ["location unregistered", TOKYO, {}, "unknown"],
    [
      "annualSalary hit (gte on the row's min)",
      OVER_15M,
      { desiredSalaries: [{ currency: "JPY", min: 16_000_000 }] },
      "true",
    ],
    [
      "annualSalary miss",
      OVER_15M,
      { desiredSalaries: [{ currency: "JPY", min: 9_000_000 }] },
      "false",
    ],
    [
      "annualSalary lt reads the same line",
      { field: "annualSalary", currency: "JPY", op: "lt", amount: 10_000_000 },
      { desiredSalaries: [{ currency: "JPY", min: 9_000_000 }] },
      "true",
    ],
    // The threshold is inclusive even when the request says “over”.
    [
      "annualSalary hit at the gte boundary (row min === amount; the vocabulary has no strict >)",
      OVER_15M,
      { desiredSalaries: [{ currency: "JPY", min: 15_000_000 }] },
      "true",
    ],
    ["annualSalary unregistered (no rows)", OVER_15M, {}, "unknown"],
    [
      "annualSalary unregistered in that currency (a row exists elsewhere)",
      OVER_15M,
      { desiredSalaries: [{ currency: "USD", min: 200_000 }] },
      "unknown",
    ],
  ])("%s", (_label, predicate, overrides, expected) => {
    expect(
      evaluateJobConditionPredicate(profile(overrides), predicate, OCCUPATION_NAMES_BY_ID),
    ).toBe(expected);
  });
});

describe("judgeCandidateAgainstJobConditions — the spec's example sentences", () => {
  /** Exclude candidates who request more than JPY 15 million a year. */
  const SALARY_CEILING: JobConditionRule = { when: [OVER_15M] };
  /** Exclude applicants seeking fully remote work. */
  const NO_FULL_REMOTE: JobConditionRule = { when: [FULL_REMOTE] };

  it("a definitive hit rejects; a definitive miss on every rule is none", () => {
    expect(
      judgeCandidateAgainstJobConditions(
        profile({ desiredSalaries: [{ currency: "JPY", min: 18_000_000 }] }),
        [SALARY_CEILING, NO_FULL_REMOTE],
        OCCUPATION_NAMES_BY_ID,
      ),
    ).toBe("reject");
    expect(
      judgeCandidateAgainstJobConditions(
        profile({
          desiredSalaries: [{ currency: "JPY", min: 9_000_000 }],
          desiredOfficeFrequency: { min: "office_daily", max: "office_daily" },
        }),
        [SALARY_CEILING, NO_FULL_REMOTE],
        OCCUPATION_NAMES_BY_ID,
      ),
    ).toBe("none");
  });

  it("an unregistered axis leaves the rule unknown — never a reject, never a none", () => {
    expect(
      judgeCandidateAgainstJobConditions(
        profile({ desiredSalaries: [{ currency: "JPY", min: 9_000_000 }] }),
        [SALARY_CEILING, NO_FULL_REMOTE],
        OCCUPATION_NAMES_BY_ID,
      ),
    ).toBe("unknown");
    expect(judgeCandidateAgainstJobConditions(profile(), [], OCCUPATION_NAMES_BY_ID)).toBe("none");
  });

  it("a conjunction fires only when EVERY predicate is definitively true", () => {
    const both: JobConditionRule = { when: [ENGINEER, FULL_REMOTE] };
    const engineer = {
      desiredOccupations: [{ id: "00000000-0000-4000-8000-0000000000e1", name: "engineer" }],
    };
    expect(
      judgeCandidateAgainstJobConditions(profile(engineer), [both], OCCUPATION_NAMES_BY_ID),
    ).toBe("unknown");
    expect(
      judgeCandidateAgainstJobConditions(
        profile({
          ...engineer,
          desiredOfficeFrequency: { min: "office_daily", max: "office_daily" },
        }),
        [both],
        OCCUPATION_NAMES_BY_ID,
      ),
    ).toBe("none");
    expect(
      judgeCandidateAgainstJobConditions(
        profile({
          ...engineer,
          desiredOfficeFrequency: { min: "remote_only", max: "remote_only" },
        }),
        [both],
        OCCUPATION_NAMES_BY_ID,
      ),
    ).toBe("reject");
  });
});

const MODES = ["none", "hybrid", "full"] as const;
const TYPES = ["FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN"] as const;
const REGIONS = ["JP-13", "JP-27", "JP-01", "US-CA"] as const;
const LEVELS = [
  "remote_only",
  "office_monthly",
  "office_1_2_days",
  "office_3_4_days",
  "office_daily_remote_ok",
  "office_daily",
] as const;

const predicateArb: fc.Arbitrary<ConditionRulePredicate> = fc.oneof(
  fc
    .uniqueArray(fc.constantFrom(...TERMS), { minLength: 1, maxLength: 2 })
    .map((anyOfTerms) => ({ field: "occupation" as const, anyOfTerms })),
  fc
    .uniqueArray(fc.constantFrom(...MODES), { minLength: 1, maxLength: 2 })
    .map((anyOf) => ({ field: "remote" as const, anyOf })),
  fc
    .uniqueArray(fc.constantFrom(...TYPES), { minLength: 1, maxLength: 3 })
    .map((anyOf) => ({ field: "employmentType" as const, anyOf })),
  fc
    .uniqueArray(fc.constantFrom(...REGIONS, "JP"), { minLength: 1, maxLength: 2 })
    .map((anyOf) => ({ field: "location" as const, anyOf })),
  fc
    .record({
      currency: fc.constantFrom("JPY", "USD"),
      op: fc.constantFrom("gte" as const, "lt" as const),
      amount: fc.integer({ min: 0, max: 30_000_000 }),
    })
    .map((salary) => ({ field: "annualSalary" as const, ...salary })),
);

const rulesArb: fc.Arbitrary<JobConditionRule[]> = fc.array(
  fc.array(predicateArb, { minLength: 1, maxLength: 3 }).map((when) => ({ when })),
  { maxLength: 4 },
);

const AXES = [
  "desiredOccupations",
  "desiredOfficeFrequency",
  "desiredEmploymentTypes",
  "desiredLocations",
  "desiredSalaries",
] as const;

function minMaxLevels(a: number, b: number) {
  return { min: LEVELS[Math.min(a, b)], max: LEVELS[Math.max(a, b)] };
}

const registeredProfileArb: fc.Arbitrary<CandidateProfile> = fc
  .record({
    desiredOccupations: fc.option(
      fc.uniqueArray(
        fc.constantFrom(...TERMS).map((name) => ({ id: termId(name), name })),
        { minLength: 1, maxLength: 2, selector: (entry) => entry.id },
      ),
      { nil: undefined },
    ),
    desiredOfficeFrequency: fc.option(
      fc
        .tuple(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 5 }))
        .map(([a, b]) => minMaxLevels(a, b)),
      { nil: undefined },
    ),
    desiredEmploymentTypes: fc.option(
      fc.uniqueArray(fc.constantFrom(...TYPES), { minLength: 1, maxLength: 3 }),
      { nil: undefined },
    ),
    desiredLocations: fc.option(
      fc.uniqueArray(fc.constantFrom(...REGIONS, "JP"), { minLength: 1, maxLength: 2 }),
      { nil: undefined },
    ),
    desiredSalaries: fc.option(
      fc
        .record({
          currency: fc.constantFrom("JPY", "USD"),
          min: fc.integer({ min: 0, max: 30_000_000 }),
        })
        .map((row) => [row]),
      { nil: undefined },
    ),
  })
  .map((axes) =>
    profile(
      Object.fromEntries(
        Object.entries(axes).filter(([, value]) => value !== undefined),
      ) as ProfileOverrides,
    ),
  );

describe("judgeJobConditionRule — one rule, three values", () => {
  const NO_FULL_REMOTE: JobConditionRule = { when: [FULL_REMOTE] };
  const ENGINEER_FULL_REMOTE: JobConditionRule = { when: [ENGINEER, FULL_REMOTE] };
  const engineer = {
    desiredOccupations: [{ id: "00000000-0000-4000-8000-0000000000e1", name: "engineer" }],
  };
  const remoteOnly = {
    desiredOfficeFrequency: { min: "remote_only" as const, max: "remote_only" as const },
  };
  const officeDaily = {
    desiredOfficeFrequency: { min: "office_daily" as const, max: "office_daily" as const },
  };

  it("one predicate: a definitive hit is true, a definitive miss is false, an unregistered axis is unknown", () => {
    expect(judgeJobConditionRule(profile(remoteOnly), NO_FULL_REMOTE, OCCUPATION_NAMES_BY_ID)).toBe(
      "true",
    );
    expect(
      judgeJobConditionRule(profile(officeDaily), NO_FULL_REMOTE, OCCUPATION_NAMES_BY_ID),
    ).toBe("false");
    expect(judgeJobConditionRule(profile(), NO_FULL_REMOTE, OCCUPATION_NAMES_BY_ID)).toBe(
      "unknown",
    );
  });

  it("two predicates conjoin: true∧unknown = unknown, true∧false = false, true∧true = true", () => {
    expect(
      judgeJobConditionRule(profile(engineer), ENGINEER_FULL_REMOTE, OCCUPATION_NAMES_BY_ID),
    ).toBe("unknown");
    expect(
      judgeJobConditionRule(
        profile({ ...engineer, ...officeDaily }),
        ENGINEER_FULL_REMOTE,
        OCCUPATION_NAMES_BY_ID,
      ),
    ).toBe("false");
    expect(
      judgeJobConditionRule(
        profile({ ...engineer, ...remoteOnly }),
        ENGINEER_FULL_REMOTE,
        OCCUPATION_NAMES_BY_ID,
      ),
    ).toBe("true");
  });

  it("the whole-set fold reads exactly this value per rule (property, fixed seed)", () => {
    fc.assert(
      fc.property(registeredProfileArb, rulesArb, (candidate, rules) => {
        const outcome = judgeCandidateAgainstJobConditions(
          candidate,
          rules,
          OCCUPATION_NAMES_BY_ID,
        );
        const verdicts = rules.map((rule) =>
          judgeJobConditionRule(candidate, rule, OCCUPATION_NAMES_BY_ID),
        );
        const expected = verdicts.includes("true")
          ? "reject"
          : verdicts.includes("unknown")
            ? "unknown"
            : "none";
        expect(outcome).toBe(expected);
      }),
      { seed: 2051, numRuns: 100 },
    );
  });
});

describe("PROPERTY: an unregistered axis never fires a reject", () => {
  it("a profile with no registered axis is never rejected, whatever the rules", () => {
    fc.assert(
      fc.property(rulesArb, (rules) => {
        const outcome = judgeCandidateAgainstJobConditions(
          profile(),
          rules,
          OCCUPATION_NAMES_BY_ID,
        );
        expect(outcome).toBe(rules.length === 0 ? "none" : "unknown");
      }),
      { seed: 1832, numRuns: 300 },
    );
  });

  it("removing one registered axis never turns a non-reject into a reject", () => {
    fc.assert(
      fc.property(registeredProfileArb, rulesArb, fc.constantFrom(...AXES), (full, rules, axis) => {
        const before = judgeCandidateAgainstJobConditions(full, rules, OCCUPATION_NAMES_BY_ID);
        const { [axis]: _dropped, ...rest } = full;
        const after = judgeCandidateAgainstJobConditions(
          candidateProfileSchema.parse(rest),
          rules,
          OCCUPATION_NAMES_BY_ID,
        );
        if (before !== "reject") expect(after).not.toBe("reject");
      }),
      { seed: 1832, numRuns: 500 },
    );
  });
});
