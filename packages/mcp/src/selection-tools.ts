import {
  CANDIDATE_VIEWER,
  type CandidacyDetail,
  type CandidacyListEntry,
  CandidacyRefusedError,
  endSelection,
  getCandidacyForPerson,
  getPersonToken,
  InvalidCandidacyTransitionError,
  listCandidaciesForPerson,
  transitionCandidacy,
  type TransitionCandidacyResult,
} from "@matchwire/db";
import {
  type CandidacyDetailOutput,
  type CandidacyListEntryOutput,
  candidacyDetailSchema,
  candidacyListEntrySchema,
  candidacySnapshotSchema,
  candidacyTransitionEventSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { toCandidacySnapshot, toInterviewSlotSnapshot, toTransitionEvent } from "./candidacy-view";
import {
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
  pageFromArray,
} from "./pagination";
import { CONNECTED_PERSON_ID, defineTool, type ToolContext, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Selection MCP tools mirror the candidate's selection-record UI over the
 * same `@matchwire/db` choke points (`transitionCandidacy` / the two
 * candidate-own read models) — nothing here writes `requisitions` /
 * `candidacies` / `candidacy_transitions` directly, and no handler
 * re-implements the machine: agents and humans observe identical semantics
 * (ADR-0089). No tool here opens a selection record to RUN: the only entrance
 * to a running one is the employer's first interview-slot proposal on a
 * mutual pair with a conversation (`docs/product-canon.md` §8), so this
 * surface reads and withdraws the records the interest loop opened. The one
 * exception ends what it opens: a withdrawal from agreed terms that no
 * interview was proposed on yet (`agreementId`) writes the record and its
 * withdrawal in one transaction (ADR-0229 §4). "Selection" is the canon's
 * word (§7): the record's opening state stays `applied` and its `appliedAt`
 * column stays — the vocabulary the tools speak is the record, not a
 * separate application move.
 *
 * - **The candidate's connection only** (ADR-0171): these act as the person,
 *   and the company's side of the same record has its own tools
 *   (`pipeline-tools.ts`).
 * - **Writes are decided by the credential alone** (scope + persona binding,
 *   ADR-0105), whether the record's seat is a job or the agreed terms
 *   (ADR-0229).
 * - **The contract carries the seat as the db reads resolve it**: `jobId` or
 *   `agreementId`, exactly one; nothing here narrows a record away by seat.
 * - **The candidacy resolves as the person's own BEFORE any write**, under any
 *   employer (a candidate belongs to no organization, ADR-0070): unknown,
 *   someone else's, and garbage ids refuse identically and write nothing with
 *   no existence oracle.
 * - **The only reachable edge is `active → withdrawn`**, fixed server-side:
 *   no tool input accepts a target state, so the employer pipeline moves stay
 *   structurally unreachable from this candidate-facing surface.
 * - **The actor is the human principal** (`getPersonToken(personId)`), never
 *   the credential's `viewerToken`, matching the web withdrawal action.
 */

/** Stable refusal for a candidacy ref the caller cannot see — identical for nonexistent, garbage, and someone else's. */
const NO_SUCH_SELECTION_MESSAGE = "no such person or selection record";

/** ISO-string mirror of one selection-list row (compile pin) — the seat as the db read resolves it. */
function toCandidacyListEntry(entry: CandidacyListEntry): CandidacyListEntryOutput {
  return {
    candidacyId: entry.candidacyId,
    jobId: entry.jobId,
    agreementId: entry.agreementId,
    state: entry.state,
    profileVersion: entry.profileVersion,
    endedBeforeStart: entry.openedOnlyToBeEnded,
    appliedAt: entry.appliedAt.toISOString(),
    stateChangedAt: entry.stateChangedAt.toISOString(),
    jobTitle: entry.jobTitle,
    jobPublished: entry.jobPublished,
  };
}

/** ISO-string mirror of the detail read model (compile pin). */
function toCandidacyDetail(detail: CandidacyDetail): CandidacyDetailOutput {
  return {
    ...toCandidacyListEntry(detail),
    threadId: detail.threadId,
    transitions: detail.transitions.map(toTransitionEvent),
    slots: detail.slots.map(toInterviewSlotSnapshot),
  };
}

/** The one refusal for a selection record the person cannot reach, whenever it is found missing. */
function noSuchSelection(): ToolRefusedError {
  return new ToolRefusedError(
    NO_SUCH_SELECTION_MESSAGE,
    { code: "not_found" },
    { key: "not_found", values: { resource: "person_or_selection" } },
  );
}

/**
 * Resolve the person and their OWN candidacy BEFORE any write: nonexistent,
 * someone else's, and garbage ids all refuse with ONE identical stable
 * message. Shared with the slot-response and interview-intent tools
 * (candidate-slot-tools.ts), which resolve the SAME candidacy-derived seat.
 */
export async function resolveOwnCandidacy(
  ctx: ToolContext,
  input: { personId: string; candidacyId: string },
): Promise<{ personToken: string; candidacy: CandidacyDetail }> {
  const personToken = await getPersonToken(ctx.db, input.personId);
  if (personToken === null) throw noSuchSelection();
  const candidacy = await getCandidacyForPerson(ctx.db, input);
  if (candidacy === null) throw noSuchSelection();
  return { personToken, candidacy };
}

/**
 * Exactly one of `candidacyId` / `agreementId` — both or neither is a caller
 * bug, refused before the handler. Only the two arms are read here; every
 * other field keeps the input schema's own bounds (`passthrough`, ADR-0153).
 */
const withdrawTargetInput = z
  .object({ candidacyId: z.uuid().optional(), agreementId: z.uuid().optional() })
  .passthrough()
  .refine((input) => (input.candidacyId === undefined) !== (input.agreementId === undefined), {
    message: "exactly one of candidacyId or agreementId is required",
  });

export const withdrawFromSelectionTool = defineTool({
  kind: "write",
  name: "withdraw_from_selection",
  scope: "application",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Withdraw from a selection",
  description:
    "Withdraw the person from their OWN selection record: the one candidate-reachable edge " +
    "(active → withdrawn), fixed server-side; employer pipeline moves are not reachable from " +
    "this surface. Read the person's selection records with list_selections first to pick " +
    "the candidacyId. Agreed terms the person answered proceed to are a selection from that " +
    "answer on, also before the company proposed any interview, when list_selections has no " +
    "record of them yet: pass agreementId instead of candidacyId to withdraw from those " +
    "terms. A withdrawal is final and the company is not notified of it. After a withdrawal " +
    "from agreed terms the company can propose no interview on them. " +
    "The transition's actor is recorded as the person, never the credential.",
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
        "Selection ID from list_selections selections[].candidacyId. Supply either this or agreementId.",
      ),
    agreementId: z
      .uuid()
      .optional()
      .describe(
        "Agreement ID from list_selections selections[].agreementId or a chat topic in list_conversations. Use only after proceeding. Supply either this or candidacyId.",
      ),
  },
  outputSchema: {
    selection: candidacySnapshotSchema,
    transition: candidacyTransitionEventSchema.describe(
      "Change from the previous stage to withdrawn, made by the candidate.",
    ),
  },
  refineInput: (input) => {
    withdrawTargetInput.parse(input);
    return input;
  },
  async handler(input, ctx) {
    if (input.candidacyId === undefined) {
      // The agreed-terms arm (`refineInput` proved the id present): the seam
      // ends the running record, or opens one and ends it when the terms
      // hold none yet. Another person's terms, terms not answered proceed
      // and a garbage id are the one refusal the record arm gives.
      const agreementId = input.agreementId ?? "";
      const personToken = await getPersonToken(ctx.db, input.personId);
      if (personToken === null) throw noSuchSelection();
      try {
        const ended = await endSelection(
          ctx.db,
          { side: "candidate", personId: input.personId },
          { seat: { kind: "agreement", agreementId }, actorToken: personToken },
        );
        return {
          selection: toCandidacySnapshot(ended.candidacy, { jobId: null, agreementId }),
          transition: toTransitionEvent(ended.transition),
        };
      } catch (error) {
        if (error instanceof CandidacyRefusedError && error.reason === "agreement_not_available") {
          throw noSuchSelection();
        }
        if (
          error instanceof InvalidCandidacyTransitionError ||
          error instanceof CandidacyRefusedError
        ) {
          throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
        }
        throw error;
      }
    }
    const candidacyId = input.candidacyId;
    const { personToken, candidacy } = await resolveOwnCandidacy(ctx, {
      personId: input.personId,
      candidacyId,
    });
    let result: TransitionCandidacyResult;
    try {
      // `to` is fixed HERE — the tool IS the edge: every other target state
      // stays structurally unreachable from this surface.
      result = await transitionCandidacy(ctx.db, CANDIDATE_VIEWER, {
        candidacyId,
        to: "withdrawn",
        actorToken: personToken,
      });
    } catch (error) {
      // A record gone between the check above and this write is the record
      // the check would not have found: the same kind and the same words, so
      // the answer to one input does not depend on when it was read.
      if (error instanceof CandidacyRefusedError && error.reason === "candidacy_not_found") {
        throw noSuchSelection();
      }
      // Already-terminal (invalid edge) surfaces verbatim — stable and
      // non-leaky by construction.
      if (
        error instanceof InvalidCandidacyTransitionError ||
        error instanceof CandidacyRefusedError
      ) {
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
      }
      throw error;
    }
    return {
      selection: toCandidacySnapshot(result.candidacy, {
        jobId: candidacy.jobId,
        agreementId: candidacy.agreementId,
      }),
      transition: toTransitionEvent(result.transition),
    };
  },
});

