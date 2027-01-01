import {
  type AgreementAnswer,
  type AgreementOrigin,
  TERMINAL_CANDIDACY_STATES,
} from "@matchwire/schema";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { RequisitionSeat } from "./candidacies";
import {
  type ForwardAddressee,
  fullStaffAddresseesByPerson,
  staffAddresseesByJob,
  threadAssigneesByThread,
} from "./decision-queue";
import {
  agreementChatVisibleSql,
  agreementOnChatPageSql,
  threadJobVisibleSql,
} from "./job-visibility";
import { agreements, candidacies, requisitions, threads } from "./schema";
import { type ThreadLinePeriod, threadLinePeriod } from "./thread-topics";
import type { AnyDb, Transaction } from "./transaction";

/**
 * The company-side staff of ONE seat (ADR-0229) — the single rule every
 * interview-slot fire point and the interviewer calendar read, so "who is
 * addressed" can never differ between a job seat and an agreement seat's
 * copy of the same event.
 *
 * - A JOB seat is `staffAddresseesByJob` verbatim: the job's `owner` /
 *   `interviewer` assignments, full staff only.
 * - An AGREEMENT seat has no assignment rows. Its `owner` role is the
 *   agreement's own forward set, the same rule the proceed notification
 *   routes on, read over the same period — the one the answer was given in
 *   (`threadLinePeriod`), so the seat's staff is the staff of the job the
 *   chat was on when the terms were agreed, whatever it turned to since: the
 *   staff member who recorded the terms while still full staff of the
 *   organization, else the chat's full-staff assignee gated on that period's
 *   job, else that job's owners. Its `interviewer` role is that same job's
 *   interviewers — the only attendance proxy the schema has — and empty when
 *   no job came before the terms (a jobless pair; the follow-up issue that
 *   seats staff on an agreement widens this).
 */
export async function seatStaffAddressees(
  db: AnyDb | Transaction,
  organizationId: string,
  seat: RequisitionSeat,
  role: "owner" | "interviewer",
): Promise<ForwardAddressee[]> {
  if (seat.kind === "job") {
    return (
      (await staffAddresseesByJob(db, organizationId, [seat.jobId], role)).get(seat.jobId) ?? []
    );
  }
  const [agreement] = await db
    .select({
      id: agreements.id,
      threadId: agreements.threadId,
      recordedByPersonId: agreements.recordedByPersonId,
    })
    .from(agreements)
    .where(and(eq(agreements.id, seat.agreementId), eq(agreements.organizationId, organizationId)))
    .limit(1);
  if (agreement === undefined) return [];
  return await agreementStaffAddressees(db, organizationId, agreement, role);
}

/**
 * The agreement seat's forward set — see {@link seatStaffAddressees}; shared
 * with the proceed notification. It is read over the period the answer was
 * given in (`threadLinePeriod`, the history row that turned the chat to the
 * record): the assignee is gated on, and the owners and interviewers are
 * read from, that period's job, and a record no period holds (one never
 * answered with proceed) has the recorder alone. A caller that already
 * holds that period passes it as `answer`; otherwise it is read here.
 */
export async function agreementStaffAddressees(
  db: AnyDb | Transaction,
  organizationId: string,
  agreement: { id: string; threadId: string | null; recordedByPersonId: string | null },
  role: "owner" | "interviewer",
  answer?: { period: ThreadLinePeriod | null },
): Promise<ForwardAddressee[]> {
  // The recorder needs no chat (a pre-chat record, has none yet);
  // the assignee and the routing job do.
  if (role === "owner") {
    if (agreement.recordedByPersonId !== null) {
      // The same "still full staff here" read the chat's reply routing
      // resolves its recorder through (decision-queue.ts).
      const recorder = (
        await fullStaffAddresseesByPerson(db, organizationId, [agreement.recordedByPersonId])
      ).get(agreement.recordedByPersonId);
      if (recorder !== undefined) return [recorder];
    }
  }
  if (agreement.threadId === null) return [];
  const period =
    answer === undefined
      ? await threadLinePeriod(db, organizationId, agreement.threadId, {
          agreementId: agreement.id,
        })
      : answer.period;
  if (period === null) return [];
  if (role === "owner") {
    const assignee = (
      await threadAssigneesByThread(db, organizationId, [agreement.threadId], period)
    ).get(agreement.threadId);
    if (assignee !== undefined) return [assignee];
  }
  const routingJobId = period.jobId;
  if (routingJobId === null) return [];
  return (
    (await staffAddresseesByJob(db, organizationId, [routingJobId], role)).get(routingJobId) ?? []
  );
}

/** How one staff viewer reads an agreement seat — see {@link readAgreementSeatAs}. */
export interface AgreementSeatReading {
  /** The seat exists for this viewer: the record and its answer are on their page of its chat, or they are on its staff. */
  visible: boolean;
  /** The viewer reads at least one period of the agreement's chat; true as well where the record has no chat. */
  chatReadable: boolean;
}

