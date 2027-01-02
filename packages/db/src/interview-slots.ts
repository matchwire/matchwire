import { recordLaneLatency } from "@matchwire/observability/lane-latency";
import {
  candidateDisplayName,
  resolveCandidateIdentitiesByPersonIds,
} from "./candidate-visibility";
import { UUID_PATTERN } from "./ids";
import { defaultChannels } from "./notification-channels";
import {
  announcePairMilestone,
  announceSelectionCommit,
  publishNotification,
  publishNotificationsBestEffort,
  type PublishNotificationResult,
} from "./notifications";
import { isUniqueViolation } from "./pg-errors";
import {
  canTransitionInterviewSlot,
  type CandidacyState,
  type DisclosureContext,
  type InterviewDecisionInput,
  interviewDecisionInputSchema,
  type InterviewSlotCandidateVerdict,
  type InterviewSlotEmployerVerdict,
  type InterviewSlotResponse,
  type InterviewSlotStatus,
  interviewSlotAvailabilityNoteSchema,
  interviewSlotContactWriteSchema,
  JOB_FIT_REJUDGE_MAX_ATTEMPTS,
  JOB_FIT_REJUDGE_TASK,
  type JobContact,
  jobFitRejudgeJobKey,
  NOTIFICATION_EVENT_VERSION,
  type NotificationChannel,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  resolveInterestState,
  TERMINAL_CANDIDACY_STATES,
} from "@matchwire/schema";
import {
  and,
  countDistinct,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import {
  appendCandidacyDecisionRecord,
  CandidacyRefusedError,
  DeclineInputError,
  ensureCandidacyCore,
  type RequisitionSeat,
  seatJobId,
  seatOf,
  type TransitionCandidacyDeclineInput,
  transitionCandidacy,
} from "./candidacies";
import { attendingStaff, confirmedTimes, lockInterviewParticipants } from "./interview-busy-times";
import { agreementStaffAddressees, readAgreementSeatAs, seatStaffAddressees } from "./seat-staff";
import { findOpenThreadForPair } from "./messaging";
import { resolveInterviewDayOfContact } from "./interview-day-of-contact";
import { isInterviewDone, isInterviewStarted } from "./interview-done";
import { recordMaterialAutoOpens } from "./material-disclosure";
import {
  fileInterviewContactRequests,
  withdrawOpenInterviewContactRequests,
} from "./material-requests";
import { jobStaffVisibilitySql } from "./job-visibility";
import { interestRenewedAfter, toInterestEvent } from "./interest-events";
import {
  CANDIDATE_VIEWER,
  type PersonRecordViewer,
  personRecordOrganizationCondition,
  staffRecordViewer,
} from "./person-record-visibility";
import { enqueueJobInTx } from "./queue";
import {
  agreements,
  candidacies,
  type Interest,
  interests,
  interviewConfirmations,
  type InterviewSlot,
  interviewSlots,
  jobs,
  jobStaffAssignments,
  organizations,
  persons,
  requisitions,
  threadParticipants,
  threads,
  threadTopics,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction, type OuterDb } from "./transaction";

/**
 * The company proposes and confirms slots. The candidate can respond
 * while a slot is proposed, cancel a confirmed interview before it starts,
 * and decide whether to continue or withdraw after the interview.
 * The company can also cancel a confirmed interview before it starts.
 * Once the cancellation commits, the other side gets a best-effort
 * notification. A delivery failure leaves the cancellation in place.
 *
 * A candidacy can have at most one confirmed slot awaiting the company's
 * verdict (ADR-0122). Alongside this module, `candidacies.ts` can write
 * `interview_slots` to record a passing verdict as a candidacy advances.
 */

/** The slot does not exist in the caller's organization (cross-organization and garbage ids are indistinguishable). */
export class InterviewSlotNotFoundError extends Error {
  override name = "InterviewSlotNotFoundError";
  constructor() {
    super("no such interview slot in this organization");
  }
}

export class CandidacyNotActiveError extends Error {
  override name = "CandidacyNotActiveError";
  readonly reason = "candidacy_not_active";
  constructor(readonly state: CandidacyState) {
    super(`cannot schedule a ${state} candidacy — it is terminal`);
  }
}

/** `from → to` is not an edge of the slot machine (confirm on non-proposed, cancel on cancelled). */
export class InvalidInterviewSlotTransitionError extends Error {
  override name = "InvalidInterviewSlotTransitionError";
  constructor(
    readonly from: InterviewSlotStatus,
    readonly to: InterviewSlotStatus,
  ) {
    super(`invalid interview slot transition: ${from} -> ${to}`);
  }
}

/**
 * The confirmed slot's start has passed (product canon §3 8): the
 * interview can no longer be changed or cancelled — by either party, from
 * any surface — and the refusal writes nothing. `reason` rides the MCP
 * envelope verbatim (`{ code: "refused", reason: "interview_started" }`).
 */
export class InterviewStartedError extends Error {
  override name = "InterviewStartedError";
  readonly reason = "interview_started";
  constructor() {
    super("the interview has started — it can no longer be changed or cancelled");
  }
}

export class InterviewSlotCancelledError extends Error {
  override name = "InterviewSlotCancelledError";
  constructor() {
    super("this slot was cancelled — it no longer takes a response");
  }
}

/**
 * A CONFIRMED slot takes no response (product canon §3 7–8, D-139): the
 * interview is a promise between the two parties, so "confirmed, but the
 * person says it does not suit" is not a state this record keeps. The
 * person's verb on a confirmed interview is the cancel
 * ({@link cancelInterviewSlotForPerson}); the refusal writes nothing.
 * `reason` rides the MCP envelope verbatim.
 */
export class InterviewSlotConfirmedError extends Error {
  override name = "InterviewSlotConfirmedError";
  readonly reason = "interview_slot_confirmed";
  constructor() {
    super("this interview is confirmed — it takes no response; cancel the interview instead");
  }
}

/**
 * The person's cancel verb reached a PROPOSED slot: a proposal is answered
 * (`declined` through {@link respondToInterviewSlot}), never cancelled by
 * the person — the status machine does allow `proposed → cancelled`, so this
 * is not an invalid transition, it is the wrong verb for the state. Zero
 * writes; `reason` rides the MCP envelope verbatim.
 */
export class InterviewSlotNotConfirmedError extends Error {
  override name = "InterviewSlotNotConfirmedError";
  readonly reason = "interview_slot_not_confirmed";
  constructor() {
    super("this slot is still proposed — answer it declined instead of cancelling");
  }
}

/**
 * The candidate explicitly declined this slot. The minimal mutuality gate
 * refuses confirmation with zero writes until the response changes —
 * propose another slot or await an updated response. Silence (`null`) and
 * `accepted` never block, so shipped flows are unchanged on existing data.
 */
export class InterviewSlotDeclinedError extends Error {
  override name = "InterviewSlotDeclinedError";
  constructor() {
    super("the candidate declined this slot — propose another or wait for a changed response");
  }
}

/**
 * An availability note rode an `accepted` response. The words are material
 * for the company's NEXT proposal, so they only make sense beside a decline;
 * refused typed with zero writes.
 */
export class InterviewSlotNoteNotAllowedError extends Error {
  override name = "InterviewSlotNoteNotAllowedError";
  readonly reason = "note_not_allowed";
  constructor() {
    super("an availability note only accompanies a declined response");
  }
}

/**
 * The stated confirming actor is not a person of the caller's organization.
 * Nonexistent, cross-organization, and garbage ids are one
 * indistinguishable refusal (no existence oracle), zero writes. A wrong
 * actor must refuse, never silently record NULL (or worse, a cross-organization
 * id the global persons FK would happily accept).
 */
export class InterviewSlotActorNotFoundError extends Error {
  override name = "InterviewSlotActorNotFoundError";
  constructor() {
    super("no such acting person in this organization");
  }
}

/**
 * A participant is busy or this selection still awaits an interview result.
 * Never identify an interview from another selection.
 */
export class ConfirmedSlotConflictError extends Error {
  override name = "ConfirmedSlotConflictError";
  /** The existing undecided confirmed slot's id (omitted for other selections and races). */
  constructor(readonly confirmedSlotId?: string) {
    super(
      confirmedSlotId === undefined
        ? "this interview time cannot be confirmed"
        : `this slot's parent has an undecided confirmed slot (${confirmedSlotId})`,
    );
  }
}

/**
 * Reproposing with zero `proposed` slots on the candidacy means a duplicate submission or a concurrent confirm
 * or cancel consumed every slot. Refuse with a typed, zero-write error because nothing remains to reschedule.
 */
export class NoProposedSlotsError extends Error {
  override name = "NoProposedSlotsError";
  readonly reason = "no_proposed_slots";
  constructor() {
    super("this candidacy has no proposed slots to repropose");
  }
}

export interface ProposeInterviewSlotInput {
  candidacyId: string;
  startsAt: Date;
  endsAt?: Date;
  /** The employer's day-of contact for THIS interview (ADR-0217); absent = the posting's contact resolves. */
  contact?: JobContact;
}

/**
 * Typed refusal for a stated contact the write boundary rejects
 * ({@link interviewSlotContactWriteSchema}: no channel, a malformed value,
 * or an over-ceiling string). The web form and the MCP verbs validate ahead
 * of the choke, so this is the backstop, never the messenger.
 */
export class InterviewSlotContactInvalidError extends Error {
  override name = "InterviewSlotContactInvalidError";
  readonly reason = "slot_contact_invalid";
  constructor() {
    super("contact must name a phone or an email within the posting's ceilings");
  }
}

/** The slot column's value for a proposal's stated contact: parsed, or NULL when none was stated. */
function slotContactOf(contact: JobContact | undefined): JobContact | null {
  if (contact === undefined) return null;
  const parsed = interviewSlotContactWriteSchema.safeParse(contact);
  if (!parsed.success) throw new InterviewSlotContactInvalidError();
  return parsed.data;
}

/**
 * Typed date-order refusal: a non-null `endsAt` must be strictly after
 * `startsAt`. The DB mirror is
 * `interview_slots_date_order_check`.
 */
export class InterviewSlotDateOrderError extends Error {
  override name = "InterviewSlotDateOrderError";
  constructor() {
    super("endsAt must be strictly after startsAt");
  }
}

/**
 * Typed refusal for a proposal whose start is already at or before now: a
 * candidate cannot take an interview that has begun, so neither propose
 * choke writes one. Strict — the instant itself refuses, the way the
 * past-slot indicator reads `startsAt <= now`. No DB mirror: a CHECK against
 * `now()` would re-judge every historical row, and past proposals are the
 * record of what was offered. The web actions and the MCP verbs refuse ahead
 * of the choke with their own copy; this is the backstop they share.
 */
export class InterviewSlotInPastError extends Error {
  override name = "InterviewSlotInPastError";
  constructor() {
    super("startsAt must be after now");
  }
}

/** The two propose chokes' shared interval guard: order first, then the start against the clock. */
function assertProposableInterval(input: { startsAt: Date; endsAt?: Date | undefined }): void {
  if (input.endsAt !== undefined && input.endsAt.getTime() <= input.startsAt.getTime()) {
    throw new InterviewSlotDateOrderError();
  }
  if (input.startsAt.getTime() <= Date.now()) {
    throw new InterviewSlotInPastError();
  }
}

/**
 * Record the interview slot the company proposes. Before insertion, reject a
 * start at or before now, an end at or before the start, or invalid contact details.
 * A malformed ID, a missing candidacy and a candidacy in another organization
 * all yield `candidacy_not_found`. A terminal candidacy raises {@link CandidacyNotActiveError}.
 * Writing the `proposed` slot leaves the candidacy unchanged. After the
 * transaction, try to notify the candidate.
 */
export async function proposeInterviewSlot(
  db: AnyDb,
  context: DisclosureContext,
  input: ProposeInterviewSlotInput,
): Promise<InterviewSlot> {
  assertProposableInterval(input);
  const contact = slotContactOf(input.contact);
  const slot = await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(input.candidacyId)) {
      throw new CandidacyRefusedError(
        "candidacy_not_found",
        "no such candidacy in this organization",
      );
    }
    const [candidacy] = await tx
      .select({
        id: candidacies.id,
        state: candidacies.state,
        personId: candidacies.personId,
        jobId: requisitions.jobId,
        agreementId: requisitions.agreementId,
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(
        and(
          eq(candidacies.id, input.candidacyId),
          eq(candidacies.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (candidacy === undefined) {
      throw new CandidacyRefusedError(
        "candidacy_not_found",
        "no such candidacy in this organization",
      );
    }
    if ((TERMINAL_CANDIDACY_STATES as readonly CandidacyState[]).includes(candidacy.state)) {
      throw new CandidacyNotActiveError(candidacy.state);
    }
    const [inserted] = await tx
      .insert(interviewSlots)
      .values({
        organizationId: context.organizationId,
        candidacyId: candidacy.id,
        startsAt: input.startsAt,
        endsAt: input.endsAt ?? null,
        contact,
      })
      .returning();
    if (inserted === undefined) {
      throw new Error("interview slot insert returned no row");
    }
    // A proposal is the scheduling milestone (ADR-0159): auto-open the
    // person's milestone-policied materials in this same transaction.
    await recordMaterialAutoOpens(tx, context, {
      personId: candidacy.personId,
      seat: seatOf(candidacy),
      reachedMilestone: "scheduling",
      trigger: "scheduling",
    });
    // A fresh proposal is a counterpart event awaiting the candidate's
    // answer — wake their agent atomically with the insert. The candidate's
    // own respond verb, and the employer's confirm/cancel, wake nobody.
    await enqueueJobInTx(
      tx,
      PERSON_CYCLE_TASK,
      { personId: candidacy.personId },
      { jobKey: personCycleJobKey(candidacy.personId) },
    );
    return inserted;
  });
  await publishNotificationsBestEffort("proposeInterviewSlot", () =>
    publishSlotEvent(db, context, slot),
  );
  return slot;
}

/**
 * The conversation lane's (job, person) pair does not resolve to a conversation engagement
 * in the caller's organization: no conversation thread with the person as `candidate`
 * participant on the job — nonexistent, cross-organization, and garbage ids are
 * this same one refusal (no existence oracle), zero writes.
 */
export class ConversationEngagementNotFoundError extends Error {
  override name = "ConversationEngagementNotFoundError";
  constructor() {
    super("no such conversation engagement in this organization");
  }
}

/**
 * The pair does not currently fold MUTUAL (`resolveInterestState` — the one
 * canonical fold, ADR-0084), or its mutual interest was not RENEWED after the
 * candidate withdrew from the job's selection: the first interview slot needs
 * both sides' standing `interested` — the one road into selection (product
 * canon §3), and a withdrawal is restored only by the candidate's renewed
 * interest (§2, §8), never by the employer's proposal alone. Zero writes.
 */
export class InterestPairNotMutualError extends Error {
  override name = "InterestPairNotMutualError";
  /** The stable discriminator the surfaces map: the fold, or the unrenewed withdrawal. */
  readonly reason: "pair_not_mutual" | "candidate_withdrawn";
  constructor(readonly why: "fold" | "withdrawn" = "fold") {
    const isUnrenewedWithdrawal = why === "withdrawn";
    super(
      isUnrenewedWithdrawal
        ? "the candidate withdrew from this job's selection — a new interview slot needs the candidate's renewed interest"
        : "this pair is not mutually interested — an interview slot needs mutuality",
    );
    this.reason = isUnrenewedWithdrawal ? "candidate_withdrawn" : "pair_not_mutual";
  }
}

export interface ProposeConversationInterviewSlotInput {
  /** The chat's topic the slot refers to; the seat it opens on. */
  topic: RequisitionSeat;
  personId: string;
  startsAt: Date;
  endsAt?: Date;
  /** The employer's day-of contact for THIS interview (ADR-0217); absent = the posting's contact resolves. */
  contact?: JobContact;
}

/** The parent facts of one slot. */
export interface InterviewSlotParent {
  /** The candidacy the slot hangs off — the selection record the first proposal opened. */
  candidacyId: string;
  /** The seat's job; null on an agreement seat. */
  jobId: string | null;
  /** The seat's agreed terms; null on a job seat. */
  agreementId: string | null;
  personId: string;
}

/**
 * Resolve a slot's parent for a caller that holds only the slot id: the
 * candidacy the employer's first proposal on the mutual pair opened, whose job and person are the
 * pair's. The viewer decides the population: a STAFF viewer sees only its own
 * organization's slots — its callers read the slot's record as the acting
 * staff member next; the CANDIDATE viewer sees a slot proposed by ANY
 * employer, because the person answering it belongs to none (ADR-0070).
 * Returns the {@link InterviewSlotParent}, or `null` for a nonexistent,
 * invisible, or garbage slot id — one indistinguishable answer, no existence
 * oracle.
 */
export async function getInterviewSlotParent(
  db: AnyDb,
  viewer: PersonRecordViewer,
  slotId: string,
): Promise<InterviewSlotParent | null> {
  if (!UUID_PATTERN.test(slotId)) return null;
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({
        candidacyId: candidacies.id,
        jobId: requisitions.jobId,
        agreementId: requisitions.agreementId,
        personId: candidacies.personId,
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
      .where(
        and(
          eq(interviewSlots.id, slotId),
          personRecordOrganizationCondition(viewer, interviewSlots.organizationId),
        ),
      )
      .limit(1);
    if (row === undefined) return null;
    return {
      candidacyId: row.candidacyId,
      jobId: row.jobId,
      agreementId: row.agreementId,
      personId: row.personId,
    };
  });
}

/**
 * The mutually-confirmed facts an ICS surface may distribute for one slot: the slot row plus
 * its candidacy's counterpart display facts — the
 * job title + organization name (the candidate-facing name pair) and the
 * candidate's display name (the staff-facing name; same-organization persons
 * denorm, no disclosure gate — the `listCandidaciesForJob` pattern). The
 * candidacy room key rides along so callers can build the room link.
 * Read-only; nothing from `availability_slots`, no email addresses, no free
 * text.
 *
 * Two disjoint scopes, one per viewer kind (the caller picks exactly one):
 * an organization scope (`DisclosureContext` — staff, whose session acts
 * within the slot's own organization; the candidate's name passes the
 * consent fold) and a person scope (the candidate's self-read — ownership
 * anchors on the candidacy's person IN the query, NOT on any ambient
 * organization: a candidate session's `organizationId` resolves to the org
 * of the person's latest conversation, which need not be the slot's org, so
 * an org-scoped read would 404 a legitimate multi-org candidate). The
 * notifications worker reads as its RECIPIENT through the person scope: a
 * slot id alone is not a viewer, and a read with no owner would hand the
 * raw name to whoever the delivery row addresses.
 *
 * Nonexistent, out-of-scope (cross-organization / other-person), and garbage
 * slot ids are one indistinguishable `null` (no existence oracle). Status is
 * NOT filtered here — each surface owns its own eligibility rule (the web
 * route serves `confirmed` only; the mail leg branches on its dedupe-key
 * status).
 */
export type InterviewSlotCalendarScope = DisclosureContext | { personId: string };
export interface InterviewSlotCalendarFacts {
  slot: InterviewSlot;
  /** The seat's job; null on an agreement seat (ADR-0229). */
  jobId: string | null;
  /** The job's title; null on an agreement seat — the surface says "agreed terms" instead. */
  jobTitle: string | null;
  /** The seat's agreed terms; null on a job seat. */
  agreementId: string | null;
  /** The agreement's chat — the agreement seat's room key; null on a job seat. */
  threadId: string | null;
  organizationName: string;
  /** The candidate (`persons.id`) — the person the person scope anchors on. */
  candidatePersonId: string;
  candidateName: string;
  /** The candidacy room key. */
  candidacyId: string;
  /**
   * The employer's day-of contact as the candidate should see it — the slot's
   * stated contact, else the posting's (ADR-0217); null when neither states
   * one. An agreement seat has no posting, so only the slot's own counts.
   * The ONE material for the mail and the calendar file.
   */
  dayOfContact: JobContact | null;
}

export async function getInterviewSlotCalendarFacts(
  db: AnyDb,
  scope: InterviewSlotCalendarScope,
  slotId: string,
): Promise<InterviewSlotCalendarFacts | null> {
  if (!UUID_PATTERN.test(slotId)) return null;
  const organizationId = "organizationId" in scope ? scope.organizationId : null;
  const personId = "personId" in scope ? scope.personId : null;
  return await withTransaction(db, async (tx) => {
    const [slot] = await tx
      .select()
      .from(interviewSlots)
      .where(
        and(
          eq(interviewSlots.id, slotId),
          organizationId === null ? undefined : eq(interviewSlots.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (slot === undefined) return null;
    // The consent fold (ADR-0200) on the organization scope only: the person
    // scope is the candidate's self-read, and the query's ownership predicate
    // is what earns it the unfolded name.
    const foldCalendarName = async (
      tx2: Transaction,
      row: { candidatePersonId: string; candidateName: string },
    ): Promise<string> => {
      if (organizationId === null) return row.candidateName;
      const identities = await resolveCandidateIdentitiesByPersonIds(tx2, { organizationId }, [
        row.candidatePersonId,
      ]);
      return candidateDisplayName(
        identities.get(row.candidatePersonId),
        row.candidatePersonId,
        row.candidateName,
      );
    };
    const [row] = await tx
      .select({
        jobId: requisitions.jobId,
        agreementId: requisitions.agreementId,
        threadId: agreements.threadId,
        jobTitle: jobs.title,
        organizationName: organizations.name,
        candidatePersonId: persons.id,
        candidateName: persons.name,
        posting: jobs.posting,
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      // The seat's job or its agreed terms — one of the two is there.
      .leftJoin(jobs, eq(jobs.id, requisitions.jobId))
      .leftJoin(agreements, eq(agreements.id, requisitions.agreementId))
      .innerJoin(organizations, eq(organizations.id, candidacies.organizationId))
      .innerJoin(persons, eq(persons.id, candidacies.personId))
      .where(
        and(
          eq(candidacies.id, slot.candidacyId),
          // The candidacy must sit in the slot's own organization
          // (row-integrity guard, both scopes)…
          eq(candidacies.organizationId, slot.organizationId),
          // …and under the person scope, belong to the viewer — the
          // ownership predicate lives IN the query, not in caller code.
          personId === null ? undefined : eq(candidacies.personId, personId),
        ),
      )
      .limit(1);
    if (row === undefined) return null;
    const { posting, ...facts } = row;
    return {
      slot,
      ...facts,
      candidateName: await foldCalendarName(tx, row),
      candidacyId: slot.candidacyId,
      dayOfContact: resolveInterviewDayOfContact(slot.contact, posting),
    };
  });
}

/**
 * One entry of the person's own calendar window — scheduling facts plus the
 * seat's two doors (the person's OWN seat: the job the record sits on, or
 * null on the agreed terms, and the pair's chat), deliberately org-free.
 */
export interface PersonInterviewSlotWindowEntry {
  id: string;
  startsAt: Date;
  /** Null = open-ended (rendered as a point at `startsAt`). */
  endsAt: Date | null;
  status: "proposed" | "confirmed";
  /** The seat's job (the engagement page's key); null on the agreed terms. */
  jobId: string | null;
  /** The pair's chat the person takes part in; null when none opened. */
  threadId: string | null;
}

/**
 * The person's OWN interview slots overlapping `[from, to)` — the
 * availability calendar's display-only read. ONE ownership
 * predicate, `candidacies.person_id = personId` through the slot's candidacy
 * (the `respondToInterviewSlot` twin);
 * only live scheduling states (`proposed`, `confirmed`) return, and the
 * projection is the minimal disclosure `{id, startsAt, endsAt, status}` plus
 * the seat's two doors (`jobId`, `threadId` — D-139: the calendar's popover
 * opens the room with the company and never carries a hand), the person's
 * own facts, never the organization's (`getInterviewSlotCalendarFacts`
 * exists for detail reads). The chat resolves the way the engagement read
 * does: the person's candidate-role thread whose topic history names the
 * seat's job, else the agreed terms' own thread. An open-ended slot
 * (`ends_at` NULL) counts as a point at its start. A garbage or unknown
 * personId lists empty — a read needs no existence oracle.
 */
export async function listInterviewSlotsForPerson(
  db: AnyDb,
  input: { personId: string; from: Date; to: Date },
): Promise<PersonInterviewSlotWindowEntry[]> {
  if (!UUID_PATTERN.test(input.personId)) return [];
  const rows = await withTransaction(db, (tx) =>
    tx
      .select({
        id: interviewSlots.id,
        startsAt: interviewSlots.startsAt,
        endsAt: interviewSlots.endsAt,
        status: interviewSlots.status,
        jobId: requisitions.jobId,
        threadId: sql<string | null>`COALESCE((
          SELECT ${threads.id}
          FROM ${threads}
          JOIN ${threadParticipants}
            ON ${threadParticipants.threadId} = ${threads.id}
            AND ${threadParticipants.personId} = ${candidacies.personId}
            AND ${threadParticipants.role} = 'candidate'
          WHERE EXISTS (
            SELECT 1 FROM ${threadTopics}
            WHERE ${threadTopics.threadId} = ${threads.id}
              AND ${threadTopics.kind} = 'job'
              AND ${threadTopics.ref} = ${requisitions.jobId}
          )
          ORDER BY ${threads.createdAt} DESC, ${threads.id} DESC
          LIMIT 1
        ), ${agreements.threadId})`,
      })
      .from(interviewSlots)
      .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .leftJoin(agreements, eq(agreements.id, requisitions.agreementId))
      .where(
        and(
          eq(candidacies.personId, input.personId),
          inArray(interviewSlots.status, ["proposed", "confirmed"]),
          lt(interviewSlots.startsAt, input.to),
          or(
            gt(interviewSlots.endsAt, input.from),
            and(isNull(interviewSlots.endsAt), gte(interviewSlots.startsAt, input.from)),
          ),
        ),
      )
      .orderBy(interviewSlots.startsAt, interviewSlots.id),
  );
  return rows.map((row) => ({
    id: row.id,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    status: row.status === "confirmed" ? ("confirmed" as const) : ("proposed" as const),
    jobId: row.jobId,
    threadId: row.threadId,
  }));
}

/** One confirmed interview on an interviewer's calendar — the org calendar's own/team read. */
export interface ConfirmedInterviewerSlotEntry {
  /** The interviewer this row serves (a slot with N matching interviewers yields N rows). */
  personId: string;
  id: string;
  startsAt: Date;
  /** Null = open-ended (rendered as a point at `startsAt`). */
  endsAt: Date | null;
  /** The seat's job title; null on an agreement seat — the calendar says "agreed terms". */
  jobTitle: string | null;
  candidateName: string;
}

/**
 * CONFIRMED interview slots overlapping `[from, to)` whose job assigns one of
 * `personIds` as interviewer (`job_staff_assignments.role = 'interviewer'`) —
 * the `/org/calendar` display read. Availability itself is never
 * disclosed here: the projection carries only confirmed interviews (business
 * facts — job title and candidate name), the exact opposite boundary of the
 * person's private slots (E18). The slot resolves to its job through its
 * candidacy → requisition, and the
 * staff visibility predicate composes CHOKE-INTERNALLY (ADR-0149): an
 * `assignee_only` job's interviews vanish for a viewer who is not one of its
 * assignees, no caller opt-out. Proposed and cancelled slots never return.
 * An open-ended slot (`ends_at` NULL) counts as a point at its start.
 * Garbage `personIds` are dropped (an empty remainder lists empty — no
 * existence oracle).
 *
 * An AGREEMENT seat's confirmed slot (ADR-0229) has no assignment rows: it
 * lands on the calendar of every requested person in the seat's staff set —
 * `seatStaffAddressees`' `interviewer` ∪ `owner` (the recorder, the chat's
 * assignee, the owners and interviewers of the job the chat was on when the
 * terms were agreed) — with `jobTitle: null`. The row is listed only for a
 * viewer the seat exists for (`readAgreementSeatAs`): one whose page of the
 * agreement's chat holds the terms and their answer, or one on the seat's
 * staff — whose own interview stays on their calendar whether or not they
 * can read the chat.
 */
export async function listConfirmedInterviewSlotsForInterviewers(
  db: AnyDb,
  context: DisclosureContext,
  input: {
    personIds: string[];
    from: Date;
    to: Date;
    /** The staff viewer the visibility predicate serves (`null` = unbound caller). */
    viewer: { personId: string | null };
  },
): Promise<ConfirmedInterviewerSlotEntry[]> {
  const personIds = input.personIds.filter((id) => UUID_PATTERN.test(id));
  if (personIds.length === 0) return [];
  return await withTransaction(db, async (tx) => {
    const assignmentRows = await tx
      .select({
        personId: jobStaffAssignments.personId,
        id: interviewSlots.id,
        startsAt: interviewSlots.startsAt,
        endsAt: interviewSlots.endsAt,
        jobTitle: jobs.title,
        candidateName: persons.name,
        candidatePersonId: persons.id,
      })
      .from(interviewSlots)
      .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .innerJoin(jobs, eq(jobs.id, requisitions.jobId))
      .innerJoin(persons, eq(persons.id, candidacies.personId))
      .innerJoin(
        jobStaffAssignments,
        and(
          eq(jobStaffAssignments.jobId, jobs.id),
          eq(jobStaffAssignments.organizationId, jobs.organizationId),
          eq(jobStaffAssignments.role, "interviewer"),
          inArray(jobStaffAssignments.personId, personIds),
        ),
      )
      .where(
        and(
          eq(interviewSlots.organizationId, context.organizationId),
          eq(interviewSlots.status, "confirmed"),
          lt(interviewSlots.startsAt, input.to),
          or(
            gt(interviewSlots.endsAt, input.from),
            and(isNull(interviewSlots.endsAt), gte(interviewSlots.startsAt, input.from)),
          ),
          jobStaffVisibilitySql(input.viewer),
        ),
      )
      .orderBy(interviewSlots.startsAt, interviewSlots.id, jobStaffAssignments.personId);
    // The agreement-seat arm: the seat's staff set replaces the assignment
    // join, resolved per slot (the window is a calendar's, not a scan's).
    const agreementRows = await tx
      .select({
        id: interviewSlots.id,
        startsAt: interviewSlots.startsAt,
        endsAt: interviewSlots.endsAt,
        candidateName: persons.name,
        candidatePersonId: persons.id,
        agreementId: agreements.id,
        threadId: agreements.threadId,
        recordedByPersonId: agreements.recordedByPersonId,
      })
      .from(interviewSlots)
      .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .innerJoin(agreements, eq(agreements.id, requisitions.agreementId))
      .innerJoin(persons, eq(persons.id, candidacies.personId))
      .where(
        and(
          eq(interviewSlots.organizationId, context.organizationId),
          eq(interviewSlots.status, "confirmed"),
          lt(interviewSlots.startsAt, input.to),
          or(
            gt(interviewSlots.endsAt, input.from),
            and(isNull(interviewSlots.endsAt), gte(interviewSlots.startsAt, input.from)),
          ),
        ),
      )
      .orderBy(interviewSlots.startsAt, interviewSlots.id);
    const requested = new Set(personIds);
    const agreementEntries: (Omit<ConfirmedInterviewerSlotEntry, "jobTitle"> & {
      jobTitle: null;
      candidatePersonId: string;
    })[] = [];
    for (const row of agreementRows) {
      const seat = await readAgreementSeatAs(
        tx,
        context.organizationId,
        row.agreementId,
        input.viewer,
      );
      if (!seat.visible) continue;
      const record = { ...row, id: row.agreementId };
      const staff = [
        ...(await agreementStaffAddressees(tx, context.organizationId, record, "interviewer")),
        ...(await agreementStaffAddressees(tx, context.organizationId, record, "owner")),
      ];
      const attending = [...new Set(staff.map((member) => member.personId))]
        .filter((personId) => requested.has(personId))
        .sort();
      for (const personId of attending) {
        agreementEntries.push({
          personId,
          id: row.id,
          startsAt: row.startsAt,
          endsAt: row.endsAt,
          jobTitle: null,
          candidateName: row.candidateName,
          candidatePersonId: row.candidatePersonId,
        });
      }
    }
    const merged = [...assignmentRows, ...agreementEntries].sort(
      (a, b) =>
        a.startsAt.getTime() - b.startsAt.getTime() ||
        a.id.localeCompare(b.id) ||
        a.personId.localeCompare(b.personId),
    );
    // The consent fold (ADR-0200): the org calendar names the candidate only
    // under an active full grant; the handle otherwise.
    const identities = await resolveCandidateIdentitiesByPersonIds(
      tx,
      context,
      merged.map((row) => row.candidatePersonId),
    );
    return merged.map(({ candidatePersonId, ...row }) => ({
      ...row,
      candidateName: candidateDisplayName(
        identities.get(candidatePersonId),
        candidatePersonId,
        row.candidateName,
      ),
    }));
  });
}

/**
 * The conversation room's propose choke point — the entrance of the selection
 * record (product canon §3 on mutual interest, chat and scheduling, ADR-0089):
 * the employer's FIRST interview-slot proposal on a mutual pair opens the
 * pair's candidacy at `applied`, and every slot hangs off that candidacy. In
 * one transaction:
 *
 * - Resolves the pair as a conversation engagement — the pair's one OPEN
 *   chat with the person as `candidate` participant and the topic (the job,
 *   or the agreed terms — ADR-0229) among the chat's topics, current or
 *   earlier; anything else is one {@link ConversationEngagementNotFoundError}.
 * - On a JOB topic, requires the pair to currently fold MUTUAL through the
 *   canonical `resolveInterestState` ({@link InterestPairNotMutualError};
 *   the fold is never re-implemented in SQL — ADR-0084). On an AGREEMENT
 *   topic the fold is not read: the topic row exists only through the
 *   person's `proceed` answer, which IS the mutual (ADR-0229 1.), and the
 *   seat core re-reads the record's organization, person and answer.
 * - Refuses a reversed interval ({@link InterviewSlotDateOrderError}) and a
 *   start at or before now ({@link InterviewSlotInPastError}).
 * - Refuses when the pair's LATEST record is one the candidate WITHDREW and
 *   no `person_to_job` `interested` event postdates the withdrawal
 *   ({@link InterestPairNotMutualError} `withdrawn`): the canon restores a
 *   withdrawn pair only through the candidate's renewed interest (§2 on mutual interest,
 *   §8), never through the employer's proposal
 *   alone. After the employer's own pass (`declined`) or a hire
 *   (`converted`) the proposal is the new proposal that reopens. An
 *   agreement is answered once, so a record the candidate WITHDREW on an
 *   agreement seat never reopens on that seat: the way back is a new
 *   record and a new proceed (a new row, a new seat).
 * - Ensures the pair's candidacy through the shared `ensureCandidacyCore`:
 *   the pair's ACTIVE candidacy when one stands (a second proposal adds a
 *   slot to the same record), else a new `applied` candidacy — after a
 *   TERMINAL one too (the
 *   machine's regression is a terminal plus a new candidacy). A seat that is
 *   not `open` refuses `not_accepting` ({@link CandidacyRefusedError}) with
 *   zero writes. The core writes no `interests` row (the pair is already
 *   mutual) and files no material ask.
 * - Inserts the `proposed` slot with `candidacy_id` set, records the
 *   `scheduling` milestone reach, and wakes the candidate's agent atomically
 *   with the insert.
 *
 * Post-commit, notifies the candidate best-effort
 * (`interview_schedule_updated`, subject = the candidacy ref).
 */
export async function proposeConversationInterviewSlot(
  db: AnyDb,
  context: DisclosureContext,
  input: ProposeConversationInterviewSlotInput,
): Promise<InterviewSlot> {
  assertProposableInterval(input);
  const contact = slotContactOf(input.contact);
  const { topic } = input;
  const topicRef = topic.kind === "job" ? topic.jobId : topic.agreementId;
  const slot = await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(topicRef) || !UUID_PATTERN.test(input.personId)) {
      throw new ConversationEngagementNotFoundError();
    }
    // The conversation-engagement probe: the person, the pair's one OPEN chat
    // (a room the sharing-end clock closed is a read-only record on both
    // realms — the engagement it scheduled into is over) and the
    // topic among the chat's topics, current or earlier (a slot hangs off the
    // topic's own seat, so an earlier topic's interview can still be set up).
    // A miss anywhere is the same one refusal.
    const [engagement] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    const room =
      engagement === undefined
        ? undefined
        : await findOpenThreadForPair(tx, {
            organizationId: context.organizationId,
            personId: input.personId,
          });
    const [topicRow] =
      room === undefined
        ? []
        : await tx
            .select({ id: threadTopics.id })
            .from(threadTopics)
            .where(
              and(
                eq(threadTopics.threadId, room.id),
                eq(threadTopics.kind, topic.kind),
                eq(threadTopics.ref, topicRef),
              ),
            )
            .limit(1);
    if (engagement === undefined || topicRow === undefined) {
      throw new ConversationEngagementNotFoundError();
    }
    let pairRows: Interest[] = [];
    if (topic.kind === "job") {
      pairRows = await tx
        .select()
        .from(interests)
        .where(
          and(
            eq(interests.organizationId, context.organizationId),
            eq(interests.personToken, engagement.subjectToken),
            eq(interests.jobId, topic.jobId),
          ),
        );
      if (!resolveInterestState(pairRows.map(toInterestEvent)).mutual) {
        throw new InterestPairNotMutualError();
      }
    }
    // The seat row first, when it exists: `endSelection` takes the
    // seat and then the record too, so the two never wait for each other. The
    // lock is the opening core's. A hire takes no lock on the seat.
    const seatCondition =
      topic.kind === "job"
        ? eq(requisitions.jobId, topic.jobId)
        : eq(requisitions.agreementId, topic.agreementId);
    await tx
      .select({ id: requisitions.id })
      .from(requisitions)
      .where(and(eq(requisitions.organizationId, context.organizationId), seatCondition))
      .for("no key update");
    // The canon's restoration rule (§2, §8): a candidacy's withdrawal writes
    // no `interests` row, so the fold stays mutual — the record the
    // candidate withdrew reopens only once the candidate renews their
    // interest after it. The employer's pass or a hire needs no renewal: the
    // proposal itself is the new proposal.
    // Locked: a withdrawal committing between this read and the core would
    // otherwise let the core open a fresh record past the rule (the
    // withdrawal of a record locks the candidacy row, not the seat).
    const [latest] = await tx
      .select({ state: candidacies.state, stateChangedAt: candidacies.stateChangedAt })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(
        and(
          eq(candidacies.organizationId, context.organizationId),
          eq(candidacies.personId, input.personId),
          seatCondition,
        ),
      )
      .orderBy(desc(candidacies.stateChangedAt), desc(candidacies.id))
      .limit(1)
      .for("update", { of: candidacies });
    const refuseWithdrawnSeat = (
      record: { state: CandidacyState; stateChangedAt: Date } | undefined,
    ) => {
      if (record?.state !== "withdrawn") return;
      // No renewal exists on an agreement seat: the answer was given once.
      if (topic.kind === "agreement") throw new InterestPairNotMutualError("withdrawn");
      if (!interestRenewedAfter(pairRows, record.stateChangedAt)) {
        throw new InterestPairNotMutualError("withdrawn");
      }
    };
    refuseWithdrawnSeat(latest);
    // The first proposal on the mutual pair opens the selection record; a
    // later one lands on the same active candidacy (the seat lock inside the
    // core orders two concurrent firsts).
    const { candidacy, opened } = await ensureCandidacyCore(tx, context, {
      personId: input.personId,
      seat: topic,
      occurredAt: new Date(),
    });
    if (opened && latest === undefined) {
      // The reads above found no seat to lock and no record, so a withdrawal
      // that created the seat with its first record and ended it at once
      // (`endSelection`) could commit before the core's seat lock.
      // Read again under that lock: the refusal rolls the record the core
      // just opened back with everything else.
      const [earlier] = await tx
        .select({ state: candidacies.state, stateChangedAt: candidacies.stateChangedAt })
        .from(candidacies)
        .where(
          and(
            eq(candidacies.organizationId, context.organizationId),
            eq(candidacies.requisitionId, candidacy.requisitionId),
            eq(candidacies.personId, input.personId),
            ne(candidacies.id, candidacy.id),
          ),
        )
        .orderBy(desc(candidacies.stateChangedAt), desc(candidacies.id))
        .limit(1);
      refuseWithdrawnSeat(earlier);
    }
    const [inserted] = await tx
      .insert(interviewSlots)
      .values({
        organizationId: context.organizationId,
        candidacyId: candidacy.id,
        startsAt: input.startsAt,
        endsAt: input.endsAt ?? null,
        contact,
      })
      .returning();
    if (inserted === undefined) {
      throw new Error("interview slot insert returned no row");
    }
    // The proposal is the scheduling milestone (ADR-0159) — the same
    // recording seam the pipeline's propose feeds. An agreement seat names
    // no job: the seam's declared-materials arm has nothing to evaluate.
    // The OPENING names its job to the seam (`rejudgeAlongsideJobIds`) so
    // the seam takes it with the pair's universe in the shared key order —
    // the job is in that universe anyway through the candidacy the core
    // just inserted, but the order must not rest on the seam reading it.
    await recordMaterialAutoOpens(tx, context, {
      personId: input.personId,
      seat: topic,
      reachedMilestone: "scheduling",
      trigger: "scheduling",
      ...(opened && topic.kind === "job" && { rejudgeAlongsideJobIds: [topic.jobId] }),
    });
    // Acquire consent locks before updating the queue. A simultaneous grant takes the
    // same lock before the same job row, so reversing that order here can deadlock.

    // Same counterpart event as the candidacy lane: the proposal awaits the
    // candidate's answer, so their agent wakes atomically with the insert.
    await enqueueJobInTx(
      tx,
      PERSON_CYCLE_TASK,
      { personId: input.personId },
      { jobKey: personCycleJobKey(input.personId) },
    );
    // An active candidacy is the first half of the fit-scan pair universe: the OPENING re-judges
    // the job's fit reports atomically with
    // the record, so the report stands by the time staff open it. A reuse
    // (`opened: false`) moved no record; an agreement seat names no job, and
    // a fit report is the job's — nothing to re-judge. Folded per job by
    // jobKey — the seam took this key above when its identity arm wrote, so
    // this is a DO UPDATE on a row already held; the core's refusal throws,
    // so nothing is enqueued on it.
    if (opened && topic.kind === "job") {
      await enqueueJobInTx(
        tx,
        JOB_FIT_REJUDGE_TASK,
        { organizationId: context.organizationId, jobId: topic.jobId },
        { maxAttempts: JOB_FIT_REJUDGE_MAX_ATTEMPTS, jobKey: jobFitRejudgeJobKey(topic.jobId) },
      );
    }
    return inserted;
  });
  await publishNotificationsBestEffort("proposeConversationInterviewSlot", () =>
    publishSlotEvent(db, context, slot),
  );
  return slot;
}

/** The parent-scoped slot filter — the candidacy the slot belongs to (NOT NULL by the column). */
/**
 * The stated acting staff person must exist before a record column names
 * them, so the actor refusal stays typed and zero-write
 * ({@link InterviewSlotActorNotFoundError}) — shared by the confirm, cancel
 * and repropose stamps.
 */
async function requireActorPerson(tx: Transaction, actorPersonId: string): Promise<void> {
  if (!UUID_PATTERN.test(actorPersonId)) {
    throw new InterviewSlotActorNotFoundError();
  }
  const [actor] = await tx
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.id, actorPersonId))
    .limit(1);
  if (actor === undefined) {
    throw new InterviewSlotActorNotFoundError();
  }
}

/** Load a slot in the caller's organization `FOR UPDATE`, or refuse without an existence oracle. */
async function lockSlot(
  tx: Transaction,
  context: DisclosureContext,
  slotId: string,
): Promise<InterviewSlot> {
  if (!UUID_PATTERN.test(slotId)) throw new InterviewSlotNotFoundError();
  const [slot] = await tx
    .select()
    .from(interviewSlots)
    .where(
      and(eq(interviewSlots.id, slotId), eq(interviewSlots.organizationId, context.organizationId)),
    )
    .limit(1)
    .for("update");
  if (slot === undefined) throw new InterviewSlotNotFoundError();
  return slot;
}

/**
 * Confirm a proposed slot: `proposed → confirmed`. Refuses an invisible slot, a non-`proposed` status ({@link
 * InvalidInterviewSlotTransitionError}), a candidate-declined slot ({@link InterviewSlotDeclinedError}, the
 * minimal mutuality gate: the one explicit human "no" the employer cannot silently override; `null` and
 * `accepted` confirm as before), and an existing UNDECIDED (employer-verdict-less) confirmed slot on the same
 * CANDIDACY ({@link ConfirmedSlotConflictError} naming it; the per-candidacy partial unique
 * `interview_slots_confirmed_unique` is the backstop under
 * concurrency: the loser gets the same typed conflict). Recording the previous interview's employer verdict —
 * passed via the verdict verbs or the offered/accepted transition stamp — is what releases the next confirm
 * (ADR-0122): other selections block only overlapping times for the candidate or attending staff. The candidacy's FIRST confirm also appends its
 * `interview_confirmations` capture row in the same transaction — the billing unit, one per candidacy
 * lifetime (product canon §3 step 8 on billing at confirmation): a re-confirm after cancel appends nothing; capture only,
 * never a refusal. Post-commit, notifies the candidate best-effort, and — when a NEW ledger row was
 * appended on a JOB seat — announces the confirmation to the edition's after-commit hooks
 * ({@link announcePairMilestone}, `interview_confirmed` on the job): the consumption a loaded module
 * reacts to. An absorbed re-confirm and an agreement seat's confirm announce nothing.
 *
 * Optional `actorPersonId` records who confirmed in `confirmed_by_person_id` for the decision log read — the
 * web confirm action passes the session person; MCP `confirm_interview_slot` passes nothing (a credential is
 * not always a person), leaving NULL, which the record surface never renders. A stated actor that is not a
 * person of this organization refuses typed ({@link InterviewSlotActorNotFoundError}) with zero writes.
 */
export async function confirmInterviewSlot(
  db: OuterDb,
  context: DisclosureContext,
  input: { slotId: string; actorPersonId?: string },
): Promise<InterviewSlot> {
  const { updated, consumed } = await confirmInterviewSlotTx(db, context, input);
  await publishNotificationsBestEffort("confirmInterviewSlot", () =>
    publishSlotEvent(db, context, updated),
  );
  if (consumed !== null) {
    await announcePairMilestone("confirmInterviewSlot", {
      organizationId: context.organizationId,
      jobId: consumed,
      event: "interview_confirmed",
    });
  }
  return updated;
}

/**
 * The package-private transactional core of {@link confirmInterviewSlot} — commits before the post-commit notify.
 * `consumed` is the job whose NEW confirmation row this commit appended (the consumption the
 * announcement names), `null` for an absorbed re-confirm or an agreement seat.
 */
export async function confirmInterviewSlotTx(
  db: AnyDb,
  context: DisclosureContext,
  input: { slotId: string; actorPersonId?: string },
): Promise<{ updated: InterviewSlot; consumed: string | null }> {
  try {
    return await withTransaction(db, async (tx) => {
      const slot = await lockSlot(tx, context, input.slotId);
      if (!canTransitionInterviewSlot(slot.status, "confirmed")) {
        throw new InvalidInterviewSlotTransitionError(slot.status, "confirmed");
      }
      if (slot.candidateResponse === "declined") {
        throw new InterviewSlotDeclinedError();
      }
      if (input.actorPersonId !== undefined) {
        await requireActorPerson(tx, input.actorPersonId);
      }
      const facts = await slotParentFacts(tx, context, slot);
      const personIds = await attendingStaff(tx, context.organizationId, facts.seat);
      await lockInterviewParticipants(tx, [facts.personId, ...personIds]);
      // An UNDECIDED confirmed slot blocks the next confirm — the result
      // recording is the release gate (ADR-0122).
      const [confirmed] = await tx
        .select({ id: interviewSlots.id })
        .from(interviewSlots)
        .where(
          and(
            eq(interviewSlots.organizationId, context.organizationId),
            eq(interviewSlots.candidacyId, slot.candidacyId),
            eq(interviewSlots.status, "confirmed"),
            isNull(interviewSlots.employerVerdict),
          ),
        )
        .limit(1);
      if (confirmed !== undefined) {
        throw new ConfirmedSlotConflictError(confirmed.id);
      }
      const busy = await confirmedTimes(tx, facts.personId, slot, { ...context, personIds });
      if (busy.length > 0) throw new ConfirmedSlotConflictError();
      // `confirmed_at` is the immutable decided_at key; `updated_at` may move again.
      const now = new Date();
      const [updated] = await tx
        .update(interviewSlots)
        .set({
          status: "confirmed",
          updatedAt: now,
          confirmedAt: now,
          ...(input.actorPersonId !== undefined && { confirmedByPersonId: input.actorPersonId }),
        })
        .where(eq(interviewSlots.id, slot.id))
        .returning();
      if (updated === undefined) {
        throw new Error("interview slot confirm updated no row");
      }
      // The confirmation is the moment the day-of contact matters (D-042): the platform's own
      // contact asks are filed here, one
      // per channel the ledger does not already hold toward the
      // organization — once per pair × job × channel, in the SAME
      // transaction. The confirm itself opens nothing (no milestone reach);
      // the asks are the person's explicit door. The ask's ledger is
      // job-keyed, so an agreement seat files none (ADR-0229; the slot's own
      // contact is the only day-of contact there).
      if (facts.seat.kind === "job") {
        await fileInterviewContactRequests(tx, context, {
          personId: facts.personId,
          jobId: facts.seat.jobId,
        });
      }
      // Append the erasure-surviving confirmation capture in the SAME
      // transaction, so the ledger can never diverge from the product fact.
      // The candidacy-lifetime UNIQUE absorbs a later re-confirm (cancel →
      // new slot) — pure capture, never a gate: nothing here refuses.
      const appended = await tx
        .insert(interviewConfirmations)
        .values({
          organizationId: context.organizationId,
          provenance: "provided",
          occurredAt: now,
          jobId: seatJobId(facts.seat),
          agreementId: facts.seat.kind === "agreement" ? facts.seat.agreementId : null,
          candidacyRef: updated.candidacyId,
        })
        .onConflictDoNothing({
          target: [interviewConfirmations.organizationId, interviewConfirmations.candidacyRef],
        })
        .returning({ id: interviewConfirmations.id });
      // A NEW ledger row is a consumption, announced by the outer function
      // AFTER this commit. An absorbed re-confirm consumed nothing; an
      // agreement seat's row counts toward the organization's month and
      // names no job, so neither is announced.
      const consumed = appended.length > 0 && facts.seat.kind === "job" ? facts.seat.jobId : null;
      return { updated, consumed };
    });
  } catch (error) {
    if (isUniqueViolation(error, "interview_slots_confirmed_unique")) {
      throw new ConfirmedSlotConflictError();
    }
    throw error;
  }
}

/**
 * Refuse invisible or cancelled slots. Once a confirmed interview starts it cannot be
 * cancelled. For an earlier cancellation, record the time and any known actor and
 * withdraw unanswered contact requests in the same transaction. A proposal withdrawal
 * must leave cancellation metadata empty so the decision log can distinguish the two
 * events. Notify after commit.
 */
export async function cancelInterviewSlot(
  db: AnyDb,
  context: DisclosureContext,
  input: { slotId: string; actorPersonId?: string },
): Promise<InterviewSlot> {
  const updated = await withTransaction(db, async (tx) => {
    const slot = await lockSlot(tx, context, input.slotId);
    if (!canTransitionInterviewSlot(slot.status, "cancelled")) {
      throw new InvalidInterviewSlotTransitionError(slot.status, "cancelled");
    }
    if (isInterviewStarted(slot)) {
      throw new InterviewStartedError();
    }
    const now = new Date();
    const confirmedInterview = slot.confirmedAt !== null;
    if (confirmedInterview && input.actorPersonId !== undefined) {
      await requireActorPerson(tx, input.actorPersonId);
    }
    const [cancelled] = await tx
      .update(interviewSlots)
      .set({
        status: "cancelled",
        updatedAt: now,
        ...(confirmedInterview && {
          cancelledAt: now,
          cancelledBy: "employer" as const,
          cancelledByPersonId: input.actorPersonId ?? null,
        }),
      })
      .where(eq(interviewSlots.id, slot.id))
      .returning();
    if (cancelled === undefined) {
      throw new Error("interview slot cancel updated no row");
    }
    if (confirmedInterview) {
      const facts = await slotParentFacts(tx, context, cancelled);
      if (facts.seat.kind === "job") {
        await withdrawOpenInterviewContactRequests(tx, context, {
          personId: facts.personId,
          jobId: facts.seat.jobId,
        });
      }
    }
    return cancelled;
  });
  await publishNotificationsBestEffort("cancelInterviewSlot", () =>
    publishSlotEvent(db, context, updated),
  );
  return updated;
}

export interface ReproposeInterviewSlotsInput {
  candidacyId: string;
  /** The deciding staff person (`persons.id` — the session person, never a form value). */
  actorPersonId: string;
}

/**
 * Reschedule as a recorded decision: cancel every `proposed` slot of the candidacy, responded or not,
 * in one transaction, stamping the shared single `cancelled_at` instant and the actor's
 * `cancelled_by_person_id` (the `confirmInterviewSlot` actor mirror). That stamp pair puts the reschedule on the
 * decision-log surface (`listEmployerDecidedRecordsPage`'s `reproposed` leg, which also requires
 * `confirmed_at IS NULL` — a confirmed interview's cancellation carries the same stamps and is the log's
 * `cancelled` leg instead). Confirmed slots are never touched (`proposed → cancelled`
 * only — the slot machine's edge, enforced structurally by the status predicate).
 *
 * Typed refusals, all zero-write, no existence oracle:
 * - invisible candidacy (nonexistent / cross-organization / garbage) — one {@link CandidacyRefusedError}
 *   `candidacy_not_found`;
 * - terminal candidacy — {@link CandidacyNotActiveError};
 * - actor not a person of this organization — {@link InterviewSlotActorNotFoundError};
 * - zero `proposed` slots — {@link NoProposedSlotsError}.
 *
 * Post-commit, publishes `interview_schedule_updated` best-effort per cancelled slot (dedupe
 * `<slotId>:cancelled` — re-issue idempotent; the candidate is the recipient, so the reschedule reaches the
 * counterpart).
 */
export async function reproposeInterviewSlots(
  db: AnyDb,
  context: DisclosureContext,
  input: ReproposeInterviewSlotsInput,
): Promise<InterviewSlot[]> {
  const cancelled = await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(input.candidacyId)) {
      throw new CandidacyRefusedError(
        "candidacy_not_found",
        "no such candidacy in this organization",
      );
    }
    const [candidacy] = await tx
      .select({ id: candidacies.id, state: candidacies.state })
      .from(candidacies)
      .where(
        and(
          eq(candidacies.id, input.candidacyId),
          eq(candidacies.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (candidacy === undefined) {
      throw new CandidacyRefusedError(
        "candidacy_not_found",
        "no such candidacy in this organization",
      );
    }
    if ((TERMINAL_CANDIDACY_STATES as readonly CandidacyState[]).includes(candidacy.state)) {
      throw new CandidacyNotActiveError(candidacy.state);
    }
    await requireActorPerson(tx, input.actorPersonId);
    // One shared instant across the batch is the decision log group key: one repropose action becomes one
    // record with decided_at = cancelled_at. The side rides along for the snapshot's sake; the log tells a
    // reproposal from a confirmed interview's cancellation by `confirmed_at`, never by the side.
    const now = new Date();
    const rows = await tx
      .update(interviewSlots)
      .set({
        status: "cancelled",
        updatedAt: now,
        cancelledAt: now,
        cancelledBy: "employer",
        cancelledByPersonId: input.actorPersonId,
      })
      .where(
        and(
          eq(interviewSlots.organizationId, context.organizationId),
          eq(interviewSlots.candidacyId, candidacy.id),
          eq(interviewSlots.status, "proposed"),
        ),
      )
      .returning();
    if (rows.length === 0) {
      // Throwing rolls the (empty) transaction back — zero writes.
      throw new NoProposedSlotsError();
    }
    return rows;
  });
  await publishNotificationsBestEffort("reproposeInterviewSlots", async () => {
    const results: PublishNotificationResult[] = [];
    for (const slot of cancelled) {
      results.push(...(await publishSlotEvent(db, context, slot)));
    }
    return results;
  });
  return cancelled;
}

/**
 * The candidate's response to a slot — the product verb that writes
 * `candidate_response`/`responded_at`. The response is a MUTABLE attribute (latest wins — pressing again
 * overwrites), never a status: the slot machine and the confirmed-max-1 invariant are untouched. Refusals (all
 * zero-write):
 *
 * - A slot that does not exist, belongs to someone else's record, or a
 *   garbage id — one indistinguishable {@link InterviewSlotNotFoundError} (no existence oracle). The
 *   person resolves through the slot's candidacy: `candidacies.person_id` — one verb.
 * - A `cancelled` slot ({@link InterviewSlotCancelledError}) — dead slots take no response.
 * - A `confirmed` slot ({@link InterviewSlotConfirmedError}) — a confirmed interview takes no response,
 *   accepted or declined; the person's verb there is {@link cancelInterviewSlotForPerson} (product
 *   canon §3 7–8, D-139: "confirmed, but the person says it does not suit" is not a state this record
 *   keeps).
 * - A terminal candidacy ({@link CandidacyNotActiveError}) — terminal states take precedence.
 *
 * Post-commit, publishes one `interview_slot_responded` per job owner — the decision queue schedule arm's
 * forward set ({@link staffAddresseesByJob}), so the schedule decision and its notification agree on whose turn
 * it is. Every response fires: a declined slate requires owners to propose new slots.
 * Best-effort: a publish failure never unwrites the response; re-issue with
 * {@link publishSlotResponseNotification} (dedupe-idempotent — `dedupeKey =
 * <slotId>:response:<respondedAt ISO>`; a re-press is a new respondedAt, hence honestly a new event). Zero
 * owners ⇒ nobody (parity with an unroutable queue decision).
 */
export async function respondToInterviewSlot(
  db: AnyDb,
  input: {
    personId: string;
    slotId: string;
    response: InterviewSlotResponse;
    /** The person's own words about the times that suit them — only beside `declined`. */
    availabilityNote?: string;
  },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<InterviewSlot> {
  // The note is material for the company's next proposal, so it only makes
  // sense beside a decline; parse it before the transaction so a refusal
  // never opens one (zero writes).
  if (input.availabilityNote !== undefined && input.response !== "declined") {
    throw new InterviewSlotNoteNotAllowedError();
  }
  const availabilityNote =
    input.availabilityNote === undefined
      ? undefined
      : interviewSlotAvailabilityNoteSchema.parse(input.availabilityNote);
  const { updated, firstResponse } = await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(input.slotId) || !UUID_PATTERN.test(input.personId)) {
      throw new InterviewSlotNotFoundError();
    }
    const [row] = await tx
      .select({
        slot: interviewSlots,
        candidacyState: candidacies.state,
      })
      .from(interviewSlots)
      .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
      .where(
        and(
          eq(interviewSlots.id, input.slotId),
          // Whoever the slot's candidacy names is the one person who may answer —
          // the whole gate (a candidate has no organization, so the
          // employer that proposed the slot is a fact of the row, not of the
          // caller).
          eq(candidacies.personId, input.personId),
        ),
      )
      .limit(1)
      .for("update", { of: interviewSlots });
    if (row === undefined) throw new InterviewSlotNotFoundError();
    if (row.slot.status === "cancelled") throw new InterviewSlotCancelledError();
    if (row.slot.status === "confirmed") throw new InterviewSlotConfirmedError();
    if (
      row.candidacyState !== null &&
      (TERMINAL_CANDIDACY_STATES as readonly CandidacyState[]).includes(row.candidacyState)
    ) {
      throw new CandidacyNotActiveError(row.candidacyState);
    }
    const now = new Date();
    const [responded] = await tx
      .update(interviewSlots)
      .set({
        candidateResponse: input.response,
        respondedAt: now,
        updatedAt: now,
        // Latest wins for the words too: a decline without words clears an
        // earlier note, and an accept never carries one.
        candidateAvailabilityNote: availabilityNote ?? null,
      })
      .where(eq(interviewSlots.id, row.slot.id))
      .returning();
    if (responded === undefined) {
      throw new Error("interview slot response updated no row");
    }
    return { updated: responded, firstResponse: row.slot.respondedAt === null };
  });
  // The proposal→response latency (ADR-0199), recorded OUTSIDE the
  // transaction so observation can never unwrite the response, and only for
  // the FIRST response — a re-response (a changed answer on the still-proposed
  // slot) is not the proposal's answer arriving.
  if (firstResponse && updated.respondedAt !== null) {
    recordLaneLatency("slot_proposal_to_response", {
      eventAt: updated.createdAt,
      outcomeAt: updated.respondedAt,
    });
  }
  // After commit, row-first and at-least-once: the response stands;
  // a publish failure is logged, and the re-issue path is dedupe-idempotent.
  await publishNotificationsBestEffort("respondToInterviewSlot", () =>
    publishSlotResponseEvent(db, { organizationId: updated.organizationId }, updated, channels),
  );
  return updated;
}

export interface CancelInterviewSlotForPersonInput {
  /** The cancelling person (`persons.id` — the session person or the bound MCP subject, never a form value). */
  personId: string;
  slotId: string;
  /**
   * The person's own words about the time bands that suit them — material
   * for the company's next proposal, never a reason (the canon asks none).
   * Parsed by `interviewSlotAvailabilityNoteSchema`: trimmed, empty = null.
   */
  availabilityNote?: string;
}

/**
 * The slot's candidacy identifies the candidate who can cancel it. The
 * candidacy must still be active and the interview must be confirmed
 * and yet to start (product canon §3, step 8).
 *
 * Keep the candidate's earlier response so their history can show both
 * the response and the cancellation. For a job, withdraw open requests
 * for contact details in the same transaction. Notify the company's
 * staff after commit.
 */
export async function cancelInterviewSlotForPerson(
  db: AnyDb,
  input: CancelInterviewSlotForPersonInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<InterviewSlot> {
  const availabilityNote =
    input.availabilityNote === undefined
      ? null
      : interviewSlotAvailabilityNoteSchema.parse(input.availabilityNote);
  const cancelled = await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(input.slotId) || !UUID_PATTERN.test(input.personId)) {
      throw new InterviewSlotNotFoundError();
    }
    const [row] = await tx
      .select({
        slot: interviewSlots,
        candidacyState: candidacies.state,
        jobId: requisitions.jobId,
      })
      .from(interviewSlots)
      .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(and(eq(interviewSlots.id, input.slotId), eq(candidacies.personId, input.personId)))
      .limit(1)
      .for("update", { of: interviewSlots });
    if (row === undefined) throw new InterviewSlotNotFoundError();
    if (row.slot.status === "cancelled") throw new InterviewSlotCancelledError();
    if (row.slot.status !== "confirmed") throw new InterviewSlotNotConfirmedError();
    if (
      row.candidacyState !== null &&
      (TERMINAL_CANDIDACY_STATES as readonly CandidacyState[]).includes(row.candidacyState)
    ) {
      throw new CandidacyNotActiveError(row.candidacyState);
    }
    if (isInterviewStarted(row.slot)) throw new InterviewStartedError();
    const now = new Date();
    const [updated] = await tx
      .update(interviewSlots)
      .set({
        status: "cancelled",
        updatedAt: now,
        cancelledAt: now,
        cancelledBy: "candidate",
        cancelledByPersonId: input.personId,
        candidateAvailabilityNote: availabilityNote,
      })
      .where(eq(interviewSlots.id, row.slot.id))
      .returning();
    if (updated === undefined) {
      throw new Error("interview slot cancel updated no row");
    }
    if (row.jobId !== null) {
      await withdrawOpenInterviewContactRequests(
        tx,
        { organizationId: updated.organizationId },
        { personId: input.personId, jobId: row.jobId },
      );
    }
    return updated;
  });
  // After commit, row-first and at-least-once: the cancellation stands; the
  // company's copy is deduped per slot, so a re-issue is idempotent.
  await publishNotificationsBestEffort("cancelInterviewSlotForPerson", () =>
    publishInterviewCancelledToStaff(
      db,
      { organizationId: cancelled.organizationId },
      cancelled.id,
      channels,
    ),
  );
  return cancelled;
}

