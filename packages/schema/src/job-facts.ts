import { z } from "zod";
import { writtenBy } from "./text-author";
import { employmentTypeSchema, remoteWorkSchema, salaryRangeSchema } from "./candidate";
import { jobPostingSchema } from "./job";
import { regionCodeSchema } from "./location";

/**
 * Job facts — the ONE read-model fragment for "the readable posting summary", so the
 * same information always uses the same shape. Decision detail, the engagement-ledger rail,
 * and any future summary surface all carry THIS fragment; db-side readers derive it with {@link
 * deriveJobFacts} and never re-implement the projection or the excerpt rule.
 *
 * The fragment is a READ-TIME projection of the ADR-0082 canonical posting (`jobs.posting` JSONB + the
 * `published_at` visibility fact) — never stored, never negotiated over. Field types are the canonical schemas
 * themselves (`salaryRangeSchema` etc.), so the fragment can never drift from the contract.
 */

/**
 * Job-summary excerpt length (code points) — the single definition of the summary excerpt rule shared by
 * all consumers.
 */
export const JOB_SUMMARY_MAX_LENGTH = 160;

/**
 * Truncate by code point, not UTF-16 unit — the ONE
 * read-time excerpt helper: the summary rule here and `@matchwire/db`'s
 * timeline message snippets share it.
 */
export function truncatePoints(source: string, max: number): string {
  const points = [...source];
  return points.length > max ? `${points.slice(0, max).join("")}…` : source;
}

const jobFactsOccupationsSchema = jobPostingSchema.shape.occupations;

const jobFactsJobLocationsSchema = jobPostingSchema.shape.jobLocations;

export const jobFactsSchema = z
  .strictObject({
    title: writtenBy("company", z.string()).describe("Job title as shown in the posting."),
    summary: writtenBy("company", z.string())
      .nullable()
      .describe("First 160 characters of the job description, null if missing."),
    baseSalary: salaryRangeSchema.optional(),
    remote: remoteWorkSchema.optional(),
    employmentType: employmentTypeSchema.optional(),
    jobLocation: regionCodeSchema
      .optional()
      .describe(
        "Work location as an ISO 3166-2 region code, e.g. JP-13. Use jobLocations when present.",
      ),
    jobLocations: jobFactsJobLocationsSchema,
    occupations: jobFactsOccupationsSchema,
    published: z.boolean().describe("Whether the posting is currently published."),
  })
  .describe("Details from the job posting. Some fields may be missing.");
export type JobFacts = z.infer<typeof jobFactsSchema>;

export interface DeriveJobFactsInput {
  /** The `jobs.title` column (NOT the posting document — both readers carry it). */
  title: string;
  /** The `jobs.posting` JSONB, untrusted at read time. */
  posting: unknown;
  /** The `jobs.published_at` visibility fact (ADR-0082). */
  publishedAt: Date | null;
}

/** `safeParse` one key-facts field; a degraded value folds to `undefined`, never a throw. */
function lenientField<T>(schema: z.ZodType<T>, value: unknown): T | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Derive the key-facts fragment from a raw jobs row. Field-level LENIENT parse:
 * each key-facts field safeParses against its canonical schema individually,
 * and a degraded field folds to `undefined` (summary → `null`) instead of failing the whole read. A stored
 * document that no longer parses must degrade the facts card, never 500 the decision page.
 */
export function deriveJobFacts(input: DeriveJobFactsInput): JobFacts {
  const posting: Record<string, unknown> =
    typeof input.posting === "object" && input.posting !== null
      ? (input.posting as Record<string, unknown>)
      : {};
  const description = posting.description;
  return jobFactsSchema.parse({
    title: input.title,
    summary:
      typeof description === "string" && description.length > 0
        ? truncatePoints(description, JOB_SUMMARY_MAX_LENGTH)
        : null,
    baseSalary: lenientField(salaryRangeSchema, posting.baseSalary),
    remote: lenientField(remoteWorkSchema, posting.remote),
    employmentType: lenientField(employmentTypeSchema, posting.employmentType),
    jobLocation: lenientField(regionCodeSchema, posting.jobLocation),
    jobLocations: lenientField(jobFactsJobLocationsSchema, posting.jobLocations),
    occupations: lenientField(jobFactsOccupationsSchema, posting.occupations),
    published: input.publishedAt !== null,
  });
}
