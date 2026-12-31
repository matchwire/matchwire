import {
  type CandidacyState,
  type DisclosureContext,
  displayRequisitionState,
  EMPLOYER_DECISION_KINDS,
  type EmployerDecisionKind,
  INTEREST_DELIVERY_HOLD_MS,
  isClosedRequisitionState,
  type JobBoardGroup,
  type JobStaffPerson,
  type RequisitionState,
  STRONG_INTEREST_KINDS,
  TERMINAL_CANDIDACY_STATES,
} from "@matchwire/schema";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { type JobPostingViewer, jobVisibilityCondition } from "./job-visibility";
import { textArray } from "./candidate-decisions";
import { openDecisionAggregatesByJob } from "./decision-queue";
import { liveDeclineOnJobSql } from "./match-declines";
import { listJobPipelineSummaries } from "./pipeline";
import {
  candidacies,
  candidacyTransitions,
  employments,
  interests,
  interviewSlots,
  jobs,
  jobStaffAssignments,
  matchDeclines,
  messages,
  orgMemberships,
  persons,
  requisitions,
  threadParticipants,
} from "./schema";
import { inThreadTopicPeriodSql, threadTopicPeriodsSql } from "./thread-topics";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

const DAY_MS = 86_400_000;

/**
 * The job board/ledger read model: the home's job board (three groups + stall facts + pending-decision count)
 * and the jobs ledger's thick-row facts. Read-only: no writer, no `CHOKE_WRITE_PROTECTION`
 * registration (ADR-0101). Every read takes the mandatory {@link DisclosureContext} + `withTransaction`;
 * cross-organization material is structurally invisible and there is no existence oracle. This is an intra-organization
 * operational read: no `disclosure_events`, no impressions.
 *
 * Board (now) ⇄ ledger (all) ⇄ report (window) stay three separate tools: this module owns the two snapshot faces;
 * the window aggregates live in `employer-report.ts` and the reached-cumulative funnel stays
 * `listJobFunnelSummaries` — never mixed here.
 */

/** The single stall threshold used by classification and rendering. */
export const STUCK_THRESHOLD_DAYS = 14;

/** The single threshold for escalating a waiting decision. */
export const DECISION_WAITING_THRESHOLD_DAYS = 3;

/** One live job on the board; this model carries facts while the UI owns sentences. */
export interface JobBoardEntry {
  jobId: string;
  title: string;
  /** Published ⇔ true (ADR-0082 visibility fact — never a status enum). */
  published: boolean;
  /** The single classification's output ({@link classifyJobBoardGroup}). */
  group: JobBoardGroup;
  /** Candidacies outside the terminal states (active selection count). */
  activeCandidacyCount: number;
  /** Open decisions on this job across all addressees, viewer-independent. */
  pendingDecisionCount: number;
  /** Whole days the OLDEST open decision has waited; `null` when none wait. */
  oldestDecisionWaitingDays: number | null;
  /**
   * Open decisions whose addressee set is empty under the routing rules, so the queue shows them to nobody: the
   * board row's "addressee not set" fact. `0` = every waiting decision has an addressee.
   */
  unroutableDecisionCount: number;
  /**
   * Open decisions waiting ≥ {@link DECISION_WAITING_THRESHOLD_DAYS}, counted per kind in the canonical
   * {@link EMPLOYER_DECISION_KINDS} order with zero-count kinds omitted — the board's structured bottleneck
   * row showing days waited and counts by kind, straight from the queue aggregate
   * ({@link openDecisionAggregatesByJob}). Empty = no decision has crossed the threshold
   * (`oldestDecisionWaitingDays` stays the row's day count — no duplicated clock).
   */
  staleDecisionKindCounts: { kind: EmployerDecisionKind; count: number }[];
  /**
   * The stale decisions' resolved addressees (`{ personId, name }`) — union deduped by `personId`
   * (two same-name people stay two addressees), `(name, personId)`-ordered (the
   * {@link addresseesOf} routing rules mirrored in SQL). `[]` = no stale decision has an addressee;
   * the unroutable fact stays {@link JobBoardEntry.unroutableDecisionCount}.
   */
  staleDecisionAddressees: JobStaffPerson[];
  /**
   * Owners — the same `staffByJob` resolution the ledger row uses: role=`owner`, name-ordered, `null`
   * = not set. Sharing the function means the ledger and the board are structurally unable to disagree.
   */
  owners: JobStaffPerson[] | null;
  /** The latest activity ({@link lastActivityByJob}) — event facts only; the anchor floor stays inside classification. */
  lastActivityAt: Date | null;
  /**
   * Non-null only past {@link STUCK_THRESHOLD_DAYS}. Carries facts rather than a rendered sentence: elapsed
   * days + the stage where the oldest active candidacy sits (`null` stage = no active candidacy — an
   * outreach/reply stall).
   */
  stall: { days: number; stage: CandidacyState | null } | null;
}

