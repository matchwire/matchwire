import { UUID_PATTERN } from "./ids";
import { toInterestEvent } from "./interest-events";
import {
  type JobPostingViewer,
  jobVisibilityCondition,
  seatRecordVisibleSql,
} from "./job-visibility";
import { listWithdrawnSelections } from "./renewed-interest";
import { openedOnlyToBeEndedSql } from "./opened-to-end";
import { type PairWindow, pairWindowOrder } from "./pair-window";
import { holdPersonRow } from "./person-anchor";
import { isUniqueViolation } from "./pg-errors";
import {
  ACTIVE_CANDIDACY_STATES,
  CANDIDACY_CAPTURE_MAP,
  type CandidacyState,
  candidacyStateSchema,
  canTransitionCandidacy,
  type DisclosureContext,
  type DocDecisionInput,
  docDecisionInputSchema,
  type EvaluationAspectAnswer,
  type EvaluationAspectStage,
  type EmploymentType,
  employmentTypeSchema,
  type EndPriorEmployment,
  endPriorEmploymentSchema,
  validHireDates,
  type MatchDeclineReasonKind,
  mutualSince,
  NOTIFICATION_EVENT_VERSION,
  NOTIFICATION_EXTERNAL_CHANNELS,
  NOTIFICATION_WORK_CLASS,
  type NotificationChannel,
  PRE_OFFER_CANDIDACY_STATES,
} from "@matchwire/schema";
import { and, asc, desc, eq, inArray, isNotNull, isNull, max, sql } from "drizzle-orm";
import { z } from "zod";
import { holdsOrganizationSeat } from "./candidate-account";
import { textArray } from "./candidate-decisions";
import { holdAnswersToAspects } from "./evaluation-requests";
import { aspectsForEvaluationRequest } from "./job-evaluation-forms";
import { interviewDoneSlotConditions } from "./interview-done";
import { pairWholeProfileLevel, recordMaterialAutoOpens } from "./material-disclosure";
import { fileOfferIdentityRequest } from "./material-requests";
import { registerMatchDeclineCore } from "./match-declines";
import { lockInterestPair } from "./pair-lock";
import { type RequisitionSeat, seatColumns, seatJobId, seatOf } from "./seat";
import {
  CANDIDATE_VIEWER,
  type PersonRecordViewer,
  personRecordOrganizationCondition,
  staffRecordViewer,
} from "./person-record-visibility";
import { hasCandidateAccount } from "./self-erasure-eligibility";
import { defaultChannels } from "./notification-channels";
import {
  publishNotification,
  type PublishNotificationResult,
  publishNotificationsBestEffort,
} from "./notifications";
import {
  agreements,
  candidacies,
  type CandidacyDecisionRecordRow,
  candidacyDecisionRecords,
  type CandidacyRow,
  type CandidacyTransition,
  candidacyTransitions,
  type EmploymentRow,
  employments,
  interests,
  type InterviewSlot,
  interviewSlots,
  jobs,
  type MatchOutcome,
  matchOutcomes,
  persons,
  profileVersions,
  type Requisition,
  requisitions,
  threads,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Keep all candidacy transitions in one writer. Open the record when the employer first
 * proposes an interview after mutual interest (ADR-0089). The opening must not record
 * interest again (ADR-0084). Store each transition, its mapped event and any resulting
 * employment record in the same transaction. Leave control of hiring
 * with the employer. Reject invalid transitions without writes and make inaccessible jobs
 * indistinguishable from missing ones (ADR-0066).
 */

/** Why {@link ensureCandidacyCore} / {@link transitionCandidacy} / `transitionRequisition` refused. Refusals write NOTHING. */
export type CandidacyRefusalReason =
  /**
   * The job does not exist, is invisible to the viewer, or the id is garbage —
   * one indistinguishable refusal (the seat transition's door, ADR-0149).
   */
  | "job_not_available"
  /** The job's requisition exists but is not `open` (on hold / filled / closed). */
  | "not_accepting"
  /** The candidacy does not exist in the caller's organization (cross-organization and garbage ids are indistinguishable). */
  | "candidacy_not_found"
  /**
   * The person's name is not disclosed to this organization (the pair's
   * consent fold is below `full` after the milestone seam ran), so
   * `accepted` cannot be recorded (ADR-0200's floor): an
   * employment is never agreed with an anonymous person. The door is the
   * person's own — the identity share request the `offered` reach filed
   * (or a staff member's adhoc one) — never the employer's verb. Nothing is
   * written.
   */
  | "identity_closed"
  /**
   * The agreement the seat would open on does not exist in the caller's
   * organization, is not this person's, or was not answered `proceed` —
   * one indistinguishable refusal (the `job_not_available` posture, no
   * existence oracle; ADR-0229).
   */
  | "agreement_not_available";

/** Stable, non-leaky refusal safe to surface verbatim. */
export class CandidacyRefusedError extends Error {
  override name = "CandidacyRefusedError";
  constructor(
    readonly reason: CandidacyRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

const REFUSAL_MESSAGES: Record<CandidacyRefusalReason, string> = {
  job_not_available: "no such job in this organization",
  not_accepting: "this seat is not open for selection",
  candidacy_not_found: "no such candidacy in this organization",
  identity_closed:
    "the candidate's name is not disclosed to this organization yet — acceptance is recorded after the person answers the name share request (filed when the candidacy reached offered)",
  agreement_not_available: "no such agreed terms of this person in this organization",
};

function refuse(reason: CandidacyRefusalReason): never {
  throw new CandidacyRefusedError(reason, REFUSAL_MESSAGES[reason]);
}

/** `from → to` is not an edge of the ADR-0066 machine (backward, self, or from a terminal). */
export class InvalidCandidacyTransitionError extends Error {
  override name = "InvalidCandidacyTransitionError";
  constructor(
    readonly from: CandidacyState,
    readonly to: CandidacyState,
  ) {
    super(`invalid candidacy transition: ${from} -> ${to}`);
  }
}

/**
 * A conversion found the person already holding an active employment in
 * the organization. Resolving an ambiguous tenure is a human decision,
 * never a silent overwrite — refused, nothing written. The partial unique
 * `employments_active_unique` is the concurrency backstop.
 */
export class EmploymentConflictError extends Error {
  override name = "EmploymentConflictError";
  constructor() {
    super("this person already has an active employment in this organization");
  }
}

/** `employment` input is only meaningful on `to = "converted"` — never silently ignored. */
export class EmploymentInputError extends Error {
  override name = "EmploymentInputError";
  constructor(to: CandidacyState) {
    super(`employment input is only accepted when to = "converted" (got "${to}")`);
  }
}

/** `decline` input is only meaningful on a `declined` transition or verdict — never silently ignored. */
export class DeclineInputError extends Error {
  override name = "DeclineInputError";
  constructor(got: string) {
    super(`decline input is only accepted on a "declined" transition or verdict (got "${got}")`);
  }
}

/**
 * `docDecision` input rides only the document-stage decision arm
 * (`applied → screening_passed | declined`) — on any other edge it is never
 * silently ignored (the {@link DeclineInputError} posture).
 */
export class DocDecisionInputError extends Error {
  override name = "DocDecisionInputError";
  constructor(got: string) {
    super(
      `docDecision input is only accepted on the document-stage decision arm applied -> screening_passed | declined (got ${got})`,
    );
  }
}

/**
 * Resolve the employer from the job itself. A candidate has no organization and can view
 * jobs from multiple employers.
 */
export async function jobCounterpartOrganizationId(
  db: AnyDb,
  jobId: string,
): Promise<string | null> {
  if (!UUID_PATTERN.test(jobId)) return null;
  const [job] = await db
    .select({ organizationId: jobs.organizationId })
    .from(jobs)
    .where(eq(jobs.id, jobId))
    .limit(1);
  return job?.organizationId ?? null;
}

// The seat's one reading (`seat.ts`), re-exported from the seat's writer so
// every existing import path keeps working.
export { type RequisitionSeat, seatJobId, seatOf };

export interface EnsureCandidacyInput {
  personId: string;
  /** The seat the record opens on: the job, or the agreed terms the person answered `proceed`. */
  seat: RequisitionSeat;
  /** `applied_at` = `state_changed_at` of a record this call opens. */
  occurredAt: Date;
  /**
   * True for a record that its opener ends in the same transaction
   * ({@link endSelection}): a seat that takes nobody new still lets an
   * existing selection end.
   */
  onlyToBeEnded?: boolean;
}

export interface EnsureCandidacyResult {
  /** The pair's ACTIVE candidacy — reused when one stood, opened at `applied` otherwise. */
  candidacy: CandidacyRow;
  /** The job's implicit Stage1 seat — ensured `open` by this call when absent. */
  requisition: Requisition;
  /** true ⇔ this call opened the record; false ⇔ the standing active candidacy was reused. */
  opened: boolean;
}

/**
 * The selection record's ONE opening core (ADR-0089): the employer's first
 * interview-slot proposal on a mutual pair (`proposeConversationInterviewSlot`,
 * the canon's entrance) opens every record that runs. {@link endSelection}
 * opens one only to end it in the same transaction. Seeds and tests also open
 * records, directly or through `openCandidacyForTest`. Inside the
 * caller's transaction, in order:
 *
 * 1. Ensures the job's implicit Stage1 requisition (insert-if-absent under
 *    `requisitions_organization_id_job_id_unique`; `open`, 1 opening,
 *    `public`) and locks the seat row `FOR NO KEY UPDATE`, so two concurrent
 *    opens on one pair serialize here and the second sees the first's record.
 *    That lock is enough, because no writer of the seat changes its key.
 *    Recording a hire locks the candidacy and never the seat. A seat with
 *    `state ≠ open` refuses `not_accepting` and writes nothing, except for a
 *    record opened only to be ended (`onlyToBeEnded`).
 * 2. Reuses the pair's ACTIVE candidacy when one stands (`opened: false`;
 *    the caller decides whether reuse is its answer or a duplicate) — a
 *    prior TERMINAL candidacy never blocks: the machine's regression is a
 *    terminal plus a new candidacy.
 * 3. Otherwise inserts the candidacy at `applied` with the person's latest
 *    `profile_versions.version` pinned (`NULL` when none) and
 *    `applied_at = state_changed_at = occurredAt`, and returns
 *    `opened: true`.
 *
 * The core writes NO `interests` row, files NO material ask, evaluates NO
 * disclosure milestone, enqueues NO queue row and publishes nothing: those
 * are the entrances' own moves. The job's fit re-judge (the first
 * half of the fit-scan pair universe) is the entrance's row, enqueued on
 * `opened` AFTER the consent locks its milestone seam takes — a
 * key row held before the lock closed a cycle with `grantConsent`. No
 * `candidacy_transitions` row (creation is not a transition).
 */
export async function ensureCandidacyCore(
  tx: Transaction,
  context: DisclosureContext,
  input: EnsureCandidacyInput,
): Promise<EnsureCandidacyResult> {
  const { seat } = input;
  if (seat.kind === "agreement") {
    // The agreement seat's premise (ADR-0229): the record is this
    // organization's, this person's, and answered `proceed` — read in this
    // same transaction; anything else (a garbage id included) is one
    // refusal (no existence oracle).
    if (!UUID_PATTERN.test(seat.agreementId)) refuse("agreement_not_available");
    const [agreement] = await tx
      .select({ id: agreements.id })
      .from(agreements)
      .where(
        and(
          eq(agreements.id, seat.agreementId),
          eq(agreements.organizationId, context.organizationId),
          eq(agreements.personId, input.personId),
          eq(agreements.answer, "proceed"),
        ),
      )
      .limit(1);
    if (agreement === undefined) refuse("agreement_not_available");
  }
  // The implicit Stage1 seat (ADR-0089): insert-if-absent under the seat's
  // lock — UNIQUE(organization_id, job_id) for a job, the partial unique
  // (organization_id, agreement_id) for the agreed terms — so concurrent
  // first opens collapse onto one row, and the row lock below orders them.
  const seatColumn =
    seat.kind === "job"
      ? eq(requisitions.jobId, seat.jobId)
      : eq(requisitions.agreementId, seat.agreementId);
  await tx
    .insert(requisitions)
    .values({
      organizationId: context.organizationId,
      ...(seat.kind === "job" ? { jobId: seat.jobId } : { agreementId: seat.agreementId }),
    })
    .onConflictDoNothing();
  const [requisition] = await tx
    .select()
    .from(requisitions)
    .where(and(eq(requisitions.organizationId, context.organizationId), seatColumn))
    .limit(1)
    .for("no key update");
  if (requisition === undefined) {
    throw new Error("requisition ensure returned no row");
  }
  if (requisition.state !== "open" && input.onlyToBeEnded !== true) refuse("not_accepting");

  const [live] = await tx
    .select()
    .from(candidacies)
    .where(
      and(
        eq(candidacies.organizationId, context.organizationId),
        eq(candidacies.requisitionId, requisition.id),
        eq(candidacies.personId, input.personId),
        inArray(candidacies.state, [...ACTIVE_CANDIDACY_STATES]),
      ),
    )
    .limit(1);
  if (live !== undefined) {
    return { candidacy: live, requisition, opened: false };
  }

  const [latest] = await tx
    .select({ latest: max(profileVersions.version) })
    .from(profileVersions)
    .where(eq(profileVersions.personId, input.personId));
  const profileVersion = latest?.latest ?? null;

  const [candidacy] = await tx
    .insert(candidacies)
    .values({
      organizationId: context.organizationId,
      requisitionId: requisition.id,
      personId: input.personId,
      state: "applied",
      profileVersion,
      appliedAt: input.occurredAt,
      stateChangedAt: input.occurredAt,
    })
    .returning();
  if (candidacy === undefined) {
    throw new Error("candidacy insert returned no row");
  }

  // No queue row here: the core holds the seat's row lock and the
  // entrance takes the pair's consent locks AFTER it returns, while
  // `grantConsent` holds the consent lock before it upserts the same
  // re-judge key row — a key row held here closed a lock cycle with the
  // grant (40P01). The entrance enqueues the job's fit re-judge behind its
  // locks, keyed on `opened`.
  return { candidacy, requisition, opened: true };
}

/** Conversion details for a `converted` transition; refused on any other `to`. */
export interface TransitionCandidacyEmploymentInput {
  /** Tenure start (ISO date); defaults to the transition's `occurredAt` calendar date (UTC). */
  startDate?: string;
  /** Optional role title. */
  title?: string;
  employmentType?: EmploymentType;
  endPriorEmployment?: EndPriorEmployment;
}

/** Reasoned-decline details for a `declined` transition; refused on any other `to`. */
export interface TransitionCandidacyDeclineInput {
  /** One of the three REASONED kinds — the reason-less `match_passed` is the matched-candidate card's own record (`matched-candidates.ts`), never a candidacy transition. */
  kind: MatchDeclineReasonKind;
  /** Free-text rationale — mandatory (non-empty) for `company_unfit`. */
  note?: string;
  /** `timing_not_now` only: suppress until this instant. */
  resumeAt?: Date;
}

export interface TransitionCandidacyInput {
  candidacyId: string;
  to: CandidacyState;
  /** Opaque `subject_token` of the actor driving the transition, if any. */
  actorToken?: string;
  occurredAt?: Date;
  /**
   * Conversion details, read only when `to === "converted"`. Providing them on any other transition throws
   * {@link EmploymentInputError} — a typed validation error, never a silent ignore.
   */
  employment?: TransitionCandidacyEmploymentInput;
  /**
   * Reasoned-decline details, read only when `to === "declined"` (the {@link EmploymentInputError} shape:
   * providing them on any other transition throws {@link DeclineInputError}). When present, the transition
   * and the `match_declines` suppression record are written ATOMICALLY (`registerMatchDeclineCore` rides
   * this transaction — ADR-0137: the reasoned record is the suppression). When absent, a `declined`
   * transition keeps ADR-0136's behavior — immediate release, no suppression — the deliberate non-web gap.
   */
  decline?: TransitionCandidacyDeclineInput;
  /**
   * Only document decisions may carry these answers. Validate against the job's current
   * form inside the transaction so a refusal rolls back the entire transition.
   */
  docDecision?: DocDecisionInput;
}

export interface TransitionCandidacyResult {
  candidacy: CandidacyRow;
  transition: CandidacyTransition;
  /** The `match_outcomes` row the capture mapping emitted, when any. */
  outcome: MatchOutcome | null;
  /** The employment record a `converted` transition created; `null` otherwise. */
  employment: EmploymentRow | null;
  /** The `candidacy_stage_changed` publish result for the candidate. */
  notifications: PublishNotificationResult[];
  /**
   * False when the post-commit `candidacy_stage_changed` publish failed. The
   * transition stands; re-issue with
   * {@link publishCandidacyTransitionNotifications} — the dedupe key (the
   * transition id) makes that idempotent.
   */
  notificationsPublished: boolean;
}

function parseTransitionInput(input: TransitionCandidacyInput) {
  const to = candidacyStateSchema.parse(input.to);
  // Never silently ignore conversion details on a non-conversion transition; that is a caller bug.
  if (input.employment !== undefined && to !== "converted") {
    throw new EmploymentInputError(to);
  }
  const end = input.employment?.endPriorEmployment;
  if (
    end !== undefined &&
    !validHireDates(endPriorEmploymentSchema.parse(end), input.employment?.startDate)
  ) {
    throw new EmploymentConflictError();
  }
  // Same posture for decline details on a non-decline transition.
  if (input.decline !== undefined && to !== "declined") {
    throw new DeclineInputError(to);
  }
  // Same posture for the doc-stage recording on a non-decision target; the
  // from-side of the arm is checked inside the transaction, on the locked row.
  const isDocDecisionOutsideArm =
    input.docDecision !== undefined && to !== "screening_passed" && to !== "declined";
  if (isDocDecisionOutsideArm) {
    throw new DocDecisionInputError(`to = "${to}"`);
  }
  // Contract first (ADR-0065): a malformed recording is a caller bug and a
  // ZodError — an empty-string note or oversized answer never reaches the row.
  const docDecision =
    input.docDecision === undefined ? undefined : docDecisionInputSchema.parse(input.docDecision);
  const coreInput =
    docDecision === undefined
      ? input
      : ({ ...input, docDecision } satisfies TransitionCandidacyInput);
  return { to, coreInput };
}

/**
 * Move a candidacy to `to` — the single writer of the candidacy machine, generic over every state so all
 * callers reuse it unchanged. In one `withTransaction` transaction, and in order:
 *
 * 1. Loads the candidacy `FOR UPDATE` in the caller's organization; nonexistent, cross-organization, and garbage ids are
 *    one indistinguishable typed refusal.
 * 2. Refuses a non-edge of `canTransitionCandidacy` (backward, self, from a terminal) with
 *    {@link InvalidCandidacyTransitionError}.
 * 3. On success, atomically updates `state` and `state_changed_at`, appends exactly one
 *    `candidacy_transitions` row, and emits the capture row dictated by `CANDIDACY_CAPTURE_MAP`.
 * 4. For `converted`, inserts the `employments` row in the same transaction. A person already holding an
 *    active tenure in the organization requires a staff decision to end that specific tenure.
 *
 * After commit, publishes one `candidacy_stage_changed` notification to the candidate (subject = the candidacy,
 * `dedupeKey` = the transition id — every transition is its own event). The stage values are deliberately NOT
 * in the delivery row (no-payload lock, ADR-0068): readers fetch the current state through the candidacy read
 * faces. A publish failure never throws and never unwrites the transition — it flags `notificationsPublished:
 * false`; re-issue with {@link publishCandidacyTransitionNotifications}. (Negative-outcome counterpart
 * notifications stay out under ADR-0084; this kind tells the candidate about their own candidacy.)
 */
export async function transitionCandidacy(
  db: AnyDb | Transaction,
  viewer: PersonRecordViewer & { personId?: string | null },
  input: TransitionCandidacyInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<TransitionCandidacyResult> {
  const { to, coreInput } = parseTransitionInput(input);
  let written: Omit<TransitionCandidacyResult, "notifications" | "notificationsPublished">;
  try {
    written = await transitionCandidacyCore(db, viewer, coreInput, to, channels);
  } catch (error) {
    // The partial-unique backstop: a concurrent conversion lost the active-
    // tenure race — same typed refusal as the in-transaction check.
    if (isUniqueViolation(error, "employments_active_unique")) {
      throw new EmploymentConflictError();
    }
    throw error;
  }
  // Use the transition's employer regardless of who initiated it. The transition is
  // committed, so report notification failure without throwing.
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "transitionCandidacy",
    () =>
      publishCandidacyTransitionNotifications(
        db,
        { organizationId: written.transition.organizationId },
        written.transition.id,
        channels,
      ),
  );
  return { ...written, notifications, notificationsPublished };
}

/** Who ends a selection: the person it is with, or the company's staff. */
export type SelectionEnder =
  | { side: "candidate"; personId: string }
  | { side: "staff"; organizationId: string };

/** The selection an end names: a person's on a job, or the one on agreed terms (their person is the terms' own). */
export type EndedSelection =
  | { kind: "job"; jobId: string; personId: string }
  | { kind: "agreement"; agreementId: string };

export interface EndSelectionInput {
  /** The selection that ends. */
  seat: EndedSelection;
  /** Opaque `subject_token` of the actor, recorded on the transition. */
  actorToken?: string;
  occurredAt?: Date;
  /** The company's reason, written with the end (ADR-0137); refused for the person. */
  decline?: TransitionCandidacyDeclineInput;
}

export interface EndSelectionResult extends TransitionCandidacyResult {
  /** true ⇔ the seat held no selection record and this call opened the one it ended. */
  opened: boolean;
}

/** One selection as {@link endSelection} found it, read under the pair's lock. */
interface StandingSelection {
  organizationId: string;
  personId: string;
  seat: RequisitionSeat;
  /** The start of the selection: the start of a record that the end has to open. */
  startedAt: Date;
}

/**
 * The agreed terms the ender may end, under the pair's lock. Unknown terms,
 * terms of another person or organization, an answer other than `proceed`, an
 * erased person and terms whose chat the sharing clock closed are ONE refusal
 * (`agreement_not_available`): closed terms are no selection any more, and the
 * refusal is no existence oracle.
 */
async function standingTerms(
  tx: Transaction,
  ender: SelectionEnder,
  agreementId: string,
): Promise<StandingSelection> {
  if (!UUID_PATTERN.test(agreementId)) refuse("agreement_not_available");
  const [agreement] = await tx
    .select({
      organizationId: agreements.organizationId,
      personId: agreements.personId,
      threadId: agreements.threadId,
      answeredAt: agreements.answeredAt,
      subjectToken: persons.subjectToken,
    })
    .from(agreements)
    .innerJoin(persons, eq(persons.id, agreements.personId))
    .where(
      and(
        eq(agreements.id, agreementId),
        eq(agreements.answer, "proceed"),
        ender.side === "candidate"
          ? eq(agreements.personId, ender.personId)
          : eq(agreements.organizationId, ender.organizationId),
      ),
    )
    .limit(1);
  if (
    agreement === undefined ||
    agreement.personId === null ||
    agreement.threadId === null ||
    agreement.answeredAt === null
  ) {
    refuse("agreement_not_available");
  }
  await lockInterestPair(tx, agreement.organizationId, agreement.subjectToken);
  if (!(await holdPersonRow(tx, agreement.personId))) refuse("agreement_not_available");
  // The closing sweep can close the chat while we wait for the pair. Closing
  // just the candidate account can clear the agreement but keep the person.
  const [chat] = await tx
    .select({ closedAt: threads.closedAt })
    .from(threads)
    .innerJoin(agreements, eq(agreements.threadId, threads.id))
    .where(
      and(
        eq(threads.id, agreement.threadId),
        eq(agreements.id, agreementId),
        eq(agreements.personId, agreement.personId),
      ),
    )
    .limit(1);
  if (chat === undefined || chat.closedAt !== null) refuse("agreement_not_available");
  return {
    organizationId: agreement.organizationId,
    personId: agreement.personId,
    seat: { kind: "agreement", agreementId },
    startedAt: agreement.answeredAt,
  };
}

/**
 * The mutual interest in a job the ender may end the selection of, under the
 * pair's lock. An unknown job, a job of another organization, another person's
 * selection, a missing candidate and a pair that is not mutual are ONE refusal
 * (`job_not_available`). No open chat is asked for: a pair that is mutual on a
 * job without a record is never closed, and one from before every mutual
 * interest opened a chat (ADR-0142) has none.
 */
async function standingMutualInterest(
  tx: Transaction,
  ender: SelectionEnder,
  { jobId, personId }: { jobId: string; personId: string },
): Promise<StandingSelection> {
  const isOwn = ender.side === "staff" || ender.personId === personId;
  if (!UUID_PATTERN.test(jobId) || !UUID_PATTERN.test(personId) || !isOwn) {
    refuse("job_not_available");
  }
  const [job] = await tx
    .select({ organizationId: jobs.organizationId })
    .from(jobs)
    .where(
      and(
        eq(jobs.id, jobId),
        ...(ender.side === "staff" ? [eq(jobs.organizationId, ender.organizationId)] : []),
      ),
    )
    .limit(1);
  const [person] = await tx
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1);
  if (job === undefined || person === undefined) refuse("job_not_available");
  await lockInterestPair(tx, job.organizationId, person.subjectToken);
  if (ender.side === "staff") {
    if (!(await holdPersonRow(tx, personId))) refuse("job_not_available");
    // Closing a candidate account can leave the staff identity and its
    // mutual interest history intact. Check again after waiting for the
    // person so that history cannot reopen a selection for a staff-only account.
    if (!(await hasCandidateAccount(tx, personId)) && (await holdsOrganizationSeat(tx, personId))) {
      refuse("job_not_available");
    }
  }
  const pairRows = await tx
    .select()
    .from(interests)
    .where(
      and(
        eq(interests.organizationId, job.organizationId),
        eq(interests.personToken, person.subjectToken),
        eq(interests.jobId, jobId),
      ),
    );
  const startedAt = mutualSince(pairRows.map(toInterestEvent));
  if (startedAt === null) refuse("job_not_available");
  return {
    organizationId: job.organizationId,
    personId,
    seat: { kind: "job", jobId },
    startedAt,
  };
}

/** When the person showed interest in the job again after withdrawing; null when no renewal stands. */
async function renewedInterestAt(
  db: AnyDb | Transaction,
  input: { personId: string; jobId: string },
): Promise<Date | null> {
  const [selection] = await listWithdrawnSelections(db, {
    personIds: [input.personId],
    jobIds: [input.jobId],
  });
  return selection?.renewedAt ?? null;
}

/**
 * End one selection: the person withdraws (`withdrawn`), the company passes
 * (`declined`). The act stands from the selection's start on — mutual interest
 * in a job, or the person's `proceed` to agreed terms that belong to no job
 * (ADR-0229) — also before the company proposed an interview, when the seat
 * holds no selection record yet. Mutual interest is not undone by it: no
 * `interests` row is written, and the pair still reads as mutual (D-059). Both
 * ends are terminal for the record (ADR-0138). On a job only the company's end
 * has a caller.
 *
 * Take the pair's lock first. When staff pass on a job or either side ends
 * agreed terms, protect the person before locking the seat and the selection
 * record. A first record needs the person for its foreign key even when
 * the company gives no reason or the person withdraws.
 *
 * 1. Reads the selection as the ender's own and takes the pair's lock, so the
 *    two sides' ends and the closing sweep run one after another
 *    ({@link standingTerms}, {@link standingMutualInterest}).
 * 2. Locks the seat row when it exists (the lock of {@link ensureCandidacyCore})
 *    and reads the person's records on it. A running record is ended in place.
 *    A seat whose records have all ended refuses as a repeated end of a record
 *    does ({@link InvalidCandidacyTransitionError}) and writes nothing, so the
 *    instant the 14 days count from never moves. A seat with no record, or
 *    one the person withdrew from and then showed interest in again, gets
 *    one through {@link ensureCandidacyCore}, opened at the selection's start
 *    and ended at once through the machine's one writer. Opening publishes
 *    nothing. Such a record ends also on a job that is on hold, filled or
 *    closed, and without the required questions of the document screening,
 *    because no screening took place; a record that already ran keeps the
 *    questions.
 *
 * Every row is the existing writer's: the state and its instant, the
 * transition with the actor, the `withdrawn` / `declined` outcome and, with
 * `decline`, the reasoned record, which holds the job back from the person and
 * suppresses nothing on agreed terms. After commit the person is told of a
 * company's pass as of any other (`candidacy_stage_changed`); the company is
 * told nothing of a withdrawal (ADR-0084) and reads the state on the seat.
 *
 * Whether THIS staff member may act on the seat is the caller's read (the
 * job's visibility, `readAgreementSeatAs`), as for every other staff write on
 * a record.
 */
export async function endSelection(
  db: AnyDb | Transaction,
  ender: SelectionEnder,
  input: EndSelectionInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<EndSelectionResult> {
  const to: CandidacyState = ender.side === "candidate" ? "withdrawn" : "declined";
  if (input.decline !== undefined && to !== "declined") {
    throw new DeclineInputError(to);
  }
  const viewer: PersonRecordViewer =
    ender.side === "candidate" ? CANDIDATE_VIEWER : staffRecordViewer(ender);
  const written = await withTransaction(db, async (tx) => {
    const { organizationId, personId, seat, startedAt } =
      input.seat.kind === "job"
        ? await standingMutualInterest(tx, ender, input.seat)
        : await standingTerms(tx, ender, input.seat.agreementId);
    const context: DisclosureContext = { organizationId };

    const [seatRow] = await tx
      .select({ id: requisitions.id })
      .from(requisitions)
      .where(
        and(
          eq(requisitions.organizationId, organizationId),
          seat.kind === "job"
            ? eq(requisitions.jobId, seat.jobId)
            : eq(requisitions.agreementId, seat.agreementId),
        ),
      )
      .limit(1)
      .for("no key update");
    const records =
      seatRow === undefined
        ? []
        : await tx
            .select({ id: candidacies.id, state: candidacies.state })
            .from(candidacies)
            .where(
              and(
                eq(candidacies.organizationId, organizationId),
                eq(candidacies.requisitionId, seatRow.id),
                eq(candidacies.personId, personId),
              ),
            )
            .orderBy(desc(candidacies.stateChangedAt), desc(candidacies.id));
    const running = records.find((record) =>
      (ACTIVE_CANDIDACY_STATES as readonly CandidacyState[]).includes(record.state),
    );
    let candidacyId: string;
    let opened = false;
    if (running !== undefined) {
      candidacyId = running.id;
    } else {
      const [latest] = records;
      const renewedAt =
        latest === undefined || seat.kind !== "job"
          ? null
          : await renewedInterestAt(tx, { personId, jobId: seat.jobId });
      if (latest !== undefined && renewedAt === null) {
        // Every record on the seat has ended: a repeated end, by either side.
        throw new InvalidCandidacyTransitionError(latest.state, to);
      }
      const ensured = await ensureCandidacyCore(tx, context, {
        personId,
        seat,
        occurredAt: renewedAt ?? startedAt,
        onlyToBeEnded: true,
      });
      candidacyId = ensured.candidacy.id;
      opened = ensured.opened;
    }
    const transition = await transitionCandidacyCore(
      tx,
      viewer,
      {
        candidacyId,
        to,
        ...(input.actorToken !== undefined && { actorToken: input.actorToken }),
        ...(input.occurredAt !== undefined && { occurredAt: input.occurredAt }),
        ...(input.decline !== undefined && { decline: input.decline }),
      },
      to,
      channels,
      { withoutScreening: opened },
    );
    return { ...transition, opened };
  });
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "endSelection",
    () =>
      publishCandidacyTransitionNotifications(
        db,
        { organizationId: written.transition.organizationId },
        written.transition.id,
        channels,
      ),
  );
  return { ...written, notifications, notificationsPublished };
}

/** The selection on one agreed terms of a chat — what both sides' chat pages say of it. */
export interface AgreedTermsSelection {
  agreementId: string;
  /** When the person answered `proceed` — the start of the selection on the terms. */
  agreedAt: Date;
  /**
   * The state of the seat's selection record — the running one, else the
   * newest; null while the seat holds none (no interview was proposed yet).
   */
  state: CandidacyState | null;
  /** The selection still runs: no record yet, or a record in an active state. */
  running: boolean;
  /**
   * A completed interview of the running record still waits for the
   * company's result, before any offer — the interview's own "Pass" records
   * the result and the end together (D-069).
   */
  awaitsResult: boolean;
}

/**
 * The agreed terms of ONE chat with the state of the selection on each,
 * newest agreement first — the current topic's and every earlier topic's
 * alike: a chat that moved on to a job keeps the selections on its earlier
 * terms running. Only terms the person answered `proceed`. `organizationId`
 * narrows a staff read to its own organization; the candidate's read is
 * keyed by the person. Which of the seats exist for one staff member is the
 * caller's filter (`readAgreementSeatAs`).
 */
export async function listAgreedTermsSelections(
  db: AnyDb | Transaction,
  input: { threadId: string; personId: string; organizationId?: string },
): Promise<AgreedTermsSelection[]> {
  if (!UUID_PATTERN.test(input.threadId) || !UUID_PATTERN.test(input.personId)) return [];
  const terms = await db
    .select({
      agreementId: agreements.id,
      organizationId: agreements.organizationId,
      agreedAt: agreements.answeredAt,
    })
    .from(agreements)
    .where(
      and(
        eq(agreements.threadId, input.threadId),
        eq(agreements.personId, input.personId),
        eq(agreements.answer, "proceed"),
        isNotNull(agreements.answeredAt),
        ...(input.organizationId === undefined
          ? []
          : [eq(agreements.organizationId, input.organizationId)]),
      ),
    )
    .orderBy(desc(agreements.answeredAt), desc(agreements.id));
  if (terms.length === 0) return [];
  const records = await db
    .select({
      agreementId: requisitions.agreementId,
      state: candidacies.state,
      awaitsResult: sql<boolean>`EXISTS (
        SELECT 1 FROM ${interviewSlots}
        WHERE ${interviewDoneSlotConditions(sql`${candidacies.organizationId}`, sql`${candidacies.id}`)}
          AND ${interviewSlots.employerVerdict} IS NULL
      )`,
    })
    .from(candidacies)
    .innerJoin(
      requisitions,
      and(
        eq(requisitions.id, candidacies.requisitionId),
        eq(requisitions.organizationId, candidacies.organizationId),
      ),
    )
    .where(
      and(
        eq(candidacies.personId, input.personId),
        inArray(
          requisitions.agreementId,
          terms.map((row) => row.agreementId),
        ),
      ),
    )
    .orderBy(desc(candidacies.stateChangedAt), desc(candidacies.id));
  const isActive = (state: CandidacyState) =>
    (ACTIVE_CANDIDACY_STATES as readonly CandidacyState[]).includes(state);
  return terms.flatMap((row) => {
    if (row.agreedAt === null) return [];
    const onSeat = records.filter((record) => record.agreementId === row.agreementId);
    // The running record speaks for the seat; with none, the newest one.
    const record = onSeat.find((entry) => isActive(entry.state)) ?? onSeat[0];
    const running = record === undefined || isActive(record.state);
    return [
      {
        agreementId: row.agreementId,
        agreedAt: row.agreedAt,
        state: record?.state ?? null,
        running,
        awaitsResult:
          record?.awaitsResult === true &&
          (PRE_OFFER_CANDIDACY_STATES as readonly CandidacyState[]).includes(record.state),
      },
    ];
  });
}

/** One job that a person and a company both want to talk about, without an interview proposed. */
export interface MutualJobSelection {
  jobId: string;
  jobTitle: string;
  /** When the later of the two sides said yes (`mutualSince`), or when the person renewed their interest. */
  mutualSince: Date;
  /** How the selection ended before an interview was proposed; null while nobody ended it. */
  state: Extract<CandidacyState, "declined" | "withdrawn"> | null;
}

/**
 * The jobs among `jobIds` on which the pair is mutual and no selection has
 * run, in the order of `jobIds`: the newest record is absent, or was opened
 * only to be ended, or the person withdrew from it and then showed interest
 * again. A job with any other record is its record's to say. Only
 * the jobs that exist for the staff viewer (ADR-0149).
 */
export async function listMutualJobSelections(
  db: AnyDb | Transaction,
  viewer: { personId: string | null },
  input: { organizationId: string; personId: string; jobIds: readonly string[] },
): Promise<MutualJobSelection[]> {
  if (input.jobIds.length === 0) return [];
  const rows = await db
    .select({ interest: interests, jobTitle: jobs.title })
    .from(interests)
    .innerJoin(persons, eq(persons.subjectToken, interests.personToken))
    .innerJoin(jobs, eq(jobs.id, interests.jobId))
    .where(
      and(
        eq(persons.id, input.personId),
        eq(interests.organizationId, input.organizationId),
        eq(jobs.organizationId, input.organizationId),
        inArray(interests.jobId, [...input.jobIds]),
        jobVisibilityCondition({ side: "staff", personId: viewer.personId }),
      ),
    );
  if (rows.length === 0) return [];
  const records = await db
    .select({
      jobId: requisitions.jobId,
      state: candidacies.state,
      openedOnlyToBeEnded: openedOnlyToBeEndedSql(),
    })
    .from(candidacies)
    .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
    .where(
      and(
        eq(candidacies.organizationId, input.organizationId),
        eq(candidacies.personId, input.personId),
        inArray(requisitions.jobId, [...input.jobIds]),
      ),
    )
    .orderBy(desc(candidacies.stateChangedAt), desc(candidacies.id));
  const withdrawn = await listWithdrawnSelections(db, {
    personIds: [input.personId],
    jobIds: input.jobIds,
  });
  return input.jobIds.flatMap((jobId) => {
    const ofJob = rows.filter((row) => row.interest.jobId === jobId);
    const since = mutualSince(ofJob.map((row) => toInterestEvent(row.interest)));
    const jobTitle = ofJob[0]?.jobTitle;
    if (since === null || jobTitle === undefined) return [];
    const renewedAt = withdrawn.find((selection) => selection.jobId === jobId)?.renewedAt ?? null;
    if (renewedAt !== null) return [{ jobId, jobTitle, mutualSince: renewedAt, state: null }];
    const newest = records.find((record) => record.jobId === jobId);
    const state = newest?.state ?? null;
    if (newest?.openedOnlyToBeEnded === false) return [];
    if (state !== null && state !== "declined" && state !== "withdrawn") return [];
    return [{ jobId, jobTitle, mutualSince: since, state }];
  });
}

/** Send-time facts of one transition — the arm and the room keys the external copy/landing need. */
export interface CandidacyTransitionFacts {
  toState: CandidacyState;
  candidacyId: string;
  /** The seat's job; null when the transition happened on the agreed terms (ADR-0229). */
  jobId: string | null;
  /** The seat's agreed terms; null on a job seat. */
  agreementId: string | null;
}

/**
 * Re-read one `candidacy_transitions` row for the outbound leg's
 * render-at-send step (ADR-0068/0147): the arm-split external copy and the
 * engagement landing derive from the CURRENT row, never a queued payload.
 * `_organizationId` is not read: the scope is the unguessable transition id
 * that the delivery row itself carries.
 * Nonexistent and garbage ids read one `null`.
 */
export async function getCandidacyTransitionFacts(
  db: AnyDb | Transaction,
  _organizationId: string,
  transitionId: string,
): Promise<CandidacyTransitionFacts | null> {
  if (!UUID_PATTERN.test(transitionId)) return null;
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({
        toState: candidacyTransitions.toState,
        candidacyId: candidacyTransitions.candidacyId,
        jobId: candidacyTransitions.jobId,
        agreementId: candidacyTransitions.agreementId,
      })
      .from(candidacyTransitions)
      .where(eq(candidacyTransitions.id, transitionId))
      .limit(1);
    return row ?? null;
  });
}

