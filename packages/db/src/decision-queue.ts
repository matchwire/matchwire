import {
  type DecisionAddressee,
  type DisclosureContext,
  type EmployerAdvanceDecision,
  type EmployerDecidedRecord,
  type EmployerDecidedRecordsPage,
  type EmployerDecision,
  type EmployerDecisionKind,
  type EmployerDecisionsPage,
  type EmployerDecisionsTop,
  type EmployerEvaluateDecision,
  type EmployerMatchedDecision,
  type EmployerReplyDecision,
  type EmployerScheduleDecision,
  employerDecidedRecordSchema,
  employerDecisionSchema,
  type JobStaffPerson,
  PRE_OFFER_CANDIDACY_STATES,
  TERMINAL_CANDIDACY_STATES,
} from "@matchwire/schema";
import { and, asc, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { decisionOffset, textArray } from "./candidate-decisions";
import {
  candidateDisplayName,
  resolveCandidateIdentitiesByPersonIds,
} from "./candidate-visibility";
import { interviewEvaluationProgressBySlot } from "./evaluation-requests";
import { UUID_PATTERN } from "./ids";
import {
  jobRefRecipientSql,
  jobRefVisibilitySql,
  seatRecordVisibleSql,
  staffThreadPeriodsSql,
  threadInstantOnCurrentJobSql,
  threadInstantReadableSql,
  threadJobVisibleSql,
  threadRoutingJobSql,
  threadRoutingRecorderSql,
  threadVisibilityJobSql,
} from "./job-visibility";
import { interviewDoneSlotConditions } from "./interview-done";
import {
  countMatchedCandidatesForStaffInTx,
  listMatchedCandidatesForStaffInTx,
  type MatchedCandidate,
  type MatchedCandidatesSurface,
  recordMatchedExposureInTx,
} from "./matched-candidates";
import {
  agreements,
  candidacies,
  candidacyTransitions,
  evaluationRequests,
  interviewSlots,
  jobEvaluationForms,
  jobs,
  jobStaffAssignments,
  messages,
  orgMemberships,
  persons,
  requisitions,
  threads,
  threadParticipants,
  threadWorkstates,
} from "./schema";
import type { ThreadLinePeriod } from "./thread-topics";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The employer decision-queue read model: one queue of the team's waiting decisions, derived across five
 * shipped spines — never a materialized table because ADR-0080 makes waiting database state. A `decisions`
 * table would be a second truth. This read-only module has no writer, so it needs no `CHOKE_WRITE_PROTECTION`
 * registration (ADR-0101). It shares the `candidate-decisions.ts` implementation pattern: per-arm order
 * and `LIMIT` pushdown, and Zod parsing only for returned rows.
 *
 * The employer-side axis the candidate twin does not have is the addressee: every decision is routed by reading
 * `job_staff_assignments` — save the reply of a chat that never had a job topic, which has no job to read and
 * routes on its agreement's recorder (`agreements` + `org_memberships`); destinationless and broadcast
 * decisions do not exist.
 *
 * - `evaluate` — open `evaluation_requests` (the `resolveEvaluationRequestStatus` fold transcribed to SQL), to
 *   the request's evaluator. This is the only kind an `evaluator` seat receives.
 * - `schedule` — active candidacies with candidate-ACCEPTED, unconfirmed proposed slots, to the job's owners.
 * - `reply` — unhandled inbox threads (zero-fill `open`) whose LATEST message is candidate-side, to the thread
 *   assignee, else the routing job's owners, else — for a chat that never had a job topic — the full-staff
 *   recorder of the agreement it is about. Until the employer-agent core (lane C) arrives, treating every
 *   unhandled thread as an exception is the honest default.
 * - `advance` — `applied` candidacies awaiting document screening, pre-offer candidacies with a completed,
 *   employer-unverdicted interview (the post-interview leg, keyed on the slot fact), plus
 *   `offered`/`accepted` stalled past the conversion-nudge threshold, to the job's owners.
 *
 * Every non-`evaluate` arm exists only for full-staff viewers (role ≠ `evaluator`), and resolved addressee
 * lists filter to full staff — an evaluator's turn never contains anything but evaluations.
 *
 * Order is newest-arrival first, `(waiting_since DESC, id ASC)`; `waiting_since` is each decision's arrival time —
 * immutable per entry except `reply`, whose computed key (the latest candidate-side message) makes a new
 * message a re-arrival that floats back to the top, matching `listEmployerThreadsPage`'s activity key. The
 * stalled tail stays visible through the cards' waiting-days chip and the job board's stall facts, never a
 * second ordering.
 *
 * Disclosure: intra-organization operational reads (mandatory {@link DisclosureContext} + `withTransaction`, no
 * `disclosure_events`, no impressions because this is not ranked exposure). Cross-organization material is
 * structurally invisible (organization predicates); a missing/erased/foreign `personId` reads one
 * indistinguishable empty page.
 */

/** List-preview snippet length (the inbox presentation cap). */
const SNIPPET_MAX_LENGTH = 80;

/** {@link listEmployerDecisionsPage} refuses pages larger than 50 entries. */
export const EMPLOYER_DECISIONS_PAGE_MAX_LIMIT = 50;

/** Truncate by code point to avoid splitting an astral pair. */
function deriveSnippet(source: string | null): string | null {
  if (source === null) return null;
  const points = [...source];
  return points.length > SNIPPET_MAX_LENGTH
    ? `${points.slice(0, SNIPPET_MAX_LENGTH).join("")}…`
    : source;
}

/** Refuse a page size outside `1..50` (ADR-0100 — never a silent clamp). */
function assertLimit(limit: number, label: string): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > EMPLOYER_DECISIONS_PAGE_MAX_LIMIT) {
    throw new RangeError(`${label} must be an integer in 1..50`);
  }
}

/**
 * The two viewer facts the shared routing fragments consume. The
 * inbox mine predicate reuses {@link replyRouting} without fabricating the
 * full {@link ViewerContext} — role/grant facts stay decision-queue-only.
 */
export interface RoutingViewer {
  organizationId: string;
  personId: string;
}

/**
 * The viewing staff member's queue-relevant facts, resolved once per read.
 * `null` = no such person in this organization (erased / cross-organization / garbage /
 * a person whose roster row is gone — one answer, no existence oracle).
 */
interface ViewerContext extends RoutingViewer {
  /** Org member with role ≠ `evaluator`, required for every non-evaluate arm. */
  isFullStaff: boolean;
  /** Org member with role `admin` — the request ledger's read rule names it (ADR-0149). */
  isAdmin: boolean;
  /** The viewer's `subject_token` — the exposure log's viewer on the matched arm. */
  subjectToken: string;
}

async function viewerInTx(
  tx: Transaction,
  context: DisclosureContext,
  personId: string,
): Promise<ViewerContext | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  const [row] = await tx
    .select({ subjectToken: persons.subjectToken, role: orgMemberships.role })
    .from(persons)
    .innerJoin(
      orgMemberships,
      and(
        eq(orgMemberships.personId, persons.id),
        eq(orgMemberships.organizationId, context.organizationId),
      ),
    )
    .where(eq(persons.id, personId))
    .limit(1);
  // The roster is the answer to "a person of this organization" (ADR-0185):
  // being named on an evaluation request or holding a session is not.
  if (row === undefined) return null;
  return {
    organizationId: context.organizationId,
    personId,
    isFullStaff: row.role !== "evaluator",
    isAdmin: row.role === "admin",
    subjectToken: row.subjectToken,
  };
}

/**
 * The arm-leg visibility gate (ADR-0149): the row's job ref, if it points at
 * a real job, is visible to this viewer. A reply thread without a job passes this check.
 */
function jobRefVisible(viewer: RoutingViewer, jobIdExpr: SQL): SQL {
  return jobRefVisibilitySql(
    { personId: viewer.personId },
    { organizationId: sql`${viewer.organizationId}`, jobId: jobIdExpr },
  );
}

/**
 * The gate of a record kept on a seat (ADR-0149, ADR-0229): the seat the
 * row's own pair names exists for this viewer — `seatRecordVisibleSql`.
 */
function seatRecordVisible(viewer: RoutingViewer, jobIdExpr: SQL, agreementIdExpr: SQL): SQL {
  return seatRecordVisibleSql({ personId: viewer.personId }, viewer.organizationId, {
    jobId: jobIdExpr,
    agreementId: agreementIdExpr,
  });
}