/** The facts {@link classifyJobBoardGroup} classifies — one job, SQL-collected. */
export interface JobBoardClassificationFacts {
  /** The seat's lifecycle state; an absent requisition row is the implicit `open` (ADR-0089). */
  requisitionState: RequisitionState;
  published: boolean;
  /**
   * At least one candidacy in state `converted` — one leg of the
   * `displayRequisitionState` closure derivation: an unpublished job with a
   * converted hire reads as `filled` even while the raw seat stays `open`.
   */
  hasConvertedHire: boolean;
  /** `jobs.published_at` — the stall-clock floor (publication is the delegation). */
  publishedAt: Date | null;
  /** The latest activity ({@link lastActivityByJob}); `null` = no event yet. */
  lastActivityAt: Date | null;
  /** When the oldest open decision started waiting. */
  oldestDecisionWaitingSince: Date | null;
}

function daysSince(at: Date, now: Date): number {
  return Math.floor((now.getTime() - at.getTime()) / DAY_MS);
}

/**
 * The stale-decision cutoff the queue aggregate filters by: waiting since this instant or earlier ⇔
 * {@link daysSince} ≥ {@link DECISION_WAITING_THRESHOLD_DAYS} — the same clock the classification reads, so
 * the structured row and the `attention` grouping cannot disagree about which waits crossed the threshold.
 */
function staleDecisionCutoff(now: Date): Date {
  return new Date(now.getTime() - DECISION_WAITING_THRESHOLD_DAYS * DAY_MS);
}

/**
 * Projects the aggregate's per-kind stale counts into the canonical {@link EMPLOYER_DECISION_KINDS} display
 * order, zero-count kinds omitted. The UI renders this list verbatim.
 */
function staleKindCountList(
  staleKindCounts: Partial<Record<EmployerDecisionKind, number>>,
): { kind: EmployerDecisionKind; count: number }[] {
  const out: { kind: EmployerDecisionKind; count: number }[] = [];
  for (const kind of EMPLOYER_DECISION_KINDS) {
    const count = staleKindCounts[kind] ?? 0;
    if (count > 0) out.push({ kind, count });
  }
  return out;
}

/**
 * Days on the stall clock, or `null` while the clock has no anchor. While `lastActivityAt` is null the clock is
 * floored at `published_at` (publication is the delegation): a just-published job is
 * not instantly 14 days stuck, and a long draft period never counts. The floor lives HERE, inside the
 * classification — `lastActivityAt` itself stays an event fact.
 */
export function jobBoardStallDays(
  facts: Pick<JobBoardClassificationFacts, "lastActivityAt" | "publishedAt">,
  now: Date,
): number | null {
  const anchor = facts.lastActivityAt ?? facts.publishedAt;
  if (anchor === null) return null;
  return daysSince(anchor, now);
}

function needsAttention(stallDays: number | null, facts: JobBoardClassificationFacts, now: Date) {
  return (
    (stallDays !== null && stallDays >= STUCK_THRESHOLD_DAYS) ||
    (facts.oldestDecisionWaitingSince !== null &&
      daysSince(facts.oldestDecisionWaitingSince, now) >= DECISION_WAITING_THRESHOLD_DAYS)
  );
}

/**
 * The single classification, priority-ordered:
 *
 * 1. Display state `filled`/`closed` (`displayRequisitionState`: raw seat closed or
 *    unpublished-with-converted-hire) → `null`, entirely off the board (the ledger is those jobs' only home).
 * 2. Unpublished → `preparing` (publication is the delegation — a published job is live).
 * 3. Stalled ({@link jobBoardStallDays} ≥ {@link STUCK_THRESHOLD_DAYS}) OR the oldest open decision has waited ≥
 *    {@link DECISION_WAITING_THRESHOLD_DAYS} days → `attention`.
 * 4. else → `moving`.
 */
