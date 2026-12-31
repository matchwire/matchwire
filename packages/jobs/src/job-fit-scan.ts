import {
  deriveJobCriteria,
  type DeriveJobCriteriaDeps,
  judgeJobFit,
  type JudgeJobFitDeps,
  modelIdFor,
} from "@matchwire/agent";
import {
  type AnyDb,
  ASSESSMENT_RUN_LOCALE,
  getCandidateProfileForOrganization,
  getEffectiveJobBriefRecord,
  getJobBriefCriteria,
  getJobFitReport,
  isJudgeableBrief,
  jobCriteriaInputDigest,
  jobFitInputDigest,
  listActiveCandidacyPairsForOrganization,
  listInterestedPairsForOrganization,
  listJobFitPairsForPerson,
  listRecentMatchExposurePairs,
  llmBudgetDay,
  organizations,
  upsertJobBriefCriteria,
  upsertJobFitReport,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import { recordLaneLatency } from "@matchwire/observability/lane-latency";
import {
  buildProfileMaterials,
  type DisclosureContext,
  FIT_EXPOSURE_SURFACES,
  FIT_EXPOSURE_WINDOW_DAYS,
  foldFitReading,
  JOB_PRIORITY,
  type JobCriterion,
  type SupportedLocale,
} from "@matchwire/schema";
import { asc } from "drizzle-orm";
import { ZodError } from "zod";
import { spendLlmAttempt } from "./llm-spend";

/**
 * Events normally trigger reassessment. This daily job repairs missed events and stale
 * inputs. Include active candidacies, recent exposures and unanswered interests because a
 * person can express interest before anyone sees their profile. Use the current brief
 * version and only materials the organization may see. Record the disclosure stage so a
 * change can invalidate the report. Keep evidence within the employer realm and log no
 * impression for a background read. Rotate each source’s daily window so the limit does
 * not exclude the same pairs indefinitely. Count failed calls as attempts (ADR-0199).
 * Leave a failed report pending so the next visit can retry it.
 */

/** The Graphile task identifier (crontab + task list). */
export const JOB_FIT_SCAN_TASK = "agent:job_fit_scan";

/**
 * Daily at 19:30 UTC = 04:30 JST — deep-night JST (ADR-0198 maintenance class),
 * offset 30 minutes from the assess safety net so the two walks never
 * start together. On success the task shell chains
 * `agent:brief_revision_scan` immediately, preserving the fit→revision order
 * by chain rather than by clock. UTC value, JST intent.
 */
export const JOB_FIT_SCAN_SCHEDULE = "30 19 * * *";
export const JOB_FIT_SCAN_CRON = `${JOB_FIT_SCAN_SCHEDULE} ${JOB_FIT_SCAN_TASK} ?priority=${JOB_PRIORITY.sweep}`;

/**
 * Each source returns at most this many pairs per organization for a daily
 * scan or per requested job for a re-run.
 */
export const FIT_PAIR_SCAN_LIMIT = 500;

// The exposure surfaces and window live in
// `@matchwire/schema`'s queue contract: the db-side rejudge triggers key on
// the same universe definition the scan reads.
export { FIT_EXPOSURE_SURFACES, FIT_EXPOSURE_WINDOW_DAYS };

const DAY_MS = 24 * 60 * 60 * 1000;

/** Injectable seams (defaults are the real ones). */
export interface JobFitScanDeps {
  /** The run's "now" — `generated_at` for every report of this run. */
  now?: () => Date;
  /** The derivation LLM seam's deps (tests inject `extract`). */
  derive?: DeriveJobCriteriaDeps;
  /** The judgment LLM seam's deps (tests inject `extract`). */
  judge?: JudgeJobFitDeps;
}

/** One run's observable outcome (the worker logs it). */
export interface JobFitScanResult {
  /** Organizations visited. */
  organizations: number;
  /** Distinct (person × job) pairs in this run's windows. */
  pairs: number;
  /** Derivation LLM ATTEMPTS (spend), successes included. */
  derivationAttempts: number;
  /** Criteria rows written or rebuilt. */
  derived: number;
  /** Judge LLM ATTEMPTS (spend), successes included. */
  judgeAttempts: number;
  /** Fit reports written or rebuilt. */
  judged: number;
  /** Pairs whose stored digest already matched — zero LLM calls spent. */
  skipped: number;
  /** Pairs whose job has no brief (or an all-empty criteria pair of fields). */
  noBrief: number;
  /** Pairs whose person vanished or whose profile projects no material. */
  unavailable: number;
  /** LLM failure bands (derivation + judgment) — nothing stored, the next visit retries. */
  failed: number;
  /** Model outputs the seatings discarded, summed over the run (count only). */
  dropped: number;
}

interface Pair {
  personId: string;
  jobId: string;
  /**
   * The newest active candidacy's `applied_at` — present on candidacy-sourced
   * pairs only (an exposure-only pair was never applied), and the
   * application→fit-judgement latency anchor (ADR-0199).
   */
  appliedAt?: Date;
}

/**
 * The legs in the caller's order, one pair once — the FIRST occurrence wins,
 * so the leg that carries `appliedAt` (candidacies) goes first wherever a
 * pair can sit on two legs. A candidacy pair is mutual, so it never sits on
 * the interest leg (no company `offered` there); an exposure pair and an
 * interest pair can be one pair, and either order judges it once.
 */
function dedupePairs(...legs: readonly (readonly Pair[])[]): Pair[] {
  const seen = new Set<string>();
  const out: Pair[] = [];
  for (const pair of legs.flat()) {
    const key = `${pair.personId} ${pair.jobId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pair);
  }
  return out;
}

/**
 * Ensure the (job, current brief version) criteria row stands on the CURRENT
 * EFFECTIVE brief text — the composed document (pinned org defaults +
 * overrides + authored): derivation and the digest read what the
 * organization actually decided for this job, and a job whose authored
 * meet/decline are empty still judges when inherited rows compose into them
 * (`no_brief` is an EFFECTIVE fact; a job with no brief row at all stays
 * skipped). Returns the criteria to judge against WITH
 * the brief version they were derived from (the stored report pins exactly
 * this pair — never a version re-read later in the run), `"no_brief"` when
 * there is nothing to derive from, `"failed"` on the LLM failure band.
 */
async function ensureCriteria(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
  args: {
    locale: SupportedLocale;
    now: Date;
    result: JobFitScanResult;
    deps: JobFitScanDeps;
  },
): Promise<{ criteria: JobCriterion[]; briefVersion: number } | "no_brief" | "failed"> {
  const record = await getEffectiveJobBriefRecord(db, context, jobId);
  // `no_brief` is the one predicate the company's interest hold reads too.
  if (!isJudgeableBrief(record)) return "no_brief";
  const expectedDigest = jobCriteriaInputDigest(record.effective, args.locale);
  const stored = await getJobBriefCriteria(db, context, { jobId, briefVersion: record.version });
  if (stored !== null && stored.inputDigest === expectedDigest) {
    return { criteria: stored.payload.criteria, briefVersion: record.version };
  }
  args.result.derivationAttempts += 1;
  const derived = await spendLlmAttempt(db, { lane: "criteria_derivation", now: args.now }, () =>
    deriveJobCriteria(
      {
        meetCriteria: record.effective.meetCriteria,
        declineCriteria: record.effective.declineCriteria,
        locale: args.locale,
      },
      { telemetry: telemetrySettings("derive-job-criteria"), ...args.deps.derive },
    ),
  );
  if (derived === null) return "failed";
  await upsertJobBriefCriteria(db, context, {
    jobId,
    briefVersion: record.version,
    payload: { criteria: derived.criteria },
    inputDigest: expectedDigest,
    modelId: modelIdFor("fast"),
  });
  args.result.derived += 1;
  args.result.dropped += derived.dropped;
  return { criteria: derived.criteria, briefVersion: record.version };
}

function groupPairsByJob(pairs: Pair[]) {
  const byJob = new Map<string, Pair[]>();
  for (const pair of pairs) {
    const group = byJob.get(pair.jobId);
    if (group === undefined) byJob.set(pair.jobId, [pair]);
    else group.push(pair);
  }
  return byJob;
}

/**
 * The daily run. Organization-driven (the pairs are an employer-realm
 * fact); within one organization, jobs are visited grouped so a stale
 * criteria derivation is attempted once per job, not once per pair.
 */
export async function runJobFitScan(
  db: AnyDb,
  deps: JobFitScanDeps = {},
): Promise<JobFitScanResult> {
  const now = deps.now?.() ?? new Date();
  const locale = ASSESSMENT_RUN_LOCALE;
  const result: JobFitScanResult = {
    organizations: 0,
    pairs: 0,
    derivationAttempts: 0,
    derived: 0,
    judgeAttempts: 0,
    judged: 0,
    skipped: 0,
    noBrief: 0,
    unavailable: 0,
    failed: 0,
    dropped: 0,
  };
  const orgs = await db
    .select({ id: organizations.id })
    .from(organizations)
    .orderBy(asc(organizations.createdAt), asc(organizations.id));

  const since = new Date(now.getTime() - FIT_EXPOSURE_WINDOW_DAYS * DAY_MS);

  // Consecutive budget days visit consecutive windows of each stable source.
  const day = Date.parse(llmBudgetDay(now)) / DAY_MS;
  const window = { limit: FIT_PAIR_SCAN_LIMIT, dailyOffset: day * FIT_PAIR_SCAN_LIMIT };

  for (const org of orgs) {
    result.organizations += 1;
    const context: DisclosureContext = { organizationId: org.id };
    const candidacyPairs = await listActiveCandidacyPairsForOrganization(db, context, window);
    const exposurePairs = await listRecentMatchExposurePairs(db, context, {
      ...window,
      surfaces: FIT_EXPOSURE_SURFACES,
      since,
    });
    const interestPairs = await listInterestedPairsForOrganization(db, context, { ...window, now });
    const pairs = dedupePairs(candidacyPairs, exposurePairs, interestPairs);
    result.pairs += pairs.length;
    if (pairs.length === 0) continue;

    const byJob = groupPairsByJob(pairs);

    for (const [jobId, jobPairs] of byJob) {
      await scanJob(db, context, jobId, jobPairs, { locale, now, result, deps });
    }
  }
  return result;
}

/**
 * Judge ONE job's pairs against its ensured criteria — the shared inner body
 * of the daily walk and the single-job re-judgment.
 */
async function scanJob(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
  jobPairs: readonly Pair[],
  args: {
    locale: SupportedLocale;
    now: Date;
    result: JobFitScanResult;
    deps: JobFitScanDeps;
  },
): Promise<void> {
  const { locale, now, result, deps } = args;
  const ensured = await ensureCriteria(db, context, jobId, { locale, now, result, deps });
  if (ensured === "no_brief") {
    result.noBrief += jobPairs.length;
    return;
  }
  if (ensured === "failed") {
    result.failed += 1;
    return;
  }
  const { criteria, briefVersion } = ensured;

  for (const pair of jobPairs) {
    // Use only the profile disclosed to this organization. An anonymous profile has no
    // basics. Treat a malformed row as missing material so the rest of the scan can
    // continue (ADR-0200).
    const record = await readProfileForOrganization(db, context, pair.personId);
    if (record === null) {
      result.unavailable += 1;
      continue;
    }
    const materials = buildProfileMaterials(record.resume, locale);
    if (materials.length === 0) {
      result.unavailable += 1;
      continue;
    }
    // The choke reports 0 when no version row exists; the stored pin says null.
    const profileVersion = record.version === 0 ? null : record.version;
    const disclosureLevel = record.level;

    const inputDigest = jobFitInputDigest(
      criteria,
      materials,
      { briefVersion, profileVersion, disclosureLevel },
      locale,
    );
    const existing = await getJobFitReport(db, context, {
      jobId,
      personId: pair.personId,
    });
    if (existing !== null && existing.inputDigest === inputDigest) {
      result.skipped += 1;
      continue;
    }

    result.judgeAttempts += 1;
    const seated = await spendLlmAttempt(db, { lane: "fit_judgement", now }, () =>
      judgeJobFit(
        { criteria, materials, locale },
        { telemetry: telemetrySettings("judge-job-fit"), ...deps.judge },
      ),
    );
    if (seated === null) {
      result.failed += 1;
      continue;
    }
    const reading = foldFitReading(seated.judgments);
    if (reading === null) {
      // Unreachable while criteria ≥ 1 (seating fills every criterion),
      // kept as a guard: a report without judgments is never stored.
      result.failed += 1;
      continue;
    }
    await upsertJobFitReport(db, context, {
      jobId,
      personId: pair.personId,
      payload: {
        briefVersion,
        profileVersion,
        disclosureLevel,
        judgments: seated.judgments,
        reading,
      },
      inputDigest,
      modelId: modelIdFor("fast"),
      generatedAt: now,
    });
    result.judged += 1;
    result.dropped += seated.dropped;
    // The application→fit-judgement latency (ADR-0199): the pair's FIRST
    // report only (`existing === null` — a digest-drift re-judgement is
    // triggered by edits, not by the application), and only for a pair the
    // candidacy window sourced (`appliedAt` present — exposure is not an
    // application). Sitting on this shared body, the event path, the daily
    // floor, and the single-job re-run all record identically — a delay the
    // floor catches is a delay observed.
    if (existing === null && pair.appliedAt !== undefined) {
      recordLaneLatency("application_to_fit_judgement", {
        eventAt: pair.appliedAt,
        outcomeAt: now,
      });
    }
  }
}

/** The fold read, with a malformed stored document folded into "no material" (see the call site). */
async function readProfileForOrganization(
  db: AnyDb,
  context: DisclosureContext,
  personId: string,
): Promise<Awaited<ReturnType<typeof getCandidateProfileForOrganization>>> {
  try {
    return await getCandidateProfileForOrganization(db, context, personId);
  } catch (error) {
    if (error instanceof ZodError) return null;
    throw error;
  }
}

/**
 * A brief change or a new pair can trigger a re-run for one job.
 * Apply the daily eligibility rules within this job so pairs from other
 * jobs cannot use up its allowance. Unchanged digests spend nothing.
 */
export async function runJobFitScanForJob(
  db: AnyDb,
  payload: { organizationId: string; jobId: string },
  deps: JobFitScanDeps = {},
): Promise<JobFitScanResult> {
  const now = deps.now?.() ?? new Date();
  const locale = ASSESSMENT_RUN_LOCALE;
  const result: JobFitScanResult = {
    organizations: 1,
    pairs: 0,
    derivationAttempts: 0,
    derived: 0,
    judgeAttempts: 0,
    judged: 0,
    skipped: 0,
    noBrief: 0,
    unavailable: 0,
    failed: 0,
    dropped: 0,
  };
  const context: DisclosureContext = { organizationId: payload.organizationId };
  const since = new Date(now.getTime() - FIT_EXPOSURE_WINDOW_DAYS * DAY_MS);
  const scope = { jobId: payload.jobId, limit: FIT_PAIR_SCAN_LIMIT };
  const candidacyPairs = await listActiveCandidacyPairsForOrganization(db, context, scope);
  const exposurePairs = await listRecentMatchExposurePairs(db, context, {
    ...scope,
    surfaces: FIT_EXPOSURE_SURFACES,
    since,
  });
  const interestPairs = await listInterestedPairsForOrganization(db, context, { ...scope, now });
  // The interest leg FIRST here: this run is what a
  // candidate's `interested` enqueued, and the company's faces hold that
  // interest until its report row exists — so the pair it was enqueued for
  // is not made to wait behind the job's other pairs (a brief revision that
  // aged every pair's digest, say). A candidacy pair is mutual and never on
  // the interest leg, so `appliedAt` is unaffected; a pair on both the
  // interest and the exposure legs is judged once either way, and an
  // unchanged digest still costs nothing whatever the order.
  const pairs = dedupePairs(interestPairs, candidacyPairs, exposurePairs);
  result.pairs = pairs.length;
  if (pairs.length === 0) return result;
  await scanJob(db, context, payload.jobId, pairs, { locale, now, result, deps });
  return result;
}

/**
 * Reassess only this person's pairs under the daily scan's disclosure rules. Start
 * with active candidacies and company proposals, then the person's interests, then
 * the remaining pairs. Within each group use the person's ranking. The daily scan
 * retries failed assessments (ADR-0235 §6).
 */
export async function runJobFitScanForPerson(
  db: AnyDb,
  payload: { personId: string },
  deps: JobFitScanDeps = {},
): Promise<JobFitScanResult> {
  const now = deps.now?.() ?? new Date();
  const locale = ASSESSMENT_RUN_LOCALE;
  const result: JobFitScanResult = {
    organizations: 0,
    pairs: 0,
    derivationAttempts: 0,
    derived: 0,
    judgeAttempts: 0,
    judged: 0,
    skipped: 0,
    noBrief: 0,
    unavailable: 0,
    failed: 0,
    dropped: 0,
  };
  const pairs = await listJobFitPairsForPerson(db, { personId: payload.personId, now });
  result.pairs = pairs.length;
  result.organizations = new Set(pairs.map((pair) => pair.organizationId)).size;
  for (const pair of pairs) {
    await scanJob(
      db,
      { organizationId: pair.organizationId },
      pair.jobId,
      [
        {
          personId: payload.personId,
          jobId: pair.jobId,
          ...(pair.appliedAt === undefined ? {} : { appliedAt: pair.appliedAt }),
        },
      ],
      { locale, now, result, deps },
    );
  }
  return result;
}

export async function runJobFitScanTask(db: AnyDb): Promise<JobFitScanResult> {
  return await runJobFitScan(db);
}
