import { randomUUID } from "node:crypto";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  candidateProfileSchema,
  type ConditionRulePredicate,
  type JobConditionRule,
  judgeCandidateAgainstJobConditions,
  JOB_POSTING_VERSION,
  type OccupationDisplayNames,
  type OccupationNamesById,
  type OccupationRef,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import { jobConditionRejectSql } from "./match-eligibility";
import { getOccupationNames } from "./occupations";
import { jobConditions, jobs, occupations, organizations, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "matrix organization" }).returning(),
  ).id;
  await seedOccupationRows();
});

/* ------------------------------------------------------------------------------------------------
 * Occupation fixtures — numbers WITH rows (the four display names) and numbers without.
 * ------------------------------------------------------------------------------------------------ */

/** Every row the fixtures below registered at module load; `seedOccupationRows` inserts them per test. */
const OCCUPATION_ROWS: ({ id: string } & OccupationDisplayNames)[] = [];

/**
 * One occupation reference whose ROW exists: registers the four display names under a fresh number
 * and returns the stored reference. A single name is the user-added shape (the typed word in all four
 * columns, ADR-0237's untidied row); the ESCO shape passes four distinct columns. The stored `name` is
 * the Japanese column unless overridden — the predicate never reads it, which several rows exploit.
 */
function occupation(
  ja: string,
  columns: Partial<Omit<OccupationDisplayNames, "ja">> & { storedName?: string } = {},
): OccupationRef {
  const id = randomUUID();
  OCCUPATION_ROWS.push({
    id,
    en: columns.en ?? ja,
    ja,
    zhHans: columns.zhHans ?? ja,
    zhHant: columns.zhHant ?? ja,
  });
  return { id, name: columns.storedName ?? ja };
}

/** One occupation reference whose number has NO row — a deleted row, or one that never existed. */
const rowless = (name: string): OccupationRef => ({ id: randomUUID(), name });

async function seedOccupationRows(): Promise<void> {
  if (OCCUPATION_ROWS.length === 0) return;
  await t.db
    .insert(occupations)
    .values(
      OCCUPATION_ROWS.map((occupationRow) => ({
        id: occupationRow.id,
        nameEn: occupationRow.en,
        nameJa: occupationRow.ja,
        nameZhHans: occupationRow.zhHans,
        nameZhHant: occupationRow.zhHant,
      })),
    )
    .onConflictDoNothing();
}

/** The TS twin's input for one profile: the four columns of every number it references, read once. */
async function namesFor(doc: CandidateProfile): Promise<OccupationNamesById> {
  return await getOccupationNames(t.db, {
    ids: (doc.desiredOccupations ?? []).map((entry) => entry.id),
    locale: "all",
  });
}

/** Overrides in the schema's INPUT shape (salary rows default their `unit` on parse). */
type ProfileOverrides = Partial<z.input<typeof candidateProfileSchema>>;

/** A profile exactly as the write choke stores it: parsed, so the Zod defaults are materialized. */
function profile(overrides: ProfileOverrides = {}): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Hana Condition" },
    ...overrides,
  });
}

async function seedPerson(doc: CandidateProfile): Promise<string> {
  return first(
    await t.db
      .insert(persons)
      .values({ name: doc.basics.name ?? "Hana Condition", resume: doc as never })
      .returning(),
  ).id;
}

