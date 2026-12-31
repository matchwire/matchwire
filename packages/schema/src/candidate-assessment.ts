import type { CandidateProfile } from "./candidate";
import {
  type CandidateSalaryFacetRow,
  type CandidateSearchFacets,
  matchesCandidateSearchFacets,
} from "./candidate-facets";
import { type JobPosting, jobLocationsOf } from "./job";
import { type DesiredOfficeFrequency, OFFICE_FREQUENCY_LEVELS } from "./office-frequency";
import { REGION_CATALOG } from "./region-catalog";
import { countryOf, resolveDesiredSalaryRows } from "./salary-rows";

/**
 * The employer-side comparison-table fold: one candidate profile read against
 * one job posting, one verdict per axis — the mirror
 * (`assessJobAgainstFrame`) for the opposite realm. Verdicts COMPOSE the ONE
 * candidate facet fold {@link matchesCandidateSearchFacets}, each axis as a
 * single-axis facet call — never a second matching implementation — so the
 * candidate room's table and the job-brief fit count read the SAME facts.
 *
 * THE invariant: for every axis, `"outside"` means the condition holder
 * DECLARED the axis and the single-axis facet rejects the declaration — never
 * "one side said nothing". `"not_declared"` uniformly means the DECLARER's
 * silence made the comparison impossible: on four axes that is the candidate;
 * on the ROLE-REVERSED employment axis the candidate holds the condition
 * (absent `desiredEmploymentTypes` = "not limiting" = `"no_condition"`)
 * and the POSTING is the declarer (absent `employmentType` =
 * `"not_declared"`). The internal facet predicate keeps its own per-axis
 * polarity unchanged: fail-closed on occupation/location (an undeclared
 * candidate is excluded from the count), lenient on
 * salary/workstyle/employment (an undeclared candidate passes). The
 * composition therefore reads: the FULL mapped facet set admits the profile ⇔
 * no axis is `"outside"` AND neither occupation nor location is
 * `"not_declared"` (employment's `"not_declared"` lives on the facet-absent
 * side, so it never blocks the admit). `"no_condition"` and
 * `"no_row_for_currency"` (rows exist, none in the posting's currency) cover
 * the remaining no-real-comparison arms, keeping the table honest on the low
 * side without ever calling an unknown a mismatch.
 */

/**
 * The implied office-frequency range for each legacy 3-value `remote` — the
 * exact index range the SQL market statement implies
 * (`REMOTE_IMPLIED_RANGE`, `@matchwire/db` employer-report).
 */
const REMOTE_IMPLIED_RANGE: Record<"full" | "hybrid" | "none", DesiredOfficeFrequency> = {
  full: { min: OFFICE_FREQUENCY_LEVELS[0], max: OFFICE_FREQUENCY_LEVELS[1] },
  hybrid: { min: OFFICE_FREQUENCY_LEVELS[1], max: OFFICE_FREQUENCY_LEVELS[4] },
  none: { min: OFFICE_FREQUENCY_LEVELS[5], max: OFFICE_FREQUENCY_LEVELS[5] },
};

/**
 * The posting's read-through location list expanded into the candidate
 * `desiredLocation` facet's VERBATIM vocabulary (the facet matches exact
 * overlap only — containment is the generator's job, never the facet's):
 * a region entry expands to `[region, itsCountry]` (a JP-13 posting matches
 * both "JP-13" and "JP" preferences), a country entry to
 * `[country, ...its REGION_CATALOG regions]` (a JP-anywhere posting matches
 * any prefecture preference — the code-set's one source, so no containment
 * logic leaks into the facet). Order-preserving, deduped; `[]` for an
 * undisclosed posting (the caller drops the axis). Shared with the SQL twin
 * in `candidateConditionsForPosting` (`@matchwire/db` employer-report).
 */
export function desiredLocationFacetEntries(
  posting: Pick<JobPosting, "jobLocation" | "jobLocations">,
): string[] {
  const expanded = jobLocationsOf(posting).flatMap((entry) =>
    entry.includes("-")
      ? [entry, countryOf(entry)]
      : [entry, ...(REGION_CATALOG[entry] ?? []).map((region) => region.code)],
  );
  return [...new Set(expanded)];
}