/**
 * One candidacy's job id — the engagement-room key a candidacy-subject
 * notification lands on. Bounded send-time lookup; unresolvable reads `null`
 * (the caller falls back to a static landing, never a broken link).
 * `_organizationId` is unused for the same reason as
 * {@link getCandidacyTransitionFacts}: the scope is the delivery row's own
 * subject ref.
 */
export async function getCandidacyJobId(
  db: AnyDb | Transaction,
  _organizationId: string,
  candidacyId: string,
): Promise<string | null> {
  if (!UUID_PATTERN.test(candidacyId)) return null;
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ jobId: requisitions.jobId })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(eq(candidacies.id, candidacyId))
      .limit(1);
    return row?.jobId ?? null;
  });
}

/**
 * The chat of the agreed terms a candidacy hangs off (ADR-0229): the door
 * the employer-side interview-completion notifications land on when the seat
 * names no job (D-069). Null on a job seat, on an agreement recorded before
 * any chat, or for an unknown candidacy — the caller falls back.
 */
export async function getCandidacyAgreementThreadId(
  db: AnyDb | Transaction,
  organizationId: string,
  candidacyId: string,
): Promise<string | null> {
  if (!UUID_PATTERN.test(candidacyId)) return null;
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ threadId: agreements.threadId })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .innerJoin(agreements, eq(agreements.id, requisitions.agreementId))
      .where(and(eq(candidacies.id, candidacyId), eq(candidacies.organizationId, organizationId)))
      .limit(1);
    return row?.threadId ?? null;
  });
}