/**
 * Stamp when a slot's availability note became registered availability — called by
 * `registerAvailabilityFromNote` inside the transaction
 * that levels the converted rows, and only there; `interview_slots` keeps
 * this module as its writer. The NULL predicate makes a second stamp a
 * no-op, which is the "once per slot" rule made structural.
 */
export async function markAvailabilityNoteRegistered(
  tx: Transaction,
  slotId: string,
  now: Date,
): Promise<void> {
  await tx
    .update(interviewSlots)
    .set({ candidateAvailabilityRegisteredAt: now, updatedAt: now })
    .where(
      and(eq(interviewSlots.id, slotId), isNull(interviewSlots.candidateAvailabilityRegisteredAt)),
    );
}

/**
 * The parent facts the notification publishers need, resolved through the
 * slot's candidacy: the job, the candidate's opaque token, and the PII-free
 * subject ref (always the candidacy). An unresolvable candidacy (erased,
 * cross-organization) is the indistinguishable not-found.
 */
interface SlotParentFacts {
  /** The seat the slot's candidacy sits on — the job or the agreed terms. */
  seat: RequisitionSeat;
  personId: string;
  candidateToken: string;
  subject: { kind: "candidacy"; ref: string };
}

async function slotParentFacts(
  tx: Transaction,
  context: DisclosureContext,
  slot: InterviewSlot,
): Promise<SlotParentFacts> {
  const candidacyId = slot.candidacyId;
  const [row] = await tx
    .select({
      jobId: requisitions.jobId,
      agreementId: requisitions.agreementId,
      personId: candidacies.personId,
      subjectToken: persons.subjectToken,
    })
    .from(candidacies)
    .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
    .innerJoin(persons, eq(persons.id, candidacies.personId))
    .where(
      and(eq(candidacies.id, candidacyId), eq(candidacies.organizationId, context.organizationId)),
    )
    .limit(1);
  if (row === undefined) throw new InterviewSlotNotFoundError();
  return {
    seat: seatOf(row),
    personId: row.personId,
    candidateToken: row.subjectToken,
    subject: { kind: "candidacy", ref: candidacyId },
  };
}

