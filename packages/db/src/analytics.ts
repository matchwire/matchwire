import type { CandidacyState, DisclosureContext, MatchOutcomeKind } from "@matchwire/schema";
import { matchOutcomeKindSchema } from "@matchwire/schema";
import { type SQL, and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  type JobPostingViewer,
  jobRefVisibilitySql,
  jobVisibilityCondition,
  seatRecordVisibleSql,
} from "./job-visibility";
import { type AnyPgColumn, unionAll } from "drizzle-orm/pg-core";
import {
  candidacies,
  candidacyTransitions,
  erasedSelectionCounts,
  impressions,
  interests,
  interviewConfirmations,
  jobs,
  matchOutcomes,
  requisitions,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The employer analytics read models are read-only, organization-scoped
 * aggregations over the append-only capture layer and candidacy seam. Every
 * read takes the mandatory `DisclosureContext`, writes
 * nothing, and logs no impressions — viewing analytics is operational data,
 * not ranked exposure. Negative/weak interest verbs
 * and `availability_signals` are STRUCTURALLY absent from every output shape
 * (ADR-0084: invisible to the counterpart; at Stage1 volumes an aggregate of
 * 1 is a disclosure). The MCP pair reuses these unchanged.
 */

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function visibleErasedCounts(tx: Transaction, organizationId: string, viewer: JobPostingViewer) {
  return tx
    .select({
      job: requisitions.jobId,
      activity: erasedSelectionCounts.activityCount,
      funnel: erasedSelectionCounts.funnelCount,
      deadlines: erasedSelectionCounts.deadlines,
    })
    .from(erasedSelectionCounts)
    .innerJoin(
      requisitions,
      and(
        eq(requisitions.id, erasedSelectionCounts.requisitionId),
        eq(requisitions.organizationId, erasedSelectionCounts.organizationId),
      ),
    )
    .where(
      and(
        eq(erasedSelectionCounts.organizationId, organizationId),
        viewer.side === "staff"
          ? seatRecordVisibleSql(viewer, organizationId, {
              jobId: sql`${requisitions.jobId}`,
              agreementId: sql`${requisitions.agreementId}`,
            })
          : undefined,
      ),
    );
}

function zeroOutcomes(): Record<MatchOutcomeKind, number> {
  return { mutual_interest: 0, agreed: 0, hired: 0, withdrawn: 0, declined: 0 };
}

function zeroReached(): Record<CandidacyState, number> {
  return {
    applied: 0,
    screening_passed: 0,
    interviewing: 0,
    offered: 0,
    accepted: 0,
    converted: 0,
    withdrawn: 0,
    declined: 0,
  };
}

/**
 * One window of {@link EmployerActivitySummary}. The shape is the
 * privacy boundary: only employer-visible positive engagement, funnel facts,
 * and the organization's own operations can EXIST here — negative (`not_interested`,
 * `dismissed`) and weak (`saved`) interest verbs and availability signals
 * have no field to land in (ADR-0084).
 */
export interface EmployerActivityWindow {
  /**
   * Ranked-exposure reach (ADR-0072): distinct viewers per free-vocabulary
   * surface, and distinct viewers across surfaces — not a count of serves, so
   * `total` need not equal the sum of `bySurface`.
   */
  impressions: { total: number; bySurface: Record<string, number> };
  /** Candidate interest in organization jobs (`person_to_job` × `interested` only). */
  interestsReceived: number;
  /** The organization's own outbound interest verbs (`job_to_person`: `offered`, with its historical spelling `interested`). */
  interestsSent: number;
  /**
   * Distinct selection openings, including those counted on erasure.
   */
  applications: number;
  /** Zero-filled over the locked 5-kind `match_outcomes` vocabulary. */
  outcomes: Record<MatchOutcomeKind, number>;
}

/** The participation report across both fixed windows. */
export interface EmployerActivitySummary {
  total: EmployerActivityWindow;
  last30d: EmployerActivityWindow;
}

interface WindowedCount {
  total: number;
  last30d: number;
}

/**
 * The organization-wide participation report. `now` is taken once per
 * call; the 30-day window is `occurred_at >= now − 30 days` (event time, not
 * `created_at`). Both windows come from one scan via
 * `count(…) FILTER (WHERE …)`; exposure counts distinct `viewer_token`s, once
 * per surface and once across surfaces, so a re-read page or a repeated agent
 * call never inflates it (ADR-0072). Applications use the candidacy's `applied_at`
 * for live rows and the earliest transition for erased records with history.
 * Erasure preserves the remaining openings in counts per seat.
 */
export async function getEmployerActivitySummary(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
): Promise<EmployerActivitySummary> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - THIRTY_DAYS_MS);
  return await withTransaction(db, async (tx) => {
    const windowed = (column: AnyPgColumn) => ({
      total: sql<number>`count(*)::int`,
      last30d: sql<number>`count(*) filter (where ${column} >= ${cutoff})::int`,
    });
    // ADR-0149: EVERY job-carrying source composes the reference gate, so an
    // assignee-only job's events vanish from the summary for a non-assignee
    // exactly as its rows vanish from the lists — counts and sets agree.
    // Events without a job stay visible.
    const refGate = (jobIdExpr: SQL): SQL | undefined =>
      viewer.side === "staff"
        ? jobRefVisibilitySql(viewer, {
            organizationId: sql`${context.organizationId}`,
            jobId: jobIdExpr,
          })
        : undefined;

    // A record kept on a seat follows the seat: a job the viewer can see, or
    // a seat on the agreed terms that exists for them (ADR-0229).
    const seatGate = (jobIdExpr: SQL, agreementIdExpr: SQL): SQL | undefined =>
      viewer.side === "staff"
        ? seatRecordVisibleSql(viewer, context.organizationId, {
            jobId: jobIdExpr,
            agreementId: agreementIdExpr,
          })
        : undefined;

    // Exposure is reach: distinct viewers, never rows (ADR-0072).
    const viewers = {
      total: sql<number>`count(distinct ${impressions.viewerToken})::int`,
      last30d: sql<number>`count(distinct ${impressions.viewerToken}) filter (where ${impressions.occurredAt} >= ${cutoff})::int`,
    };
    // One statement for both groupings, so the per-surface and overall
    // figures read one snapshot; the empty grouping set is the overall row,
    // whose `surface` is NULL. An exposure row names its job in one of two
    // places: a shown job IS the item (`item_ref`), while a person shown for
    // a job carries it in `context.jobId`.
    const impressionRows: Array<{ surface: string | null; overall: boolean } & WindowedCount> =
      await tx
        .select({
          surface: sql<string | null>`${impressions.surface}`,
          overall: sql<boolean>`grouping(${impressions.surface}) = 1`,
          ...viewers,
        })
        .from(impressions)
        .where(
          and(
            eq(impressions.organizationId, context.organizationId),
            refGate(
              sql`CASE WHEN ${impressions.itemKind} = 'job' THEN ${impressions.itemRef} WHEN ${impressions.context} ? 'jobId' THEN (${impressions.context} ->> 'jobId')::uuid END`,
            ),
          ),
        )
        .groupBy(sql`grouping sets ((${impressions.surface}), ())`);

    // ONLY the forming verbs are ever queried — the candidate's `interested`
    // and the employer's proposal (`offered`, with its historical spelling):
    // negatives/weak verbs must not reach even an aggregate (ADR-0084; spec
    // non-goal 3).
    const interestRows: Array<{ direction: "person_to_job" | "job_to_person" } & WindowedCount> =
      await tx
        .select({ direction: interests.direction, ...windowed(interests.occurredAt) })
        .from(interests)
        .where(
          and(
            eq(interests.organizationId, context.organizationId),
            inArray(interests.kind, ["interested", "offered"]),
            refGate(sql`${interests.jobId}`),
          ),
        )
        .groupBy(interests.direction);

    // Read all sources in one snapshot so an erasure cannot put an opening
    // on both sides of the handoff. A live opening overrides its transitions.
    const live = tx
      .select({ id: candidacies.id, at: candidacies.appliedAt })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(
        and(
          eq(candidacies.organizationId, context.organizationId),
          seatGate(sql`${requisitions.jobId}`, sql`${requisitions.agreementId}`),
        ),
      );
    const history = tx
      .select({
        id: candidacyTransitions.candidacyId,
        at: sql<Date>`min(${candidacyTransitions.occurredAt})`,
      })
      .from(candidacyTransitions)
      .where(
        and(
          eq(candidacyTransitions.organizationId, context.organizationId),
          seatGate(sql`${candidacyTransitions.jobId}`, sql`${candidacyTransitions.agreementId}`),
        ),
      )
      .groupBy(candidacyTransitions.candidacyId);
    const extras = visibleErasedCounts(tx, context.organizationId, viewer);
    const {
      rows: [applications],
    } = await tx.execute<WindowedCount & Record<string, unknown>>(sql`
      with live(id, opened) as (${live}), history(id, moved) as (${history}),
           extras(job, activity, funnel, deadlines) as (${extras})
      select (count(*) + (select coalesce(sum(activity),0) from extras))::int as total,
             (count(*) filter (where coalesce(opened, moved) >= ${cutoff})
              + (select count(*) from extras, unnest(deadlines) d where d >= ${now}))::int as "last30d"
      from live full join history using (id)
    `);
    if (!applications) throw new Error("Expected one row of selection counts");

    const outcomeRows: Array<{ kind: string } & WindowedCount> = await tx
      .select({ kind: matchOutcomes.kind, ...windowed(matchOutcomes.occurredAt) })
      .from(matchOutcomes)
      .where(
        and(
          eq(matchOutcomes.organizationId, context.organizationId),
          inArray(matchOutcomes.kind, matchOutcomeKindSchema.options),
          seatGate(sql`${matchOutcomes.jobId}`, sql`${matchOutcomes.agreementId}`),
        ),
      )
      .groupBy(matchOutcomes.kind);

    const window = (pick: (row: WindowedCount) => number): EmployerActivityWindow => {
      const bySurface: Record<string, number> = {};
      let impressionsTotal = 0;
      for (const row of impressionRows) {
        if (row.overall) impressionsTotal = pick(row);
        else if (row.surface !== null) bySurface[row.surface] = pick(row);
      }
      const outcomes = zeroOutcomes();
      for (const row of outcomeRows) {
        const kind = matchOutcomeKindSchema.parse(row.kind);
        outcomes[kind] = pick(row);
      }
      return {
        impressions: { total: impressionsTotal, bySurface },
        interestsReceived: pick(
          interestRows.find((row) => row.direction === "person_to_job") ?? {
            total: 0,
            last30d: 0,
          },
        ),
        interestsSent: pick(
          interestRows.find((row) => row.direction === "job_to_person") ?? {
            total: 0,
            last30d: 0,
          },
        ),
        applications: pick(applications),
        outcomes,
      };
    };

    return {
      total: window((row) => row.total),
      last30d: window((row) => row.last30d),
    };
  });
}