async function seedJob(): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Matrix role",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Matrix role",
          description: "A posting for the TS↔SQL matrix.",
          hiringOrganization: { name: "matrix organization" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

async function seedRule(
  jobId: string,
  rule: JobConditionRule,
  overrides: { enabled?: boolean } = {},
): Promise<string> {
  return first(
    await t.db
      .insert(jobConditions)
      .values({
        organizationId,
        jobId,
        text: "matrix rule",
        position: 0,
        classification: "auto",
        enabled: overrides.enabled ?? true,
        rule,
      })
      .returning(),
  ).id;
}

/** Evaluate the SQL twin for one (person, served job) pair. */
async function sqlRejects(personId: string, jobId: string): Promise<boolean> {
  const predicate = jobConditionRejectSql({
    personId: sql`${personId}::uuid`,
    servedJobId: sql`${jobId}::uuid`,
  });
  const [hitRow] = (await t.db.execute(sql`SELECT ${predicate} AS hit`)).rows as { hit: boolean }[];
  return hitRow?.hit === true;
}

const reject = (...when: ConditionRulePredicate[]): JobConditionRule => ({ when });

interface MatrixRow {
  name: string;
  profile: CandidateProfile;
  when: ConditionRulePredicate[];
  /** True when the row leaves the predicate's axis unregistered — the SQL must read false here regardless. */
  unregistered: boolean;
  /** The TS fold's explicit value, pinned beside the SQL ≡ TS agreement when the row's point is the word itself. */
  outcome?: ReturnType<typeof judgeCandidateAgainstJobConditions>;
}

const row = (
  name: string,
  overrides: ProfileOverrides,
  when: ConditionRulePredicate[],
  unregistered = false,
  outcome?: ReturnType<typeof judgeCandidateAgainstJobConditions>,
): MatrixRow => ({ name, profile: profile(overrides), when, unregistered, outcome });

/** An ESCO-shaped row: four distinct columns. The term hits when ANY column contains it. */
const SRE = {
  en: "Site reliability engineer",
  zhHans: "站点可靠性工程师",
  zhHant: "網站可靠性工程師",
};
const occ = (...anyOfTerms: string[]): ConditionRulePredicate => ({
  field: "occupation",
  anyOfTerms,
});
const rem = (...anyOf: ("none" | "hybrid" | "full")[]): ConditionRulePredicate => ({
  field: "remote",
  anyOf,
});
const emp = (
  ...anyOf: NonNullable<CandidateProfile["desiredEmploymentTypes"]>
): ConditionRulePredicate => ({ field: "employmentType", anyOf });
const loc = (...anyOf: string[]): ConditionRulePredicate => ({ field: "location", anyOf });
const pay = (op: "gte" | "lt", amount: number, currency = "JPY"): ConditionRulePredicate => ({
  field: "annualSalary",
  currency,
  op,
  amount,
});
const wish = (
  min: NonNullable<CandidateProfile["desiredOfficeFrequency"]>["min"],
  max: NonNullable<CandidateProfile["desiredOfficeFrequency"]>["max"],
): ProfileOverrides => ({ desiredOfficeFrequency: { min, max } });

const MATRIX: MatrixRow[] = [
  // occupation — normalized containment over the stored display names
  row(
    "occupation: a display name contains the term",
    { desiredOccupations: [occupation("データエンジニア")] },
    [occ("エンジニア")],
  ),
  row(
    "occupation: a half-width kana + middle dot name folds onto the term",
    { desiredOccupations: [occupation("ﾃﾞｰﾀ･ｴﾝｼﾞﾆｱ")] },
    [occ("データエンジニア")],
  ),
  row(
    "occupation: full-width alphanumerics fold; the term is ASCII",
    { desiredOccupations: [occupation("Ｗｅｂデザイナー")] },
    [occ("営業", "web")],
  ),
  row(
    "occupation: katakana term against a hiragana-spelled name",
    { desiredOccupations: [occupation("しすてむ えんじにあ")] },
    [occ("システムエンジニア")],
  ),
  row(
    "occupation: no surface contains any term",
    { desiredOccupations: [occupation("法人営業"), occupation("販売スタッフ")] },
    [occ("エンジニア", "designer")],
  ),
  row("occupation: unregistered (absent)", {}, [occ("エンジニア")], true),
  row(
    "occupation: unregistered (EMPTY = not limiting — the opposite of the posting side)",
    { desiredOccupations: [] },
    [occ("エンジニア")],
    true,
  ),
  // occupation — the ROW decides, never the stored name
  row(
    "occupation follows the stored row even when the sales label uses an engineer ID",
    { desiredOccupations: [occupation("データエンジニア", { storedName: "営業" })] },
    [occ("エンジニア")],
  ),
  row(
    "occupation: language — an English term hits the row's English column; the stored name is Japanese",
    { desiredOccupations: [occupation("サイト信頼性エンジニア", SRE)] },
    [occ("reliability")],
  ),
  row(
    "occupation: language — a Traditional Chinese term hits the zh-Hant column",
    { desiredOccupations: [occupation("サイト信頼性エンジニア", SRE)] },
    [occ("可靠性工程師")],
  ),
  row(
    "occupation: language — an untidied user-added row (the typed word in all four columns) misses a term in another language: FALSE, not unknown",
    { desiredOccupations: [occupation("SRE")] },
    [occ("サイト信頼性")],
    false,
    "none",
  ),
  row(
    "occupation: a number without a row — the stored name says engineer, nobody can read it: SQL false, TS unknown",
    { desiredOccupations: [rowless("データエンジニア")] },
    [occ("エンジニア")],
    false,
    "unknown",
  ),
  row(
    "occupation: row-less beside a row that misses — still unknown (the missing row could have been anything)",
    { desiredOccupations: [rowless("データエンジニア"), occupation("法人営業")] },
    [occ("エンジニア")],
    false,
    "unknown",
  ),
  row(
    "occupation: row-less beside a row that hits — true dominates",
    { desiredOccupations: [rowless("販売スタッフ"), occupation("データエンジニア")] },
    [occ("エンジニア")],
    false,
    "reject",
  ),
  // remote — containment of the wish in the anyOf modes' intervals (R3)
  row("remote: {①..②} within full", wish("remote_only", "office_monthly"), [rem("full")]),
  row(
    "remote: {①..③} spills past full (acceptance would have said hit)",
    wish("remote_only", "office_1_2_days"),
    [rem("full")],
  ),
  row(
    "remote: {①..⑥} (happy with anything) does not require fully remote work",
    wish("remote_only", "office_daily"),
    [rem("full")],
  ),
  row(
    "remote: {②..⑥} within hybrid ∪ none (abutting intervals)",
    wish("office_monthly", "office_daily"),
    [rem("hybrid", "none")],
  ),
  row(
    "remote: {③..④} falls in the gap of full ∪ none",
    wish("office_1_2_days", "office_3_4_days"),
    [rem("full", "none")],
  ),
  row(
    "remote: the acceptance table confirm_point cell at step five with none is a definite miss",
    wish("remote_only", "office_daily_remote_ok"),
    [rem("none")],
  ),
  row("remote: {⑥..⑥} within none", wish("office_daily", "office_daily"), [rem("none")]),
  row("remote: unregistered", {}, [rem("full")], true),
  // employmentType — overlap
  row(
    "employmentType: [FULL_TIME, CONTRACTOR] meets [CONTRACTOR, TEMPORARY]",
    { desiredEmploymentTypes: ["FULL_TIME", "CONTRACTOR"] },
    [emp("CONTRACTOR", "TEMPORARY")],
  ),
  row(
    "employmentType: [FULL_TIME] misses [CONTRACTOR]",
    { desiredEmploymentTypes: ["FULL_TIME"] },
    [emp("CONTRACTOR")],
  ),
  row("employmentType: unregistered", {}, [emp("CONTRACTOR")], true),
  // location — symmetric country ⊇ region overlap (R4)
  row("location: the wish's region within the rule's country", { desiredLocations: ["JP-13"] }, [
    loc("JP"),
  ]),
  row("location: the wish's country contains the rule's region", { desiredLocations: ["JP"] }, [
    loc("JP-13"),
  ]),
  row("location: equal codes, one of several", { desiredLocations: ["US-CA", "JP-27"] }, [
    loc("JP-13", "JP-27"),
  ]),
  row("location: sibling regions do not overlap", { desiredLocations: ["JP-27"] }, [loc("JP-13")]),
  row(
    "location: a region outside REGION_CATALOG still meets the wish for its country",
    { desiredLocations: ["JP"] },
    [loc("JP-99")],
  ),
  row("location: unregistered", {}, [loc("JP")], true),
  // annualSalary — the row in the rule's currency, its min under gte / lt
  row(
    "annualSalary: gte on the row's min",
    { desiredSalaries: [{ currency: "JPY", min: 16_000_000 }] },
    [pay("gte", 15_000_000)],
  ),
  row(
    "annualSalary: gte is inclusive (row min === amount)",
    { desiredSalaries: [{ currency: "JPY", min: 15_000_000 }] },
    [pay("gte", 15_000_000)],
  ),
  row(
    "annualSalary: gte misses below",
    { desiredSalaries: [{ currency: "JPY", min: 9_000_000 }] },
    [pay("gte", 15_000_000)],
  ),
  row(
    "annualSalary: lt reads the same line",
    { desiredSalaries: [{ currency: "JPY", min: 9_000_000 }] },
    [pay("lt", 10_000_000)],
  ),
  row(
    "annualSalary: lt is strict (row min === amount misses)",
    { desiredSalaries: [{ currency: "JPY", min: 10_000_000 }] },
    [pay("lt", 10_000_000)],
  ),
  row(
    "annualSalary: the rule's currency picks its own row, not the first",
    {
      desiredSalaries: [
        { currency: "USD", min: 200_000 },
        { currency: "JPY", min: 12_000_000 },
      ],
    },
    [pay("gte", 10_000_000)],
  ),
  row(
    "annualSalary: unregistered in that currency (a row exists elsewhere)",
    { desiredSalaries: [{ currency: "USD", min: 200_000 }] },
    [pay("gte", 1)],
    true,
  ),
  row("annualSalary: unregistered (no rows)", {}, [pay("gte", 0)], true),
  // conjunction — every predicate must be definitely true
  row(
    "conjunction: two definite hits",
    { desiredEmploymentTypes: ["CONTRACTOR"], ...wish("remote_only", "remote_only") },
    [emp("CONTRACTOR"), rem("full")],
  ),
  row(
    "conjunction: one hit + one miss",
    { desiredEmploymentTypes: ["FULL_TIME"], ...wish("remote_only", "remote_only") },
    [emp("CONTRACTOR"), rem("full")],
  ),
  row(
    "conjunction: one hit + one unregistered never fires",
    wish("remote_only", "remote_only"),
    [emp("CONTRACTOR"), rem("full")],
    true,
  ),
];

function expectMatrixAntiVacuity(trueCount: number) {
  expect(MATRIX.length).toBeGreaterThanOrEqual(41);
  expect(trueCount).toBeGreaterThanOrEqual(20);
  expect(trueCount).toBeLessThan(MATRIX.length);
  expect(MATRIX.filter((row) => row.unregistered).length).toBeGreaterThanOrEqual(8);
}

describe("jobConditionRejectSql matches judgeCandidateAgainstJobConditions for each predicate", () => {
  it("every matrix row agrees with the TS judge, and every unregistered row reads false in SQL", async () => {
    const jobId = await seedJob();
    let trueCount = 0;
    for (const matrixRow of MATRIX) {
      await t.db.delete(jobConditions);
      const rule = reject(...matrixRow.when);
      await seedRule(jobId, rule);
      const personId = await seedPerson(matrixRow.profile);
      const outcome = judgeCandidateAgainstJobConditions(
        matrixRow.profile,
        [rule],
        await namesFor(matrixRow.profile),
      );
      const expected = outcome === "reject";
      const actual = await sqlRejects(personId, jobId);
      expect(actual, matrixRow.name).toBe(expected);
      if (matrixRow.unregistered) {
        expect(actual, `${matrixRow.name} — unregistered axis must never fire`).toBe(false);
        expect(outcome, matrixRow.name).toBe("unknown");
      }
      if (matrixRow.outcome !== undefined) expect(outcome, matrixRow.name).toBe(matrixRow.outcome);
      if (actual) trueCount += 1;
    }
    // Anti-vacuity: the matrix is not empty, and it carries both verdicts.
    expectMatrixAntiVacuity(trueCount);
    // Agreement alone would miss an outcome that both implementations dropped.
    expect(new Set(MATRIX.map((row) => row.outcome).filter((o) => o !== undefined))).toEqual(
      new Set(["reject", "unknown", "none"]),
    );
    // Every field of the closed predicate vocabulary is exercised.
    expect(new Set(MATRIX.flatMap((row) => row.when.map((p) => p.field)))).toEqual(
      new Set(["occupation", "remote", "employmentType", "location", "annualSalary"]),
    );
  });

  it("a stored rule decides by its predicates alone: a rule that still has `kind` rejects as the same rule without it", async () => {
    const withKind = await seedJob();
    const withoutKind = await seedJob();
    const hit = reject(rem("full"));
    const personId = await seedPerson(profile(wish("remote_only", "remote_only")));
    const other = await seedPerson(profile(wish("office_daily", "office_daily")));

    // An earlier release stored `kind: "reject"` beside the predicates.
    await seedRule(withKind, { kind: "reject", ...hit } as JobConditionRule);
    await seedRule(withoutKind, hit);

    expect(await sqlRejects(personId, withKind), "rule with kind, a hit").toBe(true);
    expect(await sqlRejects(personId, withoutKind), "rule without kind, a hit").toBe(true);
    expect(await sqlRejects(other, withKind), "rule with kind, a miss").toBe(false);
    expect(await sqlRejects(other, withoutKind), "rule without kind, a miss").toBe(false);
  });

  it("only LIVE auto reject rows of THAT job fire: a paused row, a non-auto row, another job's row, a second rule", async () => {
    const jobId = await seedJob();
    const otherJobId = await seedJob();
    const hit = reject(rem("full"));
    const personId = await seedPerson(profile(wish("remote_only", "remote_only")));

    const paused = await seedRule(jobId, hit, { enabled: false });
    expect(await sqlRejects(personId, jobId), "paused row").toBe(false);
    await t.db.delete(jobConditions).where(eq(jobConditions.id, paused));

    // A non-`auto` row carries no rule (the table's CHECK) and contributes nothing.
    await t.db.insert(jobConditions).values({
      organizationId,
      jobId,
      text: "Good character",
      position: 0,
      classification: "subjective",
      enabled: true,
      rule: null,
    });
    expect(await sqlRejects(personId, jobId), "non-auto row").toBe(false);

    // Another job's live rule never speaks for this one.
    await seedRule(otherJobId, hit);
    expect(await sqlRejects(personId, jobId), "other job's rule").toBe(false);
    expect(await sqlRejects(personId, otherJobId), "the other job itself").toBe(true);

    // A missing rule plus a matching one: the fold is "some rule definitely hits".
    await seedRule(jobId, reject(rem("none")));
    expect(await sqlRejects(personId, jobId), "one miss").toBe(false);
    await seedRule(jobId, hit);
    expect(await sqlRejects(personId, jobId), "miss + hit").toBe(true);
    expect(
      judgeCandidateAgainstJobConditions(
        profile(wish("remote_only", "remote_only")),
        [hit],
        new Map(),
      ),
    ).toBe("reject");

    // A served job that does not exist joins nothing.
    expect(await sqlRejects(personId, randomUUID()), "nonexistent job").toBe(false);
    // Another person's preferences are their own.
    expect(await sqlRejects(await seedPerson(profile()), jobId), "other person").toBe(false);
  });
});

/* ------------------------------------------------------------------------------------------------
 * AC3 — property: random rules × random profiles, fixed seed.
 * ------------------------------------------------------------------------------------------------ */

const TERMS = ["エンジニア", "engineer", "営業", "デザイナー", "ﾃﾞｰﾀ", "web"] as const;
/** Six seeded rows (user-added shape), drawn by reference so every generated profile names a row. */
const SURFACES: readonly OccupationRef[] = [
  "データエンジニア",
  "Ｗｅｂデザイナー",
  "法人営業",
  "software engineer",
  "販売スタッフ",
  "ｴﾝｼﾞﾆｱ･ﾏﾈｰｼﾞｬｰ",
].map((label) => occupation(label));
const LOCATIONS = ["JP", "JP-13", "JP-27", "US", "US-CA"] as const;
const REMOTES = ["none", "hybrid", "full"] as const;
const EMPLOYMENT = ["FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN"] as const;
const AMOUNTS = [0, 3_000_000, 5_000_000, 6_000_000, 8_000_000, 12_000_000] as const;
const LEVELS = [
  "remote_only",
  "office_monthly",
  "office_1_2_days",
  "office_3_4_days",
  "office_daily_remote_ok",
  "office_daily",
] as const;

const subsetOf = <T>(values: readonly T[], max: number) =>
  fc.uniqueArray(fc.constantFrom(...values), { minLength: 1, maxLength: max });

const predicateArb: fc.Arbitrary<ConditionRulePredicate> = fc.oneof(
  subsetOf(TERMS, 3).map((anyOfTerms) => ({ field: "occupation" as const, anyOfTerms })),
  subsetOf(REMOTES, 2).map((anyOf) => ({ field: "remote" as const, anyOf: [...anyOf] })),
  subsetOf(EMPLOYMENT, 3).map((anyOf) => ({ field: "employmentType" as const, anyOf: [...anyOf] })),
  subsetOf(LOCATIONS, 3).map((anyOf) => ({ field: "location" as const, anyOf: [...anyOf] })),
  fc
    .record({
      currency: fc.constantFrom("JPY", "USD"),
      op: fc.constantFrom("gte" as const, "lt" as const),
      amount: fc.constantFrom(...AMOUNTS),
    })
    .map((salary) => ({ field: "annualSalary" as const, ...salary })),
);

const ruleArb: fc.Arbitrary<JobConditionRule> = fc
  .uniqueArray(predicateArb, { minLength: 1, maxLength: 3, selector: (p) => p.field })
  .map((when) => ({ when }));

/** Every axis registered. */
const registeredProfileArb: fc.Arbitrary<CandidateProfile> = fc
  .record({
    desiredOccupations: fc.uniqueArray(fc.constantFrom(...SURFACES), {
      minLength: 1,
      maxLength: 2,
      selector: (entry) => entry.id,
    }),
    desiredOfficeFrequency: fc
      .tuple(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 5 }))
      .map(([a, b]) => ({ min: LEVELS[Math.min(a, b)], max: LEVELS[Math.max(a, b)] })),
    desiredEmploymentTypes: subsetOf(EMPLOYMENT, 3),
    desiredLocations: subsetOf(LOCATIONS, 2),
    desiredSalaries: fc
      .record({
        currency: fc.constantFrom("JPY", "USD"),
        min: fc.constantFrom(...AMOUNTS),
      })
      .map((row) => [row]),
  })
  .map((axes) => profile(axes as ProfileOverrides));

