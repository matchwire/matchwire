import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type CandidateSalaryFacetRow,
  type CandidateSearchFacets,
  candidateProfileSchema,
  employmentTypeSchema,
  MOBILITY_LEVELS,
  OFFICE_FREQUENCY_LEVELS,
} from "@matchwire/schema";
import fc from "fast-check";

/**
 * Shared property-test corpus for facet↔SQL parity proofs: schema-valid candidate profiles and facet
 * combinations whose alphabet is the documented normalization parity scope — skill names draw from ASCII +
 * Latin mixed case + Hiragana/Katakana/Kanji plus the normalization-sensitive forms (full-width alphanumerics,
 * half-width katakana, katakana≡hiragana pairs, embedded whitespace), where the JS `normalizeSkillTerm` fold
 * and the PG `mw_normalize_skill_term` twin agree. Exotic bicameral scripts are deliberately out of scope (the
 * pushed predicates keep BOTH comparison sides on one definition each, so they stay self-consistent
 * regardless).
 *
 * Test-only module: imported by property tests via relative path — it is not a tsup entry and never ships in
 * `dist`.
 */

/**
 * Skill-name alphabet: ASCII + Latin mixed case + kana/kanji, plus the normalization-sensitive forms —
 * full-width Latin, half-width katakana, a katakana/hiragana pair, and whitespace-embedded spellings (ASCII
 * and ideographic space) that must group and match as one term.
 */
const CORPUS_SKILL_NAMES = [
  "TypeScript",
  "typescript",
  "TYPESCRIPT",
  "Ｔｙｐｅｓｃｒｉｐｔ",
  "Type Script",
  "Rust",
  "rust",
  "Go",
  "生成AI活用",
  "生成　ＡＩ　活用",
  "機械学習",
  "ぱいそん",
  "パイソン",
  "ﾊﾟｲｿﾝ",
] as const;

/**
 * Desired-occupation number alphabet (fixed v4-shaped uuids; identity is the number, ADR-0237). The facet
 * draws from the same three, so a profile's entry can be inside or outside the facet's set.
 */
const CORPUS_OCCUPATION_IDS = [
  "00000000-0000-4000-8000-00000000c0b1",
  "00000000-0000-4000-8000-00000000c0f1",
  "00000000-0000-4000-8000-00000000c0d1",
] as const;

/**
 * One more number the facet alphabet never names: a profile that carries only this one is "an occupation,
 * but not a listed one" — the fail-closed anchor.
 */
const CORPUS_OCCUPATION_OTHER_ID = "00000000-0000-4000-8000-00000000c0e1";

/** Occupation display names drawn independently of the number (a name never carries identity). */
const CORPUS_OCCUPATION_NAMES = [
  "Backend Developer",
  "Frontend Developer",
  "Data Engineer",
] as const;

/** Desired-location alphabet (ISO 3166-2 region codes). */
const CORPUS_REGION_CODES = ["JP-13", "JP-14", "JP-27", "JP-01"] as const;

const CORPUS_EMPLOYMENT_TYPES = employmentTypeSchema.options;

/** Salary bounds in coarse steps so boundary-equality cases actually occur. */
const corpusSalaryBoundArb: fc.Arbitrary<number | undefined> = fc.option(
  fc.integer({ min: 0, max: 12 }).map((n) => n * 100),
  {
    nil: undefined,
  },
);

/** One per-currency desired-salary row: `min` required (the row-schema contract), `max` optional >= min. */
const desiredSalaryRowArb = fc
  .tuple(
    fc.integer({ min: 0, max: 12 }),
    fc.option(fc.integer({ min: 0, max: 12 }), { nil: undefined }),
  )
  .map(([a, b]) => {
    const min = a * 100;
    const max = b === undefined ? undefined : Math.max(a, b) * 100;
    return { min, ...(max !== undefined && { max }), unit: "YEAR" as const };
  });

/**
 * The `desiredSalaries` rows: unique currencies, EMPTY ARRAY REACHABLE — `[]` means "no salary condition"
 * (a stored spelling of its own, the polarity the per-currency facet pins).
 */