export function classifyJobBoardGroup(
  facts: JobBoardClassificationFacts,
  now: Date,
): JobBoardGroup | null {
  if (isClosedRequisitionState(displayRequisitionState(facts))) return null;
  if (!facts.published) return "preparing";
  const stallDays = jobBoardStallDays(facts, now);
  if (needsAttention(stallDays, facts, now)) return "attention";
  return "moving";
}

/**
 * When either side last took a step towards the other on each job, as far as the company may
 * see that step (“Activity of a job” in `docs/domain-conventions.md` lists what counts). Group activity
 * by job in SQL to avoid transferring every event. Attribute each candidate message to the topic
 * at the time of writing so a later topic change cannot move activity between jobs.
 *
 * A candidate's interest counts only while the company can see it, because this time would
 * otherwise tell the company of an interest that the matched candidates hide
 * (`matched-candidates.ts`): the pair's latest strong verb in `resolveInterestState`'s order,
 * past the longest hold, on a published job, with the person present and no live decline.
 *
 * A selection that ends leaves its confirmed interview `confirmed`, even one that never took
 * place, so the start counts only while the selection is active. When the selection ends after
 * the interview, that change of stage is the later step anyway.
 */
async function lastActivityByJob(
  tx: Transaction,
  context: DisclosureContext,
  now: Date,
): Promise<Map<string, Date>> {
  const organizationId = context.organizationId;
  const deliveredUntil = new Date(now.getTime() - INTEREST_DELIVERY_HOLD_MS);
  const result = await tx.execute(sql`
    SELECT events.job_id AS "jobId", max(events.at)::text AS "lastActivityAtText"
    FROM (
      SELECT ${candidacyTransitions.jobId} AS job_id, ${candidacyTransitions.occurredAt} AS at
        FROM ${candidacyTransitions}
        WHERE ${candidacyTransitions.organizationId} = ${organizationId}
      UNION ALL
      SELECT ${requisitions.jobId} AS job_id, ${candidacies.appliedAt} AS at
        FROM ${candidacies}
        JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
        WHERE ${candidacies.organizationId} = ${organizationId}
      UNION ALL
      SELECT periods.ref AS job_id, ${messages.createdAt} AS at
        FROM ${messages}
        JOIN ${threadTopicPeriodsSql(organizationId)} AS periods
          ON periods.thread_id = ${messages.threadId}
          AND periods.kind = 'job'
          AND ${inThreadTopicPeriodSql("periods", messages.createdAt)}
        JOIN ${threadParticipants}
          ON ${threadParticipants.threadId} = ${messages.threadId}
          AND ${threadParticipants.organizationId} = ${organizationId}
          AND ${threadParticipants.role} = 'candidate'
          AND ${threadParticipants.personId} = ${messages.senderPersonId}
        WHERE ${messages.organizationId} = ${organizationId}
      UNION ALL
      SELECT ${interests.jobId} AS job_id, ${interests.occurredAt} AS at
        FROM ${interests}
        WHERE ${interests.organizationId} = ${organizationId}
          AND ${interests.direction} = 'job_to_person'
          AND ${interests.kind} IN ('offered', 'interested')
      UNION ALL
      SELECT answers.job_id, answers.at
        FROM (
          SELECT DISTINCT ON (${interests.personToken}, ${interests.jobId})
            ${interests.personToken} AS person_token,
            ${interests.jobId} AS job_id,
            ${interests.kind} AS kind,
            ${interests.occurredAt} AS at
          FROM ${interests}
          WHERE ${interests.organizationId} = ${organizationId}
            AND ${interests.direction} = 'person_to_job'
            AND ${interests.kind} = ANY(${textArray(STRONG_INTEREST_KINDS)})
          ORDER BY ${interests.personToken}, ${interests.jobId},
            ${interests.occurredAt} DESC, ${interests.createdAt} DESC, ${interests.id} DESC
        ) AS answers
        JOIN ${jobs} ON ${jobs.id} = answers.job_id AND ${jobs.publishedAt} IS NOT NULL
        JOIN ${persons} ON ${persons.subjectToken} = answers.person_token
        WHERE answers.kind = 'interested'
          AND answers.at <= ${deliveredUntil.toISOString()}::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM ${matchDeclines}
            WHERE ${matchDeclines.organizationId} = ${organizationId}
              AND ${matchDeclines.personId} = ${persons.id}
              AND ${liveDeclineOnJobSql(sql`answers.job_id`, now)}
          )
      UNION ALL
      SELECT ${requisitions.jobId} AS job_id, GREATEST(
          ${interviewSlots.createdAt},
          ${interviewSlots.respondedAt},
          ${interviewSlots.confirmedAt},
          ${interviewSlots.cancelledAt},
          ${interviewSlots.candidateVerdictAt},
          ${interviewSlots.employerVerdictAt},
          CASE WHEN ${interviewSlots.status} = 'confirmed'
            AND ${interviewSlots.startsAt} <= ${now.toISOString()}::timestamptz
            AND ${candidacies.state} <> ALL(${textArray(TERMINAL_CANDIDACY_STATES)})
            THEN ${interviewSlots.startsAt} END
        ) AS at
        FROM ${interviewSlots}
        JOIN ${candidacies} ON ${candidacies.id} = ${interviewSlots.candidacyId}
        JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
        WHERE ${interviewSlots.organizationId} = ${organizationId}
    ) AS events
    GROUP BY events.job_id
  `);
  const rows = result.rows as unknown as { jobId: string; lastActivityAtText: string }[];
  return new Map(rows.map((row) => [row.jobId, new Date(row.lastActivityAtText)]));
}

