import { z } from "zod";
import { writtenBy } from "./text-author";
// candidate.ts value-imports this module's siblings (salary-rows.ts /
// office-frequency.ts) but never this module, so the employmentTypeSchema
// value import is acyclic; the profile type still erases (type-only) as the
// siblings' posture documents.
import { type CandidateProfile, type EmploymentType, employmentTypeSchema } from "./candidate";
import { jobFactsSchema } from "./job-facts";
import { jobSkillsFacetSchema } from "./job-search";
import { locationPreferenceSchema } from "./location";
import { officeFrequencyRemoteModes } from "./office-frequency";
import { desiredSalariesSchema, resolveDesiredSalaryRows } from "./salary-rows";

/**
 * Job frame — the count contract (research 16 §4-5/§5-3/§6-3): the five-axis predicate input
 * (occupation ∩ location ∩ annual salary ∩ work style ∩ employment type) that `countPublishedJobsInFrame`
 * (`packages/db/src/job-frame.ts`) aggregates over, plus the aggregation's Zod output mirror and the ONE
 * profile→frame derivation shared by every caller (the conditions surface posts a frame it derived client-side
 * from the values being edited; the report derives it server-side from the saved profile. The DB layer knows
 * only the frame: how a profile reads never changes the aggregation.
 *
 * Frame codes are PREDICATE-ONLY (ADR-0072/0104): nothing here — or in the count choke point — feeds
 * content-RRF ranking.
 */

const ISO_4217_PATTERN = /^[A-Z]{3}$/;

/**
 * The frame is always COMPLETE: every axis key is present, and "no condition
 * on this axis" is spelled as an empty array (occupations / locations /
 * salaryRows / employmentTypes) or all-true (officeModes) — never a missing
 * key, so a third in-between state is unrepresentable. The employment arm
 * carries the CONDITION spelling ({@link employmentTypesCondition}): the saved
 * "every type" is `[]` here, so the frame has one spelling per condition.
 */
export const jobFrameSchema = z
  .strictObject({
    occupations: z
      .array(z.uuid())
      .describe("Occupation numbers of the desired occupations. Empty = no occupation condition."),
    locations: z
      .array(locationPreferenceSchema)
      .describe(
        "Desired work locations, country and/or region codes. Empty = no location condition.",
      ),
    salaryRows: desiredSalariesSchema.describe(
      "Annual minimum salary per currency. An empty list places no salary restriction.",
    ),
    officeModes: z
      .strictObject({
        none: z.boolean().describe('Postings with remote = "none" are within the frame.'),
        hybrid: z.boolean().describe('Postings with remote = "hybrid" are within the frame.'),
        full: z.boolean().describe('Postings with remote = "full" are within the frame.'),
      })
      .describe(
        "Whether each work arrangement fits the search. All true means no preference. A job without a disclosed arrangement always fits.",
      ),
    employmentTypes: z
      .array(employmentTypeSchema)
      .describe(
        "Employment-type condition in the CONDITION spelling: empty = no employment condition — " +
          "also the spelling of every type (`employmentTypesCondition`). A posting with an " +
          "UNDISCLOSED employmentType is within the frame only under the empty spelling.",
      ),
  })
  .describe(
    "Job search preferences. Supply occupations, locations, salary, office frequency and employment type. Use an empty array or all true values for an unrestricted preference.",
  );

export type JobFrame = z.infer<typeof jobFrameSchema>;

/**
 * The `countPublishedJobsInFrame` output mirror. `byCurrency` is an array,
 * not a fixed-key record (the analytics zero-filled shape does not apply —
 * ISO 4217 is an open set, so no vocabulary lock is possible); it is the
 * structural superset of `salaryCurrencyBreakdownSchema`, so it feeds
 * `suggestOnDemandCurrencies(locations, rows, byCurrency)` directly without
 * a parse (16§6-5: a `"no_row"` currency with `count > 0` becomes an
 * on-demand row suggestion).
 */
