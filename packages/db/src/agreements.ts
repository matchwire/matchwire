import {
  type AgreementAnswer,
  type AgreementOrigin,
  type DisclosureContext,
  NOTIFICATION_EVENT_VERSION,
  type NotificationChannel,
  OPEN_THREAD_INPUT_VERSION,
} from "@matchwire/schema";
import { and, desc, eq, isNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { sameUuid, UUID_PATTERN } from "./ids";
import {
  agreementChatVisibleSql,
  agreementRowSeatVisibleSql,
  threadEmployerVoiceSql,
  threadJobVisibleSql,
} from "./job-visibility";
import { agreementStaffAddressees, endedAgreementIds } from "./seat-staff";
import { lockInterestPair } from "./pair-lock";
import {
  findOpenThreadForPair,
  MessagingRefusedError,
  openThreadCore,
  switchThreadTopicCore,
} from "./messaging";
import {
  publishNotification,
  type PublishNotificationResult,
  publishNotificationsBestEffort,
} from "./notifications";
import {
  agreements,
  matchOutcomes,
  organizations,
  persons,
  type Thread,
  threadParticipants,
  threads,
} from "./schema";
import { seatColumns } from "./seat";
import { threadLineNoticeJobId, threadLinePeriod } from "./thread-topics";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";
import { defaultChannels } from "./notification-channels";

/**
 * The agreement seam (ADR-0229) — the ONE writer of `agreements`.
 *
 * An agreement is the fact that a candidate and a company agreed on terms
 * independently of any job posting (product canon §3 6.). The company
 * records it in the pair's chat ({@link recordAgreement}); the person answers
 * "proceed with this agreement" or declines in Decisions
 * ({@link answerAgreement}); a proceed turns the chat's topic into the
 * agreement through the messaging seam's own topic writer, in the same
 * transaction. Nothing of the terms is written anywhere — the row has no
 * free-text column, no message is posted, and history keeps only the one
 * sentence that the agreement is independent of any posting (the derived
 * topic-change row and the decided record). A decline writes the answer and
 * nothing else: no topic move, no notification, no history line; the company
 * may record again. When the sharing-end clock closes the chat first, a
 * record still awaiting its answer lapses
 * ({@link lapseAgreementsOfClosedChats}): it is no longer anyone's question.
 *
 * The jobless proposal (`origin = 'proposal'`, product canon §3 4.) rides
 * the same row through two tx-composable cores the interest spine's
 * `proposeJobs` / `answerProposal` call inside their own transactions
 * ({@link recordProposalTermsCore} / {@link answerProposalTermsCore}): the
 * company proposes terms independent of any job posting BEFORE any chat
 * (`thread_id` NULL), the person answers interested or pass inside the
 * company's one proposal item, and an interested answer opens the pair's
 * chat with the agreement as its topic from the start (or re-topics the
 * standing one), fills `thread_id`, and captures the pair's mutual interest
 * as a `match_outcomes` row on the agreement seat — the row the EE credit
 * ledger reads, the same capture the job road writes. A pass writes
 * `decline` and nothing else — the company may propose again.
 *
 * Premise of a record: the pair's OPEN chat exists and the actor sits on its
 * employer side — under the one-chat-per-pair rule an open chat IS the
 * evidence the pair once became mutual (ADR-0142), so the seam reads no
 * interest fold. Writes take the pair's advisory lock (the mutual composer's
 * and the slot proposal's outermost lock) so two records or a record racing
 * an answer serialize; the partial unique index `agreements_open_unique`
 * backs the lock structurally.
 */

/** Why the agreement seam refused; every refusal writes zero rows. */
export type AgreementRefusalReason =
  /** {@link recordAgreement}: no such open chat in this organization. */
  | "thread_not_found"
  /** The chat is a closed record (sharing-end clock): no side may write. */
  | "thread_closed"
  /**
   * {@link recordAgreement}: the actor is neither assigned staff of the chat's
   * routing job nor an admin who can see it (nor, on a chat that never had a
   * job topic, the agreement's recorder or an admin) — the same voice
   * predicate the message writer applies (`threadEmployerVoiceSql`):
   * whoever may reply may record, and nobody else.
   */
  | "not_thread_staff"
  /**
   * {@link recordAgreement}: the actor is the chat's CANDIDATE-side participant
   * — the internal-applicant shape (the same person on the roster, even as the
   * job's staff or an admin, and in the candidate seat). Asked BEFORE the
   * voice predicate, exactly as the message writer asks it, so the candidate
   * seat never records its own hiring as the company.
   */
  | "not_employer_participant"
  /**
   * Keep this reason for web and MCP label maps even though the writer no longer emits
   * it.
   */
  | "not_participant"
  /** {@link recordAgreement}: the chat's candidate participant is gone (erased). */
  | "candidate_not_found"
  /** {@link recordAgreement} / {@link recordProposalTermsCore}: the pair already holds a record awaiting the person's answer. */
  | "already_recorded"
  /** {@link recordAgreement} / {@link recordProposalTermsCore}: the selection on the topic's terms has not ended. */
  | "already_agreed"
  /**
   * {@link answerAgreement}: no open agreement of this person by this id —
   * a garbage id, another person's record, and an answered record are one
   * indistinguishable refusal (no existence oracle, the `no_open_proposal`
   * posture).
   */
  | "no_open_agreement";

/** Stable per-reason refusal wording — fixed strings, no runtime values. */
export const AGREEMENT_REFUSAL_MESSAGES: Record<AgreementRefusalReason, string> = {
  thread_not_found: "no such open chat in this organization",
  thread_closed: "the chat is closed and keeps its record read-only",
  not_thread_staff:
    "the actor is neither assigned staff of the chat's job nor an admin who can see it",
  not_employer_participant:
    "only the chat's company side may record an agreement — the actor holds its candidate seat",
  not_participant: "only the chat's employer-side participant may record an agreement",
  candidate_not_found: "the chat's candidate is gone",
  already_recorded: "a record of this pair is already awaiting the candidate's answer",
  already_agreed: "the selection on the current terms has not ended",
  no_open_agreement: "no open agreement of this person by that id",
};

/** Typed refusal of the agreement seam (the ADR-0092 `ErasureRefusedError` shape). */
export class AgreementRefusedError extends Error {
  override name = "AgreementRefusedError";
  constructor(readonly reason: AgreementRefusalReason) {
    super(AGREEMENT_REFUSAL_MESSAGES[reason]);
  }
}

function refuse(reason: AgreementRefusalReason): never {
  throw new AgreementRefusedError(reason);
}

export interface RecordAgreementInput {
  /**
   * The staff member recording it — must hold the company's voice in the chat
   * (the routing job's staff or an admin who can see it, `threadEmployerVoiceSql`).
   */
  actorPersonId: string;
  /** The pair's chat (`threads.id`) the terms were agreed in. */
  threadId: string;
}

export interface RecordAgreementResult {
  agreementId: string;
  recordedAt: Date;
  /** false when the post-commit publish failed; the row stands — re-issue via {@link publishAgreementNotifications}. */
  notificationsPublished: boolean;
  notifications: PublishNotificationResult[];
}

/**
 * The company's move: record that terms were agreed independently of any
 * job posting. One transaction under the pair's lock — the chat is this
 * organization's and open, the actor holds the company's voice in it (the
 * same predicate the reply box reads), the
 * current terms have no remaining selection, no record of the pair is still
 * awaiting an answer — then ONE row (`origin = 'chat'`, the pair's
 * conversation instant as `created_at` and `recorded_at`). After commit, `agreement_recorded` reaches the
 * candidate (subject = the record; dedupe `agreement:<id>:recorded`).
 * Refusals write nothing.
 */
export async function recordAgreement(
  db: AnyDb,
  context: DisclosureContext,
  input: RecordAgreementInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<RecordAgreementResult> {
  const written = await withTransaction(db, async (tx) => {
    const readThread = () =>
      tx
        .select({
          id: threads.id,
          subjectRef: threads.subjectRef,
          organizationId: threads.organizationId,
          subjectKind: threads.subjectKind,
          closedAt: threads.closedAt,
          // The company's voice for THIS actor (ADR-0149's seam): the
          // routing job's staff or an admin who can see it; on a chat that
          // never had a job, the recorder or an admin.
          actorVoice: sql<boolean>`${threadEmployerVoiceSql({ personId: input.actorPersonId })}`,
        })
        .from(threads)
        .where(
          and(
            eq(threads.id, input.threadId),
            eq(threads.organizationId, context.organizationId),
            // ADR-0149: a chat about a job the recorder cannot see is the same
            // answer as a chat that does not exist.
            threadJobVisibleSql({ personId: input.actorPersonId }, context.organizationId),
          ),
        )
        .limit(1);
    const [thread] = await readThread();
    if (thread === undefined) refuse("thread_not_found");
    if (thread.closedAt !== null) refuse("thread_closed");
    const participants = await tx
      .select({
        personId: threadParticipants.personId,
        role: threadParticipants.role,
        subjectToken: persons.subjectToken,
      })
      .from(threadParticipants)
      .innerJoin(persons, eq(persons.id, threadParticipants.personId))
      .where(eq(threadParticipants.threadId, thread.id));
    // The candidate seat never speaks for the company, whatever else the
    // person is (the message writer's own order: seat first, voice second).
    if (
      participants.some(
        (row) => sameUuid(row.personId, input.actorPersonId) && row.role === "candidate",
      )
    ) {
      refuse("not_employer_participant");
    }
    if (!thread.actorVoice) refuse("not_thread_staff");
    const candidate = participants.find((row) => row.role === "candidate");
    if (candidate === undefined) refuse("candidate_not_found");
    // The pair's outermost lock: serializes with the mutual composer, the
    // slot proposal and the answer below.
    const at = await lockInterestPair(tx, thread.organizationId, candidate.subjectToken);
    // Re-read the chat under the lock: a concurrent proceed may have moved
    // the topic, and the sharing-end clock — which takes this lock before it
    // closes the pair — may have closed it, lapsing every record it held.
    const [locked] = await readThread();
    if (locked === undefined) refuse("thread_not_found");
    if (locked.closedAt !== null) refuse("thread_closed");
    if (!locked.actorVoice) refuse("not_thread_staff");
    if (await topicBlocksTerms(tx, locked, candidate.personId)) refuse("already_agreed");
    const [open] = await tx
      .select({ id: agreements.id })
      .from(agreements)
      .where(
        and(
          eq(agreements.organizationId, thread.organizationId),
          eq(agreements.personId, candidate.personId),
          isNull(agreements.answer),
        ),
      )
      .limit(1);
    // Any open record of the pair — a proposal-born one whose recorder is
    // gone included: only a new terms proposal re-arms that row (Q5); the
    // chat-born record waits for the person to answer it or the company to
    // re-propose. Residue, stated: `agreements_open_unique` keeps one open
    // row per pair, so this door refuses until that row is resolved.
    if (open !== undefined) refuse("already_recorded");
    const [row] = await tx
      .insert(agreements)
      .values({
        organizationId: thread.organizationId,
        personId: candidate.personId,
        threadId: thread.id,
        origin: "chat",
        recordedByPersonId: input.actorPersonId,
        createdAt: at,
        recordedAt: at,
      })
      .returning();
    if (row === undefined) throw new Error("agreement insert returned no row");
    return row;
  });
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "recordAgreement",
    () => publishAgreementNotifications(db, context, written.id, channels),
  );
  return {
    agreementId: written.id,
    recordedAt: written.recordedAt,
    notificationsPublished,
    notifications,
  };
}

export interface AnswerAgreementInput {
  /** The answering person's opaque `subject_token` — the record must be theirs. */
  personToken: string;
  agreementId: string;
  answer: AgreementAnswer;
}

export interface AnswerAgreementResult {
  answer: AgreementAnswer;
  /** true ⇔ the chat's topic moved to this agreement (a proceed on an open chat). */
  topicSwitched: boolean;
  /** The pair's chat the record names. */
  threadId: string;
  notificationsPublished: boolean;
  notifications: PublishNotificationResult[];
}

/**
 * The person's answer, stamped with the pair's conversation instant
 * (`lockInterestPair` — read after the lock, so an answer that queued behind
 * a turn of the chat is later than it). `proceed`: the answer is written
 * and, in the same transaction and at the same instant, the chat's topic
 * becomes this agreement
 * (`switchThreadTopicCore` — a closed chat refuses `thread_closed` and the
 * whole answer rolls back); after commit `agreement_answered` reaches the
 * company (see {@link publishAgreementNotifications}). `decline`: the answer
 * is written and nothing else — no topic move, no notification, no history
 * line; the company may record again. Refuses `no_open_agreement` unless the
 * record is this person's and still unanswered.
 */
export async function answerAgreement(
  db: AnyDb,
  input: AnswerAgreementInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<AnswerAgreementResult> {
  const written = await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.subjectToken, input.personToken))
      .limit(1);
    if (person === undefined) refuse("no_open_agreement");
    const [openAgreement] = await tx
      .select({ organizationId: agreements.organizationId, threadId: agreements.threadId })
      .from(agreements)
      .where(
        and(
          eq(agreements.id, input.agreementId),
          eq(agreements.personId, person.id),
          isNull(agreements.answer),
        ),
      )
      .limit(1);
    if (openAgreement === undefined || openAgreement.threadId === null) refuse("no_open_agreement");
    const at = await lockInterestPair(tx, openAgreement.organizationId, input.personToken);
    // The answer is written once: a lost race (another answer under the
    // lock) updates zero rows and refuses like a missing record.
    const [answered] = await tx
      .update(agreements)
      .set({ answer: input.answer, answeredAt: at, updatedAt: sql`now()` })
      .where(and(eq(agreements.id, input.agreementId), isNull(agreements.answer)))
      .returning();
    if (answered === undefined) refuse("no_open_agreement");
    let topicSwitched = false;
    if (input.answer === "proceed") {
      try {
        topicSwitched = (
          await switchThreadTopicCore(tx, {
            threadId: openAgreement.threadId,
            topic: { kind: "agreement", ref: input.agreementId },
          })
        ).switched;
      } catch (error) {
        if (error instanceof MessagingRefusedError && error.reason === "thread_closed") {
          refuse("thread_closed");
        }
        throw error;
      }
    }
    return { agreement: answered, threadId: openAgreement.threadId, topicSwitched };
  });
  const { notifications, notificationsPublished } =
    input.answer === "proceed"
      ? await publishNotificationsBestEffort("answerAgreement", () =>
          publishAgreementNotifications(
            db,
            { organizationId: written.agreement.organizationId },
            written.agreement.id,
            channels,
          ),
        )
      : { notifications: [], notificationsPublished: true };
  return {
    answer: input.answer,
    topicSwitched: written.topicSwitched,
    threadId: written.threadId,
    notificationsPublished,
    notifications,
  };
}

