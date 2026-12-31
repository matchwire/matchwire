import {
  candidateDisplayName,
  resolveCandidateIdentitiesByPersonIds,
} from "./candidate-visibility";
import { UUID_PATTERN } from "./ids";
import {
  type JobPostingViewer,
  staffThreadPeriodsSql,
  threadEmployerVoiceSql,
  threadInstantReadableSql,
  threadJobVisibleSql,
  threadReadableBirthSql,
  threadReadableSql,
} from "./job-visibility";
import {
  type CandidacyState,
  type DisclosureContext,
  type InterviewSlotCancelledBy,
  type InterviewSlotCandidateVerdict,
  type InterviewSlotEmployerVerdict,
  type InterviewSlotResponse,
  type InterviewSlotStatus,
  resolveInterestState,
  THREAD_WORK_STATUSES,
  type ThreadParticipantRole,
  type ThreadWorkStatus,
} from "@matchwire/schema";
import { and, asc, desc, eq, inArray, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  InvalidCursorError,
  PG_TIMESTAMPTZ_TEXT_PATTERN,
  translateCursorCast,
} from "./candidate-profile";
import { replyArmCore, replyRouting } from "./decision-queue";
import { interestRenewedAfter, toInterestEvent } from "./interest-events";
import { listPairProposalsSince, type PairProposal } from "./interests";
import { listThreadTopics } from "./messaging";
import {
  candidacies,
  interests,
  interviewSlots,
  jobs,
  type Message,
  messages,
  persons,
  requisitions,
  threadParticipants,
  threads,
  threadWorkstates,
} from "./schema";
import { latestAgreementForPair, type PairAgreementState } from "./agreements";
import {
  type AgreedTermsSelection,
  listAgreedTermsSelections,
  listMutualJobSelections,
  type MutualJobSelection,
} from "./candidacies";
import { readAgreementSeatAs } from "./seat-staff";
import {
  listProposalRequests,
  openProposalRequestForPair,
  openProposalRequestsByThread,
  type ProposalRequestRef,
} from "./proposal-requests";
import { foldThreadTopics, type ThreadTopicView, topicJobId, topicJobIds } from "./thread-topics";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

const EMPLOYER_THREADS_PAGE_MAX_LIMIT = 100;

/**
 * The employer message-inbox read model is a read-only view over the shared thread spine plus the
 * `thread_workstates` join. Its single-management-view predicate is organization-wide: all threads of the organization,
 * with no subject or role filter. Stage1 threads are all candidate⇔employer conversations, and the employer
 * inbox manages every conversation the organization owns.
 *
 * Invariants shared with `conversation-inbox.ts`:
 * - Every read takes a mandatory {@link DisclosureContext} and scopes `organization_id = context.organizationId`
 *   (ADR-0067) — cross-organization is absent, not an error, and the getter's not-found is ONE indistinguishable
 *   `null`.
 * - Message bodies are erasable content rendered at read time — the snippet is derived per read and never
 *   copied anywhere (ADR-0069).
 * - An absent workstate row zero-fills to `open` + unassigned, so no row is equivalent to unanswered.
 * - Reads log NO impressions (direct conversations are operational data, not ranked exposure under ADR-0072).
 * - The thread DETAIL reads the pair's `interests` rows. The candidate's own rows and negative verbs never
 *   surface (ADR-0084): the detail returns facts folded from them, such as `pairMutual` — the precondition
 *   `proposeConversationInterviewSlot` requires and whose typed refusal already discloses the same fact to this
 *   caller — and the company's own proposals.
 *
 * A chat is read PERIOD BY PERIOD (ADR-0149, ADR-0177): the list, the counts and the detail serve a staff
 * subject the periods whose job that subject can see (`staffThreadPeriodsSql`), and nothing of the others —
 * no message, no topic, no row of this chat or of the pair's proposals dated inside them, no sign that they exist. A chat with no such period is
 * absent, as before. Two kinds of reader follow, and they are told apart by the LAST period alone
 * (`threadJobVisibleSql`): one who reads the chat's current topic acts on it as before; one who reads only
 * earlier periods holds a RECORD — the row is fixed at `closed` and unassigned, {@link getEmployerThread}
 * (the read every write checks first) answers `null`, and {@link readEmployerThreadRecord} is the one read
 * that returns it.
 */

/**
 * This type selects the staff visibility rules for an organization-scoped inbox. It
 * cannot establish the caller's identity. A bare person ID could silently substitute a
 * candidate for a staff member. Reuse the staff variant so new visibility requirements
 * reach inbox reads too (ADR-0149).
 */
export type EmployerInboxViewer = Extract<JobPostingViewer, { side: "staff" }>;

/**
 * The bound arm, for the reads whose answer is empty by construction for a person-less caller — the
 * "assigned to you" set has no meaning without a person. Absent by TYPE rather than by a runtime branch
 * nobody can see.
 */
export type BoundEmployerInboxViewer = EmployerInboxViewer & { personId: string };

/**
 * Name the staff subject at the call site, so "this id belongs to the organization's own staff" is a
 * greppable assertion the caller makes rather than a positional argument's silence. Generic in the
 * person id so a bound caller keeps its {@link BoundEmployerInboxViewer} narrowing.
 */
export function staffInboxViewer<PersonId extends string | null>(
  personId: PersonId,
): { side: "staff"; personId: PersonId } {
  return { side: "staff", personId };
}

/**
 * The work status a reader of the record is served, whatever the row holds: the chat's live triage belongs
 * to the staff of its current topic, so the record sits under completed conversations, unassigned, and never moves.
 */
const RECORD_WORK_STATUS: ThreadWorkStatus = "closed";

/** List-preview snippet length (presentation cap — bodies render in full on the thread view). */
const SNIPPET_MAX_LENGTH = 80;

/** The thread's zero-filled team workstate (absent row ⇔ `open`, unassigned). */
export interface EmployerThreadWorkstate {
  status: ThreadWorkStatus;
  assigneePersonId: string | null;
  /** The assignee's display name; null when unassigned or once that person is erased. */
  assigneeName: string | null;
}

/** One thread on the employer inbox (`/messages`). */
export interface EmployerThreadEntry {
  threadId: string;
  /** The thread's job subject ref, when `subject_kind = 'job'`; null on a subjectless thread. */
  jobId: string | null;
  /** Null when the job row is gone, because capture can outlive it, or the thread is subjectless. */
  jobTitle: string | null;
  /** Published ⇔ true (ADR-0082 visibility fact) — false renders a posting-ended marker. */
  jobPublished: boolean;
  /** The candidate participant's person id; null once that person is erased (row CASCADEd). */
  candidatePersonId: string | null;
  /** The candidate participant's display name; null once that person is erased. */
  candidateName: string | null;
  /**
   * The staff member who joined the candidate when the chat opened, or
   * null after erasure. For a job this is the actor on the winning proposal
   * event (ADR-0142). For proposed terms it is the staff member who recorded
   * them (ADR-0229). `EmployerThreadDetail.viewerCanReply` checks whether
   * the viewer can reply on the current topic.
   */
  employerParticipantPersonId: string | null;
  /** That participant's display name — the same record; null once erased. */
  employerParticipantName: string | null;
  messageCount: number;
  /** Null when every message has been erased with its author. */
  latestMessageAt: Date | null;
  /** Latest-message preview, truncated at read time — never persisted. */
  snippet: string | null;
  /** When the thread was opened (thread `created_at`). */
  receivedAt: Date;
  /**
   * The chat's current topic (one chat per candidate; a job, or the agreed
   * terms) — `null` for a subjectless chat. `jobId` above is its copy when
   * the topic is a job, and null otherwise.
   */
  topic: ThreadTopicView | null;
  /** The earlier topics, newest first, one per topic, never the current one. */
  earlierTopics: ThreadTopicView[];
  /**
   * The chat's FIRST topic as it was (the row the chat was born on) — the
   * room's opening row names it; the fold above may have folded it away.
   * Null on a subjectless thread.
   */
  birthTopic: ThreadTopicView | null;
  workstate: EmployerThreadWorkstate;
  /**
   * When the candidate's OPEN proposal request was made (ADR-0231) — they
   * asked for another job and no proposal this viewer reads has answered it
   * since; null when none is open. The inbox flags a request for a proposal;
   * the SAME predicate the room, the candidate's side and the request verb
   * read, each as its own reader.
   */
  proposalRequestedAt: Date | null;
}

