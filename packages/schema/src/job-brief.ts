import { z } from "zod";
import { writtenBy } from "./text-author";

/**
 * What to tell your agent — the per-job PRIVATE brief contract.
 *
 * Four free-text fields per job: whom to meet, whom to decline, real salary latitude, and what to emphasize
 * about this job. The ONLY reader is the organization's agent — the brief
 * is never published, never matched, and never displayed to candidates because every field is an instruction
 * rather than public fact. Every field stays unstructured plain text: conditions, ranges, and degree of
 * preference (for example, "We can offer up to JPY 9.5M, with a higher ceiling depending on experience") cannot
 * ride an enum without losing meaning. No `schemaVersion` — the store is four text columns, not a JSONB
 * document; the columns' shape is versioned by migrations (the `availability-slot.ts` stance).
 *
 * Stored one row per job in `job_briefs` and read/written ONLY through the `@matchwire/db` chokes
 * (`getJobBrief` / `saveJobBrief`, ADR-0101). The public contract (`jobs.posting` + `job_versions`) is
 * deliberately untouched — keeping the brief in a physically separate house IS the disclosure boundary.
 */

/**
 * Engineering validation ceiling per field — never surfaced as a "limit" in
 * UI or error copy. Shorter than the company intro ceiling because each
 * field is intended to hold only a few sentences.
 */
export const JOB_BRIEF_FIELD_MAX_LENGTH = 10_000;
const JOB_BRIEF_FIELD_MAX = JOB_BRIEF_FIELD_MAX_LENGTH;

/**
 * The four brief field names in canonical display order. Field VALUES stay {@link jobBriefFieldSchema}.
 */
export const JOB_BRIEF_FIELDS = [
  "meetCriteria",
  "declineCriteria",
  "salaryLatitude",
  "talkingPoints",
] as const;
export type JobBriefField = (typeof JOB_BRIEF_FIELDS)[number];

/**
 * One brief field on the way IN: accepts `string | null | undefined`, trims, and normalises
 * empty/whitespace-only to `null`. Partial input is allowed, and a blank field is canonically `null`. An omitted
 * key parses to `null` too, so a parsed input is always the whole four-field document.
 */
export const jobBriefFieldSchema = z
  .string()
  .nullish()
  .default(null)
  .transform((value) => {
    const trimmed = value?.trim() ?? "";
    return trimmed === "" ? null : trimmed;
  })
  .pipe(z.string().max(JOB_BRIEF_FIELD_MAX).nullable());

/**
 * Input contract for `saveJobBrief` (strict; unknown keys rejected). All
 * four keys optional on the way in; the parse result always carries all four
 * as `string | null` — what a save stores is always the whole document,
 * never a partial merge. Read by ③ the organization's agent as judgment material
 * only — never by publication, matching, or candidate-facing display.
 */
export const jobBriefInputSchema = z
  .strictObject({
    meetCriteria: jobBriefFieldSchema.describe(
      "Meet criteria: whom the company decides to MEET, in the hiring manager's own words " +
        "(free text — agent-only judgment material).",
    ),
    declineCriteria: jobBriefFieldSchema.describe(
      "Decline criteria: what makes the company decline, in plain words " +
        "(free text — agent-only judgment material).",
    ),
    salaryLatitude: jobBriefFieldSchema.describe(
      "Salary latitude: the REAL latitude beyond the advertised range — conditions, width, " +
        "temperature (free text; deliberately unstructured).",
    ),
    talkingPoints: jobBriefFieldSchema.describe(
      "Talking points: what the agent should emphasise when speaking about this " +
        "job (free text — agent-only judgment material).",
    ),
  })
  .describe(
    "Per-job private brief input (strict; unknown keys rejected). Four optional free-text " +
      "fields, trimmed, empty→null; parsed output always carries all four keys. The reader " +
      "is the organization's agent ONLY — never published, matched, or shown to candidates.",
  );
export type JobBriefInput = z.input<typeof jobBriefInputSchema>;

/**
 * One brief field on the way OUT: what the choke point returns — trimmed
 * non-empty text, or `null` for a field never written / written blank.
 */
const jobBriefStoredFieldSchema = writtenBy(
  "company",
  z.string().max(JOB_BRIEF_FIELD_MAX),
).nullable();

/**
 * Canonical per-job private brief as `getJobBrief` returns it (strict). All
 * four fields `string | null` — an all-null brief is the same to a reader as
 * no brief row at all (row existence carries no meaning).
 */
export const jobBriefSchema = z
  .strictObject({
    meetCriteria: jobBriefStoredFieldSchema.describe("Meet criteria — free text or null."),
    declineCriteria: jobBriefStoredFieldSchema.describe("Decline criteria — free text or null."),
    salaryLatitude: jobBriefStoredFieldSchema.describe("Salary latitude — free text or null."),
    talkingPoints: jobBriefStoredFieldSchema.describe("Talking points — free text or null."),
  })
  .describe(
    "Per-job private brief as stored (strict): four nullable free-text fields. " +
      "Agent-only judgment material — never a publication, matching, or display input.",
  );
export type JobBrief = z.infer<typeof jobBriefSchema>;