/**
 * The sharing-end clock's leg for the pair's agreement records: in
 * the clock's own transaction, after the pair's chats are closed, every
 * chat-born record of the pair still awaiting its answer whose chat is now
 * closed gets `lapsed`, stamped with the closure instant. A closed chat
 * cannot take the proceed's turn of the topic, so such a record is a question
 * the person can never say yes to — and while it stands, the pair's
 * one-open-record rule (`agreements_open_unique`) shuts the record and the
 * terms proposal for every later chat of the pair. A lapsed record is nobody's
 * question: the decision queue, the gates and the answer read `answer IS NULL`
 * and pass it by, and every reader that serves a record by its value reads it
 * as no record. A proposal-born record awaiting its answer names no chat and
 * is left alone — its interested answer opens a fresh one. Idempotent by the
 * `answer IS NULL` predicate. Tx-taking system arm: the sweep holds the pair's
 * lock, so a record or an answer racing the closure lands wholly before it or
 * sees it.
 */
export async function lapseAgreementsOfClosedChats(
  tx: Transaction,
  input: { organizationId: string; personId: string; closedAt: Date },
): Promise<{ lapsed: number }> {
  const lapsed = await tx
    .update(agreements)
    .set({ answer: "lapsed", answeredAt: input.closedAt, updatedAt: sql`now()` })
    .where(
      and(
        eq(agreements.organizationId, input.organizationId),
        eq(agreements.personId, input.personId),
        eq(agreements.origin, "chat"),
        isNull(agreements.answer),
        sql`EXISTS (
          SELECT 1 FROM ${threads}
          WHERE ${threads.id} = ${agreements.threadId}
            AND ${threads.closedAt} IS NOT NULL
        )`,
      ),
    )
    .returning({ id: agreements.id });
  return { lapsed: lapsed.length };
}

