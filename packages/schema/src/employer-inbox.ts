import { isoDatetimeSchema } from "./iso-datetime";
import { MESSAGE_BODY_MAX_LENGTH } from "./string-limits";
import { z } from "zod";
import { writtenBy } from "./text-author";
import { slotProposalSchema } from "./slot-proposal";
import { agreementAnswerSchema } from "./agreement";
import { sharedContactsSchema } from "./disclosure";
import { interviewSlotResponseSchema, interviewSlotStatusSchema } from "./interview-slot";
import { disclosedMaterialSchema, materialRequestSchema } from "./material-request";
import {
  conversationMessageSchema,
  pairProposalOutputSchema,
  proposalRequestOutputSchema,
  threadTopicSchema,
} from "./conversation-inbox";
import { threadWorkStatusSchema } from "./thread-workstate";

/**
 * MCP-boundary output mirrors for the employer thread-inbox tools:
 * Zod contracts for `list_employer_threads` / `get_employer_thread` /
 * `reply_to_candidate` / `save_thread_workstate`, mirroring the
 * `@matchwire/db` employer-inbox read-model shapes (`EmployerThreadEntry`,
 * `EmployerThreadDetail`, `EmployerThreadStatusCounts`, the
 * `ThreadWorkstate` row). This package cannot depend on `@matchwire/db`, so
 * the compile pin lives at the consumer: `@matchwire/mcp`'s typed conversion
 * functions read the rows, so a field that they read and that the row loses
 * is a type error. The mirrors leave out some fields of the rows. Message
 * rows share `conversationMessageSchema` — both surfaces
 * render the SAME `messages` row shape (ADR-0069's one spine). `Date` → ISO
 * string at the MCP boundary. Additive exports only.
 */

/** Mirror of `@matchwire/db`'s `EmployerThreadWorkstate` (the zero-filled team triage state). */
export const employerThreadWorkstateSchema = z
  .strictObject({
    status: threadWorkStatusSchema,
    assigneePersonId: z
      .uuid()
      .nullable()
      .describe("Assigned staff member's ID, null if unassigned or the account is gone."),
    assigneeName: writtenBy("company", z.string())
      .nullable()
      .describe("The assignee's display name; null when unassigned or once that person is erased."),
  })
  .describe(
    "The team's private chat status and assignment. A new chat is open and unassigned. Candidates cannot see either setting.",
  );

/** Mirror of `@matchwire/db`'s `EmployerThreadEntry` (one row of the employer inbox). */
export const employerThreadEntrySchema = z
  .strictObject({
    threadId: z.uuid().describe("Chat ID for reading this discussion or replying."),
    jobId: z
      .uuid()
      .nullable()
      .describe("The job ID if the chat's current topic is a job, otherwise null."),
    jobTitle: writtenBy("company", z.string())
      .nullable()
      .describe("Current job title, null if the job is gone or the chat has no job."),
    jobPublished: z.boolean().describe("True if the job is still published."),
    candidatePersonId: z
      .uuid()
      .nullable()
      .describe("Candidate's person ID, null if the account is gone."),
    candidateName: writtenBy("candidate", z.string())
      .nullable()
      .describe("The candidate's display name; null once that person is erased."),
    employerParticipantPersonId: z
      .uuid()
      .nullable()
      .describe(
        "ID of the staff member present when mutual interest opened this chat, null after account deletion. Check viewerCanReply to learn whether you can reply now.",
      ),
    messageCount: z.int().nonnegative().describe("Message count for this chat."),
    latestMessageAt: isoDatetimeSchema()
      .nullable()
      .describe(
        "When the latest message arrived (ISO 8601, UTC); null when every message has been " +
          "erased with its author.",
      ),
    snippet: writtenBy("either", z.string())
      .nullable()
      .describe("Preview of the latest message. Null if no message text remains."),
    receivedAt: isoDatetimeSchema().describe("When this chat opened (ISO 8601, UTC)."),
    topic: threadTopicSchema
      .nullable()
      .describe(
        "The current job or agreed terms for this chat. Null until a topic is set. Each candidate has one chat with the company.",
      ),
    earlierTopics: z
      .array(threadTopicSchema)
      .describe("The chat's earlier topics, newest first, one per topic, never the current one."),
    workstate: employerThreadWorkstateSchema,
    proposalRequestedAt: isoDatetimeSchema()
      .nullable()
      .describe(
        "When the candidate asked for another job, null if no request is open. The next proposal visible to the reader closes the request.",
      ),
  })
  .describe(
    "Chat in the company inbox, with its status, assignment and indications of a removed posting or account.",
  );