/**
 * THE annual-salary axis ruling, extracted so every fit-count writer projects
 * a posting's offer through the SAME conversion the room's comparison table
 * reads: annualized offer range as ONE per-currency row,
 * `[lo, hi] = [(min ?? max), (max ?? min)] × (MONTH → 12)`. HOUR and absent
 * (or bound-less) = `undefined` — the axis is absent (annualizing hourly pay
 * needs a working-hours assumption the product refuses to make).
 */
export function annualSalaryFacetRow(
  base: JobPosting["baseSalary"],
): CandidateSalaryFacetRow | undefined {
  if (base === undefined || base.unit === "HOUR") return undefined;
  const comparable = base.max ?? base.min;
  if (comparable === undefined) return undefined;
  const factor = base.unit === "MONTH" ? 12 : 1;
  const lo = (base.min ?? base.max ?? 0) * factor;
  const hi = (base.max ?? base.min ?? 0) * factor;
  return { currency: base.currency, min: lo, max: hi };
}

/**
 * THE posting → candidate-facet mapping: the posting's explicit
 * axes expressed in the facet vocabulary, mirroring the SQL axis rulings of
 * `candidateConditionsForPosting` (`@matchwire/db` employer-report) except
 * for the asymmetries named below. The room's comparison table reads the
 * posting through it. Axis rulings:
 *
 * - Occupation — by occupation number (`id`). No occupation = axis absent
 *   (the posting states no occupation condition).
 * - Location — the read-through list expanded verbatim
 *   ({@link desiredLocationFacetEntries}: region → `[region, country]`,
 *   country → `[country, ...its catalog regions]`; JP-13 postings match both
 *   "JP-13" and "JP" preferences, JP-anywhere postings match any prefecture
 *   preference). `remote="full"` × disclosed
 *   `applicantLocation.type="anywhere"` frees the whole axis (absent — the
 *   SQL statement drops the axis the same way). The `countries` arm is NOT
 *   expressible in the facet vocabulary and is deliberately not mapped (a
 *   known, documented asymmetry with the market statement). Undisclosed
 *   location (empty read-through list) = axis absent.
 * - Annual salary — annualized offer range as ONE per-currency row:
 *   `[lo, hi] = [(min ?? max), (max ?? min)] × (MONTH → 12)`. HOUR and
 *   absent = axis absent (annualizing hourly pay needs a working-hours
 *   assumption the product refuses to make). A candidate with no row in the
 *   posting's currency passes this facet, and a row passes when its range
 *   overlaps the offer range. The market statement leaves that candidate out
 *   and compares the row's `min` with the upper end alone (a known,
 *   documented asymmetry).
 * - Work style — the actual `officeFrequency` range when present, else the
 *   `remote` 3-value implied range, else axis absent.
 *
 * - Employment type — the declared `employmentType` as a one-element
 *   employment-types facet (the LENIENT family: an undeclared candidate
 *   passes). Absent = axis absent (the posting states no employment
 *   condition).
 *
 * openToWork/mobility deliberately do NOT participate: the mapping measures
 * the posting's explicit axes, never candidate intent. Required skills do
 * not participate either: the comparison table has no skills axis, while the
 * market statement does constrain on them (a known, documented asymmetry).
 */
export function candidateSearchFacetsForPosting(posting: JobPosting): CandidateSearchFacets {
  const facets: CandidateSearchFacets = {};

  if (posting.employmentType !== undefined) facets.employmentTypes = [posting.employmentType];

  const occupationIds = (posting.occupations ?? []).map((occupation) => occupation.id);
  if (occupationIds.length > 0) facets.occupations = occupationIds;

  const anywhere = posting.remote === "full" && posting.applicantLocation?.type === "anywhere";
  const locationEntries = desiredLocationFacetEntries(posting);
  if (!anywhere && locationEntries.length > 0) {
    facets.desiredLocation = locationEntries;
  }

  const officeRange =
    posting.officeFrequency !== undefined
      ? posting.officeFrequency
      : posting.remote !== undefined
        ? REMOTE_IMPLIED_RANGE[posting.remote]
        : undefined;
  if (officeRange !== undefined) facets.officeFrequency = officeRange;

  const salaryRow = annualSalaryFacetRow(posting.baseSalary);
  if (salaryRow !== undefined) facets.desiredSalaries = [salaryRow];

  return facets;
}

