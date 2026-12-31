import { isoDatetimeSchema } from "@matchwire/schema";
import {
  AgreementRefusedError,
  answerAgreement,
  type CandidateAgreementDetail,
  getAgreementForPerson,
  getPersonToken,
  recordAgreement,
} from "@matchwire/db";
import {
  agreementAnswerSchema,
  type CandidateAgreementOutput,
  candidateAgreementOutputSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import { FIRST_MOVE_ANCHOR } from "./guidance";
import { noSuchPair } from "./interest-tools";
import { requireKnownPerson } from "./profile-tools";
import { MEMBER_PERSON_ID, CONNECTED_PERSON_ID, defineTool, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * The agreement tools (ADR-0229) — terms agreed independently of
 * any job posting, over the SAME `@matchwire/db` seam the employer chat and
 * the Decisions seat call (`recordAgreement` / `answerAgreement` /
 * `getAgreementForPerson`), so agents and humans observe identical semantics
 * (product canon §2, §3 6., §5):
 *
 * - **The company records the fact** in the pair's chat: no terms, no
 *   message — one row and one notification to the candidate.
 * - **The candidate answers in Decisions**: proceed makes the agreement the
 *   chat's topic (history keeps only the sentence that it is independent of
 *   any posting); decline records nothing in history and lets the company
 *   record again.
 * - **Actor = the human principal** on both faces: the employer arm names
 *   the staff member on the chat, the candidate arm the person.
 */

const NO_AGREEMENT_MESSAGE = "no agreement of this person by that id";

/** ISO-string mirror of the seat read (compile pin: db type in, schema type out). */
function toAgreementOutput(detail: CandidateAgreementDetail): CandidateAgreementOutput {
  return {
    agreementId: detail.agreementId,
    companyName: detail.companyName,
    threadId: detail.threadId,
    recordedAt: detail.recordedAt.toISOString(),
    answered: detail.answer !== null,
    answer: detail.answer,
    answeredAt: detail.answeredAt?.toISOString() ?? null,
  };
}

/** The seam's typed refusal passes through verbatim; anything else is the registry's. */
function refusedAgreement(error: unknown): never {
  if (error instanceof AgreementRefusedError) {
    throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
  }
  throw error;
}

export const recordAgreementTool = defineTool({
  kind: "write",
  name: "record_agreement",
  scope: "thread",
  realm: "employer",
  subject: { field: "actorPersonId", binding: "ifBoundElseMember" },
  title: "Record that terms were agreed independently of a job posting",
  description:
    "Record, on one of your open chats, that the company and the candidate agreed " +
    "on terms independent of any job posting. No terms or message are saved. " +
    "The candidate chooses whether to proceed or decline in Decisions. " +
    "The staff member you act for must be an owner or interviewer " +
    "of the chat's routing job, or an admin who can see that job (the agreement's recorder or " +
    "an admin on a chat that never had a job topic): whoever may " +
    "reply_to_candidate may record. Refuses thread_not_found / thread_closed / " +
    "not_employer_participant (the actor is the candidate in the chat) / not_thread_staff / " +
    "candidate_not_found / already_recorded (a record already awaits the answer) / " +
    "already_agreed (the chat's topic is already the agreed terms); every refusal writes nothing.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    actorPersonId: z.uuid().describe(MEMBER_PERSON_ID),
    threadId: z.uuid().describe("Chat ID from list_employer_threads threads[].threadId."),
  },
  outputSchema: {
    agreementId: z.uuid().describe("ID of the agreement recorded in this chat."),
    recordedAt: isoDatetimeSchema().describe("When it was recorded (ISO 8601, UTC)."),
    notificationsPublished: z
      .boolean()
      .describe("False if notification failed. The agreement was recorded."),
  },
  async handler(input, ctx) {
    try {
      const result = await recordAgreement(ctx.db, employerViewer(ctx.viewer), {
        actorPersonId: input.actorPersonId,
        threadId: input.threadId,
      });
      return {
        agreementId: result.agreementId,
        recordedAt: result.recordedAt.toISOString(),
        notificationsPublished: result.notificationsPublished,
      };
    } catch (error) {
      return refusedAgreement(error);
    }
  },
});

export const getAgreementTool = defineTool({
  kind: "read",
  name: "get_agreement",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Read one agreement record",
  description:
    "Read a company's record of agreed terms independent of a job. " +
    FIRST_MOVE_ANCHOR +
    " get_patrol_digest for the agreement id. The record shows the company, time and chat. " +
    "It omits the terms. Use answer_agreement while answered is false.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    agreementId: z
      .uuid()
      .describe("Agreement ID from get_patrol_digest, in ref for an agreement decision."),
  },
  outputSchema: {
    agreement: candidateAgreementOutputSchema,
  },
  async handler(input, ctx) {
    await requireKnownPerson(ctx, input.personId);
    const detail = await getAgreementForPerson(ctx.db, input);
    if (detail === null) {
      throw new ToolRefusedError(
        NO_AGREEMENT_MESSAGE,
        { code: "not_found" },
        { key: "not_found", values: { resource: "agreement" } },
      );
    }
    return { agreement: toAgreementOutput(detail) };
  },
});

export const answerAgreementTool = defineTool({
  kind: "write",
  name: "answer_agreement",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Answer an agreement record",
  description:
    "Answer a company's record of terms agreed independently of any job posting, as the " +
    "person. proceed: the chat's topic becomes the agreed terms and the company is notified; " +
    "history keeps only the sentence that the agreement is independent of any job posting. " +
    "Nothing of the terms is recorded. decline: records nothing in history and notifies " +
    "nobody; the company may record again. The answer is written once. Refuses " +
    "no_open_agreement when no record of this person by that id awaits an answer, and " +
    "thread_closed when the chat is a closed record.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    agreementId: z
      .uuid()
      .describe("Agreement ID from get_patrol_digest, in ref for an agreement decision."),
    answer: agreementAnswerSchema,
  },
  outputSchema: {
    answer: agreementAnswerSchema,
    topicSwitched: z
      .boolean()
      .describe("true iff the chat's topic moved to this agreement (a proceed on an open chat)."),
    threadId: z.uuid().describe("ID of the chat where the company recorded the agreement."),
    notificationsPublished: z
      .boolean()
      .describe("False if notification failed. The answer was saved."),
  },
  async handler(input, ctx) {
    const personToken = await getPersonToken(ctx.db, input.personId);
    if (personToken === null) {
      throw noSuchPair();
    }
    try {
      const result = await answerAgreement(ctx.db, {
        personToken,
        agreementId: input.agreementId,
        answer: input.answer,
      });
      return {
        answer: result.answer,
        topicSwitched: result.topicSwitched,
        threadId: result.threadId,
        notificationsPublished: result.notificationsPublished,
      };
    } catch (error) {
      return refusedAgreement(error);
    }
  },
});