/**
 * One message of the thread view: the row plus the display facets used to
 * derive actor labels. `origin` rides the row itself; `senderName`
 * / `senderRole` join at read time (persons / `thread_participants`). Both
 * are null-tolerant: an erased sender's messages CASCADE away with the
 * person, so a gone person row degrades to the erased fallback, never
 * throws. A sender with a persons row but no participant row wrote as the
 * company — the seam lets only the voice predicate's staff through on that
 * side — so the side is `employer`, not null.
 */
export interface EmployerThreadMessage extends Message {
  /** The sender's display name; null when the person row is gone. */
  senderName: string | null;
  /**
   * The sender's side of the thread: `candidate` for the candidate-side
   * participant, `employer` for every other sender (the staff who may write
   * are not necessarily participants); null only when the person row is gone.
   */
  senderRole: ThreadParticipantRole | null;
}

/**
 * One interview slot of the thread's (job, person) pair — the slots hanging off
 * the pair's candidacy, the record the employer's first proposal in this
 * room opened. Deliberately LEAN — status, times, and the candidate's
 * RESPONSE and the post-interview verdict pair: the counterpart's
 * `availability_slots` contents never appear here (E18 — responses are the
 * only disclosure). The verdict pair rides here because the agreed-terms
 * seat's stance home is the chat's slot section (D-069); the MCP mirror
 * picks its fields explicitly and does not carry it.
 */
export interface EmployerThreadInterviewSlot {
  /** The slot (`interview_slots.id`) — confirm/cancel's target. */
  id: string;
  status: InterviewSlotStatus;
  startsAt: Date;
  endsAt: Date | null;
  /** The candidate's latest response; null when unresponded. */
  candidateResponse: InterviewSlotResponse | null;
  respondedAt: Date | null;
  confirmedAt: Date | null;
  /** The company's post-interview verdict on this slot; null until recorded. */
  employerVerdict: InterviewSlotEmployerVerdict | null;
  employerVerdictAt: Date | null;
  /** The candidate's continue/withdraw intent on this slot; null until recorded. */
  candidateVerdict: InterviewSlotCandidateVerdict | null;
  candidateVerdictAt: Date | null;
  /**
   * A confirmed interview's cancellation record (product canon §3 8): when,
   * which side, and — for the company's own cancellation — the staff
   * member's name (null once that person is gone, or when a credential
   * cancelled). A proposed slot's withdrawal carries nulls.
   */
  cancelledAt: Date | null;
  cancelledBy: InterviewSlotCancelledBy | null;
  cancelledByName: string | null;
  /** The candidate's own words about the times that suit them; null when none. */
  candidateAvailabilityNote: string | null;
}

/** The pair's candidacy on the topic's seat — its stance (D-069); null when none. */
export interface EmployerThreadCandidacy {
  id: string;
  state: CandidacyState;
}

/** The thread view: the entry plus its messages, oldest first. */
export interface EmployerThreadDetail extends EmployerThreadEntry {
  /** When the sharing-end clock closed this room; null = open. */
  closedAt: Date | null;
  /**
   * Whether the VIEWER may write as the company in this chat — the
   * one voice predicate the message writer and the agreement recorder apply
   * (`threadEmployerVoiceSql`): assigned staff (owner or interviewer) of the
   * chat's routing job, or an admin who can see that job; on a chat that
   * never had a job topic, the agreement's recorder or an admin. False for a
   * person-less viewer (`personId: null`) and for an evaluator. The reply
   * box and the agreement section open on this, never on participanthood.
   */
  viewerCanReply: boolean;
  /** The thread's messages in `(created_at, id)` ascending total order. */
  messages: EmployerThreadMessage[];
  /**
   * The interview slots of the pair's selection record, `(starts_at, id)`
   * ascending — empty before the first proposal, on a subjectless thread, or
   * once the candidate is erased.
   */
  interviewSlots: EmployerThreadInterviewSlot[];
  /**
   * The candidate's candidacy on the topic's seat (the job, or the agreed
   * terms) — the newest one, its stance being the chat's to say on the
   * agreed terms (D-069); null on a topicless thread, once the candidate is
   * erased, or before the first proposal opened the record.
   */
  candidacy: EmployerThreadCandidacy | null;
  /**
   * Whether the (person, job) pair currently folds MUTUAL through the
   * canonical `resolveInterestState` — the propose precondition; false on a
   * subjectless thread or an erased candidate.
   */
  pairMutual: boolean;
  /**
   * The organization's proposals AFTER this chat opened, one bundle per
   * proposal instant, oldest first (`listPairProposalsSince` after this
   * thread's birth) — the chat's proposal rows with the staff member's name, read as
   * this viewer: the job rows of the jobs the viewer can see (ADR-0149) and
   * the terms row. A proposal that opened the chat is the opening row's
   * fact, never listed here; `[]` once the candidate is erased.
   */
  proposals: PairProposal[];
  /**
   * The pair's OPEN proposal request (the entry's `proposalRequestedAt`
   * with its id); null when none is open or the candidate is erased.
   */
  proposalRequest: ProposalRequestRef | null;
  /**
   * The request lines of this viewer's page of the chat, oldest first,
   * closed ones included — the candidate's requests for another job proposal
   * written in the periods the viewer reads, folded
   * over the proposal rows above (`foldProposalRequestLines`); `[]` once
   * the candidate is erased.
   */
  proposalRequests: ProposalRequestRef[];
  /**
   * When the mutual that BIRTHED this chat completed — the at-birth fold of
   * the chat's first topic's job, read exactly as the candidate inbox reads
   * `ConversationEntry.openedByMutualAt` (the later of the two winning
   * verbs, both at or before the thread's birth). A chat born on the agreed
   * terms (`birthTopic.kind === "agreement"`, the jobless proposal's
   * interested answer) is mutual interest that holds no job: its
   * instant is the birth topic's `openedAt`, read exactly as the candidate
   * side reads it. Null when the chat opened another way (a scout's first
   * message), on a subjectless thread, or once the candidate is erased — the
   * room's opening row stands on this fact, never on the current topic's
   * fold.
   */
  openedByMutualAt: Date | null;
  /**
   * The pair's latest agreement record that exists for the viewer
   * (ADR-0229), any answer — the room's "agreement" line: `answer === null`
   * is a record awaiting the candidate, `decline` lets the company record
   * again, `proceed` is the topic. A record of another chat of the pair
   * exists for that chat's readers and its seat's staff (ADR-0149), and
   * carries that chat's id only for its readers. Null when no record of the
   * pair exists for the viewer or the candidate is erased.
   */
  agreement: PairAgreementState | null;
  /**
   * The agreed terms of THIS chat — the current topic's and every earlier
   * topic's — each with the state of the selection on it, newest first: the
   * chat says where a selection on terms stands and offers its end, also
   * before any interview was proposed. Only the terms whose seat exists for
   * the viewer (`readAgreementSeatAs`, ADR-0149); empty once the candidate
   * is erased.
   */
  agreedTerms: AgreedTermsSelection[];
  /**
   * The jobs of THIS chat — the current topic's and every earlier topic's,
   * in the topics' order — with mutual interest that no interview was
   * proposed on: the chat offers the company's pass on them, and keeps a job
   * whose selection ended there with its end. Only the jobs the viewer can
   * see (ADR-0149); empty once the candidate is erased.
   */
  mutualJobs: MutualJobSelection[];
  /**
   * The person withdrew from the selection on the topic's job and has not
   * said `interested` again: a proposed interview is refused until then
   * (`proposeConversationInterviewSlot`), so the room draws no form for one.
   */
  awaitsRenewedInterest: boolean;
}