/**
 * Publish the `interview_slot_responded` event for a written response row —
 * one delivery per full-staff owner of the SEAT (`seatStaffAddressees`: the
 * job's owners, or the agreement's forward set), resolved through the
 * decision queue's shared forward function so notification recipients and
 * schedule-arm addressees are the same set by construction. A slot without a
 * committed response publishes nothing (the re-issue path on a never-
 * responded slot is honestly a no-op, not an error).
 */
async function publishSlotResponseEvent(
  db: AnyDb,
  context: DisclosureContext,
  slot: InterviewSlot,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  if (slot.candidateResponse === null || slot.respondedAt === null) return [];
  const respondedAt = slot.respondedAt;
  return await withTransaction(db, async (tx) => {
    const facts = await slotParentFacts(tx, context, slot);
    const owners = await seatStaffAddressees(tx, context.organizationId, facts.seat, "owner");
    const results: PublishNotificationResult[] = [];
    for (const owner of owners) {
      results.push(
        await publishNotification(
          tx,
          {
            schemaVersion: NOTIFICATION_EVENT_VERSION,
            kind: "interview_slot_responded",
            organizationId: context.organizationId,
            recipientToken: owner.subjectToken,
            addressedTo: "staff",
            subject: facts.subject,
            // The response is a mutable latest-wins attribute — a re-press is
            // a NEW respondedAt, so it is honestly a new event; a re-issue of
            // the same committed response dedupes.
            dedupeKey: `${slot.id}:response:${respondedAt.toISOString()}`,
            occurredAt: respondedAt,
          },
          channels,
        ),
      );
    }
    return results;
  });
}