export interface RecordProposalTermsInput {
  organizationId: string;
  /** The person proposed to (`persons.id`). */
  personId: string;
  /** The staff member proposing — the record's recorder and the employer side of the chat the answer opens. */
  actorPersonId: string;
  /** The proposal's instant (`recorded_at`) — `proposeJobs` stamps its whole batch with one. */
  occurredAt: Date;
}

/**
 * What stands between a pair and a terms proposal: the refusal it would
 * meet — `already_agreed` until selection on the current terms ends,
 * `already_recorded` when a record of the pair
 * (any origin) awaits its answer — or the ONE exception, an unanswered
 * proposal-born row whose recorder is gone, which a new proposal re-arms in
 * place (`rearmable`, its id) rather than refuses.
 */
interface TermsStanding {
  refusal: "already_recorded" | "already_agreed" | null;
  rearmable: string | null;
}

/**
 * The pair's lock for a core that is handed the person by id — a no-op
 * under the composer that already holds it, the lock itself for a caller
 * that does not. Returns the pair's conversation instant.
 */
async function lockPersonPair(
  tx: Transaction,
  pair: { organizationId: string; personId: string },
): Promise<SQL> {
  const [person] = await tx
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, pair.personId))
    .limit(1);
  if (person === undefined) refuse("candidate_not_found");
  return await lockInterestPair(tx, pair.organizationId, person.subjectToken);
}

