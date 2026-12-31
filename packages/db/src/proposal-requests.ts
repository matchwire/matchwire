import { NOTIFICATION_EVENT_VERSION, type NotificationChannel } from "@matchwire/schema";
import { and, asc, eq, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { threadStaffAddressees } from "./decision-queue";
import { UUID_PATTERN } from "./ids";
import {
  type ChatInstantReadable,
  listPairProposalsSince,
  pairProposalRowTestsSql,
} from "./interests";
import {
  CANDIDATE_OR_ENGINE_VIEWER,
  type JobPostingViewer,
  staffThreadPeriodsSql,
  threadInstantReadableSql,
  threadReadableBirthSql,
} from "./job-visibility";
import {
  publishNotification,
  type PublishNotificationResult,
  publishNotificationsBestEffort,
} from "./notifications";
import { lockInterestPair } from "./pair-lock";
import {
  agreements,
  interests,
  persons,
  proposalRequests,
  threadParticipants,
  threads,
} from "./schema";
import { threadLineNoticeJobId, threadLinePeriod } from "./thread-topics";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";
import { defaultChannels } from "./notification-channels";

/**
 * The proposal request seam (product canon §3 6., ADR-0231): the candidate
 * asks the company, from the pair's open chat, to propose another job. The
 * request is ONE append-only row (`proposal_requests`) and the company's
 * answer is not a column — it is the company's next proposal, jobs or terms
 * (`proposeJobs`), which every reader derives from the records themselves
 * through the one predicate {@link openProposalRequestSql}. The writer, the
 * two inboxes, the two rooms and the MCP tools all read that predicate, and
 * each states who is reading. The candidate's side — the writer's
 * `already_requested` and the person's own pending request indicator — reads
 * every proposal the company wrote to them, so the refusal and their screen
 * cannot disagree. A staff reader's answer is made of the rows of their own
 * page of the chat and of nothing else (ADR-0149): the requests written in
 * the periods they read, each open until a proposal row of that page
 * (`pairProposalRowTestsSql`, the tests the page lists its rows by). The
 * request lines of that page and the notification of a request are folded
 * from the same rows ({@link foldProposalRequestLines}): a request is a
 * line of a staff reader's page when it is the first there, or when a
 * proposal row of the page stands between it and the request before it.
 * The candidate receives no notification for their own move (the room's
 * event line and chip are its copy); the company's staff receive
 * `proposal_requested` on the reply arm's forward set, each member for the
 * requests that are lines of their own page.
 */

/** Why the seam refused; every refusal writes zero rows. */
export type ProposalRequestRefusalReason =
  /**
   * The chat does not exist, is not this person's (candidate side), or the
   * sharing-end clock closed it — ONE reason on purpose: the seam must not
   * become an existence oracle for other people's chats (the same posture
   * as `getConversationForPerson` returning null).
   */
  | "no_open_thread"
  /** A request of this pair is still open — the company has not proposed since it. */
  | "already_requested";

/** Stable per-reason refusal wording — fixed strings, no runtime values. */
export const PROPOSAL_REQUEST_REFUSAL_MESSAGES: Record<ProposalRequestRefusalReason, string> = {
  no_open_thread: "the request needs the pair's open chat",
  already_requested: "a request of this pair is still open — the company has not proposed since it",
};

/** Typed refusal of the seam: callers discriminate on {@link reason}, never on the text. */
export class ProposalRequestRefusedError extends Error {
  override name = "ProposalRequestRefusedError";
  constructor(readonly reason: ProposalRequestRefusalReason) {
    super(PROPOSAL_REQUEST_REFUSAL_MESSAGES[reason]);
  }
}

function refuse(reason: ProposalRequestRefusalReason): never {
  throw new ProposalRequestRefusedError(reason);
}

/** One request as the rooms read it — the fact and its instant. */
export interface ProposalRequestRef {
  requestId: string;
  requestedAt: Date;
}

/**
 * Whose open request is asked for. The candidate's side reads every request
 * and every proposal of the pair. A staff reader never comes without their
 * reading of the chat's periods: their cut (`staffThreadPeriodsSql`, or the
 * name a statement bound it to). And never without the chat: a staff
 * reader's answer is one chat's page, so the pair-wide probe is the
 * candidate's side's alone.
 */
export type ProposalRequestReader = CandidateSideReader | StaffProposalRequestReader;
type CandidateSideReader = Extract<JobPostingViewer, { side: "candidate_or_engine" }>;
type StaffProposalRequestReader = Extract<JobPostingViewer, { side: "staff" }> & {
  periods: SQL;
};

/**
 * THE open-request predicate — a scalar subquery yielding the id of the
 * pair's open request, or NULL. A request is open while its chat is open
 * (`threads.closed_at IS NULL`) and the company has made no proposal to the
 * person at or after it: no `interests` row `job_to_person × offered` and
 * no proposal-born `agreements` row (`origin = 'proposal'`) with an instant
 * at or after `requested_at`.
 *
 * `reader` says whose answer this is, and no caller may leave it out. The
 * candidate's side reads every request and every proposal the company wrote
 * to them. A staff reader's answer is folded from the rows of their page of
 * the chat (ADR-0149), which is why a staff reader names the chat: a
 * request counts when it was written in a period they read — the period
 * test `listProposalRequests` reads by, on the row's `created_at` — and
 * what answers it is a proposal row of that page (`pairProposalRowTestsSql`,
 * the tests `listPairProposalsSince` lists by, whole): a job row whose job
 * they can see, or a terms row, written after the chat began for them and
 * in a period they read. A request or a proposal of a period they do not
 * read is, to them, neither open nor an answer.
 *
 * Both sides of every comparison are the
 * caller's clock (`requested_at` against `interests.occurred_at` /
 * `agreements.recorded_at`): a request and a proposal are separate
 * transactions at separate instants, so the caller's clocks compare (which
 * rows are rows of a staff reader's page is `pairProposalRowTestsSql`'s to
 * say, on the instants it names). Of the requests that pass, the EARLIEST
 * is the answer: how long this reader's answer has been awaited. The
 * candidate's side has at most one that passes (a new request is refused
 * while one is open), and so has a staff reader of every row; a reader who
 * is not can hold several, and the instant they are shown is always one of
 * the request lines on their page. Composable into any statement — the
 * arguments are SQL fragments or bound values naming the pair; a thread
 * narrows the probe to the requests made in THAT chat (the inbox row and
 * the rooms read per chat, so a pair's later chat never lights an earlier,
 * closed one), while the writer probes the pair as a whole.
 */
export function openProposalRequestSql(
  organizationId: SQLWrapper | string,
  personId: SQLWrapper | string,
  reader: ProposalRequestReader,
  threadId: SQLWrapper | string,
): SQL;
export function openProposalRequestSql(
  organizationId: SQLWrapper | string,
  personId: SQLWrapper | string,
  reader: CandidateSideReader,
): SQL;
export function openProposalRequestSql(
  organizationId: SQLWrapper | string,
  personId: SQLWrapper | string,
  reader: ProposalRequestReader,
  threadId?: SQLWrapper | string,
): SQL {
  return openRequestSql(organizationId, personId, reader, threadId);
}

function openRequestSql(
  organizationId: SQLWrapper | string,
  personId: SQLWrapper | string,
  reader: ProposalRequestReader,
  threadId: SQLWrapper | string | undefined,
): SQL {
  const inThread =
    threadId === undefined ? sql`` : sql`AND ${proposalRequests.threadId} = ${threadId}`;
  // The period test of the request's own chat, for a staff reader.
  const periods = reader.side === "staff" ? reader.periods : undefined;
  const instantReadable: ChatInstantReadable | undefined =
    periods === undefined
      ? undefined
      : (at) => threadInstantReadableSql(periods, sql`${proposalRequests.threadId}`, at);
  // A staff reader's answers are the proposal rows of their page of the
  // request's chat (`threads` is that chat, in scope below); the candidate's
  // side reads every proposal the company wrote to them.
  const onPage =
    reader.side === "staff"
      ? pairProposalRowTestsSql(reader, {
          bornAt: threadReadableBirthSql(reader.periods),
          instantReadable,
        })
      : { jobRow: undefined, termsRow: undefined };
  const also = (test: SQL | undefined): SQL => (test === undefined ? sql`` : sql`AND ${test}`);
  return sql`(
    SELECT ${proposalRequests.id}
    FROM ${proposalRequests}
    INNER JOIN ${threads} ON ${threads.id} = ${proposalRequests.threadId}
    WHERE ${proposalRequests.organizationId} = ${organizationId}
      AND ${proposalRequests.personId} = ${personId}
      AND ${threads.closedAt} IS NULL
      ${inThread}
      ${also(instantReadable?.(proposalRequests.createdAt))}
      AND NOT EXISTS (
        SELECT 1
        FROM ${interests}
        INNER JOIN ${persons} ON ${persons.subjectToken} = ${interests.personToken}
        WHERE ${persons.id} = ${proposalRequests.personId}
          AND ${interests.organizationId} = ${proposalRequests.organizationId}
          AND ${interests.direction} = 'job_to_person'
          AND ${interests.kind} = 'offered'
          AND ${interests.occurredAt} >= ${proposalRequests.requestedAt}
          ${also(onPage.jobRow)}
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ${agreements}
        WHERE ${agreements.organizationId} = ${proposalRequests.organizationId}
          AND ${agreements.personId} = ${proposalRequests.personId}
          AND ${agreements.origin} = 'proposal'
          AND ${agreements.recordedAt} >= ${proposalRequests.requestedAt}
          ${also(onPage.termsRow)}
      )
    ORDER BY ${proposalRequests.requestedAt} ASC, ${proposalRequests.id} ASC
    LIMIT 1
  )`;
}

export interface ProposalRequestPair {
  organizationId: string;
  /** The candidate (`persons.id`). */
  personId: string;
}

/**
 * The pair's open request as `reader` reads it ({@link openProposalRequestSql}),
 * or null. With a `threadId`, the open request made in that chat (the rooms'
 * read); without, the pair's (the writer's gate).
 */
export async function openProposalRequestForPair(
  db: AnyDb | Transaction,
  pair: ProposalRequestPair & { threadId: string },
  reader: ProposalRequestReader,
): Promise<ProposalRequestRef | null>;
export async function openProposalRequestForPair(
  db: AnyDb | Transaction,
  pair: ProposalRequestPair & { threadId?: string },
  reader: CandidateSideReader,
): Promise<ProposalRequestRef | null>;
export async function openProposalRequestForPair(
  db: AnyDb | Transaction,
  pair: ProposalRequestPair & { threadId?: string },
  reader: ProposalRequestReader,
): Promise<ProposalRequestRef | null> {
  const [row] = await db
    .select({ requestId: proposalRequests.id, requestedAt: proposalRequests.requestedAt })
    .from(proposalRequests)
    .where(
      eq(
        proposalRequests.id,
        openRequestSql(pair.organizationId, pair.personId, reader, pair.threadId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Who reads a chat's request lines. The candidate's side reads every
 * request of the chat. A staff reader never comes without their page of
 * it: their period test (`threadInstantReadableSql`) and the proposal rows
 * that page lists (`listPairProposalsSince` as that reader), which the lines
 * are folded over.
 */
export type ProposalRequestLinesReader =
  | CandidateSideReader
  | {
      side: "staff";
      instantReadable: ChatInstantReadable;
      proposals: readonly { occurredAt: Date }[];
    };

/**
 * The request lines of one page of a chat, folded from that page's own
 * rows: `requests` oldest first, `proposals` the page's proposal rows. The
 * first request is a line; a later one is a line when a proposal row of the
 * page stands between the request before it and itself — at or after the
 * one, at or before the other, on the instants the open-request predicate
 * compares (`requested_at` against the proposal's instant). A request that
 * is no line is nothing on that page: no count, no mark, no trace of the
 * fold — so between two request lines of a page there is always a proposal
 * row of that page. A fold over a request reads only rows at or before it:
 * on the premise the predicate shares, that instants follow the order of
 * writing, no request or proposal written later makes it a line. A line
 * stops being one only when the page's own rows move. A reader of every
 * proposal the company wrote keeps every request while those rows keep
 * their instants — a new request is refused while one is open, so, on that
 * premise, a proposal stands between any two. The one row whose instant
 * moves is a proposal of terms that is re-armed
 * (`recordProposalTermsCore`): it stands at its new instant on every page
 * that lists it, and the lines follow the row.
 */
export function foldProposalRequestLines<Line extends { requestedAt: Date }>(
  requests: readonly Line[],
  proposals: readonly { occurredAt: Date }[],
): Line[] {
  const instants = proposals.map((proposal) => proposal.occurredAt.getTime());
  return requests.filter((request, index) => {
    const before = requests[index - 1];
    if (before === undefined) return true;
    const from = before.requestedAt.getTime();
    const to = request.requestedAt.getTime();
    return instants.some((instant) => from <= instant && instant <= to);
  });
}

/**
 * The head of the key a request's notification is deduplicated by; the
 * request's id follows it. The publisher writes it and the read of the
 * delivery log finds the request by it.
 */
const PROPOSAL_REQUEST_NOTICE_KEY_PREFIX = "proposal_request:";

/**
 * True ⇔ `noticeKey` is the key of the notification of a request that is a
 * request line of this staff reader's page of the chat `threadId`
 * ({@link foldProposalRequestLines}, in SQL) — the test the delivery log's
 * read puts to a `proposal_requested` row (ADR-0149), so the log returns the
 * row only to readers whose page lists the request.
 *
 * The request is found from its own side: the key is rebuilt from the
 * request's id and compared, so no stored text is ever read as an id, and a
 * key that names no request of that chat and that organization matches
 * nothing. The request is a line when it was written in a period the reader
 * reads and it is the first such request of the chat, or a proposal row of
 * the reader's page (`pairProposalRowTestsSql`, the tests the page lists its
 * rows by) stands between the request before it and itself. The instants are
 * compared as the fold compares them: `requested_at` against the proposal's
 * instant, at the millisecond the fold's `Date`s hold; which request comes
 * before is the order {@link listProposalRequests} reads them in. `periods`
 * is the reader's cut of that chat (`staffThreadPeriodsSql`).
 */
export function proposalRequestNoticeOnPageSql(
  reader: { personId: string | null },
  page: {
    organizationId: string;
    periods: SQL;
    threadId: SQLWrapper;
    noticeKey: SQLWrapper;
  },
): SQL {
  const { organizationId, periods, threadId, noticeKey } = page;
  const named = alias(proposalRequests, "named_request");
  const earlier = alias(proposalRequests, "earlier_request");
  const instantReadable: ChatInstantReadable = (at) =>
    threadInstantReadableSql(periods, threadId, at);
  // `threads` is the request's chat, in scope below.
  const onPage = pairProposalRowTestsSql(
    { side: "staff", personId: reader.personId },
    { bornAt: threadReadableBirthSql(periods), instantReadable },
  );
  const toMillisecond = (at: SQLWrapper) => sql`date_trunc('milliseconds', ${at})`;
  const between = (instant: SQLWrapper) =>
    sql`${toMillisecond(instant)} BETWEEN ${toMillisecond(sql`before_request.requested_at`)} AND ${toMillisecond(named.requestedAt)}`;
  return sql`EXISTS (
    SELECT 1
    FROM ${proposalRequests} AS ${named}
    INNER JOIN ${threads} ON ${threads.id} = ${named.threadId}
    LEFT JOIN LATERAL (
      SELECT ${earlier.requestedAt} AS requested_at
      FROM ${proposalRequests} AS ${earlier}
      WHERE ${earlier.organizationId} = ${named.organizationId}
        AND ${earlier.personId} = ${named.personId}
        AND ${earlier.threadId} = ${named.threadId}
        AND (${earlier.requestedAt}, ${earlier.id}) < (${named.requestedAt}, ${named.id})
        AND ${instantReadable(earlier.createdAt)}
      ORDER BY ${earlier.requestedAt} DESC, ${earlier.id} DESC
      LIMIT 1
    ) AS before_request ON TRUE
    WHERE ${PROPOSAL_REQUEST_NOTICE_KEY_PREFIX} || ${named.id}::text = ${noticeKey}
      AND ${named.threadId} = ${threadId}
      AND ${named.organizationId} = ${organizationId}
      AND ${instantReadable(named.createdAt)}
      AND (
        before_request.requested_at IS NULL
        OR EXISTS (
          SELECT 1
          FROM ${interests}
          INNER JOIN ${persons} ON ${persons.subjectToken} = ${interests.personToken}
          WHERE ${persons.id} = ${named.personId}
            AND ${interests.organizationId} = ${named.organizationId}
            AND ${interests.direction} = 'job_to_person'
            AND ${interests.kind} = 'offered'
            AND ${onPage.jobRow}
            AND ${between(interests.occurredAt)}
        )
        OR EXISTS (
          SELECT 1
          FROM ${agreements}
          WHERE ${agreements.organizationId} = ${named.organizationId}
            AND ${agreements.personId} = ${named.personId}
            AND ${agreements.origin} = 'proposal'
            AND ${onPage.termsRow}
            AND ${between(agreements.recordedAt)}
        )
      )
  )`;
}

/**
 * The request lines of ONE chat as `reader` reads it, oldest first — closed
 * requests included: the rooms render each as one event line, and the
 * proposal that closed it is its own `proposed` line (no "closed" line is
 * ever placed). `reader` says whose page this is, and no caller may leave
 * it out. The candidate's side reads every request the person made in the
 * chat. A staff reader's lines are the requests written in the periods they
 * read (ADR-0149, on the row's own `created_at`), folded over the proposal
 * rows of their page ({@link foldProposalRequestLines}).
 */
export async function listProposalRequests(
  db: AnyDb | Transaction,
  input: ProposalRequestPair & { threadId: string },
  reader: ProposalRequestLinesReader,
): Promise<ProposalRequestRef[]> {
  const instantReadable = reader.side === "staff" ? reader.instantReadable : undefined;
  const written = await db
    .select({ requestId: proposalRequests.id, requestedAt: proposalRequests.requestedAt })
    .from(proposalRequests)
    .where(
      and(
        eq(proposalRequests.organizationId, input.organizationId),
        eq(proposalRequests.personId, input.personId),
        eq(proposalRequests.threadId, input.threadId),
        instantReadable?.(proposalRequests.createdAt),
      ),
    )
    .orderBy(asc(proposalRequests.requestedAt), asc(proposalRequests.id));
  return reader.side === "staff" ? foldProposalRequestLines(written, reader.proposals) : written;
}

/**
 * One staff member's request lines of a chat, read off their own page of
 * it: their cut of the chat's periods, the proposal rows the page lists as
 * them, and the fold over both — the answer the chat's detail gives that
 * member, for a caller that holds no detail (the notification of a request).
 */
async function staffRequestLines(
  tx: Transaction,
  input: ProposalRequestPair & { threadId: string },
  viewer: Extract<JobPostingViewer, { side: "staff" }>,
): Promise<ProposalRequestRef[]> {
  const periods = staffThreadPeriodsSql(viewer, input.organizationId, {
    threadIds: sql`SELECT ${input.threadId}::uuid`,
  });
  const instantReadable: ChatInstantReadable = (at) =>
    threadInstantReadableSql(periods, sql`${input.threadId}::uuid`, at);
  const bornAt = sql`(
    SELECT ${threadReadableBirthSql(periods)} FROM ${threads} WHERE ${threads.id} = ${input.threadId}::uuid
  )`;
  const [person] = await tx
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, input.personId))
    .limit(1);
  const proposals =
    person === undefined
      ? []
      : await listPairProposalsSince(tx, { organizationId: input.organizationId }, viewer, {
          personToken: person.subjectToken,
          threadId: input.threadId,
          reading: { bornAt, instantReadable },
        });
  return await listProposalRequests(tx, input, { side: "staff", instantReadable, proposals });
}

/**
 * The employer inbox's batched read: for each thread of the page, the
 * instant of its candidate's open request as the staff `viewer` reads it
 * (the SAME predicate), keyed by thread id; threads without one are absent.
 * One statement per page: the viewer's cut of these chats is bound once and
 * every period test of the predicate reads that name.
 */
export async function openProposalRequestsByThread(
  db: AnyDb | Transaction,
  organizationId: string,
  threadIds: string[],
  viewer: Extract<JobPostingViewer, { side: "staff" }>,
): Promise<Map<string, Date>> {
  const byThread = new Map<string, Date>();
  if (threadIds.length === 0) return byThread;
  const chats = sql`SELECT chat.id FROM unnest(ARRAY[${sql.join(
    threadIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]::uuid[]) AS chat(id)`;
  const open = openProposalRequestSql(
    threadParticipants.organizationId,
    threadParticipants.personId,
    { ...viewer, periods: sql`staff_periods` },
    threadParticipants.threadId,
  );
  const result = await db.execute(sql`
    WITH staff_periods AS MATERIALIZED ${staffThreadPeriodsSql(viewer, organizationId, { threadIds: chats })}
    SELECT
      ${threadParticipants.threadId} AS "threadId",
      opened.requested_at AS "requestedAt"
    FROM ${threadParticipants}
    INNER JOIN ${proposalRequests} AS opened ON opened.id = ${open}
    WHERE ${threadParticipants.organizationId} = ${organizationId}
      AND ${threadParticipants.threadId} IN (${chats})
      AND ${threadParticipants.role} = 'candidate'
  `);
  const rows = result.rows as unknown as { threadId: string; requestedAt: string }[];
  for (const row of rows) {
    byThread.set(
      row.threadId,
      proposalRequests.requestedAt.mapFromDriverValue(row.requestedAt) as Date,
    );
  }
  return byThread;
}

export interface RequestProposalInput {
  /** The asking candidate (`persons.id`) — must be the chat's candidate participant. */
  personId: string;
  /** The pair's chat (`threads.id`) the request is made from. */
  threadId: string;
  /** The request's instant; defaults to now. */
  occurredAt?: Date;
}

export interface RequestProposalResult {
  requestId: string;
  requestedAt: Date;
  organizationId: string;
  /** false when the post-commit publish failed; the row stands — re-issue via {@link publishProposalRequestNotifications}. */
  notificationsPublished: boolean;
  notifications: PublishNotificationResult[];
}

/**
 * The candidate's move: ask the company for another job from the pair's
 * open chat. One transaction under the pair's lock — the chat is this
 * person's (candidate side) and open, no request of the pair is still open
 * — then ONE row. After commit, `proposal_requested` reaches the members
 * of the reply arm's forward set whose page lists the request as a line
 * ({@link publishProposalRequestNotifications}; subject = the chat; dedupe
 * `proposal_request:<id>`). Refusals write nothing.
 */
export async function requestProposal(
  db: AnyDb,
  input: RequestProposalInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<RequestProposalResult> {
  if (!UUID_PATTERN.test(input.threadId) || !UUID_PATTERN.test(input.personId)) {
    refuse("no_open_thread");
  }
  const written = await withTransaction(db, async (tx) => {
    // The chat through the person's OWN candidate participation: a missing
    // chat, somebody else's chat and a closed chat are one refusal.
    const [thread] = await tx
      .select({
        id: threads.id,
        organizationId: threads.organizationId,
        closedAt: threads.closedAt,
        subjectToken: persons.subjectToken,
      })
      .from(threadParticipants)
      .innerJoin(threads, eq(threads.id, threadParticipants.threadId))
      .innerJoin(persons, eq(persons.id, threadParticipants.personId))
      .where(
        and(
          eq(threadParticipants.threadId, input.threadId),
          eq(threadParticipants.personId, input.personId),
          eq(threadParticipants.role, "candidate"),
        ),
      )
      .limit(1);
    if (thread === undefined || thread.closedAt !== null) refuse("no_open_thread");
    // The pair's outermost lock: two requests serialize here, and so does a
    // request racing the proposal that would close the previous one.
    const at = await lockInterestPair(tx, thread.organizationId, thread.subjectToken);
    // The instant is read AFTER the lock (when the caller did not fix it): the
    // predicate compares instants, so a request serialized behind a proposal
    // must carry a later instant than that proposal, never an earlier one
    // read while waiting.
    const occurredAt = input.occurredAt ?? new Date();
    // The candidate's own move reads as the candidate: any proposal the
    // company wrote to them answered the last request.
    const open = await openProposalRequestForPair(
      tx,
      { organizationId: thread.organizationId, personId: input.personId },
      CANDIDATE_OR_ENGINE_VIEWER,
    );
    if (open !== null) refuse("already_requested");
    const [row] = await tx
      .insert(proposalRequests)
      .values({
        organizationId: thread.organizationId,
        personId: input.personId,
        threadId: thread.id,
        requestedAt: occurredAt,
        // The request is a line of the chat, read by the period this
        // instant falls in: the pair's conversation instant, never the
        // transaction's start, which a request that queued would carry
        // from before the turn written ahead of it.
        createdAt: at,
      })
      .returning({
        id: proposalRequests.id,
        requestedAt: proposalRequests.requestedAt,
        organizationId: proposalRequests.organizationId,
      });
    if (row === undefined) throw new Error("proposal request insert returned no row");
    return row;
  });
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "requestProposal",
    () => publishProposalRequestNotifications(db, written.id, channels),
  );
  return {
    requestId: written.id,
    requestedAt: written.requestedAt,
    organizationId: written.organizationId,
    notificationsPublished,
    notifications,
  };
}

/**
 * Publish `proposal_requested` for one request — idempotent by dedupe key,
 * so a re-issue after a failed post-commit publish never double-rings. The
 * request is a line of the chat: the job its notification names and the
 * recipients are read from the period it was written in (`threadLinePeriod`,
 * on the request's own stamp), never from the chat's topic at this read. The
 * recipients come from the reply arm's forward set over that period
 * ({@link threadStaffAddressees}): the chat's full-staff assignee, else the
 * full-staff owners of the period's job, else — where the period is on
 * agreed terms no job came before — the full-staff recorder of that
 * agreement; the set a candidate-sent `message_received` reaches. Of that set, the
 * request rings for the members whose own page of the chat lists it as a
 * request line ({@link listProposalRequests} as that member, ADR-0149): a
 * notification is derived from the rows its recipient holds, as the line
 * and the mark are. A re-issue reads the forward set — over the same period
 * — and the pages as they stand then; the fold reads only rows at or before the request, so — on
 * the premise the predicate shares, that instants follow the order of
 * writing — no request or proposal written after it makes it a line of a
 * page it was not a line of. A request whose
 * chat routes nowhere, or that is a line of no addressee's page, publishes
 * nothing; the inbox row and the room still carry what each reader holds.
 */
export async function publishProposalRequestNotifications(
  db: AnyDb,
  requestId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  return await withTransaction(db, async (tx) => {
    const [request] = await tx
      .select()
      .from(proposalRequests)
      .where(eq(proposalRequests.id, requestId))
      .limit(1);
    if (request === undefined) {
      throw new RangeError(`proposal request ${requestId} does not exist`);
    }
    // The request is a line of the chat: its recipients and its job are read
    // from the period it was written in, on the stamp its page places it by.
    const period = await threadLinePeriod(tx, request.organizationId, request.threadId, {
      at: sql`(
        SELECT ${proposalRequests.createdAt} FROM ${proposalRequests}
        WHERE ${proposalRequests.id} = ${request.id}
      )`,
    });
    const jobId = threadLineNoticeJobId(period);
    const staff = await threadStaffAddressees(tx, request.organizationId, request.threadId, period);
    const results: PublishNotificationResult[] = [];
    for (const addressee of staff) {
      const lines = await staffRequestLines(
        tx,
        {
          organizationId: request.organizationId,
          personId: request.personId,
          threadId: request.threadId,
        },
        { side: "staff", personId: addressee.personId },
      );
      if (!lines.some((line) => line.requestId === request.id)) continue;
      results.push(
        await publishNotification(
          tx,
          {
            schemaVersion: NOTIFICATION_EVENT_VERSION,
            kind: "proposal_requested",
            organizationId: request.organizationId,
            recipientToken: addressee.subjectToken,
            addressedTo: "staff",
            subject: {
              kind: "thread",
              ref: request.threadId,
              ...(jobId === undefined ? {} : { jobId }),
            },
            dedupeKey: `${PROPOSAL_REQUEST_NOTICE_KEY_PREFIX}${request.id}`,
            occurredAt: request.requestedAt,
          },
          channels,
        ),
      );
    }
    return results;
  });
}