const OFFER_REPLY =
  "For offer replies, follow company instructions or use reply_to_conversation in an open, authorized chat. " +
  "Otherwise await contact. Only the company records acceptance. Neither chat nor record_interview_intent records it. " +
  "Use withdraw_from_selection to end selection.";

export const listSelectionsTool = defineTool({
  kind: "read",
  name: "list_selections",
  scope: "application",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "List a person's selection records",
  description:
    "List selections, latest change first. " +
    "Start with this for state, pinned profile version and job publication. " +
    "If endedBeforeStart, report only that it ended before a slot proposal. " +
    LAST_PAGE_SENTENCE +
    " " +
    OFFER_REPLY,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    selections: z
      .array(candidacyListEntrySchema)
      .describe("Your selections, most recent stage change first."),
    nextCursor: nextCursorOutput,
  },
  async handler({ personId, limit, cursor }, ctx) {
    const entries = await listCandidaciesForPerson(ctx.db, CANDIDATE_VIEWER, personId);
    const page = pageFromArray(entries, { limit, cursor, cursorKey: (entry) => entry.candidacyId });
    return { selections: page.items.map(toCandidacyListEntry), nextCursor: page.nextCursor };
  },
});

export const getSelectionTool = defineTool({
  kind: "read",
  name: "get_selection",
  scope: "application",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Get one selection record with its timeline",
  description:
    "Read history and slots. " +
    "Start with list_selections. " +
    "Use get_conversation for open chats. " +
    "Check replies before respond_interview_slot. " +
    "If endedBeforeStart, report only that it ended before a slot proposal. " +
    OFFER_REPLY,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    candidacyId: z.uuid().describe("Selection ID from list_selections selections[].candidacyId."),
  },
  outputSchema: {
    selection: candidacyDetailSchema,
  },
  async handler(input, ctx) {
    const detail = await getCandidacyForPerson(ctx.db, input);
    if (detail === null) throw noSuchSelection();
    return { selection: toCandidacyDetail(detail) };
  },
});
