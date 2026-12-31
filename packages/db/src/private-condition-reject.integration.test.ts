import { randomUUID } from "node:crypto";
import {
  type ConditionRulePredicate,
  type JobPosting,
  jobPostingSchema,
  normalizeOccupationQuery,
  type OccupationDisplayNames,
  type OccupationNamesById,
  type OccupationRef,
  type PrivateConditionRule,
  rejectRuleOutcome,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { privateConditionRejectSql } from "./match-eligibility";
import { getOccupationNames } from "./occupations";
import { candidatePrivateConditions, jobs, occupations, organizations, persons } from "./schema";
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

/** Insert every registered row (idempotent: a test that registers one more row calls it again). */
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

/** The TS twin's input for one posting: the four columns of every number it references, read once. */
async function namesFor(doc: JobPosting): Promise<OccupationNamesById> {
  return await getOccupationNames(t.db, {
    ids: (doc.occupations ?? []).map((entry) => entry.id),
    locale: "all",
  });
}

/** A posting exactly as the write choke stores it: parsed, so the Zod defaults are materialized. */
function posting(overrides: Partial<JobPosting>): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Matrix role",
    description: "A posting for the TS↔SQL matrix.",
    hiringOrganization: { name: "matrix organization" },
    ...overrides,
  });
}

async function seedJob(doc: JobPosting): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({ organizationId, title: doc.title, posting: doc, publishedAt: new Date() })
      .returning(),
  ).id;
}

async function seedPerson(): Promise<string> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: "rule holder",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "rule holder" },
        } as never,
      })
      .returning(),
  ).id;
}

async function seedRule(
  personId: string,
  rule: PrivateConditionRule,
  overrides: { enabled?: boolean } = {},
): Promise<void> {
  await t.db.insert(candidatePrivateConditions).values({
    personId,
    text: "matrix rule",
    position: 0,
    classification: "auto",
    enabled: overrides.enabled ?? true,
    rule,
  });
}

/** Evaluate the SQL twin for one (person, served job) pair. */
async function sqlRejects(personId: string, jobId: string): Promise<boolean> {
  const predicate = privateConditionRejectSql({
    personId: sql`${personId}::uuid`,
    servedJobId: sql`${jobId}::uuid`,
  });
  const [resultRow] = (await t.db.execute(sql`SELECT ${predicate} AS hit`)).rows as {
    hit: boolean;
  }[];
  return resultRow?.hit === true;
}

const reject = (...when: ConditionRulePredicate[]): PrivateConditionRule => ({
  kind: "reject",
  when,
});

interface MatrixRow {
  name: string;
  posting: JobPosting;
  when: ConditionRulePredicate[];
  /** True when the row leaves the predicate's axis undisclosed — the SQL must read false here regardless. */
  undisclosed: boolean;
  /** The TS fold's explicit value, pinned beside the SQL ≡ TS agreement when the row's point is the word itself. */
  outcome?: ReturnType<typeof rejectRuleOutcome>;
}

const row = (
  name: string,
  doc: Partial<JobPosting>,
  when: ConditionRulePredicate[],
  undisclosed = false,
  outcome?: ReturnType<typeof rejectRuleOutcome>,
): MatrixRow => ({ name, posting: posting(doc), when, undisclosed, outcome });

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
const rem = (...anyOf: JobPosting["remote"][]): ConditionRulePredicate => ({
  field: "remote",
  anyOf: anyOf as ("none" | "hybrid" | "full")[],
});
const emp = (...anyOf: NonNullable<JobPosting["employmentType"]>[]): ConditionRulePredicate => ({
  field: "employmentType",
  anyOf,
});
const loc = (...anyOf: string[]): ConditionRulePredicate => ({ field: "location", anyOf });
const pay = (op: "gte" | "lt", amount: number, currency = "JPY"): ConditionRulePredicate => ({
  field: "annualSalary",
  currency,
  op,
  amount,
});
const jpy = (range: { min?: number; max?: number; unit: "YEAR" | "MONTH" | "HOUR" }) => ({
  baseSalary: { currency: "JPY", ...range },
});

