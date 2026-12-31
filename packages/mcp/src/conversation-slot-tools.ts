import {
  CandidacyRefusedError,
  candidateSlotFit,
  getJobPosting,
  getPersonToken,
  InterestPairNotMutualError,
  type InterviewSlot,
  InterviewSlotContactInvalidError,
  InterviewSlotDateOrderError,
  InterviewSlotInPastError,
  type ProposeConversationInterviewSlotInput,
  proposeConversationInterviewSlot,
  ConversationEngagementNotFoundError,
  mayWriteFromAgreementSeatAs,
} from "@matchwire/db";
import {
  candidateAvailabilityFitSchema,
  interviewSlotContactWriteSchema,
  interviewSlotSnapshotSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { toInterviewSlotSnapshot } from "./candidacy-view";
import { isoDatetimeInput } from "./datetime";
import { employerViewer } from "./employer-viewer";
import { EMPLOYER_PUBLISHED_JOB_SENTENCE } from "./guidance";
import { staffJobViewer } from "./job-posting-tools";
import { defineTool, NO_SUBJECT, type ToolContext, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * The conversation room's slot-propose MCP tool mirrors the employer room's
 * propose form over the same `@matchwire/db` choke point
 * (`proposeConversationInterviewSlot` — the entrance of the selection record:
 * the first proposal on a mutual pair opens the pair's candidacy and every
 * slot hangs off it; nothing here touches a table directly,
 * CHOKE_WRITE_PROTECTION).
 *
 * - **The topic is the chat's** (ADR-0229): the job (`jobId`) or the agreed
 *   terms (`agreementId`) — exactly one, the seat the record opens on.
 * - **A job must be published** for staff to propose a slot to that person
 *   (ADR-0085). A proposal on agreed terms names no job. The database
 *   checks the person's own `proceed` answer instead. Staff confirm or
 *   cancel an existing slot through the pipeline tools (ADR-0083).
 * - **Resolve the person first.** A missing person gets the same refusal as
 *   a missing engagement so callers cannot tell which one is absent.
 *   The database checks the engagement, mutual interest, seat and dates.
 *   Its typed refusals reach the caller unchanged.
 * - **The seat is read as the staff caller before the seam** (ADR-0149): a
 *   job the caller cannot see, and agreed terms whose seat does not exist
 *   for the caller — or whose chat they may not act on as it stands, off
 *   the seat's staff — refuse as a job or terms nothing holds.
 */

/**
 * Exactly one of `jobId` / `agreementId` — both or neither is a caller bug,
 * refused before the handler. Only the two arms are read here; every other
 * field keeps the input schema's own bounds (`passthrough`, ADR-0153).
 */
const proposeTopicInput = z
  .object({ jobId: z.uuid().optional(), agreementId: z.uuid().optional() })
  .passthrough()
  .refine((input) => (input.jobId === undefined) !== (input.agreementId === undefined), {
    message: "exactly one of jobId or agreementId is required",
  });

/** The seat the proposal opens on, from the one arm `refineInput` proved present. */
function topicOf(input: {
  jobId?: string;
  agreementId?: string;
}): ProposeConversationInterviewSlotInput["topic"] {
  return input.agreementId !== undefined
    ? { kind: "agreement", agreementId: input.agreementId }
    : { kind: "job", jobId: input.jobId ?? "" };
}

/**
 * The seam's own stable refusal shape — a pre-check that throws it is
 * deliberately indistinguishable from `ConversationEngagementNotFoundError`.
 */
function noSuchEngagement(): ToolRefusedError {
  return new ToolRefusedError(
    "no such chat with this candidate and topic in this organization",
    { code: "not_found" },
    { key: "not_found", values: { resource: "conversation_engagement" } },
  );
}

/**
 * ADR-0149: agreed terms whose seat does not exist for the staff caller
 * answer exactly as terms nothing holds, before the seam is reached — the
 * one rule the seat's own record and slots are read by. A proposal from the
 * conversation is also a line of the chat, so a caller the seat exists for
 * who may not act on the chat as it stands — its topic turned to a job they
 * cannot see — is answered the same, unless they are on the seat's staff.
 */
async function requireAgreementSeat(ctx: ToolContext, agreementId: string): Promise<void> {
  const writable = await mayWriteFromAgreementSeatAs(
    ctx.db,
    employerViewer(ctx.viewer).organizationId,
    agreementId,
    { personId: ctx.credential.personId },
  );
  if (!writable) throw noSuchEngagement();
}

export const proposeConversationInterviewSlotTool = defineTool({
  kind: "write",
  name: "propose_conversation_interview_slot",
  scope: "thread",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Propose an interview slot from a chat",
  description:
    "Propose a future interview in an open chat for a job or agreed terms. Read slotProposal " +
    "in get_employer_thread first. A job requires current mutual interest. Agreed terms " +
    "require the person's proceed answer and a current or past chat topic. " +
    EMPLOYER_PUBLISHED_JOB_SENTENCE +
    " A slot on the agreed terms names no job and passes. The first proposal opens a " +
    "selection. Later ones reuse it until declined or converted. After candidate withdrawal, " +
    "wait for renewed interest on a job or a new agreement and answer for terms. Any future " +
    "time works. Check candidateAvailabilityFit for overlap. The candidate answers. Use " +
    "confirm_interview_slot or cancel_interview_slot with the slot id.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z
      .uuid()
      .describe("Candidate ID from list_employer_threads threads[].candidatePersonId."),
    jobId: z
      .uuid()
      .optional()
      .describe(
        "For a job, use list_employer_threads threads[].topic.jobId. Supply this or agreementId.",
      ),
    agreementId: z
      .uuid()
      .optional()
      .describe(
        "For terms the candidate agreed to proceed with, use list_employer_threads threads[].topic.agreementId. Supply this or jobId.",
      ),
    startsAt: isoDatetimeInput(
      "When the slot starts, ISO 8601 datetime — Z or ±hh:mm offset accepted, stored as UTC.",
    ),
    endsAt: isoDatetimeInput(
      "When the slot ends, ISO 8601 datetime — Z or ±hh:mm offset accepted, stored as UTC; " +
        "omit for open-ended.",
    ).optional(),
    contact: interviewSlotContactWriteSchema.optional(),
  },
  outputSchema: {
    slot: interviewSlotSnapshotSchema.describe(
      "The proposed slot — candidacyId is the pair's selection record (opened by this call " +
        "when none stood).",
    ),
    candidateAvailabilityFit: candidateAvailabilityFitSchema,
  },
  refineInput: (input) => {
    proposeTopicInput.parse(input);
    return input;
  },
  publishedJob: async (input, ctx) => {
    if ((await getPersonToken(ctx.db, input.personId)) === null) throw noSuchEngagement();
    if (input.jobId === undefined) {
      if (input.agreementId !== undefined) await requireAgreementSeat(ctx, input.agreementId);
      // The agreed terms name no job: nothing for the publish gate to check.
      return null;
    }
    // ADR-0149: a job the staff caller cannot see answers exactly as a job
    // that does not exist answers at the publish gate below.
    const visible = await getJobPosting(
      ctx.db,
      employerViewer(ctx.viewer),
      staffJobViewer(ctx),
      input.jobId,
    );
    if (visible === null) {
      throw new ToolRefusedError("the job is not published", {
        code: "refused",
        reason: "job_not_published",
      });
    }
    return input.jobId;
  },
  async handler(input, ctx) {
    let slot: InterviewSlot;
    try {
      slot = await proposeConversationInterviewSlot(ctx.db, employerViewer(ctx.viewer), {
        topic: topicOf(input),
        personId: input.personId,
        startsAt: new Date(input.startsAt),
        ...(input.endsAt !== undefined && { endsAt: new Date(input.endsAt) }),
        ...(input.contact !== undefined && { contact: input.contact }),
      });
    } catch (error) {
      // The seam's typed refusals are stable and non-leaky by construction:
      // engagement miss (one shape, no oracle), non-MUTUAL pair, a seat that
      // is not open (not_accepting — the opening core's refusal), a reversed
      // interval, a start already passed, and the contact backstop behind
      // the input schema.
      if (
        error instanceof ConversationEngagementNotFoundError ||
        error instanceof InterestPairNotMutualError ||
        error instanceof CandidacyRefusedError ||
        error instanceof InterviewSlotDateOrderError ||
        error instanceof InterviewSlotInPastError ||
        error instanceof InterviewSlotContactInvalidError
      ) {
        throw new ToolRefusedError(
          error.message,
          toolErrorPayloadFromDbError(error),
          error instanceof ConversationEngagementNotFoundError
            ? { key: "not_found", values: { resource: "conversation_engagement" } }
            : undefined,
        );
      }
      throw error;
    }
    // The per-slot word (D-139): inside the candidate's registered
    // availability or not — the proposal stands either way.
    const candidateAvailabilityFit = await candidateSlotFit(ctx.db, {
      candidatePersonId: input.personId,
      startsAt: slot.startsAt,
      endsAt: slot.endsAt,
    });
    return { slot: toInterviewSlotSnapshot(slot), candidateAvailabilityFit };
  },
});