interface EmployerThreadRow {
  threadId: string;
  subjectKind: string | null;
  subjectRef: string | null;
  receivedAt: Date;
  /** DB-side aggregate, never derived from a message fetch. */
  messageCount: number;
  latestMessageAt: Date | null;
  /**
   * The latest message body's first {@link SNIPPET_MAX_LENGTH}+1 code points
   * (enough to detect overflow) — or the full body on the detail path, where
   * the messages are loaded anyway. Null when the thread has no messages.
   */
  snippetSource: string | null;
}

/**
 * Truncate the snippet source by code point, not UTF-16 unit — a slice
 * through an astral pair would leave a lone surrogate in the preview. This
 * works identically over the 81-code-point lateral probe
 * and a full body: any source longer than the cap truncates to 80 + "…".
 */
function deriveSnippet(source: string | null): string | null {
  if (source === null) return null;
  const points = [...source];
  return points.length > SNIPPET_MAX_LENGTH
    ? `${points.slice(0, SNIPPET_MAX_LENGTH).join("")}…`
    : source;
}

/** What the viewer reads of one chat's history: the topic rows of their periods, and whether the last is one. */
interface ThreadReading {
  unreadableTopicIds: Set<string>;
  readsCurrentTopic: boolean;
}

/**
 * The viewer's reading of each chat, from the one cut ({@link staffThreadPeriodsSql} narrowed to these
 * chats). A chat the cut does not return is read whole and is absent from the map.
 */
async function readThreadReadings(
  tx: Transaction,
  context: DisclosureContext,
  viewer: EmployerInboxViewer,
  threadIds: readonly string[],
): Promise<Map<string, ThreadReading>> {
  const readings = new Map<string, ThreadReading>();
  if (threadIds.length === 0) return readings;
  const chats = sql`SELECT chat.id FROM unnest(ARRAY[${sql.join(
    threadIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]::uuid[]) AS chat(id)`;
  const result = await tx.execute(sql`
    SELECT
      periods.thread_id AS "threadId",
      periods.topic_id AS "topicId",
      periods.readable AS "readable",
      (periods.ends_at = 'infinity'::timestamptz) AS "last"
    FROM ${staffThreadPeriodsSql(viewer, context.organizationId, { threadIds: chats })} AS periods
  `);
  const rows = result.rows as unknown as {
    threadId: string;
    topicId: string | null;
    readable: boolean;
    last: boolean;
  }[];
  for (const row of rows) {
    const reading = readings.get(row.threadId) ?? {
      unreadableTopicIds: new Set<string>(),
      readsCurrentTopic: true,
    };
    readings.set(row.threadId, reading);
    if (row.readable) continue;
    if (row.topicId !== null) reading.unreadableTopicIds.add(row.topicId);
    if (row.last) reading.readsCurrentTopic = false;
  }
  return readings;
}

/** Join the batch facets (job, participants, workstate) onto thread rows — ≤page-size IN-fetches, no message bodies. */
async function buildEntries(
  tx: Transaction,
  context: DisclosureContext,
  viewer: EmployerInboxViewer,
  rows: EmployerThreadRow[],
): Promise<EmployerThreadEntry[]> {
  const threadIds = rows.map((row) => row.threadId);
  const readings = await readThreadReadings(tx, context, viewer, threadIds);
  // The topic history rides one batched read, cut to the viewer's periods
  // before anything is derived from it; its jobs join the facet fetch so
  // the topic history names every earlier job the viewer reads, not only the
  // current one.
  const topicsByThread = new Map(
    [...(await listThreadTopics(tx, threadIds))].map(([threadId, topics]) => {
      const unreadable = readings.get(threadId)?.unreadableTopicIds;
      if (unreadable === undefined || unreadable.size === 0) return [threadId, topics] as const;
      // With a period taken out, the topics on either side of it can be one
      // and the same: they read as the one topic the earlier row opened.
      const read = topics
        .filter((topic) => !unreadable.has(topic.id))
        .filter(
          (topic, index, kept) =>
            kept[index - 1]?.kind !== topic.kind || kept[index - 1]?.ref !== topic.ref,
        );
      return [threadId, read] as const;
    }),
  );
  // The topic the row is ABOUT for this viewer: the chat's own copy for a
  // reader of the current topic, the last topic they read for a reader of
  // the record.
  const subjectOf = (row: EmployerThreadRow): { kind: string | null; ref: string | null } => {
    if (readings.get(row.threadId)?.readsCurrentTopic ?? true) {
      return { kind: row.subjectKind, ref: row.subjectRef };
    }
    const lastRead = topicsByThread.get(row.threadId)?.at(-1);
    return { kind: lastRead?.kind ?? null, ref: lastRead?.ref ?? null };
  };
  const jobIds = [
    ...new Set([
      ...rows.flatMap((row) => {
        const subject = subjectOf(row);
        return subject.kind === "job" && subject.ref !== null ? [subject.ref] : [];
      }),
      ...[...topicsByThread.values()].flatMap((topics) => topicJobIds(topics)),
    ]),
  ];

  const jobRows =
    jobIds.length === 0
      ? []
      : await tx
          .select({ id: jobs.id, title: jobs.title, publishedAt: jobs.publishedAt })
          .from(jobs)
          .where(and(eq(jobs.organizationId, context.organizationId), inArray(jobs.id, jobIds)));
  const jobById = new Map(jobRows.map((job) => [job.id, job]));

  const participantRows = await tx
    .select({
      threadId: threadParticipants.threadId,
      role: threadParticipants.role,
      personId: threadParticipants.personId,
      name: persons.name,
    })
    .from(threadParticipants)
    .innerJoin(persons, eq(threadParticipants.personId, persons.id))
    .where(
      and(
        eq(threadParticipants.organizationId, context.organizationId),
        inArray(threadParticipants.threadId, threadIds),
      ),
    );
  const candidateByThread = new Map<string, { personId: string; name: string }>();
  // One employer row per thread today: the opener seats exactly one staff
  // member (ADR-0142) and no writer adds another. The row is a record of the
  // opening, not the reply judgement.
  const employerByThread = new Map<string, { personId: string; name: string }>();
  // The consent fold (ADR-0200): the inbox names a candidate participant
  // only under an active full grant; the handle otherwise.
  const candidateIdentities = await resolveCandidateIdentitiesByPersonIds(
    tx,
    context,
    participantRows.flatMap((row) => (row.role === "candidate" ? [row.personId] : [])),
  );
  for (const row of participantRows) {
    if (row.role === "candidate") {
      candidateByThread.set(row.threadId, {
        personId: row.personId,
        name: candidateDisplayName(candidateIdentities.get(row.personId), row.personId, row.name),
      });
    } else if (row.role === "employer") {
      employerByThread.set(row.threadId, { personId: row.personId, name: row.name });
    }
  }

  const workstateRows = await tx
    .select({
      threadId: threadWorkstates.threadId,
      status: threadWorkstates.status,
      assigneePersonId: threadWorkstates.assigneePersonId,
      assigneeName: persons.name,
    })
    .from(threadWorkstates)
    .leftJoin(persons, eq(threadWorkstates.assigneePersonId, persons.id))
    .where(
      and(
        eq(threadWorkstates.organizationId, context.organizationId),
        inArray(threadWorkstates.threadId, threadIds),
      ),
    );
  const workstateByThread = new Map(workstateRows.map((row) => [row.threadId, row]));
  const requestedAtByThread = await openProposalRequestsByThread(
    tx,
    context.organizationId,
    threadIds,
    viewer,
  );

  return rows.map((row) => {
    const subject = subjectOf(row);
    const readsCurrentTopic = readings.get(row.threadId)?.readsCurrentTopic ?? true;
    const job = subject.ref === null ? undefined : jobById.get(subject.ref);
    const candidate = candidateByThread.get(row.threadId);
    // The team's triage and the open request are facts of the chat as it is
    // NOW: a reader of the record gets the fixed row, never the live one.
    const workstate = readsCurrentTopic ? workstateByThread.get(row.threadId) : undefined;
    const { topic, earlierTopics, birthTopic } = foldThreadTopics(
      topicsByThread.get(row.threadId) ?? [],
      (jobId) => jobById.get(jobId),
    );
    return {
      threadId: row.threadId,
      jobId: subject.kind === "job" ? subject.ref : null,
      jobTitle: job?.title ?? null,
      jobPublished: job?.publishedAt != null,
      candidatePersonId: candidate?.personId ?? null,
      candidateName: candidate?.name ?? null,
      employerParticipantPersonId: employerByThread.get(row.threadId)?.personId ?? null,
      employerParticipantName: employerByThread.get(row.threadId)?.name ?? null,
      messageCount: row.messageCount,
      latestMessageAt: row.latestMessageAt,
      snippet: deriveSnippet(row.snippetSource),
      receivedAt: row.receivedAt,
      topic,
      earlierTopics,
      birthTopic,
      workstate: {
        // An absent row is equivalent to unhandled and unassigned.
        status: readsCurrentTopic ? (workstate?.status ?? "open") : RECORD_WORK_STATUS,
        assigneePersonId: workstate?.assigneePersonId ?? null,
        assigneeName: workstate?.assigneePersonId != null ? (workstate.assigneeName ?? null) : null,
      },
      proposalRequestedAt: readsCurrentTopic
        ? (requestedAtByThread.get(row.threadId) ?? null)
        : null,
    };
  });
}

