import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type JobPosting, jobPostingSchema } from "./job";
import type { JobFrame } from "./job-frame";
import type { OccupationDisplayNames, OccupationNamesById } from "./occupation";
import {
  type ConditionRulePredicate,
  type PrivateConditionRule,
  privateConditionCompileResultSchema,
  privateConditionRuleSchema,
  rejectRuleOutcome,
  relaxFrame,
} from "./private-condition-rules";
import { JOB_POSTING_VERSION } from "./version";

const posting = (overrides: Partial<JobPosting> = {}): JobPosting =>
  jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Rules Fixture",
    description: "Rule compilation fixture posting.",
    hiringOrganization: { name: "matchwire" },
    ...overrides,
  });

const NO_CONDITION_FRAME: JobFrame = {
  occupations: [],
  locations: [],
  salaryRows: [],
  officeModes: { none: true, hybrid: true, full: true },
  employmentTypes: [],
};

const frame = (overrides: Partial<JobFrame> = {}): JobFrame => ({
  ...NO_CONDITION_FRAME,
  ...overrides,
});

/** First mock rule: accept eight million yen a year for engineering roles. */
const ENGINEER_SALARY_RELAX: PrivateConditionRule = {
  kind: "relax_salary",
  accept: { currency: "JPY", min: 8_000_000 },
  scope: [{ field: "occupation", anyOfTerms: ["エンジニア", "engineer"] }],
};

/** Second mock rule: decline jobs without full remote work. */
const NOT_FULL_REMOTE_REJECT: PrivateConditionRule = {
  kind: "reject",
  when: [{ field: "remote", anyOf: ["none", "hybrid"] }],
};

const ENGINEER_ID = "00000000-0000-4000-8000-0000000000e1";
const SALES_ID = "00000000-0000-4000-8000-0000000000a1";

/** A number no `occupations` row carries — a deleted row, or one that never existed. */
const ROWLESS_ID = "00000000-0000-4000-8000-0000000000ff";

const names = (en: string, ja: string, zhHans = ja, zhHant = ja): OccupationDisplayNames => ({
  en,
  ja,
  zhHans,
  zhHant,
});

/**
 * The display names of every number the fixtures reference — what a caller resolves once with
 * `getOccupationNames(db, { ids, locale: "all" })`. The twins read the ROW by number; a reference's
 * stored `name` is never consulted, and a number outside this map is a row-less number.
 */
const OCCUPATION_NAMES_BY_ID: OccupationNamesById = new Map<string, OccupationDisplayNames>([
  [ENGINEER_ID, names("Software Engineer", "ソフトウェアエンジニア", "软件工程师", "軟體工程師")],
  [SALES_ID, names("Sales Manager", "営業マネージャー", "销售经理", "銷售經理")],
]);