/**
 * Publish (or re-publish) a transition's notifications — `transitionCandidacy`'s notify step, exported as the
 * retry path for a failed dispatch. One leg rides the re-issue path, idempotent via its dedupe key:
 *
 * - `candidacy_stage_changed`: one notification to the candidacy's candidate, with the candidacy as subject and
 *   the transition id as `dedupeKey`. Channels are arm-selected (ADR-0147): announcement arms (progress, the
 *   candidate's own action) drop email/push; the offered/declined WORK arms keep every channel.
 *
 * A transition can put a candidacy in the advance queue immediately. For
 * example, an assigned job owner can see a move from `screening_passed` to
 * `offered` right away if the supplied `occurredAt` already meets the stall
 * threshold and no confirmed slot awaits an employer verdict. The queue
 * tests the stored time in `conversionNudgeConditions` in `decision-queue.ts`.
 *
 * This publisher sends no `candidacy_advance_pending`. Two periodic scans
 * publish it. `publishConversionNudgeNotifications` checks stalled offers
 * and acceptances. `publishInterviewCompletionNotifications` checks
 * completed interviews before an offer.
 */
export async function publishCandidacyTransitionNotifications(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  transitionId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  return await withTransaction(db, async (tx) => {
    const [transition] = await tx
      .select()
      .from(candidacyTransitions)
      .where(
        and(
          eq(candidacyTransitions.id, transitionId),
          eq(candidacyTransitions.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (transition === undefined) {
      throw new RangeError("no such candidacy transition in this organization");
    }
    // Arm-selected channels (ADR-0147): only a WORK arm of the target-state
    // canon rides the human channels — an announcement arm (progress, the
    // candidate's own action) publishes without email/push. The arm is known
    // only HERE (`participates` sees the kind alone), so the fire point
    // selects — the documented-at-fire-point exception shape ADR-0106
    // established for `webhook_endpoint_disabled`.
    const stageChannels =
      NOTIFICATION_WORK_CLASS.candidacy_stage_changed[transition.toState] === "announcement"
        ? channels.filter(
            (channel) =>
              !(NOTIFICATION_EXTERNAL_CHANNELS as readonly string[]).includes(channel.name),
          )
        : channels;
    const results: PublishNotificationResult[] = [
      await publishNotification(
        tx,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          kind: "candidacy_stage_changed",
          organizationId: context.organizationId,
          recipientToken: transition.subjectToken,
          addressedTo: "candidate",
          subject: { kind: "candidacy", ref: transition.candidacyId },
          dedupeKey: transition.id,
          occurredAt: transition.occurredAt,
        },
        stageChannels,
      ),
    ];
    // Even when the transition makes a decision visible immediately,
    // the periodic scans handle `candidacy_advance_pending`.
    return results;
  });
}

function isInterviewPassedReach(to: CandidacyState) {
  return to === "offered" || to === "accepted" || to === "converted";
}

/**
 * The employment that this viewer may end as it registers the next hire. Both
 * selections must be visible together, even if the old posting has closed. An
 * unbound key (`personId: null`) is no member of staff, so it is given none.
 */
export async function priorEmploymentFor(
  tx: Transaction,
  current: CandidacyRow,
  viewer: JobPostingViewer,
) {
  if (viewer.side !== "staff" || viewer.personId === null || current.state !== "accepted") return;
  const visible = seatRecordVisibleSql(viewer, current.organizationId, {
    jobId: sql`${requisitions.jobId}`,
    agreementId: sql`${requisitions.agreementId}`,
  });
  const visibleSeats = tx
    .select({ id: requisitions.id })
    .from(requisitions)
    .where(and(eq(requisitions.organizationId, current.organizationId), visible));
  const [prior] = await tx
    .select({ id: employments.id, startDate: employments.startDate })
    .from(employments)
    .innerJoin(candidacies, eq(candidacies.id, employments.candidacyId))
    .where(
      and(
        eq(employments.organizationId, current.organizationId),
        eq(employments.personId, current.personId),
        eq(employments.state, "active"),
        eq(candidacies.organizationId, current.organizationId),
        eq(candidacies.personId, current.personId),
        eq(candidacies.state, "converted"),
        inArray(candidacies.requisitionId, visibleSeats),
        inArray(sql`${current.requisitionId}::uuid`, visibleSeats),
      ),
    );
  return prior;
}

async function transitionCandidacyCore(
  db: AnyDb | Transaction,
  viewer: PersonRecordViewer & { personId?: string | null },
  input: TransitionCandidacyInput,
  to: CandidacyState,
  channels: readonly NotificationChannel[] = defaultChannels(),
  /** `withoutScreening`: the record was opened by this same write, so no document screening took place on it. */
  { withoutScreening = false }: { withoutScreening?: boolean } = {},
): Promise<Omit<TransitionCandidacyResult, "notifications" | "notificationsPublished">> {
  return await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(input.candidacyId)) refuse("candidacy_not_found");
    const visible = and(
      eq(candidacies.id, input.candidacyId),
      personRecordOrganizationCondition(viewer, candidacies.organizationId),
    );
    // Erasure takes the person before the candidacy. Take the lock that
    // the reason's foreign key needs now, before locking the candidacy.
    if (input.decline !== undefined) {
      const [person] = await tx
        .select({ id: persons.id })
        .from(candidacies)
        .innerJoin(persons, eq(persons.id, candidacies.personId))
        .where(visible)
        .for("key share", { of: persons });
      if (person === undefined) refuse("candidacy_not_found");
    }
    const [current] = await tx.select().from(candidacies).where(visible).limit(1).for("update");
    if (current === undefined) refuse("candidacy_not_found");
    // Everything this transaction WRITES belongs to the candidacy's own
    // employer, not to whoever moved it: the staff viewer's own
    // organization and the row's are the same by the lock above, and the
    // candidate viewer has none to offer.
    const context: DisclosureContext = { organizationId: current.organizationId };

    if (!canTransitionCandidacy({ from: current.state, to })) {
      throw new InvalidCandidacyTransitionError(current.state, to);
    }

    // Everything the transition emits is driven by the typed map.
    const mapping = CANDIDACY_CAPTURE_MAP[to];

    // The capture axes: the candidacy's person as an opaque token and the
    // requisition's seat — the job, or the agreed terms (ADR-0229). Both
    // resolve — the candidacy row cascades with them. Every capture and
    // ledger row this transaction writes spreads the seat's two columns
    // through `seatColumns`; the employment's employer axis is the
    // candidacy's own organization (the same as the seat's, by the lock).
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, current.personId))
      .limit(1);
    const [seatRow] = await tx
      .select({ jobId: requisitions.jobId, agreementId: requisitions.agreementId })
      .from(requisitions)
      .where(eq(requisitions.id, current.requisitionId))
      .limit(1);
    if (person === undefined || seatRow === undefined) {
      throw new Error(`candidacy ${current.id} lost its person or requisition`);
    }
    const seat = seatOf(seatRow);

    // Refuse an ambiguous tenure before any write: the row lock makes the
    // check race-safe beside the partial unique `employments_active_unique`.
    const isEmploymentStep = to === "converted";
    if (isEmploymentStep) {
      const [priorActive] = await tx
        .select()
        .from(employments)
        .where(
          and(
            eq(employments.organizationId, context.organizationId),
            eq(employments.personId, current.personId),
            eq(employments.state, "active"),
          ),
        )
        .limit(1)
        .for("update");
      const end = input.employment?.endPriorEmployment;
      if (end === undefined) {
        if (priorActive) throw new EmploymentConflictError();
      } else {
        if (
          priorActive?.id !== end.id ||
          end.endDate < priorActive.startDate ||
          viewer.side !== "staff" ||
          viewer.personId == null
        )
          throw new EmploymentConflictError();
        const staff = { side: "staff" as const, personId: viewer.personId };
        if ((await priorEmploymentFor(tx, current, staff))?.id !== end.id)
          throw new EmploymentConflictError();
        const ended = await tx
          .update(employments)
          .set({ state: "ended", endDate: end.endDate, endReason: end.reason })
          .where(and(eq(employments.id, end.id), eq(employments.state, "active")))
          .returning({ id: employments.id });
        if (ended.length !== 1) throw new EmploymentConflictError();
      }
    }

    const occurredAt = input.occurredAt ?? new Date();
    const [updated] = await tx
      .update(candidacies)
      .set({ state: to, stateChangedAt: occurredAt, updatedAt: new Date() })
      .where(eq(candidacies.id, current.id))
      .returning();
    if (updated === undefined) {
      throw new Error("candidacy transition updated no row");
    }

    const [transition] = await tx
      .insert(candidacyTransitions)
      .values({
        organizationId: context.organizationId,
        provenance: "provided",
        occurredAt,
        candidacyId: current.id,
        subjectToken: person.subjectToken,
        ...seatColumns(seat),
        fromState: current.state,
        toState: to,
        actorToken: input.actorToken ?? null,
      })
      .returning();
    if (transition === undefined) {
      throw new Error("candidacy transition insert returned no row");
    }

    // The deciding staff person behind `actorToken`, for the reasoned-decline
    // record (`match_declines`) that attributes its decision.
    const resolveDecidedBy = async (): Promise<string | undefined> => {
      if (input.actorToken === undefined) return undefined;
      const [actor] = await tx
        .select({ id: persons.id })
        .from(persons)
        .where(eq(persons.subjectToken, input.actorToken))
        .limit(1);
      return actor?.id;
    };

    // The reasoned-decline composition (ADR-0137): when the caller supplies a
    // reason, the suppression record rides THIS transaction — the terminal
    // transition and the reasoned record land or fail together (kind-specific
    // requirement refusals roll the whole transition back). On a job seat the
    // record, not the transition, is what suppresses future matches; on the
    // agreed terms it is the canon's record of the decision to decline and
    // suppresses nothing (the eligibility readers key on jobs).
    if (to === "declined" && input.decline !== undefined) {
      const decidedBy = await resolveDecidedBy();
      await registerMatchDeclineCore(tx, context, {
        personId: current.personId,
        seat,
        kind: input.decline.kind,
        ...(input.decline.note !== undefined && { note: input.decline.note }),
        ...(input.decline.resumeAt !== undefined && { resumeAt: input.decline.resumeAt }),
        ...(decidedBy !== undefined && { decidedBy }),
      });
    }

    // Enforce required document answers here for every caller. A validation error must
    // roll back the transition and its record together.
    const docArm =
      !withoutScreening &&
      current.state === "applied" &&
      (to === "screening_passed" || to === "declined");
    if (input.docDecision !== undefined && !docArm) {
      throw new DocDecisionInputError(`from = "${current.state}"`);
    }
    if (docArm) {
      // The doc lane's aspects are the posting's; the agreed terms declare
      // none, so a supplied answer is dropped past the definitions' length —
      // the same as a posting that defines no doc aspect.
      const aspects =
        seat.kind === "job"
          ? await aspectsForEvaluationRequest(tx, context, seat.jobId, "doc")
          : [];
      const aspectAnswers = holdAnswersToAspects(
        aspects,
        input.docDecision?.aspectAnswers ?? [],
        input.docDecision?.aspectLabels,
      );
      await appendCandidacyDecisionRecord(tx, context, {
        candidacyId: current.id,
        seat,
        personId: current.personId,
        stage: "doc",
        aspectAnswers,
        decidingNote: input.docDecision?.decidingNote ?? null,
        handoffNote: input.docDecision?.handoffNote ?? null,
        createdAt: occurredAt,
      });
    }

    // The pair closure: entering offered/accepted implies the completed
    // interview PASSED, so the entry stamps `passed` on the candidacy's every
    // completed (INTERVIEW_DONE), still-unverdicted confirmed slot in the SAME
    // transaction — the pair reading always closes on the slot row, whichever
    // verb moved the stage (the unfiltered UPDATE closes ALL such rows, so no
    // undecided past slot survives the stage move). Idempotent by the
    // `employer_verdict IS NULL`
    // predicate (an already-recorded verdict is never overwritten here). This
    // is the ONE audited second writer of `interview_slots` (the
    // `pipeline.ts`/`staff-invitations.ts` precedent — see
    // CHOKE_WRITE_PROTECTION); the verdict verbs stay `interview-slots.ts`'s.
    if (to === "offered" || to === "accepted") {
      await tx
        .update(interviewSlots)
        .set({ employerVerdict: "passed", employerVerdictAt: occurredAt, updatedAt: new Date() })
        .where(
          and(
            interviewDoneSlotConditions(context.organizationId, sql`${current.id}::uuid`),
            isNull(interviewSlots.employerVerdict),
          ),
        );
    }

    if (isInterviewPassedReach(to)) {
      // Offered-and-beyond reach is the interview_passed milestone (ADR-0159)
      // — forward jumps included, which is exactly why the hook rides the
      // transition writer and not the verdict verbs alone.
      await recordMaterialAutoOpens(
        tx,
        context,
        {
          personId: current.personId,
          seat,
          reachedMilestone: "interview_passed",
          trigger: "interview_passed",
          // The name's request at `offered` is the one filed below.
          nameHasItsOwnRequest: to === "offered",
        },
        channels,
      );
    }

    // Check identity after the milestone, which can disclose the candidate's
    // name (ADR-0200). If it is still private at `offered`, the platform
    // tries to file a request. At most one offer request can exist per
    // candidate and company for each job or agreement. An existing open
    // request for the same name on that seat also prevents a new insert.
    // At `accepted`, a private name causes `identity_closed` and rolls back
    // the transition. `converted` does not repeat the check.
    if (to === "offered") {
      await fileOfferIdentityRequest(tx, context, { personId: current.personId, seat }, channels);
    }
    if (
      to === "accepted" &&
      (await pairWholeProfileLevel(tx, context.organizationId, person.subjectToken)) !== "full"
    ) {
      refuse("identity_closed");
    }

    let outcome: MatchOutcome | null = null;
    if (mapping.capture === "match_outcomes") {
      const [outcomeRow] = await tx
        .insert(matchOutcomes)
        .values({
          organizationId: context.organizationId,
          provenance: "provided",
          occurredAt,
          personToken: person.subjectToken,
          ...seatColumns(seat),
          kind: mapping.kind,
          detail: { candidacyId: current.id, transitionId: transition.id },
        })
        .returning();
      outcome = outcomeRow ?? null;
    } else if (mapping.capture === "interests") {
      // No state in `CANDIDACY_CAPTURE_MAP` emits an interest. The record
      // opens at `applied` with no capture, and no transition targets it.
      throw new Error(`no transition may emit interests (to=${to})`);
    }

    // A failed hire must also roll back any change to the prior tenure (ADR-0066).
    let employment: EmploymentRow | null = null;
    if (isEmploymentStep) {
      const startDate = input.employment?.startDate ?? occurredAt.toISOString().slice(0, 10);
      const [employmentRow] = await tx
        .insert(employments)
        .values({
          organizationId: context.organizationId,
          personId: z.uuid().parse(current.personId),
          candidacyId: z.uuid().parse(current.id),
          // unbounded-string: MCP caps the title at entry. Keep the writer's existing minimum.
          title: z.string().min(1).optional().parse(input.employment?.title) ?? null,
          employmentType:
            employmentTypeSchema.optional().parse(input.employment?.employmentType) ?? null,
          startDate: z.iso.date().parse(startDate),
          state: "active",
          source: "converted",
        })
        .returning();
      if (employmentRow === undefined) {
        throw new Error("employment insert returned no row");
      }
      employment = employmentRow;
    }

    return { candidacy: updated, transition, outcome, employment };
  });
}