export type EmployerThreadEntryOutput = z.infer<typeof employerThreadEntrySchema>;

/**
 * Mirror of `@matchwire/db`'s `EmployerThreadInterviewSlot`: one interview slot of
 * the thread's (job, person) pair — the slots hanging off the pair's
 * selection record, which the room's first proposal opened. Deliberately
 * LEAN — status, times, and the candidate's RESPONSE only. The counterpart's
 * `availability_slots` contents never appear here (E18: responses are the
 * only disclosure), and the post-interview verdict pair stays the pipeline's
 * surface, so it has no field here.
 */
export const employerThreadInterviewSlotSchema = z
  .strictObject({
    id: z.uuid().describe("Interview slot ID for confirmation or cancellation."),
    status: interviewSlotStatusSchema,
    startsAt: isoDatetimeSchema().describe("When the slot starts, ISO 8601 datetime (UTC)."),
    endsAt: isoDatetimeSchema()
      .nullable()
      .describe("When the slot ends, ISO 8601 datetime (UTC); null when open-ended."),
    candidateResponse: interviewSlotResponseSchema
      .nullable()
      .describe(
        "The candidate's latest response: accepted, declined, or null (no response yet). " +
          "A declined slot refuses confirmation until the response changes.",
      ),
    respondedAt: isoDatetimeSchema()
      .nullable()
      .describe("When the latest response was recorded, ISO 8601 (UTC); null when unresponded."),
    confirmedAt: isoDatetimeSchema()
      .nullable()
      .describe("When the slot was confirmed, ISO 8601 (UTC); null while unconfirmed."),
  })
  .describe(
    "Interview time, scheduling status and candidate response for this chat. Neither party can see the other's availability.",
  );

/** The pair's latest agreement record that exists for the reader of the employer thread — the fact and the answer, no terms. */
export const pairAgreementSchema = z
  .strictObject({
    id: z.uuid().describe("ID of this agreement on terms independent of a job."),
    recordedAt: isoDatetimeSchema().describe("When the company recorded it (ISO 8601, UTC)."),
    answer: agreementAnswerSchema
      .nullable()
      .describe("The candidate's answer; null while the record awaits it."),
    answeredAt: isoDatetimeSchema()
      .nullable()
      .describe("When the candidate answered; null while open."),
  })
  .describe(
    "The pair's latest agreement record that exists for the reader: recorded when, answered how. Nothing of the terms.",
  );

/**
 * One message of the employer thread view: the shared message row plus the
 * SIDE it was written from. The company's side may be any staff member the
 * voice predicate admits (the job's owners and interviewers, the admins who
 * can see it), so comparing senderPersonId with
 * employerParticipantPersonId no longer tells the sides apart.
 */
export const employerThreadMessageSchema = conversationMessageSchema
  .extend({
    senderSide: z
      .enum(["candidate", "employer"])
      .describe(
        "Message author. candidate means the candidate, employer any staff member allowed to reply.",
      ),
  })
  .describe("One chat message and which side sent it.");