export const jobFrameCountSchema = z
  .strictObject({
    total: z
      .int()
      .min(0)
      .describe("Published postings within the frame, without jobs on hold, filled or closed."),
    byCurrency: z
      .array(
        z.strictObject({
          currency: writtenBy("matchwire", z.string().regex(ISO_4217_PATTERN)).describe(
            "ISO 4217 currency code of the postings counted.",
          ),
          count: z.int().min(0).describe("In-frame postings carrying this currency."),
          applied: z
            .enum(["matched", "no_row"])
            .describe(
              "matched means the salary condition for this currency was applied. no_row means the candidate set no salary condition in this currency.",
            ),
          bandSatisfied: z
            .int()
            .min(0)
            .describe(
              "Number of postings meeting the minimum for this currency. Use the maximum salary if present, otherwise the minimum. Multiply monthly amounts by 12. Undisclosed and hourly pay count toward count only. Always zero for no_row.",
            ),
        }),
      )
      .describe(
        "Matching postings by salary currency, highest count first, then by currency code. Postings without a currency count only toward total.",
      ),
    newLast7Days: z
      .int()
      .min(0)
      .describe("Matching jobs published in the last seven days, regardless of the report period."),
  })
  .describe(
    "Jobs matching these preferences, in total and by currency, plus the number published in the past seven days.",
  );

export type JobFrameCount = z.infer<typeof jobFrameCountSchema>;

/** The minimal profile slice {@link frameFromProfile} reads. */
export type FrameProfileInput = Pick<
  CandidateProfile,
  | "desiredOccupations"
  | "desiredLocations"
  | "desiredSalaries"
  | "desiredOfficeFrequency"
  | "desiredEmploymentTypes"
>;

/**
 * One row of the frame-list read model: identity + the keyset sort key + the shared card material. `facts`
 * nests the {@link jobFactsSchema} shared fragment VERBATIM (never a flat re-projection) so the decision detail
 * and the Search surface card read the same material and a new card fact lands in one place.
 */
export const jobFrameListRowSchema = z
  .strictObject({
    jobId: z.uuid().describe("The posting's `jobs.id`."),
    orgName: writtenBy("company", z.string()).describe(
      "Name of the company offering this job, or an empty string when unavailable.",
    ),
    publishedAt: z
      .date()
      .describe("The `published_at` visibility fact — also the keyset sort key."),
    facts: jobFactsSchema,
  })
  .describe(
    "One Search-surface list row: jobId + orgName + publishedAt + the shared job facts fragment.",
  );

export type JobFrameListRow = z.infer<typeof jobFrameListRowSchema>;

/** The `listPublishedJobsInFrame` output mirror (one keyset page + the same-predicate total). */
export const jobFrameListPageSchema = z
  .strictObject({
    total: z
      .int()
      .min(0)
      .describe(
        "Published postings matching the SAME predicates as `rows` (the frame ∩ the optional side-job / " +
          "organization arms): the page and the total share one predicate set, so a numbered pager may " +
          "size itself from it (ADR-0100). Over the bare frame it is the number `countPublishedJobsInFrame` " +
          "reports (one `framePredicates`).",
      ),
    rows: z
      .array(jobFrameListRowSchema)
      .describe("One page, `(published_at DESC, id DESC)` — fixed newest-published-first order."),
    nextCursor: z
      .string()
      .nullable()
      .describe("Opaque continuation token for the next page; null = no further page."),
  })
  .describe("One frame-list page: rows + same-predicate total + keyset continuation token.");

export type JobFrameListPage = z.infer<typeof jobFrameListPageSchema>;

/**
 * The employment-type arm's "all = none" mapping — the ONE home for both runtimes (the frame's SQL arm in
 * `@matchwire/db` and the free-word facet projection in web), the twin of
 * {@link officeFrequencyRemoteModes} → `jobWithinOfficeModes`. Empty, or every type of the closed
 * vocabulary, is NO condition (`undefined`): a posting with an undisclosed `employmentType` stays in
 * scope exactly as it does with no chips pressed. Anything else is the set normalized to the
 * vocabulary's declared order (duplicates dropped), so callers compare and serialize one spelling.
 * The candidate's `desiredEmploymentTypes` is `min(1)` — "no limit" is spelled as all five — and
 * this is where that spelling and the search page's no-condition read meet. The returned order is
 * ONE spelling for set consumers (`= ANY(...)`, facet membership), not a display order — the UI
 * orders chips and the condition row by the conditions page's `CONDITIONS_EMPLOYMENT_TYPE_ORDER`.
 */
export function employmentTypesCondition(
  types: readonly EmploymentType[],
): EmploymentType[] | undefined {
  const vocabulary = employmentTypeSchema.options;
  const selected = vocabulary.filter((type) => types.includes(type));
  if (selected.length === 0 || selected.length === vocabulary.length) return undefined;
  return selected;
}

