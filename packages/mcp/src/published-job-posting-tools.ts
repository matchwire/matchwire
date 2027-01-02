import { isoDatetimeSchema, writtenBy } from "@matchwire/schema";
import {
  CANDIDATE_OR_ENGINE_VIEWER,
  getCompanyProfile,
  getJobPosting,
  withOccupationNames,
} from "@matchwire/db";
import { jobPostingSchema } from "@matchwire/schema";
import { z } from "zod";
import { FIRST_MOVE_ANCHOR } from "./guidance";
import { OCCUPATION_ID_SENTENCE, readerLocale } from "./occupation-display";
import { defineTool, NO_SUBJECT, ToolRefusedError } from "./tool";

/**
 * One published posting, read by the person's own agent — the job page
 * (`/search/:jobId`) over MCP.
 *
 * - **Pointed, not ranked.** `search_job_postings` and `recommend_jobs` carry
 *   the same canonical document, but neither can be asked for ONE job by id
 *   and both are ranked exposure: every hit they return writes an impression.
 *   This read is the person's intended look at a posting they already hold an
 *   id for (a frame row, a notification ref, a digest item, an interest), so
 *   it records nothing — the job page's own posture.
 * - **One gate, one refusal.** `published_at` is the market's only visibility
 *   fact (ADR-0070/0082): the read goes through the candidate viewer with no
 *   organization context, and a posting that is missing, a draft, or withdrawn
 *   is one `not_found` — no draft is ever told apart from an absent one.
 * - **The posting's company, never the reader's.** A candidate credential has
 *   no organization; the intro comes from the organization that published the
 *   posting, intro only — the same minimal disclosure the job page shows.
 * - **Candidate realm only.** An employer face here would be a door from a
 *   company's key onto the whole market; today's employer reads stay on the
 *   organization's own postings (`get_job_posting`), and so does this line.
 */

/** Diagnostic only — the wire prose comes from the `not_found` catalog entry. */
const NO_SUCH_JOB_MESSAGE = "no such published job";

export const getPublishedJobPostingTool = defineTool({
  kind: "read",
  name: "get_published_job_posting",
  scope: "search",
  realm: "candidate",
  subject: NO_SUBJECT,
  title: "Get one published job posting",
  description:
    "Read a published job in full, its publication time and any company introduction without " +
    "recording an impression. " +
    FIRST_MOVE_ANCHOR +
    " this when you have a jobId from list_jobs_in_frame, list_notification_deliveries, " +
    "get_patrol_digest or list_person_interests. Missing and unpublished jobs return " +
    "not_found. Publication does not guarantee recruitment is open. To apply use " +
    "express_interest, which can refuse with job_not_accepting. Check " +
    "get_interest_note_draft for an optional note. " +
    OCCUPATION_ID_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobId: z
      .uuid()
      .describe(
        "Job ID from list_jobs_in_frame rows[].jobId, list_person_interests interests[].jobId or a match ref in get_patrol_digest.",
      ),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    posting: jobPostingSchema,
    publishedAt: isoDatetimeSchema().describe(
      "When the posting was published (ISO 8601, UTC) — never null: only a published posting answers.",
    ),
    // unbounded-string: server-derived OUTPUT read from the company profile, bounded at its writer by COMPANY_INTRO_MAX_LENGTH — never a caller input here (ADR-0153).
    companyIntro: writtenBy("company", z.string())
      .nullable()
      .describe(
        "The hiring company's intro, one Markdown block — the job page's About-the-company " +
          "block; null when the company has no profile or no intro.",
      ),
  },
  async handler({ jobId }, ctx) {
    const record = await getJobPosting(ctx.db, null, CANDIDATE_OR_ENGINE_VIEWER, jobId, "current");
    if (record === null || record.publishedAt === null) {
      throw new ToolRefusedError(
        NO_SUCH_JOB_MESSAGE,
        { code: "not_found" },
        { key: "not_found", values: { resource: "published_job" } },
      );
    }
    const companyProfile = await getCompanyProfile(ctx.db, {
      organizationId: record.organizationId,
    });
    return {
      jobId: record.jobId,
      posting: await withOccupationNames(ctx.db, {
        locale: await readerLocale(ctx),
        doc: record.posting,
      }),
      publishedAt: record.publishedAt.toISOString(),
      companyIntro: companyProfile?.intro ?? null,
    };
  },
});
