import {
  CANDIDATE_VIEWER,
  CandidacyNotActiveError,
  cancelInterviewSlotForPerson,
  getPersonTimeZone,
  getPersonToken,
  getInterviewSlotParent,
  InterviewNotDoneError,
  type InterviewSlot,
  InterviewSlotCancelledError,
  InterviewSlotConfirmedError,
  InterviewSlotNotConfirmedError,
  InterviewSlotNoteNotAllowedError,
  InterviewSlotNotFoundError,
  InterviewStartedError,
  recordCandidateInterviewVerdict,
  registerAvailabilityFromNote,
  respondToInterviewSlot,
  spendLlmAttempt,
} from "@matchwire/db";
import { buildReadAvailabilityNoteInput, readAvailabilityNoteOutcome } from "@matchwire/agent";
import { telemetrySettings } from "@matchwire/observability";
import {
  INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH,
  interviewSlotCandidateVerdictSchema,
  interviewSlotResponseSchema,
  interviewSlotSnapshotSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { ENDED_INTERVIEW_SLOT_CLAUSE } from "./pipeline-tools";
import { resolveOwnCandidacy } from "./selection-tools";
import { toInterviewSlotSnapshot } from "./candidacy-view";
import { CONNECTED_PERSON_ID, defineTool, type ToolContext, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * The candidate slot MCP tools mirror the selection-record detail buttons and the room's rail over the same
 * `@matchwire/db` choke points (`respondToInterviewSlot`, `cancelInterviewSlotForPerson` and
 * `recordCandidateInterviewVerdict`, person-scoped writers of `interview_slots`; nothing here writes the table
 * directly, CHOKE_WRITE_PROTECTION). Reading the slots stays `get_selection`'s job; this file adds only the
 * writes.
 *
 * - These act as the person, so the candidate's connection alone serves them (ADR-0171), and the credential
 *   alone decides a write (scope + persona binding, ADR-0105), whether the record's seat is a job or the agreed
 *   terms (ADR-0229) and whichever way the caller named the slot.
 * - The handler pre-checks that the slot BELONGS to the input candidacy: the DB choke joins `{personId, slotId}`
 *   only, so without this check a call naming candidacy A could write to candidacy B's slot (another job,
 *   another pair). Slot→candidacy attribution is immutable, so the pre-read has no TOCTOU; the choke's signature
 *   stays untouched.
 */

/** Stable refusal, the one the choke's own not-found is answered with too — mismatch and nonexistent are ONE shape. */
const NO_SUCH_SLOT_MESSAGE = "no such interview slot";

/**
 * The person's own words about the times that suit them, as the two candidate
 * writes take them on the wire (ONE definition, so the two contracts carry the
 * same field to the letter): a short line, the choke parses it with
 * `interviewSlotAvailabilityNoteSchema` (trimmed, empty = nothing said).
 */
const availabilityNoteInputSchema = z
  .string()
  .max(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH)
  .optional()
  .describe(
    "Optional, one short line: the time bands that suit the person, in their own words. They " +
      "reach the company as written, become the person's registered availability at save time, " +
      "and filter the company's next proposal — scheduling material, never a reason. An empty " +
      "line says nothing.",
  );

/**
 * The parent-derived resolution (`candidacyId` omitted): the slot must hang
 * off the PERSON'S OWN record — the parent names the one person who may
 * answer. A missing person, someone else's slot, and garbage ids are ONE
 * indistinguishable not-found, refused before any write.
 */
async function resolveOwnConversationSlot(
  ctx: ToolContext,
  input: { personId: string; slotId: string },
): Promise<void> {
  const refuse = (): never => {
    throw new ToolRefusedError(
      NO_SUCH_SLOT_MESSAGE,
      { code: "not_found" },
      { key: "not_found", values: { resource: "interview_slot" } },
    );
  };
  if ((await getPersonToken(ctx.db, input.personId)) === null) refuse();
  const parent = await getInterviewSlotParent(ctx.db, CANDIDATE_VIEWER, input.slotId);
  if (parent === null || parent.personId !== input.personId) refuse();
}

/**
 * The conversion entrance after a response that carries words:
 * read the slot's note ONCE into registered availability, the web decline's
 * twin — one attempt on the daily LLM spend ledger per note (ADR-0199), the
 * person's stored zone (UTC when unset; an agent has no device), and nothing
 * read when the slot carries no words or was already converted. The reading
 * failure lands in the structured log (no Sentry dependency here); the web
 * tier, which shares the seam and the provider, raises the alert.
 */
export async function registerAvailabilityNoteForSlot(
  ctx: ToolContext,
  input: { personId: string; slotId: string },
): Promise<Awaited<ReturnType<typeof registerAvailabilityFromNote>>> {
  const now = new Date();
  return await registerAvailabilityFromNote(
    ctx.db,
    { ...input, now },
    {
      read: async (text) => {
        const timeZone = (await getPersonTimeZone(ctx.db, input.personId)) ?? "UTC";
        const outcome = await spendLlmAttempt(ctx.db, { lane: "availability_note", now }, () =>
          readAvailabilityNoteOutcome(buildReadAvailabilityNoteInput(text, now, timeZone), {
            telemetry: telemetrySettings("read-availability-note"),
          }),
        );
        if (outcome.kind === "read") return outcome.value;
        console.warn("availability_note_read_unavailable", { reason: outcome.reason });
        return null;
      },
    },
  );
}

export const respondInterviewSlotTool = defineTool({
  kind: "write",
  name: "respond_interview_slot",
  scope: "application",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Respond to an interview slot",
  description:
    "Accept or decline a proposed interview slot as the candidate. Read get_selection first, " +
    "check list_availability and verify the person's intent. The company sees the answer and " +
    "can confirm without agreement unless the person explicitly declines. The latest " +
    "response wins. Only a decline can carry availabilityNote. The words reach the company " +
    "unchanged and become registered availability, so send them once if declining all slots. " +
    "With registered availability the screen filters out short-notice and unavailable slots. " +
    "You can still respond here with the same meaning as that screen. Cancelled and " +
    "confirmed slots take no response. Use cancel_confirmed_interview for a confirmed slot. " +
    "Omit candidacyId to resolve by slot.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    candidacyId: z
      .uuid()
      .optional()
      .describe(
        "Optional selection ID from list_selections selections[].candidacyId. The slot also identifies the selection.",
      ),
    slotId: z.uuid().describe("Interview slot ID from get_selection selection.slots[].slotId."),
    response: interviewSlotResponseSchema,
    availabilityNote: availabilityNoteInputSchema,
  },
  outputSchema: {
    slot: interviewSlotSnapshotSchema.describe(
      "The slot with the person's latest response recorded — the status is untouched " +
        "(the company's confirm, or either side's cancel before the start, moves it).",
    ),
  },
  async handler(input, ctx) {
    // The mismatch pre-check (spec Behavior): the slot must be ONE of the
    // stated parent's own slots — otherwise the pair named (parent-derived
    // jobId) would not be the pair the write lands on.
    // Same not-found shape as the choke's own refusal: a slot of another
    // parent, another organization, or nowhere is ONE indistinguishable answer.
    if (input.candidacyId === undefined) {
      await resolveOwnConversationSlot(ctx, input);
    } else {
      const { candidacy } = await resolveOwnCandidacy(ctx, {
        personId: input.personId,
        candidacyId: input.candidacyId,
      });
      if (!candidacy.slots.some((slot) => slot.id === input.slotId)) {
        throw new ToolRefusedError(
          NO_SUCH_SLOT_MESSAGE,
          { code: "not_found" },
          {
            key: "not_found",
            values: { resource: "interview_slot" },
          },
        );
      }
    }
    // No boundary gate between here and the choke: the person's short-notice
    // period (the interview lead time in `@matchwire/schema`) decides what
    // their own screen offers as a choice and hatches the calendar, and it
    // refuses nobody's accept — the agent's accept IS the screen's accept, the
    // same choke, the same refusals (product canon §2, §5).
    let slot: InterviewSlot;
    try {
      slot = await respondToInterviewSlot(ctx.db, {
        personId: input.personId,
        slotId: input.slotId,
        response: input.response,
        ...(input.availabilityNote === undefined
          ? {}
          : { availabilityNote: input.availabilityNote }),
      });
    } catch (error) {
      // The seam's typed refusals are stable and non-leaky by construction
      // and surface them verbatim.
      if (
        error instanceof InterviewSlotNotFoundError ||
        error instanceof InterviewSlotCancelledError ||
        // A confirmed slot takes no response — the person's verb there is
        // the interview cancel (D-139).
        error instanceof InterviewSlotConfirmedError ||
        // The words ride a declined response only.
        error instanceof InterviewSlotNoteNotAllowedError ||
        error instanceof CandidacyNotActiveError
      ) {
        throw new ToolRefusedError(
          error.message,
          toolErrorPayloadFromDbError(error),
          error instanceof InterviewSlotNotFoundError
            ? { key: "not_found", values: { resource: "interview_slot" } }
            : undefined,
        );
      }
      throw error;
    }
    // Words beside the response become registered availability in the same
    // call (the web decline's twin); no words, nothing read.
    if (slot.candidateAvailabilityNote !== null) {
      await registerAvailabilityNoteForSlot(ctx, {
        personId: input.personId,
        slotId: input.slotId,
      });
    }
    return { slot: toInterviewSlotSnapshot(slot) };
  },
});