/**
 * The per-job candidacy facts in one bounded GROUP BY: active-selection count plus the stalled stage, defined as
 * the state of the oldest-waiting active candidacy (`array_agg(… ORDER BY state_changed_at ASC, id ASC) FILTER
 * (active)`). It is `null` when no active candidacy exists because an outreach/reply stall has no pipeline
 * stage. `bool_or(state = 'converted')` supplies the
 * closure derivation's conversion fact from the same source as the ledger's `counts.converted`. Jobs with zero
 * candidacies of any state are simply absent.
 */
async function candidacyFactsByJob(
  tx: Transaction,
  context: DisclosureContext,
): Promise<
  Map<string, { count: number; oldestStage: CandidacyState | null; hasConvertedHire: boolean }>
> {
  const result = await tx.execute(sql`
    SELECT
      ${requisitions.jobId} AS "jobId",
      (count(*) FILTER (WHERE ${candidacies.state} <> ALL(${textArray(TERMINAL_CANDIDACY_STATES)})))::int AS "count",
      (array_agg(${candidacies.state}
        ORDER BY ${candidacies.stateChangedAt} ASC, ${candidacies.id} ASC)
        FILTER (WHERE ${candidacies.state} <> ALL(${textArray(TERMINAL_CANDIDACY_STATES)})))[1] AS "oldestStage",
      bool_or(${candidacies.state} = 'converted') AS "hasConvertedHire"
    FROM ${candidacies}
    JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
    WHERE ${candidacies.organizationId} = ${context.organizationId}
    GROUP BY ${requisitions.jobId}
  `);
  const rows = result.rows as unknown as {
    jobId: string;
    count: number;
    oldestStage: CandidacyState | null;
    hasConvertedHire: boolean;
  }[];
  return new Map(
    rows.map((row) => [
      row.jobId,
      { count: row.count, oldestStage: row.oldestStage, hasConvertedHire: row.hasConvertedHire },
    ]),
  );
}

/**
 * The organization's board entries. Display-closed jobs (raw filled/closed seats
 * and the unpublished-with-converted-hire derivation) are not returned; the
 * ledger is their only home. Order is
 * `(created_at DESC,
 * id ASC)` (grouping is the UI's). `now` is injectable for tests; every
 * fact is collected in bounded statements inside one organization transaction.
 */