async function topicBlocksTerms(
  tx: Transaction,
  thread: Pick<Thread, "id" | "organizationId" | "subjectKind" | "subjectRef">,
  personId: string,
): Promise<boolean> {
  if (thread.subjectKind !== "agreement") return false;
  if (thread.subjectRef === null) return true;
  const ended = await endedAgreementIds(tx, thread.organizationId, [thread.subjectRef], {
    threadId: thread.id,
    personId,
  });
  return !ended.has(thread.subjectRef);
}

async function readTermsStanding(
  tx: Transaction,
  pair: { organizationId: string; personId: string },
): Promise<TermsStanding> {
  const openThread = await findOpenThreadForPair(tx, pair);
  if (openThread !== undefined) {
    const [thread] = await tx
      .select({
        id: threads.id,
        organizationId: threads.organizationId,
        subjectKind: threads.subjectKind,
        subjectRef: threads.subjectRef,
      })
      .from(threads)
      .where(eq(threads.id, openThread.id))
      .limit(1);
    if (!thread || (await topicBlocksTerms(tx, thread, pair.personId)))
      return { refusal: "already_agreed", rearmable: null };
  }
  const [open] = await tx
    .select({
      id: agreements.id,
      origin: agreements.origin,
      recordedByPersonId: agreements.recordedByPersonId,
    })
    .from(agreements)
    .where(
      and(
        eq(agreements.organizationId, pair.organizationId),
        eq(agreements.personId, pair.personId),
        isNull(agreements.answer),
      ),
    )
    .limit(1);
  if (open === undefined) return { refusal: null, rearmable: null };
  if (open.origin === "proposal" && open.recordedByPersonId === null) {
    return { refusal: null, rearmable: open.id };
  }
  return { refusal: "already_recorded", rearmable: null };
}

/**
 * The read-only mirror of {@link recordProposalTermsCore}'s gate — the ONE
 * expression the proposal writer reads for its `already_proposed` (terms)
 * before it writes and the core re-reads under the pair lock. `null` when a
 * terms proposal may land (nothing stands, a passed or agreed-then-closed
 * record, or a recorder-less open row the proposal re-arms).
 */
export async function standingTermsRefusal(
  tx: Transaction,
  pair: { organizationId: string; personId: string },
): Promise<"already_recorded" | "already_agreed" | null> {
  return (await readTermsStanding(tx, pair)).refusal;
}

/**
 * The jobless proposal's write — the tx-composable core `proposeJobs` calls
 * AFTER its own gates (the person, the formed pair, the refusal, the pair
 * lock): terms independent of a job posting, with or without an open chat.
 * Refuses `already_recorded` while a record of the pair awaits an answer
 * and `already_agreed` until selection on the current terms ends. The caller
 * maps both to `already_proposed`.
 * One exception: an unanswered proposal-born row whose recorder is gone is
 * no standing question (the seat drops it, the answer refuses it), so a new
 * proposal RE-ARMS that row in place — new recorder, new instants — rather
 * than stacking a second open row against `agreements_open_unique`. Either
 * way the row stands (`created_at`) at the pair's conversation instant, the
 * database's time its page reads it by; `recorded_at` is the proposal's own
 * instant, the caller's. No
 * notification is published here: the caller's `proposal_received` carries
 * the proposal, terms and jobs alike.
 */