export const employerThreadDetailSchema = z
  .strictObject({
    ...employerThreadEntrySchema.shape,
    viewerCanReply: z
      .boolean()
      .describe(
        "Whether the credential's own person may write as the company in this chat — assigned staff (owner or interviewer) of the chat's routing job (its current job topic, or the job it last had as a topic), or an admin who can see that job; on a chat that never had a job topic, the staff member who recorded the agreement or an admin. False for a person-less credential. reply_to_candidate and record_agreement use the same rule for senderPersonId / actorPersonId.",
      ),
    messages: z
      .array(employerThreadMessageSchema)
      .describe("Messages in chronological order, sorted by ID for ties."),
    interviewSlots: z
      .array(employerThreadInterviewSlotSchema)
      .describe(
        "Interview slots for this selection, earliest first. Empty before the first proposal or without a selection.",
      ),
    pairMutual: z
      .boolean()
      .describe(
        "Whether interest is mutual for this job. The company needs mutual interest to propose an interview from the chat.",
      ),
    openedByMutualAt: isoDatetimeSchema()
      .nullable()
      .describe(
        "When mutual interest opened this chat (ISO 8601, UTC). Null for other openings, a chat without a topic or a deleted candidate.",
      ),
    agreement: pairAgreementSchema
      .nullable()
      .describe(
        "Latest agreement independent of any posting that this staff member can see. Null if none is visible or the candidate is gone. An unanswered agreement prevents another. After decline the company can record again. After proceed the agreement becomes the chat topic. The terms themselves stay private.",
      ),
    proposals: z
      .array(pairProposalOutputSchema)
      .describe(
        "The organization's proposals AFTER this chat opened, one bundle per proposal instant, " +
          "oldest first — the chat's one-line proposal events, read as your credential's " +
          "person: the jobs of a bundle are the ones that person can see (with no person, the " +
          "jobs the whole staff reads), and a bundle with none of them and no terms is not " +
          "listed; propose_jobs from the chat adds one. A proposal " +
          "that opened the chat is the opening's fact, never listed here; empty once the " +
          "candidate is erased.",
      ),
    proposalRequest: proposalRequestOutputSchema
      .nullable()
      .describe(
        "The candidate's OPEN request for another job (the entry's proposalRequestedAt with its " +
          "id); null when none is open or the candidate is erased. Open until a proposal the " +
          "caller can read answers it: propose_jobs from this chat (jobs or terms) closes it; " +
          "no answer verb exists.",
      ),
    proposalRequests: z
      .array(proposalRequestOutputSchema)
      .describe(
        "The request lines of the caller's page of this chat, oldest first, closed ones " +
          "included — the chat's one-line request events; empty once the candidate is erased.",
      ),
    // The pair's material state — additive optional fields per
    // the contracts Parallel-Change rules.
    materialRequests: z
      .array(materialRequestSchema)
      .optional()
      .describe(
        "Material requests in this chat, newest first, including declines. Absent if the chat has no topic, the candidate is gone or the company has no basis to request materials.",
      ),
    disclosedMaterials: z
      .array(disclosedMaterialSchema)
      .optional()
      .describe(
        "The candidate materials the per-material disclosure gate currently opens toward this " +
          "organization — metadata only. Absent when nothing is disclosed.",
      ),
    // The contact values the candidate shared — the same additive optional
    // discipline; absent whole on a subjectless thread, once the candidate is
    // erased, or when neither channel is open.
    sharedContacts: sharedContactsSchema.optional(),
    // The slot-proposal overlap (D-139) — additive optional; absent
    // whole on a subjectless thread or once the candidate is erased.
    slotProposal: slotProposalSchema.optional(),
    interviewDraft: z
      .strictObject({
        body: writtenBy("matchwire", z.string().min(1).max(MESSAGE_BODY_MAX_LENGTH)),
        source: z.strictObject({
          kind: z.literal("interview_confirmed"),
          occurredAt: isoDatetimeSchema(),
        }),
      })
      .optional()
      .describe(
        "A suggested reply for the staff member who confirmed the interview. Read or edit it before sending.",
      ),
  })
  .describe("The company's chat with its messages in chronological order and interview details.");
export type EmployerThreadDetailOutput = z.infer<typeof employerThreadDetailSchema>;

/** Mirror of `@matchwire/db`'s `EmployerThreadStatusCounts` (the zero-filled tab histogram). */
export const employerThreadCountsSchema = z
  .strictObject({
    total: z
      .int()
      .nonnegative()
      .describe("Every thread of the organization (the sum of the statuses)."),
    open: z
      .int()
      .nonnegative()
      .describe("Open, including chats whose status the team has never set."),
    in_progress: z.int().nonnegative().describe("In progress."),
    closed: z.int().nonnegative().describe("Closed."),
  })
  .describe(
    "Zero-filled per-status thread counts for the WHOLE organization: display-only triage " +
      "context — they never drive pagination and ignore the call's cursor/status arguments.",
  );
export type EmployerThreadCountsOutput = z.infer<typeof employerThreadCountsSchema>;

/** Mirror of the saved `thread_workstates` row (`save_thread_workstate`'s result). */
export const savedThreadWorkstateSchema = z
  .strictObject({
    threadId: z.uuid().describe("ID of the chat whose status changed."),
    status: threadWorkStatusSchema,
    assigneePersonId: z
      .uuid()
      .nullable()
      .describe("Assigned staff member's ID after the change, null if unassigned."),
    updatedAt: isoDatetimeSchema().describe(
      "When the staff last updated this chat's status or assignment (ISO 8601, UTC).",
    ),
  })
  .describe("Saved chat status and assignment. Omitted fields keep their previous values.");
export type SavedThreadWorkstateOutput = z.infer<typeof savedThreadWorkstateSchema>;