const MATRIX: MatrixRow[] = [
  // occupation — normalized containment over the stored display names
  row(
    "occupation: a display name contains the term",
    { occupations: [occupation("データエンジニア")] },
    [occ("エンジニア")],
  ),
  row(
    "occupation: a half-width kana + middle dot name folds onto the term",
    { occupations: [occupation("ﾃﾞｰﾀ･ｴﾝｼﾞﾆｱ")] },
    [occ("データエンジニア")],
  ),
  row(
    "occupation: full-width alphanumerics fold; the term is ASCII",
    { occupations: [occupation("Ｗｅｂデザイナー")] },
    [occ("営業", "web")],
  ),
  row(
    "occupation: katakana term against a hiragana-spelled name",
    { occupations: [occupation("しすてむ えんじにあ")] },
    [occ("システムエンジニア")],
  ),
  row(
    "occupation: no surface contains any term",
    { occupations: [occupation("法人営業"), occupation("販売スタッフ")] },
    [occ("エンジニア", "designer")],
  ),
  row("occupation: undisclosed (no occupations key)", {}, [occ("エンジニア")], true),
  // occupation — the ROW decides, never the stored name
  row(
    "occupation follows the stored row even when the sales label uses an engineer ID",
    { occupations: [occupation("データエンジニア", { storedName: "営業" })] },
    [occ("エンジニア")],
  ),
  row(
    "occupation: language — an English term hits the row's English column; the stored name is Japanese",
    { occupations: [occupation("サイト信頼性エンジニア", SRE)] },
    [occ("reliability")],
  ),
  row(
    "occupation: language — a Simplified Chinese term hits the zh-Hans column",
    { occupations: [occupation("サイト信頼性エンジニア", SRE)] },
    [occ("可靠性工程师")],
  ),
  row(
    "occupation: language — an untidied user-added row (the typed word in all four columns) misses a term in another language: FALSE, not unknown",
    { occupations: [occupation("SRE")] },
    [occ("サイト信頼性")],
    false,
    "none",
  ),
  row(
    "occupation: a number without a row — the stored name says engineer, nobody can read it: SQL false, TS unknown",
    { occupations: [rowless("データエンジニア")] },
    [occ("エンジニア")],
    false,
    "unknown",
  ),
  row(
    "occupation: row-less beside a row that misses — still unknown (the missing row could have been anything)",
    { occupations: [rowless("データエンジニア"), occupation("法人営業")] },
    [occ("エンジニア")],
    false,
    "unknown",
  ),
  row(
    "occupation: row-less beside a row that hits — true dominates",
    { occupations: [rowless("販売スタッフ"), occupation("データエンジニア")] },
    [occ("エンジニア")],
    false,
    "reject",
  ),
  // remote — exact membership
  row("remote: none ∈ [none, hybrid]", { remote: "none" }, [rem("none", "hybrid")]),
  row("remote: full ∉ [none, hybrid]", { remote: "full" }, [rem("none", "hybrid")]),
  row("remote: undisclosed", {}, [rem("none", "hybrid")], true),
  // employmentType — exact membership
  row("employmentType: CONTRACTOR ∈ [CONTRACTOR, TEMPORARY]", { employmentType: "CONTRACTOR" }, [
    emp("CONTRACTOR", "TEMPORARY"),
  ]),
  row("employmentType: FULL_TIME ∉ [CONTRACTOR]", { employmentType: "FULL_TIME" }, [
    emp("CONTRACTOR"),
  ]),
  row("employmentType: undisclosed", {}, [emp("CONTRACTOR")], true),
  // location — symmetric country ⊇ region overlap, on-site arm only
  row("location: posting region within the rule's country", { jobLocations: ["JP-13"] }, [
    loc("JP"),
  ]),
  row("location: posting country contains the rule's region", { jobLocations: ["JP"] }, [
    loc("JP-13"),
  ]),
  row("location: equal codes, one of several", { jobLocations: ["US-CA", "JP-27"] }, [
    loc("JP-13", "JP-27"),
  ]),
  row("location: the deprecated single jobLocation reads through", { jobLocation: "JP-13" }, [
    loc("JP-13"),
  ]),
  row("location: sibling regions do not overlap", { jobLocations: ["JP-27"] }, [loc("JP-13")]),
  row(
    "location: a fully remote posting elsewhere is NOT matched by the remote reach",
    { jobLocations: ["US-CA"], remote: "full", applicantLocation: { type: "anywhere" } },
    [loc("JP")],
  ),
  row("location: undisclosed (empty read-through list)", {}, [loc("JP")], true),
  // annualSalary — the frame's annualization under the rule's currency
  row(
    "annualSalary: gte reads the upper bound",
    jpy({ min: 5_000_000, max: 8_000_000, unit: "YEAR" }),
    [pay("gte", 8_000_000)],
  ),
  row(
    "annualSalary: lt against the upper bound misses at equality",
    jpy({ min: 5_000_000, max: 8_000_000, unit: "YEAR" }),
    [pay("lt", 8_000_000)],
  ),
  row("annualSalary: lt hits a low band", jpy({ min: 3_000_000, max: 4_000_000, unit: "YEAR" }), [
    pay("lt", 5_000_000),
  ]),
  row("annualSalary: MONTH annualizes ×12", jpy({ min: 500_000, unit: "MONTH" }), [
    pay("gte", 6_000_000),
  ]),
  row("annualSalary: lower bound only", jpy({ min: 7_000_000, unit: "YEAR" }), [
    pay("gte", 7_000_000),
  ]),
  row(
    "annualSalary: a different currency is a definite miss, not unknown",
    { baseSalary: { currency: "USD", min: 100_000, unit: "YEAR" } },
    [pay("gte", 1)],
  ),
  row(
    "annualSalary: HOUR is undisclosed (never annualized)",
    jpy({ min: 3_000, unit: "HOUR" }),
    [pay("lt", 100_000_000)],
    true,
  ),
  row("annualSalary: undisclosed (no baseSalary)", {}, [pay("gte", 0)], true),
  // conjunction — every predicate must be definitely true
  row("conjunction: two definite hits", { remote: "none", employmentType: "CONTRACTOR" }, [
    rem("none"),
    emp("CONTRACTOR"),
  ]),
  row("conjunction: one hit + one miss", { remote: "none", employmentType: "FULL_TIME" }, [
    rem("none"),
    emp("CONTRACTOR"),
  ]),
  row(
    "conjunction: one hit + one undisclosed never fires",
    { remote: "none" },
    [rem("none"), emp("CONTRACTOR")],
    true,
  ),
];