const desiredSalariesArb = fc
  .uniqueArray(fc.constantFrom("JPY", "USD"), { maxLength: 2 })
  .chain((currencies) =>
    fc
      .tuple(...currencies.map(() => desiredSalaryRowArb))
      .map((rows) => rows.map((row, i) => ({ currency: currencies[i] as string, ...row }))),
  );

/**
 * A desired-occupation list: entries by unique number from the facet alphabet (0..2, so the mixed two-id case
 * is reachable), optionally one entry under the other number; `[]` reachable, never a duplicate number.
 */
const desiredOccupationsArb = fc
  .tuple(
    fc.uniqueArray(fc.constantFrom(...CORPUS_OCCUPATION_IDS), { maxLength: 2 }),
    fc.constantFrom(...CORPUS_OCCUPATION_NAMES),
    fc.boolean(),
  )
  .map(([ids, name, other]) => [
    ...ids.map((id) => ({ id, name })),
    ...(other ? [{ id: CORPUS_OCCUPATION_OTHER_ID, name: "Custom occupation" }] : []),
  ]);

/** An office-frequency range: two draws sorted into min <= max on the 6-level scale. */
const desiredOfficeFrequencyArb = fc
  .tuple(
    fc.integer({ min: 0, max: OFFICE_FREQUENCY_LEVELS.length - 1 }),
    fc.integer({ min: 0, max: OFFICE_FREQUENCY_LEVELS.length - 1 }),
  )
  .map(([a, b]) => {
    const [lo, hi] = a <= b ? [a, b] : [b, a];
    return {
      min: OFFICE_FREQUENCY_LEVELS[lo] as (typeof OFFICE_FREQUENCY_LEVELS)[number],
      max: OFFICE_FREQUENCY_LEVELS[hi] as (typeof OFFICE_FREQUENCY_LEVELS)[number],
    };
  });

/**
 * One schema-valid profile: every facet-relevant field independently absent or drawn from the corpus alphabet.
 * The missing-field cases the fold fails closed on (absent skills / desiredLocations / absent or empty
 * desiredSalaries / openToWork false or absent / absent mobility) are all reachable draws.
 */
export const corpusProfileArb: fc.Arbitrary<CandidateProfile> = fc
  .record({
    // Per entry an optional mw7 proficiency level — the min-proficiency floor's
    // supply side. Uniqueness is by VERBATIM spelling, so two spellings of one
    // normalized key (e.g. TypeScript/typescript) can co-occur with different
    // levels and exercise the "any one same-name entry at/above the floor" arm.
    skills: fc.option(
      fc.uniqueArray(
        fc.tuple(
          fc.constantFrom(...CORPUS_SKILL_NAMES),
          fc.option(fc.integer({ min: 1, max: 7 }), { nil: undefined }),
        ),
        { maxLength: 4, selector: ([name]) => name },
      ),
      { nil: undefined },
    ),
    openToWork: fc.option(fc.boolean(), { nil: undefined }),
    mobility: fc.option(fc.constantFrom(...MOBILITY_LEVELS), { nil: undefined }),
    desiredLocations: fc.option(
      fc.uniqueArray(fc.constantFrom(...CORPUS_REGION_CODES), { minLength: 1, maxLength: 3 }),
      { nil: undefined },
    ),
    desiredSalaries: fc.option(desiredSalariesArb, { nil: undefined }),
    desiredOccupations: fc.option(desiredOccupationsArb, { nil: undefined }),
    desiredOfficeFrequency: fc.option(desiredOfficeFrequencyArb, { nil: undefined }),
    // NON-EMPTY by contract: `[]` is unrepresentable (min(1) +
    // the 0170 backfill), so the corpus never parses one; ABSENT stays the
    // lenient polarity anchor (reachable via nil).
    desiredEmploymentTypes: fc.option(
      fc.uniqueArray(fc.constantFrom(...CORPUS_EMPLOYMENT_TYPES), { minLength: 1, maxLength: 3 }),
      { nil: undefined },
    ),
  })
  .map((fields) =>
    candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Corpus Person" },
      ...(fields.skills !== undefined && {
        skills: fields.skills.map(([name, level]) => ({
          name,
          provenance: "provided",
          ...(level !== undefined && { proficiency: { scale: "mw7", level } }),
        })),
      }),
      ...(fields.openToWork !== undefined && { openToWork: fields.openToWork }),
      ...(fields.mobility !== undefined && { mobility: fields.mobility }),
      ...(fields.desiredLocations !== undefined && { desiredLocations: fields.desiredLocations }),
      ...(fields.desiredSalaries !== undefined && { desiredSalaries: fields.desiredSalaries }),
      ...(fields.desiredOccupations !== undefined && {
        desiredOccupations: fields.desiredOccupations,
      }),
      ...(fields.desiredOfficeFrequency !== undefined && {
        desiredOfficeFrequency: fields.desiredOfficeFrequency,
      }),
      ...(fields.desiredEmploymentTypes !== undefined && {
        desiredEmploymentTypes: fields.desiredEmploymentTypes,
      }),
    }),
  );

