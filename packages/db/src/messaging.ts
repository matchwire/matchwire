import {
  CONVERSATION_REPLY_DRAFT_DELAY_SECONDS,
  CONVERSATION_REPLY_DRAFT_TASK,
  conversationReplyDraftJobKey,
  NOTIFICATION_EVENT_VERSION,
  type NotificationChannel,
  type NotificationKind,
  type OpenThreadInput,
  openThreadInputSchema,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  type PostMessageInput,
  postMessageInputSchema,
  type ThreadParticipantRole,
  type ThreadTopicKind,
  threadTopicKindSchema,
} from "@matchwire/schema";
import { and, asc, eq, inArray, isNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { sameUuid } from "./ids";
import { defaultChannels } from "./notification-channels";
import { threadStaffAddressees } from "./decision-queue";
import { threadEmployerVoiceSql, threadInstantReadableSql } from "./job-visibility";
import {
  publishNotification,
  type PublishNotificationResult,
  publishNotificationsBestEffort,
} from "./notifications";
import { lockConversation, lockInterestPair } from "./pair-lock";
import { enqueueJobInTx } from "./queue";
import { replyAssistConsentStandsSql } from "./reply-assist-consent";
import {
  type Message,
  messages,
  persons,
  type Thread,
  threadParticipants,
  threads,
  type ThreadTopic,
  threadTopics,
} from "./schema";
import { threadLineNoticeJobId, threadLinePeriod } from "./thread-topics";
import type { AnyDb, Transaction } from "./transaction";

const SECOND_MS = 1_000;

/**
 * The messaging/thread seam: one conversation spine shared by the candidate and
 * employer inboxes.
 *
 * Every message write goes through {@link postMessage}; UIs
 * and MCP tools never insert `messages` rows directly. The choke point
 * validates the sender's VOICE on the declared side — every caller declares,
 * as a mandatory argument, which side of the thread it writes as; the
 * candidate side is proved against the sender's own `thread_participants`
 * row, the employer side against the company's voice predicate
 * (`threadEmployerVoiceSql`, ADR-0149's seam: the routing job's staff and the
 * admins who can see it; the agreement's recorder and the admins on a chat
 * that never had a job) — then publishes the
 * counterpart's notification through `publishNotification`; intent capture
 * (`interests`) and exposure capture (`impressions`) stay with callers. Message
 * bodies are erasable content, deliberately NOT capture — see
 * docs/decisions/0069.
 *
 * `origin` and side are ORTHOGONAL and never derived from each other: `origin`
 * is the HAND that wrote (human or agent), side is the SEAT the sender occupies
 * on this thread. `origin: "agent"` carries zero authorization weight; a side
 * is never inferred from it. Their product is only a display label.
 */

/** Why the messaging seam refused; every refusal writes zero rows. */
export type MessagingRefusalReason =
  /**
   * The candidate must participate in the thread. Employer writes use `not_thread_staff`
   * because they depend on the staff assignment.
   */
  | "not_participant"
  /**
   * {@link postMessageCore}: the caller declared `senderSide: "employer"` and
   * the sender is neither assigned staff (owner or interviewer) of the chat's
   * routing job nor an admin who can see it — nor, on a chat that never had
   * a job topic, the agreement's recorder or an admin (`threadEmployerVoiceSql`). The staff
   * member seated at the mutual instant has no standing
   * of their own here; staffing the job is what gives the voice.
   */
  | "not_thread_staff"
  /**
   * {@link postMessageCore}: the caller declared `senderSide: "candidate"` but
   * the sender's participant row is the thread's employer side. The reason
   * name asks one question ("is this person on the candidate side of this
   * thread?") in the already-localized vocabulary.
   */
  | "not_candidate"
  /**
   * {@link postMessageCore}: the caller declared `senderSide: "employer"` but
   * the sender's participant row is the thread's candidate side — the forged
   * candidate bubble an employer-side carrier could otherwise write.
   */
  | "not_employer_participant"
  /**
   * {@link openThreadCore}: the participant set names a person that does not
   * exist. The final guarantee is the `thread_participants.person_id` FK; this
   * pre-check exists to turn that violation into a typed, localized refusal —
   * the same caller-misuse role `thread_not_found` plays below. It is
   * NOT about organization membership: `persons` carries no organization
   * column (ADR-0070), a candidate belongs to no organization, and a thread
   * cannot span organizations because {@link openThreadCore} writes ONE
   * `organizationId` into both tables.
   */
  | "participant_not_found"
  /**
   * {@link publishMessageNotifications}: no such message — a re-issue with a
   * wrong id refuses instead of publishing about nothing.
   */
  | "message_not_found"
  /**
   * {@link publishMessageNotifications}: the message's thread does not exist.
   * Unreachable from committed state (`messages.thread_id` is an ON DELETE
   * CASCADE FK to `threads`) — kept as a caller-misuse guard so the refusal
   * vocabulary stays complete in one enum.
   */
  | "thread_not_found"
  /**
   * {@link postMessageCore}: the sharing-end clock closed this room
   * (`threads.closed_at`) — the thread is a read-only record on BOTH
   * realms, so no side may write. Refused at the one message writer, so every
   * composed carrier inherits the closure without its own check.
   */
  | "thread_closed";

/**
 * Stable per-reason refusal wording. Fixed strings by design —
 * no runtime values (UUIDs etc.) are interpolated, so the text never becomes
 * an accidental API again and stays safe on verbatim surfaces.
 */
export const MESSAGING_REFUSAL_MESSAGES: Record<MessagingRefusalReason, string> = {
  not_participant: "the sender is not a participant of the thread",
  not_thread_staff:
    "the sender is neither assigned staff of the chat's job nor an admin who can see it",
  not_candidate:
    "only the thread's candidate participant may act on the candidate side of this thread",
  not_employer_participant:
    "only the thread's employer-side participant may act on the employer side of this thread",
  participant_not_found: "a participant of the thread does not exist",
  message_not_found: "the message does not exist",
  thread_not_found: "the message's thread does not exist",
  thread_closed: "the thread is closed and keeps its record read-only",
};

/**
 * Typed refusal of the messaging seam, following the ADR-0092
 * `ErasureRefusedError` shape: callers discriminate on {@link reason}, never
 * on the message text. Thrown before (or inside) the transaction — zero
 * writes by construction.
 */
export class MessagingRefusedError extends Error {
  override name = "MessagingRefusedError";
  constructor(readonly reason: MessagingRefusalReason) {
    super(MESSAGING_REFUSAL_MESSAGES[reason]);
  }
}

/**
 * Open a thread. Validates via `openThreadInputSchema` (invalid,
 * including a participant set that is not exactly one candidate + one
 * employer or two participants resolving to the same person → throw, nothing
 * written), verifies every named participant EXISTS, then creates the thread
 * and its participant rows in one transaction and returns the thread.
 *
 * Stage1 threads are single-organization by STRUCTURE, not by a check: the one
 * `parsed.organizationId` is written to `threads` AND to every
 * `thread_participants` row, so a thread spanning organizations is
 * unrepresentable rather than denied (the ADR-0070 posture).
 *
 * Accepts any Drizzle node-postgres database so callers can pass `getDb()`
 * or a test database.
 */
export async function openThread(db: AnyDb, input: OpenThreadInput): Promise<Thread> {
  return await db.transaction(async (tx) => openThreadCore(tx, input));
}

/**
 * Run the checks and inserts of {@link openThread} in the caller's transaction.
 * With no open chat, two paths can call this writer. On mutual interest in
 * a job, `recordInterestCore` calls `openThreadOnMutual` (ADR-0142). It opens
 * a chat on that job only if the winning proposal identifies a person other
 * than the candidate. When the candidate answers “Interested” to proposed
 * terms, `answerProposalTermsCore` opens a chat on the agreement (ADR-0229).
 * A “Pass” returns before any chat write.
 *
 * Both paths reuse an open chat. {@link switchThreadTopicCore} appends a
 * topic only when its kind or reference changes. If mutual interest on the
 * current job recurs, the function returns `{ switched: false }` without
 * writing a topic or changing the chat.
 */
export async function openThreadCore(tx: Transaction, input: OpenThreadInput): Promise<Thread> {
  const parsed = openThreadInputSchema.parse(input);
  const members = await tx
    .select({ id: persons.id, subjectToken: persons.subjectToken })
    .from(persons)
    .where(
      inArray(
        persons.id,
        parsed.participants.map((participant) => participant.personId),
      ),
    );
  if (members.length !== parsed.participants.length) {
    throw new MessagingRefusedError("participant_not_found");
  }
  // The chat is born at the pair's conversation instant, the one the rows the
  // opening transaction writes beside it carry (`lockInterestPair`).
  const candidateId = parsed.participants.find((seat) => seat.role === "candidate")?.personId;
  const candidateToken = members.find(
    (member) => candidateId !== undefined && sameUuid(member.id, candidateId),
  )?.subjectToken;
  if (candidateToken === undefined) {
    throw new MessagingRefusedError("participant_not_found");
  }
  const at = await lockInterestPair(tx, parsed.organizationId, candidateToken);
  const [thread] = await tx
    .insert(threads)
    .values({
      organizationId: parsed.organizationId,
      createdAt: at,
      updatedAt: at,
      subjectKind: parsed.subject?.kind ?? null,
      subjectRef: parsed.subject?.ref ?? null,
    })
    .returning();
  if (thread === undefined) {
    throw new Error("thread insert returned no row");
  }
  // The subject is the chat's FIRST topic: its history row opens at the
  // thread's own birth instant — the same SQL value, never the returned
  // `Date`, which is cut to the millisecond — so `threads.subject_*` and the
  // topic history agree from the first write (the fold migration seeded the
  // pre-topic threads the same way, `opened_at = created_at`).
  const firstTopic =
    parsed.subject === undefined ? undefined : threadTopicKindSchema.safeParse(parsed.subject.kind);
  if (parsed.subject !== undefined && firstTopic?.success) {
    await tx.insert(threadTopics).values({
      organizationId: parsed.organizationId,
      threadId: thread.id,
      kind: firstTopic.data,
      ref: parsed.subject.ref,
      openedAt: at,
    });
  }
  await tx.insert(threadParticipants).values(
    parsed.participants.map((participant) => ({
      organizationId: parsed.organizationId,
      threadId: thread.id,
      personId: participant.personId,
      role: participant.role,
    })),
  );
  return thread;
}

/** A topic of a chat, by kind and reference — the `thread_topics` identity. */
export interface ThreadTopicRef {
  kind: ThreadTopicKind;
  ref: string;
}

/**
 * Turn an open chat to a (possibly new) topic — the mutual-interest composer's
 * arm for a pair that already has its chat (ADR-0142: a later mutual
 * re-topics instead of opening). The current topic is `threads.subject_*`:
 * the same `(kind, ref)` returns `{ switched: false }` and writes nothing —
 * the re-completed mutual on the same job (withdrawn → interested) is the
 * production case. A different topic appends one `thread_topics` row and
 * moves the copy in the same transaction, so the two never disagree. The
 * turn takes the pair's lock itself (a no-op under a composer that holds
 * it), reads the chat after it, and opens the row at the pair's conversation
 * instant (`lockInterestPair`): the history's order is the order the turns
 * were written in, and a line written at that instant belongs to the topic
 * turned to. A transaction that turns a chat again moves the instant on first
 * (`advanceConversationInstant`). A closed record (`closed_at`) refuses with the
 * existing `thread_closed`: the sharing-end clock's next epoch opens a fresh
 * chat beside it, it never re-topics the closed one. `thread_not_found` is
 * the caller-misuse guard.
 */
export async function switchThreadTopicCore(
  tx: Transaction,
  input: { threadId: string; topic: ThreadTopicRef },
): Promise<{ switched: boolean }> {
  const at = await lockThreadPair(tx, input.threadId);
  const [thread] = await tx
    .select({
      organizationId: threads.organizationId,
      subjectKind: threads.subjectKind,
      subjectRef: threads.subjectRef,
      closedAt: threads.closedAt,
    })
    .from(threads)
    .where(eq(threads.id, input.threadId))
    .limit(1);
  if (thread === undefined || at === undefined) {
    throw new MessagingRefusedError("thread_not_found");
  }
  if (thread.closedAt !== null) {
    throw new MessagingRefusedError("thread_closed");
  }
  if (thread.subjectKind === input.topic.kind && thread.subjectRef === input.topic.ref) {
    return { switched: false };
  }
  await tx.insert(threadTopics).values({
    organizationId: thread.organizationId,
    threadId: input.threadId,
    kind: input.topic.kind,
    ref: input.topic.ref,
    openedAt: at,
  });
  await tx
    .update(threads)
    .set({
      subjectKind: input.topic.kind,
      subjectRef: input.topic.ref,
      updatedAt: sql`now()`,
    })
    .where(eq(threads.id, input.threadId));
  return { switched: true };
}

/**
 * The pair lock of a chat, taken by the chat's id — what the two writers
 * here that are handed a thread (a message, a turn) take before they read
 * it. The pair is the chat's organization and its candidate seat; a chat
 * whose candidate seat is gone is locked by its own id. Returns the pair's
 * conversation instant, `undefined` for a chat that does not exist.
 */
async function lockThreadPair(tx: Transaction, threadId: string): Promise<SQL | undefined> {
  const [pair] = await tx
    .select({ organizationId: threads.organizationId, personToken: persons.subjectToken })
    .from(threads)
    .leftJoin(
      threadParticipants,
      and(eq(threadParticipants.threadId, threads.id), eq(threadParticipants.role, "candidate")),
    )
    .leftJoin(persons, eq(persons.id, threadParticipants.personId))
    .where(eq(threads.id, threadId))
    .limit(1);
  if (pair === undefined) return undefined;
  return pair.personToken === null
    ? await lockConversation(tx, `thread:${threadId.toLowerCase()}`)
    : await lockInterestPair(tx, pair.organizationId, pair.personToken);
}

/** {@link switchThreadTopicCore} in its own transaction — the seed and script entry. */
export async function switchThreadTopic(
  db: AnyDb,
  input: { threadId: string; topic: ThreadTopicRef },
): Promise<{ switched: boolean }> {
  return await db.transaction(async (tx) => switchThreadTopicCore(tx, input));
}

/**
 * The ONE resolver of a pair's open chat: the thread in the organization
 * whose candidate-role participant is the person and that the sharing-end
 * clock has not closed. Every production seat that asks "the chat between
 * this candidate and this company" — the mutual composer, the slot proposal
 * and its ICS, the engagement record, the seeds — goes through here, so the
 * one-chat-per-pair rule has exactly one spelling. The mutual composer's
 * pair-level advisory lock — keyed on (organization, person), taken after
 * its job lock — is what makes the answer stable across concurrent
 * completions, cross-side on one job or on two jobs of the same company;
 * without it two openers could still both see none.
 * Ordered by `(created_at, id)` so a pre-fold world (two open chats for one
 * pair) resolves deterministically to the pair's oldest chat.
 */
export async function findOpenThreadForPair(
  db: AnyDb,
  input: { organizationId: string; personId: string },
): Promise<{ id: string } | undefined> {
  const [row] = await db
    .select({ id: threads.id })
    .from(threads)
    .innerJoin(
      threadParticipants,
      and(
        eq(threadParticipants.threadId, threads.id),
        eq(threadParticipants.role, "candidate"),
        eq(threadParticipants.personId, input.personId),
      ),
    )
    .where(and(eq(threads.organizationId, input.organizationId), isNull(threads.closedAt)))
    .orderBy(asc(threads.createdAt), asc(threads.id))
    .limit(1);
  return row;
}

/**
 * The topic history of each thread, `(opened_at, id)` ascending — the last
 * row is the current topic (the `threads.subject_*` copy). One batched read
 * for the inbox builders and the seeds, never per row.
 */
export async function listThreadTopics(
  db: AnyDb,
  threadIds: readonly string[],
): Promise<Map<string, ThreadTopic[]>> {
  const byThread = new Map<string, ThreadTopic[]>();
  if (threadIds.length === 0) return byThread;
  const rows = await db
    .select()
    .from(threadTopics)
    .where(inArray(threadTopics.threadId, [...threadIds]))
    .orderBy(asc(threadTopics.openedAt), asc(threadTopics.id));
  for (const row of rows) {
    const list = byThread.get(row.threadId);
    if (list === undefined) byThread.set(row.threadId, [row]);
    else list.push(row);
  }
  return byThread;
}

/**
 * The room leg of the sharing-end clock's closure transaction —
 * the ONE writer of `threads.closed_at`, kept in the messaging seam so the
 * thread tables' single-writer registration (ADR-0101) stays true. Stamps
 * `closed_at` on every still-open thread whose candidate-role participant is
 * the person and whose organization is the pair's — subjectless threads
 * included, because the pair's whole conversation record closes together.
 * Idempotent by the `closed_at IS NULL` predicate: a re-visited pair updates
 * zero rows. Tx-taking system arm: the sweep's transaction owns atomicity
 * with the consent and material legs.
 */
export async function closeThreadsForSharingEnd(
  tx: Transaction,
  input: { personId: string; organizationId: string; closedAt: Date },
): Promise<{ closed: number }> {
  const closed = await tx
    .update(threads)
    .set({ closedAt: input.closedAt, updatedAt: sql`now()` })
    .where(
      and(
        eq(threads.organizationId, input.organizationId),
        sql`${threads.closedAt} IS NULL`,
        sql`EXISTS (
          SELECT 1 FROM ${threadParticipants}
          WHERE ${threadParticipants.threadId} = ${threads.id}
            AND ${threadParticipants.personId} = ${input.personId}
            AND ${threadParticipants.role} = 'candidate'
        )`,
      ),
    )
    .returning({ id: threads.id });
  return { closed: closed.length };
}

export interface PostMessageResult {
  message: Message;
  /**
   * false ⇔ the post-commit publish step failed; the message row stands —
   * re-issue with {@link publishMessageNotifications} (idempotent via
   * dedupeKey). NEVER retry postMessage itself: that posts a duplicate
   * (message-level idempotency is deliberately absent in Stage1, ADR-0069).
   */
  notificationsPublished: boolean;
  /**
   * One publish result per recipient;
   * `[]` when the publish step failed (the `recordInterest` shape — re-issue
   * is idempotent, so partial-result fidelity buys nothing).
   */
  notifications: PublishNotificationResult[];
}

/**
 * Post a message — the single message write path. In order:
 *
 * 1. Validates `input` with `postMessageInputSchema` (invalid → throw,
 *    nothing written).
 * 2. In one transaction, under the pair's lock (`lockInterestPair` — a
 *    reply waits for a turn of the chat written ahead of it and is judged
 *    and stamped after it): verifies that the sender speaks for the declared
 *    `senderSide` — the thread's candidate seat, or the company's voice (see
 *    {@link postMessageCore}) — and that the chat is not closed (a refusal
 *    throws and writes NOTHING — no message, no delivery) and appends
 *    the message row.
 * 3. After the message commits, publishes one notification per recipient
 *    through `publishNotification` with
 *    `dedupeKey = message:<messageId>` (see
 *    {@link publishMessageNotifications}). With row-first, at-least-once
 *    semantics, a failure here never throws or unwrites the message; it
 *    returns `notificationsPublished: false`. On `false`, re-issue
 *    with `publishMessageNotifications` — the dedupe key makes it idempotent;
 *    NEVER re-call `postMessage`, which would post a duplicate message.
 *
 * `senderSide` is MANDATORY and has no default: the surface writing the message
 * declares which side of the thread it speaks for, and the seam proves it.
 * Undeclared-means-permitted is the defect direction ADR-0171 named, so a new
 * carrier that writes without stating its side does not compile.
 *
 * Accepts any Drizzle node-postgres database so callers can pass `getDb()`
 * or a test database.
 */
export async function postMessage(
  db: AnyDb,
  input: PostMessageInput,
  senderSide: ThreadParticipantRole,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PostMessageResult> {
  const message = await db.transaction(async (tx) => postMessageCore(tx, input, senderSide));

  // Row-first, at-least-once: the committed message stands; on `false` the
  // caller re-issues with publishMessageNotifications (dedupe-idempotent).
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "postMessage",
    () => publishMessageNotifications(db, message.id, channels),
  );
  return { message, notificationsPublished, notifications };
}

/**
 * The tx-composable core of {@link postMessage} steps 1–2 — same parse,
 * voice-on-the-declared-side check, and message append, riding the CALLER's
 * transaction. Exists so a composite writer keeps `postMessage` the single
 * message writer without forking its semantics. The caller owns the
 * post-commit notification step:
 * {@link publishMessageNotifications} with the returned message id.
 *
 * `senderSide` is the caller's declaration of which side it writes as. The
 * candidate side is proved against the sender's own `thread_participants.role`
 * (`not_participant` / `not_candidate`). The employer side is proved against
 * the company's voice predicate (`threadEmployerVoiceSql`): a sender
 * seated on the CANDIDATE side is refused `not_employer_participant` (the
 * forged candidate bubble), anyone else outside the voice `not_thread_staff`.
 * Side is per-CALL data keyed by `threadId` — no declaration made at
 * composition time can evaluate it — so the seat for it is here, at the one
 * writer, where a missing declaration is a type error rather than a review
 * miss.
 */
export async function postMessageCore(
  tx: Transaction,
  input: PostMessageInput,
  senderSide: ThreadParticipantRole,
): Promise<Message> {
  const parsed = postMessageInputSchema.parse(input);
  // The pair's lock FIRST, before any read of the chat: the message is a line
  // of the chat, read by the period its instant falls in, so it queues with
  // the turns of the topic and takes the instant of its place in that queue —
  // and who may speak, and whether the chat is closed, are read as they
  // stand then. It is this writer's outermost lock; its queue rows come last.
  const at = await lockThreadPair(tx, parsed.threadId);
  // `role` rides the participant SELECT: `UNIQUE (thread_id, person_id)`
  // makes the row unique, so proving the candidate side — or catching the
  // candidate seat behind an employer declaration — costs no extra query.
  const [participant] = await tx
    .select({ role: threadParticipants.role })
    .from(threadParticipants)
    .where(
      and(
        eq(threadParticipants.threadId, parsed.threadId),
        eq(threadParticipants.personId, parsed.senderPersonId),
      ),
    )
    .limit(1);
  if (senderSide === "candidate" && participant === undefined) {
    throw new MessagingRefusedError("not_participant");
  }
  // The thread row carries the organization the message is filed under
  // (ADR-0070: one organization per thread, structurally) and, for the
  // employer side, the voice predicate evaluated for THIS sender. A closed
  // room refuses BEFORE the side check writes anything: the record
  // is read-only for both realms, and the refusal leaks nothing a reader of
  // the room does not already see on it.
  const [threadRow] = await tx
    .select({
      organizationId: threads.organizationId,
      closedAt: threads.closedAt,
      employerVoice:
        senderSide === "employer"
          ? sql<boolean>`${threadEmployerVoiceSql({ personId: parsed.senderPersonId })}`
          : sql<boolean>`FALSE`,
    })
    .from(threads)
    .where(eq(threads.id, parsed.threadId))
    .limit(1);
  if (threadRow !== undefined && threadRow.closedAt !== null) {
    throw new MessagingRefusedError("thread_closed");
  }
  if (senderSide === "candidate") {
    if (participant?.role !== "candidate") {
      // The employer-seated participant declaring the candidate side:
      // distinguished from `not_participant` on purpose. Both facts are
      // already public to anyone who can reach this thread, so the finer
      // refusal is an accurate answer to a legitimate caller rather than an
      // existence oracle.
      throw new MessagingRefusedError("not_candidate");
    }
  } else {
    if (participant?.role === "candidate") {
      // The thread's candidate declaring the employer side — the forged
      // candidate bubble an employer-side carrier could otherwise write
      // (the internal-applicant shape: the same person on the roster and in
      // the candidate seat). Asked BEFORE the voice so the candidate seat
      // never speaks for the company even when it is also the job's staff.
      throw new MessagingRefusedError("not_employer_participant");
    }
    if (threadRow === undefined || !threadRow.employerVoice) {
      throw new MessagingRefusedError("not_thread_staff");
    }
  }
  if (threadRow === undefined || at === undefined) {
    // Unreachable past the candidate branch (a participant row implies its
    // thread, `thread_participants.thread_id` is a CASCADE FK) — kept so the
    // insert below never dereferences an absent row.
    throw new MessagingRefusedError("not_participant");
  }
  const [message] = await tx
    .insert(messages)
    .values({
      organizationId: threadRow.organizationId,
      threadId: parsed.threadId,
      senderPersonId: parsed.senderPersonId,
      // Which hand wrote it — defaults to "human" in the contract;
      // only agent write paths (MCP reply tools) pass "agent". Never changes
      // the sender's physics.
      origin: parsed.origin,
      body: parsed.body,
      createdAt: at,
    })
    .returning();
  if (message === undefined) {
    throw new Error("message insert returned no row");
  }
  if (senderSide === "employer") {
    // An employer message is a counterpart event: wake each candidate-role
    // participant's agent atomically with the message row (the per-person
    // job key folds repeats into one pending cycle). The candidate side
    // enqueues nothing — a message in the person's own voice is not a
    // counterpart event, so nothing the person (or their agent) posts wakes
    // their own cycle. The same event asks for matchwire's draft of the
    // person's reply, a wait later: further company messages re-key the one
    // pending job per chat and push its run time back, so a burst costs one
    // generation and an exchange the person's side answers within the wait
    // costs none (the run re-reads the chat and drafts only for a message
    // that is still unanswered). That draft is asked for only while the
    // person's consent to reply assistance stands (ADR-0281): without it the
    // message is stored, delivered and notified as ever, and no job that
    // would send its body to the model provider is enqueued. The column is
    // passed inside `sql` so that it keeps its table name: a bare column in a
    // selection without a join is written unqualified, and the consent's
    // subquery would then compare its own `person_id` with itself.
    const replyDraftRunAt = new Date(
      Date.now() + CONVERSATION_REPLY_DRAFT_DELAY_SECONDS * SECOND_MS,
    );
    const candidateParticipants = await tx
      .select({
        personId: threadParticipants.personId,
        replyAssist: replyAssistConsentStandsSql(sql`${threadParticipants.personId}`),
      })
      .from(threadParticipants)
      .where(
        and(
          eq(threadParticipants.threadId, parsed.threadId),
          eq(threadParticipants.role, "candidate"),
        ),
      );
    for (const candidateParticipant of candidateParticipants) {
      await enqueueJobInTx(
        tx,
        PERSON_CYCLE_TASK,
        { personId: candidateParticipant.personId },
        { jobKey: personCycleJobKey(candidateParticipant.personId) },
      );
      if (!candidateParticipant.replyAssist) continue;
      await enqueueJobInTx(
        tx,
        CONVERSATION_REPLY_DRAFT_TASK,
        { threadId: parsed.threadId, personId: candidateParticipant.personId },
        {
          jobKey: conversationReplyDraftJobKey(parsed.threadId, candidateParticipant.personId),
          runAt: replyDraftRunAt,
        },
      );
    }
  }
  return message;
}

/**
 * Publish (or re-publish) a message's counterpart notifications through the notification choke point —
 * `postMessage` step 3, exported as the retry path for a failed dispatch. Idempotent via `dedupeKey =
 * message:<messageId>` (dedupe scope `(recipient, kind, channel, key)`, ADR-0068).
 *
 * Retry contract: when `postMessage` returns `notificationsPublished: false`, re-issue here by the committed
 * message's id — never re-call `postMessage`, which would post a duplicate message (Stage1 deliberately has no
 * message-level idempotency key, ADR-0069).
 *
 * Kind selection: EVERY message arrives as `message_received` with the thread as subject — one kind, one
 * subject shape.
 *
 * The message is a line of the chat, and its notification is read from the PERIOD THE MESSAGE WAS WRITTEN
 * IN (`threadLinePeriod`, on the message's own stamp, ADR-0149) — never from the chat's topic at this read:
 * the job the event names (`subject.jobId`, ADR-0187 — that period's job when its topic is a job, none on
 * agreed terms) and the staff it reaches. So a turn of the chat after the message was committed changes
 * neither, and a re-issue reads the same period. The assignee, the owners and the memberships are read as they
 * stand at the publish.
 *
 * Recipient selection preserves decision parity: a candidate-sent `message_received` goes to the staff the
 * decision queue's reply arm routes to, read over that period — the thread's assignee when one is set (never a
 * fallback past them), else the full-staff owners of the period's job (the job topic, or for a period on the
 * agreed terms the job the chat had as a topic before it), else, where no job came before those terms, the
 * full-staff recorder of the agreement — resolved through the ONE forward function the proposal request reads
 * too ({@link threadStaffAddressees}); for a message of the chat's last period that is the queue's displayed
 * addressee, so notifications go only to staff who can see the decision. An empty resolution (an assignee who
 * is not full staff or cannot see the period's job, an ownerless job, a recorder who is no longer full staff, a
 * topicless thread) notifies nobody, matching the queue's unroutable entry. An employer-sent message goes to
 * the thread's candidate-side participants and nobody else: the sender may be any staff member the voice
 * predicate let through, so "every participant but the sender" would wake the staff member seated at the mutual
 * instant about their own colleague's reply.
 */
export async function publishMessageNotifications(
  db: AnyDb,
  messageId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  const [message] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
  if (message === undefined) {
    throw new MessagingRefusedError("message_not_found");
  }
  const [thread] = await db.select().from(threads).where(eq(threads.id, message.threadId)).limit(1);
  if (thread === undefined) {
    throw new MessagingRefusedError("thread_not_found");
  }

  // One kind, one subject shape: every message — first or later, job-subject
  // or subjectless — notifies as `message_received` about its THREAD
  // (ADR-0142 retired the first-message special-case branch; the retry
  // path is now position-independent, so a re-issue can never reclassify).
  // The message is a line of the chat: its staff recipients and its job are
  // read from the period it was written in, on the stamp its page places it
  // by — never from the chat's topic at this read, which a turn of the chat
  // after the write, or a re-issue, would have moved.
  const period = await threadLinePeriod(db, thread.organizationId, thread.id, {
    at: sql`(SELECT ${messages.createdAt} FROM ${messages} WHERE ${messages.id} = ${message.id})`,
  });
  const jobId = threadLineNoticeJobId(period);
  const subject = {
    kind: "thread",
    ref: thread.id,
    ...(jobId === undefined ? {} : { jobId }),
  } as const;
  const kind: NotificationKind = "message_received";

  // Which side sent it: a candidate-side participant row names the candidate
  // side; any other sender wrote as the company (the seam let only the voice
  // predicate's staff through at write time; a retry re-reads the committed
  // row).
  const [senderAsCandidate] = await db
    .select({ personId: threadParticipants.personId })
    .from(threadParticipants)
    .where(
      and(
        eq(threadParticipants.threadId, message.threadId),
        eq(threadParticipants.personId, message.senderPersonId),
        eq(threadParticipants.role, "candidate"),
      ),
    )
    .limit(1);

  const recipientTokens: string[] = [];
  if (senderAsCandidate !== undefined) {
    // The reply decision's forward set over the message's period
    // (`threadStaffAddressees`): assignee first (unroutable when the
    // assignee is not full staff or cannot see the period's job, NEVER a
    // fallback), else the full-staff owners of the period's job — the job
    // topic, or the job that came before a period on the agreed terms
    // (ADR-0229) — else, where no job came before those terms, the
    // full-staff recorder of the agreement. The proposal request draws its
    // recipients from the same set.
    const staff = await threadStaffAddressees(db, thread.organizationId, thread.id, period);
    recipientTokens.push(...staff.map((addressee) => addressee.subjectToken));
  } else {
    // Employer-sent: the candidate-side participants. Not "everyone but the
    // sender" — the employer participant row is a record of the opening, not
    // the only staff who can write.
    const counterparts = await db
      .select({ subjectToken: persons.subjectToken })
      .from(threadParticipants)
      .innerJoin(persons, eq(threadParticipants.personId, persons.id))
      .where(
        and(
          eq(threadParticipants.threadId, message.threadId),
          eq(threadParticipants.role, "candidate"),
        ),
      );
    recipientTokens.push(...counterparts.map((counterpart) => counterpart.subjectToken));
  }

  const results: PublishNotificationResult[] = [];
  for (const recipientToken of recipientTokens) {
    results.push(
      await publishNotification(
        db,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          kind,
          organizationId: thread.organizationId,
          recipientToken,
          // The candidate's line goes to the staff; the company's line goes
          // to the candidate.
          addressedTo: senderAsCandidate !== undefined ? "staff" : "candidate",
          subject,
          dedupeKey: `${MESSAGE_NOTICE_KEY_PREFIX}${message.id}`,
          occurredAt: message.createdAt,
        },
        channels,
      ),
    );
  }
  return results;
}