export const cancelConfirmedInterviewTool = defineTool({
  kind: "write",
  name: "cancel_confirmed_interview",
  scope: "application",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Cancel a confirmed interview",
  description:
    "Cancel the person's confirmed interview before it starts. Read get_selection first and " +
    "verify the person's intent. There is no undo. The company learns who cancelled and " +
    "when, never why. Its calendar entry is cancelled and it proposes new slots. Optional " +
    "availabilityNote reaches the company verbatim and becomes registered availability that " +
    "filters the next proposal. Use respond_interview_slot to decline a proposal. Started or " +
    "already cancelled interviews cannot be cancelled.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    slotId: z
      .uuid()
      .describe("Confirmed interview slot ID from get_selection selection.slots[].slotId."),
    availabilityNote: availabilityNoteInputSchema,
  },
  outputSchema: {
    slot: interviewSlotSnapshotSchema.describe(
      "The cancelled slot: cancelledAt, cancelledBy = candidate, and the person's words " +
        "(candidateAvailabilityNote) as written.",
    ),
  },
  async handler(input, ctx) {
    // The person's own slot first: someone else's slot and garbage ids are
    // ONE not-found, refused before any write (the respond tool's posture).
    await resolveOwnConversationSlot(ctx, input);
    let slot: InterviewSlot;
    try {
      slot = await cancelInterviewSlotForPerson(ctx.db, {
        personId: input.personId,
        slotId: input.slotId,
        ...(input.availabilityNote === undefined
          ? {}
          : { availabilityNote: input.availabilityNote }),
      });
    } catch (error) {
      if (
        error instanceof InterviewSlotNotFoundError ||
        error instanceof InterviewSlotCancelledError ||
        error instanceof InterviewSlotNotConfirmedError ||
        error instanceof CandidacyNotActiveError ||
        // The same gate and instant as the company's cancel: once the
        // interview has started nothing changes it.
        error instanceof InterviewStartedError
      ) {
        throw new ToolRefusedError(
          error.message,
          toolErrorPayloadFromDbError(error),
          error instanceof InterviewSlotNotFoundError
            ? { key: "not_found", values: { resource: "interview_slot" } }
            : undefined,
        );
      }
      throw error;
    }
    // The words become registered availability in the same call — the
    // respond tool's and the room's rail's twin; no words, nothing read.
    if (slot.candidateAvailabilityNote !== null) {
      await registerAvailabilityNoteForSlot(ctx, {
        personId: input.personId,
        slotId: input.slotId,
      });
    }
    return { slot: toInterviewSlotSnapshot(slot) };
  },
});