const AXES = [
  "desiredOccupations",
  "desiredOfficeFrequency",
  "desiredEmploymentTypes",
  "desiredLocations",
  "desiredSalaries",
] as const;
const axisOf = (field: ConditionRulePredicate["field"]): (typeof AXES)[number] =>
  field === "occupation"
    ? "desiredOccupations"
    : field === "remote"
      ? "desiredOfficeFrequency"
      : field === "employmentType"
        ? "desiredEmploymentTypes"
        : field === "location"
          ? "desiredLocations"
          : "desiredSalaries";

/** Drop one axis from a registered profile (absent is the one "not registered" spelling for all five). */
function unregister(doc: CandidateProfile, axis: (typeof AXES)[number]): CandidateProfile {
  const { [axis]: _dropped, ...rest } = doc;
  return candidateProfileSchema.parse(rest);
}

describe("jobConditionRejectSql ignores unregistered axes and agrees when all axes are registered", () => {
  const RUNS = 24;
  const SEED = 20260911;

  it("an unregistered axis of some predicate: SQL is never true and TS never rejects", async () => {
    const jobId = await seedJob();
    const personId = await seedPerson(profile());
    let checked = 0;
    await fc.assert(
      fc.asyncProperty(ruleArb, registeredProfileArb, fc.nat(), async (rule, registered, pick) => {
        const fields = rule.when.map((p) => p.field);
        const dropped = axisOf(fields[pick % fields.length] as ConditionRulePredicate["field"]);
        const doc = unregister(registered, dropped);
        await t.db.delete(jobConditions);
        await seedRule(jobId, rule);
        await t.db
          .update(persons)
          .set({ resume: doc as never })
          .where(eq(persons.id, personId));
        expect(judgeCandidateAgainstJobConditions(doc, [rule], await namesFor(doc))).not.toBe(
          "reject",
        );
        expect(await sqlRejects(personId, jobId)).toBe(false);
        checked += 1;
      }),
      { numRuns: RUNS, seed: SEED },
    );
    expect(checked).toBe(RUNS);
  });

  it("every axis registered: SQL ⇔ judgeCandidateAgainstJobConditions === 'reject', and both verdicts occur", async () => {
    const jobId = await seedJob();
    const personId = await seedPerson(profile());
    const verdicts = new Set<boolean>();
    await fc.assert(
      fc.asyncProperty(ruleArb, registeredProfileArb, async (rule, doc) => {
        await t.db.delete(jobConditions);
        await seedRule(jobId, rule);
        await t.db
          .update(persons)
          .set({ resume: doc as never })
          .where(eq(persons.id, personId));
        const expected =
          judgeCandidateAgainstJobConditions(doc, [rule], await namesFor(doc)) === "reject";
        expect(await sqlRejects(personId, jobId)).toBe(expected);
        verdicts.add(expected);
      }),
      { numRuns: RUNS * 2, seed: SEED },
    );
    expect(verdicts).toEqual(new Set([true, false]));
  });
});