export async function recordProposalTermsCore(
  tx: Transaction,
  input: RecordProposalTermsInput,
): Promise<{ agreementId: string; recordedAt: Date; rearmed: boolean }> {
  const at = await lockPersonPair(tx, input);
  const standing = await readTermsStanding(tx, input);
  if (standing.refusal !== null) refuse(standing.refusal);
  if (standing.rearmable !== null) {
    const [rearmed] = await tx
      .update(agreements)
      .set({
        recordedByPersonId: input.actorPersonId,
        createdAt: at,
        recordedAt: input.occurredAt,
        updatedAt: sql`now()`,
      })
      .where(and(eq(agreements.id, standing.rearmable), isNull(agreements.answer)))
      .returning({ id: agreements.id, recordedAt: agreements.recordedAt });
    if (rearmed === undefined) refuse("already_recorded");
    return { agreementId: rearmed.id, recordedAt: rearmed.recordedAt, rearmed: true };
  }
  const [row] = await tx
    .insert(agreements)
    .values({
      organizationId: input.organizationId,
      personId: input.personId,
      threadId: null,
      origin: "proposal",
      recordedByPersonId: input.actorPersonId,
      createdAt: at,
      recordedAt: input.occurredAt,
    })
    .returning({ id: agreements.id, recordedAt: agreements.recordedAt });
  if (row === undefined) throw new Error("agreement insert returned no row");
  return { agreementId: row.id, recordedAt: row.recordedAt, rearmed: false };
}

export interface AnswerProposalTermsCoreInput {
  agreementId: string;
  /** The answering person (`persons.id`) — the record must be theirs. */
  personId: string;
  answer: "interested" | "pass";
  /**
   * The caller's instant of the answer — the pair's outcome row alone
   * carries it (`match_outcomes.occurred_at`); left out, that row takes the
   * answer's own instant. The answer itself is never stamped with it.
   */
  occurredAt?: Date;
}

export interface AnswerProposalTermsCoreResult {
  answer: AgreementAnswer;
  organizationId: string;
  /** The pair's chat after an interested answer (opened now or re-topiced); null on a pass. */
  threadId: string | null;
  /** The chat this answer opened, when the pair had none. */
  openedThread?: Thread;
}

/**
 * The person's answer to the terms row — the tx-composable core
 * `answerProposal` calls under the pair lock. The row must be this
 * person's, proposal-born, unanswered and still carry its recorder (a row
 * whose recorder is gone is no standing question — the seat drops it the
 * way it drops an unpublished job's offer); anything else is one
 * `no_open_agreement`, which the caller maps onto `no_open_proposal`.
 * `interested` writes `proceed` and, in the same transaction, opens the
 * pair's chat with the agreement as its first topic (`openThreadCore`, the
 * candidate and the recorder as its two sides) or turns the standing OPEN
 * chat to it (`switchThreadTopicCore`); a closed chat is no open chat — the
 * pair resolver reads open chats only — so the answer opens a fresh one
 * beside the closed record, exactly as the mutual composer does. Then it
 * fills `thread_id` and writes the pair's `mutual_interest` outcome row on
 * the agreement seat (`job_id` NULL) — one row per answer, the way the job
 * road writes one per job, so the EE ledger's per-person fold sees this
 * road too; the consumption's announcement to the edition's after-commit
 * hooks is the composer's (`answerProposal`), after its commit. `pass`
 * writes `decline` and nothing else. Either answer is stamped
 * (`answered_at`) with the pair's conversation instant, the one the chat's
 * turn or birth in this transaction carries: the answer is read by the
 * period that instant falls in, so it is never a caller's clock.
 */