/** Occupation verdict: matching is set intersection, so `inside` would mislead. */
export type CandidateOccupationVerdict = "no_condition" | "not_declared" | "match" | "outside";

export type CandidateLocationVerdict = "no_condition" | "not_declared" | "inside" | "outside";

/**
 * Annual-salary verdict — `not_declared` when the candidate has NO resolved
 * desired-salary row at all; `no_row_for_currency` when rows exist but none
 * in the posting's currency (the predicate matches either way: conversion
 * does not exist, so the row states no condition for them).
 */
export type CandidateSalaryVerdict =
  | "no_condition"
  | "not_declared"
  | "no_row_for_currency"
  | "inside"
  | "outside";

/** Work-style (office-frequency) verdict. */
export type CandidateWorkstyleVerdict = "no_condition" | "not_declared" | "inside" | "outside";

/**
 * Employment-type verdict — the ROLE-REVERSED axis: the CANDIDATE is the
 * condition holder (`desiredEmploymentTypes` absent = "not limiting"
 * = `no_condition`) and the POSTING is the attribute declarer
 * (`employmentType` absent = `not_declared` — the declaration whose absence
 * makes the comparison impossible). The words keep their axis-uniform
 * meanings; only which side wears them flips. Matching is set membership, so
 * `match`/`outside` (the occupation wording), never `inside`.
 */
export type CandidateEmploymentVerdict = "no_condition" | "not_declared" | "match" | "outside";

/** The five-axis verdict set of the candidate⇄posting fold (one key per axis). */
export interface CandidatePostingAssessment {
  occupation: CandidateOccupationVerdict;
  location: CandidateLocationVerdict;
  salary: CandidateSalaryVerdict;
  workstyle: CandidateWorkstyleVerdict;
  employment: CandidateEmploymentVerdict;
}

/**
 * THE candidate-room comparison fold: one profile read against one posting,
 * five verdicts. Pure and total. Every real in/out decision is a single-axis
 * {@link matchesCandidateSearchFacets} call over the
 * {@link candidateSearchFacetsForPosting} mapping — an axis verdict can never
 * disagree with the internal predicate that drives the same posting's
 * job-brief fit count; the no-comparison arms are labeled honestly instead of `inside`
 * or `outside`:
 *
 * - posting side absent (per mapping) → `"no_condition"` on that axis —
 *   except employment, whose roles are REVERSED: there the posting is the
 *   declarer, so its absent `employmentType` is `"not_declared"`;
 * - posting side present but the candidate declared nothing on the axis →
 *   `"not_declared"`, uniformly — no desired occupation (absent or
 *   empty), no desired locations, no resolved
 *   desired-salary row at all, no `desiredOfficeFrequency`. An unknown is
 *   never displayed as a mismatch. On employment the same candidate
 *   silence is `"no_condition"` instead (absent `desiredEmploymentTypes`
 *   = "not limiting" — a held-back condition does not exist);
 * - rows declared but none in the posting's currency →
 *   `"no_row_for_currency"` (the predicate matches; conversion does not
 *   exist).
 *
 * The DISPLAY fold is uniform; the internal facet predicate is not:
 * occupation/location stay fail-closed (an undeclared candidate is excluded
 * from the count) while salary/workstyle/employment stay lenient (an
 * undeclared candidate passes). `"outside"` therefore always means a REAL
 * declared mismatch, and the predicate correspondence per axis is:
 * excluded-by-facet ⇔ `"outside"`, plus `"not_declared"` on the two
 * fail-closed axes.
 */