/** One decision's recording, as {@link appendCandidacyDecisionRecord} writes it. */
export interface AppendCandidacyDecisionRecordInput {
  candidacyId: string;
  /** The seat the decision happened on — the job, or the agreed terms (ADR-0229). */
  seat: RequisitionSeat;
  personId: string;
  stage: EvaluationAspectStage;
  aspectAnswers: EvaluationAspectAnswer[];
  decidingNote: string | null;
  handoffNote: string | null;
  createdAt: Date;
}

/**
 * Append ONE `candidacy_decision_records` row inside the deciding verb's own
 * transaction — the ledger's single write core, kept in its owner module
 * (CHOKE_WRITE_PROTECTION). Two deciding chokes compose it: the candidacy
 * machine's doc arm (`transitionCandidacy`) and the post-interview
 * verdict verb (`recordInterviewVerdict` in `interview-slots.ts`).
 * An all-blank recording writes NO row — "recorded" and "didn't" never blur;
 * the decision's own fact stays in `candidacy_transitions` / the slot verdict.
 */
export async function appendCandidacyDecisionRecord(
  tx: Transaction,
  context: DisclosureContext,
  input: AppendCandidacyDecisionRecordInput,
): Promise<void> {
  const isBlankRecording =
    input.aspectAnswers.length === 0 && input.decidingNote === null && input.handoffNote === null;
  if (isBlankRecording) {
    return;
  }
  await tx.insert(candidacyDecisionRecords).values({
    organizationId: context.organizationId,
    candidacyId: input.candidacyId,
    ...seatColumns(input.seat),
    personId: input.personId,
    stage: input.stage,
    aspectAnswers: input.aspectAnswers,
    decidingNote: input.decidingNote,
    handoffNote: input.handoffNote,
    createdAt: input.createdAt,
  });
}