export async function answerProposalTermsCore(
  tx: Transaction,
  input: AnswerProposalTermsCoreInput,
): Promise<AnswerProposalTermsCoreResult> {
  const [openAgreement] = await tx
    .select({
      organizationId: agreements.organizationId,
      recordedByPersonId: agreements.recordedByPersonId,
    })
    .from(agreements)
    .where(
      and(
        eq(agreements.id, input.agreementId),
        eq(agreements.personId, input.personId),
        eq(agreements.origin, "proposal"),
        isNull(agreements.answer),
      ),
    )
    .limit(1);
  if (openAgreement === undefined || openAgreement.recordedByPersonId === null)
    refuse("no_open_agreement");
  const answer: AgreementAnswer = input.answer === "interested" ? "proceed" : "decline";
  const at = await lockPersonPair(tx, {
    organizationId: openAgreement.organizationId,
    personId: input.personId,
  });
  const [answered] = await tx
    .update(agreements)
    .set({ answer, answeredAt: at, updatedAt: sql`now()` })
    .where(and(eq(agreements.id, input.agreementId), isNull(agreements.answer)))
    .returning({ id: agreements.id });
  if (answered === undefined) refuse("no_open_agreement");
  if (answer === "decline") {
    return { answer, organizationId: openAgreement.organizationId, threadId: null };
  }
  const topic = { kind: "agreement" as const, ref: input.agreementId };
  const standing = await findOpenThreadForPair(tx, {
    organizationId: openAgreement.organizationId,
    personId: input.personId,
  });
  let threadId: string;
  let openedThread: Thread | undefined;
  if (standing !== undefined) {
    await switchThreadTopicCore(tx, { threadId: standing.id, topic });
    threadId = standing.id;
  } else {
    openedThread = await openThreadCore(tx, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: openAgreement.organizationId,
      subject: topic,
      participants: [
        { personId: input.personId, role: "candidate" },
        { personId: openAgreement.recordedByPersonId, role: "employer" },
      ],
    });
    threadId = openedThread.id;
  }
  await tx
    .update(agreements)
    .set({ threadId, updatedAt: sql`now()` })
    .where(eq(agreements.id, input.agreementId));
  const [person] = await tx
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, input.personId))
    .limit(1);
  if (person === undefined) refuse("no_open_agreement");
  await tx.insert(matchOutcomes).values({
    organizationId: openAgreement.organizationId,
    provenance: "provided",
    occurredAt: input.occurredAt ?? at,
    personToken: person.subjectToken,
    ...seatColumns({ kind: "agreement", agreementId: input.agreementId }),
    kind: "mutual_interest",
    detail: null,
  });
  return {
    answer,
    organizationId: openAgreement.organizationId,
    threadId,
    ...(openedThread !== undefined && { openedThread }),
  };
}

/**
 * Publish (or re-publish) the notifications an agreement's current state
 * owes — the seam's retry path, idempotent through dedupe keys:
 *
 * - unanswered → `agreement_recorded` to the candidate (subject = the
 *   record, `agreement:<id>:recorded`);
 * - `proceed` → `agreement_answered` to the company (subject = the chat,
 *   `agreement:<id>:answered`): the staff member who recorded it while they
 *   are still full staff of the organization, else the chat's full-staff
 *   assignee gated on, else the owners of, the job the chat was on when the
 *   person answered — the period the answer was given in, the agreement
 *   seat's own staff. The candidate-sent
 *   `message_received` forward set holds the same three people in ITS
 *   order — assignee, last job's owners, then the recorder, and the
 *   recorder only for a chat that never had a job topic: the
 *   seat asks whose agreement this is, the chat asks whose reply it is.
 *   No name rides the mail;
 * - `decline` → nothing.
 */
export async function publishAgreementNotifications(
  db: AnyDb,
  context: DisclosureContext,
  agreementId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({
        agreement: agreements,
        candidateToken: persons.subjectToken,
      })
      .from(agreements)
      .innerJoin(persons, eq(persons.id, agreements.personId))
      .where(
        and(eq(agreements.id, agreementId), eq(agreements.organizationId, context.organizationId)),
      )
      .limit(1);
    if (row === undefined) {
      throw new RangeError(`agreement ${agreementId} does not exist in this organization`);
    }
    const agreement = row.agreement;
    if (agreement.answer === null) {
      return [
        await publishNotification(
          tx,
          {
            schemaVersion: NOTIFICATION_EVENT_VERSION,
            kind: "agreement_recorded",
            organizationId: agreement.organizationId,
            recipientToken: row.candidateToken,
            addressedTo: "candidate",
            subject: { kind: "agreement", ref: agreement.id },
            dedupeKey: `${AGREEMENT_NOTICE_KEY_PREFIX}${agreement.id}:recorded`,
            occurredAt: agreement.recordedAt,
          },
          channels,
        ),
      ];
    }
    if (agreement.answer !== "proceed" || agreement.threadId === null) return [];
    // The answer is a line of the chat: its recipients and its job are read
    // from the period it was given in — the history row that turned the
    // chat to this record — never from the chat's topic at this read.
    const period = await threadLinePeriod(tx, agreement.organizationId, agreement.threadId, {
      agreementId: agreement.id,
    });
    const jobId = threadLineNoticeJobId(period);
    const owners = await agreementStaffAddressees(
      tx,
      agreement.organizationId,
      agreement,
      "owner",
      { period },
    );
    const results: PublishNotificationResult[] = [];
    for (const owner of owners) {
      results.push(
        await publishNotification(
          tx,
          {
            schemaVersion: NOTIFICATION_EVENT_VERSION,
            kind: "agreement_answered",
            organizationId: agreement.organizationId,
            recipientToken: owner.subjectToken,
            addressedTo: "staff",
            subject: {
              kind: "thread",
              ref: agreement.threadId,
              ...(jobId === undefined ? {} : { jobId }),
            },
            dedupeKey: `${AGREEMENT_NOTICE_KEY_PREFIX}${agreement.id}${AGREEMENT_ANSWERED_NOTICE_KEY_SUFFIX}`,
            occurredAt: agreement.answeredAt ?? agreement.recordedAt,
          },
          channels,
        ),
      );
    }
    return results;
  });
}

/** The pair's latest record that exists for one staff reader of a chat — the room's current-state line. */
export interface PairAgreementState {
  id: string;
  /** `chat` (recorded in the chat) or `proposal` (the jobless proposal, pre-chat). */
  origin: AgreementOrigin;
  recordedAt: Date;
  answer: AgreementAnswer | null;
  answeredAt: Date | null;
  /**
   * The pair's chat the record names; null while a proposal-born record
   * awaits its answer, and null for a record of another chat the reader
   * cannot read — the seat's staff hold the record, never a reference to
   * its chat.
   */
  threadId: string | null;
}