describe("rejectRuleOutcome — representative rows", () => {
  it("a number without a row leaves the reject unknown, unless another occupation hits", () => {
    const reject: PrivateConditionRule = {
      kind: "reject",
      when: [{ field: "occupation", anyOfTerms: ["エンジニア"] }],
    };
    const rowless = posting({ occupations: [{ id: ROWLESS_ID, name: "Software Engineer" }] });
    expect(rejectRuleOutcome(rowless, [reject], OCCUPATION_NAMES_BY_ID)).toBe("unknown");
    // Row-less beside a row that hits: the hit dominates.
    expect(
      rejectRuleOutcome(
        posting({ occupations: [{ id: ROWLESS_ID }, { id: ENGINEER_ID }] }),
        [reject],
        OCCUPATION_NAMES_BY_ID,
      ),
    ).toBe("reject");
    // Row-less beside a row that misses: still unknown (the missing row could have been anything).
    expect(
      rejectRuleOutcome(
        posting({ occupations: [{ id: ROWLESS_ID }, { id: SALES_ID }] }),
        [reject],
        OCCUPATION_NAMES_BY_ID,
      ),
    ).toBe("unknown");
  });

  it("a disclosed mode hits or misses, and an undisclosed one is unknown", () => {
    const outcome = (job: JobPosting) =>
      rejectRuleOutcome(job, [NOT_FULL_REMOTE_REJECT], OCCUPATION_NAMES_BY_ID);
    expect(outcome(posting({ remote: "hybrid" }))).toBe("reject");
    expect(outcome(posting())).toBe("unknown");
    expect(outcome(posting({ remote: "full" }))).toBe("none");
  });

  it("annualSalary predicates annualize MONTH postings ×12", () => {
    const reject: PrivateConditionRule = {
      kind: "reject",
      when: [{ field: "annualSalary", currency: "JPY", op: "lt", amount: 6_000_000 }],
    };
    const monthly = posting({ baseSalary: { currency: "JPY", min: 400_000, unit: "MONTH" } });
    expect(rejectRuleOutcome(monthly, [reject], OCCUPATION_NAMES_BY_ID)).toBe("reject");
    const hourly = posting({ baseSalary: { currency: "JPY", min: 3_000, unit: "HOUR" } });
    expect(rejectRuleOutcome(hourly, [reject], OCCUPATION_NAMES_BY_ID)).toBe("unknown");
  });

  it("location predicates read the plural jobLocations, and no listed site is unknown", () => {
    const reject: PrivateConditionRule = {
      kind: "reject",
      when: [{ field: "location", anyOf: ["JP-13"] }],
    };
    expect(rejectRuleOutcome(posting(), [reject], OCCUPATION_NAMES_BY_ID)).toBe("unknown");
    expect(
      rejectRuleOutcome(posting({ jobLocations: ["JP-13"] }), [reject], OCCUPATION_NAMES_BY_ID),
    ).toBe("reject");
  });
});

describe("relaxFrame — one rule loosens its own axis", () => {
  const base = frame({
    occupations: [ENGINEER_ID],
    locations: ["JP-13"],
    salaryRows: [
      { currency: "JPY", min: 10_000_000, unit: "YEAR" },
      { currency: "USD", min: 120_000, unit: "YEAR" },
    ],
    officeModes: { none: true, hybrid: false, full: false },
    employmentTypes: ["FULL_TIME"],
  });

  it.each<{ rule: PrivateConditionRule; loosened: Partial<JobFrame> }>([
    {
      rule: ENGINEER_SALARY_RELAX,
      loosened: {
        salaryRows: [
          { currency: "JPY", min: 8_000_000, unit: "YEAR" },
          { currency: "USD", min: 120_000, unit: "YEAR" },
        ],
      },
    },
    {
      rule: { kind: "relax_workstyle", accept: ["hybrid"], scope: [] },
      loosened: { officeModes: { none: true, hybrid: true, full: false } },
    },
    {
      rule: { kind: "relax_location", accept: ["JP-13", "JP-27"], scope: [] },
      loosened: { locations: ["JP-13", "JP-27"] },
    },
    { rule: NOT_FULL_REMOTE_REJECT, loosened: {} },
  ])("$rule.kind changes nothing else and leaves its input alone", ({ rule, loosened }) => {
    const before = structuredClone(base);
    expect(relaxFrame(base, rule)).toEqual({ ...base, ...loosened });
    expect(base).toEqual(before);
  });

  it("a minimum in one currency leaves a higher number in another currency alone", () => {
    const dollars: PrivateConditionRule = {
      kind: "relax_salary",
      accept: { currency: "USD", min: 100_000 },
      scope: [],
    };
    expect(relaxFrame(base, dollars).salaryRows).toEqual([
      { currency: "JPY", min: 10_000_000, unit: "YEAR" },
      { currency: "USD", min: 100_000, unit: "YEAR" },
    ]);
  });

  it("an axis without a condition stays without one", () => {
    expect(relaxFrame(frame(), { kind: "relax_location", accept: ["JP-27"], scope: [] })).toEqual(
      frame(),
    );
    expect(relaxFrame(frame(), ENGINEER_SALARY_RELAX)).toEqual(frame());
  });

  it("never raises a bound: a relax min above the base row keeps the base row", () => {
    const higher: PrivateConditionRule = {
      kind: "relax_salary",
      accept: { currency: "JPY", min: 11_000_000 },
      scope: [],
    };
    expect(relaxFrame(base, higher)).toEqual(base);
  });
});

