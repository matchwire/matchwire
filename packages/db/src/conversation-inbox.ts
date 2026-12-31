import { UUID_PATTERN } from "./ids";
import type { ThreadParticipantRole } from "@matchwire/schema";
import { resolveInterestState } from "@matchwire/schema";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { ConversationTriage } from "./conversation-triage";
import { listPairProposalsSince, type PairProposal, toInterestEvent } from "./interests";
import { CANDIDATE_OR_ENGINE_VIEWER } from "./job-visibility";
import {
  listProposalRequests,
  openProposalRequestForPair,
  type ProposalRequestRef,
} from "./proposal-requests";
import { listThreadTopics } from "./messaging";
import {
  type Interest,
  interests,
  jobs,
  type Message,
  messages,
  organizations,
  persons,
  threadParticipants,
  threads,
} from "./schema";
import { foldThreadTopics, type ThreadTopicView, topicJobIds } from "./thread-topics";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Candidates belong to no organization, so their inbox spans employers. Restrict reads to
 * threads where the person participates as a candidate. The web and MCP must use the same
 * interest history and preview rules to agree on the state (ADR-0070).
 */

/** List-preview snippet length (presentation cap — bodies render in full on the thread view). */
const SNIPPET_MAX_LENGTH = 80;

/**
 * How many of the company's latest messages the reply draft reads (`readConversationReplyMaterial`). A
 * read-time cap, not a policy on the thread — older messages stay readable on the thread view.
 */
export const CONVERSATION_INBOUND_CONTEXT_LIMIT = 10;

export { type ConversationTriageState, conversationTriageState } from "./conversation-triage";

/** One conversation on the candidate's inbox (`/conversations/:conversationId` rooms). */
export interface ConversationEntry {
  threadId: string;
  /** The current topic's job (`threads.subject_ref`, the copy of {@link topic} — a ref, never an FK); null on a topicless chat. */
  jobId: string | null;
  /** Null when the job row is gone; capture can outlive the job. */
  jobTitle: string | null;
  /** Published ⇔ true (ADR-0082 visibility fact) — false renders a posting-ended marker. */
  jobPublished: boolean;
  /**
   * The employer participant's display name; null once that person is erased.
   * `conversationEntrySchema` exposes this person fact for MCP callers, while
   * the candidate UI deliberately renders {@link companyName} instead.
   */
  counterpartName: string | null;
  /**
   * The counterpart company name from the job's owning organization. Null only
   * when the job row is gone. It survives the employer person's erasure because
   * it names the organization, not the erased person.
   */
  companyName: string | null;
  messageCount: number;
  /** Null when every message has been erased with its author. */
  latestMessageAt: Date | null;
  /** Latest-message preview, truncated at read time — never persisted. */
  snippet: string | null;
  /** When the thread was born (thread `created_at`). */
  receivedAt: Date;
  /**
   * The chat's current topic (one chat per company; a job, or the agreed
   * terms) — `null` only for a subjectless chat. `jobId` above is its copy
   * when the topic is a job, and null otherwise.
   */
  topic: ThreadTopicView | null;
  /** The earlier topics, newest first, one per topic, never the current one. */
  earlierTopics: ThreadTopicView[];
  /**
   * The chat's FIRST topic as it was (the row the chat was born on) — the
   * room's opening row names it; the fold above may have folded it away
   * (A → B → A keeps A's later turn). Null on a topicless chat.
   */
  birthTopic: ThreadTopicView | null;
  triage: ConversationTriage;
  /**
   * When the mutual that BIRTHED this conversation completed (ADR-0142) —
   * the later of the two winning `interested` verbs' `occurredAt` in the
   * at-birth fold — or `null` for a scout-era thread that predates its
   * pair's mutual. The at-birth fold reads only interest rows committed at
   * (or before) the thread's birth: single-clock by construction (both
   * sides compare `created_at`, and the auto-open rides the completing
   * write's transaction), and stable forever — a later dissolution never
   * rewrites how the room was born. The candidate room renders its opening
   * row from this fact (mutual interest, never unsolicited outreach). A chat born on
   * the agreed terms (`birthTopic.kind === "agreement"` — only the jobless
   * proposal's interested answer opens one) is mutual interest that
   * holds no job: its instant is the birth topic's `openedAt` (the answer's
   * transaction), no pair fold read. NOT exposed on the MCP mirror
   * (explicit field picks).
   */
  openedByMutualAt: Date | null;
}