/**
 * For each person, return the latest non-null document screening note
 * about what to check at interview for this job. The interview
 * evaluation opens with that note. Batch the read over `personIds`
 * (ADR-0100 posture: bounded by the input set, never an organization scan);
 * an absent key = no note, and unknown/garbage ids are simply absent.
 * Org-scoped with NO staff-visibility predicate — the consuming surface holds
 * an evaluation request, and the request IS the disclosure (the ADR-0149
 * `explicit_invitation` posture `aspectsForEvaluationRequest` reads under).
 */
export async function latestDocDecisionHandoffs(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
  personIds: string[],
): Promise<Map<string, string>> {
  const ids = personIds.filter((id) => UUID_PATTERN.test(id));
  if (!UUID_PATTERN.test(jobId) || ids.length === 0) return new Map();
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .selectDistinctOn([candidacyDecisionRecords.personId], {
        personId: candidacyDecisionRecords.personId,
        handoffNote: candidacyDecisionRecords.handoffNote,
      })
      .from(candidacyDecisionRecords)
      .where(
        and(
          eq(candidacyDecisionRecords.organizationId, context.organizationId),
          eq(candidacyDecisionRecords.jobId, jobId),
          inArray(candidacyDecisionRecords.personId, ids),
          eq(candidacyDecisionRecords.stage, "doc"),
          isNotNull(candidacyDecisionRecords.handoffNote),
        ),
      )
      .orderBy(
        asc(candidacyDecisionRecords.personId),
        desc(candidacyDecisionRecords.createdAt),
        desc(candidacyDecisionRecords.id),
      );
    return new Map(
      rows.flatMap((row) =>
        row.handoffNote === null ? [] : [[row.personId, row.handoffNote] as const],
      ),
    );
  });
}