describe("compile-result contract", () => {
  it("auto carries exactly one rule; every other classification carries none", () => {
    const auto = {
      classification: "auto",
      conceptTags: ["annual-salary"],
      rule: ENGINEER_SALARY_RELAX,
    };
    expect(privateConditionCompileResultSchema.safeParse(auto).success).toBe(true);
    expect(privateConditionCompileResultSchema.safeParse({ ...auto, rule: null }).success).toBe(
      false,
    );
    expect(
      privateConditionCompileResultSchema.safeParse({
        classification: "subjective",
        conceptTags: ["company-culture"],
        rule: null,
      }).success,
    ).toBe(true);
    expect(
      privateConditionCompileResultSchema.safeParse({
        classification: "subjective",
        conceptTags: [],
        rule: ENGINEER_SALARY_RELAX,
      }).success,
    ).toBe(false);
  });

  it("the rule schema rejects vocabulary escapes", () => {
    expect(
      privateConditionRuleSchema.safeParse({ kind: "relax_occupation", accept: [], scope: [] })
        .success,
    ).toBe(false);
    expect(
      privateConditionRuleSchema.safeParse({
        kind: "reject",
        when: [{ field: "companyReputation", anyOf: ["bad"] }],
      }).success,
    ).toBe(false);
    expect(privateConditionRuleSchema.safeParse({ kind: "reject", when: [] }).success).toBe(false);
  });
});

const CURRENCIES = ["JPY", "USD"] as const;
const REGIONS = ["JP-13", "JP-27", "US-CA"] as const;
const MODES = ["none", "hybrid", "full"] as const;
const TERMS = ["エンジニア", "engineer", "営業"] as const;

const predicateArb: fc.Arbitrary<ConditionRulePredicate> = fc.oneof(
  fc
    .uniqueArray(fc.constantFrom(...TERMS), { minLength: 1, maxLength: 2 })
    .map((anyOfTerms) => ({ field: "occupation" as const, anyOfTerms })),
  fc
    .uniqueArray(fc.constantFrom(...MODES), { minLength: 1, maxLength: 2 })
    .map((anyOf) => ({ field: "remote" as const, anyOf })),
  fc
    .uniqueArray(fc.constantFrom(...REGIONS, "JP"), { minLength: 1, maxLength: 2 })
    .map((anyOf) => ({ field: "location" as const, anyOf })),
  fc
    .record({
      currency: fc.constantFrom(...CURRENCIES),
      op: fc.constantFrom("gte" as const, "lt" as const),
      amount: fc.integer({ min: 0, max: 20_000_000 }),
    })
    .map((salary) => ({ field: "annualSalary" as const, ...salary })),
);

const ruleArb: fc.Arbitrary<PrivateConditionRule> = fc.oneof(
  fc.record({
    kind: fc.constant("relax_salary" as const),
    accept: fc.record({
      currency: fc.constantFrom(...CURRENCIES),
      min: fc.integer({ min: 0, max: 20_000_000 }),
    }),
    scope: fc.array(predicateArb, { maxLength: 2 }),
  }),
  fc.record({
    kind: fc.constant("relax_workstyle" as const),
    accept: fc.uniqueArray(fc.constantFrom(...MODES), { minLength: 1, maxLength: 2 }),
    scope: fc.array(predicateArb, { maxLength: 2 }),
  }),
  fc.record({
    kind: fc.constant("relax_location" as const),
    accept: fc.uniqueArray(fc.constantFrom(...REGIONS), { minLength: 1, maxLength: 2 }),
    scope: fc.array(predicateArb, { maxLength: 2 }),
  }),
  fc.record({
    kind: fc.constant("reject" as const),
    when: fc.array(predicateArb, { minLength: 1, maxLength: 2 }),
  }),
);

describe("compile-lane properties (fast-check)", () => {
  it("fully undisclosed postings never trigger a rejection with a fixed seed", () => {
    const undisclosed = posting();
    fc.assert(
      fc.property(fc.array(ruleArb, { minLength: 1, maxLength: 4 }), (rules) => {
        expect(rejectRuleOutcome(undisclosed, rules, OCCUPATION_NAMES_BY_ID)).not.toBe("reject");
      }),
      { seed: 20261115, numRuns: 500 },
    );
  });
});
