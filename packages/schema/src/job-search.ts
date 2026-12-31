import { z } from "zod";
import { writtenBy } from "./text-author";
import { normalizeSkillTerm } from "./candidate-facets";
import { locationPreferenceSchema } from "./location";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";
import {
  employmentTypeSchema,
  type JobPosting,
  jobLocationsOf,
  jobPostingSchema,
  listedSkillNames,
  type RemoteWork,
  remoteWorkSchema,
} from "./job";
import { countryOf } from "./salary-rows";

/**
 * Candidate job-search contracts (ADR-0065): the facet filter and the job-level hit shape `searchJobsForViewer`
 * (`@matchwire/rag`) returns and every discovery boundary (web `/search` and the paired MCP tools) exposes.
 * Defined once here so the boundaries can never drift; the facet semantics live next to the schema as the pure
 * fold {@link matchesJobSearchFacets} (the `resolveInterestState` posture — one place computes, writers
 * consume).
 *
 * The salary and location arms are audited TS MIRRORS of the job-frame SQL predicates
 * `jobWithinDesiredSalaries` / `jobWithinDesiredLocations` (`packages/db/src/job-frame.ts`) — the same
 * inclusion polarity (undisclosed = within) and the same remote reach, so the /search count cannot contradict
 * the conditions surface. The `occupations` and `officeModes` axes likewise mirror
 * `jobWithinDesiredOccupations` / `jobWithinOfficeModes`, making every frame axis expressible as a facet. The
 * location facet takes country (ISO 3166-1) entries alongside regions — mirroring the SQL country-prefix arm —
 * and `minBaseSalaries` carries the frame's per-currency rows (conjunction, like `jobWithinDesiredSalaries`),
 * so an effective frame with country locations or multi-currency salary rows projects onto the facets without
 * loss. The predicate-alignment db-int tests (`packages/db/src/predicate-alignment.integration.test.ts`) pin
 * SQL ≡ TS on every fixture.
 */

const ISO_4217_PATTERN = /^[A-Z]{3}$/;

/** One per-currency annual lower bound — shared by both salary facet spellings. */
const minBaseSalaryEntrySchema = z.strictObject({
  currency: writtenBy("matchwire", z.string().regex(ISO_4217_PATTERN)).describe(
    "ISO 4217 currency code (exactly three uppercase letters) of the lower bound.",
  ),
  min: z
    .number()
    .int()
    .nonnegative()
    .describe("Desired ANNUAL lower bound as a non-negative integer in `currency`."),
});

/**
 * Facet filter over published postings. Semantics per facet:
 *
 * - `employmentType`: the posting's field must be present and be one of the values (present-and-matches;
 *   mirrors `jobWithinEmploymentTypes`).
 * - `jobLocation`: the posting's read-through location list (`jobLocationsOf`) overlaps the entries —
 *   any pair equal, or either side's country containing the other's region by prefix (mirroring
 *   `jobWithinDesiredLocations`' region + country arms) — OR the posting is full remote and reachable from a
 *   listed entry's country (the remote arm).
 * - `minBaseSalary`: annual lower bound in a NAMED currency, compared strictly within that currency (mirrors
 *   `jobWithinDesiredSalaries`): postings with undisclosed, hourly, or other-currency pay are INCLUDED.
 * - `minBaseSalaries`: the per-currency ROW list; every row must be satisfied (conjunction,
 *   `jobWithinDesiredSalaries`' semantics); each row follows the `minBaseSalary` table. Conjoins with
 *   `minBaseSalary` when both are set.
 * - `occupations`: occupation numbers (ids) (mirrors `jobWithinDesiredOccupations`): a posting stays only
 *   when one of its occupation entries carries a facet id. Unclassified postings (`occupations` absent) are
 *   EXCLUDED — honest on the LOW side, the OPPOSITE polarity of the salary facet's "no comparable value =
 *   included".
 * - `officeModes`: accepted office-frequency modes (mirrors `jobWithinOfficeModes`): the posting's `remote` must
 *   be one of the modes, but an ABSENT `remote` (undisclosed) is ALWAYS allowed — the axis states no condition
 *   for it.
 * - `skills`: the search band's only skills condition (ADR-0242; mirrors `jobWithinSkills`): the posting must
 *   LIST every named skill — in `skills` or in `skillRequirements` (required and preferred alike) — by
 *   normalized-exact match (`normalizeSkillTerm` on both sides; never a substring, so "Go" is not "Google").
 *   A posting listing no skills is EXCLUDED, the occupation facet's low-side polarity. Never a frame arm, never
 *   saved.
 *
 * An absent facet is no constraint. See {@link matchesJobSearchFacets}.
 */