/** One row of the organization's per-job "reached stage" funnel. */
export interface JobFunnelSummary {
  jobId: string;
  title: string;
  /** Published ⇔ true (ADR-0082 visibility fact). */
  published: boolean;
  /**
   * Distinct candidacies that ever REACHED each state, zero-filled over all
   * 8 states. `applied` also includes openings counted on erasure. `interviewing` = a transition to that state or a first
   * confirmed interview (`interview_confirmations`), one per candidacy.
   * The other 6 derive ONLY from the append-only `candidacy_transitions`
   * history. Both histories are append-only, so person erasure never
   * shrinks what they carry.
   * Forward jumps (ADR-0066) make intermediate stages legitimately
   * non-monotone — the numbers report reality.
   */
  reached: Record<CandidacyState, number>;
}

/**
 * Per-job "reached stage" funnel for every job of the caller's organization
 * as a jobs-driven read like `listJobPipelineSummaries`, ordered
 * `(created_at desc, id)`. Cross-organization/invisible jobs are absent (no
 * existence oracle).
 */
export async function listJobFunnelSummaries(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
): Promise<JobFunnelSummary[]> {
  return await withTransaction(db, async (tx) => {
    const jobRows = await tx
      .select({ jobId: jobs.id, title: jobs.title, publishedAt: jobs.publishedAt })
      .from(jobs)
      .where(and(eq(jobs.organizationId, context.organizationId), jobVisibilityCondition(viewer)))
      .orderBy(desc(jobs.createdAt), asc(jobs.id));

    // Reached states from the append-only histories — erasure-proof by
    // construction because both candidacy refs are deliberately FK-less. A
    // confirmed interview reaches `interviewing` like the employer's optional
    // move does; the distinct count keeps a candidacy with both at one.
    const milestones = unionAll(
      tx
        .select({
          jobId: candidacyTransitions.jobId,
          candidacyId: candidacyTransitions.candidacyId,
          toState: candidacyTransitions.toState,
        })
        .from(candidacyTransitions)
        .where(eq(candidacyTransitions.organizationId, context.organizationId)),
      tx
        .select({
          jobId: interviewConfirmations.jobId,
          candidacyId: interviewConfirmations.candidacyRef,
          toState: sql<CandidacyState>`'interviewing'`,
        })
        .from(interviewConfirmations)
        .where(eq(interviewConfirmations.organizationId, context.organizationId)),
    );
    const live = tx
      .select({ jobId: requisitions.jobId, candidacyId: candidacies.id })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(eq(candidacies.organizationId, context.organizationId));
    // Group all stages and all distinct openings in one snapshot. The
    // aggregate contributes once per seat, regardless of live row count.
    const extras = visibleErasedCounts(tx, context.organizationId, viewer);
    const { rows: reachedRows } = await tx.execute<{
      job: string;
      stage: CandidacyState;
      count: number;
    }>(sql`
      with milestones(job, id, stage) as (${milestones}),
           live(job, id) as (${live}),
           extras(job, activity, funnel, deadlines) as (${extras}),
           openings as (
             select job, id, 0 as extra from live
             union all select job, id, 0 from milestones
             union all select job, null, funnel from extras
           )
      select job, stage, count(distinct id)::int as count from milestones
      where job is not null and stage <> 'applied' group by job, stage
      union all
      select job, 'applied', (count(distinct id) + sum(extra))::int
      from openings where job is not null group by job
    `);
    const reachedByJob = new Map<string, Record<CandidacyState, number>>();
    for (const row of reachedRows) {
      const reached = reachedByJob.get(row.job) ?? zeroReached();
      reached[row.stage] = row.count;
      reachedByJob.set(row.job, reached);
    }

    return jobRows.map((row) => {
      const reached = reachedByJob.get(row.jobId) ?? zeroReached();
      return {
        jobId: row.jobId,
        title: row.title,
        published: row.publishedAt !== null,
        reached,
      };
    });
  });
}