export interface ListEmployerThreadsPageInput {
  /** Page size, `1..100` — outside the range is a `RangeError`, never a silent clamp. */
  limit: number;
  /** Opaque continuation token from the previous page's `nextCursor`. */
  cursor?: string;
  /**
   * Rows to skip in the same order under the same predicates — the numbered pager of the staff face. A
   * non-negative integer; given together with `cursor` it is a `RangeError` (one walk per call).
   */
  offset?: number;
  /** Work-status filter: `open` also matches threads without a workstate row. */
  status?: ThreadWorkStatus;
  /**
   * "Assigned to you" filter: threads whose workstate assigns this person, UNION threads whose reply decision is
   * this person's turn — the decision-queue reply arm predicate ({@link replyArmCore} + {@link replyRouting})
   * composed VERBATIM, so /messages and /org/decisions can never disagree on "Your turn". A thread assigned to
   * someone ELSE never matches, even with an unanswered candidate message. The fallbacks past the assignee — the
   * routing job's owners, else the recorder of a never-had-a-job chat's agreement — fire only while the thread
   * is unassigned. Composes with `status`.
   */
  minePersonId?: string;
  /**
   * The staff subject the ADR-0149 predicate is evaluated for: job-subject threads of an assignee-only
   * job this staff person cannot see vanish from the page (and its counts twin). `personId: null` = an
   * unbound (person-less) caller — confidential jobs' threads are invisible to it. Person-subject and
   * subject-less threads are untouched, and the page is otherwise organization-wide (ADR-0177) — this
   * axis narrows job visibility, never participanthood.
   */
  viewer: EmployerInboxViewer;
}

export interface EmployerThreadsPage {
  entries: EmployerThreadEntry[];
  /** Continuation token, or `null` on the final page. */
  nextCursor: string | null;
}

/**
 * Boundary row carried by a page cursor. `lastActivityAt` is the Postgres
 * TEXT form of `COALESCE(latest.created_at, threads.created_at)` (µs
 * precision) — NEVER a JS `Date`, whose ms truncation would make the keyset
 * comparison skip or repeat boundary rows.
 */
interface EmployerCursorPayload {
  lastActivityAt: string;
  threadId: string;
}

function encodeEmployerCursor(payload: EmployerCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decode + validate a cursor token; any shape failure is the typed
 * {@link InvalidCursorError} (a raw SQL/JSON error must never escape). A
 * syntactically valid but stale/foreign token is NOT rejected here — it
 * simply selects from that keyset position within the context's organization
 * (the organization predicate makes cross-organization leakage structurally
 * impossible).
 */
function decodeEmployerCursor(cursor: string): EmployerCursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  if (typeof parsed !== "object" || parsed === null) throw new InvalidCursorError();
  const { lastActivityAt, threadId } = parsed as { lastActivityAt?: unknown; threadId?: unknown };
  const hasCursorShapeFailure =
    typeof lastActivityAt !== "string" ||
    !PG_TIMESTAMPTZ_TEXT_PATTERN.test(lastActivityAt) ||
    typeof threadId !== "string" ||
    !UUID_PATTERN.test(threadId);
  if (hasCursorShapeFailure) {
    throw new InvalidCursorError();
  }
  return { lastActivityAt, threadId };
}

/**
 * The scope EVERY employer thread read is evaluated in: the organization's own threads, minus the ADR-0149
 * assignee-only jobs this staff subject cannot see. The two halves are ONE composable unit on purpose — a read
 * that writes its own `threads.organization_id` clause can write the scope and omit the gate beside it, which is
 * how the membership probe spent a release answering `true` for a job it could not show. No employer
 * read writes that clause itself, so the omission has no shape left to take. Parenthesized like {@link
 * minePredicate} so it never depends on the precedence of the context it is composed into.
 *
 * The thread→job half is {@link threadJobVisibleSql}, which lives in the visibility seam and names the job a
 * chat is read on — its topic's, or the one a chat about the agreed terms last had as a topic (ADR-0229): the
 * `thread_workstates` write prologue narrows on the same axis and must not reach into this read
 * model to do it.
 */
function visibleThreadScopeSql(organizationId: string, viewer: EmployerInboxViewer): SQL {
  return sql`(
    ${threads.organizationId} = ${organizationId}
    AND ${threadJobVisibleSql(viewer, organizationId)}
  )`;
}

/**
 * The scope the list, the counts and the record read are evaluated in: the organization's own threads that
 * hold at least one period this staff subject reads (`threadReadableSql`). Wider than {@link
 * visibleThreadScopeSql} by exactly the chats read as a record. One composable unit for the same reason that
 * one is. `periods` is the viewer's cut, named once per statement.
 */
function readableThreadScopeSql(
  organizationId: string,
  viewer: EmployerInboxViewer,
  periods: SQL,
): SQL {
  return sql`(
    ${threads.organizationId} = ${organizationId}
    AND ${threadReadableSql(viewer, organizationId, periods)}
  )`;
}

/** The statement-level name of the viewer's cut, and the `WITH` that binds it. */
const STAFF_PERIODS = sql`staff_periods`;
function withStaffPeriodsSql(organizationId: string, viewer: EmployerInboxViewer): SQL {
  return sql`WITH staff_periods AS MATERIALIZED ${staffThreadPeriodsSql(viewer, organizationId)}`;
}