export function assessCandidateAgainstPosting(
  profile: CandidateProfile,
  posting: JobPosting,
): CandidatePostingAssessment {
  const facets = candidateSearchFacetsForPosting(posting);

  const hasDeclaredOccupations = (profile.desiredOccupations ?? []).length > 0;
  const occupation: CandidateOccupationVerdict =
    facets.occupations === undefined
      ? "no_condition"
      : !hasDeclaredOccupations
        ? "not_declared"
        : matchesCandidateSearchFacets(profile, { occupations: facets.occupations })
          ? "match"
          : "outside";

  const hasDeclaredLocations =
    profile.desiredLocations !== undefined && profile.desiredLocations.length > 0;
  const location: CandidateLocationVerdict =
    facets.desiredLocation === undefined
      ? "no_condition"
      : !hasDeclaredLocations
        ? "not_declared"
        : matchesCandidateSearchFacets(profile, { desiredLocation: facets.desiredLocation })
          ? "inside"
          : "outside";

  let salary: CandidateSalaryVerdict;
  if (facets.desiredSalaries === undefined) {
    salary = "no_condition";
  } else {
    const rows = resolveDesiredSalaryRows(profile);
    const hasRow = facets.desiredSalaries.every((facetRow) =>
      rows.some((row) => row.currency === facetRow.currency),
    );
    salary =
      rows.length === 0
        ? "not_declared"
        : !hasRow
          ? "no_row_for_currency"
          : matchesCandidateSearchFacets(profile, { desiredSalaries: facets.desiredSalaries })
            ? "inside"
            : "outside";
  }

  const workstyle: CandidateWorkstyleVerdict =
    facets.officeFrequency === undefined
      ? "no_condition"
      : profile.desiredOfficeFrequency === undefined
        ? "not_declared"
        : matchesCandidateSearchFacets(profile, { officeFrequency: facets.officeFrequency })
          ? "inside"
          : "outside";

  // The posting declares the facet and the candidate sets the constraint. A missing
  // preference imposes no limit. An invalid empty array must never be treated as an
  // omitted preference.
  const employment: CandidateEmploymentVerdict =
    facets.employmentTypes === undefined
      ? "not_declared"
      : profile.desiredEmploymentTypes === undefined
        ? "no_condition"
        : matchesCandidateSearchFacets(profile, { employmentTypes: facets.employmentTypes })
          ? "match"
          : "outside";

  return { occupation, location, salary, workstyle, employment };
}

/** The one-word summary vocabulary the five-axis assessment folds into. */
export const ASSESSMENT_READINGS = ["positive", "even", "weak"] as const;

/** One summary word — the whole-assessment reading a display line ends on. */
export type AssessmentReading = (typeof ASSESSMENT_READINGS)[number];

/**
 * Summarize one {@link CandidatePostingAssessment} in a single word.
 * Pure and total, first matching rule wins:
 *
 * - any axis `"outside"` → `"weak"` — and ONLY then: `"weak"` ⇔ ∃`"outside"`,
 *   so no unknown (`"not_declared"` / `"no_row_for_currency"`) can ever read
 *   as a mismatch (an unconfirmed axis is an open question, not a
 *   strike);
 * - otherwise any `"not_declared"` (one side said nothing — the candidate on
 *   four axes, the POSTING on the role-reversed employment axis) or
 *   `"no_row_for_currency"` (comparison impossible), or ALL five axes
 *   `"no_condition"` (nothing was compared) → `"even"`;
 * - otherwise → `"positive"` (no axis outside, nothing unconfirmed, at least
 *   one real match/inside comparison).
 *
 * `"no_condition"` on SOME axes stays `"positive"`-compatible: an absent
 * condition is an unbreakable, vacuous fit — not an open question. Only
 * unknowns and the all-vacuous case fall to `"even"`.
 */
export function assessmentReading(assessment: CandidatePostingAssessment): AssessmentReading {
  const verdicts = [
    assessment.occupation,
    assessment.location,
    assessment.salary,
    assessment.workstyle,
    assessment.employment,
  ];
  if (verdicts.some((verdict) => verdict === "outside")) return "weak";
  if (
    verdicts.some((verdict) => verdict === "not_declared") ||
    assessment.salary === "no_row_for_currency"
  )
    return "even";
  if (verdicts.every((verdict) => verdict === "no_condition")) return "even";
  return "positive";
}
