import { z } from "zod";
import { writtenBy } from "./text-author";
import type { CandidateProfile } from "./candidate";
import { employmentTypeSchema } from "./employment-type";
import { locationPreferenceSchema } from "./location";
import { MOBILITY_LEVELS } from "./capture";
import {
  type DesiredOfficeFrequency,
  desiredOfficeFrequencySchema,
  officeFrequencyIndex,
} from "./office-frequency";
import { type DesiredSalaryRow, resolveDesiredSalaryRows } from "./salary-rows";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * Candidate facet predicate (ADR-0134): the facet document and its matching
 * fold survive only as an internal predicate — the job-brief fit count, the
 * candidate room's comparison table and engine internals — never again a
 * user-facing search grammar. The facet semantics live next to the schema as
 * the pure fold {@link matchesCandidateSearchFacets}; the SQL facet predicates
 * of `@matchwire/db` mirror it, and a property test pins the two together.
 *
 * ADR-0093 constraint, structural: there is NO protected-attribute or proxy
 * facet (age, birthdate, gender, …) — the strict object refuses unknown
 * keys, and the canonical profile carries no such fields to filter on.
 * Relaxing this starts with revising ADR-0093, not this schema.
 */

/**
 * THE skill-term normalization, shared by every skills comparison side: NFKC
 * (full-width alphanumerics and half-width katakana fold to their canonical
 * forms) → lowercase → all whitespace removed → katakana folded to hiragana.
 * The SQL twin is
 * `mw_normalize_skill_term` (`@matchwire/db` migration 0075) — the column
 * side normalizes in SQL, while facet parameters normalize HERE before they
 * bind. The twins agree over the documented parity alphabet (ASCII/Latin,
 * kana/kanji, full-width forms, ordinary whitespace); exotic whitespace the
 * two regex engines class differently (e.g. ZWNBSP) is out of scope, like
 * exotic bicameral scripts before it. Never write a third implementation.
 */