/**
 * Re-publish the `interview_slot_responded` event for one slot's CURRENT
 * committed response — the exported retry path for a failed post-commit
 * dispatch. Loads the slot organization-scoped (invisible/garbage ids refuse as one
 * indistinguishable not-found) and
 * reconstructs the event from the response state; the dedupe key makes a
 * blanket re-issue idempotent, and an unresponded slot publishes nothing.
 */
export async function publishSlotResponseNotification(
  db: AnyDb,
  context: DisclosureContext,
  slotId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  const slot = await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(slotId)) throw new InterviewSlotNotFoundError();
    const [row] = await tx
      .select()
      .from(interviewSlots)
      .where(
        and(
          eq(interviewSlots.id, slotId),
          eq(interviewSlots.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (row === undefined) throw new InterviewSlotNotFoundError();
    return row;
  });
  return await publishSlotResponseEvent(db, context, slot, channels);
}

/**
 * Publish the candidate's event for the slot state a writer just committed:
 * `interview_schedule_updated` for a proposal, a confirmation and a proposed
 * slot's withdrawal, and `interview_cancelled` for a CONFIRMED interview's
 * cancellation (the row carries `confirmed_at`; product canon §3 8 — the
 * cancellation reaches the other party as the fact, with who and when, so
 * `occurredAt` is the recorded `cancelled_at`). It takes the written row and
 * never re-reads, so a concurrent later write cannot swallow this event.
 * Subject = the candidacy ref (ungated, no person data
 * crosses); `dedupeKey = <slotId>:<status>` makes re-publishing
 * the same event idempotent, and the two kinds never share a ledger row
 * (the index is per kind). Runs inside `withTransaction`.
 */
