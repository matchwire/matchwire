import { z } from "zod";
import { writtenBy } from "./text-author";
// Type-only import: candidate.ts value-imports this module's schema, so a
// value import here would create a runtime cycle — the type erases instead
// (the office-frequency.ts posture).
import type { CandidateProfile } from "./candidate";
import { CURRENCY_OF_COUNTRY, salaryStepOf } from "./currency-of-country";

/**
 * Per-currency minimum desired-salary rows (research 16 §6).
 *
 * A desired salary is a LOWER BOUND PER CURRENCY of the desired work locations, and matching is strict against
 * the posting's own currency only. Conversion (rates, PPP, reference displays) does not exist anywhere in the
 * product. A posting in a currency with no row = no salary condition (within the frame).
 *
 * This module owns the ROW MANAGEMENT pure functions only — derivation from locations, the one read seam,
 * on-demand suggestion. The posting↔row comparison itself lives in the SQL predicate `jobWithinDesiredSalaries`
 * (`packages/db/src/job-frame.ts`), with exactly ONE audited TS mirror: `salaryWithinFacet` (`./job-search.ts`,
 * the /search facet arm). The predicate-alignment db-int tests pin SQL ≡ TS on every fixture, so the mirror
 * cannot drift silently; never add a THIRD implementation.
 */

const ISO_4217_PATTERN = /^[A-Z]{3}$/;

/**
 * One desired-salary row. `min` is REQUIRED — an unset row is UI state, not
 * a stored value (the row is born only when the candidate confirms a lower
 * bound). `max` is display/negotiation material to the posting↔row match,
 * which never reads it; the shared internal candidate facet fold DOES read it
 * as the row's upper bound (`desiredSalariesWithinFacetRow`). `currency`
 * has deliberately NO default: every row
 * names its currency explicitly.
 */
export const desiredSalaryRowSchema = z
  .strictObject({
    currency: writtenBy("matchwire", z.string().regex(ISO_4217_PATTERN)).describe(
      "ISO 4217 currency code (exactly three uppercase letters). Required — no default.",
    ),
    min: z
      .number()
      .int()
      .nonnegative()
      .describe("Required minimum annual salary, a nonnegative integer in currency units."),
    max: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "Optional annual maximum, at least the minimum if supplied. This does not affect matching against postings.",
      ),
    unit: z.literal("YEAR").default("YEAR").describe("Salary period. Always YEAR."),
  })
  .refine((row) => row.max === undefined || row.min <= row.max, {
    message: "min must be <= max",
    path: ["min"],
  })
  .describe(
    "Annual minimum in one currency. Only postings in that currency are compared. No conversion is made.",
  );

export type DesiredSalaryRow = z.infer<typeof desiredSalaryRowSchema>;

const rowCurrenciesAreUnique = (rows: readonly { currency: string }[]) =>
  new Set(rows.map((row) => row.currency)).size === rows.length;

/**
 * The `desiredSalaries` list: at most one row per currency. An EMPTY array
 * means "no salary condition" — a stored spelling of its own (deleting every
 * row must not resurrect a hidden condition, 16§6-4; the
 * `desiredOccupations` empty-array posture).
 */
export const desiredSalariesSchema = z
  .array(desiredSalaryRowSchema)
  .refine(rowCurrenciesAreUnique, { message: "Row currencies must be unique" })
  .describe(
    "Desired annual minimums, one per currency. An empty list places no salary restriction.",
  );

/**
 * WRITE variant of {@link desiredSalariesSchema}: new rows in a compiled
 * currency must sit on that currency's 0-anchored step grid
 * (`SALARY_STEP_OF_CURRENCY`), `min` and the optional `max` both. Uncompiled
 * currencies stay free non-negative integers (no curated scale = no grid).
 *
 * The grid lives ONLY on the write doors — the web `save-conditions` action,
 * MCP `save_conditions`, and the `update_candidate_profile` sections field —
 * never on {@link desiredSalariesSchema} itself or on the DB choke's
 * whole-document re-parse. Reads must keep accepting stored rows written
 * before the grid existed (MCP free integers, the 3.0.0 migration's MONTH×12
 * fold of the retired single range), and
 * an unrelated sections write must not be blocked by such a stored row — the
 * grid stops NEW values at the doors they enter through.
 *
 * A per-field `.multipleOf()` cannot express this (the step depends on the
 * sibling `currency`), so the grid is a row-array superRefine issuing typed
 * errors at `[index, "min"]` / `[index, "max"]`.
 */
export const desiredSalariesWriteSchema = desiredSalariesSchema
  .superRefine((rows, context) => {
    rows.forEach((row, index) => {
      const step = salaryStepOf(row.currency)?.step;
      if (step === undefined) return;
      if (row.min % step !== 0) {
        context.addIssue({
          code: "custom",
          path: [index, "min"],
          message: `min must be a multiple of ${step} for ${row.currency}`,
        });
      }
      if (row.max !== undefined && row.max % step !== 0) {
        context.addIssue({
          code: "custom",
          path: [index, "max"],
          message: `max must be a multiple of ${step} for ${row.currency}`,
        });
      }
    });
  })
  .describe(
    'Desired salaries: per-currency annual lower-bound rows, one row per currency. For compiled currencies, min (and max when present) must be a multiple of the currency step. An EMPTY array means "no salary condition".',
  );