/**
 * One message of the thread view: the row plus the display facets used to
 * derive actor labels. This is the same shape the employer read
 * (`EmployerThreadMessage`) returns, so both routes render through the one
 * shared bubble module. `origin` rides the row itself; `senderName` /
 * `senderRole` join at read time and degrade to null for an erased sender,
 * never throw. A sender with a persons row but no participant row wrote as
 * the company — the seam admits only the job's staff and visible admins on
 * that side — so the side is `employer`, and the room identifies the sender as the other party.
 */
export interface ConversationMessage extends Message {
  /** The sender's display name; null when the person row is gone. */
  senderName: string | null;
  /**
   * The sender's side of the thread: `candidate` for the person's own
   * participant row, `employer` for every other sender; null only when the
   * person row is gone.
   */
  senderRole: ThreadParticipantRole | null;
}

/** The thread view: the entry plus its messages, oldest first. */
export interface ConversationDetail extends ConversationEntry {
  /**
   * The thread's OWN employer (`threads.organization_id`) — the counterpart
   * a server-side write on this thread (reply, triage) must
   * be filed under. Carried on the row because the inbox spans employers and the caller has no
   * anchor to guess from. Not part of the MCP
   * projection (explicit field picks).
   */
  organizationId: string;
  /** When the sharing-end clock closed this room; null = open. */
  closedAt: Date | null;
  /** The thread's messages in `(created_at, id)` ascending total order. */
  messages: ConversationMessage[];
  /**
   * The company's proposals AFTER this chat opened, one bundle per proposal
   * instant, oldest first (`listPairProposalsSince` after this thread's birth)
   * — the chat's proposal rows and their links to Decisions. A
   * proposal that opened the chat is the opening row's fact, never listed
   * here. The person reads every row; a staff-side reader of this detail
   * reads the job rows of the jobs the whole staff reads (ADR-0149). Not on
   * the inbox entry: a bundle read per row is not an inbox cost.
   */
  proposals: PairProposal[];
  /**
   * The pair's OPEN proposal request (ADR-0231) — the candidate asked for
   * another job and the company has not proposed since; null when none is
   * open. The rail's chip; the request verb refuses `already_requested`
   * while it is non-null. Read through the one predicate every surface reads.
   */
  proposalRequest: ProposalRequestRef | null;
  /**
   * The request lines of this chat, oldest first, closed ones included —
   * the candidate's requests for another job proposal. The person reads
   * every request they made; a staff-side reader of this detail reads the
   * lines folded over the proposal rows above (`foldProposalRequestLines`).
   */
  proposalRequests: ProposalRequestRef[];
}

interface ConversationRow {
  threadId: string;
  jobId: string | null;
  receivedAt: Date;
}

/**
 * The chat's current job, from the `threads.subject_*` copy — `null` unless
 * the subject IS a job. One chat per company means the population is no longer
 * narrowed to `subject_kind = 'job'`, so the kind is the only thing that makes
 * `subject_ref` a job id.
 */
function jobRefOf(row: { subjectKind: string | null; subjectRef: string | null }): string | null {
  return row.subjectKind === "job" ? row.subjectRef : null;
}