async function publishSlotEvent(
  db: AnyDb,
  context: DisclosureContext,
  slot: InterviewSlot,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  const cancelledInterview = slot.status === "cancelled" && slot.confirmedAt !== null;
  return await withTransaction(db, async (tx) => {
    const facts = await slotParentFacts(tx, context, slot);
    return [
      await publishNotification(
        tx,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          kind: cancelledInterview ? "interview_cancelled" : "interview_schedule_updated",
          organizationId: context.organizationId,
          recipientToken: facts.candidateToken,
          addressedTo: "candidate",
          subject: facts.subject,
          dedupeKey: `${slot.id}:${slot.status}`,
          occurredAt: cancelledInterview ? (slot.cancelledAt ?? slot.updatedAt) : slot.updatedAt,
        },
        channels,
      ),
    ];
  });
}

/**
 * Publish the company's `interview_cancelled` — the candidate cancelled a
 * confirmed interview — to the seat's owners (`seatStaffAddressees`, the
 * schedule arm's forward set, so the notification and the decision the
 * cancellation opens agree on whose turn it is). Only a slot recorded as
 * the CANDIDATE's cancellation (`cancelled_by = 'candidate'`) publishes; any
 * other slot — the company's own cancellation, a proposed slot's withdrawal,
 * a live slot — publishes nothing. Dedupe `<slotId>:cancelled:staff` keeps
 * a re-issue idempotent. Loads the slot organization-scoped (invisible and
 * garbage ids refuse as one indistinguishable not-found). The candidate's
 * cancel verb is the caller; this seam only defines the event.
 */