/** The reads {@link agreementSeatReading} needs of one record, taken in the statement that selects it. */
function agreementSeatColumns(viewer: { personId: string | null }, organizationId: string) {
  return {
    id: agreements.id,
    threadId: agreements.threadId,
    recordedByPersonId: agreements.recordedByPersonId,
    // Nested, never bare select fields: the fragments' columns must render
    // table-qualified inside their own subqueries.
    onChatPage: sql<boolean>`${agreementOnChatPageSql(viewer, organizationId)}`,
    chatReadable: sql<boolean>`${agreementChatVisibleSql(viewer, organizationId)}`,
  };
}

/**
 * Who of the staff an AGREEMENT seat exists for (ADR-0149, ADR-0229) — the
 * one rule the keyed selection-record read and the interviewer calendar
 * compose, so the seat, its slots and its calendar file cannot disagree:
 *
 * - whoever holds the record, and its answer, on their page of the
 *   agreement's chat (`agreementOnChatPageSql`: both were written in periods
 *   of the chat they read) — so the seat follows the period the terms were
 *   agreed in, never the chat's topic at the read; a chat that never had an
 *   assignee-only job, and a record made before any chat, are the whole
 *   staff's;
 * - and whoever is on the seat's staff ({@link agreementStaffAddressees},
 *   `owner` ∪ `interviewer`, read over that same period) — a staff member
 *   attends their own interview whether or not they can read the chat.
 *
 * `chatReadable` is returned beside the verdict because a seat names its
 * chat only to a viewer who reads at least one period of it
 * (`agreementChatVisibleSql`): a seat-staff viewer who reads none is handed
 * no reference to it. An unknown agreement is invisible. A viewer bound to
 * no person is on nobody's staff.
 */
export async function readAgreementSeatAs(
  db: AnyDb | Transaction,
  organizationId: string,
  agreementId: string,
  viewer: { personId: string | null },
): Promise<AgreementSeatReading> {
  const [agreement] = await db
    .select(agreementSeatColumns(viewer, organizationId))
    .from(agreements)
    .where(and(eq(agreements.id, agreementId), eq(agreements.organizationId, organizationId)))
    .limit(1);
  if (agreement === undefined) return { visible: false, chatReadable: false };
  return await agreementSeatReading(db, organizationId, agreement, viewer);
}

/**
 * Whether this staff viewer may add a line to the chat from an agreement
 * seat — a slot proposed from the conversation (ADR-0149): the seat exists
 * for them, and they may act on the chat as it stands, its current topic
 * being theirs to read (`threadJobVisibleSql`, the rule every write to a
 * chat is held to) — or they are on the seat's staff. Who READS the seat is
 * decided by the period the terms were agreed in; who writes into the chat
 * stays with its current topic, so a seat that exists for a viewer after the
 * chat turned to a job they cannot see takes no line from them.
 */
export async function mayWriteFromAgreementSeatAs(
  db: AnyDb | Transaction,
  organizationId: string,
  agreementId: string,
  viewer: { personId: string | null },
): Promise<boolean> {
  const [agreement] = await db
    .select({
      ...agreementSeatColumns(viewer, organizationId),
      chatActionable: sql<boolean>`(
        ${agreements.threadId} IS NULL
        OR EXISTS (
          SELECT 1 FROM ${threads}
          WHERE ${threads.id} = ${agreements.threadId}
            AND ${threads.organizationId} = ${organizationId}
            AND ${threadJobVisibleSql(viewer, organizationId)}
        )
      )`,
    })
    .from(agreements)
    .where(and(eq(agreements.id, agreementId), eq(agreements.organizationId, organizationId)))
    .limit(1);
  if (agreement === undefined) return false;
  if (agreement.chatActionable) {
    return (await agreementSeatReading(db, organizationId, agreement, viewer)).visible;
  }
  return await onAgreementSeatStaff(db, organizationId, agreement, viewer);
}

/** The viewer is on the agreement seat's staff — {@link agreementStaffAddressees}, `owner` ∪ `interviewer`. */
async function onAgreementSeatStaff(
  db: AnyDb | Transaction,
  organizationId: string,
  agreement: { id: string; threadId: string | null; recordedByPersonId: string | null },
  viewer: { personId: string | null },
): Promise<boolean> {
  const viewerPersonId = viewer.personId;
  if (viewerPersonId === null) return false;
  const period =
    agreement.threadId === null
      ? null
      : await threadLinePeriod(db, organizationId, agreement.threadId, {
          agreementId: agreement.id,
        });
  const staff = [
    ...(await agreementStaffAddressees(db, organizationId, agreement, "owner", { period })),
    ...(await agreementStaffAddressees(db, organizationId, agreement, "interviewer", { period })),
  ];
  return staff.some((member) => member.personId === viewerPersonId);
}