/**
 * A new decision appends a record. Read the newest one for the requested stage and return
 * the same null for missing or inaccessible records.
 */
export async function latestDecisionRecordForCandidacy(
  db: AnyDb,
  context: DisclosureContext,
  candidacyId: string,
  stage?: EvaluationAspectStage,
): Promise<CandidacyDecisionRecordRow | null> {
  if (!UUID_PATTERN.test(candidacyId)) return null;
  const [row] = await db
    .select()
    .from(candidacyDecisionRecords)
    .where(
      and(
        eq(candidacyDecisionRecords.organizationId, context.organizationId),
        eq(candidacyDecisionRecords.candidacyId, candidacyId),
        ...(stage === undefined ? [] : [eq(candidacyDecisionRecords.stage, stage)]),
      ),
    )
    .orderBy(desc(candidacyDecisionRecords.createdAt), desc(candidacyDecisionRecords.id))
    .limit(1);
  return row ?? null;
}

/**
 * The pipeline tab's batch read: per candidacy, the LATEST
 * ledger row of ANY stage — the source for each row's excerpt of the decision rationale
 * (a re-decision appends; the row shown is the newest). DISTINCT ON over the
 * input set, org-bound and bounded by it (ADR-0100 posture: never an
 * organization scan); garbage/unknown/cross-organization ids are simply
 * absent from the map — no existence oracle.
 */