export async function publishInterviewCancelledToStaff(
  db: AnyDb,
  context: DisclosureContext,
  slotId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  return await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(slotId)) throw new InterviewSlotNotFoundError();
    const [slot] = await tx
      .select()
      .from(interviewSlots)
      .where(
        and(
          eq(interviewSlots.id, slotId),
          eq(interviewSlots.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (slot === undefined) throw new InterviewSlotNotFoundError();
    if (slot.cancelledBy !== "candidate" || slot.cancelledAt === null) return [];
    const facts = await slotParentFacts(tx, context, slot);
    const owners = await seatStaffAddressees(tx, context.organizationId, facts.seat, "owner");
    const results: PublishNotificationResult[] = [];
    for (const owner of owners) {
      results.push(
        await publishNotification(
          tx,
          {
            schemaVersion: NOTIFICATION_EVENT_VERSION,
            kind: "interview_cancelled",
            organizationId: context.organizationId,
            recipientToken: owner.subjectToken,
            addressedTo: "staff",
            subject: facts.subject,
            dedupeKey: `${slot.id}:cancelled:staff`,
            occurredAt: slot.cancelledAt,
          },
          channels,
        ),
      );
    }
    return results;
  });
}

/**
 * Re-publish the notification for one slot's CURRENT status — the exported
 * retry path for a failed post-commit dispatch. Loads the slot organization-scoped
 * (invisible/garbage ids refuse as one
 * indistinguishable not-found) and delegates to the same event publisher the
 * writers use; the dedupe key makes a blanket re-issue idempotent.
 */