/** The verdict of {@link readAgreementSeatAs} for a record already in hand, its two chat reads taken with it. */
async function agreementSeatReading(
  db: AnyDb | Transaction,
  organizationId: string,
  agreement: {
    id: string;
    threadId: string | null;
    recordedByPersonId: string | null;
    onChatPage: boolean;
    chatReadable: boolean;
  },
  viewer: { personId: string | null },
): Promise<AgreementSeatReading> {
  const { chatReadable } = agreement;
  if (agreement.onChatPage) return { visible: true, chatReadable };
  return {
    visible: await onAgreementSeatStaff(db, organizationId, agreement, viewer),
    chatReadable,
  };
}

/**
 * Only an actual end frees an agreement. The inner joins require a selection
 * record. A company can propose another interview after its own pass, so
 * every record on these terms must have ended, not just the first one.
 * Writers also pin the current topic to the locked chat and its candidate.
 */
export async function endedAgreementIds(
  db: AnyDb | Transaction,
  organizationId: string,
  ids: string[],
  topic?: { threadId: string; personId: string },
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const ended = await db
    .select({ id: agreements.id })
    .from(agreements)
    .innerJoin(
      requisitions,
      and(
        eq(requisitions.agreementId, agreements.id),
        eq(requisitions.organizationId, agreements.organizationId),
      ),
    )
    .innerJoin(
      candidacies,
      and(
        eq(candidacies.requisitionId, requisitions.id),
        eq(candidacies.organizationId, agreements.organizationId),
        eq(candidacies.personId, agreements.personId),
      ),
    )
    .where(
      and(
        eq(agreements.organizationId, organizationId),
        inArray(agreements.id, ids),
        eq(agreements.answer, "proceed"),
        topic && eq(agreements.threadId, topic.threadId),
        topic && eq(agreements.personId, topic.personId),
      ),
    )
    .groupBy(agreements.id)
    .having(sql`bool_and(${inArray(candidacies.state, [...TERMINAL_CANDIDACY_STATES])})`);
  return new Set(ended.map((row) => row.id));
}

/** One agreement record as a staff viewer its seat exists for holds it — see {@link latestAgreementSeatByPerson}. */
export interface SeatedAgreementRecord {
  selectionEnded: boolean;
  origin: AgreementOrigin;
  recordedAt: Date;
  recordedByPersonId: string | null;
  answer: AgreementAnswer | null;
  answeredAt: Date | null;
  /** The record's chat, named only to a viewer who can read it — the seat's second door hands over no reference. */
  threadId: string | null;
}

/**
 * Per person, the NEWEST agreement record of the organization whose seat
 * exists for this viewer — {@link readAgreementSeatAs}'s verdict put to each
 * of the pair's records, newest first, so a face that shows "the pair's
 * standing terms" (the proposal picker's terms row, the job page's proposal
 * ledger) reads the same seat everyone else does. A record whose seat does
 * not exist for the viewer is, to them, no record: an older one that does
 * exist answers instead, and a person with none has no entry — the answer
 * the viewer had before that record was made. A lapsed record (its chat
 * closed before the person answered) is no record to anyone here. Empty
 * `personIds` ⇒ empty map.
 */
export async function latestAgreementSeatByPerson(
  db: AnyDb | Transaction,
  organizationId: string,
  personIds: readonly string[],
  viewer: { personId: string | null },
): Promise<Map<string, SeatedAgreementRecord>> {
  const seated = new Map<string, SeatedAgreementRecord>();
  const proceeded = new Map<string, SeatedAgreementRecord>();
  if (personIds.length === 0) return seated;
  const rows = await db
    .select({
      ...agreementSeatColumns(viewer, organizationId),
      personId: agreements.personId,
      origin: agreements.origin,
      recordedAt: agreements.recordedAt,
      answer: agreements.answer,
      answeredAt: agreements.answeredAt,
    })
    .from(agreements)
    .where(
      and(
        eq(agreements.organizationId, organizationId),
        inArray(agreements.personId, [...personIds]),
      ),
    )
    .orderBy(agreements.personId, desc(agreements.recordedAt), desc(agreements.id));
  for (const row of rows) {
    const {
      personId,
      id: _id,
      onChatPage: _onChatPage,
      chatReadable: _chatReadable,
      ...record
    } = row;
    // `inArray` never matches a cleared candidate; the narrowing
    // states it for the map's key.
    if (personId === null || seated.has(personId)) continue;
    // A lapsed record (its chat closed before the person answered) is no
    // record to the faces this read serves: an older one answers instead.
    if (record.answer === "lapsed") continue;
    const answer = record.answer;
    const seat = await agreementSeatReading(db, organizationId, row, viewer);
    if (!seat.visible) continue;
    const visible = {
      ...record,
      selectionEnded: false,
      answer,
      threadId: seat.chatReadable ? record.threadId : null,
    };
    seated.set(personId, visible);
    if (answer === "proceed") proceeded.set(row.id, visible);
  }
  // Choose the newest visible row first. An end must not uncover an older yes.
  for (const id of await endedAgreementIds(db, organizationId, [...proceeded.keys()])) {
    const record = proceeded.get(id);
    if (record) record.selectionEnded = true;
  }
  return seated;
}