export async function listJobBoardGroups(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input?: { now?: Date },
): Promise<JobBoardEntry[]> {
  const now = input?.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    const jobRows = await tx
      .select({
        jobId: jobs.id,
        title: jobs.title,
        publishedAt: jobs.publishedAt,
        requisitionState: requisitions.state,
      })
      .from(jobs)
      .leftJoin(
        requisitions,
        and(
          eq(requisitions.jobId, jobs.id),
          eq(requisitions.organizationId, context.organizationId),
        ),
      )
      // ADR-0149: the same predicate that defines the ledger/switcher set.
      .where(and(eq(jobs.organizationId, context.organizationId), jobVisibilityCondition(viewer)))
      .orderBy(desc(jobs.createdAt), asc(jobs.id));
    // Run the five reads sequentially because the transaction owns one connection.
    const activity = await lastActivityByJob(tx, context, now);
    const candidacyFacts = await candidacyFactsByJob(tx, context);
    const decisionAggregates = await openDecisionAggregatesByJob(
      tx,
      context,
      staleDecisionCutoff(now),
    );
    const staff = await staffByJob(tx, context);
    const entries: JobBoardEntry[] = [];
    for (const row of jobRows) {
      const aggregate = decisionAggregates.get(row.jobId) ?? null;
      const facts: JobBoardClassificationFacts = {
        requisitionState: row.requisitionState ?? "open",
        published: row.publishedAt !== null,
        hasConvertedHire: candidacyFacts.get(row.jobId)?.hasConvertedHire ?? false,
        publishedAt: row.publishedAt,
        lastActivityAt: activity.get(row.jobId) ?? null,
        oldestDecisionWaitingSince: aggregate?.oldestWaitingSince ?? null,
      };
      const group = classifyJobBoardGroup(facts, now);
      if (group === null) continue;
      const stallDays = jobBoardStallDays(facts, now);
      const hasNoOpenDecision = aggregate === null;
      entries.push({
        jobId: row.jobId,
        title: row.title,
        published: facts.published,
        group,
        activeCandidacyCount: candidacyFacts.get(row.jobId)?.count ?? 0,
        pendingDecisionCount: aggregate?.count ?? 0,
        oldestDecisionWaitingDays: hasNoOpenDecision
          ? null
          : daysSince(aggregate.oldestWaitingSince, now),
        unroutableDecisionCount: aggregate?.unroutableCount ?? 0,
        staleDecisionKindCounts: hasNoOpenDecision
          ? []
          : staleKindCountList(aggregate.staleKindCounts),
        staleDecisionAddressees: hasNoOpenDecision ? [] : aggregate.staleAddressees,
        owners: staff.get(row.jobId)?.owners ?? null,
        lastActivityAt: facts.lastActivityAt,
        stall:
          stallDays !== null && stallDays >= STUCK_THRESHOLD_DAYS
            ? { days: stallDays, stage: candidacyFacts.get(row.jobId)?.oldestStage ?? null }
            : null,
      });
    }
    return entries;
  });
}

/** Stages shown in the ledger's current-selection strip. */
export type JobLedgerStage = "applied" | "screening_passed" | "interviewing" | "offered";

/**
 * The strip's stages and their order — the single definition. The
 * ledger UI imports this; it never hand-writes the 4 stages.
 */
export const JOB_LEDGER_STAGES: readonly JobLedgerStage[] = [
  "applied",
  "screening_passed",
  "interviewing",
  "offered",
];

/** One full ledger row; filled and closed jobs remain included. */
export interface JobLedgerRow {
  jobId: string;
  title: string;
  published: boolean;
  requisitionState: RequisitionState;
  /** Staff-side confidentiality flag (ADR-0149) — drives the ledger's assignees-only or unassigned chip. */
  assigneeOnly: boolean;
  /** The viewer holds this job's `owner` assignment — the SQL-derived mine axis. */
  viewerIsOwner: boolean;
  /** The viewer holds ANY of this job's assignments (both roles equal). */
  viewerIsAssignee: boolean;
  /** Four stage counts projected from `listJobPipelineSummaries`, never independently aggregated. */
  stageCounts: Record<JobLedgerStage, number>;
  /** The board's own latest activity, through the shared {@link lastActivityByJob}. */
  lastActivityAt: Date | null;
  /** Owners (`job_staff_assignments` role=`owner`); `null` means unassigned. */
  owners: JobStaffPerson[] | null;
  /** Conversion count projected from `counts.converted` in the same pipeline summaries. */
  convertedCount: number;
  /**
   * MAX(`employments.start_date`) over this job's `source = 'converted'` employments. The Drizzle `date` string
   * (`YYYY-MM-DD`) travels as-is without invented time-zone arithmetic.
   */
  latestHireStartDate: string | null;
  /**
   * At least one open decision on this job — job-scoped and viewer-independent, the same axis as the board's
   * `pendingDecisionCount` and the room's `countOpenDecisionsForJob`, derived from the SAME
   * {@link openDecisionAggregatesByJob} arm predicates (never a parallel predicate). The ledger row shows it
   * as a countless neutral marker; the job switcher's default face renders the same marker through
   * {@link listJobSwitcherRows}.
   */
  hasPendingDecisions: boolean;
}

