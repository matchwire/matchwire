import {
  COUNTRY_CODES,
  type DesiredOfficeFrequency,
  officeFrequencyIndex,
  type OfficeFrequencyLevel,
  REGION_CATALOG,
  salaryStepOf,
} from "@matchwire/schema";

/**
 * The normalization core behind the natural-language query-interpretation
 * seam (`interpretSearchQuery`, the candidate's job search). Amounts, place
 * codes, and office phrases are canonicalized exactly once here.
 */

/**
 * Interactive surface timeout. The former 5s budget aborted otherwise valid
 * requests at the boundary in live traffic (5,131ms and 5,060ms end-to-end),
 * while the same query completed normally immediately afterwards. Ten seconds
 * keeps the interaction bounded without turning ordinary provider jitter into
 * a silent keyword fallback.
 */
export const INTERPRET_QUERY_TIMEOUT_MS = 10_000;

/**
 * Per-term cap on the vocabulary expansion. A generic term such as
 * "エンジニア" (engineer) matches many occupations. The ranked matches form an
 * OR set of URIs instead of one arbitrary winner, bounded here (extraction
 * allows at most 5 terms, so the worst case is 25 URIs — each removable
 * individually on the band).
 */
export const OCCUPATION_TERM_RESOLUTION_LIMIT = 5;

/**
 * Resolve one surface occupation term to its canonical vocabulary matches,
 * best first (the meaning-based `searchOccupationsSemantic` choke, wired by
 * the web tier: an exact display-name match pinned first, then the nearest
 * by meaning). Each match is the occupation's number and its display name in
 * `locale`. An empty list means the vocabulary has no fit — the term then
 * returns to the residual keyword.
 */
export type ResolveOccupationsFn = (
  term: string,
  locale: string,
) => Promise<{ id: string; name: string }[]>;

/**
 * Per-field cap on the skill words the extraction may carry: one field for
 * words a marker phrase names as a skill (fires on its own) and one for bare
 * vocabulary words (read only inside a sentence another family fired), so
 * the worst case is 10 skill chips — each removable individually on the band.
 */
export const SKILL_TERM_EXTRACTION_LIMIT = 5;

/**
 * Resolve surface skill words against the public-job vocabulary by
 * normalized-exact match (ADR-0242): of the input words, only those some
 * published job that recruits lists come back, in input order, each with the
 * vocabulary's own spelling (`display`, the first spelling a posting listed).
 * A word missing from the answer has no fit — it returns to the residual
 * keyword. One call per batch (the web tier wires `lookupJobSkillTermDisplays`).
 */
export type ResolveSkillTermsFn = (
  terms: readonly string[],
) => Promise<{ term: string; display: string }[]>;

/**
 * Normalize one salary bound DOWN to the currency's band step and clamp it into the band range. The condition
 * may express only what the band select can represent, keeping display, count, and edit behavior aligned.
 * Flooring is the honest direction for BOTH bound kinds: a floor never claims more than was asked, and a
 * ceiling never widens past what was said. Returns `undefined` for
 * an uncurated currency, a non-finite amount, or an amount below the band floor (no step value is both ≤ the
 * input and in range). Invariants (the property test): the result is on the step grid, within `[min, max]`, and
 * never above the input.
 */
export function normalizeSalaryFloor(currency: string, amount: number): number | undefined {
  const band = salaryStepOf(currency);
  if (band === undefined || !Number.isFinite(amount)) return undefined;
  if (amount < band.min) return undefined;
  if (amount >= band.max) return band.max;
  const gridSteps = Math.floor((amount - band.min) / band.step);
  return band.min + gridSteps * band.step;
}

const COUNTRY_SET = new Set(COUNTRY_CODES);
const REGION_TO_COUNTRY = new Map<string, string>();
for (const [country, regions] of Object.entries(REGION_CATALOG)) {
  for (const region of regions) REGION_TO_COUNTRY.set(region.code, country);
}

/**
 * Catalog-validate location codes fail-closed: codes outside
 * `COUNTRY_CODES` / `REGION_CATALOG` are silently dropped, a whole country
 * absorbs its own region entries, duplicates collapse (order kept).
 */
export function normalizeLocationCodes(codes: readonly string[]): string[] {
  const countries = new Set(codes.filter((code) => COUNTRY_SET.has(code)));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const code of codes) {
    const isCountry = COUNTRY_SET.has(code);
    const regionCountry = REGION_TO_COUNTRY.get(code);
    if (!isCountry && regionCountry === undefined) continue; // Codes outside the catalog fail closed.
    if (regionCountry !== undefined && countries.has(regionCountry)) continue; // A country subsumes its regions.
    if (seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

/** `[a]` → exactly a; `[a,b]` → inclusive range with min≦max enforced by sort. */
export function normalizeOfficeLevels(
  levels: readonly OfficeFrequencyLevel[],
): DesiredOfficeFrequency | undefined {
  if (levels.length === 0) return undefined;
  const sorted = [...levels].sort((a, b) => officeFrequencyIndex(a) - officeFrequencyIndex(b));
  const min = sorted[0] as OfficeFrequencyLevel;
  const max = sorted[sorted.length - 1] as OfficeFrequencyLevel;
  return { min, max };
}