/** One staff reader's reading of ONE chat — what {@link latestAgreementForPair} tests every record against. */
export interface PairAgreementReading {
  /** The chat being read. */
  threadId: string;
  /** The reader's period test over that chat (`threadInstantReadableSql`). */
  instantReadable: (at: SQLWrapper) => SQL;
  /** The staff reader; a caller bound to no person is on nobody's staff. */
  viewer: { personId: string | null };
}

/**
 * The two period tests a chat's page puts to a record of that chat, over the
 * `agreements` row in scope: the record is a line of the period it was
 * written in, read on `created_at`, and its answer a fact of the period it
 * was given in, read on `answered_at`.
 * {@link latestAgreementForPair} and the delivery log's read
 * ({@link agreementAnswerNoticeOnPageSql}) both compose these, so the page
 * and the log cannot come to read a record by different instants.
 */
function agreementRecordInPeriodSql(instantReadable: (at: SQLWrapper) => SQL): SQL {
  return instantReadable(agreements.createdAt);
}
function agreementAnswerInPeriodSql(instantReadable: (at: SQLWrapper) => SQL): SQL {
  return instantReadable(agreements.answeredAt);
}

/**
 * The head and the tail of the key an answer's notification is deduplicated
 * by; the record's id stands between them. The publisher writes it and the
 * read of the delivery log finds the record by it.
 */
const AGREEMENT_NOTICE_KEY_PREFIX = "agreement:";
const AGREEMENT_ANSWERED_NOTICE_KEY_SUFFIX = ":answered";

/**
 * True ⇔ `noticeKey` is the key of the notification of an answer to agreed
 * terms that this staff reader's page of the chat `threadId` holds — the test
 * the delivery log's read puts to an `agreement_answered` row (ADR-0149), so
 * the log returns the row only to readers for whom both the record and its
 * answer are of periods they read.
 *
 * The record is found from its own side: the key is rebuilt from the record's
 * id and compared, so no stored text is ever read as an id, and a key that
 * names no record of that chat and that organization matches nothing. The
 * two tests are the page's own ({@link latestAgreementForPair}); being the
 * pair's newest record is not asked — the log lists what happened, the page's
 * line what stands. `instantReadable` is the reader's period test of that
 * chat (`threadInstantReadableSql` over their cut of it).
 */
export function agreementAnswerNoticeOnPageSql(page: {
  organizationId: string;
  instantReadable: (at: SQLWrapper) => SQL;
  threadId: SQLWrapper;
  noticeKey: SQLWrapper;
}): SQL {
  const { organizationId, instantReadable, threadId, noticeKey } = page;
  return sql`EXISTS (
    SELECT 1
    FROM ${agreements}
    WHERE ${AGREEMENT_NOTICE_KEY_PREFIX} || ${agreements.id}::text || ${AGREEMENT_ANSWERED_NOTICE_KEY_SUFFIX} = ${noticeKey}
      AND ${agreements.threadId} = ${threadId}
      AND ${agreements.organizationId} = ${organizationId}
      AND ${agreementRecordInPeriodSql(instantReadable)}
      AND ${agreements.answeredAt} IS NOT NULL
      AND ${agreementAnswerInPeriodSql(instantReadable)}
  )`;
}

/**
 * The pair's most recent agreement record that exists for one staff reader
 * of one chat (any answer), or null — the employer chat's "record / waiting /
 * declined, record again" line. Tx-taking: the employer inbox composes it
 * inside its own read. There is no reading of the pair without a reader: a
 * record is tested before the newest is chosen, so a record that does not
 * exist for the reader leaves an older one that does to answer.
 *
 * A record of the chat being read is a line of the period it was written in
 * (`threadInstantReadableSql`, ADR-0149), and its answer a fact of the period
 * it was given in — a record written in a period the reader does not read is
 * not the latest for them, and an answer given in one reads as not yet given.
 * The record is read on its `created_at` (a proposal of terms re-armed later
 * stands where the re-arming put it, and `listPairProposalsSince` reads its
 * row the same way) and the answer on its `answered_at`: both are the pair's
 * conversation instant, the one a turn of the topic carries. A record that names no
 * chat yet — a proposal of terms awaiting its answer — is the pair's and is
 * tested against this chat's periods like the chat's own.
 *
 * A record of ANOTHER chat is outside the period test — the periods are this
 * chat's — and is read by the agreement seat's rule instead
 * (`agreementRowSeatVisibleSql`, which answers as `readAgreementSeatAs`
 * does): it exists for whoever holds it and its answer on their page of its
 * chat and for the seat's staff, answer and all, and for anyone else it is
 * no record. Its chat is named only to a reader of one of its periods. A lapsed record (its chat closed before the
 * person answered) is no record to anyone.
 */