export async function publishInterviewSlotNotification(
  db: AnyDb,
  context: DisclosureContext,
  slotId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  const slot = await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(slotId)) throw new InterviewSlotNotFoundError();
    const [row] = await tx
      .select()
      .from(interviewSlots)
      .where(
        and(
          eq(interviewSlots.id, slotId),
          eq(interviewSlots.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (row === undefined) throw new InterviewSlotNotFoundError();
    return row;
  });
  return await publishSlotEvent(db, context, slot, channels);
}

/**
 * Recording a result on a slot that is not a completed interview — not
 * `confirmed`, or its start has not passed yet (the shared
 * `isInterviewDone` predicate refuses; cancelled means it never happened).
 * Zero writes; proposed/cancelled/future are one indistinguishable refusal.
 */
export class InterviewNotDoneError extends Error {
  override name = "InterviewNotDoneError";
  readonly reason = "interview_not_done";
  constructor() {
    super("this slot is not a completed interview — no result can be recorded yet");
  }
}

export interface RecordInterviewVerdictInput {
  slotId: string;
  /** Advancing leaves the candidacy unchanged. Declining also transitions it to `declined`. */
  verdict: InterviewSlotEmployerVerdict;
  /** Opaque `subject_token` of the deciding actor for the composed transition's history row, if any. */
  actorToken?: string;
  /**
   * Reasoned-decline details, passed through to the composed `declined`
   * transition (ADR-0137). Providing them on `passed` throws
   * `DeclineInputError` — never a silent ignore.
   */
  decline?: TransitionCandidacyDeclineInput;
  /**
   * The decision's recording: the one optional note explaining the decision, written
   * as a `stage = 'interview'` `candidacy_decision_records` row in the SAME
   * transaction as the verdict. Both verbs carry it; a blank/absent note
   * writes NO row (the ledger stores no blank entries).
   */
  decision?: InterviewDecisionInput;
}

// Offers and acceptances lock the candidacy before updating completed slots.
// A verdict needs the candidacy lock for a transition or a foreign key check
// when it records a decision note. Take both locks in the same order.
async function lockVerdictCandidacy(
  tx: Transaction,
  slotId: string,
  actor: { organizationId: string; withReason: boolean } | { personId: string },
): Promise<void> {
  if (!UUID_PATTERN.test(slotId)) throw new InterviewSlotNotFoundError();
  const visible = () =>
    tx
      .select({ id: candidacies.id })
      .from(interviewSlots)
      .innerJoin(
        candidacies,
        and(
          eq(candidacies.id, interviewSlots.candidacyId),
          eq(candidacies.organizationId, interviewSlots.organizationId),
        ),
      )
      .where(
        and(
          eq(interviewSlots.id, slotId),
          "personId" in actor
            ? eq(candidacies.personId, actor.personId)
            : eq(interviewSlots.organizationId, actor.organizationId),
        ),
      );
  // The transition that saves the reason runs after the verdict. Waiting
  // until then to protect the person would reverse the order of erasure.
  if ("organizationId" in actor && actor.withReason) {
    const [person] = await visible()
      .innerJoin(persons, eq(persons.id, candidacies.personId))
      .for("key share", { of: persons });
    if (person === undefined) throw new InterviewSlotNotFoundError();
  }
  const [row] = await visible().for("update", { of: candidacies });
  if (row === undefined) throw new InterviewSlotNotFoundError();
}

/**
 * The employer's ONE verdict verb on a completed interview. In
 * one `withTransaction` transaction:
 *
 * - Loads the slot `FOR UPDATE` + its candidacy; an invisible slot refuses
 *   ({@link InterviewSlotNotFoundError} — nonexistent, cross-organization, garbage:
 *   one shape), a slot that is not a completed interview refuses
 *   ({@link InterviewNotDoneError} — the shared `isInterviewDone` predicate),
 *   and a terminal candidacy refuses ({@link CandidacyNotActiveError}
 *   because withdrawal, decline or conversion closes the pair).
 * - `passed`: records `employer_verdict/employer_verdict_at` on the
 *   slot row and leaves the candidacy state UNTOUCHED — a first-interview
 *   pass is the interview's result, not a stage (the pattern-B milestone
 *   ledger keeps offered/accepted as later human moves from the room).
 * - `declined`: records the verdict AND composes
 *   `transitionCandidacy(declined)` in the SAME transaction (the savepoint
 *   composition `withTransaction` supports) — the slot verdict and the terminal
 *   transition are atomic, so no half-recorded pair can exist.
 *
 * Either verb may carry `decision`: a non-blank rationale appends ONE
 * `stage = 'interview'` ledger row (`candidacy_decision_records`, via the
 * owner module's `appendCandidacyDecisionRecord`) in this same transaction —
 * aspect answers always `[]` (the answers' originals live in the evaluation
 * items) and handoff always NULL (the next steps after a pass happen off
 * platform). A blank recording writes no row; a re-decision appends, and
 * readers take the latest.
 *
 * Post-commit, `passed` publishes ONE `interview_result_recorded` to the
 * candidate (dedupe `result:<slotId>:employer` — re-records dedupe); negative
 * verdicts publish nothing here (ADR-0084 no separate notice for negative results — the declined
 * transition's own `candidacy_stage_changed` is the only signal). The verdict
 * is a mutable operational attribute (latest wins, the `candidateResponse`
 * posture) — never capture; funnel truth stays `candidacy_transitions`.
 */