/** "This `messages` row was written in a period the viewer reads" — the one message filter of every read here. */
function messageReadableSql(periods: SQL): SQL {
  return threadInstantReadableSql(periods, sql`${messages.threadId}`, sql`${messages.createdAt}`);
}

/**
 * The work status the viewer is served for the `threads` row in scope (`thread_workstates` LEFT JOINed):
 * the zero-filled row for a reader of the current topic, {@link RECORD_WORK_STATUS} for a reader of the
 * record — the filter, the histogram and the entry say the same thing.
 */
function servedWorkStatusSql(organizationId: string, viewer: EmployerInboxViewer): SQL {
  return sql`CASE
    WHEN ${threadJobVisibleSql(viewer, organizationId)} THEN COALESCE(${threadWorkstates.status}, 'open')
    ELSE ${RECORD_WORK_STATUS}
  END`;
}

/**
 * The "assigned to you" membership predicate: assigned to the viewer, OR the thread is in the decision queue's
 * reply arm for the viewer (pending reply on your turn — zero-fill `open`, latest message candidate-side,
 * routed to the viewer as assignee or, while unassigned, as an owner of the chat's routing job or — for a chat
 * that never had a job topic — as the recorder of the agreement it is about). The reply component is
 * the decision-queue fragment itself wrapped as a NON-correlated IN subquery: {@link replyArmCore}'s own `FROM
 * threads` opens an inner scope, so the qualified references inside resolve to the inner tables and never
 * capture the outer query's `threads` — shared by {@link listEmployerThreadsPage} and {@link
 * countEmployerThreadsByStatus} so the page and the pill are structurally unable to disagree.
 */
function minePredicate(organizationId: string, minePersonId: string): SQL {
  return sql`(
    ${threadWorkstates.assigneePersonId} = ${minePersonId}
    OR ${threads.id} IN (
      SELECT ${threads.id}
      ${replyArmCore(organizationId, replyRouting({ organizationId, personId: minePersonId }), {
        personId: minePersonId,
      })}
    )
  )`;
}

/**
 * The raw page-selection row (snake_case aliases quoted back to camelCase in
 * SQL). Timestamps arrive as Postgres TEXT — the raw-`execute` path bypasses
 * drizzle's column mapping, so the reader applies the same `new Date(text)`
 * conversion the `timestamp({ withTimezone: true })` column layer performs.
 */
interface EmployerThreadPageRow {
  threadId: string;
  subjectKind: string | null;
  subjectRef: string | null;
  receivedAt: string;
  lastActivityAtText: string;
  latestMessageAt: string | null;
  snippetSource: string | null;
  messageCount: number;
}

function isOutsidePageSizeRange(limit: number) {
  return !Number.isInteger(limit) || limit < 1 || limit > EMPLOYER_THREADS_PAGE_MAX_LIMIT;
}

function employerThreadRow(row: EmployerThreadPageRow) {
  return {
    ...row,
    receivedAt: new Date(row.receivedAt),
    latestMessageAt: row.latestMessageAt === null ? null : new Date(row.latestMessageAt),
  };
}

/**
 * The paged employer inbox read required by ADR-0100: keyset pagination (the agent's walk) or an offset (the
 * staff face's numbered pager) over one predicate, in the total order `(last_activity_at DESC, thread_id
 * DESC)` where `last_activity_at = COALESCE(latest message created_at, thread birth)`, both read over the
 * periods the viewer can read (`threadReadableBirthSql`). ONE SQL statement selects the page: a `LEFT JOIN
 * LATERAL` latest-1 probe (rides `messages_organization_id_thread_id_created_at_idx`, migration 0029) carries
 * the activity key plus `left(body, 81)` — per thread, only the newest message's first 81 code points ever
 * leave the database — and a scalar `count(*)` is computed ONLY for the ≤limit+1 selected rows. The
 * continuation predicate is the DESC/DESC row-value comparison `(last_activity_at, thread_id) < ($at, $id)`;
 * the cursor round-trips the boundary's `::text` form (µs preserved). `status` filters on
 * {@link servedWorkStatusSql}, so for a reader of the current topic a thread without a workstate row is
 * filterable as unhandled. Facets (job, participants, workstate) join via the existing O(page) IN-fetches.
 */
export async function listEmployerThreadsPage(
  db: AnyDb,
  context: DisclosureContext,
  input: ListEmployerThreadsPageInput,
): Promise<EmployerThreadsPage> {
  const { limit, cursor, offset, status, minePersonId, viewer } = input;
  if (isOutsidePageSizeRange(limit)) {
    throw new RangeError("limit must be an integer in 1..100");
  }
  if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
    throw new RangeError("offset must be a non-negative integer");
  }
  // Refused before the cursor is decoded: two walks in one call is the
  // caller's mistake whatever the token holds.
  if (offset !== undefined && cursor !== undefined) {
    throw new RangeError("cursor and offset cannot be given together");
  }
  if (minePersonId !== undefined && !UUID_PATTERN.test(minePersonId)) {
    throw new RangeError("minePersonId must be a UUID");
  }
  if (viewer.personId !== null && !UUID_PATTERN.test(viewer.personId)) {
    throw new RangeError("viewer.personId must be a UUID");
  }
  // May throw InvalidCursorError — deliberately BEFORE withTransaction, so a
  // refused token never opens a transaction or touches the DB.
  const boundary = cursor === undefined ? null : decodeEmployerCursor(cursor);
  return await withTransaction(db, async (tx) => {
    const workstateJoin =
      status === undefined && minePersonId === undefined
        ? sql``
        : sql`LEFT JOIN ${threadWorkstates} ON ${threadWorkstates.organizationId} = ${threads.organizationId} AND ${threadWorkstates.threadId} = ${threads.id}`;
    const statusPredicate =
      status === undefined
        ? sql``
        : sql`AND ${servedWorkStatusSql(context.organizationId, viewer)} = ${status}`;
    // NULL never equals a UUID, so the assignee leg excludes unassigned
    // threads. They enter only through the reply-arm leg when it is the
    // viewer's turn. A record is nobody's: only a reader of the current
    // topic can hold the chat.
    const minePred =
      minePersonId === undefined
        ? sql``
        : sql`AND ${threadJobVisibleSql(viewer, context.organizationId)}
            AND ${minePredicate(context.organizationId, minePersonId)}`;
    const boundaryPredicate =
      boundary === null
        ? sql``
        : sql`AND (COALESCE(latest.created_at, born.at), ${threads.id}) < (${boundary.lastActivityAt}::timestamptz, ${boundary.threadId}::uuid)`;
    // Absent for the keyset walk, so that call's statement is unchanged.
    const offsetClause = offset === undefined ? sql`` : sql`OFFSET ${offset}`;
    const result = await tx
      .execute(sql`
        ${withStaffPeriodsSql(context.organizationId, viewer)}
        SELECT
          page.thread_id AS "threadId",
          page.subject_kind AS "subjectKind",
          page.subject_ref AS "subjectRef",
          page.received_at::text AS "receivedAt",
          page.last_activity_at_text AS "lastActivityAtText",
          page.latest_message_at::text AS "latestMessageAt",
          page.snippet_source AS "snippetSource",
          (
            SELECT count(*)::int
            FROM ${messages}
            WHERE ${messages.organizationId} = ${context.organizationId}
              AND ${messages.threadId} = page.thread_id
              AND ${messageReadableSql(STAFF_PERIODS)}
          ) AS "messageCount"
        FROM (
          SELECT
            ${threads.id} AS thread_id,
            ${threads.subjectKind} AS subject_kind,
            ${threads.subjectRef} AS subject_ref,
            born.at AS received_at,
            COALESCE(latest.created_at, born.at) AS last_activity_at,
            COALESCE(latest.created_at, born.at)::text AS last_activity_at_text,
            latest.created_at AS latest_message_at,
            latest.snippet_source AS snippet_source
          FROM ${threads}
          ${workstateJoin}
          LEFT JOIN LATERAL (
            SELECT
              ${messages.createdAt} AS created_at,
              left(${messages.body}, ${SNIPPET_MAX_LENGTH + 1}::int) AS snippet_source
            FROM ${messages}
            WHERE ${messages.organizationId} = ${threads.organizationId}
              AND ${messages.threadId} = ${threads.id}
              AND ${messageReadableSql(STAFF_PERIODS)}
            ORDER BY ${messages.createdAt} DESC, ${messages.id} DESC
            LIMIT 1
          ) AS latest ON true
          CROSS JOIN LATERAL (SELECT ${threadReadableBirthSql(STAFF_PERIODS)} AS at) AS born
          WHERE ${readableThreadScopeSql(context.organizationId, viewer, STAFF_PERIODS)}
            ${statusPredicate}
            ${minePred}
            ${boundaryPredicate}
          ORDER BY last_activity_at DESC, thread_id DESC
          LIMIT ${limit + 1}
          ${offsetClause}
        ) AS page
        ORDER BY page.last_activity_at DESC, page.thread_id DESC
      `)
      .catch((error: unknown) => {
        throw boundary !== null ? translateCursorCast(error) : error;
      });
    const rows = result.rows as unknown as EmployerThreadPageRow[];
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    if (pageRows.length === 0) return { entries: [], nextCursor: null };
    const entries = await buildEntries(
      tx,
      context,
      viewer,
      pageRows.map((row) => employerThreadRow(row)),
    );
    return {
      entries,
      nextCursor:
        rows.length > limit && last !== undefined
          ? encodeEmployerCursor({
              lastActivityAt: last.lastActivityAtText,
              threadId: last.threadId,
            })
          : null,
    };
  });
}