describe("privateConditionRejectSql matches rejectRuleOutcome for every predicate", () => {
  it("every matrix row agrees with the TS fold, and every undisclosed row reads false in SQL", async () => {
    const personId = await seedPerson();
    let trueCount = 0;
    for (const matrixRow of MATRIX) {
      await t.db.delete(candidatePrivateConditions);
      const rule = reject(...matrixRow.when);
      await seedRule(personId, rule);
      const jobId = await seedJob(matrixRow.posting);
      const outcome = rejectRuleOutcome(
        matrixRow.posting,
        [rule],
        await namesFor(matrixRow.posting),
      );
      const expected = outcome === "reject";
      const actual = await sqlRejects(personId, jobId);
      expect(actual, matrixRow.name).toBe(expected);
      if (matrixRow.undisclosed) {
        expect(actual, `${matrixRow.name} — undisclosed axis must never fire`).toBe(false);
        expect(outcome, matrixRow.name).toBe("unknown");
      }
      if (matrixRow.outcome !== undefined) expect(outcome, matrixRow.name).toBe(matrixRow.outcome);
      if (actual) trueCount += 1;
    }
    // Anti-vacuity: the matrix is not empty, and it carries both verdicts.
    expect(MATRIX.length).toBeGreaterThanOrEqual(37);
    expect(trueCount).toBeGreaterThanOrEqual(18);
    expect(trueCount).toBeLessThan(MATRIX.length);
    expect(MATRIX.filter((row) => row.undisclosed).length).toBeGreaterThanOrEqual(6);
    // Agreement alone would miss an outcome that both implementations dropped.
    expect(new Set(MATRIX.map((row) => row.outcome).filter((o) => o !== undefined))).toEqual(
      new Set(["reject", "unknown", "none"]),
    );
    // Every field of the closed predicate vocabulary is exercised.
    expect(new Set(MATRIX.flatMap((row) => row.when.map((p) => p.field)))).toEqual(
      new Set(["occupation", "remote", "employmentType", "location", "annualSalary"]),
    );
  });

  it("only LIVE auto reject rows fire: a paused row, a relax rule and a second matching rule", async () => {
    const personId = await seedPerson();
    const doc = posting({ remote: "none" });
    const jobId = await seedJob(doc);
    const hit = reject({ field: "remote", anyOf: ["none"] });

    await seedRule(personId, hit, { enabled: false });
    expect(await sqlRejects(personId, jobId), "paused row").toBe(false);

    await t.db.delete(candidatePrivateConditions);
    await seedRule(personId, { kind: "relax_workstyle", accept: ["none"], scope: [] });
    expect(await sqlRejects(personId, jobId), "relax rule").toBe(false);

    // A missing rule plus a matching one: the fold is "some rule definitely hits".
    await seedRule(personId, reject({ field: "remote", anyOf: ["full"] }));
    expect(await sqlRejects(personId, jobId), "one miss").toBe(false);
    await seedRule(personId, hit);
    expect(await sqlRejects(personId, jobId), "miss + hit").toBe(true);
    expect(rejectRuleOutcome(doc, [hit], await namesFor(doc))).toBe("reject");

    // A served job that does not exist joins nothing.
    expect(await sqlRejects(personId, randomUUID()), "nonexistent job").toBe(false);
    // Another person's rules never speak for this one.
    expect(await sqlRejects(await seedPerson(), jobId), "other person").toBe(false);
  });

  it("the mouth is closed: the same fixture read by its stored name would hit; read by its number it is unknown in TS and false in SQL", async () => {
    // The stored `name` contains the term, so a predicate that read it instead of the row would
    // hit.
    const term = "エンジニア";
    const reference = rowless("データエンジニア");
    expect(
      normalizeOccupationQuery(reference.name ?? "").includes(normalizeOccupationQuery(term)),
      "the retired reading (stored name) says hit",
    ).toBe(true);
    const doc = posting({ occupations: [reference] });
    const rule = reject(occ(term));
    const names = await namesFor(doc);
    expect(names.size, "no row under the number").toBe(0);
    expect(rejectRuleOutcome(doc, [rule], names)).toBe("unknown");
    const personId = await seedPerson();
    await seedRule(personId, rule);
    expect(await sqlRejects(personId, await seedJob(doc))).toBe(false);
    // The same words under a number WITH a row: the row is what both twins read.
    const seeded = posting({ occupations: [occupation("データエンジニア")] });
    await seedOccupationRows();
    expect(rejectRuleOutcome(seeded, [rule], await namesFor(seeded))).toBe("reject");
    expect(await sqlRejects(personId, await seedJob(seeded))).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------
 * AC4 — property: random rules × random postings, fixed seed.
 * ------------------------------------------------------------------------------------------------ */

const TERMS = ["エンジニア", "engineer", "営業", "デザイナー", "ﾃﾞｰﾀ", "web"] as const;
/** Six seeded rows (user-added shape), drawn by reference so every generated posting names a row. */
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

const ruleArb: fc.Arbitrary<Extract<PrivateConditionRule, { kind: "reject" }>> = fc
  .uniqueArray(predicateArb, { minLength: 1, maxLength: 3, selector: (p) => p.field })
  .map((when) => ({ kind: "reject" as const, when }));

/** Every axis disclosed. HOUR is not drawn, because it counts as undisclosed for salary. */
const disclosedPostingArb: fc.Arbitrary<JobPosting> = fc
  .record({
    occupations: fc.uniqueArray(fc.constantFrom(...SURFACES), {
      minLength: 1,
      maxLength: 2,
      selector: (entry) => entry.id,
    }),
    remote: fc.constantFrom(...REMOTES),
    employmentType: fc.constantFrom(...EMPLOYMENT),
    jobLocations: subsetOf(LOCATIONS, 2),
    baseSalary: fc.record({
      currency: fc.constantFrom("JPY", "USD"),
      min: fc.constantFrom(...AMOUNTS.filter((a) => a > 0)),
      unit: fc.constantFrom("YEAR" as const, "MONTH" as const),
    }),
  })
  .map((fields) => posting(fields as Partial<JobPosting>));

const axisOf = (field: ConditionRulePredicate["field"]) =>
  field === "occupation"
    ? "occupations"
    : field === "location"
      ? "jobLocations"
      : field === "annualSalary"
        ? "baseSalary"
        : field;

/** Drop one or more axes from a disclosed posting. */
function undisclose(doc: JobPosting, axes: readonly (keyof JobPosting)[]): JobPosting {
  const copy: Record<string, unknown> = { ...doc };
  for (const axis of axes) delete copy[axis];
  return jobPostingSchema.parse(copy);
}

describe("privateConditionRejectSql never fires on undisclosed axes and agrees under full disclosure", () => {
  const RUNS = 24;
  const SEED = 20260910;

  it("an undisclosed axis of some predicate: SQL is never true and TS never rejects", async () => {
    const personId = await seedPerson();
    let checked = 0;
    await fc.assert(
      fc.asyncProperty(ruleArb, disclosedPostingArb, fc.nat(), async (rule, disclosed, pick) => {
        const fields = rule.when.map((p) => p.field);
        const dropped = axisOf(fields[pick % fields.length] as ConditionRulePredicate["field"]);
        const doc = undisclose(disclosed, [dropped]);
        await t.db.delete(candidatePrivateConditions);
        await seedRule(personId, rule);
        const jobId = await seedJob(doc);
        const outcome = rejectRuleOutcome(doc, [rule], await namesFor(doc));
        expect(outcome).not.toBe("reject");
        expect(await sqlRejects(personId, jobId)).toBe(false);
        checked += 1;
      }),
      { numRuns: RUNS, seed: SEED },
    );
    expect(checked).toBe(RUNS);
  });

  it("every axis disclosed: SQL ⇔ rejectRuleOutcome === 'reject', and both verdicts occur", async () => {
    const personId = await seedPerson();
    const verdicts = new Set<boolean>();
    await fc.assert(
      fc.asyncProperty(ruleArb, disclosedPostingArb, async (rule, doc) => {
        await t.db.delete(candidatePrivateConditions);
        await seedRule(personId, rule);
        const jobId = await seedJob(doc);
        const expected = rejectRuleOutcome(doc, [rule], await namesFor(doc)) === "reject";
        expect(await sqlRejects(personId, jobId)).toBe(expected);
        verdicts.add(expected);
      }),
      { numRuns: RUNS * 2, seed: SEED },
    );
    expect(verdicts).toEqual(new Set([true, false]));
  });
});

/* ------------------------------------------------------------------------------------------------
 * AC5 — mw_normalize_occupation ≡ normalizeOccupationQuery.
 * ------------------------------------------------------------------------------------------------ */

async function sqlNormalize(s: string): Promise<string> {
  const [resultRow] = (await t.db.execute(sql`SELECT mw_normalize_occupation(${s}) AS key`))
    .rows as {
    key: string;
  }[];
  return resultRow?.key ?? "";
}

/** The declared parity alphabet (migration 0222): the corpus alphabet, never every code point. */
const ALPHABET = [
  ..."abcxyzABCXYZ019-_()/&.",
  ..."ａｂｃＡＢＣ０１９",
  ..."あいうかきくさしすがぱっゃゅょーん",
  ..."アイウカキクサシスガパッャュョー",
  ..."ｱｲｳｶｷｸｻｼｽｶﾞﾊﾟｯｬｭｮｰﾝﾞﾟ",
  ..."法人営業技術者設計",
  "・",
  "･",
  " ",
  "　",
  "\t",
];

describe("mw_normalize_occupation ≡ normalizeOccupationQuery", () => {
  it("agrees on the fixed rows of occupation.test.ts", async () => {
    const rows = [
      "SRE",
      "Site Reliability Engineer",
      "ＱＡ",
      "ＳＲＥ",
      "Ｗｅｂデザイナー",
      "サーバーサイド",
      "エンジニア",
      "ｴﾝｼﾞﾆｱ",
      "データ・エンジニア",
      "ﾃﾞｰﾀ･ｴﾝｼﾞﾆｱ",
      "site reliability\tengineer",
      "社内　SE",
      "",
      "  \t　",
      "・",
      "法人営業",
      "QAエンジニア（品質保証）",
    ];
    for (const query of rows) {
      expect(await sqlNormalize(query), JSON.stringify(query)).toBe(
        normalizeOccupationQuery(query),
      );
    }
    // Positive control on the fold itself, not just on agreement.
    expect(await sqlNormalize("ﾃﾞｰﾀ･ｴﾝｼﾞﾆｱ")).toBe("でーたえんじにあ");
    expect(await sqlNormalize("Ｗｅｂデザイナー")).toBe("webでざいなー");
  });

  it("agrees over the declared alphabet (property, fixed seed)", async () => {
    let checked = 0;
    await fc.assert(
      fc.asyncProperty(
        fc
          .array(fc.constantFrom(...ALPHABET), { minLength: 0, maxLength: 12 })
          .map((cs) => cs.join("")),
        async (s) => {
          expect(await sqlNormalize(s), JSON.stringify(s)).toBe(normalizeOccupationQuery(s));
          checked += 1;
        },
      ),
      { numRuns: 120, seed: 20260910 },
    );
    expect(checked).toBe(120);
  });
});