export async function latestAgreementForPair(
  tx: Transaction,
  input: { organizationId: string; personId: string },
  reading: PairAgreementReading,
): Promise<PairAgreementState | null> {
  const ofAnotherChat = sql`(${agreements.threadId} IS NOT NULL AND ${agreements.threadId} <> ${reading.threadId}::uuid)`;
  const answerReadable = sql`(${ofAnotherChat} OR ${agreements.answeredAt} IS NULL OR ${agreementAnswerInPeriodSql(reading.instantReadable)})`;
  const [row] = await tx
    .select({
      id: agreements.id,
      origin: agreements.origin,
      recordedAt: agreements.recordedAt,
      answer: sql<AgreementAnswer | null>`CASE WHEN ${answerReadable} THEN ${agreements.answer} END`,
      answeredAt:
        sql<Date | null>`CASE WHEN ${answerReadable} THEN ${agreements.answeredAt} END`.mapWith(
          agreements.answeredAt,
        ),
      threadId: sql<
        string | null
      >`CASE WHEN NOT ${ofAnotherChat} OR ${agreementChatVisibleSql(reading.viewer, input.organizationId)} THEN ${agreements.threadId} END`,
    })
    .from(agreements)
    .where(
      and(
        eq(agreements.organizationId, input.organizationId),
        eq(agreements.personId, input.personId),
        notLapsedSql(),
        sql`CASE WHEN ${ofAnotherChat}
          THEN ${agreementRowSeatVisibleSql(reading.viewer, input.organizationId)}
          ELSE ${agreementRecordInPeriodSql(reading.instantReadable)}
        END`,
      ),
    )
    .orderBy(desc(agreements.recordedAt), desc(agreements.id))
    .limit(1);
  return row ?? null;
}

/**
 * The SQL spelling of the rule that a reader serving records by their value
 * reads a lapsed record ({@link lapseAgreementsOfClosedChats}) as no record,
 * so an older record answers or none does. The typed readers
 * (`latestAgreementSeatByPerson`, {@link getAgreementForPerson}) test the
 * value in TypeScript, where the column's type makes the test compulsory.
 */
export function notLapsedSql(): SQL {
  return sql`${agreements.answer} IS DISTINCT FROM 'lapsed'`;
}

/**
 * The ONE predicate of a proposal of terms that still stands as a question:
 * a proposal-born record awaiting its answer whose recorder is still present
 * (a recorder-less row is no standing question — `answerProposal` refuses
 * it). The decision queue's `proposal` arm and {@link hasOpenProposalTerms}
 * both read it.
 */
export function openProposalTermsSql(): SQL {
  return sql`${agreements.origin} = 'proposal'
        AND ${agreements.answer} IS NULL
        AND ${agreements.recordedByPersonId} IS NOT NULL`;
}

/**
 * Whether the organization's proposal of terms independent of any job
 * posting stands open for the person — the proposal seat's own predicate
 * (the decision queue's `proposal` arm): a proposal-born record awaiting its
 * answer whose recorder is still present. A `proposal_received` delivery
 * lands on that seat only while this holds; a proposal of jobs alone lives
 * on the person's match cards.
 */
export async function hasOpenProposalTerms(
  db: AnyDb | Transaction,
  input: { organizationId: string; personToken: string },
): Promise<boolean> {
  const [row] = await db
    .select({ id: agreements.id })
    .from(agreements)
    .innerJoin(persons, eq(persons.id, agreements.personId))
    .where(
      and(
        eq(agreements.organizationId, input.organizationId),
        eq(persons.subjectToken, input.personToken),
        openProposalTermsSql(),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The person's open record on one chat, or null — the candidate chat's "answer it in Decisions" line. */
export async function openAgreementForPersonThread(
  db: AnyDb,
  input: { personId: string; threadId: string },
): Promise<{ id: string; recordedAt: Date } | null> {
  const [row] = await db
    .select({ id: agreements.id, recordedAt: agreements.recordedAt })
    .from(agreements)
    .where(
      and(
        eq(agreements.personId, input.personId),
        eq(agreements.threadId, input.threadId),
        isNull(agreements.answer),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** One agreement record as the seat page and `get_agreement` read it — open or answered. */
export interface CandidateAgreementDetail {
  agreementId: string;
  companyName: string;
  threadId: string;
  recordedAt: Date;
  answer: AgreementAnswer | null;
  answeredAt: Date | null;
}

/**
 * One record by id, as the person — the decision detail page's and
 * `get_agreement`'s read. An answered record still resolves (the seat page
 * shows the answered fold); another person's record, a garbage id, an
 * erased person and a lapsed record are one indistinguishable `null` (no
 * existence oracle; a lapsed record is no question of theirs).
 */
export async function getAgreementForPerson(
  db: AnyDb,
  input: { personId: string; agreementId: string },
): Promise<CandidateAgreementDetail | null> {
  if (!UUID_PATTERN.test(input.agreementId)) return null;
  const [row] = await db
    .select({
      agreementId: agreements.id,
      companyName: organizations.name,
      threadId: agreements.threadId,
      recordedAt: agreements.recordedAt,
      answer: agreements.answer,
      answeredAt: agreements.answeredAt,
    })
    .from(agreements)
    .innerJoin(organizations, eq(organizations.id, agreements.organizationId))
    .where(and(eq(agreements.id, input.agreementId), eq(agreements.personId, input.personId)))
    .limit(1);
  if (row === undefined || row.threadId === null || row.answer === "lapsed") return null;
  return { ...row, threadId: row.threadId, answer: row.answer };
}