export const recordInterviewIntentTool = defineTool({
  kind: "write",
  name: "record_interview_intent",
  scope: "application",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Record the post-interview intent",
  description:
    "Record whether the person will continue or withdraw after an interview. Read " +
    "get_selection and verify the person's intent first. Requires an active selection where " +
    ENDED_INTERVIEW_SLOT_CLAUSE +
    ". Continuing notifies the company. Withdrawing ends selection like " +
    "withdraw_from_selection, with no reason recorded. There is no undo.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    candidacyId: z
      .uuid()
      .describe("Selection ID from list_selections selections[].candidacyId for this interview."),
    slotId: z
      .uuid()
      .describe("Completed interview slot ID from get_selection selection.slots[].slotId."),
    verdict: interviewSlotCandidateVerdictSchema,
  },
  outputSchema: {
    slot: interviewSlotSnapshotSchema.describe(
      "Slot with your answer. Its status stays the same. Withdrawing also ends selection.",
    ),
  },
  async handler(input, ctx) {
    // The mismatch pre-check (the respond_interview_slot posture): the slot
    // must be ONE of the input candidacy's own slots — otherwise the pair
    // named (candidacy-derived jobId) would not be the pair the write lands
    // on. Same not-found shape as the choke's own refusal.
    const { candidacy } = await resolveOwnCandidacy(ctx, input);
    if (!candidacy.slots.some((slot) => slot.id === input.slotId)) {
      throw new ToolRefusedError(
        NO_SUCH_SLOT_MESSAGE,
        { code: "not_found" },
        {
          key: "not_found",
          values: { resource: "interview_slot" },
        },
      );
    }
    let slot: InterviewSlot;
    try {
      slot = await recordCandidateInterviewVerdict(ctx.db, {
        gpc: ctx.profileGpc,
        personId: input.personId,
        slotId: input.slotId,
        verdict: input.verdict,
      });
    } catch (error) {
      if (
        error instanceof InterviewSlotNotFoundError ||
        error instanceof InterviewNotDoneError ||
        error instanceof CandidacyNotActiveError
      ) {
        throw new ToolRefusedError(
          error.message,
          toolErrorPayloadFromDbError(error),
          error instanceof InterviewSlotNotFoundError
            ? { key: "not_found", values: { resource: "interview_slot" } }
            : undefined,
        );
      }
      throw error;
    }
    return { slot: toInterviewSlotSnapshot(slot) };
  },
});