/** One per-currency salary FACET row: at least one bound, min <= max when both are drawn. */
const salaryFacetRowArb: fc.Arbitrary<Omit<CandidateSalaryFacetRow, "currency">> = fc
  .tuple(corpusSalaryBoundArb, corpusSalaryBoundArb)
  .map(([a, b]) => {
    if (a === undefined && b === undefined) return { min: 0 };
    if (a === undefined) return { max: b as number };
    if (b === undefined) return { min: a };
    const [min, max] = a <= b ? [a, b] : [b, a];
    return { min, max };
  });

/** The `desiredSalaries` facet rows: unique currencies, 1..2 rows (conjunction exercised). */
const salaryFacetRowsArb: fc.Arbitrary<CandidateSalaryFacetRow[]> = fc
  .uniqueArray(fc.constantFrom("JPY", "USD"), { minLength: 1, maxLength: 2 })
  .chain((currencies) =>
    fc
      .tuple(...currencies.map(() => salaryFacetRowArb))
      .map((rows) => rows.map((row, i) => ({ currency: currencies[i] as string, ...row }))),
  );

/** A random facet combination; legacy salary min/max independent (min > max stays legal input). */
export const corpusFacetsArb: fc.Arbitrary<CandidateSearchFacets> = fc.record({
  // Mixed plain and floored entries (minLevel spans the whole mw7 ladder), so
  // at/above/below-floor, unrated, and absent-skill draws are all reachable
  // against the profile arbitrary's level distribution.
  skills: fc.option(
    fc
      .uniqueArray(
        fc.tuple(
          fc.constantFrom(...CORPUS_SKILL_NAMES),
          fc.option(fc.integer({ min: 1, max: 7 }), { nil: undefined }),
        ),
        { minLength: 1, maxLength: 3, selector: ([name]) => name },
      )
      .map((entries) =>
        entries.map(([name, minLevel]) => (minLevel === undefined ? name : { name, minLevel })),
      ),
    { nil: undefined },
  ),
  occupations: fc.option(
    fc.uniqueArray(fc.constantFrom(...CORPUS_OCCUPATION_IDS), { minLength: 1, maxLength: 2 }),
    { nil: undefined },
  ),
  officeFrequency: fc.option(desiredOfficeFrequencyArb, { nil: undefined }),
  mobility: fc.option(
    fc.uniqueArray(fc.constantFrom(...MOBILITY_LEVELS), { minLength: 1, maxLength: 2 }),
    { nil: undefined },
  ),
  desiredLocation: fc.option(
    fc.uniqueArray(fc.constantFrom(...CORPUS_REGION_CODES), { minLength: 1, maxLength: 2 }),
    { nil: undefined },
  ),
  desiredSalaries: fc.option(salaryFacetRowsArb, { nil: undefined }),
  employmentTypes: fc.option(
    fc.uniqueArray(fc.constantFrom(...CORPUS_EMPLOYMENT_TYPES), { minLength: 1, maxLength: 2 }),
    { nil: undefined },
  ),
  desiredSalaryMin: corpusSalaryBoundArb,
  desiredSalaryMax: corpusSalaryBoundArb,
});