export function normalizeSkillTerm(term: string): string {
  return term
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

/**
 * Stable message of a fold-duplicate skill-name issue. Write
 * boundaries emit it verbatim, and error-copy layers whose transport keeps
 * only `{path, message, code}` match on it to tell this `custom` issue from
 * the ADR-0153 length ceilings that rule the same paths.
 */
export const SKILL_FOLD_DUPLICATE_MESSAGE =
  "Skill names must be unique after normalization (duplicates an earlier entry)";

/**
 * The certificate twin of {@link SKILL_FOLD_DUPLICATE_MESSAGE}:
 * same transport constraint, its own spelling so the profile copy layer can
 * pick the certificate-specific copy.
 */
export const CERTIFICATE_FOLD_DUPLICATE_MESSAGE =
  "Certificate names must be unique after normalization (duplicates an earlier entry)";

interface FoldIssueContext {
  addIssue: (issue: {
    code: "custom";
    path: Array<string | number>;
    message: string;
    params?: Record<string, unknown>;
  }) => void;
}

/**
 * Write-boundary fold uniqueness over one name column: one `custom` issue per
 * RE-occurrence of a {@link normalizeSkillTerm} key, on the re-occurring
 * entry's own `name` (`[section, index, "name"]`) — the first spelling stays
 * legal, every later respelling is the rejected one. Names whose fold is
 * empty collide with each other like any key. The message and param are the
 * caller's discriminators; the fold and the first-wins walk are shared so the
 * skill and certificate checks can never drift.
 */
function addFoldDuplicateIssues(
  context: FoldIssueContext,
  section: string,
  names: readonly string[],
  message: string,
  params: Record<string, unknown>,
): void {
  const seen = new Set<string>();
  for (const [index, name] of names.entries()) {
    const key = normalizeSkillTerm(name);
    if (seen.has(key)) {
      context.addIssue({
        code: "custom",
        path: [section, index, "name"],
        message,
        params,
      });
    } else {
      seen.add(key);
    }
  }
}

/**
 * Fold uniqueness over skill names: emits
 * {@link SKILL_FOLD_DUPLICATE_MESSAGE} with the `skillFoldDuplicate` param —
 * the machine-readable discriminator for copy layers that receive full
 * issues (the `requiredDetail` pattern).
 */
export function addSkillFoldDuplicateIssues(
  context: FoldIssueContext,
  section: string,
  names: readonly string[],
): void {
  addFoldDuplicateIssues(context, section, names, SKILL_FOLD_DUPLICATE_MESSAGE, {
    skillFoldDuplicate: true,
  });
}

/**
 * Fold uniqueness over certificate names (the skills check's
 * certificate twin): emits {@link CERTIFICATE_FOLD_DUPLICATE_MESSAGE} with
 * the `certificateFoldDuplicate` param. The identity key is the name's
 * {@link normalizeSkillTerm} fold alone — the same key the client-side
 * sibling guards, `unanswered-facts` matching, and the `cert_terms` harvest
 * already agree on — so two entries differing only in date/issuer still
 * collide.
 */
export function addCertificateFoldDuplicateIssues(
  context: FoldIssueContext,
  section: string,
  names: readonly string[],
): void {
  addFoldDuplicateIssues(context, section, names, CERTIFICATE_FOLD_DUPLICATE_MESSAGE, {
    certificateFoldDuplicate: true,
  });
}

/**
 * One employer-side per-currency salary facet row. Same field names as the
 * candidate's `desiredSalaryRowSchema` (symmetry on purpose) but a DISTINCT
 * schema: here `min` is also optional — an employer may state only a ceiling
 * — as long as at least one bound is present.
 */
export const candidateSalaryFacetRowSchema = z
  .strictObject({
    currency: writtenBy("matchwire", z.string().regex(/^[A-Z]{3}$/)).describe(
      "ISO 4217 currency code (exactly three uppercase letters). Required — no default.",
    ),
    min: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Annual lower bound in raw currency units (non-negative integer)."),
    max: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Annual upper bound in raw currency units; must be >= min when both are present."),
  })
  .refine((row) => row.min !== undefined || row.max !== undefined, {
    message: "a facet row needs at least one bound",
    path: ["min"],
  })
  .refine((row) => row.min === undefined || row.max === undefined || row.min <= row.max, {
    message: "min must be <= max",
    path: ["min"],
  })
  .describe(
    "Desired-salary facet row (annual, per-currency): the candidate's resolved desired-salary row in this currency " +
      "must overlap [min ?? 0, max ?? ∞]. A candidate with NO row in this currency is within — the row " +
      "states no condition for them (conversion does not exist).",
  );

export type CandidateSalaryFacetRow = z.infer<typeof candidateSalaryFacetRowSchema>;

/**
 * One skills-facet entry: a plain name (presence under the shared
 * normalization) or a floored form `{ name, minLevel }` — the generic
 * min-proficiency extension across the whole skills facet (research 03 §10;
 * never a GenAI-specific predicate). `minLevel` is a raw mw7 level (int
 * 1..7): the job side's `minProficiency` carries `{ scale: "mw7", level }`,
 * but mw7 is the only scale, so the facet stores the comparable integer and
 * consumers map `.level` when projecting a posting's demand.
 *
 * The length asymmetry is deliberate: the floored form's `name` is a NEW
 * boundary string and takes the ADR-0153 ceiling, while the plain-string arm
 * stays unbounded so every pre-extension payload (saved criteria included)
 * keeps parsing byte-for-byte — do not "harmonize" it.
 */
export const candidateSkillFacetEntrySchema = z.union([
  z.string().min(1),
  z
    .strictObject({
      name: z
        .string()
        .min(1)
        .max(STRING_SHORT_MAX_LENGTH)
        .describe("Skill name, matched under the shared normalization like the plain-string form."),
      minLevel: z
        .number()
        .int()
        .min(1)
        .max(7)
        .describe(
          "Minimum mw7 proficiency level (inclusive): some entry with this normalized name must state " +
            "proficiency.level >= minLevel. An unrated entry never satisfies a floor.",
        ),
    })
    .describe("Floored skills-facet entry: name presence plus an mw7 minimum proficiency level."),
]);

export type CandidateSkillFacetEntry = z.infer<typeof candidateSkillFacetEntrySchema>;

/**
 * Facet filter over candidates. Semantics: a candidate matches when the profile passes EACH provided facet — an
 * absent facet is no constraint. {@link matchesCandidateSearchFacets} says per facet what an absent profile field
 * means.
 *
 * A generative-AI usage facet key is deliberately NOT added: the reserved generative-AI usage skill name
 * (research 03 §10) rides the existing `skills` facet's normalized exact match as-is, so "has the axis"
 * filtering needs no new key. The level-threshold filter (mw7 >= N) is the floored entry form of the SAME
 * `skills` facet ({@link candidateSkillFacetEntrySchema}) — a generic min-proficiency extension across the
 * whole facet, never a GenAI-specific predicate and never a second facet key.
 */
export const candidateSearchFacetsSchema = z
  .strictObject({
    skills: z
      .array(candidateSkillFacetEntrySchema)
      .min(1)
      .optional()
      .describe(
        "Skills facet (all-of): every requested entry must be present in the profile's skills[].name under " +
          "the shared normalization (NFKC, case-insensitive, whitespace-insensitive, katakana≡hiragana) — " +
          "still an exact term match, never a substring. A floored entry { name, minLevel } additionally " +
          "requires some same-name skill to state proficiency.level >= minLevel (unrated never satisfies).",
      ),
    occupations: z
      .array(z.uuid())
      .min(1)
      .optional()
      .describe(
        "Desired-occupations facet (any-of): occupation numbers. A candidate stays only when one of their " +
          "desiredOccupations entries carries a listed id. Candidates with desiredOccupations absent or " +
          "empty are EXCLUDED when this facet is set (fail closed on the low side).",
      ),
    officeFrequency: desiredOfficeFrequencySchema
      .optional()
      .describe(
        "Office-frequency facet: an inclusive range on the ordered 6-level office-frequency scale. Matches when the " +
          "candidate's desiredOfficeFrequency range INTERSECTS it — and a candidate whose " +
          "desiredOfficeFrequency is ABSENT always matches (no preference = no constraint; the OPPOSITE " +
          "polarity of the occupations facet).",
      ),
    mobility: z
      .array(z.enum(MOBILITY_LEVELS))
      .min(1)
      .optional()
      .describe(
        "Mobility facet (any-of over the ordered 3 levels): matches ONLY while the candidate's openToWork is true — a gated field never filters closed candidates (fail closed, ADR-0084).",
      ),
    desiredLocation: z
      .array(locationPreferenceSchema)
      .min(1)
      .optional()
      .describe(
        'Desired-locations facet: any EXACT overlap with the profile\'s desiredLocations — each entry a country ("US") or region ("JP-13") code, matched verbatim (no country⊃region containment).',
      ),
    desiredSalaries: z
      .array(candidateSalaryFacetRowSchema)
      .min(1)
      .refine((rows) => new Set(rows.map((row) => row.currency)).size === rows.length, {
        message: "Row currencies must be unique",
      })
      .optional()
      .describe(
        "Desired-salaries facet, per-currency rows (conjunction — every row must be satisfied): each row overlaps " +
          "the candidate's desiredSalaries row in that currency. A candidate with no row in a facet row's " +
          "currency satisfies THAT row; a candidate with no rows at all matches every row.",
      ),
    employmentTypes: z
      .array(employmentTypeSchema)
      .min(1)
      .optional()
      .describe(
        'A candidate whose desiredEmploymentTypes is absent matches ("not limiting by employment type"). ' +
          "A present list must be nonempty and matches only if it shares at least one employment type with the filter.",
      ),
  })
  .describe(
    "Candidate-search facet filter. Each provided facet requires the profile field to be present and match; absent facets impose no constraint. No protected-attribute or proxy facet exists (ADR-0093) — unknown keys refuse.",
  );

export type CandidateSearchFacets = z.infer<typeof candidateSearchFacetsSchema>;

/**
 * "Does the candidate's desired-occupation list intersect the facet's
 * occupation numbers?" — the ONE audited TS mirror of the SQL predicate
 * `desiredOccupationsContainAny` (`packages/db/src/candidate-profile.ts`),
 * which is also the conditions surface's occupation axis — the facet and the
 * conditions view must agree on this axis:
 *
 * | candidate side                                | verdict |
 * | --------------------------------------------- | ------- |
 * | an entry's `id` matches a facet id            | within  |
 * | `desiredOccupations` absent or empty          | OUT — fail closed on the low side |
 * | entries, none matching                        | OUT     |
 *
 * Pure and total. Never write a second mirror — the fold and the
 * predicate-alignment db-int tests both read THIS function.
 */
export function desiredOccupationsWithinFacet(
  occupations: CandidateProfile["desiredOccupations"],
  ids: readonly string[],
): boolean {
  if (occupations === undefined) return false;
  const facetIds = new Set(ids);
  return occupations.some((entry) => facetIds.has(entry.id));
}

/**
 * "Does the candidate's accepted office-frequency range intersect the
 * facet's?" — the ONE audited TS mirror of the SQL predicate
 * `desiredOfficeFrequencyIntersects` (`packages/db/src/candidate-profile.ts`),
 * which is also the conditions surface's work-style axis. An ABSENT
 * `desiredOfficeFrequency` always matches (no preference = no constraint —
 * the OPPOSITE polarity of the occupations facet); otherwise the two
 * inclusive ordinal ranges must intersect.
 *
 * Pure and total. Never write a second mirror — the fold and the
 * predicate-alignment db-int tests both read THIS function.
 */
export function officeFrequencyWithinFacet(
  desired: DesiredOfficeFrequency | undefined,
  facet: DesiredOfficeFrequency,
): boolean {
  if (desired === undefined) return true;
  return (
    officeFrequencyIndex(desired.min) <= officeFrequencyIndex(facet.max) &&
    officeFrequencyIndex(desired.max) >= officeFrequencyIndex(facet.min)
  );
}

/**
 * "Does ONE per-currency facet row accept the candidate's resolved
 * desired-salary rows?" — the ONE audited TS mirror of the SQL predicate
 * `desiredSalariesOverlapFacetRow` (`packages/db/src/candidate-profile.ts`).
 * The rows come from `resolveDesiredSalaryRows`. No row in the facet row's
 * currency = within (the row states no condition — conversion does not
 * exist); a row present must overlap: facet `[min ?? 0, max ?? ∞]` ×
 * candidate `[min, max ?? min]`.
 *
 * Pure and total. Never write a second mirror — the fold and the
 * predicate-alignment db-int tests both read THIS function.
 */
export function desiredSalariesWithinFacetRow(
  rows: readonly DesiredSalaryRow[],
  facetRow: CandidateSalaryFacetRow,
): boolean {
  const candidateRow = rows.find((candidate) => candidate.currency === facetRow.currency);
  if (candidateRow === undefined) return true;
  const low = candidateRow.min;
  const high = candidateRow.max ?? candidateRow.min;
  if (
    (facetRow.max !== undefined && low > facetRow.max) ||
    (facetRow.min !== undefined && high < facetRow.min)
  )
    return false;
  return true;
}

/**
 * Mirror `desiredEmploymentTypesOverlap` in SQL. An omitted preference imposes no limit.
 * A present list must intersect the posting's types. Empty arrays are invalid.
 */
function desiredEmploymentTypesWithinFacet(
  desired: CandidateProfile["desiredEmploymentTypes"],
  types: readonly string[],
): boolean {
  if (desired === undefined) return true;
  return desired.some((value) => types.includes(value));
}

function bestSkillLevels(profile: CandidateProfile) {
  const bestLevels = new Map<string, number | undefined>();
  for (const skill of profile.skills ?? []) {
    const key = normalizeSkillTerm(skill.name);
    const level = skill.proficiency?.level;
    const current = bestLevels.get(key);
    if (
      !bestLevels.has(key) ||
      (level !== undefined && (current === undefined || level > current))
    ) {
      bestLevels.set(key, level);
    }
  }
  return bestLevels;
}

/**
 * THE candidate facet semantics: `true` when the profile passes every
 * provided facet. Pure and total — the similar-candidates read
 * (`@matchwire/rag`) and the comparison table (`candidate-assessment.ts`)
 * judge through this one fold. Each facet states below what an absent
 * profile field means.
 *
 * - `skills`: all-of (fail closed on absent) — every requested entry's name present under
 *   {@link normalizeSkillTerm} (exact term, never substring); a floored
 *   entry `{ name, minLevel }` additionally requires SOME same-normalized-name
 *   skill with `proficiency.level >= minLevel` — an unrated entry never
 *   satisfies a floor (`>=` cannot hold without a stated level; the same
 *   state raises the unanswered `skill_proficiency` ask, so answering it
 *   both clears the ask and opens the match).
 * - `occupations`: any-of over occupation numbers via
 *   {@link desiredOccupationsWithinFacet} (fail closed on absent/empty).
 * - `officeFrequency`: range intersection via {@link officeFrequencyWithinFacet}
 *   (absent = match).
 * - `mobility`: any-of, and ONLY while `openToWork === true` (fail closed).
 * - `desiredLocation`: any overlap (fail closed on absent).
 * - `desiredSalaries`: per-currency rows, conjunction — every row must pass
 *   {@link desiredSalariesWithinFacetRow} over the RESOLVED rows; a candidate
 *   with no rows at all matches (each row states no condition for them).
 * - `employmentTypes`: any-of via {@link desiredEmploymentTypesWithinFacet}
 *   (absent matches; a present list must intersect, and the contract refuses an empty one).
 */
export function matchesCandidateSearchFacets(
  profile: CandidateProfile,
  facets: CandidateSearchFacets,
): boolean {
  if (facets.skills !== undefined) {
    // Per normalized name: present at all, and the highest stated proficiency
    // level (undefined while every same-name entry is unrated). One pass, so
    // duplicate spellings collapse and "any one entry at/above the floor"
    // (not all) is the multi-entry semantics.
    const bestLevels = bestSkillLevels(profile);
    for (const wanted of facets.skills) {
      if (typeof wanted === "string") {
        if (!bestLevels.has(normalizeSkillTerm(wanted))) return false;
        continue;
      }
      const best = bestLevels.get(normalizeSkillTerm(wanted.name));
      if (best === undefined || best < wanted.minLevel) return false;
    }
  }
  if (
    facets.occupations !== undefined &&
    !desiredOccupationsWithinFacet(profile.desiredOccupations, facets.occupations)
  ) {
    return false;
  }
  if (
    facets.officeFrequency !== undefined &&
    !officeFrequencyWithinFacet(profile.desiredOfficeFrequency, facets.officeFrequency)
  ) {
    return false;
  }
  if (facets.mobility !== undefined) {
    // ADR-0084 fail-closed gate: a gated field never filters (or leaks
    // through) a closed candidate — openToWork off means no mobility match.
    if (profile.openToWork !== true) return false;
    if (
      profile.mobility === undefined ||
      !(facets.mobility as readonly string[]).includes(profile.mobility)
    )
      return false;
  }
  if (facets.desiredLocation !== undefined) {
    const locations = profile.desiredLocations;
    if (locations === undefined || !facets.desiredLocation.some((code) => locations.includes(code)))
      return false;
  }
  if (facets.desiredSalaries !== undefined) {
    // Conjunction over the per-currency rows (the `minBaseSalaries` family):
    // resolve once, then every facet row must be satisfied by ITS currency's
    // resolved row — or by that row's absence.
    const rows = resolveDesiredSalaryRows(profile);
    for (const facetRow of facets.desiredSalaries) {
      if (!desiredSalariesWithinFacetRow(rows, facetRow)) return false;
    }
  }
  if (
    facets.employmentTypes !== undefined &&
    !desiredEmploymentTypesWithinFacet(profile.desiredEmploymentTypes, facets.employmentTypes)
  ) {
    return false;
  }
  return true;
}