/**
 * Use this function for every read of the desired salary (16§6-1).
 * It returns a fresh array of rows, or `[]` when `desiredSalaries` is absent.
 */
export function resolveDesiredSalaryRows(
  profile: Pick<CandidateProfile, "desiredSalaries">,
): DesiredSalaryRow[] {
  return [...(profile.desiredSalaries ?? [])];
}

/** The country component of a location entry — `"JP-13"` → `"JP"`, `"US"` → `"US"`. */
export const countryOf = (entry: string): string => entry.slice(0, 2);

/**
 * The currency set a desired-location list derives (16§6-4): country codes
 * and the country prefix of region codes, through
 * {@link CURRENCY_OF_COUNTRY}, deduplicated in first-appearance order. A
 * country absent from the table contributes nothing (no expressible
 * currency = no row).
 */
export function currenciesOfLocations(locations: readonly string[]): string[] {
  const currencies: string[] = [];
  for (const entry of locations) {
    const currency = CURRENCY_OF_COUNTRY[countryOf(entry)];
    if (currency !== undefined && !currencies.includes(currency)) currencies.push(currency);
  }
  return currencies;
}

/**
 * Row pruning after a desired-locations edit (16§6-4, the mock's
 * `pruneSalaries` semantics WITHOUT a persisted `onDemand` flag): a row
 * whose currency was derived from the PREVIOUS locations but is no longer
 * derived from the NEXT ones is removed, VALUE AND ALL — no hidden condition
 * survives the locations that justified it. A row whose currency was never
 * location-derived (= an on-demand row the candidate confirmed) is kept:
 * rows never appear or vanish with market movement (16§6-5); retiring one is
 * the candidate's own edit.
 */
export function salaryRowsAfterLocationChange(
  rows: readonly DesiredSalaryRow[],
  previousLocations: readonly string[],
  nextLocations: readonly string[],
): DesiredSalaryRow[] {
  const previous = new Set(currenciesOfLocations(previousLocations));
  const next = new Set(currenciesOfLocations(nextLocations));
  return rows.filter((row) => !(previous.has(row.currency) && !next.has(row.currency)));
}

/**
 * The document-level face of {@link salaryRowsAfterLocationChange} for the
 * section-merge choke: given the locations the document carried
 * BEFORE the merge and the merged document, prunes `desiredSalaries` by the
 * same rule against the merged `desiredLocations`. The rows pruned are the
 * MERGED rows — a caller that echoes the stored rows in the same call as the
 * narrowing (the MCP `save_conditions` shape) is pruned exactly like one that
 * omits them, and a row the caller wants to keep as an on-demand row in a
 * currency the removed locations derived goes in the NEXT call, after the
 * locations are stored. Absent `previous` locations derive nothing, so nothing
 * falls; absent `desiredSalaries` stays absent; and a document whose rows
 * survive untouched (locations unchanged, widened, reordered, or every row
 * on-demand) returns the SAME object (identity — the `normalizePeriods`
 * posture). Pure and total; the caller sees no mutation.
 */
export function pruneSalaryRowsAfterLocationChange<
  T extends Pick<CandidateProfile, "desiredLocations" | "desiredSalaries">,
>(previousLocations: readonly string[], profile: T): T {
  const rows = profile.desiredSalaries;
  if (rows === undefined) return profile;
  const kept = salaryRowsAfterLocationChange(
    rows,
    previousLocations,
    profile.desiredLocations ?? [],
  );
  return kept.length === rows.length ? profile : { ...profile, desiredSalaries: kept };
}

/**
 * The per-currency frame-count breakdown the count choke point
 * returns — the seam type only; aggregation lives in the DB choke point.
 */
export const salaryCurrencyBreakdownSchema = z
  .array(
    z.strictObject({
      currency: writtenBy("matchwire", z.string().regex(ISO_4217_PATTERN)).describe(
        "ISO 4217 currency code of the postings counted.",
      ),
      count: z
        .number()
        .int()
        .nonnegative()
        .describe("How many in-frame postings carry this currency."),
    }),
  )
  .describe("Per-currency breakdown of the in-frame posting count (the count choke point's seam).");

export type SalaryCurrencyBreakdown = z.infer<typeof salaryCurrencyBreakdownSchema>;

/**
 * On-demand row suggestion (16§6-5): of the breakdown's currencies, those
 * with `count > 0` that are neither location-derived nor already a row.
 * Suggestion is DISPLAY ONLY — a row is born only when the candidate
 * confirms a lower bound; nothing here mutates state. Order follows the
 * breakdown as given (no count-descending assumption). Locations are an
 * input because each derived currency without a row already appears as an
 * unset row. Suggesting it again would show the same currency twice.
 */
export function suggestOnDemandCurrencies(
  locations: readonly string[],
  rows: readonly DesiredSalaryRow[],
  breakdown: SalaryCurrencyBreakdown,
): SalaryCurrencyBreakdown {
  const covered = new Set([
    ...currenciesOfLocations(locations),
    ...rows.map((row) => row.currency),
  ]);
  return breakdown.filter((entry) => entry.count > 0 && !covered.has(entry.currency));
}