export async function latestDecisionRecordsForCandidacies(
  db: AnyDb,
  context: DisclosureContext,
  candidacyIds: readonly string[],
): Promise<Map<string, CandidacyDecisionRecordRow>> {
  const ids = candidacyIds.filter((id) => UUID_PATTERN.test(id));
  if (ids.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([candidacyDecisionRecords.candidacyId])
    .from(candidacyDecisionRecords)
    .where(
      and(
        eq(candidacyDecisionRecords.organizationId, context.organizationId),
        inArray(candidacyDecisionRecords.candidacyId, ids),
      ),
    )
    .orderBy(
      asc(candidacyDecisionRecords.candidacyId),
      desc(candidacyDecisionRecords.createdAt),
      desc(candidacyDecisionRecords.id),
    );
  return new Map(rows.map((row) => [row.candidacyId, row]));
}

/**
 * One row in the person's application list, whichever seat it hangs off
 * (ADR-0229): on an agreement seat the job fields are null, `jobPublished`
 * is false (there is no posting) and `agreementId` names the agreed terms.
 */
export interface CandidacyListEntry {
  candidacyId: string;
  /** The employer holding this candidacy — lets per-organization views group rows. */
  organizationId: string;
  /** The seat's job; null on an agreement seat. */
  jobId: string | null;
  /** The seat's job title; null on an agreement seat. */
  jobTitle: string | null;
  /** Published ⇔ true (ADR-0082 visibility fact); false renders an ended-publication state — and an agreement seat, which has no posting. */
  jobPublished: boolean;
  /** The seat's agreed terms; null on a job seat. */
  agreementId: string | null;
  state: CandidacyState;
  profileVersion: number | null;
  /** True when the record only logs an end before the company proposed an interview. */
  openedOnlyToBeEnded: boolean;
  appliedAt: Date;
  stateChangedAt: Date;
}

/** A list entry on a JOB seat — what the job-keyed consumers read. */
export type JobSeatCandidacyListEntry = CandidacyListEntry & { jobId: string; jobTitle: string };

/**
 * Narrow a list entry to its job seat, or `null` on an agreement seat — the
 * ONE place the job-keyed consumers drop the seat they cannot name, so their
 * behaviour stays what the job-only read gave them.
 */
export function jobSeatListEntry(entry: CandidacyListEntry): JobSeatCandidacyListEntry | null {
  if (entry.jobId === null || entry.jobTitle === null) return null;
  return { ...entry, jobId: entry.jobId, jobTitle: entry.jobTitle };
}

/**
 * The detail view: the entry plus its ordered funnel timeline and interview
 * slots. `threadId` names the agreement seat's chat — the candidate answers
 * the seat's slots from here whichever seat they hang off.
 */
export interface CandidacyDetail extends CandidacyListEntry {
  /** The agreement's chat — the agreement seat's room key; null on a job seat. */
  threadId: string | null;
  /** The candidacy's `candidacy_transitions`, oldest first. */
  transitions: CandidacyTransition[];
  /**
   * The candidacy's `interview_slots`, all statuses, `(starts_at,
   * id)` ascending — the same rows and order the employer detail reads.
   */
  slots: InterviewSlot[];
}

function toEntry(row: {
  openedOnlyToBeEnded: boolean;
  candidacy: CandidacyRow;
  jobId: string | null;
  jobTitle: string | null;
  publishedAt: Date | null;
  agreementId: string | null;
}): CandidacyListEntry {
  return {
    candidacyId: row.candidacy.id,
    organizationId: row.candidacy.organizationId,
    jobId: row.jobId,
    jobTitle: row.jobTitle,
    jobPublished: row.publishedAt !== null,
    agreementId: row.agreementId,
    state: row.candidacy.state,
    profileVersion: row.candidacy.profileVersion,
    openedOnlyToBeEnded: row.openedOnlyToBeEnded,
    appliedAt: row.candidacy.appliedAt,
    stateChangedAt: row.candidacy.stateChangedAt,
  };
}

/**
 * The organization's ACTIVE (person × job) pairs — the fit-report scan's
 * primary universe. Job seats only: the agreement seat
 * (`job_id IS NULL`, ADR-0229) has no brief to judge against, so it is
 * outside the universe rather than a `noBrief` row. Distinct
 * pairs, oldest state change first, rotated for daily scans and bounded by `limit` (ADR-0100 shape).
 * Pairs plus the pair's `applied_at` (the newest active candidacy's — the
 * fit scan's application→judgement latency anchor, ADR-0199): no state,
 * no names — the caller re-reads what it needs through its own
 * disclosure-gated reads.
 */
export async function listActiveCandidacyPairsForOrganization(
  db: AnyDb,
  context: DisclosureContext,
  input: PairWindow & { jobId?: string },
): Promise<{ personId: string; jobId: string; appliedAt: Date }[]> {
  if (!Number.isInteger(input.limit) || input.limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  return await withTransaction(db, async (tx) => {
    // The newest active row supplies appliedAt. Rotate only after deduplication.
    const rows = (
      await tx.execute(sql`
        SELECT "person_id", "job_id", "applied_at"
        FROM (
          SELECT DISTINCT ON (${candidacies.personId}, ${requisitions.jobId})
            ${candidacies.personId} AS "person_id",
            ${requisitions.jobId} AS "job_id",
            ${candidacies.appliedAt} AS "applied_at",
            ${candidacies.stateChangedAt} AS "state_changed_at"
          FROM ${candidacies}
          JOIN ${requisitions}
            ON ${requisitions.id} = ${candidacies.requisitionId}
            AND ${requisitions.organizationId} = ${candidacies.organizationId}
          WHERE ${candidacies.organizationId} = ${context.organizationId}
            AND ${requisitions.jobId} IS NOT NULL
            ${input.jobId === undefined ? sql`` : sql`AND ${requisitions.jobId} = ${input.jobId}`}
            AND ${candidacies.state} = ANY(${textArray(ACTIVE_CANDIDACY_STATES)})
          ORDER BY ${candidacies.personId}, ${requisitions.jobId},
            ${candidacies.stateChangedAt} DESC, ${candidacies.id} DESC
        ) AS pairs
        ORDER BY ${pairWindowOrder(sql`"state_changed_at" ASC, "person_id", "job_id"`, input)}
        LIMIT ${input.limit}
      `)
    ).rows as { person_id: string; job_id: string; applied_at: Date | string }[];
    // The raw execute path hands timestamptz back as text (the analytics.ts
    // posture) — normalize either shape to a Date.
    return rows.map((row) => ({
      personId: row.person_id,
      jobId: row.job_id,
      appliedAt: row.applied_at instanceof Date ? row.applied_at : new Date(row.applied_at),
    }));
  });
}

/**
 * The person's own candidacies with their seat — job title + published flag,
 * or the agreed terms (ADR-0229) — `state_changed_at` desc. The viewer decides the population: a
 * STAFF viewer sees only its own organization's rows (the candidate room's
 * fail-closed behavior, unchanged); the CANDIDATE viewer sees every
 * application they filed, at every employer, because a candidate belongs to
 * no organization (ADR-0070).
 */
export async function listCandidaciesForPerson(
  db: AnyDb,
  viewer: PersonRecordViewer,
  personId: string,
): Promise<CandidacyListEntry[]> {
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        candidacy: candidacies,
        openedOnlyToBeEnded: openedOnlyToBeEndedSql(),
        jobId: requisitions.jobId,
        jobTitle: jobs.title,
        publishedAt: jobs.publishedAt,
        agreementId: requisitions.agreementId,
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      // The seat's job or its agreed terms — one of the two is there.
      .leftJoin(jobs, eq(jobs.id, requisitions.jobId))
      .where(
        and(
          personRecordOrganizationCondition(viewer, candidacies.organizationId),
          eq(candidacies.personId, personId),
        ),
      )
      .orderBy(desc(candidacies.stateChangedAt), desc(candidacies.id));
    return rows.map(toEntry);
  });
}