/**
 * Membership probe for one thread in the viewer's "assigned to you" set: the two-pane deep-link tab resolution
 * asks whether the thread belongs there, and the answer MUST come from the same predicate the page and the
 * pill use — {@link minePredicate} composed VERBATIM into one EXISTS statement instead of reimplementing it, so
 * the resolved tab can never disagree with the list membership. A nonexistent, cross-organization, or malformed
 * `threadId` is `false` (the resolver falls back to "All") — one indistinguishable answer, no existence oracle,
 * throw.
 *
 * It composes {@link visibleThreadScopeSql} — the SAME organization + ADR-0149 scope the list, the counts, and
 * the detail compose — so a thread whose job is assignee-only and invisible to this staff subject answers
 * `false` here exactly when it is absent there, and that fourth ground joins the other three in the one
 * indistinguishable answer.
 */
export async function isEmployerThreadMine(
  db: AnyDb,
  context: DisclosureContext,
  threadId: string,
  viewer: BoundEmployerInboxViewer,
): Promise<boolean> {
  const personId = viewer.personId;
  if (!UUID_PATTERN.test(personId)) {
    throw new RangeError("viewer.personId must be a UUID");
  }
  if (!UUID_PATTERN.test(threadId)) return false;
  return await withTransaction(db, async (tx) => {
    const result = await tx.execute(sql`
      SELECT EXISTS (
        SELECT 1
        FROM ${threads}
        LEFT JOIN ${threadWorkstates}
          ON ${threadWorkstates.organizationId} = ${threads.organizationId}
          AND ${threadWorkstates.threadId} = ${threads.id}
        WHERE ${visibleThreadScopeSql(context.organizationId, viewer)}
          AND ${threads.id} = ${threadId}::uuid
          AND ${minePredicate(context.organizationId, personId)}
      ) AS "mine"
    `);
    const rows = result.rows as unknown as { mine: boolean }[];
    return rows[0]?.mine === true;
  });
}

/**
 * Tab counts for the employer inbox: the zero-filled per-status histogram, their sum, and the viewer's assigned
 * to-you count.
 */
export type EmployerThreadStatusCounts = { total: number; mine: number } & Record<
  ThreadWorkStatus,
  number
>;

/**
 * Group by {@link servedWorkStatusSql} so each tab counts the threads
 * that {@link listEmployerThreadsPage} shows the viewer. Readers of the
 * current topic see the thread's work status, which defaults to `open`.
 * Readers who can see only an earlier period see `closed`, and the thread
 * cannot count toward `mine` for them.
 */
export async function countEmployerThreadsByStatus(
  db: AnyDb,
  context: DisclosureContext,
  viewer: EmployerInboxViewer,
): Promise<EmployerThreadStatusCounts> {
  const viewerPersonId = viewer.personId;
  if (viewerPersonId !== null && !UUID_PATTERN.test(viewerPersonId)) {
    throw new RangeError("viewer.personId must be a UUID");
  }
  return await withTransaction(db, async (tx) => {
    const mineFilter =
      viewerPersonId === null
        ? sql`false`
        : sql`${threadJobVisibleSql(viewer, context.organizationId)}
            AND ${minePredicate(context.organizationId, viewerPersonId)}`;
    const result = await tx.execute(sql`
      ${withStaffPeriodsSql(context.organizationId, viewer)}
      SELECT
        ${servedWorkStatusSql(context.organizationId, viewer)} AS status,
        count(*)::int AS count,
        (count(*) FILTER (WHERE ${mineFilter}))::int AS mine
      FROM ${threads}
      LEFT JOIN ${threadWorkstates}
        ON ${threadWorkstates.organizationId} = ${threads.organizationId}
        AND ${threadWorkstates.threadId} = ${threads.id}
      WHERE ${readableThreadScopeSql(context.organizationId, viewer, STAFF_PERIODS)}
      GROUP BY 1
    `);
    const rows = result.rows as unknown as {
      status: ThreadWorkStatus;
      count: number;
      mine: number;
    }[];
    const byStatus = new Map(rows.map((row) => [row.status, row]));
    let total = 0;
    let mine = 0;
    const counts = {} as Record<ThreadWorkStatus, number>;
    for (const workStatus of THREAD_WORK_STATUSES) {
      const row = byStatus.get(workStatus);
      counts[workStatus] = row?.count ?? 0;
      total += counts[workStatus];
    }
    for (const workStatus of THREAD_WORK_STATUSES) {
      const row = byStatus.get(workStatus);
      mine += row?.mine ?? 0;
    }
    return { total, mine, ...counts };
  });
}

/**
 * One thread with its messages, for a staff subject who reads its CURRENT topic — participanthood is
 * not consulted, by decision (ADR-0177). When the thread is nonexistent, cross-organization, garbage-id,
 * or about an assignee-only job this staff person cannot see NOW, the read returns one identical `null`,
 * so the result does not provide an existence oracle for any of those grounds. This is the read a write
 * checks before it writes, and the one behind every face that acts on the chat: it never returns a chat
 * the subject only holds a record of ({@link readEmployerThreadRecord} does, in another shape, so one
 * cannot stand in for the other).
 * The messages, topics and dated rows are the ones of the periods the subject reads — a period on a job
 * they cannot see, earlier in the same chat, is left out whole.
 * The detail's ONE message fetch (bounded: one thread) also feeds the
 * entry's `messageCount`/`latestMessageAt`/`snippet`, avoiding a redundant
 * second message query. `viewerCanReply` rides the thread row's SELECT —
 * the same voice predicate the write seam evaluates.
 */