/**
 * The skills condition's entry list, shared by the facet and the frame-list input (`jobFrameListInputSchema`)
 * so the two boundaries carry one shape: verbatim skill names (the chip's words), whitespace-trimmed and
 * non-empty like the other facets' entries (a blank term is a caller bug, refused here — never a silent
 * match-nothing), at most `STRING_SHORT_MAX_LENGTH` each, at least one. Normalization happens in the
 * predicate, not at this boundary, so the agent's spelling reaches the log as typed.
 */
export const jobSkillsFacetSchema = z
  .array(z.string().trim().min(1).max(STRING_SHORT_MAX_LENGTH))
  .min(1)
  .describe(
    "Skills facet (ALL-OF): the posting must list EVERY named skill — in its flat `skills` list or " +
      "in `skillRequirements`, required and preferred alike — by normalized-exact match (width, " +
      'case, whitespace and katakana/hiragana folded; never a substring, so "Go" does not match ' +
      '"Google"). Postings that list no skills are EXCLUDED — honest on the LOW side, like the ' +
      "occupation facet. A search-band condition only: never a frame arm, never saved.",
  );

export const jobSearchFacetsSchema = z
  .strictObject({
    employmentType: z
      .array(employmentTypeSchema)
      .min(1)
      .optional()
      .describe("Employment-type facet: the posting's employmentType must be one of these."),
    jobLocation: z
      .array(locationPreferenceSchema)
      .min(1)
      .optional()
      .describe(
        "Match any listed country (e.g. JP) or region (e.g. JP-13) against jobLocations, or jobLocation if the list is absent. A country includes its regions in either direction. A fully remote job also qualifies if it explicitly accepts applicants from a listed country or the country of a listed region.",
      ),
    minBaseSalary: minBaseSalaryEntrySchema
      .optional()
      .describe(
        "Salary lower-bound facet (annual, per-currency): postings in `currency` must reach `min` " +
          "annualized (MONTH ranges ×12; the posting's max, falling back to min). Postings " +
          "with undisclosed pay, hourly pay, or pay in ANOTHER currency are INCLUDED — the " +
          "facet states no condition for them (never converted, never compared across " +
          "currencies).",
      ),
    minBaseSalaries: z
      .array(minBaseSalaryEntrySchema)
      .min(1)
      .refine((rows) => new Set(rows.map((row) => row.currency)).size === rows.length, {
        message: "Row currencies must be unique",
      })
      .optional()
      .describe(
        "Annual minimum salaries, one per currency. Compare amounts in the same currency only.",
      ),
    occupations: z
      .array(z.uuid())
      .min(1)
      .optional()
      .describe(
        "Occupations facet: occupation numbers. A posting stays only when one of its occupation " +
          "entries carries a listed id. Unclassified postings (`occupations` absent) are EXCLUDED " +
          "when this facet is set — honest on the LOW side, the OPPOSITE polarity of the salary " +
          'facet\'s "no comparable value = included".',
      ),
    officeModes: z
      .array(remoteWorkSchema)
      .min(1)
      .optional()
      .describe(
        'Office-frequency facet: accepted remote-work modes ("none" | "hybrid" | "full", the shared ' +
          "remote-work vocabulary). The posting's `remote` must be one of these — but a posting " +
          "whose `remote` is ABSENT (undisclosed) is ALWAYS allowed; the axis states no condition " +
          "for it.",
      ),
    skills: jobSkillsFacetSchema.optional(),
  })
  .describe(
    "Job-search facet filter. Absent facets impose no constraint; the salary, location, " +
      "occupation, and office-mode facets share the conditions surface's frame semantics " +
      "(undisclosed salary = included, full-remote reach counts as the region, unclassified " +
      "occupations = excluded, undisclosed remote = included); the skills facet is the search " +
      "band's own all-of condition (postings listing no skills = excluded).",
  );

export type JobSearchFacets = z.infer<typeof jobSearchFacetsSchema>;

/**
 * One job-level free-word search hit: the published posting, its best-chunk
 * score, and that chunk's text as deterministic evidence (the ADR-0072
 * rationale posture — evidence is a pure function of retrieval, no model in
 * the loop).
 */
export const jobSearchHitSchema = z
  .strictObject({
    jobId: z.uuid().describe("Job ID for reading the matched posting."),
    job: jobPostingSchema.describe("The canonical published posting."),
    score: z
      .number()
      .gt(0)
      .max(1)
      .describe(
        "Ranking score in (0, 1]: dense hits carry the best-chunk cosine similarity, " +
          "company-name hits carry 1.",
      ),
    snippet: writtenBy("company", z.string().min(1)).describe(
      "Deterministic retrieval evidence: the strongest-matching chunk's text for a dense hit, " +
        "the company name that matched for a company-name hit.",
    ),
    matchedName: writtenBy("company", z.string().min(1).max(STRING_SHORT_MAX_LENGTH))
      .optional()
      .describe(
        "Present only when the hit was reached through the company's DECLARED known name " +
          "(never its official name): that name, for a quiet attribution beside the official " +
          "name, which stays primary.",
      ),
  })
  .describe(
    "One job-level free-word search hit: a company-name hit (the whole query IS the company's " +
      "official or declared name, spelling and legal-form variance only — never a word merely " +
      "contained in a name — first, newest first) or a dense hit over published-posting chunks.",
  );