/**
 * One own candidacy + its ordered transition timeline. It serves the person
 * alone, so it takes no viewer: they see their own selection record whichever
 * employer holds it; the company's detail is `pipeline.ts`'s.
 * Someone else's, nonexistent, and garbage ids all resolve to `null` — one
 * indistinguishable not-found, no existence oracle. The transitions and slots
 * hang off the candidacy row's own id, which already fixes the counterpart
 * organization.
 */
export async function getCandidacyForPerson(
  db: AnyDb,
  input: { personId: string; candidacyId: string },
): Promise<CandidacyDetail | null> {
  if (!UUID_PATTERN.test(input.candidacyId)) return null;
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({
        candidacy: candidacies,
        openedOnlyToBeEnded: openedOnlyToBeEndedSql(),
        jobId: jobs.id,
        jobTitle: jobs.title,
        publishedAt: jobs.publishedAt,
        agreementId: requisitions.agreementId,
        threadId: agreements.threadId,
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      // The seat's job or its agreed terms — one of the two is there.
      .leftJoin(jobs, eq(jobs.id, requisitions.jobId))
      .leftJoin(agreements, eq(agreements.id, requisitions.agreementId))
      .where(and(eq(candidacies.id, input.candidacyId), eq(candidacies.personId, input.personId)))
      .limit(1);
    if (row === undefined) return null;
    const transitions = await tx
      .select()
      .from(candidacyTransitions)
      .where(eq(candidacyTransitions.candidacyId, row.candidacy.id))
      .orderBy(
        asc(candidacyTransitions.occurredAt),
        asc(candidacyTransitions.createdAt),
        asc(candidacyTransitions.id),
      );
    // Candidate and employer details return the same slot rows in the same
    // order, preserving one shared scheduling reality.
    const slots = await tx
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.candidacyId, row.candidacy.id))
      .orderBy(asc(interviewSlots.startsAt), asc(interviewSlots.id));
    return {
      ...toEntry(row),
      threadId: row.threadId,
      state: row.candidacy.state,
      profileVersion: row.candidacy.profileVersion,
      appliedAt: row.candidacy.appliedAt,
      stateChangedAt: row.candidacy.stateChangedAt,
      transitions,
      slots,
    };
  });
}