/** The `listPublishedJobsInFrame` input mirror (parsed at the function boundary — choke posture). */
export const jobFrameListInputSchema = z
  .strictObject({
    frame: jobFrameSchema,
    sideJobAcceptedOnly: z
      .boolean()
      .optional()
      .describe(
        "Side-job facet arm (the side-job-only agent lens): true keeps only postings declaring " +
          "`sideJobAcceptance.available`. Absent/false mean no condition — a facet axis, " +
          "deliberately NOT a frame axis (the lens is the person's state, not a saved condition).",
      ),
    skills: jobSkillsFacetSchema
      .optional()
      .describe(
        "Skills arm (the search band's ALL-OF condition, ADR-0242): keeps only postings that list " +
          "EVERY named skill by normalized-exact match, in `skills` or `skillRequirements`. Absent " +
          "means no condition — a band-only axis, deliberately NOT a frame axis (the day's search " +
          "words, never a saved condition; the frame keeps its five arms).",
      ),
    organizationId: z
      .uuid()
      .optional()
      .describe(
        "Narrow the page to ONE employer's postings — the posting page's " +
          "'other open jobs at this company', where the organization comes from the job being viewed. " +
          "Absent means the whole market (the default: matchwire is one shared marketplace).",
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        "Opaque continuation token from the previous page's `nextCursor` — the keyset walk an agent " +
          "takes (`list_jobs_in_frame`, the scan). Never together with `offset`.",
      ),
    offset: z
      .int()
      .min(0)
      .optional()
      .describe(
        "0-based position of the page's first row in the same `(published_at DESC, id DESC)` order — " +
          "the numbered pager a person turns (`?page=N` × page size). Never together with `cursor`.",
      ),
    limit: z
      .int()
      .min(1)
      .max(100)
      .default(10)
      .describe("Page size, 1..100 (default 10 — the mock's PAGE_SIZE)."),
  })
  .refine((input) => input.cursor === undefined || input.offset === undefined, {
    message: "cursor and offset are two spellings of one position — pass one",
    path: ["offset"],
  })
  .describe(
    "Input of `listPublishedJobsInFrame`: frame (employment included) + optional side-job / skills / organization arms + one page position (keyset `cursor` or numbered `offset`).",
  );

export type JobFrameListInput = z.input<typeof jobFrameListInputSchema>;

/**
 * The `jobEmploymentFacetOptions` output mirror: the employment type chip vocabulary over ALL published
 * postings (chips are the pre-frame option list — the frame is deliberately NOT applied). Ordered by
 * `employmentTypeSchema` enum declaration order (the mock's fixed
 * chip order); a value that never occurs — or an undisclosed employmentType — has no entry (`count` ≥ 1 by
 * construction: no fake options, the byCurrency no-bucket posture).
 */
export const jobEmploymentFacetOptionsSchema = z
  .array(
    z.strictObject({
      value: employmentTypeSchema,
      count: z
        .int()
        .min(1)
        .describe(
          "Published postings carrying this employmentType (≥ 1 — absent values have no entry).",
        ),
    }),
  )
  .describe("Employment-type facet options over all published postings, enum-declaration-ordered.");

export type JobEmploymentFacetOptions = z.infer<typeof jobEmploymentFacetOptionsSchema>;

/**
 * Preferences → frame — the ONE shared derivation (a pure function so both the client-side conditions surface and the
 * server-side report derive the same frame from the same desires):
 *
 * - `occupations` — the ids of `desiredOccupations`, deduplicated in appearance order. Absent values and the
 *   empty array contribute nothing.
 * - `locations` — `desiredLocations` verbatim (absent = no condition).
 * - `salaryRows` — `resolveDesiredSalaryRows` (absent = no rows).
 * - `officeModes` — `officeFrequencyRemoteModes` (absent range = all true).
 * - `employmentTypes` — `desiredEmploymentTypes` through {@link employmentTypesCondition}: absent, empty and
 *   every type all derive `[]` (no condition); a proper subset derives the vocabulary-ordered set.
 */
export function frameFromProfile(profile: FrameProfileInput): JobFrame {
  const occupations: string[] = [];
  for (const occupation of profile.desiredOccupations ?? []) {
    if (!occupations.includes(occupation.id)) occupations.push(occupation.id);
  }
  return {
    occupations,
    locations: [...(profile.desiredLocations ?? [])],
    salaryRows: resolveDesiredSalaryRows(profile),
    officeModes: officeFrequencyRemoteModes(profile.desiredOfficeFrequency),
    employmentTypes: employmentTypesCondition(profile.desiredEmploymentTypes ?? []) ?? [],
  };
}