/**
 * The head of the key a message's notification is deduplicated by; the
 * message's id follows it. The publisher writes it and the read of the
 * delivery log finds the message by it.
 */
const MESSAGE_NOTICE_KEY_PREFIX = "message:";

/**
 * True ⇔ `noticeKey` is the key of the notification of a message that is a
 * line of this staff reader's page of the chat `threadId` — the test the
 * delivery log's read puts to a `message_received` row (ADR-0149), so the log
 * returns the row only to readers whose page lists the message.
 *
 * The message is found from its own side: the key is rebuilt from the
 * message's id and compared, so no stored text is ever read as an id, and a
 * key that names no message of that chat and that organization matches
 * nothing. The message is a line when it was written in a period the reader
 * reads, on its own `created_at` — the test the page lists its messages by.
 * `periods` is the reader's cut of that chat (`staffThreadPeriodsSql`).
 */
export function messageNoticeOnPageSql(page: {
  organizationId: string;
  periods: SQL;
  threadId: SQLWrapper;
  noticeKey: SQLWrapper;
}): SQL {
  const { organizationId, periods, threadId, noticeKey } = page;
  return sql`EXISTS (
    SELECT 1
    FROM ${messages}
    WHERE ${MESSAGE_NOTICE_KEY_PREFIX} || ${messages.id}::text = ${noticeKey}
      AND ${messages.threadId} = ${threadId}
      AND ${messages.organizationId} = ${organizationId}
      AND ${threadInstantReadableSql(periods, threadId, sql`${messages.createdAt}`)}
  )`;
}

/**
 * The candidate close's conversation sweep (ADR-0219): the person's
 * `candidate`-role participation rows and every message they sent inside
 * those threads — whatever hangs off a message rides the CASCADE. Their
 * employer-role threads and messages are untouched,
 * and so is the counterpart's side of the swept threads (the full-erasure
 * posture: counterpart content stands). Lives here because the side of a
 * conversation row is the participant role, which only this module writes.
 */
export async function deleteCandidateRoleParticipation(
  tx: Transaction,
  personId: string,
): Promise<void> {
  const candidateThreads = tx
    .select({ threadId: threadParticipants.threadId })
    .from(threadParticipants)
    .where(
      and(eq(threadParticipants.personId, personId), eq(threadParticipants.role, "candidate")),
    );
  await tx
    .delete(messages)
    .where(
      and(eq(messages.senderPersonId, personId), inArray(messages.threadId, candidateThreads)),
    );
  await tx
    .delete(threadParticipants)
    .where(
      and(eq(threadParticipants.personId, personId), eq(threadParticipants.role, "candidate")),
    );
}