/** One job-level free-word search hit. */
export type JobSearchHit = z.infer<typeof jobSearchHitSchema>;

/**
 * "Does the posting's pay reach the facet's annual lower bound?" — the ONE
 * audited TS mirror of the SQL matching table in
 * `jobWithinDesiredSalaries` (`packages/db/src/job-frame.ts`):
 *
 * | posting side                                    | verdict                       |
 * | ----------------------------------------------- | ----------------------------- |
 * | `baseSalary` absent (undisclosed), or min+max absent | within — no comparable value  |
 * | `baseSalary.unit = 'HOUR'`                      | within — never annualized     |
 * | `baseSalary.currency ≠ facet.currency`          | within — no condition for it  |
 * | same currency, unit `YEAR`                      | `(max ?? min) >= facet.min`   |
 * | same currency, unit `MONTH`                     | `(max ?? min) × 12 >= facet.min` |
 *
 * Pure and total. Never write a second mirror — the fold and the
 * predicate-alignment db-int tests both read THIS function, and those tests
 * pin SQL ≡ TS row by row.
 */
export function salaryWithinFacet(
  baseSalary: JobPosting["baseSalary"],
  facet: { currency: string; min: number },
): boolean {
  if (baseSalary === undefined) return true;
  const ceiling = baseSalary.max ?? baseSalary.min;
  if (ceiling === undefined) return true;
  if (baseSalary.unit === "HOUR") return true;
  if (baseSalary.currency !== facet.currency) return true;
  const annual = baseSalary.unit === "MONTH" ? ceiling * 12 : ceiling;
  return annual >= facet.min;
}

/**
 * The on-site arm of the location facet — the TS mirror of
 * `jobWithinDesiredLocations`' arms (a): the posting's read-through location
 * list (`jobLocationsOf`) against the facet entries, list∩list. An entry
 * PAIR overlaps when the codes are equal, or when one side is a country code
 * containing the other side's region by prefix (`JP` ⊇ `JP-13`, in BOTH
 * directions — a whole-country posting is visible to a candidate desiring
 * any region of that country, and a desired country covers any of its
 * regions). The lists overlap when ANY pair does. An empty posting list
 * (undisclosed) never matches on-site (the remote arm is
 * {@link remoteWithinRegions}).
 */
export function onSiteWithinLocations(
  jobLocations: readonly string[],
  entries: readonly string[],
): boolean {
  return jobLocations.some((location) =>
    entries.some((entry) => locationEntriesOverlap(location, entry)),
  );
}

/** Symmetric single-pair overlap: equal, or either side's country contains the other's region. */
function locationEntriesOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (!a.includes("-")) return b.startsWith(`${a}-`);
  if (!b.includes("-")) return a.startsWith(`${b}-`);
  return false;
}

/**
 * The location arm's remote reach — the TS mirror of `jobWithinDesiredLocations`' arm (b): `remote = 'full'`
 * AND `applicantLocation` intersects the facet regions' country set (`anywhere` always intersects; `countries`
 * by any-overlap). An ABSENT `applicantLocation` never qualifies (fail-closed — undisclosed is never
 * `anywhere`).
 *
 * Exported for the comparison-table fold (`assessJobAgainstFrame`). The entries may be REGION ("JP-13") or COUNTRY
 * ("JP") codes: `countryOf` reduces both to their country component, exactly as the SQL predicate's country-set
 * arm does.
 */
export function remoteWithinRegions(posting: JobPosting, regions: readonly string[]): boolean {
  if (posting.remote !== "full") return false;
  const applicant = posting.applicantLocation;
  if (applicant === undefined) return false;
  if (applicant.type === "anywhere") return true;
  const countries = new Set(regions.map(countryOf));
  return applicant.countries.some((country) => countries.has(country));
}

/**
 * "Does the posting's occupation list intersect the facet's occupation numbers?"
 * — the ONE audited TS mirror of `jobWithinDesiredOccupations`
 * (`packages/db/src/job-frame.ts`):
 *
 * | posting side                                     | verdict |
 * | ------------------------------------------------ | ------- |
 * | an entry's `id` matches a facet id               | within  |
 * | `occupations` absent (unclassified)              | OUT — conservative; the OPPOSITE polarity of salary's "no comparable value = included" |
 * | entries, none matching                           | OUT     |
 *
 * Pure and total. Never write a second mirror — the fold and the
 * predicate-alignment db-int tests both read THIS function.
 */