/** Join the batch facets (job, counterpart, messages, triage fold) onto scout thread rows. */
async function buildEntries(
  tx: Transaction,
  personSubjectToken: string,
  rows: ConversationRow[],
): Promise<ConversationEntry[]> {
  const threadIds = rows.map((row) => row.threadId);
  // The topic history rides one batched read; its jobs join the facet fetch
  // so the topic history names every earlier job, not only the current one.
  const topicsByThread = await listThreadTopics(tx, threadIds);
  const jobIds = [
    ...new Set([
      ...rows.flatMap((row) => (row.jobId === null ? [] : [row.jobId])),
      ...[...topicsByThread.values()].flatMap((topics) => topicJobIds(topics)),
    ]),
  ];

  // The candidate UI identifies the counterpart by company, so the company
  // name comes from the CHAT'S OWN organization — never the reader's anchor
  // (the inbox spans employers, so an anchor fallback would put one
  // company's name on another company's scout), and from the thread rather
  // than the job so a chat whose topic is the agreed terms (no job) still
  // names its company. Keep this separate from `counterpartName`:
  // conversationEntrySchema preserves the sender's personal name and its
  // erasure-to-null semantics.
  const orgRows = await tx
    .select({ threadId: threads.id, orgName: organizations.name })
    .from(threads)
    .innerJoin(organizations, eq(organizations.id, threads.organizationId))
    .where(inArray(threads.id, threadIds));
  const orgNameByThread = new Map(orgRows.map((row) => [row.threadId, row.orgName]));
  const jobRows =
    jobIds.length === 0
      ? []
      : await tx
          .select({
            id: jobs.id,
            title: jobs.title,
            publishedAt: jobs.publishedAt,
            orgName: organizations.name,
          })
          .from(jobs)
          .leftJoin(organizations, eq(organizations.id, jobs.organizationId))
          .where(inArray(jobs.id, jobIds));
  const jobById = new Map(jobRows.map((job) => [job.id, job]));

  // Thread and job ids are globally unique, so the batch facets key on them
  // alone; each row's organization is whatever its own thread carries. One
  // employer row per thread today (the opener seats exactly one staff
  // member, ADR-0142): a record of the opening — the staff who may write are
  // the job's, not this row — and `counterpartName` is not drawn
  // on any candidate face (the room identifies the sender as the other party).
  const counterpartRows = await tx
    .select({ threadId: threadParticipants.threadId, name: persons.name })
    .from(threadParticipants)
    .innerJoin(persons, eq(threadParticipants.personId, persons.id))
    .where(
      and(inArray(threadParticipants.threadId, threadIds), eq(threadParticipants.role, "employer")),
    );
  const counterpartByThread = new Map(counterpartRows.map((row) => [row.threadId, row.name]));

  const messageRows = await tx
    .select({
      threadId: messages.threadId,
      body: messages.body,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(
      threads,
      and(eq(threads.id, messages.threadId), eq(threads.organizationId, messages.organizationId)),
    )
    // On `threads.id`: PostgreSQL does not carry an IN list on
    // `messages.thread_id` across the join.
    .where(inArray(threads.id, threadIds))
    .orderBy(asc(messages.createdAt), asc(messages.id));
  const messagesByThread = new Map<string, typeof messageRows>();
  for (const row of messageRows) {
    messagesByThread.set(row.threadId, [...(messagesByThread.get(row.threadId) ?? []), row]);
  }

  const interestRows =
    jobIds.length === 0
      ? []
      : await tx
          .select()
          .from(interests)
          .where(
            and(eq(interests.personToken, personSubjectToken), inArray(interests.jobId, jobIds)),
          );
  const interestsByJob = new Map<string, Interest[]>();
  for (const row of interestRows) {
    interestsByJob.set(row.jobId, [...(interestsByJob.get(row.jobId) ?? []), row]);
  }

  return rows.map((row) => {
    const job = row.jobId === null ? undefined : jobById.get(row.jobId);
    const topics = topicsByThread.get(row.threadId) ?? [];
    const { topic, earlierTopics, birthTopic } = foldThreadTopics(topics, (jobId) =>
      jobById.get(jobId),
    );
    // The chat was born on its FIRST topic: the at-birth fold reads that
    // job's pair, whatever the chat has turned to since.
    const birthJobId = topics[0]?.ref ?? row.jobId;
    const threadMessages = messagesByThread.get(row.threadId) ?? [];
    const latest = threadMessages[threadMessages.length - 1];
    const pairInterests = row.jobId === null ? [] : (interestsByJob.get(row.jobId) ?? []);
    const state = resolveInterestState(pairInterests.map(toInterestEvent));
    // Truncate by code point, not UTF-16 unit — a slice through an astral
    // pair would leave a lone surrogate in the preview.
    const latestPoints = latest === undefined ? [] : [...latest.body];
    return {
      threadId: row.threadId,
      jobId: row.jobId,
      jobTitle: job?.title ?? null,
      jobPublished: job?.publishedAt != null,
      counterpartName: counterpartByThread.get(row.threadId) ?? null,
      companyName: orgNameByThread.get(row.threadId) ?? job?.orgName ?? null,
      messageCount: threadMessages.length,
      latestMessageAt: latest?.createdAt ?? null,
      snippet:
        latest === undefined
          ? null
          : latestPoints.length > SNIPPET_MAX_LENGTH
            ? `${latestPoints.slice(0, SNIPPET_MAX_LENGTH).join("")}…`
            : latest.body,
      receivedAt: row.receivedAt,
      topic,
      earlierTopics,
      birthTopic,
      triage: {
        mine: {
          ...(state.personToJob.strong && {
            strong: state.personToJob.strong.kind,
            strongOccurredAt: state.personToJob.strong.occurredAt,
          }),
          ...(state.personToJob.weak && { weak: state.personToJob.weak.kind }),
        },
        employerInterested: state.jobToPerson.strong?.kind === "offered",
        mutual: state.mutual,
      },
      // The at-birth fold: only rows already committed when the thread was
      // born (created_at ≤ thread created_at — one clock, the same canonical
      // fold). Mutual at birth ⇔ the conversation was opened BY the mutual
      // completion (ADR-0142); its instant = the later winning verb.
      openedByMutualAt: (() => {
        if (birthTopic?.kind === "agreement") return birthTopic.openedAt;
        const birthPairInterests =
          birthJobId === null ? [] : (interestsByJob.get(birthJobId) ?? []);
        const atBirth = resolveInterestState(
          birthPairInterests
            .filter((interest) => interest.createdAt <= row.receivedAt)
            .map(toInterestEvent),
        );
        return atBirth.mutual &&
          atBirth.personToJob.strong !== undefined &&
          atBirth.jobToPerson.strong !== undefined
          ? new Date(
              Math.max(
                atBirth.personToJob.strong.occurredAt.getTime(),
                atBirth.jobToPerson.strong.occurredAt.getTime(),
              ),
            )
          : null;
      })(),
    };
  });
}

/**
 * The shared predicate for a received scout thread — BOTH the list and the
 * getter ride this filter, so every candidate read admits the same population.
 */
function conversationFilter(personId: string) {
  return and(eq(threadParticipants.personId, personId), eq(threadParticipants.role, "candidate"));
}

/**
 * The person's conversations — one chat per company, whatever its topic:
 * entries for exactly the threads where the person participates with role
 * `candidate`.
 * Order: latest activity (`latestMessageAt`, fallback `receivedAt`) desc,
 * `threadId` desc.
 *
 * The list spans every employer that scouted the person: a
 * candidate has no organization to be narrowed to (ADR-0070), and a chat that
 * was ever on a job only its assignees see is there like any other
 * (ADR-0149 narrows what the staff read, never the person). The read takes no
 * viewer because it serves the person alone; the company's side of a chat is
 * `employer-inbox.ts`'s. An unknown or erased `personId` yields `[]`, matching
 * `listPersonInterests`.
 */
export async function listConversationsForPerson(
  db: AnyDb,
  personId: string,
): Promise<ConversationEntry[]> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) return [];

    const rows = await tx
      .select({
        threadId: threads.id,
        subjectKind: threads.subjectKind,
        subjectRef: threads.subjectRef,
        receivedAt: threads.createdAt,
      })
      .from(threads)
      .innerJoin(threadParticipants, eq(threadParticipants.threadId, threads.id))
      .where(conversationFilter(personId));
    // A topicless chat is on the list too (the employer side's posture): the
    // chat is the pair's, whatever it is about. `subject_ref` is only a job
    // when `subject_kind` says so — the filter no longer narrows to `job`, so
    // the KIND has to be read here or a `person`-subject chat would hand a
    // person id out under the name `jobId` (the employer side reads it the
    // same way, `employer-inbox.ts`).
    const conversationRows: ConversationRow[] = rows.map((row) => ({
      threadId: row.threadId,
      jobId: jobRefOf(row),
      receivedAt: row.receivedAt,
    }));
    if (conversationRows.length === 0) return [];

    const entries = await buildEntries(tx, person.subjectToken, conversationRows);
    return entries.sort((a, b) => {
      const aAt = (a.latestMessageAt ?? a.receivedAt).getTime();
      const bAt = (b.latestMessageAt ?? b.receivedAt).getTime();
      if (aAt !== bAt) return bAt - aAt;
      return a.threadId < b.threadId ? 1 : a.threadId > b.threadId ? -1 : 0;
    });
  });
}