function viewerAssignedTo(viewer: RoutingViewer, jobIdExpr: SQL, role: string): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${jobStaffAssignments}
    WHERE ${jobStaffAssignments.organizationId} = ${viewer.organizationId}
      AND ${jobStaffAssignments.jobId} = ${jobIdExpr}
      AND ${jobStaffAssignments.role} = ${role}
      AND ${jobStaffAssignments.personId} = ${viewer.personId}
  )`;
}

/**
 * The `evaluate` arm's OPEN predicate — the `resolveEvaluationRequestStatus`
 * fold returns `open` in SQL transcription: not canceled, and NOT completed
 * (completed = has items and none unevaluated; unevaluated = the item's own
 * `evaluated_at IS NULL`). Shared with the detail read.
 */
function evaluateArmOpenWhere(organizationId: string): SQL {
  return sql`${evaluationRequests.organizationId} = ${organizationId}
      AND ${evaluationRequests.canceledAt} IS NULL
      AND (
        NOT EXISTS (
          SELECT 1 FROM evaluation_request_items i
          WHERE i.organization_id = ${organizationId}
            AND i.request_id = ${evaluationRequests.id}
        )
        OR EXISTS (
          SELECT 1 FROM evaluation_request_items i
          WHERE i.organization_id = ${organizationId}
            AND i.request_id = ${evaluationRequests.id}
            AND i.evaluated_at IS NULL
        )
      )`;
}

function evaluateArmWhere(viewer: ViewerContext): SQL {
  return sql`${evaluateArmOpenWhere(viewer.organizationId)}
      AND ${evaluationRequests.evaluatorPersonId} = ${viewer.personId}`;
}

/**
 * Who reads ONE open request on the detail read. The evaluator it names
 * always does — an evaluator seat reads nothing else (ADR-0091). Full staff
 * read it when the request's seat exists for them (every member, on an
 * ordinary job: the "<name>'s turn" banner), or by the request ledger's own
 * read rule — its requester, or an admin (ADR-0149: the request discloses to
 * its parties, the seat itself stays hidden from everyone else).
 */
function evaluateDetailReader(viewer: ViewerContext): SQL {
  const addressed = sql`${evaluationRequests.evaluatorPersonId} = ${viewer.personId}`;
  if (!viewer.isFullStaff) return addressed;
  if (viewer.isAdmin) return sql`TRUE`;
  return sql`(
        ${addressed}
        OR ${evaluationRequests.requesterPersonId} = ${viewer.personId}
        OR ${seatRecordVisible(
          viewer,
          sql`${evaluationRequests.jobId}`,
          sql`${evaluationRequests.agreementId}`,
        )}
      )`;
}

/**
 * The `schedule` arm's waiting key: when the candidate STARTED waiting on the
 * confirm leg (`MIN(responded_at)` over the future accepted slots), else the
 * cancellation's instant on the no-schedule leg. Visible to every composition
 * of {@link scheduleArmCore} (the page/detail/room selects and the
 * aggregates' staleness count all read THIS expression).
 */
const SCHEDULE_WAITING_SINCE = sql`COALESCE(accepted.waiting_since, last_confirmed.cancelled_at)`;

/**
 * The `schedule` arm's FROM+WHERE core: an ACTIVE candidacy with NO UNDECIDED confirmed slot (an undecided
 * confirmed slot means the Schedule decision is complete — until its result is recorded, when the NEXT slot
 * decision can arrive; while a completed interview awaits its verdict only the advance arm supplies, so
 * "record the result" and "confirm the next" never stack on one candidacy — ADR-0122), on one of two legs:
 *
 * - the confirm leg: at least one candidate-accepted, still-`proposed`, still-FUTURE slot. The freshness
 *   predicate `starts_at > now()` drops a slot from the decision supply the instant it passes — a decision
 *   about a past slot is stale by construction; when no future accepted slot remains the leg closes (the
 *   pipeline detail keeps showing every row, past-noted). The `accepted` LATERAL doubles as the EXISTS and
 *   carries `waiting_since = MIN(responded_at)` — when the candidate STARTED waiting. The MIN spans FUTURE
 *   slots only, so the position can move when the oldest slot passes — a decision-shrinking
 *   recomputation, the same accepted drift class as the reply arm's re-arrival key;
 * - the no-schedule leg (D-139): NO `proposed` slot at all (a response, or none, or a passed start
 *   — the candidate side's twin asks nothing of them) and the LAST confirmed slot (latest `confirmed_at`, id
 *   as tie-break — the `last_confirmed` LATERAL) was cancelled with its side and instant recorded. Which
 *   side cancelled is immaterial: the next slots come from the company either way (product canon §3 8).
 *   The SQL twin of `cancelledInterviewOf` (`@matchwire/schema`), pinned equal by integration test. Its
 *   waiting key is the cancellation's instant ({@link SCHEDULE_WAITING_SINCE}).
 *
 * `routing` is the my-turn predicate — owner routing on the page/count arms, `TRUE` on the detail
 * read. A candidacy rides at most one leg at a time: an accepted proposed slot is a proposed slot, which
 * closes the second.
 */
function scheduleArmCore(organizationId: string, routing: SQL): SQL {
  return sql`
    FROM ${candidacies}
    JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
    LEFT JOIN LATERAL (
      SELECT MIN(${interviewSlots.respondedAt}) AS waiting_since
      FROM ${interviewSlots}
      WHERE ${interviewSlots.organizationId} = ${organizationId}
        AND ${interviewSlots.candidacyId} = ${candidacies.id}
        AND ${interviewSlots.status} = 'proposed'
        AND ${interviewSlots.candidateResponse} = 'accepted'
        AND ${interviewSlots.startsAt} > now()
    ) AS accepted ON TRUE
    LEFT JOIN LATERAL (
      SELECT
        ${interviewSlots.status} AS status,
        ${interviewSlots.cancelledAt} AS cancelled_at,
        ${interviewSlots.cancelledBy} AS cancelled_by
      FROM ${interviewSlots}
      WHERE ${interviewSlots.organizationId} = ${organizationId}
        AND ${interviewSlots.candidacyId} = ${candidacies.id}
        AND ${interviewSlots.confirmedAt} IS NOT NULL
      ORDER BY ${interviewSlots.confirmedAt} DESC, ${interviewSlots.id} DESC
      LIMIT 1
    ) AS last_confirmed ON TRUE
    WHERE ${candidacies.organizationId} = ${organizationId}
      AND ${candidacies.state} <> ALL(${textArray(TERMINAL_CANDIDACY_STATES)})
      AND NOT EXISTS (
        SELECT 1 FROM ${interviewSlots}
        WHERE ${interviewSlots.organizationId} = ${organizationId}
          AND ${interviewSlots.candidacyId} = ${candidacies.id}
          AND ${interviewSlots.status} = 'confirmed'
          AND ${interviewSlots.employerVerdict} IS NULL
      )
      AND (
        accepted.waiting_since IS NOT NULL
        OR (
          last_confirmed.status = 'cancelled'
          AND last_confirmed.cancelled_at IS NOT NULL
          AND last_confirmed.cancelled_by IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM ${interviewSlots}
            WHERE ${interviewSlots.organizationId} = ${organizationId}
              AND ${interviewSlots.candidacyId} = ${candidacies.id}
              AND ${interviewSlots.status} = 'proposed'
          )
        )
      )
      AND ${routing}`;
}

/**
 * The `advance` arm's supply set: a candidacy whose next move is the employer's selection judgment. Two of
 * its three legs are keyed on the SLOT FACT, not on the state stamp (the first interview runs on the record
 * the room opened at `applied`, and `interviewing` is only the employer's optional stamp):
 *
 * - the document-screening leg: `applied` with NO completed, employer-unverdicted slot — immediate, the
 *   judgment arrives with the state itself ({@link ADVANCE_DOC_LEG_STATES});
 * - the post-interview leg: a pre-offer state (`PRE_OFFER_CANDIDACY_STATES`) WITH such a slot — the
 *   judgment exists only once the interview HAPPENED (`INTERVIEW_DONE`, the shared predicate),
 *   and the pre-offer filter excludes `offered` and `accepted`. On entry to either state,
 *   `transitionCandidacyCore` in `candidacies.ts` records `passed` on every completed,
 *   confirmed slot that still lacks an employer verdict.
 *
 * The third leg is the conversion nudge: `offered`/`accepted` stalled past the threshold
 * ({@link conversionNudgeConditions}).
 *
 * A decision in this set and a `candidacy_advance_pending` notification are separate facts. The
 * document-screening leg publishes none: a record is in it from the moment it opens at `applied`, and returns
 * to it when the employer records `passed` on its completed interview and the state stays `applied`. Two
 * periodic scans publish the notification, each reading the facts of its own leg:
 * `publishInterviewCompletionNotifications` for a completed slot that has no employer verdict (dedupe
 * `advance:<slotId>`), and `publishConversionNudgeNotifications` for a stalled candidacy (dedupe
 * `advance:<candidacyId>:<state>`). `publishCandidacyTransitionNotifications` publishes none: `applied` is
 * the initial state and no transition's target, a transition completes no interview, and the stalled leg
 * is left to its own scan.
 */
const ADVANCE_DOC_LEG_STATES = ["applied"] as const;

/**
 * An `offered` candidacy awaits acceptance and an `accepted` one awaits
 * conversion. The threshold runs from `stateChangedAt`, which
 * `transitionCandidacyCore` sets to the supplied `occurredAt` or the current
 * time. A backdated transition can already meet the threshold. Even then,
 * a confirmed slot without an employer verdict blocks the nudge. Recording
 * that verdict can make the candidacy eligible. The periodic scan publishes
 * the nudge. The transition itself sends no advance notice.
 */
const CONVERSION_NUDGE_STATES = ["offered", "accepted"] as const;

/** Row-side twin of the post-interview leg's state gate (`PRE_OFFER_CANDIDACY_STATES`). */
function isPreOfferState(state: string | null): boolean {
  return state !== null && (PRE_OFFER_CANDIDACY_STATES as readonly string[]).includes(state);
}

/** Row-side twin of the document-screening leg's state gate ({@link ADVANCE_DOC_LEG_STATES}). */
function isDocLegState(state: string | null): boolean {
  return state !== null && (ADVANCE_DOC_LEG_STATES as readonly string[]).includes(state);
}

/**
 * Days a candidacy may sit in `offered`/`accepted` before the ledger-completion
 * nudge supplies a queue seat. Same value as the job board's
 * `STUCK_THRESHOLD_DAYS` so "stalled" means ONE thing product-wide; split the
 * constants only when a real need for different values appears.
 */
const CONVERSION_NUDGE_THRESHOLD_DAYS = 14;

/**
 * The scan and the advance queue share this test for a stalled candidacy.
 * The scan passes the candidacy's organization and uses `seatStaffAddressees`
 * for recipients. Queue rows and counts also require `ownerRouting` for the
 * viewer in the selected organization. A selection on agreed terms can
 * notify staff but has no job to which a queue owner could be assigned.
 */
export function conversionNudgeConditions(organizationIdExpr: SQL, nowExpr: SQL = sql`now()`): SQL {
  return sql`(
    ${candidacies.state} = ANY(${textArray([...CONVERSION_NUDGE_STATES])})
    AND ${candidacies.stateChangedAt} <= ${nowExpr} - interval '1 day' * ${CONVERSION_NUDGE_THRESHOLD_DAYS}
    AND NOT EXISTS (
      SELECT 1 FROM ${interviewSlots}
      WHERE ${interviewSlots.organizationId} = ${organizationIdExpr}
        AND ${interviewSlots.candidacyId} = ${candidacies.id}
        AND ${interviewSlots.status} = 'confirmed'
        AND ${interviewSlots.employerVerdict} IS NULL
    )
  )`;
}

/**
 * The `advance` arm's FROM+WHERE core: a candidacy whose next move is the employer's selection judgment —
 * `applied` without a completed, employer-unverdicted confirmed slot (document screening — immediate), a
 * pre-offer state WITH one (post-interview decision — see
 * {@link ADVANCE_DOC_LEG_STATES}), or `offered`/`accepted` stalled past the conversion-nudge threshold (the
 * ledger-completion legs — {@link conversionNudgeConditions}). The LATERAL resolves the LATEST
 * completed unverdicted slot (`starts_at DESC, id DESC` — several confirmed slots may exist per candidacy,
 * at most one of them undecided); its columns (`done.slot_id`, `done.starts_at`, `done.candidate_verdict`,
 * `done.candidate_verdict_at`) are visible to every composition of this core, and `done.slot_id` decides
 * the leg: one candidacy rides exactly one leg. A `screening_passed` state without a completed slot
 * belongs to scheduling; a FRESH `offered` is the employer's own record. `routing` is as in
 * {@link scheduleArmCore}.
 */
function advanceArmCore(organizationId: string, routing: SQL): SQL {
  return sql`
    FROM ${candidacies}
    JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
    LEFT JOIN LATERAL (
      SELECT
        ${interviewSlots.id} AS slot_id,
        ${interviewSlots.startsAt} AS starts_at,
        ${interviewSlots.candidateVerdict} AS candidate_verdict,
        ${interviewSlots.candidateVerdictAt} AS candidate_verdict_at
      FROM ${interviewSlots}
      WHERE ${interviewDoneSlotConditions(organizationId, sql`${candidacies.id}`)}
        AND ${interviewSlots.employerVerdict} IS NULL
      ORDER BY ${interviewSlots.startsAt} DESC, ${interviewSlots.id} DESC
      LIMIT 1
    ) AS done ON true
    WHERE ${candidacies.organizationId} = ${organizationId}
      AND (
        (${candidacies.state} = ANY(${textArray([...ADVANCE_DOC_LEG_STATES])}) AND done.slot_id IS NULL)
        OR (${candidacies.state} = ANY(${textArray(PRE_OFFER_CANDIDACY_STATES)}) AND done.slot_id IS NOT NULL)
        OR ${conversionNudgeConditions(sql`${organizationId}`)}
      )
      AND ${routing}`;
}

/**
 * The advance arm's waiting key: WHEN the decision arrived. The document-screening leg's judgment arrives
 * with the state itself; the post-interview leg's arrives when the interview COMPLETED (the done slot's
 * `starts_at`) — the state entry predates the decision by the whole scheduling phase, and on the record the
 * room opened it predates the first slot proposal too. The conversion-nudge legs
 * (`offered`/`accepted`) ride the ELSE branch: their decision arrived with the state entry,
 * exactly `state_changed_at`
 * (their predicate excludes an undecided confirmed slot, so `done.slot_id` is NULL there by construction).
 * Immutable on every leg, so the order stays stable.
 */
const ADVANCE_WAITING_SINCE = sql`CASE
      WHEN done.slot_id IS NOT NULL THEN done.starts_at
      ELSE ${candidacies.stateChangedAt}
    END`;

/**
 * Full-staff members of the organization among `personIds`, keyed by person
 * id — "is this person still full staff here, and who are they". The one
 * read behind every addressee who is named by a record rather than by a job
 * assignment: the agreement's recorder on the seat side (`seat-staff.ts`)
 * and on the chat side (the reply arm's displayed addressee). Exported for
 * package-internal reuse only.
 */
export async function fullStaffAddresseesByPerson(
  db: AnyDb | Transaction,
  organizationId: string,
  personIds: string[],
): Promise<Map<string, ForwardAddressee>> {
  const byPerson = new Map<string, ForwardAddressee>();
  const ids = [...new Set(personIds)];
  if (ids.length === 0) return byPerson;
  const rows = await db
    .select({ personId: persons.id, name: persons.name, subjectToken: persons.subjectToken })
    .from(orgMemberships)
    .innerJoin(persons, eq(persons.id, orgMemberships.personId))
    .where(
      and(
        eq(orgMemberships.organizationId, organizationId),
        inArray(orgMemberships.personId, ids),
        sql`${orgMemberships.role} <> 'evaluator'`,
      ),
    );
  for (const row of rows) byPerson.set(row.personId, row);
  return byPerson;
}

/**
 * The reply arm's forward set, read in TypeScript over ONE period of the
 * chat — WHO a candidate's line written in that period is addressed to, in
 * three steps: the thread's full-staff assignee when one is set (unroutable
 * when the assignee is not full staff, or is not among the assignees of the
 * period's assignee-only job — NEVER a fallback); else the full-staff owners
 * of the period's job when it has one (an ownerless job is unroutable —
 * NEVER a fallback either); else, for a period on agreed terms that no job
 * came before, the recorder of that agreement while still full staff.
 * Nobody past that, and nobody for a line no period holds.
 *
 * `period` is the period the line was written in (`threadLinePeriod`), never
 * the chat's topic at the read: the candidate-sent `message_received`
 * publishes to exactly this set and the proposal request
 * (`proposal_requested`) draws its recipients from it — the members whose
 * own page of the chat lists the request as a line. Assignment and
 * membership are read as they stand at the read (no history of them is
 * kept). For a line of the chat's LAST period this is {@link replyRouting}'s
 * answer — its SQL twin over the current topic — so a notification issued
 * with no turn of the chat in between never reaches past the queue's
 * displayed addressees. Exported for package-internal reuse only.
 */
export async function threadStaffAddressees(
  db: AnyDb | Transaction,
  organizationId: string,
  threadId: string,
  period: ThreadLinePeriod | null,
): Promise<ForwardAddressee[]> {
  if (period === null) return [];
  const [workstate] = await db
    .select({ assigneePersonId: threadWorkstates.assigneePersonId })
    .from(threadWorkstates)
    .where(
      and(
        eq(threadWorkstates.organizationId, organizationId),
        eq(threadWorkstates.threadId, threadId),
      ),
    )
    .limit(1);
  if (workstate?.assigneePersonId != null) {
    const assignee = (
      await threadAssigneesByThread(db, organizationId, [threadId], { jobId: period.jobId })
    ).get(threadId);
    return assignee === undefined ? [] : [assignee];
  }
  if (period.jobId !== null) {
    return (
      (await staffAddresseesByJob(db, organizationId, [period.jobId], "owner")).get(period.jobId) ??
      []
    );
  }
  if (period.kind !== "agreement" || period.ref === null) return [];
  // The recorder of the agreement the period is about, while still full
  // staff — `threadRoutingRecorderSql`'s reading, put to the line's period.
  const [agreement] = await db
    .select({ recordedByPersonId: agreements.recordedByPersonId })
    .from(agreements)
    .where(and(eq(agreements.id, period.ref), eq(agreements.organizationId, organizationId)))
    .limit(1);
  if (agreement === undefined || agreement.recordedByPersonId === null) return [];
  const recorder = (
    await fullStaffAddresseesByPerson(db, organizationId, [agreement.recordedByPersonId])
  ).get(agreement.recordedByPersonId);
  return recorder === undefined ? [] : [recorder];
}

/**
 * The `reply` arm's my-turn routing: thread assignee first, else the owners
 * of the chat's routing job ({@link threadRoutingJobSql}), else — for a chat
 * that never had a job topic — the recorder of the agreement it is about
 * ({@link threadRoutingRecorderSql}). Exported only for
 * package-internal reuse; the inbox mine predicate composes it verbatim so
 * /messages and /org/decisions can never disagree on whose turn a reply is; it
 * is deliberately NOT on the `index.ts` public API.
 */
export function replyRouting(viewer: RoutingViewer): SQL {
  return sql`(
        (
          ${threadWorkstates.assigneePersonId} = ${viewer.personId}
          AND ${jobRefVisible(viewer, threadVisibilityJobSql())}
        )
        OR (
          ${threadWorkstates.assigneePersonId} IS NULL
          AND ${threadRoutingJobSql()} IS NOT NULL
          AND ${viewerAssignedTo(viewer, threadRoutingJobSql(), "owner")}
        )
        OR (
          ${threadWorkstates.assigneePersonId} IS NULL
          AND ${threadRoutingRecorderSql()} = ${viewer.personId}
        )
      )`;
}

/**
 * Whom a per-job face answers: whoever opened the job's room or its board
 * row. See {@link replyArmCore}.
 */
export const JOB_FACES = "job_faces" as const;

/**
 * The `reply` arm's FROM+WHERE core: an unhandled thread (zero-fill `open`)
 * whose latest message is candidate-side (a scout just sent, or
 * an employer-answered thread, is not a reply decision). `routing` as in
 * {@link scheduleArmCore} — {@link replyRouting} on the page/count arms. The
 * latest-1 LATERAL is an INNER join: a messageless thread has no ball to
 * return; the candidate-participant join proves the sender's side. Exported
 * only for package-internal reuse (see {@link replyRouting}); the
 * inbox mine predicate wraps it as a non-correlated IN subquery.
 *
 * `shownTo` says whom the arm answers, and with it which waiting messages
 * count (ADR-0149 — a chat is read period by period): a staff member is
 * answered only about a message written in a period they read
 * (`threadInstantReadableSql`); {@link JOB_FACES}, the faces that answer
 * about ONE job to whoever opened it and route to nobody, only about a
 * message that was not written while the chat was on another job that its
 * assignees alone see (`threadInstantOnCurrentJobSql`). Required: no arm
 * reads the latest message without saying whose answer it is.
 */
export function replyArmCore(
  organizationId: string,
  routing: SQL,
  shownTo: { personId: string | null } | typeof JOB_FACES,
): SQL {
  const waitingAt = sql`latest.created_at`;
  const waitingMessageCounts =
    shownTo === JOB_FACES
      ? threadInstantOnCurrentJobSql(organizationId, waitingAt)
      : threadInstantReadableSql(
          staffThreadPeriodsSql(shownTo, organizationId),
          sql`${threads.id}`,
          waitingAt,
        );
  return sql`
    FROM ${threads}
    LEFT JOIN ${threadWorkstates}
      ON ${threadWorkstates.organizationId} = ${threads.organizationId}
      AND ${threadWorkstates.threadId} = ${threads.id}
    JOIN LATERAL (
      SELECT
        ${messages.createdAt} AS created_at,
        ${messages.senderPersonId} AS sender_person_id,
        left(${messages.body}, ${SNIPPET_MAX_LENGTH + 1}::int) AS snippet_source
      FROM ${messages}
      WHERE ${messages.organizationId} = ${threads.organizationId}
        AND ${messages.threadId} = ${threads.id}
      ORDER BY ${messages.createdAt} DESC, ${messages.id} DESC
      LIMIT 1
    ) AS latest ON true
    JOIN ${threadParticipants}
      ON ${threadParticipants.organizationId} = ${threads.organizationId}
      AND ${threadParticipants.threadId} = ${threads.id}
      AND ${threadParticipants.role} = 'candidate'
      AND ${threadParticipants.personId} = latest.sender_person_id
    WHERE ${threads.organizationId} = ${organizationId}
      AND COALESCE(${threadWorkstates.status}, 'open') = 'open'
      AND ${routing}
      AND ${waitingMessageCounts}`;
}

/** Owner-routing EXISTS predicate shared by the schedule and advance arms. */
function ownerRouting(viewer: ViewerContext): SQL {
  return viewerAssignedTo(viewer, sql`${requisitions.jobId}`, "owner");
}

/**
 * The unified column row every queue arm SELECTs (snake_case in SQL, quoted
 * camelCase out). Non-applicable columns are typed NULLs per arm.
 */
interface QueuePageRow {
  kind: EmployerDecisionKind;
  ref: string;
  waitingSinceText: string;
  jobId: string | null;
  candidateName: string | null;
  jobTitle: string | null;
  itemCount: number | null;
  evaluatedCount: number | null;
  latestMessageAt: string | null;
  previewSource: string | null;
  state: string | null;
  candidatePersonId: string | null;
  assigneePersonId: string | null;
  /**
   * The reply arm's routing job ({@link threadRoutingJobSql}) — the job
   * whose owners the unassigned chat is routed to; equals `jobId` while
   * the topic is a job and names the LAST job topic of an agreed-terms
   * chat. NULL on every other arm.
   */
  routingJobId: string | null;
  /**
   * The reply arm's routing recorder ({@link threadRoutingRecorderSql}) — the
   * full-staff recorder of the agreement a never-had-a-job chat is about.
   * NULL whenever `routingJobId` is set, and on every other arm.
   */
  routingRecorderPersonId: string | null;
}

function evaluateArmSelect(where: SQL, limit: number, offset = 0): SQL {
  // Hand-qualified correlated subqueries (the `listEvaluationRequestsPage`
  // caveat: drizzle renders interpolated columns unqualified in sql`` select
  // fields, which the inner FROM would capture).
  return sql`(
    SELECT
      'evaluate' AS kind,
      ${evaluationRequests.id} AS ref,
      ${evaluationRequests.createdAt} AS waiting_since,
      ${evaluationRequests.jobId} AS job_id,
      (
        SELECT count(*)::int FROM evaluation_request_items i
        WHERE i.request_id = "evaluation_requests"."id"
          AND i.organization_id = "evaluation_requests"."organization_id"
      ) AS item_count,
      (
        SELECT count(*)::int FROM evaluation_request_items i
        WHERE i.request_id = "evaluation_requests"."id"
          AND i.organization_id = "evaluation_requests"."organization_id"
          AND i.evaluated_at IS NOT NULL
      ) AS evaluated_count,
      NULL::timestamptz AS latest_message_at,
      NULL::text AS preview_source,
      NULL::text AS state,
      -- The single candidate of a one-item request (the workflow's shape)
      -- identifies the candidate for the card. Bundles stay anonymous.
      (
        SELECT CASE WHEN count(*) = 1 THEN min(i.person_id::text)::uuid END
        FROM evaluation_request_items i
        WHERE i.request_id = "evaluation_requests"."id"
          AND i.organization_id = "evaluation_requests"."organization_id"
      ) AS candidate_person_id,
      NULL::uuid AS assignee_person_id,
      NULL::uuid AS routing_job_id,
      NULL::uuid AS routing_recorder_person_id
    FROM ${evaluationRequests}
    WHERE ${where}
    ORDER BY waiting_since DESC, ref ASC
    LIMIT ${limit} OFFSET ${offset}
  )`;
}

function scheduleArmSelect(core: SQL, limit: number, offset = 0): SQL {
  return sql`(
    SELECT
      'schedule' AS kind,
      ${candidacies.id} AS ref,
      ${SCHEDULE_WAITING_SINCE} AS waiting_since,
      ${requisitions.jobId} AS job_id,
      NULL::int AS item_count,
      NULL::int AS evaluated_count,
      NULL::timestamptz AS latest_message_at,
      NULL::text AS preview_source,
      NULL::text AS state,
      ${candidacies.personId} AS candidate_person_id,
      NULL::uuid AS assignee_person_id,
      NULL::uuid AS routing_job_id,
      NULL::uuid AS routing_recorder_person_id
    ${core}
    ORDER BY waiting_since DESC, ref ASC
    LIMIT ${limit} OFFSET ${offset}
  )`;
}

function advanceArmSelect(core: SQL, limit: number, offset = 0): SQL {
  return sql`(
    SELECT
      'advance' AS kind,
      ${candidacies.id} AS ref,
      ${ADVANCE_WAITING_SINCE} AS waiting_since,
      ${requisitions.jobId} AS job_id,
      NULL::int AS item_count,
      NULL::int AS evaluated_count,
      NULL::timestamptz AS latest_message_at,
      NULL::text AS preview_source,
      ${candidacies.state} AS state,
      ${candidacies.personId} AS candidate_person_id,
      NULL::uuid AS assignee_person_id,
      NULL::uuid AS routing_job_id,
      NULL::uuid AS routing_recorder_person_id
    ${core}
    ORDER BY waiting_since DESC, ref ASC
    LIMIT ${limit} OFFSET ${offset}
  )`;
}

function replyArmSelect(core: SQL, limit: number, offset = 0): SQL {
  return sql`(
    SELECT
      'reply' AS kind,
      ${threads.id} AS ref,
      latest.created_at AS waiting_since,
      CASE WHEN ${threads.subjectKind} = 'job' THEN ${threads.subjectRef} END AS job_id,
      NULL::int AS item_count,
      NULL::int AS evaluated_count,
      latest.created_at AS latest_message_at,
      latest.snippet_source AS preview_source,
      NULL::text AS state,
      ${threadParticipants.personId} AS candidate_person_id,
      ${threadWorkstates.assigneePersonId} AS assignee_person_id,
      ${threadRoutingJobSql()} AS routing_job_id,
      ${threadRoutingRecorderSql()} AS routing_recorder_person_id
    ${core}
    ORDER BY waiting_since DESC, ref ASC
    LIMIT ${limit} OFFSET ${offset}
  )`;
}

/**
 * The viewer's applicable page arms, or ONE kind's arm when `kind` names it
 * (a tab); non-evaluate arms require full staff. `matched` has no SQL arm: `[]`.
 */
function armSelects(
  viewer: ViewerContext,
  limit: number,
  kind?: EmployerDecisionKind,
  offset = 0,
): SQL[] {
  const arms: [EmployerDecisionKind, SQL][] = [
    ["evaluate", evaluateArmSelect(evaluateArmWhere(viewer), limit, offset)],
  ];
  if (viewer.isFullStaff) {
    arms.push(
      [
        "schedule",
        scheduleArmSelect(
          scheduleArmCore(viewer.organizationId, ownerRouting(viewer)),
          limit,
          offset,
        ),
      ],
      [
        "advance",
        advanceArmSelect(
          advanceArmCore(viewer.organizationId, ownerRouting(viewer)),
          limit,
          offset,
        ),
      ],
      [
        "reply",
        replyArmSelect(
          replyArmCore(viewer.organizationId, replyRouting(viewer), viewer),
          limit,
          offset,
        ),
      ],
    );
  }
  return arms.filter(([armKind]) => kind === undefined || armKind === kind).map(([, arm]) => arm);
}

/**
 * The detail read's one arm uses the same open predicates as the page arms
 * with addressee routing removed (a staff member whose turn it is not still
 * sees the entry, banner-disabled by the UI) and the ref equality pushed
 * down. The reader is never removed: each arm keeps its seat gate. `ref` is
 * UUID-validated by the caller before the cast reaches SQL.
 */
function detailArmSelect(
  kind: Exclude<EmployerDecisionKind, "matched">,
  ref: string,
  viewer: ViewerContext,
): SQL {
  const organizationId = viewer.organizationId;
  const anyAddressee = sql`TRUE`;
  switch (kind) {
    case "evaluate":
      // The job-visibility gate is one of three doors here, not the only one
      // (ADR-0149 explicit_invitation): the request itself disclosed the job
      // to its parties.
      return evaluateArmSelect(
        sql`${evaluateArmOpenWhere(organizationId)} AND ${evaluationRequests.id} = ${ref}::uuid
          AND ${evaluateDetailReader(viewer)}`,
        1,
      );
    case "schedule":
      return scheduleArmSelect(
        sql`${scheduleArmCore(organizationId, anyAddressee)} AND ${candidacies.id} = ${ref}::uuid
          AND ${jobRefVisible(viewer, sql`${requisitions.jobId}`)}`,
        1,
      );
    case "advance":
      return advanceArmSelect(
        sql`${advanceArmCore(organizationId, anyAddressee)} AND ${candidacies.id} = ${ref}::uuid
          AND ${jobRefVisible(viewer, sql`${requisitions.jobId}`)}`,
        1,
      );
    case "reply":
      return replyArmSelect(
        sql`${replyArmCore(organizationId, anyAddressee, viewer)} AND ${threads.id} = ${ref}::uuid
          AND ${jobRefVisible(viewer, threadVisibilityJobSql())}`,
        1,
      );
  }
}

/**
 * Merge the arm selections, join the display facets on the merged
 * rows (candidate name by person id; job title
 * organization-scoped), and take the page.
 */
async function selectQueueRows(
  tx: Transaction,
  context: DisclosureContext,
  arms: SQL[],
  outerLimit: SQL,
): Promise<QueuePageRow[]> {
  const union = sql.join(arms, sql` UNION ALL `);
  const result = await tx.execute(sql`
    SELECT
      page.kind AS "kind",
      page.ref AS "ref",
      page.waiting_since::text AS "waitingSinceText",
      page.job_id AS "jobId",
      page.item_count AS "itemCount",
      page.evaluated_count AS "evaluatedCount",
      page.latest_message_at::text AS "latestMessageAt",
      page.preview_source AS "previewSource",
      page.state AS "state",
      page.candidate_person_id AS "candidatePersonId",
      page.assignee_person_id AS "assigneePersonId",
      page.routing_job_id AS "routingJobId",
      page.routing_recorder_person_id AS "routingRecorderPersonId",
      candidate_by_id.name AS "candidateName",
      ${jobs.title} AS "jobTitle"
    FROM (${union}) AS page
    LEFT JOIN ${persons} AS candidate_by_id
      ON candidate_by_id.id = page.candidate_person_id
    LEFT JOIN ${jobs}
      ON ${jobs.id} = page.job_id AND ${jobs.organizationId} = ${context.organizationId}
    ORDER BY page.waiting_since DESC, page.ref ASC
    ${outerLimit}
  `);
  const rows = result.rows as unknown as QueuePageRow[];
  // The consent fold (ADR-0200): a queue row names the candidate only under
  // an active full grant; otherwise the name seat carries the pseudonymous
  // handle. Applying wrote the grant, so a live pipeline reads full in
  // practice — a later withdrawal wins the fold here too, no exception.
  const identities = await resolveCandidateIdentitiesByPersonIds(
    tx,
    context,
    rows.flatMap((row) => (row.candidatePersonId === null ? [] : [row.candidatePersonId])),
  );
  return rows.map((row) =>
    row.candidatePersonId === null || row.candidateName === null
      ? row
      : {
          ...row,
          candidateName: candidateDisplayName(
            identities.get(row.candidatePersonId),
            row.candidatePersonId,
            row.candidateName,
          ),
        },
  );
}

/**
 * Batch-fetch the page's schedule decisions' accepted unconfirmed slots, starts_at ascending — future slots
 * only, matching {@link scheduleArmCore}'s freshness predicate. A past slot never renders a "Confirm this
 * slot" action even while the arm entry remains because of other future slots.
 */
async function acceptedSlotsByCandidacy(
  tx: Transaction,
  context: DisclosureContext,
  candidacyIds: string[],
): Promise<Map<string, EmployerScheduleDecision["slots"]>> {
  const byCandidacy = new Map<string, EmployerScheduleDecision["slots"]>();
  if (candidacyIds.length === 0) return byCandidacy;
  const rows = await tx
    .select({
      // Non-null by construction: the WHERE below keys on candidacy_id.
      candidacyId: sql<string>`${interviewSlots.candidacyId}`,
      slotId: interviewSlots.id,
      startsAt: interviewSlots.startsAt,
      endsAt: interviewSlots.endsAt,
    })
    .from(interviewSlots)
    .where(
      and(
        eq(interviewSlots.organizationId, context.organizationId),
        inArray(interviewSlots.candidacyId, candidacyIds),
        eq(interviewSlots.status, "proposed"),
        eq(interviewSlots.candidateResponse, "accepted"),
        sql`${interviewSlots.startsAt} > now()`,
      ),
    )
    .orderBy(asc(interviewSlots.startsAt), asc(interviewSlots.id));
  for (const row of rows) {
    byCandidacy.set(row.candidacyId, [
      ...(byCandidacy.get(row.candidacyId) ?? []),
      { slotId: row.slotId, startsAt: row.startsAt, endsAt: row.endsAt },
    ]);
  }
  return byCandidacy;
}

/**
 * Batch-fetch the no-schedule leg's fact (D-139) for the page's schedule
 * rows whose accepted-slot list came back empty: the LAST confirmed slot
 * (the arm's own `confirmed_at DESC, id DESC` rule — first row per candidacy
 * wins) when it was cancelled with its side and instant recorded, plus the
 * cancelling staff member's display name (the employer side only; the
 * candidate's cancellation names no staff person, and an erased person's
 * SET NULL simply renders no name — no invented names) and the candidate's
 * own words. A candidacy whose last confirmed slot is not such a
 * cancellation is absent from the map — a between-statements race (a
 * proposal or a confirm landing after the arm read) drops its entry honestly.
 */
async function cancelledInterviewsByCandidacy(
  tx: Transaction,
  context: DisclosureContext,
  candidacyIds: string[],
): Promise<Map<string, NonNullable<EmployerScheduleDecision["cancelled"]>>> {
  const byCandidacy = new Map<string, NonNullable<EmployerScheduleDecision["cancelled"]>>();
  if (candidacyIds.length === 0) return byCandidacy;
  const rows = await tx
    .select({
      // Non-null by construction: the WHERE below keys on candidacy_id.
      candidacyId: sql<string>`${interviewSlots.candidacyId}`,
      status: interviewSlots.status,
      startsAt: interviewSlots.startsAt,
      cancelledAt: interviewSlots.cancelledAt,
      cancelledBy: interviewSlots.cancelledBy,
      actorName: persons.name,
      candidateAvailabilityNote: interviewSlots.candidateAvailabilityNote,
    })
    .from(interviewSlots)
    .leftJoin(persons, eq(persons.id, interviewSlots.cancelledByPersonId))
    .where(
      and(
        eq(interviewSlots.organizationId, context.organizationId),
        inArray(interviewSlots.candidacyId, candidacyIds),
        sql`${interviewSlots.confirmedAt} IS NOT NULL`,
      ),
    )
    .orderBy(desc(interviewSlots.confirmedAt), desc(interviewSlots.id));
  const seen = new Set<string>();
  for (const row of rows) {
    // First row per candidacy is the LAST confirmed slot; a later row never
    // stands in for it — the fact is that slot's or nobody's.
    if (seen.has(row.candidacyId)) continue;
    seen.add(row.candidacyId);
    if (row.status !== "cancelled" || row.cancelledAt === null || row.cancelledBy === null) {
      continue;
    }
    byCandidacy.set(row.candidacyId, {
      startsAt: row.startsAt,
      cancelledAt: row.cancelledAt,
      cancelledBy: row.cancelledBy,
      actorName: row.cancelledBy === "employer" ? row.actorName : null,
      candidateAvailabilityNote: row.candidateAvailabilityNote,
    });
  }
  return byCandidacy;
}

/**
 * Batch-fetch the page's pre-offer advance decisions' completed,
 * employer-unverdicted slot — the same composed predicate as
 * {@link advanceArmCore}'s LATERAL, so the entry and its pair material can
 * never disagree, and the map's presence IS the leg: a candidacy in it rides
 * the post-interview leg, an `applied` one missing from it the
 * document-screening leg. Several confirmed slots may exist per candidacy;
 * the explicit DESC ordering resolves the LATEST completed unverdicted one
 * (the arm's own `starts_at DESC, id DESC` rule). A `screening_passed` or
 * `interviewing` candidacy missing from the map (a verdict recorded between
 * statements) drops its entry honestly.
 */
async function doneSlotsByCandidacy(
  tx: Transaction,
  context: DisclosureContext,
  candidacyIds: string[],
): Promise<Map<string, NonNullable<EmployerAdvanceDecision["doneSlot"]>>> {
  const byCandidacy = new Map<string, NonNullable<EmployerAdvanceDecision["doneSlot"]>>();
  if (candidacyIds.length === 0) return byCandidacy;
  const rows = await tx
    .select({
      // Non-null by construction: the WHERE below keys on candidacy_id.
      candidacyId: sql<string>`${interviewSlots.candidacyId}`,
      slotId: interviewSlots.id,
      candidateVerdict: interviewSlots.candidateVerdict,
      candidateVerdictAt: interviewSlots.candidateVerdictAt,
    })
    .from(interviewSlots)
    .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
    .where(
      and(
        inArray(interviewSlots.candidacyId, candidacyIds),
        sql`${interviewDoneSlotConditions(context.organizationId, sql`${candidacies.id}`)}`,
        sql`${interviewSlots.employerVerdict} IS NULL`,
      ),
    )
    .orderBy(desc(interviewSlots.startsAt), desc(interviewSlots.id));
  for (const row of rows) {
    // First row per candidacy wins: DESC ordering makes it the latest done
    // slot — the same rule as {@link advanceArmCore}'s LATERAL.
    if (byCandidacy.has(row.candidacyId)) continue;
    byCandidacy.set(row.candidacyId, {
      slotId: row.slotId,
      candidateVerdict: row.candidateVerdict,
      candidateVerdictAt: row.candidateVerdictAt,
    });
  }
  return byCandidacy;
}

/**
 * Resolved addressee material for one page of rows, fetched in O(page)
 * bounded queries. Every non-`evaluate` list
 * filters to full staff. Empty resolutions (a concurrent assignment change
 * between statements) drop the entry — an addressee-less decision never
 * leaves this module.
 */
interface AddresseeMaterial {
  ownersByJob: Map<string, DecisionAddressee[]>;
  evaluatorByRequest: Map<string, DecisionAddressee>;
  /** Thread assignee (full-staff filtered) by thread id — absent = unassigned. */
  assigneeByThread: Map<string, DecisionAddressee>;
  /** The routing recorder (full-staff filtered) by person id — the unassigned, never-had-a-job reply. */
  recorderByPerson: Map<string, DecisionAddressee>;
}

/**
 * One forward-resolved addressee: the display projection
 * ({@link DecisionAddressee}) PLUS the recipient token the notification seam
 * publishes to. Exported only for package-internal reuse; the public
 * `DecisionAddressee` contract deliberately does NOT carry `subjectToken`.
 */
export interface ForwardAddressee {
  personId: string;
  name: string;
  subjectToken: string;
}

function toDecisionAddressee(addressee: ForwardAddressee): DecisionAddressee {
  return { personId: addressee.personId, name: addressee.name };
}

/**
 * Full-staff-filtered `(job_id, role)` assignment addressees for a job set — the shared forward resolution of
 * "who is this owner-routed decision addressed to": the queue's display `addressees` and the
 * notification fire points (`message_received` staff recipients, `candidacy_advance_pending`,
 * `interview_slot_responded`) call THIS function, so the display and notifications can never disagree by
 * construction. On the `index.ts` public API for one reader outside this package: the EE module's job-cap
 * notification arm, which addresses the job's owners the way the core fire points do. Takes `(dbOrTx,
 * organizationId)` rather than a full {@link DisclosureContext} because the notification seams derive the organization from
 * the written row.
 */
export async function staffAddresseesByJob(
  db: AnyDb | Transaction,
  organizationId: string,
  jobIds: string[],
  role: "owner" | "interviewer",
): Promise<Map<string, ForwardAddressee[]>> {
  const byJob = new Map<string, ForwardAddressee[]>();
  if (jobIds.length === 0) return byJob;
  const rows = await db
    .select({
      jobId: jobStaffAssignments.jobId,
      personId: persons.id,
      name: persons.name,
      subjectToken: persons.subjectToken,
    })
    .from(jobStaffAssignments)
    .innerJoin(persons, eq(persons.id, jobStaffAssignments.personId))
    .innerJoin(
      orgMemberships,
      and(
        eq(orgMemberships.personId, persons.id),
        eq(orgMemberships.organizationId, organizationId),
        sql`${orgMemberships.role} <> 'evaluator'`,
      ),
    )
    .where(
      and(
        eq(jobStaffAssignments.organizationId, organizationId),
        eq(jobStaffAssignments.role, role),
        inArray(jobStaffAssignments.jobId, jobIds),
      ),
    )
    .orderBy(asc(persons.name), asc(persons.id));
  for (const row of rows) {
    byJob.set(row.jobId, [
      ...(byJob.get(row.jobId) ?? []),
      { personId: row.personId, name: row.name, subjectToken: row.subjectToken },
    ]);
  }
  return byJob;
}

/**
 * The interview evaluation's ADDRESSEE set — every person assigned `owner`
 * OR `interviewer` on the job, deduped, the assignment being the only proxy
 * of attendance this schema has. Deliberately WITHOUT
 * {@link staffAddresseesByJob}'s `evaluator`-seat exclusion: that seat is
 * exactly who receives `evaluation_requested`, and the decision-maker whose
 * only assignment is `owner` is no exception either — the failure this set
 * exists to close is the owner's record arriving days late. Membership in
 * the organization is still required (an assignment surviving a removed
 * member resolves nobody). Exported for package-internal reuse ONLY.
 */
export async function interviewEvaluationAddresseesByJob(
  db: AnyDb | Transaction,
  organizationId: string,
  jobIds: string[],
): Promise<Map<string, ForwardAddressee[]>> {
  const byJob = new Map<string, ForwardAddressee[]>();
  if (jobIds.length === 0) return byJob;
  const rows = await db
    .selectDistinct({
      jobId: jobStaffAssignments.jobId,
      personId: persons.id,
      name: persons.name,
      subjectToken: persons.subjectToken,
    })
    .from(jobStaffAssignments)
    .innerJoin(persons, eq(persons.id, jobStaffAssignments.personId))
    .innerJoin(
      orgMemberships,
      and(
        eq(orgMemberships.personId, persons.id),
        eq(orgMemberships.organizationId, organizationId),
      ),
    )
    .where(
      and(
        eq(jobStaffAssignments.organizationId, organizationId),
        inArray(jobStaffAssignments.role, ["owner", "interviewer"]),
        inArray(jobStaffAssignments.jobId, jobIds),
      ),
    )
    .orderBy(asc(persons.name), asc(persons.id));
  for (const row of rows) {
    byJob.set(row.jobId, [
      ...(byJob.get(row.jobId) ?? []),
      { personId: row.personId, name: row.name, subjectToken: row.subjectToken },
    ]);
  }
  return byJob;
}

/**
 * The full-staff thread ASSIGNEE per thread — the reply arm's first-priority
 * addressee, shared by the queue display and the `message_received` staff
 * recipient resolution (see {@link staffAddresseesByJob}). A
 * thread whose assignee is an `evaluator` (or no org member) resolves ABSENT
 * and is unroutable, never a fallback to owners (the {@link replyRouting}
 * asymmetry: owners route only when NO assignee is set). Exported for
 * package-internal reuse ONLY.
 *
 * ADR-0149: when the thread's visibility job
 * ({@link threadVisibilityJobSql} — the topic's job, or the job an
 * agreed-terms chat last had as a topic) is `assignee_only`, the
 * answer is intersected with that job's active assignees — a colleague
 * assigned before the flag was raised is ABSENT here, so a candidate's reply
 * reaches nobody rather than telling them a hidden job exists. Absent is the
 * SAME absence an evaluator assignee already produces, and it does NOT fall
 * back to the owners: the reply arm's asymmetry means an assigned thread is
 * never re-routed. Flag-off jobs keep the answer byte-identically, and the
 * gate lives HERE rather than at the fire point because the queue's display
 * addressees read the same function — gating one would break the equality
 * `decision-notification-parity` guards.
 *
 * `period` puts the same gate to the job of ONE period of the chats instead
 * of their current topic — the reading a chat line's notification is
 * addressed by ({@link threadStaffAddressees}); a period with no job gates
 * nothing, as a chat with no visibility job does.
 */
export async function threadAssigneesByThread(
  db: AnyDb | Transaction,
  organizationId: string,
  threadIds: string[],
  period?: { jobId: string | null },
): Promise<Map<string, ForwardAddressee>> {
  const byThread = new Map<string, ForwardAddressee>();
  if (threadIds.length === 0) return byThread;
  const rows = await db
    .select({
      threadId: threadWorkstates.threadId,
      personId: persons.id,
      name: persons.name,
      subjectToken: persons.subjectToken,
      role: orgMemberships.role,
    })
    .from(threadWorkstates)
    .innerJoin(persons, eq(persons.id, threadWorkstates.assigneePersonId))
    // The subject axis the gate needs. `thread_id` is an FK, so the id leg
    // drops nothing; the organization leg is the choke's own invariant (the
    // writer files the row under the organization it matched the thread in)
    // rather than an FK, so it is stated here as a condition, not assumed.
    .innerJoin(
      threads,
      and(
        eq(threads.id, threadWorkstates.threadId),
        eq(threads.organizationId, threadWorkstates.organizationId),
      ),
    )
    .leftJoin(
      orgMemberships,
      and(
        eq(orgMemberships.personId, persons.id),
        eq(orgMemberships.organizationId, organizationId),
      ),
    )
    .where(
      and(
        eq(threadWorkstates.organizationId, organizationId),
        inArray(threadWorkstates.threadId, threadIds),
        jobRefRecipientSql({
          organizationId: sql`${organizationId}`,
          jobId: period === undefined ? threadVisibilityJobSql() : sql`${period.jobId}::uuid`,
          recipientToken: sql`${persons.subjectToken}`,
        }),
      ),
    );
  for (const row of rows) {
    // A non-full-staff assignee never receives a reply decision.
    if (row.role !== null && row.role !== "evaluator") {
      byThread.set(row.threadId, {
        personId: row.personId,
        name: row.name,
        subjectToken: row.subjectToken,
      });
    }
  }
  return byThread;
}

function isOwnerRoutedKind(row: QueuePageRow) {
  return row.kind === "schedule" || row.kind === "advance";
}

function rowOwnerJobIds(row: QueuePageRow) {
  return isOwnerRoutedKind(row) && row.jobId !== null
    ? [row.jobId]
    : row.kind === "reply" && row.assigneePersonId === null && row.routingJobId !== null
      ? [row.routingJobId]
      : [];
}

function rowRoutingRecorderPersonIds(row: QueuePageRow) {
  return row.kind === "reply" &&
    row.assigneePersonId === null &&
    row.routingJobId === null &&
    row.routingRecorderPersonId !== null
    ? [row.routingRecorderPersonId]
    : [];
}

async function resolveAddressees(
  tx: Transaction,
  context: DisclosureContext,
  rows: QueuePageRow[],
): Promise<AddresseeMaterial> {
  const ownerJobIds = [...new Set(rows.flatMap((row) => rowOwnerJobIds(row)))];
  const evaluateRefs = rows.filter((row) => row.kind === "evaluate").map((row) => row.ref);
  const assignedThreads = rows.filter(
    (row) => row.kind === "reply" && row.assigneePersonId !== null,
  );

  const ownersByJob = new Map(
    [...(await staffAddresseesByJob(tx, context.organizationId, ownerJobIds, "owner"))].map(
      ([jobId, addressees]) => [jobId, addressees.map(toDecisionAddressee)],
    ),
  );
  const evaluatorByRequest = new Map<string, DecisionAddressee>();
  if (evaluateRefs.length > 0) {
    const evaluatorRows = await tx
      .select({ requestId: evaluationRequests.id, personId: persons.id, name: persons.name })
      .from(evaluationRequests)
      .innerJoin(persons, eq(persons.id, evaluationRequests.evaluatorPersonId))
      .where(
        and(
          eq(evaluationRequests.organizationId, context.organizationId),
          inArray(evaluationRequests.id, evaluateRefs),
        ),
      );
    for (const row of evaluatorRows) {
      evaluatorByRequest.set(row.requestId, { personId: row.personId, name: row.name });
    }
  }

  const assigneeByThread = new Map(
    [
      ...(await threadAssigneesByThread(
        tx,
        context.organizationId,
        assignedThreads.map((row) => row.ref),
      )),
    ].map(([threadId, assignee]) => [threadId, toDecisionAddressee(assignee)]),
  );

  const recorderByPerson = new Map(
    [
      ...(await fullStaffAddresseesByPerson(
        tx,
        context.organizationId,
        rows.flatMap((row) => rowRoutingRecorderPersonIds(row)),
      )),
    ].map(([personId, recorder]) => [personId, toDecisionAddressee(recorder)]),
  );

  return { ownersByJob, evaluatorByRequest, assigneeByThread, recorderByPerson };
}

/** The row's resolved addressee list; `[]` means "drop the entry". */
function addresseesOf(row: QueuePageRow, material: AddresseeMaterial): DecisionAddressee[] {
  switch (row.kind) {
    case "evaluate": {
      const evaluator = material.evaluatorByRequest.get(row.ref);
      return evaluator === undefined ? [] : [evaluator];
    }
    case "schedule":
    case "advance":
      return row.jobId === null ? [] : (material.ownersByJob.get(row.jobId) ?? []);
    case "reply": {
      if (row.assigneePersonId !== null) {
        const assignee = material.assigneeByThread.get(row.ref);
        return assignee === undefined ? [] : [assignee];
      }
      if (row.routingJobId !== null) return material.ownersByJob.get(row.routingJobId) ?? [];
      const recorder =
        row.routingRecorderPersonId === null
          ? undefined
          : material.recorderByPerson.get(row.routingRecorderPersonId);
      return recorder === undefined ? [] : [recorder];
    }
    case "matched":
      // Not a SQL arm: matched is derived (`matchedDecisionsInTx`) and never
      // reaches a page row.
      return [];
  }
}

/**
 * Batch: how many doc-lane aspects each job's evaluation form defines — the applied leg's
 * steering fact. Absent form = 0; the card
 * only ever reads the COUNT (the definitions themselves are the decision
 * detail's own loader read), so the supply stays minimal.
 */
async function docAspectCountsByJob(
  tx: Transaction,
  context: DisclosureContext,
  jobIds: string[],
): Promise<Map<string, number>> {
  const ids = [...new Set(jobIds)];
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({
      jobId: jobEvaluationForms.jobId,
      count: sql<number>`jsonb_array_length(${jobEvaluationForms.aspects} -> 'doc')::int`,
    })
    .from(jobEvaluationForms)
    .where(
      and(
        eq(jobEvaluationForms.organizationId, context.organizationId),
        inArray(jobEvaluationForms.jobId, ids),
      ),
    );
  return new Map(rows.map((row) => [row.jobId, row.count]));
}

/** Assemble + Zod-parse one page row (only fetched rows parse, ADR-0100); `null` = dropped. */
function toDecision(
  row: QueuePageRow,
  material: AddresseeMaterial,
  acceptedSlots: Map<string, EmployerScheduleDecision["slots"]>,
  cancelledInterviews: Map<string, NonNullable<EmployerScheduleDecision["cancelled"]>>,
  doneSlots: Map<string, NonNullable<EmployerAdvanceDecision["doneSlot"]>>,
  docAspectCounts: Map<string, number>,
  evaluationProgress: Map<string, { evaluated: number; total: number }>,
): EmployerDecision | null {
  const addressees = addresseesOf(row, material);
  // Structurally addressee-less entries never leave this module;
  // page rows always contain the viewer, so an empty list here is a
  // between-statements race (READ COMMITTED) — drop honestly.
  if (addressees.length === 0) return null;
  const common = {
    ref: row.ref,
    waitingSince: new Date(row.waitingSinceText),
    jobId: row.jobId,
    addressees,
    subject: {
      candidateName: row.candidateName,
      jobTitle: row.jobTitle,
      // The FK the arm already reads (typed NULL on evaluate) — no
      // re-resolution, no widening.
      personId: row.candidatePersonId,
    },
  };
  switch (row.kind) {
    case "evaluate":
      return employerDecisionSchema.parse({
        kind: "evaluate",
        ...common,
        itemCount: row.itemCount,
        evaluatedCount: row.evaluatedCount,
      });
    case "schedule": {
      const candidacySlots = acceptedSlots.get(row.ref) ?? [];
      // The confirm shape whenever accepted slots stand; else the
      // no-schedule shape on its recorded cancellation. Neither — a
      // concurrent confirm/cancel/proposal between statements — is
      // meaningless; drop it.
      if (candidacySlots.length > 0) {
        return employerDecisionSchema.parse({
          kind: "schedule",
          ...common,
          slots: candidacySlots,
          cancelled: null,
        });
      }
      const cancelled = cancelledInterviews.get(row.ref);
      if (cancelled === undefined) return null;
      return employerDecisionSchema.parse({ kind: "schedule", ...common, slots: [], cancelled });
    }
    case "advance": {
      // The leg is the slot fact: a completed unverdicted slot on a
      // pre-offer candidacy is the post-interview leg whatever the stamp.
      const doneSlot = doneSlots.get(row.ref);
      if (doneSlot !== undefined) {
        return employerDecisionSchema.parse({
          kind: "advance",
          ...common,
          state: row.state,
          doneSlot,
          // The collection summary — from the ledger at query
          // time; without requests, only the link appears.
          evaluationProgress: evaluationProgress.get(doneSlot.slotId) ?? null,
        });
      }
      // A pre-offer row supplied on the post-interview leg whose slot got a
      // verdict between statements has no leg left (only `applied` falls
      // back to document screening) — drop honestly. The `applied` fallback
      // keeps the SQL-side `waitingSince` (`done.starts_at`) for this one
      // read; the next read keys it on `state_changed_at` again.
      if (isPreOfferState(row.state) && !isDocLegState(row.state)) return null;
      return employerDecisionSchema.parse({
        kind: "advance",
        ...common,
        state: row.state,
        doneSlot: null,
        // The document-screening leg's steering fact; the nudge
        // legs (offered/accepted) keep the schema default 0.
        ...(isDocLegState(row.state) &&
          row.jobId !== null && { docAspectCount: docAspectCounts.get(row.jobId) ?? 0 }),
      });
    }
    case "reply":
      return employerDecisionSchema.parse({
        kind: "reply",
        ...common,
        latestMessageAt: new Date(row.waitingSinceText),
        preview: deriveSnippet(row.previewSource),
      });
    case "matched":
      // Matched never rides a page row (it is derived), so this is unreachable
      // by construction.
      return null;
  }
}

/**
 * The matched arm (ADR-0235 §5) — the queue's one READ-TIME DERIVED
 * kind, the twin of the candidate queue's match cards: the viewer's matched
 * candidates from the match seam's company read (every job the viewer owns,
 * the seam's order, jobs alternated), each addressed to its job's owners
 * through the same `staffAddresseesByJob` the owner-routed arms use, so the
 * card's named owners and the notification recipients can never disagree. An
 * evaluator holds no owner assignment and reads nothing here; an entry whose
 * owners resolve empty (a between-statements race) drops honestly, like the
 * SQL arms. No exposure is recorded here — the face that draws a slice
 * records it (`recordMatchedExposureInTx`), never a count.
 */
async function matchedDecisionsInTx(
  tx: Transaction,
  context: DisclosureContext,
  viewer: ViewerContext,
  now: Date,
): Promise<{ decisions: EmployerMatchedDecision[]; drawn: MatchedCandidate[] }> {
  if (!viewer.isFullStaff) return { decisions: [], drawn: [] };
  const entries = await listMatchedCandidatesForStaffInTx(tx, context, {
    personId: viewer.personId,
    now,
  });
  if (entries.length === 0) return { decisions: [], drawn: [] };
  const ownersByJob = await staffAddresseesByJob(
    tx,
    context.organizationId,
    [...new Set(entries.map((entry) => entry.jobId))],
    "owner",
  );
  const decisions: EmployerMatchedDecision[] = [];
  const drawn: MatchedCandidate[] = [];
  for (const entry of entries) {
    const addressees = (ownersByJob.get(entry.jobId) ?? []).map(toDecisionAddressee);
    if (addressees.length === 0) continue;
    const decision = employerDecisionSchema.parse({
      kind: "matched",
      ref: entry.ref,
      waitingSince: entry.waitingSince,
      jobId: entry.jobId,
      addressees,
      subject: {
        candidateName: entry.candidateName,
        personId: entry.personId,
        jobTitle: entry.jobTitle,
      },
      identified: entry.identified,
      origin: entry.origin,
      interestArrivedAt: entry.interestArrivedAt,
      note: entry.note,
      fit: entry.fit,
    });
    if (decision.kind !== "matched") throw new Error("the matched arm parsed another kind");
    decisions.push(decision);
    drawn.push(entry);
  }
  return { decisions, drawn };
}

function rowDocLegJobIds(row: QueuePageRow) {
  return row.kind === "advance" && isDocLegState(row.state) && row.jobId !== null
    ? [row.jobId]
    : [];
}

async function pageEntries(
  tx: Transaction,
  context: DisclosureContext,
  rows: QueuePageRow[],
): Promise<EmployerDecision[]> {
  const material = await resolveAddressees(tx, context, rows);
  const scheduleRefs = rows.filter((row) => row.kind === "schedule").map((row) => row.ref);
  const acceptedSlots = await acceptedSlotsByCandidacy(tx, context, scheduleRefs);
  // The no-schedule leg's fact, read only for the schedule rows the confirm
  // leg did not fill (D-139).
  const cancelledInterviews = await cancelledInterviewsByCandidacy(
    tx,
    context,
    scheduleRefs.filter((ref) => !acceptedSlots.has(ref)),
  );
  const doneSlots = await doneSlotsByCandidacy(
    tx,
    context,
    rows.filter((row) => row.kind === "advance" && isPreOfferState(row.state)).map((r) => r.ref),
  );
  const docAspectCounts = await docAspectCountsByJob(
    tx,
    context,
    rows.flatMap((row) => rowDocLegJobIds(row)),
  );
  // The post-interview cards' collection summaries, batched
  // over the page's done slots.
  const evaluationProgress = await interviewEvaluationProgressBySlot(
    tx,
    context,
    [...doneSlots.values()].map((slot) => slot.slotId),
  );
  return rows.flatMap((row) => {
    const decision = toDecision(
      row,
      material,
      acceptedSlots,
      cancelledInterviews,
      doneSlots,
      docAspectCounts,
      evaluationProgress,
    );
    return decision === null ? [] : [decision];
  });
}

export interface ListEmployerDecisionsPageInput {
  /** The staff member whose turn this is (`persons.id` — the session person). */
  personId: string;
  /** Page size, `1..50` — outside the range is a `RangeError` (default 10). */
  limit?: number;
  /** Skip entries in a single tab. Omit this for the mixed queue. */
  offset?: number;
  /**
   * ONE kind's arm alone (the Decisions tab by kind) — the same
   * predicate and order as the mixed page, narrowed to this kind;
   * the tab's total is the top read's `totalCount` for the kind. Every
   * supplied arm when omitted. `matched` has the match seam's order,
   * not the arrival order, and reads through
   * {@link listEmployerMatchedDecisions} — asking for it here is a
   * `RangeError`.
   */
  kind?: EmployerDecisionKind;
}

/**
 * Each tab skips rows in arrival order, newest first, after applying
 * the viewer's routing rules. The mixed queue merges the newest rows of
 * each kind before choosing its first page.
 * Entries carry all resolved addressees because one decision clears it for
 * everyone whose turn it is. A missing, erased, or foreign
 * person yields one indistinguishable empty page.
 */
export async function listEmployerDecisionsPage(
  db: AnyDb,
  context: DisclosureContext,
  input: ListEmployerDecisionsPageInput,
): Promise<EmployerDecisionsPage> {
  const limit = input.limit ?? 10;
  assertLimit(limit, "limit");
  const offset = decisionOffset(input.offset, limit);
  if (input.offset !== undefined && input.kind === undefined) {
    throw new RangeError("a decision offset requires a kind");
  }
  if (input.kind === "matched") {
    throw new RangeError("the matched kind pages by offset — use listEmployerMatchedDecisions");
  }
  return await withTransaction(db, async (tx) => {
    const viewer = await viewerInTx(tx, context, input.personId);
    if (viewer === null) return { entries: [] };
    const arms = armSelects(viewer, limit, input.kind, offset);
    if (arms.length === 0) return { entries: [] };
    const rows = await selectQueueRows(tx, context, arms, sql`LIMIT ${limit}`);
    return { entries: await pageEntries(tx, context, rows) };
  });
}

export interface ListEmployerMatchedDecisionsInput {
  /** The staff member whose turn this is (`persons.id` — the session person). */
  personId: string;
  /** How many entries to skip — the tab's page window (offset paging: the order is the seam's, not the arrival order). */
  offset?: number;
  /** Page size, `1..50` — outside the range is a `RangeError` (default 10). */
  limit?: number;
  /**
   * The face's exposure surface (R8): when given, the returned slice's
   * engine-origin rows are logged under it, exposure-or-fail; omitted for a
   * count-only read.
   */
  surface?: MatchedCandidatesSurface;
  /** Injectable clock (defaults to now). */
  now?: Date;
}

/**
 * The matched tab's page: the viewer's matched decisions in the
 * seam's order, one offset window of them, plus the kind's total — the
 * derived twin of {@link listEmployerDecisionsPage} for the kind that has
 * no arrival order. A missing, erased, foreign or evaluator person reads
 * one indistinguishable empty page.
 */
export async function listEmployerMatchedDecisions(
  db: AnyDb,
  context: DisclosureContext,
  input: ListEmployerMatchedDecisionsInput,
): Promise<{ entries: EmployerMatchedDecision[]; totalCount: number }> {
  const limit = input.limit ?? 10;
  assertLimit(limit, "limit");
  const offset = input.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError("offset must be a non-negative integer");
  }
  const now = input.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    const viewer = await viewerInTx(tx, context, input.personId);
    if (viewer === null) return { entries: [], totalCount: 0 };
    const { decisions, drawn } = await matchedDecisionsInTx(tx, context, viewer, now);
    const windowEnd = offset + limit;
    const entries = decisions.slice(offset, windowEnd);
    if (input.surface !== undefined) {
      await recordMatchedExposureInTx(tx, context, {
        viewerToken: viewer.subjectToken,
        surface: input.surface,
        entries: drawn.slice(offset, windowEnd),
        now,
      });
    }
    return { entries, totalCount: decisions.length };
  });
}

export interface ListEmployerDecisionsTopInput {
  /** The staff member whose turn this is (`persons.id` — the session person). */
  personId: string;
  /** Per-kind entry cap, `1..50` — outside the range is a `RangeError` (default 3). */
  perKind?: number;
  /**
   * The face's exposure surface (R8) for the matched bucket's shown
   * entries; omitted for a read that only needs the counts (the tabs).
   */
  surface?: MatchedCandidatesSurface;
  /**
   * The caller's word that new matching is paused for the organization
   * (ADR-0133 — the reason stays with the caller; this read never learns
   * why): the matched bucket is neither read nor exposed and reads empty,
   * while the four supplied arms are untouched.
   */
  matchingPaused?: boolean;
  /** Injectable clock (defaults to now). */
  now?: Date;
}

/**
 * The home view (the twin of `listCandidateDecisionsTop`): per
 * kind, the newest `perKind` entries plus the kind's total — the ADR-0100
 * bounded-aggregate shape over EXACTLY the page arms' predicates (shared
 * fragments, so the counts, the tabs and the pages can never disagree). The
 * matched bucket is derived: its entries and its count come from one read,
 * and a paused caller gets it empty without a read (`matchingPaused`).
 * A missing, erased or foreign person reads every bucket empty.
 */
export async function listEmployerDecisionsTop(
  db: AnyDb,
  context: DisclosureContext,
  input: ListEmployerDecisionsTopInput,
): Promise<EmployerDecisionsTop> {
  const perKind = input.perKind ?? 3;
  assertLimit(perKind, "perKind");
  const now = input.now ?? new Date();
  const empty = () => ({ entries: [], totalCount: 0 });
  return await withTransaction(db, async (tx) => {
    const viewer = await viewerInTx(tx, context, input.personId);
    if (viewer === null) {
      return {
        schedule: empty(),
        reply: empty(),
        advance: empty(),
        evaluate: empty(),
        matched: empty(),
      };
    }
    // Each arm's own LIMIT keeps its newest `perKind` rows; the outer read
    // takes them all (no merged cap), so no arm starves another.
    const rows = await selectQueueRows(tx, context, armSelects(viewer, perKind), sql``);
    const countResult = await tx.execute(countsSelect(viewer));
    const counts = countResult.rows[0] as unknown as Record<
      "schedule" | "advance" | "reply" | "evaluate",
      number
    >;
    const buckets: {
      schedule: EmployerScheduleDecision[];
      reply: EmployerReplyDecision[];
      advance: EmployerAdvanceDecision[];
      evaluate: EmployerEvaluateDecision[];
    } = { schedule: [], reply: [], advance: [], evaluate: [] };
    for (const decision of await pageEntries(tx, context, rows)) {
      // The parse discriminated on `kind`, so each push is type-safe;
      // matched never arrives from a page row.
      if (decision.kind === "schedule") buckets.schedule.push(decision);
      else if (decision.kind === "reply") buckets.reply.push(decision);
      else if (decision.kind === "advance") buckets.advance.push(decision);
      else if (decision.kind === "evaluate") buckets.evaluate.push(decision);
    }
    // Paused: the bucket folds without a read, so nothing is exposed
    // either (logged ≡ shown, ADR-0072 — a folded row is not shown).
    const matched =
      input.matchingPaused === true
        ? { decisions: [], drawn: [] }
        : await matchedDecisionsInTx(tx, context, viewer, now);
    if (input.surface !== undefined && input.matchingPaused !== true) {
      await recordMatchedExposureInTx(tx, context, {
        viewerToken: viewer.subjectToken,
        surface: input.surface,
        entries: matched.drawn.slice(0, perKind),
        now,
      });
    }
    return {
      schedule: { entries: buckets.schedule, totalCount: counts.schedule },
      reply: { entries: buckets.reply, totalCount: counts.reply },
      advance: { entries: buckets.advance, totalCount: counts.advance },
      evaluate: { entries: buckets.evaluate, totalCount: counts.evaluate },
      matched: {
        entries: matched.decisions.slice(0, perKind),
        totalCount: matched.decisions.length,
      },
    } satisfies EmployerDecisionsTop;
  });
}

/** The four supplied arms' bounded count subqueries — one statement, shared predicates. */
function countsSelect(viewer: ViewerContext): SQL {
  const zero = sql`0`;
  const full = viewer.isFullStaff;
  return sql`
    SELECT
      ${full ? sql`(SELECT count(*)::int ${scheduleArmCore(viewer.organizationId, ownerRouting(viewer))})` : zero} AS "schedule",
      ${full ? sql`(SELECT count(*)::int ${advanceArmCore(viewer.organizationId, ownerRouting(viewer))})` : zero} AS "advance",
      ${full ? sql`(SELECT count(*)::int ${replyArmCore(viewer.organizationId, replyRouting(viewer), viewer)})` : zero} AS "reply",
      (SELECT count(*)::int FROM ${evaluationRequests} WHERE ${evaluateArmWhere(viewer)}) AS "evaluate"
  `;
}

/**
 * The person's open-decision total — the ONE person-scoped ledger count: the shell badge and
 * the home seeAll read it, and the tabs' per-kind
 * counts sum to it.
 * The aggregate itself is one bounded statement (viewer resolution rides the
 * same two small lookups every read performs first) over the SAME predicate
 * fragments the page arms use, so the badge and the queue are structurally
 * unable to disagree. A missing, erased, or foreign person counts 0. A
 * caller that says new matching is paused (`matchingPaused`) gets the ledger
 * without the matched kind — the same fold the top read applies, so the badge
 * and the folded section still sum (ADR-0133 keeps the reason with the caller).
 */
export async function countOpenDecisionsFor(
  db: AnyDb,
  context: DisclosureContext,
  personId: string,
  input: { now?: Date; matchingPaused?: boolean } = {},
): Promise<number> {
  return await withTransaction(db, async (tx) => {
    const viewer = await viewerInTx(tx, context, personId);
    if (viewer === null) return 0;
    const result = await tx.execute(sql`
      SELECT ("schedule" + "advance" + "reply" + "evaluate")::int AS "total"
      FROM (${countsSelect(viewer)}) AS counts
    `);
    const [row] = result.rows as unknown as { total: number }[];
    // The matched kind counts in the one ledger too — the same
    // derivation the tabs and the home section read, stopped before the
    // per-row material (the badge is read on every staff page), no exposure.
    const matched =
      viewer.isFullStaff && input.matchingPaused !== true
        ? await countMatchedCandidatesForStaffInTx(tx, context, {
            personId: viewer.personId,
            now: input.now ?? new Date(),
          })
        : 0;
    return (row?.total ?? 0) + matched;
  });
}

export interface GetEmployerDecisionDetailInput {
  /** One of the queue kinds — `matched` has no detail seat and always reads `null`. */
  kind: EmployerDecisionKind;
  /** The kind's referent id (requestId / candidacyId / threadId). */
  ref: string;
  /**
   * The viewing staff person, resolved on the roster like every other read
   * of this module (ADR-0185). A decision on an assignee-only job the viewer
   * cannot see reads `null` — byte-identical to a nonexistent ref (ADR-0149);
   * an evaluation request on such a job is read by its parties and admins.
   */
  viewerPersonId: string;
}

/**
 * One open decision by `(kind, ref)`, the module's one read without the addressee predicate: a staff member
 * who is not an addressee still resolves the entry and the UI can show a "<name>'s turn" banner with every
 * operation disabled — `addressees` carries the routed list. Everything else is the page arms' shared open
 * predicates, so the page and the detail can never disagree on what is still waiting.
 *
 * The reader's seat still decides what is read. A reader the roster does not hold reads `null` for every
 * kind; an evaluator seat reads only the evaluation request addressed to it; full staff read the three other
 * kinds on a job visible to them, and an evaluation request by `evaluateDetailReader`.
 *
 * Nonexistent, already-decided, cross-organization, and garbage refs — and every ref for a reader with no
 * seat on it — read one indistinguishable `null` (no existence oracle).
 */
export async function getEmployerDecisionDetail(
  db: AnyDb,
  context: DisclosureContext,
  input: GetEmployerDecisionDetailInput,
): Promise<EmployerDecision | null> {
  // `matched` has no detail seat: its door is the candidate detail
  // page, and the web route sends `/org/decisions/matched/<ref>` there.
  if (input.kind === "matched" || !UUID_PATTERN.test(input.ref)) {
    return null;
  }
  const kind = input.kind;
  return await withTransaction(db, async (tx) => {
    const viewer = await viewerInTx(tx, context, input.viewerPersonId);
    if (viewer === null) return null;
    // Every non-evaluate arm exists only for full staff, here as on the page.
    if (!viewer.isFullStaff && kind !== "evaluate") return null;
    const rows = await selectQueueRows(
      tx,
      context,
      [detailArmSelect(kind, input.ref, viewer)],
      sql`LIMIT 1`,
    );
    const entries = await pageEntries(tx, context, rows);
    return entries[0] ?? null;
  });
}

export interface OpenDecisionJobAggregate {
  count: number;
  oldestWaitingSince: Date;
  /**
   * Open decisions whose addressee set resolves EMPTY under the routing rules. They keep the job waiting but
   * appear in nobody's queue, which drives the board's "No addressee configured" state. This only makes the routing
   * hole visible; it does not change routing. Derived from the SAME per-arm addressee resolution that
   * feeds {@link OpenDecisionJobAggregate.staleAddressees}: `addressees = '[]'` is the unroutable
   * fact, so a flag and the addressees can never disagree, structurally).
   */
  unroutableCount: number;
  /**
   * Open decisions at/over the caller's `staleCutoff`, counted per kind —
   * the board's structured bottleneck row ("{kind}×{n}"). Kinds with zero
   * stale rows are simply absent.
   */
  staleKindCounts: Partial<Record<EmployerDecisionKind, number>>;
  /**
   * The stale decisions' resolved addressees (`{ personId, name }`) — the SQL mirror of {@link
   * addresseesOf} under the routing rules: schedule/advance/unassigned-reply = the
   * job's full-staff owners; evaluate = the request's evaluator; assigned
   * reply = the full-staff assignee. Union over the stale rows, deduped by
   * `personId` (two same-name people stay two addressees),
   * `(name, personId)`-ordered. `[]` = no stale decision has an addressee
   * configured.
   */
  staleAddressees: JobStaffPerson[];
}

/**
 * The full-staff `(job_id, role)` assignees as a `jsonb` array of
 * `{ personId, name }` pairs, `(name, personId)`-ordered — the mirror of
 * {@link staffAddresseesByJob}'s resolution with evaluator assignees filtered
 * out. For owner-routed arms, a non-empty list is the routability fact.
 */
function staffAddressees(organizationId: string, jobIdExpr: SQL, role: string): SQL {
  return sql`coalesce((
    SELECT jsonb_agg(
      jsonb_build_object('personId', ${persons.id}, 'name', ${persons.name})
      ORDER BY ${persons.name}, ${persons.id})
    FROM ${jobStaffAssignments}
    JOIN ${persons}
      ON ${persons.id} = ${jobStaffAssignments.personId}
    JOIN ${orgMemberships}
      ON ${orgMemberships.personId} = ${persons.id}
      AND ${orgMemberships.organizationId} = ${organizationId}
      AND ${orgMemberships.role} <> 'evaluator'
    WHERE ${jobStaffAssignments.organizationId} = ${organizationId}
      AND ${jobStaffAssignments.jobId} = ${jobIdExpr}
      AND ${jobStaffAssignments.role} = ${role}
  ), '[]'::jsonb)`;
}

/**
 * Per-job aggregates of every open decision: the job board's pending-decision count and oldest wait. The
 * four supplied arms' OPEN predicates are the SAME shared fragments the queue page/detail arms use — the queue
 * and the board are structurally unable to disagree on what is still waiting. Routing is removed because this
 * is a viewer-independent job aggregate: a decision that is nobody's turn still keeps the job waiting. ONE
 * UNION ALL + GROUP BY statement, row transfer O(jobs) (ADR-0100 bounded aggregate).
 * Threads without a job do not count toward any job.
 *
 * Each arm additionally carries its resolved addressees (`{ personId, name }` pairs), the SQL mirror of the routing rules +
 * {@link addresseesOf}'s resolution filters: schedule/advance = the job's full-staff owners;
 * evaluate = the request's evaluator; reply = the full-staff assignee, else (unassigned) the job
 * subject's full-staff owners. All name-ordered. `unroutableCount` aggregates the empty resolutions per job —
 * routing itself is untouched: the queue still shows these to nobody. Rows waiting since `staleCutoff` or
 * earlier additionally ride out as per-kind counts plus a personId-deduped addressee union — the board's
 * structured bottleneck row (the threshold itself stays the caller's, `DECISION_WAITING_THRESHOLD_DAYS`
 * in the job-board module).
 *
 * Takes the caller's OPEN transaction — the job-board read model composes this inside its own `withTransaction`
 * transaction. Still ONE statement (aggregate + stale-name legs over one arm CTE).
 */
export async function openDecisionAggregatesByJob(
  tx: Transaction,
  context: DisclosureContext,
  staleCutoff: Date,
): Promise<Map<string, OpenDecisionJobAggregate>> {
  const organizationId = context.organizationId;
  const evaluateAddressees = sql`coalesce((
      SELECT jsonb_agg(jsonb_build_object('personId', ${persons.id}, 'name', ${persons.name}))
      FROM ${persons}
      WHERE ${persons.id} = ${evaluationRequests.evaluatorPersonId}
    ), '[]'::jsonb)`;
  // The assignee leg carries the SAME ADR-0149 intersection
  // `threadAssigneesByThread` applies. This CASE declares itself the
  // SQL mirror of the routing rules, so leaving it ungated would make
  // `unroutableCount` under-count the very rows the gate makes unroutable.
  // The owner ELSE leg needs no gate: an assignee-only job's owners ARE its
  // assignees by construction (ADR-0149 — both roles equal).
  const replyAddressees = sql`CASE
      WHEN ${threadWorkstates.assigneePersonId} IS NOT NULL THEN coalesce((
        SELECT jsonb_agg(jsonb_build_object('personId', ${persons.id}, 'name', ${persons.name}))
        FROM ${persons}
        JOIN ${orgMemberships}
          ON ${orgMemberships.personId} = ${persons.id}
          AND ${orgMemberships.organizationId} = ${organizationId}
          AND ${orgMemberships.role} <> 'evaluator'
        WHERE ${persons.id} = ${threadWorkstates.assigneePersonId}
          AND ${jobRefRecipientSql({
            organizationId: sql`${organizationId}`,
            jobId: sql`${threads.subjectRef}`,
            recipientToken: sql`${persons.subjectToken}`,
          })}
      ), '[]'::jsonb)
      ELSE ${staffAddressees(organizationId, sql`${threads.subjectRef}`, "owner")}
    END`;
  const arms = [
    sql`(
      SELECT ${evaluationRequests.jobId} AS job_id, ${evaluationRequests.id} AS ref,
        'evaluate' AS kind, ${evaluationRequests.createdAt} AS waiting_since,
        ${evaluateAddressees} AS addressees
      FROM ${evaluationRequests}
      WHERE ${evaluateArmOpenWhere(organizationId)}
    )`,
    sql`(
      SELECT ${requisitions.jobId} AS job_id, ${candidacies.id} AS ref,
        'schedule' AS kind, ${SCHEDULE_WAITING_SINCE} AS waiting_since,
        ${staffAddressees(organizationId, sql`${requisitions.jobId}`, "owner")} AS addressees
      ${scheduleArmCore(organizationId, sql`TRUE`)}
    )`,
    sql`(
      SELECT ${requisitions.jobId} AS job_id, ${candidacies.id} AS ref,
        'advance' AS kind, ${ADVANCE_WAITING_SINCE} AS waiting_since,
        ${staffAddressees(organizationId, sql`${requisitions.jobId}`, "owner")} AS addressees
      ${advanceArmCore(organizationId, sql`TRUE`)}
    )`,
    sql`(
      SELECT ${threads.subjectRef} AS job_id, ${threads.id} AS ref,
        'reply' AS kind, latest.created_at AS waiting_since,
        ${replyAddressees} AS addressees
      ${replyArmCore(
        organizationId,
        sql`(${threads.subjectKind} = 'job' AND ${threads.subjectRef} IS NOT NULL)`,
        JOB_FACES,
      )}
    )`,
  ];
  const result = await tx.execute(sql`
    WITH open_decisions AS (
      SELECT * FROM (${sql.join(arms, sql` UNION ALL `)}) AS all_arms
      WHERE all_arms.job_id IS NOT NULL
    )
    SELECT
      agg.job_id AS "jobId",
      agg.count AS "count",
      agg.oldest_waiting_since_text AS "oldestWaitingSinceText",
      agg.unroutable_count AS "unroutableCount",
      agg.stale_evaluate_count AS "staleEvaluateCount",
      agg.stale_schedule_count AS "staleScheduleCount",
      agg.stale_advance_count AS "staleAdvanceCount",
      agg.stale_reply_count AS "staleReplyCount",
      coalesce(stale.addressees, '[]'::jsonb) AS "staleAddressees"
    FROM (
      SELECT
        open_decisions.job_id,
        count(*)::int AS count,
        min(open_decisions.waiting_since)::text AS oldest_waiting_since_text,
        (count(*) FILTER (WHERE jsonb_array_length(open_decisions.addressees) = 0))::int
          AS unroutable_count,
        (count(*) FILTER (WHERE open_decisions.waiting_since <= ${staleCutoff}
          AND open_decisions.kind = 'evaluate'))::int AS stale_evaluate_count,
        (count(*) FILTER (WHERE open_decisions.waiting_since <= ${staleCutoff}
          AND open_decisions.kind = 'schedule'))::int AS stale_schedule_count,
        (count(*) FILTER (WHERE open_decisions.waiting_since <= ${staleCutoff}
          AND open_decisions.kind = 'advance'))::int AS stale_advance_count,
        (count(*) FILTER (WHERE open_decisions.waiting_since <= ${staleCutoff}
          AND open_decisions.kind = 'reply'))::int AS stale_reply_count
      FROM open_decisions
      GROUP BY open_decisions.job_id
    ) AS agg
    LEFT JOIN (
      -- Dedup by personId (never by name — two same-name people stay two
      -- addressees). The SELECT DISTINCT pair carries one name
      -- per personId by construction (both come from the persons row).
      SELECT dedup.job_id,
        jsonb_agg(jsonb_build_object('personId', dedup.person_id, 'name', dedup.name)
          ORDER BY dedup.name, dedup.person_id) AS addressees
      FROM (
        SELECT DISTINCT stale_rows.job_id,
          addressee.value ->> 'personId' AS person_id,
          addressee.value ->> 'name' AS name
        FROM open_decisions AS stale_rows
        CROSS JOIN LATERAL jsonb_array_elements(stale_rows.addressees) AS addressee(value)
        WHERE stale_rows.waiting_since <= ${staleCutoff}
      ) AS dedup
      GROUP BY dedup.job_id
    ) AS stale ON stale.job_id = agg.job_id
  `);
  const rows = result.rows as unknown as {
    jobId: string;
    count: number;
    oldestWaitingSinceText: string;
    unroutableCount: number;
    staleEvaluateCount: number;
    staleScheduleCount: number;
    staleAdvanceCount: number;
    staleReplyCount: number;
    staleAddressees: JobStaffPerson[];
  }[];
  return new Map(
    rows.map((row) => {
      const staleKindCounts: OpenDecisionJobAggregate["staleKindCounts"] = {};
      if (row.staleScheduleCount > 0) staleKindCounts.schedule = row.staleScheduleCount;
      if (row.staleReplyCount > 0) staleKindCounts.reply = row.staleReplyCount;
      if (row.staleAdvanceCount > 0) staleKindCounts.advance = row.staleAdvanceCount;
      if (row.staleEvaluateCount > 0) staleKindCounts.evaluate = row.staleEvaluateCount;
      return [
        row.jobId,
        {
          count: row.count,
          oldestWaitingSince: new Date(row.oldestWaitingSinceText),
          unroutableCount: row.unroutableCount,
          staleKindCounts,
          staleAddressees: row.staleAddressees,
        },
      ];
    }),
  );
}

export interface ListEmployerDecisionsForJobInput {
  /** The room's job (`jobs.id`) — garbage/foreign ids read one empty list. */
  jobId: string;
  /** Entry cap, `1..50` — outside the range is a `RangeError` (default 20). */
  limit?: number;
}

/**
 * The job room's decision zone read: every open decision scoped to ONE job, addressee routing REMOVED — the
 * room shows the whole team's waiting decisions with their addressees ("<name>'s turn / N days"), whoever is
 * viewing, because the wait's owner explains the stall. The arms are the page arms' shared open predicates with
 * the job equality pushed down as in {@link getEmployerDecisionDetail}, merged in the queue's one order
 * `(waiting_since DESC, id ASC)` — the ordering never forks per surface; entries carry ALL resolved
 * addressees. Read-only — no writer, no CHOKE_WRITE_PROTECTION registration.
 *
 * A nonexistent/cross-organization/garbage `jobId` reads one indistinguishable empty list (no existence oracle — the
 * caller's job loader owns the 404).
 */
export async function listEmployerDecisionsForJob(
  db: AnyDb,
  context: DisclosureContext,
  input: ListEmployerDecisionsForJobInput,
): Promise<{ entries: EmployerDecision[] }> {
  const limit = input.limit ?? 20;
  assertLimit(limit, "limit");
  if (!UUID_PATTERN.test(input.jobId)) return { entries: [] };
  const { jobId } = input;
  return await withTransaction(db, async (tx) => {
    const organizationId = context.organizationId;
    const arms = [
      evaluateArmSelect(
        sql`${evaluateArmOpenWhere(organizationId)} AND ${evaluationRequests.jobId} = ${jobId}::uuid`,
        limit,
      ),
      scheduleArmSelect(
        scheduleArmCore(organizationId, sql`${requisitions.jobId} = ${jobId}::uuid`),
        limit,
      ),
      advanceArmSelect(
        advanceArmCore(organizationId, sql`${requisitions.jobId} = ${jobId}::uuid`),
        limit,
      ),
      replyArmSelect(
        replyArmCore(
          organizationId,
          sql`(${threads.subjectKind} = 'job' AND ${threads.subjectRef} = ${jobId}::uuid)`,
          JOB_FACES,
        ),
        limit,
      ),
    ];
    const rows = await selectQueueRows(tx, context, arms, sql`LIMIT ${limit}`);
    return { entries: await pageEntries(tx, context, rows) };
  });
}

/**
 * ONE job's open-decision total, from the SAME arm open predicates as
 * {@link listEmployerDecisionsForJob} and {@link openDecisionAggregatesByJob} — the room's
 * decision-zone count is ledger arithmetic, never the rendered list's length (a `limit`-capped
 * list lies above the cap). Routing removed (a job-level fact, like the aggregates).
 * A nonexistent/cross-organization/garbage `jobId` counts one indistinguishable 0.
 */
export async function countOpenDecisionsForJob(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
): Promise<number> {
  if (!UUID_PATTERN.test(jobId)) return 0;
  return await withTransaction(db, async (tx) => {
    const organizationId = context.organizationId;
    const result = await tx.execute(sql`
      SELECT (
        (SELECT count(*)::int FROM ${evaluationRequests}
          WHERE ${evaluateArmOpenWhere(organizationId)} AND ${evaluationRequests.jobId} = ${jobId}::uuid)
        + (SELECT count(*)::int ${scheduleArmCore(organizationId, sql`${requisitions.jobId} = ${jobId}::uuid`)})
        + (SELECT count(*)::int ${advanceArmCore(organizationId, sql`${requisitions.jobId} = ${jobId}::uuid`)})
        + (SELECT count(*)::int ${replyArmCore(
          organizationId,
          sql`(${threads.subjectKind} = 'job' AND ${threads.subjectRef} = ${jobId}::uuid)`,
          JOB_FACES,
        )})
      )::int AS "total"
    `);
    const [row] = result.rows as unknown as { total: number }[];
    return row?.total ?? 0;
  });
}

/**
 * Person-scoped open-decision EXISTS (the work-state seam's `decision_pending` supply): the
 * person has at least one open decision item on the arms that carry a person axis —
 * schedule / advance / reply are the page arms' cores with the person equality composed into
 * the routing slot (exactly how {@link listEmployerDecisionsForJob} pushes the job equality
 * down), so the predicates cannot drift — plus the person's own open evaluation-request ITEM
 * ({@link evaluateArmOpenWhere}'s item-level restriction: request not canceled, the person's
 * item still unevaluated — `evaluated_at IS NULL`; a request open only for OTHER people's
 * items is not this person's wait).
 *
 * `viewer` (ADR-0149): the reply arm ANDs `threadJobVisibleSql`, so a reply
 * waiting on an assignee-only job's thread pends for the job's assignees (and the escheat
 * admin) only — the same axis `replyRouting`'s page/count arms already ride. The
 * schedule/advance legs route on candidacies (the non-interference pin) and the evaluate
 * leg is the explicit-invitation exception; neither takes the gate.
 */
export function openDecisionExistsForPerson(
  organizationId: string,
  viewer: { personId: string | null },
  personIdExpr: SQL,
): SQL {
  const candidacyRouting = sql`${candidacies.personId} = ${personIdExpr}`;
  const threadVisible = threadJobVisibleSql(viewer, organizationId);
  const replyPersonRouting = sql`(${threadParticipants.personId} = ${personIdExpr} AND ${threadVisible})`;
  return sql`(
    EXISTS (SELECT 1 ${scheduleArmCore(organizationId, candidacyRouting)})
    OR EXISTS (SELECT 1 ${advanceArmCore(organizationId, candidacyRouting)})
    OR EXISTS (SELECT 1 ${replyArmCore(organizationId, replyPersonRouting, viewer)})
    OR EXISTS (
      SELECT 1 FROM ${evaluationRequests}
      JOIN evaluation_request_items i
        ON i.organization_id = ${organizationId}
        AND i.request_id = ${evaluationRequests.id}
      WHERE ${evaluationRequests.organizationId} = ${organizationId}
        AND ${evaluationRequests.canceledAt} IS NULL
        AND i.person_id = ${personIdExpr}
        AND i.evaluated_at IS NULL
    )
  )`;
}

/** The unified column row every decided-records arm SELECTs. */
interface DecidedRecordRow {
  recordType: "advance" | "schedule";
  ref: string;
  decidedAtText: string;
  /** The agreed terms (ADR-0229) the record was made on; NULL when it was made on a job. */
  agreementId: string | null;
  outcome: string;
  decidedByName: string | null;
  /** The decider's `persons.id` when resolvable — the ADR-0200 fold's key. */
  deciderPersonId: string | null;
  candidateName: string | null;
  /** The candidate's `persons.id` when resolvable — the ADR-0200 fold's key. */
  candidatePersonId: string | null;
  jobTitle: string | null;
  /** The schedule arm's confirmed slot start (`starts_at::text`); NULL on every other arm and on a repropose batch. */
  interviewStartsAtText: string | null;
  /** The slot's status NOW on the confirmed and cancelled legs; NULL on the advance arm and a repropose batch. */
  slotStatus: string | null;
}

export interface ListEmployerDecidedRecordsPageInput {
  /** Page size, `1..50` — outside the range is a `RangeError` (default 10). */
  limit?: number;
  offset?: number;
  /**
   * The viewing staff person (ADR-0149): decided records on a seat that does
   * not exist for the viewer — an assignee-only job they cannot see, a seat
   * on the agreed terms that is not theirs — vanish from the fold, set and
   * page alike. The profile sentinel (no `jobs` row) rides through untouched.
   */
  viewerPersonId: string;
}

/**
 * The decision log page records who decided what and when. It is shared across the
 * organization. Sort newest first and distinguish events on the same slot by outcome.
 *
 * - **Selection** — `candidacy_transitions` whose actor is a current org member. Candidate withdrawals remain on
 *   the room timeline instead. The actor token survives erasure while the resolved name becomes `null`.
 * - **Schedule** — slots confirmed with `confirmed_by_person_id`, whatever their status now. `decided_at =
 *   confirmed_at`, the immutable confirmation stamp, rather than mutable `updated_at`; a later cancellation
 *   keeps the row (a record is an append, never an erasure — ADR-0138) and `slotStatus` says the slot is
 *   cancelled, so the undo hand withdraws.
 * - **Cancellation** — confirmed interviews the COMPANY cancelled with a recorded actor
 *   (`cancelled_by = 'employer'`, `cancelled_by_person_id`, `confirmed_at IS NOT NULL`): one row per slot,
 *   `decided_at = cancelled_at`, the same `ref` as its confirmation (the pair shares the slot id; the row key
 *   is `(ref, outcome)`). A candidate's cancellation is the counterpart's fact and lists here never — the
 *   room's row and the notification carry it (D-139).
 * - **Reschedule** — cancelled PROPOSED slots (`confirmed_at IS NULL`) with `cancelled_by_person_id`, the
 *   shape only `reproposeInterviewSlots` writes; a confirmed interview's cancellation carries the same stamps
 *   with `confirmed_at` set and is structurally not a reproposal.
 *   Rows group by `(candidacy_id, cancelled_at)`, so one reproposal creates one record regardless of how many
 *   slots it cancels. The timestamp and deterministic minimum slot id keep the record in one place.
 *
 * `reply`/`evaluate` record themselves (messages / evaluations). No addressee filter —
 * the record surface is the team's, and the team is full staff: an evaluator seat reads the empty page a
 * reader off the roster reads (ADR-0091 — the log names candidates and colleagues' decisions).
 *
 * Every arm carries the seat pair (ADR-0229): a record made on the agreed terms — the decline the
 * agreement chat's slot section writes, or a verdict the MCP tool records on an agreement seat — has
 * `agreement_id` and a NULL job, so `jobs` stays a LEFT JOIN (its title reads null; the page says
 * "agreed terms" there). The ADR-0149 fold is `seatRecordVisibleSql` over that pair, in every arm's
 * `WHERE` ahead of the limit and the count: a record follows its seat.
 */
export async function listEmployerDecidedRecordsPage(
  db: AnyDb,
  context: DisclosureContext,
  input: ListEmployerDecidedRecordsPageInput,
): Promise<EmployerDecidedRecordsPage> {
  const viewer: RoutingViewer = {
    organizationId: context.organizationId,
    personId: input.viewerPersonId,
  };
  const limit = input.limit ?? 10;
  assertLimit(limit, "limit");
  const offset = decisionOffset(input.offset, limit);
  return await withTransaction(db, async (tx) => {
    // The log is the team's: a viewer the roster does not hold reads the one
    // empty page every other read of this module gives them (ADR-0185), and
    // so does an evaluator seat (ADR-0091).
    const seat = await viewerInTx(tx, context, input.viewerPersonId);
    if (seat === null || !seat.isFullStaff) {
      return { entries: [], total: 0 };
    }
    // The arms' predicates have ONE home: the page reads them with a
    // per-arm LIMIT, the total reads them bare, in the same
    // transaction, so the numbered pager the total sizes can never count a
    // record the page's own predicates would not show.
    const armsOf = (tail: SQL): SQL => {
      const advanceArm = sql`(
        SELECT
          'advance' AS record_type,
          ${candidacyTransitions.id} AS ref,
          ${candidacyTransitions.occurredAt} AS decided_at,
          ${candidacyTransitions.jobId} AS job_id,
          ${candidacyTransitions.agreementId} AS agreement_id,
          ${candidacyTransitions.toState} AS outcome,
          ${candidacyTransitions.actorToken} AS decider_token,
          NULL::uuid AS decider_person_id,
          ${candidacyTransitions.subjectToken} AS candidate_token,
          NULL::uuid AS candidate_person_id,
          NULL::timestamptz AS interview_starts_at,
          NULL::text AS slot_status
        FROM ${candidacyTransitions}
        WHERE ${candidacyTransitions.organizationId} = ${context.organizationId}
          AND ${seatRecordVisible(
            viewer,
            sql`${candidacyTransitions.jobId}`,
            sql`${candidacyTransitions.agreementId}`,
          )}
          AND ${candidacyTransitions.actorToken} IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM ${persons}
            JOIN ${orgMemberships}
              ON ${orgMemberships.personId} = ${persons.id}
              AND ${orgMemberships.organizationId} = ${context.organizationId}
            WHERE ${persons.subjectToken} = ${candidacyTransitions.actorToken}
          )
        ${tail}
      )`;
      const scheduleArm = sql`(
        SELECT
          'schedule' AS record_type,
          ${interviewSlots.id} AS ref,
          ${interviewSlots.confirmedAt} AS decided_at,
          ${requisitions.jobId} AS job_id,
          ${requisitions.agreementId} AS agreement_id,
          'confirmed' AS outcome,
          NULL::uuid AS decider_token,
          ${interviewSlots.confirmedByPersonId} AS decider_person_id,
          NULL::uuid AS candidate_token,
          ${candidacies.personId} AS candidate_person_id,
          ${interviewSlots.startsAt} AS interview_starts_at,
          ${interviewSlots.status} AS slot_status
        FROM ${interviewSlots}
        JOIN ${candidacies} ON ${candidacies.id} = ${interviewSlots.candidacyId}
        JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
        WHERE ${interviewSlots.organizationId} = ${context.organizationId}
          AND ${seatRecordVisible(viewer, sql`${requisitions.jobId}`, sql`${requisitions.agreementId}`)}
          AND ${interviewSlots.confirmedByPersonId} IS NOT NULL
          AND ${interviewSlots.confirmedAt} IS NOT NULL
        ${tail}
      )`;
      // The confirmed interview's cancellation the company recorded (D-139):
      // the confirmation's twin row, keyed by the same slot, at its own
      // instant. The candidate's cancellation (`cancelled_by = 'candidate'`)
      // is not the team's decision and never lists.
      const cancelledArm = sql`(
        SELECT
          'schedule' AS record_type,
          ${interviewSlots.id} AS ref,
          ${interviewSlots.cancelledAt} AS decided_at,
          ${requisitions.jobId} AS job_id,
          ${requisitions.agreementId} AS agreement_id,
          'cancelled' AS outcome,
          NULL::uuid AS decider_token,
          ${interviewSlots.cancelledByPersonId} AS decider_person_id,
          NULL::uuid AS candidate_token,
          ${candidacies.personId} AS candidate_person_id,
          ${interviewSlots.startsAt} AS interview_starts_at,
          ${interviewSlots.status} AS slot_status
        FROM ${interviewSlots}
        JOIN ${candidacies} ON ${candidacies.id} = ${interviewSlots.candidacyId}
        JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
        WHERE ${interviewSlots.organizationId} = ${context.organizationId}
          AND ${seatRecordVisible(viewer, sql`${requisitions.jobId}`, sql`${requisitions.agreementId}`)}
          AND ${interviewSlots.status} = 'cancelled'
          AND ${interviewSlots.confirmedAt} IS NOT NULL
          AND ${interviewSlots.cancelledBy} = 'employer'
          AND ${interviewSlots.cancelledByPersonId} IS NOT NULL
          AND ${interviewSlots.cancelledAt} IS NOT NULL
        ${tail}
      )`;
      // The schedule record's second leg: one repropose creates one
      // record. `min(id::text)::uuid` because Postgres has no min(uuid); the
      // canonical text form's lexicographic min is deterministic, so the ref
      // is stable across reads. The actor and
      // candidate axes ride the GROUP BY: within one repropose (one shared
      // `cancelled_at`, one verb call) they are constant by construction.
      const reproposeArm = sql`(
        SELECT
          'schedule' AS record_type,
          min(${interviewSlots.id}::text)::uuid AS ref,
          ${interviewSlots.cancelledAt} AS decided_at,
          ${requisitions.jobId} AS job_id,
          ${requisitions.agreementId} AS agreement_id,
          'reproposed' AS outcome,
          NULL::uuid AS decider_token,
          ${interviewSlots.cancelledByPersonId} AS decider_person_id,
          NULL::uuid AS candidate_token,
          ${candidacies.personId} AS candidate_person_id,
          NULL::timestamptz AS interview_starts_at,
          NULL::text AS slot_status
        FROM ${interviewSlots}
        JOIN ${candidacies} ON ${candidacies.id} = ${interviewSlots.candidacyId}
        JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
        WHERE ${interviewSlots.organizationId} = ${context.organizationId}
          AND ${seatRecordVisible(viewer, sql`${requisitions.jobId}`, sql`${requisitions.agreementId}`)}
          AND ${interviewSlots.status} = 'cancelled'
          AND ${interviewSlots.confirmedAt} IS NULL
          AND ${interviewSlots.cancelledByPersonId} IS NOT NULL
          AND ${interviewSlots.cancelledAt} IS NOT NULL
        GROUP BY
          ${interviewSlots.candidacyId},
          ${interviewSlots.cancelledAt},
          ${interviewSlots.cancelledByPersonId},
          ${requisitions.jobId},
          ${requisitions.agreementId},
          ${candidacies.personId}
        ${tail}
      )`;
      return sql`${advanceArm} UNION ALL ${scheduleArm} UNION ALL ${cancelledArm} UNION ALL ${reproposeArm}`;
    };
    const counted = await tx.execute(
      sql`SELECT count(*)::int AS "total" FROM (${armsOf(sql``)}) AS counted`,
    );
    const total = Number((counted.rows[0] as { total?: number | string } | undefined)?.total ?? 0);
    const result = await tx.execute(sql`
      SELECT
        page.record_type AS "recordType",
        page.ref AS "ref",
        page.decided_at::text AS "decidedAtText",
        page.agreement_id AS "agreementId",
        page.outcome AS "outcome",
        COALESCE(decider_by_token.name, decider_by_id.name) AS "decidedByName",
        COALESCE(decider_by_token.id, decider_by_id.id) AS "deciderPersonId",
        COALESCE(candidate_by_token.name, candidate_by_id.name) AS "candidateName",
        COALESCE(candidate_by_token.id, candidate_by_id.id) AS "candidatePersonId",
        ${jobs.title} AS "jobTitle",
        page.interview_starts_at::text AS "interviewStartsAtText",
        page.slot_status AS "slotStatus"
      FROM (
        ${armsOf(sql`ORDER BY decided_at DESC, ref ASC, record_type ASC, outcome ASC LIMIT ${offset + limit}`)}
      ) AS page
      LEFT JOIN ${persons} AS decider_by_token
        ON decider_by_token.subject_token = page.decider_token
      LEFT JOIN ${persons} AS decider_by_id
        ON decider_by_id.id = page.decider_person_id
      LEFT JOIN ${persons} AS candidate_by_token
        ON candidate_by_token.subject_token = page.candidate_token
      LEFT JOIN ${persons} AS candidate_by_id
        ON candidate_by_id.id = page.candidate_person_id
      LEFT JOIN ${jobs}
        ON ${jobs.id} = page.job_id AND ${jobs.organizationId} = ${context.organizationId}
      ORDER BY page.decided_at DESC, page.ref ASC, page.record_type ASC, page.outcome ASC
      LIMIT ${limit} OFFSET ${offset}
    `);
    const rows = result.rows as unknown as DecidedRecordRow[];
    // The consent fold (ADR-0200): a settled record is a read surface like
    // any other — the candidate's name (as subject, and as their own
    // decider on a candidate-made decision) renders only under an active
    // full grant; staff decider names are intra-entity and stay.
    const identities = await resolveCandidateIdentitiesByPersonIds(
      tx,
      context,
      rows.flatMap((row) => (row.candidatePersonId === null ? [] : [row.candidatePersonId])),
    );
    const foldedName = (row: DecidedRecordRow): string | null =>
      row.candidatePersonId === null || row.candidateName === null
        ? row.candidateName
        : candidateDisplayName(
            identities.get(row.candidatePersonId),
            row.candidatePersonId,
            row.candidateName,
          );
    const entries: EmployerDecidedRecord[] = rows.map((row) =>
      employerDecidedRecordSchema.parse({
        recordType: row.recordType,
        ref: row.ref,
        decidedAt: new Date(row.decidedAtText),
        decidedByName:
          row.deciderPersonId !== null && row.deciderPersonId === row.candidatePersonId
            ? foldedName(row)
            : row.decidedByName,
        agreementId: row.agreementId,
        // The log resolves display names only: no surface doors off a
        // settled record, so the person axis stays deliberately unresolved.
        subject: { candidateName: foldedName(row), jobTitle: row.jobTitle, personId: null },
        outcome: row.outcome,
        // The schedule arm's fact only: the advance arm is a
        // strict object and takes no start.
        ...(row.recordType === "schedule" && {
          interviewStartsAt:
            row.interviewStartsAtText === null ? null : new Date(row.interviewStartsAtText),
          slotStatus: row.slotStatus,
        }),
      }),
    );
    return { entries, total };
  });
}