/**
 * The organization's full ledger rows: every job the viewer may see, including filled and closed, in
 * `(created_at DESC, id ASC)`. The four stage counts project `listJobPipelineSummaries` within
 * the same organization transaction (agreement
 * is structural, never re-aggregated); activity reuses the board's helper, and the
 * decision marker projects the queue's own {@link openDecisionAggregatesByJob} — the ledger, the board,
 * and the room cannot disagree on which jobs wait.
 */
export async function listJobLedgerRows(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
): Promise<JobLedgerRow[]> {
  const now = new Date();
  return await withTransaction(db, async (tx) => {
    // ADR-0149: the pipeline summary read composes the visibility predicate,
    // so the ledger inherits the gated set (four-face equality by
    // construction — never a second filter here).
    const summaries = await listJobPipelineSummaries(tx, context, viewer);
    const activity = await lastActivityByJob(tx, context, now);
    const staff = await staffByJob(tx, context);
    const latestHires = await latestHireStartDateByJob(tx, context);
    // The queue aggregate the board already reads — reusing it keeps the
    // marker on the shared arm predicates (one ledger, never a parallel one).
    const decisionAggregates = await openDecisionAggregatesByJob(
      tx,
      context,
      staleDecisionCutoff(now),
    );
    return summaries.map((summary) => ({
      jobId: summary.jobId,
      title: summary.title,
      published: summary.published,
      requisitionState: summary.requisitionState,
      assigneeOnly: summary.assigneeOnly,
      viewerIsOwner: summary.viewerIsOwner,
      viewerIsAssignee: summary.viewerIsAssignee,
      stageCounts: {
        applied: summary.counts.applied,
        screening_passed: summary.counts.screening_passed,
        interviewing: summary.counts.interviewing,
        offered: summary.counts.offered,
      },
      lastActivityAt: activity.get(summary.jobId) ?? null,
      owners: staff.get(summary.jobId)?.owners ?? null,
      // Same-transaction projection of the summaries; never re-aggregated.
      convertedCount: summary.counts.converted,
      latestHireStartDate: latestHires.get(summary.jobId) ?? null,
      hasPendingDecisions: (decisionAggregates.get(summary.jobId)?.count ?? 0) > 0,
    }));
  });
}

/** One job-switcher row: the ledger's identity facts plus the shared decision marker. */
export interface JobSwitcherRow {
  jobId: string;
  title: string;
  /** Published ⇔ true (ADR-0082 visibility fact — never a status enum). */
  published: boolean;
  /** The seat's lifecycle state; an absent requisition row is the implicit `open` (ADR-0089). */
  requisitionState: RequisitionState;
  /**
   * At least one `converted` candidacy — the closure-derivation leg of
   * `displayRequisitionState`, so the switcher's consumer can wear the
   * ledger's exact publication word for an unpublished job whose hire
   * converted while the raw seat stayed open.
   */
  hasConvertedHire: boolean;
  /**
   * Same axis as {@link JobLedgerRow.hasPendingDecisions}: projected from the queue's own
   * {@link openDecisionAggregatesByJob} arm predicates, never a parallel derivation.
   */
  hasPendingDecisions: boolean;
}

/**
 * The switcher's thin read: every job of the organization that the viewer may see — filled and closed included — in the
 * ledger's `(created_at DESC, id ASC)` order, carrying only identity, publication, seat state, and
 * the shared decision marker. Two bounded statements inside one organization transaction: the same
 * job/requisition projection the pipeline summaries use, plus the queue aggregate — so the switcher
 * cannot disagree with the ledger about which jobs exist, their order, or which of them wait.
 */