/**
 * One received scout with its messages — whatever the chat is about (a job,
 * the agreed terms, or nothing: `jobId` is null off a job topic). When the
 * thread is nonexistent, garbage-id, or the person is not its
 * `candidate`-role participant, the read returns one identical `null`, so the
 * result does not provide an existence oracle. It opens message BODIES and
 * serves the person alone, like {@link listConversationsForPerson}. The
 * thread's own organization anchors the thread's facets.
 */
export async function getConversationForPerson(
  db: AnyDb,
  input: { personId: string; threadId: string },
): Promise<ConversationDetail | null> {
  if (!UUID_PATTERN.test(input.threadId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) return null;

    const [row] = await tx
      .select({
        threadId: threads.id,
        organizationId: threads.organizationId,
        subjectKind: threads.subjectKind,
        subjectRef: threads.subjectRef,
        receivedAt: threads.createdAt,
        closedAt: threads.closedAt,
      })
      .from(threads)
      .innerJoin(threadParticipants, eq(threadParticipants.threadId, threads.id))
      .where(and(eq(threads.id, input.threadId), conversationFilter(input.personId)))
      .limit(1);
    if (row === undefined) return null;

    const [entry] = await buildEntries(tx, person.subjectToken, [
      { threadId: row.threadId, jobId: jobRefOf(row), receivedAt: row.receivedAt },
    ]);
    if (entry === undefined) return null;

    const threadMessages = await tx
      .select()
      .from(messages)
      .where(
        and(eq(messages.organizationId, row.organizationId), eq(messages.threadId, row.threadId)),
      )
      .orderBy(asc(messages.createdAt), asc(messages.id));

    // Fetch the display facets used to derive actor labels with one bounded
    // IN-query over the thread's distinct senders. Side: the person's own
    // candidate participant row says candidate; every other sender wrote as
    // the company, participant row or not. Name from persons; a
    // gone row degrades to null instead of throwing.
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
                eq(threadParticipants.threadId, row.threadId),
              ),
            )
            .where(inArray(persons.id, senderPersonIds));
    const senderById = new Map(senderRows.map((sender) => [sender.personId, sender]));
    // The person reads every row the company wrote to them, and the open
    // request reads the same proposals the rows do.
    const proposals = await listPairProposalsSince(
      tx,
      { organizationId: row.organizationId },
      CANDIDATE_OR_ENGINE_VIEWER,
      { personToken: person.subjectToken, threadId: row.threadId },
    );
    const chat = {
      organizationId: row.organizationId,
      personId: input.personId,
      threadId: row.threadId,
    };
    const proposalRequest = await openProposalRequestForPair(tx, chat, CANDIDATE_OR_ENGINE_VIEWER);
    const proposalRequests = await listProposalRequests(tx, chat, CANDIDATE_OR_ENGINE_VIEWER);

    return {
      ...entry,
      organizationId: row.organizationId,
      closedAt: row.closedAt,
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
    };
  });
}