export function occupationsWithinFacet(
  occupations: JobPosting["occupations"],
  ids: readonly string[],
): boolean {
  if (occupations === undefined) return false;
  const facetIds = new Set(ids);
  return occupations.some((entry) => facetIds.has(entry.id));
}

/**
 * "Is the posting's remote mode one the facet accepts?" — the ONE audited TS mirror of `jobWithinOfficeModes`
 * (`packages/db/src/job-frame.ts`): `remote` ABSENT (undisclosed) is ALWAYS within — the axis carries no
 * constraint for it (the mode mapping's absent = match row, E12); otherwise the mode must be one of the
 * accepted values.
 *
 * Pure and total. Never write a second mirror — the fold and the predicate-alignment db-int tests both read
 * THIS function.
 */
export function remoteWithinOfficeModes(
  remote: JobPosting["remote"],
  modes: readonly RemoteWork[],
): boolean {
  if (remote === undefined) return true;
  return modes.includes(remote);
}

/**
 * "Does the posting list EVERY skill the facet names?" — the ONE audited TS mirror of `jobWithinSkills`
 * (`packages/db/src/job-frame.ts`, `mw_normalized_job_skill_names(posting) @> <folded terms>`):
 *
 * | posting side                                                        | verdict |
 * | ------------------------------------------------------------------- | ------- |
 * | every facet term is in the posting's folded listed-name set          | within  |
 * | some facet term is missing (ALL-OF; "Go" never matches "Google")     | OUT     |
 * | `skills` and `skillRequirements` both absent (lists nothing)         | OUT — the occupation facet's low-side polarity |
 *
 * Both sides fold through {@link normalizeSkillTerm} (the SQL side through its twin
 * `mw_normalize_skill_term`), the posting's names through {@link listedSkillNames} (required and preferred
 * alike). Pure and total. Never write a second mirror — the fold and the predicate-alignment db-int tests
 * both read THIS function.
 */
export function jobSkillsWithinFacet(
  posting: Pick<JobPosting, "skills" | "skillRequirements">,
  skills: readonly string[],
): boolean {
  const listed = new Set(listedSkillNames(posting).map(normalizeSkillTerm));
  return skills.every((term) => listed.has(normalizeSkillTerm(term)));
}

/**
 * THE facet semantics: pure and total — the ranked
 * search that the web and the MCP tools share (`searchJobsForViewer`,
 * `@matchwire/rag`) filters through this one fold,
 * so the logged set can never disagree with the rendered set over facet
 * meaning. The salary arms delegate to {@link salaryWithinFacet} (the plural
 * `minBaseSalaries` rows conjoin) and the location arm mirrors
 * `jobWithinDesiredLocations` (region/country on-site match via
 * {@link onSiteWithinLocations} OR remote reach); the occupation and
 * office-mode arms delegate to
 * {@link occupationsWithinFacet} / {@link remoteWithinOfficeModes}, the
 * mirrors of `jobWithinDesiredOccupations` / `jobWithinOfficeModes`, and the
 * skills arm to {@link jobSkillsWithinFacet}, the mirror of `jobWithinSkills`.
 * `employmentType` is present-and-matches, the mirror of
 * `jobWithinEmploymentTypes`. The predicate-alignment db-int tests pin
 * SQL ≡ TS on every arm.
 */
export function matchesJobSearchFacets(posting: JobPosting, facets: JobSearchFacets): boolean {
  if (
    facets.employmentType !== undefined &&
    (posting.employmentType === undefined ||
      !facets.employmentType.includes(posting.employmentType))
  )
    return false;
  if (facets.jobLocation !== undefined) {
    const onSite = onSiteWithinLocations(jobLocationsOf(posting), facets.jobLocation);
    if (!onSite && !remoteWithinRegions(posting, facets.jobLocation)) return false;
  }
  if (
    facets.minBaseSalary !== undefined &&
    !salaryWithinFacet(posting.baseSalary, facets.minBaseSalary)
  )
    return false;
  if (
    facets.minBaseSalaries !== undefined &&
    // Conjunction — jobWithinDesiredSalaries' per-currency semantics: every
    // row must be satisfied; rows in currencies the posting doesn't pay in
    // are satisfied by the row's own table (other-currency = within).
    !facets.minBaseSalaries.every((row) => salaryWithinFacet(posting.baseSalary, row))
  ) {
    return false;
  }
  if (
    facets.occupations !== undefined &&
    !occupationsWithinFacet(posting.occupations, facets.occupations)
  )
    return false;
  if (
    facets.officeModes !== undefined &&
    !remoteWithinOfficeModes(posting.remote, facets.officeModes)
  )
    return false;
  if (facets.skills !== undefined && !jobSkillsWithinFacet(posting, facets.skills)) return false;
  return true;
}