export async function listJobSwitcherRows(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
): Promise<JobSwitcherRow[]> {
  return await withTransaction(db, async (tx) => {
    const jobRows = await tx
      .select({
        jobId: jobs.id,
        title: jobs.title,
        publishedAt: jobs.publishedAt,
        requisitionState: requisitions.state,
        // The conversion fact rides the same statement (an inner scope re-FROMs
        // the tables, so the outer LEFT JOIN stays untouched) — same source
        // facts as the pipeline counts' `converted`, never a third derivation.
        hasConvertedHire: sql<boolean>`EXISTS (
          SELECT 1 FROM ${candidacies}
          JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
          WHERE ${requisitions.jobId} = ${jobs.id}
            AND ${candidacies.organizationId} = ${context.organizationId}
            AND ${candidacies.state} = 'converted'
        )`,
      })
      .from(jobs)
      .leftJoin(
        requisitions,
        and(
          eq(requisitions.jobId, jobs.id),
          eq(requisitions.organizationId, context.organizationId),
        ),
      )
      // ADR-0149: EXISTS composition rides the same statement — the
      // switcher's ≤2-statement budget holds.
      .where(and(eq(jobs.organizationId, context.organizationId), jobVisibilityCondition(viewer)))
      .orderBy(desc(jobs.createdAt), asc(jobs.id));
    // The switcher ignores the stale fields; the cutoff only satisfies the
    // shared aggregate's signature (one aggregate arm, never a parallel one).
    const decisionAggregates = await openDecisionAggregatesByJob(
      tx,
      context,
      staleDecisionCutoff(new Date()),
    );
    return jobRows.map((row) => ({
      jobId: row.jobId,
      title: row.title,
      published: row.publishedAt !== null,
      requisitionState: row.requisitionState ?? "open",
      hasConvertedHire: row.hasConvertedHire,
      hasPendingDecisions: (decisionAggregates.get(row.jobId)?.count ?? 0) > 0,
    }));
  });
}

interface JobLedgerStaff {
  owners: JobStaffPerson[] | null;
}

/**
 * Owners (`role = 'owner'`) in one bounded statement. The ledger and board
 * share this resolution, so they cannot disagree about ownership.
 * Membership-joined: seat removal keeps assignment rows (ADR-0149), so a
 * removed member's ghost is filtered here, at read time.
 */
async function staffByJob(
  tx: Transaction,
  context: DisclosureContext,
): Promise<Map<string, JobLedgerStaff>> {
  const rows = await tx
    .select({
      jobId: jobStaffAssignments.jobId,
      personId: persons.id,
      name: persons.name,
    })
    .from(jobStaffAssignments)
    .innerJoin(persons, eq(persons.id, jobStaffAssignments.personId))
    .innerJoin(
      orgMemberships,
      and(
        eq(orgMemberships.organizationId, jobStaffAssignments.organizationId),
        eq(orgMemberships.personId, jobStaffAssignments.personId),
      ),
    )
    .where(
      and(
        eq(jobStaffAssignments.organizationId, context.organizationId),
        eq(jobStaffAssignments.role, "owner"),
      ),
    )
    .orderBy(asc(persons.name), asc(persons.id));
  const byJob = new Map<string, JobLedgerStaff>();
  for (const row of rows) {
    const staff = byJob.get(row.jobId) ?? { owners: null };
    const person: JobStaffPerson = { personId: row.personId, name: row.name };
    staff.owners = [...(staff.owners ?? []), person];
    byJob.set(row.jobId, staff);
  }
  return byJob;
}

/**
 * MAX(`start_date`) of each job's converted employments — `employments`
 * (source=`converted`) bound to the job via `candidacies` → `requisitions`,
 * one GROUP BY statement (ADR-0100 bounded aggregate). The `date`
 * column stays the driver's `YYYY-MM-DD` string.
 */
async function latestHireStartDateByJob(
  tx: Transaction,
  context: DisclosureContext,
): Promise<Map<string, string>> {
  const rows = await tx
    .select({
      jobId: requisitions.jobId,
      latestStartDate: sql<string>`max(${employments.startDate})`,
    })
    .from(employments)
    .innerJoin(candidacies, eq(candidacies.id, employments.candidacyId))
    .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
    .where(
      and(
        eq(employments.organizationId, context.organizationId),
        eq(employments.source, "converted"),
      ),
    )
    .groupBy(requisitions.jobId);
  return new Map(
    rows.flatMap((row) => (row.jobId === null ? [] : [[row.jobId, row.latestStartDate] as const])),
  );
}