export async function recordInterviewVerdict(
  db: AnyDb,
  context: DisclosureContext,
  input: RecordInterviewVerdictInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<InterviewSlot> {
  if (input.decline !== undefined && input.verdict !== "declined") {
    throw new DeclineInputError(input.verdict);
  }
  // The choke re-validates the recording (trim, 1..500, strict) — a blank
  // note refuses typed here, never a silent empty-string row.
  const decision =
    input.decision === undefined ? undefined : interviewDecisionInputSchema.parse(input.decision);
  const updated = await withTransaction(db, async (tx) => {
    if (input.verdict === "declined" || decision?.decidingNote !== undefined) {
      await lockVerdictCandidacy(tx, input.slotId, {
        organizationId: context.organizationId,
        withReason: input.decline !== undefined,
      });
    }
    const slot = await lockSlot(tx, context, input.slotId);
    if (!isInterviewDone(slot)) throw new InterviewNotDoneError();
    const [candidacy] = await tx
      .select({
        id: candidacies.id,
        state: candidacies.state,
        personId: candidacies.personId,
        jobId: requisitions.jobId,
        agreementId: requisitions.agreementId,
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(
        and(
          eq(candidacies.id, slot.candidacyId),
          eq(candidacies.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (candidacy === undefined) throw new InterviewSlotNotFoundError();
    if ((TERMINAL_CANDIDACY_STATES as readonly CandidacyState[]).includes(candidacy.state)) {
      throw new CandidacyNotActiveError(candidacy.state);
    }
    // The verdict's recordings (the decision ledger, the declined transition,
    // the milestone reach) ride the seat — the job, or the agreed terms
    // (ADR-0229).
    const seat = seatOf(candidacy);
    const now = new Date();
    const [written] = await tx
      .update(interviewSlots)
      .set({ employerVerdict: input.verdict, employerVerdictAt: now, updatedAt: now })
      .where(eq(interviewSlots.id, slot.id))
      .returning();
    if (written === undefined) {
      throw new Error("interview verdict updated no row");
    }
    if (decision?.decidingNote !== undefined) {
      // One record per documented decision: the interview-stage ledger row rides the
      // verdict's own transaction through the ledger owner module's write
      // core. The rationale is the row's only content — aspect answers stay in
      // the evaluation items, handoff stays out of the interview stage.
      await appendCandidacyDecisionRecord(tx, context, {
        candidacyId: candidacy.id,
        seat,
        personId: candidacy.personId,
        stage: "interview",
        aspectAnswers: [],
        decidingNote: decision.decidingNote,
        handoffNote: null,
        createdAt: now,
      });
    }
    if (input.verdict === "passed") {
      // A passed verdict is the interview_passed milestone (ADR-0159):
      // auto-open the person's milestone-policied materials in this same
      // transaction.
      await recordMaterialAutoOpens(
        tx,
        context,
        {
          personId: candidacy.personId,
          seat,
          reachedMilestone: "interview_passed",
          trigger: "interview_passed",
        },
        channels,
      );
    }
    if (input.verdict === "declined") {
      // Same transaction (savepoint): the verdict, the terminal transition,
      // and any reasoned-decline record (ADR-0137) move together — the
      // composed call's own notifications ride the commit.
      await transitionCandidacy(tx, staffRecordViewer(context), {
        candidacyId: candidacy.id,
        to: "declined",
        ...(input.actorToken !== undefined && { actorToken: input.actorToken }),
        ...(input.decline !== undefined && { decline: input.decline }),
        occurredAt: now,
      });
    }
    return written;
  });
  if (updated.employerVerdict === "passed") {
    await publishNotificationsBestEffort("recordInterviewVerdict", () =>
      publishInterviewResultEvents(db, context, updated, channels),
    );
  }
  return updated;
}

export interface RecordCandidateInterviewVerdictInput {
  /** Presence of Sec-GPC on this request. Absent when unavailable. */
  gpc?: boolean;
  /** The deciding person (`persons.id` — the session person, never a form value). */
  personId: string;
  slotId: string;
  /** Continuing signals interest. Withdrawing also transitions the candidacy to `withdrawn`. */
  verdict: InterviewSlotCandidateVerdict;
}

/**
 * The candidate's ONE post-interview intent verb — a person-scoped writer of
 * `interview_slots` like {@link respondToInterviewSlot} and
 * {@link cancelInterviewSlotForPerson}, same posture. In one
 * `withTransaction` transaction:
 *
 * - Resolves the slot AS the person's own (`candidacies.person_id` join) —
 *   someone else's, cross-organization, nonexistent, and garbage ids are one
 *   {@link InterviewSlotNotFoundError}; a slot that is not a completed
 *   interview refuses ({@link InterviewNotDoneError}); a terminal candidacy
 *   refuses ({@link CandidacyNotActiveError}).
 * - `continue`: records `candidate_verdict/candidate_verdict_at` —
 *   the candidate's AFFIRMATIVE input at the selection level.
 * - `withdraw`: records the verdict AND composes
 *   `transitionCandidacy(withdrawn)` in the SAME transaction (actor = the
 *   person's own subject token; rationale stays uncaptured, ADR-0084).
 *
 * No undo (docs/decisions/0138): continue's
 * opposite is a terminal verb, so the latest-wins re-answer pair of the slot
 * response does not exist here. Post-commit, `continue` publishes ONE
 * `interview_result_recorded` per full-staff owner of the SEAT
 * ({@link seatStaffAddressees}, the decision queue's forward set; dedupe
 * `result:<slotId>:candidate`); withdraw publishes nothing here
 * (ADR-0084 — the withdrawn transition surfaces terminally on its own).
 */
export async function recordCandidateInterviewVerdict(
  db: AnyDb,
  input: RecordCandidateInterviewVerdictInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<InterviewSlot> {
  const { updated, previouslyContinued } = await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(input.slotId) || !UUID_PATTERN.test(input.personId)) {
      throw new InterviewSlotNotFoundError();
    }
    if (input.verdict === "withdraw") {
      await lockVerdictCandidacy(tx, input.slotId, { personId: input.personId });
    }
    const [row] = await tx
      .select({
        slot: interviewSlots,
        candidacyState: candidacies.state,
        subjectToken: persons.subjectToken,
        jobId: requisitions.jobId,
        agreementId: requisitions.agreementId,
      })
      .from(interviewSlots)
      .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .innerJoin(persons, eq(persons.id, candidacies.personId))
      .where(and(eq(interviewSlots.id, input.slotId), eq(candidacies.personId, input.personId)))
      .limit(1)
      .for("update", { of: interviewSlots });
    if (row === undefined) throw new InterviewSlotNotFoundError();
    if (!isInterviewDone(row.slot)) throw new InterviewNotDoneError();
    if ((TERMINAL_CANDIDACY_STATES as readonly CandidacyState[]).includes(row.candidacyState)) {
      throw new CandidacyNotActiveError(row.candidacyState);
    }
    const now = new Date();
    const [written] = await tx
      .update(interviewSlots)
      .set({ candidateVerdict: input.verdict, candidateVerdictAt: now, updatedAt: now })
      .where(eq(interviewSlots.id, row.slot.id))
      .returning();
    if (written === undefined) {
      throw new Error("candidate interview verdict updated no row");
    }
    if (input.verdict === "withdraw") {
      // Same transaction (savepoint): intent and the terminal transition move
      // together; the actor is the person themselves (the withdraw path's
      // existing attribution).
      await transitionCandidacy(tx, CANDIDATE_VIEWER, {
        candidacyId: row.slot.candidacyId,
        to: "withdrawn",
        actorToken: row.subjectToken,
        occurredAt: now,
      });
    }
    return { updated: written, previouslyContinued: row.slot.candidateVerdict === "continue" };
  });
  if (updated.candidateVerdict === "continue") {
    await publishNotificationsBestEffort("recordCandidateInterviewVerdict", () =>
      publishInterviewResultEvents(
        db,
        { organizationId: updated.organizationId },
        updated,
        channels,
      ),
    );
    const occurredAt = updated.candidateVerdictAt;
    if (occurredAt) {
      announceSelectionCommit(db, input.gpc, (occurrenceId) => ({
        event: "interview_continued",
        occurrenceId,
        organizationId: updated.organizationId,
        personId: input.personId,
        candidacyId: updated.candidacyId,
        slotId: updated.id,
        occurredAt: occurredAt.toISOString(),
        previouslyContinued,
      }));
    }
  }
  return updated;
}

/**
 * Stamp one debrief re-ask onto its seat slot: the read-side fold
 * of the `notification_deliveries` ledger — `debrief_reminder_count` up to
 * the just-published ordinal, `debrief_last_reminded_at` to the scan's
 * instant. Called ONLY by `publishInterviewDebriefReminders` inside the SAME
 * transaction as the publish (ledger and fold never disagree); it lives
 * HERE, not in the scan module, because ADR-0101 admits no other
 * `interview_slots` writer. The caller holds the row's `FOR UPDATE` lock
 * and has re-asserted the due predicate; this write re-checks nothing.
 */
export async function stampInterviewDebriefReminder(
  tx: AnyDb,
  input: { organizationId: string; slotId: string; ordinal: number; remindedAt: Date },
): Promise<void> {
  await tx
    .update(interviewSlots)
    .set({
      debriefReminderCount: input.ordinal,
      debriefLastRemindedAt: input.remindedAt,
      updatedAt: input.remindedAt,
    })
    .where(
      and(
        eq(interviewSlots.id, input.slotId),
        eq(interviewSlots.organizationId, input.organizationId),
      ),
    );
}

/**
 * Publish the POSITIVE `interview_result_recorded` events the slot's current
 * verdict pair implies — `continue` fans out to the job's full-staff owners
 * (the decision queue's shared forward set), `passed` to the candidate.
 * Negative verdicts (withdraw/declined) publish NOTHING by construction
 * (ADR-0084 — the composed terminal transition is the only counterpart
 * signal). Dedupe `result:<slotId>:<side>` makes any re-issue idempotent.
 */
async function publishInterviewResultEvents(
  db: AnyDb,
  context: DisclosureContext,
  slot: InterviewSlot,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  const candidacyId = slot.candidacyId;
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({
        jobId: requisitions.jobId,
        agreementId: requisitions.agreementId,
        subjectToken: persons.subjectToken,
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .innerJoin(persons, eq(persons.id, candidacies.personId))
      .where(
        and(
          eq(candidacies.id, candidacyId),
          eq(candidacies.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (row === undefined) throw new InterviewSlotNotFoundError();
    const results: PublishNotificationResult[] = [];
    if (slot.candidateVerdict === "continue" && slot.candidateVerdictAt !== null) {
      const owners = await seatStaffAddressees(tx, context.organizationId, seatOf(row), "owner");
      for (const owner of owners) {
        results.push(
          await publishNotification(
            tx,
            {
              schemaVersion: NOTIFICATION_EVENT_VERSION,
              kind: "interview_result_recorded",
              organizationId: context.organizationId,
              recipientToken: owner.subjectToken,
              addressedTo: "staff",
              subject: { kind: "candidacy", ref: candidacyId },
              dedupeKey: `result:${slot.id}:candidate`,
              occurredAt: slot.candidateVerdictAt,
            },
            channels,
          ),
        );
      }
    }
    if (slot.employerVerdict === "passed" && slot.employerVerdictAt !== null) {
      results.push(
        await publishNotification(
          tx,
          {
            schemaVersion: NOTIFICATION_EVENT_VERSION,
            kind: "interview_result_recorded",
            organizationId: context.organizationId,
            recipientToken: row.subjectToken,
            addressedTo: "candidate",
            subject: { kind: "candidacy", ref: candidacyId },
            dedupeKey: `result:${slot.id}:employer`,
            occurredAt: slot.employerVerdictAt,
          },
          channels,
        ),
      );
    }
    return results;
  });
}

/**
 * Re-publish the positive `interview_result_recorded` events for one slot's
 * CURRENT verdict pair — the exported retry path for a failed post-commit
 * dispatch (dedupe-idempotent; a slot with no positive verdict publishes
 * nothing). Invisible/garbage ids refuse as one indistinguishable not-found.
 */
export async function publishInterviewResultNotification(
  db: AnyDb,
  context: DisclosureContext,
  slotId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  const slot = await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(slotId)) throw new InterviewSlotNotFoundError();
    const [row] = await tx
      .select()
      .from(interviewSlots)
      .where(
        and(
          eq(interviewSlots.id, slotId),
          eq(interviewSlots.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (row === undefined) throw new InterviewSlotNotFoundError();
    return row;
  });
  return await publishInterviewResultEvents(db, context, slot, channels);
}

/**
 * Count each active candidacy once if any proposed slot still needs a response. Use the
 * queue's future-start check so past slots cannot inflate the count.
 */
export async function countCandidaciesAwaitingSlotResponse(
  db: AnyDb,
  personId: string,
): Promise<number> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ count: countDistinct(interviewSlots.candidacyId) })
      .from(interviewSlots)
      .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
      .where(
        and(
          eq(candidacies.personId, personId),
          eq(interviewSlots.status, "proposed"),
          isNull(interviewSlots.candidateResponse),
          sql`${interviewSlots.startsAt} > now()`,
          notInArray(candidacies.state, [...TERMINAL_CANDIDACY_STATES]),
        ),
      );
    return row?.count ?? 0;
  });
}

/** Injectable seams for the expiry sweep (defaults are the real ones). */
export interface InterviewSlotSweepDeps {
  /** The sweep's "now" — injectable so tests can pin the expiry boundary. */
  now?: () => Date;
}

/** One sweep's observable outcome (the worker logs it; Sentry Cron sees only success/failure). */
export interface InterviewSlotSweepResult {
  /** Rows this run newly terminated (0 on a re-run — naturally idempotent). */
  swept: number;
}

/**
 * Terminate every `proposed` slot whose start has passed: the
 * decision the slot demanded is dead by construction — the candidate seats
 * and the employer schedule arm all drop it at `starts_at` — so the sweep
 * finishes the record where the seats already went silent. Every candidacy,
 * `candidate_response` regardless (an accepted-but-never-confirmed slot lapses
 * the same way), cross-organization by design (the worker's scan connection).
 *
 * Actor-less posture:
 * `status = 'cancelled'` + `updated_at` ONLY — `cancelled_at` /
 * `cancelled_by_person_id` stay NULL, which (i) rides the schema's "NULL
 * actor rows never render a name" discipline and (ii) structurally excludes
 * these rows from the decision log's `reproposed` leg (it requires a
 * recorded `cancelled_at ∧ cancelled_by`). Deliberately NO notification: the nudges are the
 * one behavior-prompting notice; the lapse
 * itself is the aftermath of both sides' inaction, observable as the room /
 * pipeline `cancelled` rendering — intentionally asymmetric with a human
 * cancel's `interview_schedule_updated` (a human cancel changes the other
 * side's plans; a lapse buries what both sides already dropped).
 */
export async function sweepExpiredProposedInterviewSlots(
  db: AnyDb,
  deps: InterviewSlotSweepDeps = {},
): Promise<InterviewSlotSweepResult> {
  const now = deps.now?.() ?? new Date();
  const swept = await db
    .update(interviewSlots)
    .set({ status: "cancelled", updatedAt: now })
    .where(and(eq(interviewSlots.status, "proposed"), sql`${interviewSlots.startsAt} <= ${now}`))
    .returning({ id: interviewSlots.id });
  return { swept: swept.length };
}
