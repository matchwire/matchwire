import { isoDatetimeSchema, writtenBy } from "@matchwire/schema";
import {
  CANDIDATE_OR_ENGINE_VIEWER,
  getInterestNoteDraft,
  getJobPosting,
  listPersonMatchCards,
} from "@matchwire/db";
import { DRAFTING_MOMENTS } from "@matchwire/schema";
import { z } from "zod";
import { FIRST_MOVE_ANCHOR } from "./guidance";
import { CONNECTED_PERSON_ID, defineTool, ToolRefusedError } from "./tool";

/**
 * The draft of the note to a company, for ONE job (ADR-0235 §4):
 * what the box on the person's job page opens with, read over MCP.
 *
 * - **One read, either scene.** While the job stands as a match card for the
 *   person the draft is the card's (`moment: "match"`, the same text
 *   `get_patrol_digest` carries); otherwise it is the draft the person's own
 *   press on the job page kept for a job they found themselves (`moment: "outreach"`).
 *   The agent asks "what is the draft for this job" without knowing the scene.
 * - **A read generates nothing** (D-052). An outreach draft exists only after
 *   the person asked for one on their own screen; `null` otherwise.
 *   matchwire offers no generate verb here — writing from scratch is the
 *   agent's own ability, under the instruction `get_drafting_instructions`
 *   returns.
 * - **The owner's alone.** Persona-bound (`binding: "required"`), the intent
 *   shelf beside `express_interest`, which is the verb that sends a note. No
 *   company read joins either draft.
 * - **No existence oracle.** A job that does not exist and one that is not
 *   published are the same refusal — `published_at` is the market's one
 *   visibility fact, the job page's own gate — in `express_interest`'s own
 *   words for it (`person_or_job`).
 */

/** Diagnostic only — the wire prose comes from the `not_found` catalog entry. */
const NO_SUCH_JOB_MESSAGE = "no such published job";

export const getInterestNoteDraftTool = defineTool({
  kind: "read",
  name: "get_interest_note_draft",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Get matchwire's draft of the note to a company for one job",
  description:
    "Read the person's private application note draft for a job. " +
    FIRST_MOVE_ANCHOR +
    " this before sending. For match, it is the card draft from get_patrol_digest. For " +
    "outreach, only the person can request a draft on the job page. draft is null when none " +
    "exists and reading never generates one. Check get_drafting_instructions to write your " +
    "own version. Nothing is sent here. Pass the draft, an edit or nothing as " +
    "express_interest's note. An absent or unpublished job returns not_found.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    jobId: z
      .uuid()
      .describe(
        "Job ID from list_jobs_in_frame rows[].jobId or get_patrol_digest ref for a match.",
      ),
  },
  outputSchema: {
    jobId: z.uuid().describe("Job ID for this draft."),
    moment: z
      .enum(DRAFTING_MOMENTS)
      .describe(
        "The scene the draft belongs to: match while the job stands as a match card for the " +
          "person, outreach otherwise (a job the person found).",
      ),
    // unbounded-string: server-derived OUTPUT read through the draft seams, bounded at their writers by INTEREST_NOTE_MAX_LENGTH — never a caller input here (ADR-0153).
    draft: writtenBy("either", z.string())
      .nullable()
      .describe(
        "matchwire's draft of the note, sendable as express_interest's note as it is — null " +
          "when no draft exists for this job.",
      ),
    generatedAt: isoDatetimeSchema()
      .nullable()
      .describe("When the draft was written (ISO 8601, UTC) — null exactly when draft is."),
  },
  async handler({ personId, jobId }, ctx) {
    const posting = await getJobPosting(ctx.db, null, CANDIDATE_OR_ENGINE_VIEWER, jobId);
    if (posting === null || posting.publishedAt === null) {
      throw new ToolRefusedError(
        NO_SUCH_JOB_MESSAGE,
        { code: "not_found" },
        { key: "not_found", values: { resource: "person_or_job" } },
      );
    }
    const card = (await listPersonMatchCards(ctx.db, { personId })).find(
      (each) => each.jobId === jobId,
    );
    if (card !== undefined) {
      return {
        jobId,
        moment: "match" as const,
        draft: card.draft,
        generatedAt: card.draftGeneratedAt?.toISOString() ?? null,
      };
    }
    const kept = await getInterestNoteDraft(ctx.db, { personId, jobId });
    return {
      jobId,
      moment: "outreach" as const,
      draft: kept?.body ?? null,
      generatedAt: kept?.generatedAt.toISOString() ?? null,
    };
  },
});
