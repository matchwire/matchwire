import {
  type DisclosureContext,
  EMPLOYER_REPORT_FUNNEL_STAGES,
  type EmployerFlow,
  type EmployerFlowStage,
  type EmployerMarketSnapshot,
  type EmployerReportEvent,
  type EmployerReportEvents,
  type EmployerReportHighlight,
  employerReportHighlightSchema,
  type EmployerTrend,
  type JobPosting,
  type ReportBucket,
  deriveReportBuckets,
  desiredLocationFacetEntries,
  employerFlowSchema,
  employerMarketSnapshotSchema,
  employerReportEventsSchema,
  employerTrendSchema,
  officeFrequencyIndex,
  REPORT_EVENTS_MAX,
  type ReportWindow,
  reportWindowSchema,
  requiredSkillDemands,
  timeZoneSchema,
} from "@matchwire/schema";
import { and, eq, inArray, isNotNull, lte, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import {
  candidateDisplayName,
  resolveCandidateIdentities,
  resolveCandidateIdentityForOrganization,
} from "./candidate-visibility";
import {
  candidateProfileFilterConditions,
  desiredOccupationsContainAny,
  desiredOfficeFrequencyIntersects,
} from "./candidate-profile";
import { getJobPostingsByIds, JOB_POSTING_KEYED_FETCH_MAX_IDS } from "./job-posting";
import { type JobPostingViewer, jobVisibilityCondition } from "./job-visibility";
import { MATCH_ROUND_SURFACE } from "./match-round";
import { openedOnlyToBeEndedSql } from "./opened-to-end";
import {
  candidacies,
  candidacyTransitions,
  impressions,
  interests,
  interviewConfirmations,
  jobs,
  matchOutcomes,
  messages,
  persons,
  requisitions,
  threadParticipants,
} from "./schema";
import {
  inThreadTopicPeriodSql,
  jobTopicThreadIdsSql,
  threadTopicPeriodsSql,
} from "./thread-topics";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The employer report is one read-only module: market snapshot — now ({@link marketSnapshotForJobs}), outcomes
 * for the W-entry cohort ({@link flowForJobs}), consideration trend ({@link trendForJobs}), and events ({@link
 * eventsForJobs}) — over the existing spines. Never a writer, never a new table; no `CHOKE_WRITE_PROTECTION`
 * registration (ADR-0101).
 *
 * Aggregation posture (ADR-0100):
 * - The market statements are bounded aggregates — O(matching set) in SQL, row transfer = ONE group row per
 *   statement, no person document parsed.
 * - The movement reads transfer pair rows bounded by Stage1's real volumes (30 scout slots per month plus the
 *   organization's candidacies), using one row per organization-scoped scout or selection pair in the requested window.
 * - The consideration read is the one that grows with every match, so SQL groups it and returns a count per job
 *   and bucket ({@link considerationsByJob}); no person leaves the statement.
 * - No impression is recorded anywhere here: an aggregate is not a result set (ADR-0072, the
 *   `countCandidateProfiles` precedent).
 *
 * Predicate posture: {@link candidateConditionsForPosting} is the single posting→candidate-predicate mapping;
 * every market column (fit, new7d, bands, union) composes from it, and the shared axes reuse the EXACT builders
 * `candidateProfileFilterConditions` gives the /candidates list — count≠list disagreement is structurally
 * impossible.
 *
 * ADR-0084: the only interest verb this module reads is the company's proposal (direction `job_to_person`):
 * `offered`, with its historical spelling `interested`. Negative/weak verbs never appear in any SQL here. Mutual reach rides `match_outcomes`
 * (kind=`mutual_interest`) — the capture `recordInterest` appends when `resolveInterestState` completes a pair
 * — never a re-fold of both `interests` directions.
 */

const jobIdsInputSchema = z
  .array(z.uuid())
  .min(1)
  .max(JOB_POSTING_KEYED_FETCH_MAX_IDS)
  .refine((ids) => new Set(ids).size === ids.length, { message: "jobIds must be unique" })
  .describe(
    "Selected job ids (1..N, unique) — the face passes the organization's published postings.",
  );

// ---------------------------------------------------------------------------
// The shared posting→candidate-predicate mapping
// ---------------------------------------------------------------------------

/** The implied office-frequency range for each legacy three-value `remote` value. */
const REMOTE_IMPLIED_RANGE: Record<"full" | "hybrid" | "none", { lo: number; hi: number }> = {
  full: { lo: 0, hi: 1 },
  hybrid: { lo: 1, hi: 4 },
  none: { lo: 5, hi: 5 },
};

/**
 * The posting's candidate-side predicates, split so the market statement can
 * seat the salary axis as `FILTER` columns (see
 * {@link candidateConditionsForPosting}).
 */
export interface PostingCandidatePredicates {
  /**
   * AND-composable predicates for the non-salary axes (occupation, location, work style, required skills, and
   * employment type).
   * An axis whose posting side is empty contributes nothing ("no condition on this axis").
   */
  axes: SQL[];
  /**
   * The salary-axis predicate: the candidate's desired lower bound in the posting's currency — the `min` of the
   * `desiredSalaries` row whose currency equals the posting's ({@link candidateSalaryFloor}) — must be ≤ the
   * posting's comparable annual value. A profile with no row in that currency never matches under the
   * fail-closed semantics (strict per-currency, never converted). `undefined` = the posting states no
   * comparable annual value.
   */
  salary: SQL | undefined;
  /**
   * The posting's annualized offer range for the bands histogram, in the posting's currency (`undefined` =
   * annual salary undisclosed or HOUR — bands are then absent rather than inventing boundaries).
   */
  salaryRange: { currency: string; lo: number; hi: number } | undefined;
}

function pushOccupationAxis(posting: JobPosting, axes: SQL[]) {
  const occupationIds = (posting.occupations ?? []).map((occupation) => occupation.id);
  const occupations = desiredOccupationsContainAny(occupationIds);
  if (occupations !== undefined) axes.push(occupations);
}

function pushLocationAxis(posting: JobPosting, axes: SQL[]) {
  const anywhere = posting.remote === "full" && posting.applicantLocation?.type === "anywhere";
  if (!anywhere) {
    const arms: SQL[] = [];
    const locationEntries = desiredLocationFacetEntries(posting);
    if (locationEntries.length > 0) {
      const [onSite] = candidateProfileFilterConditions({
        desiredLocation: locationEntries,
      });
      if (onSite !== undefined) arms.push(onSite);
    }
    if (posting.remote === "full" && posting.applicantLocation?.type === "countries") {
      arms.push(
        sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(${persons.resume} -> 'desiredLocations') = 'array' THEN ${persons.resume} -> 'desiredLocations' ELSE '[]'::jsonb END) AS hope(code) WHERE left(hope.code, 2) = ANY(${sql.param(
          [...posting.applicantLocation.countries],
        )}::text[]))`,
      );
    }
    if (arms.length > 0) axes.push(sql`(${sql.join(arms, sql` OR `)})`);
  }
}

function pushWorkStyleAxis(posting: JobPosting, axes: SQL[]) {
  const officeRange =
    posting.officeFrequency !== undefined
      ? {
          lo: officeFrequencyIndex(posting.officeFrequency.min),
          hi: officeFrequencyIndex(posting.officeFrequency.max),
        }
      : posting.remote !== undefined
        ? REMOTE_IMPLIED_RANGE[posting.remote]
        : undefined;
  if (officeRange !== undefined) axes.push(desiredOfficeFrequencyIntersects(officeRange));
}

function pushRequiredSkillsAxis(posting: JobPosting, axes: SQL[]) {
  const skillDemands = requiredSkillDemands(posting);
  if (skillDemands.length > 0) {
    const [skills] = candidateProfileFilterConditions({ skills: skillDemands });
    if (skills !== undefined) axes.push(skills);
  }
}

function pushEmploymentTypeAxis(posting: JobPosting, axes: SQL[]) {
  if (posting.employmentType !== undefined) {
    const [employment] = candidateProfileFilterConditions({
      employmentTypes: [posting.employmentType],
    });
    if (employment !== undefined) axes.push(employment);
  }
}

/**
 * The job-condition → candidate-predicate mapping is the single function every market column composes
 * from. Axis rulings (each following its own shipped canon):
 *
 * - Occupation — by occupation number (`id`); the stored display name never participates. Candidate
 *   `desiredOccupations` absent = NOT counted (fail-closed).
 * - Location — (a) `desiredLocations ?| <expanded entries>` (the shipped any-overlap builder over the shared
 *   verbatim expansion `desiredLocationFacetEntries` of the posting's read-through list: JP-13 postings match
 *   both "JP-13" and "JP" preferences, JP-anywhere postings match any prefecture preference); (b)
 *   `remote='full'` × disclosed `applicantLocation`: `anywhere` frees the whole axis, `countries` ORs an EXISTS
 *   arm over the preferences' country components. Undisclosed `applicantLocation` is never `anywhere`
 *   (fail-closed — the `jobWithinDesiredLocations` ruling, mirrored).
 * - Annual salary — comparable annual = `COALESCE(max, min)`, MONTH ×12; HOUR/absent = no condition (the
 *   `jobWithinDesiredSalaries` normalization, mirrored). The candidate side is the `desiredSalaries` row in
 *   the posting's currency (its `min`); no row in that currency = the candidate is not counted (fail-closed).
 * - Work style — one range intersection: the actual `officeFrequency` range when present, else the `remote`
 *   three-value implied range; both absent = no condition. Candidate absent means no preference and matches.
 * - Required skills — `requiredSkillDemands` only; preferred skills never constrain the result. Uses the
 *   shipped skills all-of builder; a `minProficiency` floor rides as the floored facet-entry form, so an
 *   unrated or below-floor candidate does not count toward that skill's demand.
 * - Employment type — the declared `employmentType` as a one-element employment-types facet through the shipped
 *   lenient builder: an absent `desiredEmploymentTypes` counts ("not limiting"); a present list is non-empty
 *   by contract and must contain the type. Posting absent = no constraint on the axis (the
 *   display fold calls that side's silence
 *   "unspecified" — the role-reversed axis).
 *
 * openToWork/mobility deliberately do NOT participate: this measures the posting's six explicit axes, never
 * candidate intent.
 */
export function candidateConditionsForPosting(posting: JobPosting): PostingCandidatePredicates {
  const axes: SQL[] = [];

  // Occupation is fail-closed when the candidate states no desired occupation.
  pushOccupationAxis(posting, axes);

  // Location: (a) on-site reach OR (b) full-remote reach. The on-site entry
  // list is the shared verbatim expansion (desiredLocationFacetEntries) of
  // the posting's read-through location list — containment stays the
  // generator's job, never the facet's.
  pushLocationAxis(posting, axes);

  // Work style: ONE range intersection using the actual range, or the implied legacy range.
  pushWorkStyleAxis(posting, axes);

  // Required skills: preferred skills never constrain the result.
  pushRequiredSkillsAxis(posting, axes);

  // Employment type: the shipped lenient builder (absent/empty preferences count).
  pushEmploymentTypeAxis(posting, axes);

  // Annual salary: the candidate's floor in the posting's currency against the comparable annual value.
  const base = posting.baseSalary;
  const factor = base?.unit === "MONTH" ? 12 : 1;
  const comparable =
    base === undefined || base.unit === "HOUR" ? undefined : (base.max ?? base.min);
  const salary =
    comparable === undefined || base === undefined
      ? undefined
      : sql`${candidateSalaryFloor(base.currency)} <= ${sql.param(comparable * factor)}::numeric`;
  const salaryRange =
    comparable === undefined || base === undefined
      ? undefined
      : {
          currency: base.currency,
          lo: (base.min ?? base.max ?? 0) * factor,
          hi: (base.max ?? base.min ?? 0) * factor,
        };

  return { axes, salary, salaryRange };
}

/** All six axes AND-composed — the per-job arm of the union predicate. */
function allPostingConditions(predicates: PostingCandidatePredicates): SQL[] {
  return predicates.salary === undefined
    ? predicates.axes
    : [...predicates.axes, predicates.salary];
}

// ---------------------------------------------------------------------------
// marketSnapshotForJobs: a current snapshot with no caller-supplied window
// ---------------------------------------------------------------------------

/**
 * The candidate's desired lower bound in ONE currency: the `min` of the `desiredSalaries` row whose currency
 * matches (rows are unique per currency by contract, so the scalar subquery yields at most one value). NULL
 * when the profile has no row in that currency — NULL never satisfies a comparison, so such a candidate is
 * neither in `fit` nor in any band (the closed polarity: an unstated hope is not a match). Reads the rows
 * only: `persons.resume` carries this axis nowhere else.
 */
const candidateSalaryFloor = (currency: string): SQL =>
  sql`(SELECT (hope.value ->> 'min')::numeric
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${persons.resume} -> 'desiredSalaries') = 'array' THEN ${persons.resume} -> 'desiredSalaries' ELSE '[]'::jsonb END) AS hope(value)
    WHERE hope.value ->> 'currency' = ${sql.param(currency)}
    LIMIT 1)`;
/** The fixed seven-day new-candidate arm; this is the only short window. */
const newLast7Days = sql`${persons.createdAt} >= now() - interval '7 days'`;

/**
 * Current market snapshot: per selected posting `{fit, new7d, bands}`, plus the multi-job `union` unique count.
 * It deliberately takes NO window parameter; `new7d` is the single fixed short window and shares the statement's
 * WHERE clause with `fit`, structurally guaranteeing that both count the same population.
 *
 * One posting = ONE statement (ADR-0100 bounded aggregate — the transferred row is the group row). The
 * statement's WHERE carries the non-salary axes; the salary axis rides `fit`/`new7d` as a FILTER arm so
 * the bands histogram can stay an honest salary-axis facet. `above` counts candidates who match every other
 * axis but whose desired lower bound exceeds the offer; putting it inside the fit WHERE would make it
 * structurally empty. `below` and `within` are fit subsets. A candidate without a desired-salary row in the
 * posting's currency belongs to `fit` only when the posting has no comparable value, and never belongs to a
 * salary band.
 *
 * For two or more jobs, `union` counts persons who match all axes of at least one job. Because each person is
 * one row, each person is counted once by construction. With one selected job, `union` is `null`;
 * there is no app-side deduplication fold that could double-count someone.
 *
 * Unknown, cross-organization, and unpublished ids are silently omitted (fail-closed — the `getJobPostingsByIds`
 * posture). No impression is recorded (ADR-0072).
 */
export async function marketSnapshotForJobs(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  jobIds: readonly string[],
): Promise<EmployerMarketSnapshot> {
  const ids = jobIdsInputSchema.parse(jobIds);
  return await withTransaction(db, async (tx) => {
    const records = (await getJobPostingsByIds(tx, context, viewer, ids)).filter(
      (record) => record.publishedAt !== null,
    );
    // Preserve the caller's selection order (getJobPostingsByIds sorts by
    // updated_at) — the surface renders rows in selection order.
    const byId = new Map(records.map((record) => [record.jobId, record]));
    const ordered = ids.flatMap((id) => {
      const record = byId.get(id);
      return record === undefined ? [] : [record];
    });

    const jobRows = [];
    const unionArms: SQL[] = [];
    for (const record of ordered) {
      const predicates = candidateConditionsForPosting(record.posting);
      const where = and(...predicates.axes);
      const fitArm = predicates.salary ?? sql`TRUE`;
      const fitColumns = {
        fit: sql<number>`count(*) FILTER (WHERE ${fitArm})::int`,
        new7d: sql<number>`count(*) FILTER (WHERE ${fitArm} AND ${newLast7Days})::int`,
      };
      if (predicates.salaryRange === undefined) {
        const [row] = await tx.select(fitColumns).from(persons).where(where);
        jobRows.push({
          jobId: record.jobId,
          fit: row?.fit ?? 0,
          new7d: row?.new7d ?? 0,
          bands: null,
        });
      } else {
        const { currency, lo, hi } = predicates.salaryRange;
        const floor = candidateSalaryFloor(currency);
        const [row] = await tx
          .select({
            ...fitColumns,
            below: sql<number>`count(*) FILTER (WHERE ${floor} < ${sql.param(lo)}::numeric)::int`,
            within: sql<number>`count(*) FILTER (WHERE ${floor} >= ${sql.param(lo)}::numeric AND ${floor} <= ${sql.param(hi)}::numeric)::int`,
            above: sql<number>`count(*) FILTER (WHERE ${floor} > ${sql.param(hi)}::numeric)::int`,
          })
          .from(persons)
          .where(where);
        jobRows.push({
          jobId: record.jobId,
          fit: row?.fit ?? 0,
          new7d: row?.new7d ?? 0,
          bands: {
            below: row?.below ?? 0,
            within: row?.within ?? 0,
            above: row?.above ?? 0,
          },
        });
      }
      const arm = allPostingConditions(predicates);
      unionArms.push(arm.length === 0 ? sql`TRUE` : sql`(${sql.join(arm, sql` AND `)})`);
    }

    let union: { fit: number; new7d: number } | null = null;
    if (ordered.length >= 2) {
      const [row] = await tx
        .select({
          fit: sql<number>`count(*)::int`,
          new7d: sql<number>`count(*) FILTER (WHERE ${newLast7Days})::int`,
        })
        .from(persons)
        .where(sql`(${sql.join(unionArms, sql` OR `)})`);
      union = { fit: row?.fit ?? 0, new7d: row?.new7d ?? 0 };
    }

    return employerMarketSnapshotSchema.parse({ jobs: jobRows, union });
  });
}

// ---------------------------------------------------------------------------
// flowForJobs: a window-entry cohort tracked through today
// ---------------------------------------------------------------------------

export interface EmployerReportWindowInput {
  jobIds: readonly string[];
  window: ReportWindow;
  /**
   * IANA zone the window boundary is interpreted in (the caller passes the viewing staff's `persons.time_zone
   * ?? "UTC"`), keeping window boundaries consistent with trend buckets.
   */
  timeZone: string;
  /** The window's upper bound — injectable for tests (defaults to now). */
  now?: Date;
}

/**
 * The stages of the entry cohort, in order. `considered` is not one of them: it counts matches, not the pairs
 * that entered, so it stays out of the cohort, the rates and the highlight.
 */
const MEASURABLE_STAGES = ["interested", "replied", "applied", "interviewing", "offered"] as const;
type MeasurableStage = (typeof MEASURABLE_STAGES)[number];

/** One (person, job) pair's fold: first reach per stage, keyed for the cohort cut. */
interface PairFold {
  personToken: string;
  jobId: string;
  reaches: Partial<Record<MeasurableStage, Date>>;
}

/**
 * The pair fold shared by flow and highlight keeps quantitative and narrative evidence aligned: the highlighted
 * pair is necessarily one counted by the funnel. It retains each pair's first reach per cohort stage and
 * drops future instants.
 */
function foldPairReaches(sources: MovementSources, now: Date): Map<string, PairFold> {
  const pairs = new Map<string, PairFold>();
  const reach = (token: string, jobId: string, stage: MeasurableStage, at: Date) => {
    if (at.getTime() > now.getTime()) return;
    const key = `${token}|${jobId}`;
    const pair = pairs.get(key) ?? { personToken: token, jobId, reaches: {} };
    const current = pair.reaches[stage];
    if (current === undefined || at.getTime() < current.getTime()) pair.reaches[stage] = at;
    pairs.set(key, pair);
  };
  for (const row of sources.interested) reach(row.personToken, row.jobId, "interested", row.at);
  for (const row of sources.replied) reach(row.personToken, row.jobId, "replied", row.at);
  for (const row of sources.applied) reach(row.personToken, row.jobId, "applied", row.at);
  // Mutual interest also reaches the combined application/mutual-interest stage. This fold alone merges the two
  // arrays, and the earliest reach deduplicates a pair present in both.
  for (const row of sources.mutualInterest) reach(row.personToken, row.jobId, "applied", row.at);
  // A confirmed interview reaches the interviewing stage without the employer's optional stage change; the
  // earlier of the two dates it.
  for (const row of sources.interviewConfirmed) {
    reach(row.personToken, row.jobId, "interviewing", row.at);
  }
  for (const row of sources.transitions) {
    if (row.toState === "interviewing") {
      reach(row.personToken, row.jobId, "interviewing", row.at);
    } else if (row.toState === "offered") {
      reach(row.personToken, row.jobId, "offered", row.at);
    }
  }
  return pairs;
}

/** A pair's cohort-entry instant — the min over its stage reaches. */
function firstReachAt(pair: PairFold): number {
  return Math.min(...Object.values(pair.reaches).map((instant) => instant.getTime()));
}

/** `considered` is `null` while no match is recorded; it never seeds the next stage's rate. */
function stageRows(
  counts: Record<MeasurableStage, number>,
  considered: number | null,
): EmployerFlowStage[] {
  let previous: number | null = null;
  const measurableRows = new Map<MeasurableStage, EmployerFlowStage>();
  for (const stage of MEASURABLE_STAGES) {
    const count = counts[stage];
    // Direct application can make a later stage exceed its predecessor. That case, and a zero predecessor,
    // makes an adjacent conversion rate misleading, so return `null`.
    const rateFromPrevious =
      previous !== null && previous > 0 && count <= previous
        ? Math.round((count / previous) * 100)
        : null;
    measurableRows.set(stage, { stage, measurable: true, count, rateFromPrevious });
    previous = count;
  }
  return EMPLOYER_REPORT_FUNNEL_STAGES.map(
    (stage): EmployerFlowStage =>
      measurableRows.get(stage as MeasurableStage) ?? {
        stage,
        measurable: considered !== null,
        count: considered,
        rateFromPrevious: null,
      },
  );
}

// ---------------------------------------------------------------------------
// Consideration: the candidates matched with a job
// ---------------------------------------------------------------------------

/** One job's recorded matches, cut on the report's buckets. */
interface JobConsiderations {
  /** The bucket holding the job's first match ever; 0 also when that match is older than the window. */
  firstBucket: number;
  /** Candidates matched with the job for the first time, one count per bucket. */
  countByBucket: number[];
}

/**
 * The one count of considerations: how many candidates matchwire matched with each job for the first time, per
 * bucket. The source is the exposure row that the match draw writes in the transaction of the card both sides
 * see (`match-round.ts`), so a (candidate, job) pair counts once, at its earliest row — a card that lapsed and
 * was drawn again adds nothing — and an erased person stays counted without a name.
 *
 * Never count the `frame_matched` ledger here: it also holds people who work at the company, refused it, or
 * exclude the job by a private condition, and a company must not learn that such a person exists
 * (`docs/domain-conventions.md`).
 *
 * A job without a recorded match has no entry: before the first match nothing is known, and an absent entry
 * keeps the caller from drawing that as zero. `jobIds` must already be visible to the viewer.
 */
async function considerationsByJob(
  tx: Transaction,
  context: DisclosureContext,
  jobIds: readonly string[],
  buckets: readonly ReportBucket[],
  now: Date,
): Promise<Map<string, JobConsiderations>> {
  const starts = sql.param(buckets.map((bucket) => bucket.start.toISOString()));
  // `width_bucket` answers 0 before the first start, then the 1-based bucket.
  const firstMatches = tx
    .select({
      jobId: impressions.itemRef,
      bucket:
        sql<number>`width_bucket(min(${impressions.occurredAt}), ${starts}::timestamptz[])`.as(
          "bucket",
        ),
    })
    .from(impressions)
    .where(
      and(
        eq(impressions.organizationId, context.organizationId),
        eq(impressions.itemKind, "job"),
        inArray(impressions.itemRef, [...jobIds]),
        eq(impressions.surface, MATCH_ROUND_SURFACE),
        lte(impressions.occurredAt, now),
      ),
    )
    .groupBy(impressions.itemRef, impressions.viewerToken)
    .as("first_matches");
  const rows = await tx
    .select({
      jobId: firstMatches.jobId,
      bucket: firstMatches.bucket,
      count: sql<number>`count(*)::int`,
    })
    .from(firstMatches)
    .groupBy(firstMatches.jobId, firstMatches.bucket);

  const byJob = new Map<string, JobConsiderations>();
  for (const row of rows) {
    const index = Math.max(0, row.bucket - 1);
    const job = byJob.get(row.jobId) ?? {
      firstBucket: index,
      countByBucket: buckets.map(() => 0),
    };
    job.firstBucket = Math.min(job.firstBucket, index);
    if (row.bucket > 0) job.countByBucket[index] = row.count;
    byJob.set(row.jobId, job);
  }
  return byJob;
}

const sum = (counts: readonly number[]): number => counts.reduce((total, n) => total + n, 0);

/**
 * ADR-0149: the report's keyed reads normally serve a pre-gated selection,
 * but the ids re-filter here so a DIRECT caller (the MCP report tools take
 * caller-supplied jobIds) can never probe an assignee-only job — an
 * invisible id simply contributes nothing, indistinguishable from an
 * unknown one. Selection order is preserved.
 */
async function visibleJobIds(
  tx: Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  ids: readonly string[],
): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.organizationId, context.organizationId),
        inArray(jobs.id, [...ids]),
        jobVisibilityCondition(viewer),
      ),
    );
  const visible = new Set(rows.map((row) => row.id));
  return ids.filter((id) => visible.has(id));
}

function isNotInCohortWindow(firstAt: number, windowStart: Date, now: Date) {
  return firstAt < windowStart.getTime() || firstAt > now.getTime();
}

/**
 * Cohort outcomes — the W-entry cohort: a (person_token, job_id) pair joins iff its FIRST
 * event of a cohort stage falls inside `[windowStart, now]`; each stage then counts the cohort pairs that
 * reached it BY TODAY (the tracking is never window-cut — and because the first event is in-window, no reach
 * predates the window either). A pair that entered BEFORE the window is NOT in the cohort however many
 * in-window later-stage events it has. This is deliberately an entry cohort, not a count of events that
 * happened during the period.
 *
 * Stage sources (capture / shipped spines only):
 * - `considered` — candidates matched with the job for the first time inside the window ({@link
 *   considerationsByJob}). It stands outside the cohort: `cohortSize` and every rate ignore it. Until the job's
 *   first match it is `measurable: false` with no count; the total is measurable when one job is.
 * - `interested` — first `interests(direction='job_to_person', kind='offered')` occurrence (the proposal; the
 *   historical `interested` spelling counts the same); the only interest
 *   verb read under ADR-0084.
 * - `replied` — the candidate's first message written while the chat was on the job (the chat's topic at the
 *   message's own instant, never its current one). Erasure may honestly shrink this stage.
 * - `applied` — application or mutual interest: live candidacies, each candidacy's first transition capture,
 *   and first `match_outcomes(kind='mutual_interest')` reach. The mutual row is capture written by
 *   `recordInterest`, never a re-fold of interests.
 * - `interviewing` — the first confirmed interview (`interview_confirmations`) or the first
 *   `candidacy_transitions.to_state = 'interviewing'`, whichever came first. The state is the employer's optional
 *   mark, so it alone would miss interviews. A later cancellation takes nothing back. A confirmation names no
 *   person, so an erased person's one counts only while a transition still names them.
 * - `offered` — first reach of the corresponding `candidacy_transitions.to_state`.
 *
 * `accepted`/`converted` transitions create no stage — the stage vocabulary is closed at `offered`. `total` is
 * derived as the per-job sum: pairs are (person, job)-keyed, so the sum IS the union (the mock's totalFlow
 * discipline). Adjacent rates ride the read model, never the surface.
 */
export async function flowForJobs(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: EmployerReportWindowInput,
): Promise<EmployerFlow> {
  const requestedIds = jobIdsInputSchema.parse(input.jobIds);
  const window = reportWindowSchema.parse(input.window);
  const timeZone = timeZoneSchema.parse(input.timeZone);
  const now = input.now ?? new Date();
  const { windowStart, buckets } = deriveReportBuckets({ window, now, timeZone });

  return await withTransaction(db, async (tx) => {
    // ADR-0149: sources read only the viewer-visible ids; the wire shape
    // keeps one zero-filled row per REQUESTED id, so an assignee-only job
    // answers exactly like an unknown or foreign one (no oracle, and the
    // published per-id contract is unchanged).
    const ids = await visibleJobIds(tx, context, viewer, requestedIds);
    const sources = await movementSources(tx, context, ids);
    const considerations = await considerationsByJob(tx, context, ids, buckets, now);

    // Pair fold shared with highlightForJobs.
    const pairs = foldPairReaches(sources, now);

    // ---- cohort (entry-side window) --------------------------------------
    const zeroCounts = (): Record<MeasurableStage, number> => ({
      interested: 0,
      replied: 0,
      applied: 0,
      interviewing: 0,
      offered: 0,
    });
    const perJob = new Map<string, { cohortSize: number; counts: Record<MeasurableStage, number> }>(
      requestedIds.map((id) => [id, { cohortSize: 0, counts: zeroCounts() }]),
    );
    for (const pair of pairs.values()) {
      const firstAt = firstReachAt(pair);
      if (isNotInCohortWindow(firstAt, windowStart, now)) continue;
      const job = perJob.get(pair.jobId);
      if (job === undefined) continue;
      job.cohortSize += 1;
      for (const stage of MEASURABLE_STAGES) {
        if (pair.reaches[stage] !== undefined) job.counts[stage] += 1;
      }
    }

    const totalCounts = zeroCounts();
    let totalCohort = 0;
    for (const job of perJob.values()) {
      totalCohort += job.cohortSize;
    }
    for (const job of perJob.values()) {
      for (const stage of MEASURABLE_STAGES) totalCounts[stage] += job.counts[stage];
    }

    const consideredOf = (jobId: string): number | null => {
      const job = considerations.get(jobId);
      return job === undefined ? null : sum(job.countByBucket);
    };
    const totalConsidered =
      considerations.size === 0
        ? null
        : sum([...considerations.values()].flatMap((job) => job.countByBucket));

    return employerFlowSchema.parse({
      window,
      windowStart,
      generatedAt: now,
      jobs: requestedIds.map((jobId) => {
        const job = perJob.get(jobId) ?? { cohortSize: 0, counts: zeroCounts() };
        return {
          jobId,
          cohortSize: job.cohortSize,
          stages: stageRows(job.counts, consideredOf(jobId)),
        };
      }),
      total: { cohortSize: totalCohort, stages: stageRows(totalCounts, totalConsidered) },
    });
  });
}

/** One candidacy of the applied union ({@link MovementSources.applied}). */
interface AppliedSource {
  personToken: string;
  jobId: string;
  at: Date;
  candidacyId: string;
  openedOnlyToBeEnded: boolean;
}

/**
 * The movement-stage sources shared by flow and events. Each named array has one source; only the combined
 * application/mutual-interest stage folds TWO arrays (`applied` ∪ `mutualInterest`) in {@link
 * foldPairReaches}).
 */
interface MovementSources {
  interested: { personToken: string; jobId: string; at: Date }[];
  /** FIRST candidate reply per (person, job the chat was on when it was written). */
  replied: { personToken: string; jobId: string; at: Date }[];
  /**
   * The erasure-proof applied union — one row per candidacy. `openedOnlyToBeEnded` marks a record on
   * which no selection took place: it counts as the mutual interest it stood for, and has no applied
   * event. An erased person's record no longer says it and reads false.
   */
  applied: AppliedSource[];
  /**
   * Mutual-interest reach: `match_outcomes` kind=`mutual_interest` rows. This remains a SEPARATE array from
   * `applied`, whose event rows carry a `candidacyId`; only {@link foldPairReaches} joins both into one stage.
   * Deliberately NOT read by `eventsForJobs` — the v1 event vocabulary is closed.
   */
  mutualInterest: { personToken: string; jobId: string; at: Date }[];
  /** The first confirmed interview — one row per candidacy whose person is still known. */
  interviewConfirmed: { personToken: string; jobId: string; at: Date }[];
  transitions: {
    personToken: string;
    jobId: string;
    toState: string;
    at: Date;
    actorToken: string | null;
    candidacyId: string;
  }[];
}

async function movementSources(
  tx: Transaction,
  context: DisclosureContext,
  ids: string[],
): Promise<MovementSources> {
  // Queries on a single tx client must be awaited one at a time — a parallel
  // fan-out only trips pg's client.query() re-entrancy deprecation (an error in pg@9).
  // Source: interests — the strong employer verb ONLY (ADR-0084; the `recordInterest` choke writes this row,
  // whether the hand was the room's interest card or `express_interest`). Erasure-proof capture.
  const interestedRows = await tx
    .select({
      personToken: interests.personToken,
      jobId: interests.jobId,
      at: interests.occurredAt,
    })
    .from(interests)
    .where(
      and(
        eq(interests.organizationId, context.organizationId),
        inArray(interests.jobId, ids),
        eq(interests.direction, "job_to_person"),
        // The proposal, and its historical `interested` spelling (folded as
        // `offered` on every read).
        inArray(interests.kind, ["offered", "interested"]),
      ),
    );
  // Source: the candidate's first message written while the chat was on the job (`threadTopicPeriodsSql`,
  // the one cut): a chat that later turns to another topic keeps the reply on the job it was written
  // under, and the job it turns to starts counting from that turn. Erasure shrinks this erasable source
  // honestly.
  const replyPeriods = threadTopicPeriodsSql(context.organizationId, {
    threadIds: jobTopicThreadIdsSql(context.organizationId, ids),
  });
  const replyJobId = sql<string>`periods.ref`;
  const replyRows = await tx
    .select({
      jobId: replyJobId,
      personToken: persons.subjectToken,
      at: sql`min(${messages.createdAt})`.mapWith(messages.createdAt),
    })
    .from(messages)
    .innerJoin(
      sql`${replyPeriods} AS periods`,
      sql`periods.thread_id = ${messages.threadId} AND periods.kind = 'job' AND ${inArray(sql`periods.ref`, ids)} AND ${inThreadTopicPeriodSql("periods", messages.createdAt)}`,
    )
    .innerJoin(
      threadParticipants,
      and(
        eq(threadParticipants.threadId, messages.threadId),
        eq(threadParticipants.personId, messages.senderPersonId),
      ),
    )
    .innerJoin(persons, eq(persons.id, messages.senderPersonId))
    .where(
      and(
        eq(messages.organizationId, context.organizationId),
        eq(threadParticipants.role, "candidate"),
      ),
    )
    .groupBy(replyJobId, persons.subjectToken);
  // Source: live candidacies (applied_at is the apply instant, ADR-0089).
  const liveCandidacyRows = await tx
    .select({
      candidacyId: candidacies.id,
      jobId: requisitions.jobId,
      personToken: persons.subjectToken,
      at: candidacies.appliedAt,
      openedOnlyToBeEnded: openedOnlyToBeEndedSql(),
    })
    .from(candidacies)
    .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
    .innerJoin(persons, eq(persons.id, candidacies.personId))
    .where(
      and(eq(candidacies.organizationId, context.organizationId), inArray(requisitions.jobId, ids)),
    );
  // Source: candidacy_transitions (append-only capture) — later states AND the erased half of the applied
  // union (subject_token is a raw column).
  const transitionRows = await tx
    .select({
      candidacyId: candidacyTransitions.candidacyId,
      personToken: candidacyTransitions.subjectToken,
      jobId: candidacyTransitions.jobId,
      toState: candidacyTransitions.toState,
      at: candidacyTransitions.occurredAt,
      actorToken: candidacyTransitions.actorToken,
    })
    .from(candidacyTransitions)
    .where(
      and(
        eq(candidacyTransitions.organizationId, context.organizationId),
        inArray(candidacyTransitions.jobId, ids),
      ),
    );
  // Source: match_outcomes (append-only capture, raw person_token) — the mutual-completion row
  // `recordInterest` appends in the completing interest's transaction (ADR-0084). `occurred_at` = mutual
  // interest the moment the pair becomes mutual.
  const mutualRows = await tx
    .select({
      personToken: matchOutcomes.personToken,
      jobId: matchOutcomes.jobId,
      at: matchOutcomes.occurredAt,
    })
    .from(matchOutcomes)
    .where(
      and(
        eq(matchOutcomes.organizationId, context.organizationId),
        inArray(matchOutcomes.jobId, ids),
        eq(matchOutcomes.kind, "mutual_interest"),
      ),
    );

  // Source: interview_confirmations (append-only capture, one row per candidacy) — `occurred_at` is the moment
  // the company confirmed, never the time of the interview.
  const confirmationRows = await tx
    .select({
      candidacyId: interviewConfirmations.candidacyRef,
      jobId: interviewConfirmations.jobId,
      at: interviewConfirmations.occurredAt,
    })
    .from(interviewConfirmations)
    .where(
      and(
        eq(interviewConfirmations.organizationId, context.organizationId),
        inArray(interviewConfirmations.jobId, ids),
      ),
    );

  // applied = live ∪ transitioned: a live candidacy keys on
  // `applied_at`; an erased one survives through its FIRST transition row.
  const applied = new Map<string, AppliedSource>();
  // The rows are keyed by the jobs asked for (`inArray` above), so a NULL
  // job — an agreement seat's row — is unreachable; the narrowing is for the
  // type, not a second filter.
  const transitions = transitionRows.flatMap((row) =>
    row.jobId === null ? [] : [{ ...row, jobId: row.jobId }],
  );
  for (const row of transitions) {
    const current = applied.get(row.candidacyId);
    if (current === undefined || row.at.getTime() < current.at.getTime()) {
      applied.set(row.candidacyId, {
        personToken: row.personToken,
        jobId: row.jobId,
        at: row.at,
        candidacyId: row.candidacyId,
        openedOnlyToBeEnded: false,
      });
    }
  }
  for (const row of liveCandidacyRows) {
    // The live row's applied_at is authoritative (a transition can only be
    // at-or-after the apply). An agreement seat's record has no job to
    // report under (ADR-0229).
    if (row.jobId === null) continue;
    applied.set(row.candidacyId, { ...row, jobId: row.jobId });
  }

  return {
    interested: interestedRows,
    replied: replyRows.flatMap((row) =>
      row.jobId === null ? [] : [{ personToken: row.personToken, jobId: row.jobId, at: row.at }],
    ),
    applied: [...applied.values()],
    mutualInterest: mutualRows.flatMap((row) =>
      row.jobId === null ? [] : [{ ...row, jobId: row.jobId }],
    ),
    // The confirmation names no person: the applied union above is what still knows whose candidacy it is.
    interviewConfirmed: confirmationRows.flatMap((row) => {
      const personToken = applied.get(row.candidacyId)?.personToken;
      return row.jobId === null || personToken === undefined
        ? []
        : [{ personToken, jobId: row.jobId, at: row.at }];
    }),
    transitions,
  };
}

// ---------------------------------------------------------------------------
// trendForJobs: the stage "considered", bucket by bucket
// ---------------------------------------------------------------------------

/**
 * The consideration trend: the stage `considered` of {@link flowForJobs}, split over the buckets that
 * `deriveReportBuckets` derives from the window (m1=week, m3=fortnight, m6=month; 4–7 points). Both read {@link
 * considerationsByJob}, so the points add up to the stage.
 *
 * The points begin with the bucket holding the first match of the selected jobs, or with the window when that
 * match is older; a later bucket without a match is a real 0. Without any match the answer is `measurable:
 * false` with ZERO points: unmeasured time drawn as a zero bar would falsely claim that nobody was considered.
 * The last bucket ends at `now`, so the last point of `m1` is the number of the running week.
 */
export async function trendForJobs(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: EmployerReportWindowInput,
): Promise<EmployerTrend> {
  const requestedIds = jobIdsInputSchema.parse(input.jobIds);
  const window = reportWindowSchema.parse(input.window);
  const timeZone = timeZoneSchema.parse(input.timeZone);
  const now = input.now ?? new Date();
  const { granularity, buckets } = deriveReportBuckets({ window, now, timeZone });

  return await withTransaction(db, async (tx) => {
    const ids = await visibleJobIds(tx, context, viewer, requestedIds);
    const considerations = [
      ...(await considerationsByJob(tx, context, ids, buckets, now)).values(),
    ];
    // No matched job leaves the minimum at Infinity, and so no point.
    const firstBucket = Math.min(...considerations.map((job) => job.firstBucket));
    return employerTrendSchema.parse({
      granularity,
      measurable: considerations.length > 0,
      points: buckets
        .map((bucket, index) => ({
          start: bucket.start,
          count: sum(considerations.map((job) => job.countByBucket[index] ?? 0)),
        }))
        .filter((_, index) => index >= firstBucket),
    });
  });
}

// ---------------------------------------------------------------------------
// weekNumbersForJobs: the running week of each job
// ---------------------------------------------------------------------------

/** One job's running week: Monday 00:00 in the reader's time zone until now. */
export interface JobWeekNumbers {
  jobId: string;
  /** Candidates matched with the job for the first time; `null` while the job has no recorded match. */
  considered: number | null;
  /** Candidates the company proposed the job to for the first time. */
  interested: number;
  /** Candidates who replied about the job for the first time. */
  replied: number;
}

/**
 * This week's three numbers per job, from the sources of the weekly report: `considered` is the last point of
 * the `m1` trend ({@link considerationsByJob}), and the other two are first reaches of the pair fold behind
 * {@link flowForJobs}. One row per requested id, in order; a job the viewer cannot see answers like an unknown
 * one (ADR-0149). At most {@link JOB_POSTING_KEYED_FETCH_MAX_IDS} ids.
 */
export async function weekNumbersForJobs(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: Omit<EmployerReportWindowInput, "window">,
): Promise<JobWeekNumbers[]> {
  const requestedIds = jobIdsInputSchema.parse(input.jobIds);
  const timeZone = timeZoneSchema.parse(input.timeZone);
  const now = input.now ?? new Date();
  const week = deriveReportBuckets({ window: "m1", now, timeZone }).buckets.slice(-1);
  const weekStart = week[0]?.start ?? now;

  return await withTransaction(db, async (tx) => {
    const ids = await visibleJobIds(tx, context, viewer, requestedIds);
    const considerations = await considerationsByJob(tx, context, ids, week, now);
    const reached = { interested: new Map<string, number>(), replied: new Map<string, number>() };
    for (const pair of foldPairReaches(await movementSources(tx, context, ids), now).values()) {
      for (const stage of ["interested", "replied"] as const) {
        const at = pair.reaches[stage];
        if (at === undefined || at < weekStart) continue;
        reached[stage].set(pair.jobId, (reached[stage].get(pair.jobId) ?? 0) + 1);
      }
    }
    return requestedIds.map((jobId) => ({
      jobId,
      considered: considerations.get(jobId)?.countByBucket[0] ?? null,
      interested: reached.interested.get(jobId) ?? 0,
      replied: reached.replied.get(jobId) ?? 0,
    }));
  });
}

// ---------------------------------------------------------------------------
// eventsForJobs: the merged in-window timeline
// ---------------------------------------------------------------------------

/** Transition states that surface as events; accepted and converted never do. */
const EVENT_TRANSITION_STATES = new Set([
  "screening_passed",
  "interviewing",
  "offered",
  "declined",
  "withdrawn",
]);
const BAD_TRANSITION_STATES = new Set(["declined", "withdrawn"]);

/**
 * Events merge capture and shipped-spine reads newest-first, capped at `REPORT_EVENTS_MAX` while retaining the
 * uncapped total. The kinds are `published`, `interested`, `replied`, `applied`, `interview_confirmed`, and
 * `transition`: publication is the moment from which the hiring team's writes on the job pass, so `published`
 * carries that fact and no separate event marks it. `interview_confirmed` is a candidacy's first confirmation;
 * the employer's own move to `interviewing` stays a `transition` beside it. Declined or withdrawn
 * transitions set `bad: true`. Derived conditions such as "no reply after 14 days", plus accepted and
 * converted transitions, are deliberately absent; bottleneck and room/list read models own those concepts.
 *
 * Actor tokens resolve through one same-organization persons lookup — an erased person yields `null` and
 * the surface renders the honest nameless sentence. Candidate names render
 * the consent fold's answer (ADR-0200): the real name only under an active
 * full grant, the pseudonymous handle otherwise — and a candidate's own act
 * (a withdrawal transition) folds its decider name the same way, while
 * staff decider names stay intra-entity.
 */
export async function eventsForJobs(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: EmployerReportWindowInput,
): Promise<EmployerReportEvents> {
  const requestedIds = jobIdsInputSchema.parse(input.jobIds);
  const window = reportWindowSchema.parse(input.window);
  const timeZone = timeZoneSchema.parse(input.timeZone);
  const now = input.now ?? new Date();
  const { windowStart } = deriveReportBuckets({ window, now, timeZone });
  const inWindow = (at: Date): boolean =>
    at.getTime() >= windowStart.getTime() && at.getTime() <= now.getTime();

  return await withTransaction(db, async (tx) => {
    const ids = await visibleJobIds(tx, context, viewer, requestedIds);
    // Sequential on the single tx client — see movementSources.
    const sources = await movementSources(tx, context, ids);
    // Source: jobs.published_at (published ⇔ non-null, ADR-0082).
    const publishedRows = await tx
      .select({ jobId: jobs.id, at: jobs.publishedAt })
      .from(jobs)
      .where(
        and(
          eq(jobs.organizationId, context.organizationId),
          inArray(jobs.id, ids),
          isNotNull(jobs.publishedAt),
          // ADR-0149: the ids arrive from a gated entrance; composing here
          // keeps the keyed read itself fail-closed.
          jobVisibilityCondition(viewer),
        ),
      );
    type PendingEvent = Omit<EmployerReportEvent, "candidateName" | "deciderName"> & {
      candidateToken: string | null;
      deciderToken: string | null;
    };
    const pending: PendingEvent[] = [];
    for (const row of publishedRows) {
      if (row.at !== null && inWindow(row.at)) {
        pending.push({
          kind: "published",
          occurredAt: row.at,
          jobId: row.jobId,
          candidateToken: null,
          deciderToken: null,
          toState: null,
          bad: false,
        });
      }
    }
    for (const row of sources.interested) {
      if (inWindow(row.at)) {
        pending.push({
          kind: "interested",
          occurredAt: row.at,
          jobId: row.jobId,
          candidateToken: row.personToken,
          deciderToken: null,
          toState: null,
          bad: false,
        });
      }
    }
    for (const row of sources.replied) {
      if (inWindow(row.at)) {
        pending.push({
          kind: "replied",
          occurredAt: row.at,
          jobId: row.jobId,
          candidateToken: row.personToken,
          deciderToken: null,
          toState: null,
          bad: false,
        });
      }
    }
    for (const row of sources.applied) {
      if (!row.openedOnlyToBeEnded && inWindow(row.at)) {
        pending.push({
          kind: "applied",
          occurredAt: row.at,
          jobId: row.jobId,
          candidateToken: row.personToken,
          deciderToken: null,
          toState: null,
          bad: false,
        });
      }
    }
    for (const row of sources.interviewConfirmed) {
      if (inWindow(row.at)) {
        pending.push({
          kind: "interview_confirmed",
          occurredAt: row.at,
          jobId: row.jobId,
          candidateToken: row.personToken,
          deciderToken: null,
          toState: null,
          bad: false,
        });
      }
    }
    for (const row of sources.transitions) {
      if (inWindow(row.at) && EVENT_TRANSITION_STATES.has(row.toState)) {
        pending.push({
          kind: "transition",
          occurredAt: row.at,
          jobId: row.jobId,
          candidateToken: row.personToken,
          deciderToken: row.actorToken,
          toState: row.toState as EmployerReportEvent["toState"],
          bad: BAD_TRANSITION_STATES.has(row.toState),
        });
      }
    }

    // ---- one same-organization name lookup; erased ⇒ null ---------------------
    const candidateAndDeciderTokens = [
      ...new Set(
        pending.flatMap((event) =>
          [event.candidateToken, event.deciderToken].filter(
            (token): token is string => token !== null,
          ),
        ),
      ),
    ];
    const personByToken = new Map<string, { id: string; name: string }>();
    if (candidateAndDeciderTokens.length > 0) {
      const nameRows = await tx
        .select({ token: persons.subjectToken, id: persons.id, name: persons.name })
        .from(persons)
        .where(inArray(persons.subjectToken, candidateAndDeciderTokens));
      for (const row of nameRows) personByToken.set(row.token, { id: row.id, name: row.name });
    }
    // The consent fold (ADR-0200): every candidate name in the timeline —
    // and a decider name where the decider IS the candidate (their own
    // withdrawal) — renders the fold's answer; staff deciders are
    // intra-entity and keep theirs.
    const candidateTokens = [
      ...new Set(
        pending.flatMap((event) => (event.candidateToken === null ? [] : [event.candidateToken])),
      ),
    ];
    const identities = await resolveCandidateIdentities(tx, context, candidateTokens);
    const foldedNameOf = (token: string): string | null => {
      const person = personByToken.get(token);
      if (person === undefined) return null;
      return candidateDisplayName(identities.get(token), person.id, person.name);
    };

    const items = pending
      .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())
      .map(({ candidateToken, deciderToken, ...event }) => ({
        ...event,
        candidateName: candidateToken === null ? null : foldedNameOf(candidateToken),
        deciderName:
          deciderToken === null
            ? null
            : deciderToken === candidateToken
              ? foldedNameOf(deciderToken)
              : (personByToken.get(deciderToken)?.name ?? null),
      }));

    return employerReportEventsSchema.parse({
      items: items.slice(0, REPORT_EVENTS_MAX),
      totalCount: items.length,
    });
  });
}

// The period highlight is an excerpt from the flow cohort itself.

export interface EmployerReportHighlightInput extends EmployerReportWindowInput {
  /**
   * Jobs that supplied the displayed Section 3 asks. The first listed job with a cohort pair wins regardless of
   * how far that pair advanced, including negative outcomes, so the anecdote and ask tell one story. V1 passes
   * an empty ask supply; the seam becomes effective when lane C supplies it.
   */
  preferJobIds?: readonly string[];
}

function terminalOutcomes(sources: MovementSources, now: Date) {
  const outcomes = new Map<string, { toState: "declined" | "withdrawn"; occurredAt: Date }>();
  for (const row of sources.transitions) {
    if (
      (row.toState !== "declined" && row.toState !== "withdrawn") ||
      row.at.getTime() > now.getTime()
    )
      continue;
    const key = `${row.personToken}|${row.jobId}`;
    const current = outcomes.get(key);
    if (current === undefined || row.at.getTime() < current.occurredAt.getTime()) {
      outcomes.set(key, { toState: row.toState, occurredAt: row.at });
    }
  }
  return outcomes;
}

/**
 * Pick one W-entry cohort pair from the same definition and movement sources as {@link flowForJobs}; no new
 * table or narrative store is introduced. The excerpt contains the first reach per stage, oldest first, plus a
 * declined or withdrawn terminal outcome when present. A `preferJobIds` pair wins first; otherwise select the
 * furthest-advanced pair and break ties by latest activity, including negative terminal transitions.
 */
export async function highlightForJobs(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: EmployerReportHighlightInput,
): Promise<EmployerReportHighlight | null> {
  const requestedIds = jobIdsInputSchema.parse(input.jobIds);
  const window = reportWindowSchema.parse(input.window);
  const timeZone = timeZoneSchema.parse(input.timeZone);
  const now = input.now ?? new Date();
  const { windowStart } = deriveReportBuckets({ window, now, timeZone });

  return await withTransaction(db, async (tx) => {
    const ids = await visibleJobIds(tx, context, viewer, requestedIds);
    const sources = await movementSources(tx, context, ids);
    const pairs = foldPairReaches(sources, now);

    // ---- terminal excerpts (declined/withdrawn, ≤ now) per pair ----------
    const outcomes = terminalOutcomes(sources, now);

    // ---- cohort (the flow's entry-side cut) + per-pair rollup ------------
    interface Candidate {
      key: string;
      pair: PairFold;
      stageIndex: number;
      lastAt: number;
    }
    const cohort: Candidate[] = [];
    for (const [key, pair] of pairs) {
      const firstAt = firstReachAt(pair);
      if (isNotInCohortWindow(firstAt, windowStart, now)) continue;
      const reachInstants = Object.values(pair.reaches).map((instant) => instant.getTime());
      const outcome = outcomes.get(key);
      cohort.push({
        key,
        pair,
        stageIndex: Math.max(
          ...MEASURABLE_STAGES.flatMap((stage, index) =>
            pair.reaches[stage] === undefined ? [] : [index],
          ),
        ),
        // Latest activity breaks ties; a negative terminal outcome also counts as activity.
        lastAt: Math.max(...reachInstants, outcome?.occurredAt.getTime() ?? 0),
      });
    }
    if (cohort.length === 0) return null;

    // ---- selection: preferred job first, else furthest, then latest -----
    const furthest = (candidates: Candidate[]): Candidate => {
      let best = candidates[0] as Candidate;
      for (const candidate of candidates) {
        if (
          candidate.stageIndex > best.stageIndex ||
          (candidate.stageIndex === best.stageIndex && candidate.lastAt > best.lastAt)
        ) {
          best = candidate;
        }
      }
      return best;
    };
    const preferredJobId = (input.preferJobIds ?? []).find((jobId) =>
      cohort.some((candidate) => candidate.pair.jobId === jobId),
    );
    const selectionCandidates =
      preferredJobId === undefined
        ? cohort
        : cohort.filter((candidate) => candidate.pair.jobId === preferredJobId);
    const chosen = furthest(selectionCandidates);

    // ---- excerpt: first reach per stage, oldest first --------------------
    const entries = MEASURABLE_STAGES.flatMap((stage) => {
      const at = chosen.pair.reaches[stage];
      return at === undefined ? [] : [{ stage, occurredAt: at }];
    }).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());

    // ---- one name lookup; erased ⇒ null ---------------------------------
    const [nameRow] = await tx
      .select({ id: persons.id, name: persons.name })
      .from(persons)
      .where(eq(persons.subjectToken, chosen.pair.personToken))
      .limit(1);
    // The consent fold (ADR-0200): the highlight names the candidate only
    // under an active full grant; the handle otherwise.
    const identity = await resolveCandidateIdentityForOrganization(
      tx,
      context,
      chosen.pair.personToken,
    );

    return employerReportHighlightSchema.parse({
      jobId: chosen.pair.jobId,
      candidateName:
        nameRow === undefined ? null : candidateDisplayName(identity, nameRow.id, nameRow.name),
      entries,
      outcome: outcomes.get(chosen.key) ?? null,
    });
  });
}