export async function getEmployerThread(
  db: AnyDb,
  context: DisclosureContext,
  viewer: EmployerInboxViewer,
  threadId: string,
): Promise<EmployerThreadDetail | null> {
  const reading = await readEmployerThread(db, context, viewer, threadId, "current_topic");
  return reading?.thread ?? null;
}

/** A chat as one staff subject reads it, with what that reading lets them do. */
export interface EmployerThreadRecord {
  /** The chat, cut to the periods the subject reads. */
  thread: EmployerThreadDetail;
  /**
   * true ⇔ the subject reads the chat's current topic — the chat is live for them, exactly as {@link
   * getEmployerThread} returns it. false ⇔ they read earlier periods only: a record to read, on which no
   * reply, triage, proposal, schedule or agreement is theirs to make (every write refuses it as a thread
   * that does not exist).
   */
  readsCurrentTopic: boolean;
}

/**
 * One thread as the READING faces show it (the conversation page, `get_employer_thread`): every chat the
 * list returns opens here, the ones read as a record included. `null` is the same one indistinguishable
 * not-found — nonexistent, cross-organization, garbage-id, or no period this staff subject reads.
 */
export async function readEmployerThreadRecord(
  db: AnyDb,
  context: DisclosureContext,
  viewer: EmployerInboxViewer,
  threadId: string,
): Promise<EmployerThreadRecord | null> {
  return await readEmployerThread(db, context, viewer, threadId, "any_period");
}

async function readEmployerThread(
  db: AnyDb,
  context: DisclosureContext,
  viewer: EmployerInboxViewer,
  threadId: string,
  scope: "current_topic" | "any_period",
): Promise<EmployerThreadRecord | null> {
  if (!UUID_PATTERN.test(threadId)) return null;
  if (viewer.personId !== null && !UUID_PATTERN.test(viewer.personId)) return null;
  return await withTransaction(db, async (tx) => {
    // The viewer's cut of this one chat — every dated row below is tested against it.
    const periods = staffThreadPeriodsSql(viewer, context.organizationId, {
      threadIds: sql`SELECT ${threadId}::uuid`,
    });
    const instantReadable = (at: SQLWrapper): SQL =>
      threadInstantReadableSql(periods, sql`${threadId}::uuid`, at);
    const [thread] = await tx
      .select({
        threadId: threads.id,
        subjectKind: threads.subjectKind,
        subjectRef: threads.subjectRef,
        receivedAt: sql<Date>`${threadReadableBirthSql(periods)}`.mapWith(threads.createdAt),
        closedAt: threads.closedAt,
        viewerCanReply: sql<boolean>`${threadEmployerVoiceSql(viewer)}`,
        readsCurrentTopic: sql<boolean>`${threadJobVisibleSql(viewer, context.organizationId)}`,
      })
      .from(threads)
      .where(
        and(
          eq(threads.id, threadId),
          // Organization scope + ADR-0149: not-found-equivalent for a thread the viewer reads nothing of.
          scope === "current_topic"
            ? visibleThreadScopeSql(context.organizationId, viewer)
            : readableThreadScopeSql(context.organizationId, viewer, periods),
        ),
      )
      .limit(1);
    if (thread === undefined) return null;
    // The chat's beginning for this viewer, at the column's own precision —
    // the proposals' boundary is compared in SQL, never as a Date.
    const bornAt = sql`(
      SELECT ${threadReadableBirthSql(periods)} FROM ${threads} WHERE ${threads.id} = ${threadId}::uuid
    )`;

    const threadMessages = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, context.organizationId),
          eq(messages.threadId, thread.threadId),
          messageReadableSql(periods),
        ),
      )
      .orderBy(asc(messages.createdAt), asc(messages.id));
    const latest = threadMessages.at(-1);

    // Fetch the display facets used to derive actor labels with one bounded
    // IN-query over the thread's distinct senders. Side: a candidate-side
    // participant row on THIS thread says candidate; every other sender
    // wrote as the company (the seam admits only the voice predicate's
    // staff on that side), participant row or not. Name from
    // persons (a gone row degrades to null — an erased sender's messages
    // CASCADE away, so this is belt-and-braces).
    const senderPersonIds = [...new Set(threadMessages.map((message) => message.senderPersonId))];
    const senderRows =
      senderPersonIds.length === 0
        ? []
        : await tx
            .select({
              personId: persons.id,
              name: persons.name,
              role: threadParticipants.role,
            })
            .from(persons)
            .leftJoin(
              threadParticipants,
              and(
                eq(threadParticipants.personId, persons.id),
                eq(threadParticipants.threadId, thread.threadId),
                eq(threadParticipants.organizationId, context.organizationId),
              ),
            )
            .where(inArray(persons.id, senderPersonIds));
    // The consent fold (ADR-0200): a candidate-role sender's name renders
    // only under an active full grant; staff senders are intra-entity.
    const senderIdentities = await resolveCandidateIdentitiesByPersonIds(
      tx,
      context,
      senderRows.flatMap((sender) => (sender.role === "candidate" ? [sender.personId] : [])),
    );
    const senderById = new Map(
      senderRows.map((sender) => [
        sender.personId,
        sender.role === "candidate"
          ? {
              ...sender,
              name: candidateDisplayName(
                senderIdentities.get(sender.personId),
                sender.personId,
                sender.name,
              ),
            }
          : sender,
      ]),
    );

    const [entry] = await buildEntries(tx, context, viewer, [
      {
        threadId: thread.threadId,
        subjectKind: thread.subjectKind,
        subjectRef: thread.subjectRef,
        receivedAt: thread.receivedAt,
        messageCount: threadMessages.length,
        latestMessageAt: latest?.createdAt ?? null,
        snippetSource: latest?.body ?? null,
      },
    ]);
    if (entry === undefined) return null;

    // The pair's slot facts + the MUTUAL fold: bounded to this one thread's
    // pair and its current topic's SEAT (ADR-0229): the slots hang off the
    // pair's candidacies on that seat — `requisitions.job_id` for a job
    // topic, `requisitions.agreement_id` for the agreed terms — status/
    // times/response and the verdict pair, never availability contents
    // (E18); mutuality is the ONE folded boolean, read on the job topic
    // alone (see the module doc's audited exception).
    let slots: EmployerThreadInterviewSlot[] = [];
    let candidacy: EmployerThreadCandidacy | null = null;
    let pairMutual = false;
    let awaitsRenewedInterest = false;
    // A chat born on the agreed terms was opened by the jobless proposal's
    // interested answer: mutual that holds no job, at the birth topic's
    // instant — the same reading as the candidate inbox's.
    let openedByMutualAt: Date | null =
      entry.birthTopic?.kind === "agreement" && entry.candidatePersonId !== null
        ? entry.birthTopic.openedAt
        : null;
    // The chat's birth topic is the FIRST row of its history (the fold's
    // `birthTopic`, never its dedupe); a thread with no history yet falls
    // back to its subject copy, as the candidate inbox does.
    const birthJobId = topicJobId(entry.birthTopic) ?? entry.jobId;
    const seatColumn =
      entry.topic === null
        ? null
        : entry.topic.kind === "job"
          ? eq(requisitions.jobId, entry.topic.jobId)
          : eq(requisitions.agreementId, entry.topic.agreementId);
    // The candidate's token, read once for every fold below (the pair's
    // interests and the proposals key on it); null once the person is gone.
    const candidateToken =
      entry.candidatePersonId === null
        ? null
        : ((
            await tx
              .select({ subjectToken: persons.subjectToken })
              .from(persons)
              .where(eq(persons.id, entry.candidatePersonId))
              .limit(1)
          )[0]?.subjectToken ?? null);
    if (entry.candidatePersonId !== null && (seatColumn !== null || birthJobId !== null)) {
      const candidatePersonId = entry.candidatePersonId;
      const cancelledByPerson = alias(persons, "cancelled_by_person");
      slots =
        seatColumn === null
          ? []
          : await tx
              .select({
                id: interviewSlots.id,
                status: interviewSlots.status,
                startsAt: interviewSlots.startsAt,
                endsAt: interviewSlots.endsAt,
                candidateResponse: interviewSlots.candidateResponse,
                respondedAt: interviewSlots.respondedAt,
                confirmedAt: interviewSlots.confirmedAt,
                employerVerdict: interviewSlots.employerVerdict,
                employerVerdictAt: interviewSlots.employerVerdictAt,
                candidateVerdict: interviewSlots.candidateVerdict,
                candidateVerdictAt: interviewSlots.candidateVerdictAt,
                cancelledAt: interviewSlots.cancelledAt,
                cancelledBy: interviewSlots.cancelledBy,
                cancelledByName: cancelledByPerson.name,
                candidateAvailabilityNote: interviewSlots.candidateAvailabilityNote,
              })
              .from(interviewSlots)
              .innerJoin(
                candidacies,
                and(
                  eq(candidacies.id, interviewSlots.candidacyId),
                  eq(candidacies.organizationId, interviewSlots.organizationId),
                ),
              )
              .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
              // The staff member who cancelled, intra-organization (SET NULL
              // on erasure reads as no name — never an invented one).
              .leftJoin(
                cancelledByPerson,
                eq(cancelledByPerson.id, interviewSlots.cancelledByPersonId),
              )
              .where(
                and(
                  eq(interviewSlots.organizationId, context.organizationId),
                  seatColumn,
                  eq(candidacies.personId, candidatePersonId),
                ),
              )
              .orderBy(asc(interviewSlots.startsAt), asc(interviewSlots.id));
      // The seat's candidacy — the newest, since a seat can hold an ended
      // one beside the live one; the state is the stance the agreed-terms
      // chat says (D-069), read whether or not a slot exists yet.
      const [record] =
        seatColumn === null
          ? []
          : await tx
              .select({
                id: candidacies.id,
                state: candidacies.state,
                stateChangedAt: candidacies.stateChangedAt,
              })
              .from(candidacies)
              .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
              .where(
                and(
                  eq(candidacies.organizationId, context.organizationId),
                  seatColumn,
                  eq(candidacies.personId, candidatePersonId),
                ),
              )
              .orderBy(desc(candidacies.appliedAt), desc(candidacies.id))
              .limit(1);
      if (record !== undefined) candidacy = { id: record.id, state: record.state };
      if (candidateToken !== null) {
        // One read for both folds: the current topic's (pairMutual) and the
        // birth topic's at-birth (openedByMutualAt).
        const jobIds = [...new Set([entry.jobId, birthJobId])].filter(
          (jobId): jobId is string => jobId !== null,
        );
        const pairRows = await tx
          .select()
          .from(interests)
          .where(
            and(
              eq(interests.organizationId, context.organizationId),
              eq(interests.personToken, candidateToken),
              inArray(interests.jobId, jobIds),
            ),
          );
        if (entry.jobId !== null) {
          const topicRows = pairRows.filter((row) => row.jobId === entry.jobId);
          pairMutual = resolveInterestState(topicRows.map(toInterestEvent)).mutual;
          awaitsRenewedInterest =
            record?.state === "withdrawn" &&
            !interestRenewedAfter(topicRows, record.stateChangedAt);
        }
        // A chat born on the agreed terms keeps its birth fact even after a
        // later job mutual turns its topic (the subject copy then names the
        // job): the opening is never re-derived from a job fold.
        if (birthJobId !== null && entry.birthTopic?.kind !== "agreement") {
          const atBirth = resolveInterestState(
            pairRows
              .filter((row) => row.jobId === birthJobId && row.createdAt <= entry.receivedAt)
              .map(toInterestEvent),
          );
          openedByMutualAt =
            atBirth.mutual &&
            atBirth.personToJob.strong !== undefined &&
            atBirth.jobToPerson.strong !== undefined
              ? new Date(
                  Math.max(
                    atBirth.personToJob.strong.occurredAt.getTime(),
                    atBirth.jobToPerson.strong.occurredAt.getTime(),
                  ),
                )
              : null;
        }
      }
    }

    // Every dated row of the chat belongs to the period it was written in:
    // the agreement line, the proposal rows and the request lines are the
    // ones of the viewer's periods, each read on the row's own `created_at`,
    // the database's clock. A record of
    // another chat of the pair has no period here: the agreement line counts
    // it only where its seat exists for the viewer.
    const agreement =
      entry.candidatePersonId === null
        ? null
        : await latestAgreementForPair(
            tx,
            { organizationId: context.organizationId, personId: entry.candidatePersonId },
            { threadId: thread.threadId, instantReadable, viewer },
          );

    const agreedTerms: AgreedTermsSelection[] = [];
    if (entry.candidatePersonId !== null) {
      for (const terms of await listAgreedTermsSelections(tx, {
        threadId: thread.threadId,
        personId: entry.candidatePersonId,
        organizationId: context.organizationId,
      })) {
        const seat = await readAgreementSeatAs(tx, context.organizationId, terms.agreementId, {
          personId: viewer.personId,
        });
        if (seat.visible) agreedTerms.push(terms);
      }
    }

    const mutualJobs =
      entry.candidatePersonId === null
        ? []
        : await listMutualJobSelections(tx, viewer, {
            organizationId: context.organizationId,
            personId: entry.candidatePersonId,
            jobIds: [entry.topic, ...entry.earlierTopics].flatMap(
              (topic) => topicJobId(topic) ?? [],
            ),
          });

    const proposals =
      candidateToken === null
        ? []
        : await listPairProposalsSince(tx, context, viewer, {
            personToken: candidateToken,
            threadId: thread.threadId,
            reading: { bornAt, instantReadable },
          });
    const requestPair =
      entry.candidatePersonId === null
        ? null
        : { organizationId: context.organizationId, personId: entry.candidatePersonId };
    // The open request is a fact of the chat as it is now (the entry's
    // `proposalRequestedAt` follows the same rule), folded from the request
    // lines and the proposal rows below: the same cut reads all three, and
    // the lines are themselves folded over the proposal rows.
    const proposalRequest =
      requestPair === null || !thread.readsCurrentTopic
        ? null
        : await openProposalRequestForPair(
            tx,
            { ...requestPair, threadId: thread.threadId },
            { ...viewer, periods },
          );
    const proposalRequests =
      requestPair === null
        ? []
        : await listProposalRequests(
            tx,
            { ...requestPair, threadId: thread.threadId },
            { side: "staff", instantReadable, proposals },
          );

    const detail: EmployerThreadDetail = {
      ...entry,
      closedAt: thread.closedAt,
      agreement,
      agreedTerms,
      mutualJobs,
      awaitsRenewedInterest,
      proposals,
      proposalRequest,
      proposalRequests,
      messages: threadMessages.map((message) => {
        const sender = senderById.get(message.senderPersonId);
        return {
          ...message,
          senderName: sender?.name ?? null,
          senderRole: sender === undefined ? null : (sender.role ?? "employer"),
        };
      }),
      viewerCanReply: thread.readsCurrentTopic && thread.viewerCanReply,
      interviewSlots: slots,
      candidacy,
      pairMutual,
      openedByMutualAt,
    };
    return { thread: detail, readsCurrentTopic: thread.readsCurrentTopic };
  });
}
