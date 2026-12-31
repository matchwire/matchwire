import {
  CANDIDATE_OR_ENGINE_VIEWER,
  type AnyDb,
  ASSESSMENT_RUN_LOCALE,
  assessmentInputDigest,
  getCandidateJobAssessment,
  getJobPosting,
  listFactSourceAssessmentPairsForPerson,
  listFrameMatchedJobIdsForPerson,
  listPrivateConditionRows,
  organizations,
  personHasCandidateJobAssessment,
  persons,
  privateConditionsDigest,
  upsertCandidateJobAssessment,
} from "@matchwire/db";
import { recordLaneLatency } from "@matchwire/observability/lane-latency";
import {
  type CandidateAgentJobLens,
  type CandidateProfile,
  type DisclosureContext,
  assessJobAgainstFrame,
  buildAssessmentMaterials,
  deriveCandidateAgentRunState,
  detectUnansweredRequirements,
  frameFromProfile,
  candidateProfileMatchReadiness,
  JOB_PRIORITY,
  jobAcceptsSideWork,
} from "@matchwire/schema";
import { asc, gt } from "drizzle-orm";

/**
 * Assess each person and job from the posting, profile and preferences only. Chat facts
 * and reply drafts belong to the conversation. The scan must remain independent of this
 * module. This task records gaps and unanswered facts without calling a model,
 * sending messages, executing delegations or recording impressions. Bound work per person
 * so every candidate gets a turn (ADR-0199).
 */

/** The Graphile task identifier (crontab + task list). */
export const CANDIDATE_AGENT_ASSESS_TASK = "agent:candidate_assess";

/**
 * Daily at 19:00 UTC = 04:00 JST — the SAFETY NET, not the main path: the scan
 * shell chains this task on completion, so a normal night runs it right after
 * the 01:00 JST scan. This cron row only catches a night whose chain was lost
 * (worker restart between the two), reading leftovers through the digest
 * short-circuit. Deep-night JST per ADR-0198's maintenance class; UTC value, JST
 * intent.
 */
export const CANDIDATE_AGENT_ASSESS_SCHEDULE = "0 19 * * *";
export const CANDIDATE_AGENT_ASSESS_CRON = `${CANDIDATE_AGENT_ASSESS_SCHEDULE} ${CANDIDATE_AGENT_ASSESS_TASK} ?priority=${JOB_PRIORITY.sweep}`;

/** Persons per keyset page of the walk (the scan's page size). */
export const ASSESS_PAGE_LIMIT = 100;

/**
 * Hard ceiling on the rows written for ONE person in one run. Profile suggestions read only the newest rows,
 * so a wider stride would change which suggestions appear.
 */
export const MAX_ASSESSMENTS_PER_PERSON_PER_RUN = 10;

/**
 * How far into ONE person's `frame_matched` supply the run reads, per organization.
 *
 * Deliberately far ABOVE {@link MAX_ASSESSMENTS_PER_PERSON_PER_RUN}, and that gap is load-bearing: a pair the
 * digest short-circuits writes nothing but DOES occupy a slot of this window. Were the window the ceiling,
 * a person with more supply than the ceiling would have the same oldest N read every night forever and their
 * tail would never be assessed at all. Reading wide and assessing narrow is what makes "the rest waits for
 * tomorrow" true instead of "the rest waits forever". Mirrors slice ①'s per-person posting ceiling.
 */
export const ASSESS_SUPPLY_SCAN_LIMIT = 500;

/** Injectable seams (defaults are the real ones). */
export interface CandidateAgentAssessDeps {
  /** The run's "now" — the `generated_at` of every row this run writes. */
  now?: () => Date;
}

/** One run's observable outcome (the worker logs it; Sentry Cron sees only success/failure). */
export interface CandidateAgentAssessResult {
  /** Persons walked, running or not. */
  scanned: number;
  /** Persons the state rule called running. */
  running: number;
  /**
   * Pairs whose digest matched, and, for a side-job-only person, pairs whose
   * job does not say that it accepts side work — their rows stay untouched.
   */
  skipped: number;
  /** Pairs whose posting vanished or was unpublished between the scan and the run — not a short-circuit. */
  unavailable: number;
  /** Rows written or rebuilt this run. */
  assessed: number;
}

/**
 * Assess ONE pair, or skip it. `"skipped"` when the digest matched, or when the person is side-job-only and
 * the job does not say that it accepts side work: the row stays untouched.
 */
async function assessPair(
  db: AnyDb,
  context: DisclosureContext,
  args: {
    personId: string;
    jobId: string;
    profile: CandidateProfile;
    /** The rows+rules digest component — a conditions edit or switch flip re-runs the pair. */
    conditionsDigest: string;
    lens: CandidateAgentJobLens;
    now: Date;
  },
): Promise<"assessed" | "skipped" | "unavailable"> {
  const record = await getJobPosting(db, context, CANDIDATE_OR_ENGINE_VIEWER, args.jobId);
  // The posting can vanish between the scan and the run; a gone posting is simply not assessed. Reported
  // apart from the digest short-circuit — conflating them would make the one observable number lie about how
  // much the short-circuit is actually saving.
  if (record === null || record.publishedAt === null) return "unavailable";
  const posting = record.posting;
  // The append-only ledger can still carry full-lens leftovers from before
  // the person turned side-job-only — drop them before anything is written.
  if (args.lens === "side_job_only" && !jobAcceptsSideWork(posting)) return "skipped";
  const frame = frameFromProfile(args.profile);
  const verdicts = assessJobAgainstFrame(posting, frame);

  // The materials are the posting, the profile and the frame — nothing a company wrote in a chat.
  const { materials, gaps } = buildAssessmentMaterials({
    posting,
    profile: args.profile,
    frame,
    locale: ASSESSMENT_RUN_LOCALE,
  });
  // The requirement arm: deterministic, and part of the digest — answering a
  // requirement or editing the posting's axes re-runs the pair and the record follows. It is the ONLY
  // unanswered record this run writes.
  const unanswered = detectUnansweredRequirements(posting, args.profile);
  const inputDigest = assessmentInputDigest(
    materials,
    gaps,
    ASSESSMENT_RUN_LOCALE,
    verdicts,
    unanswered,
    args.conditionsDigest,
  );

  const existing = await getCandidateJobAssessment(db, {
    personId: args.personId,
    jobId: args.jobId,
  });
  // THE short-circuit: same materials and same verdicts ⇒ same row, and `generated_at` stays put. The
  // conditions component rides the one digest: an edited row or a flipped switch re-runs the pair,
  // because the rules now steer the apply decision itself.
  if (existing?.inputDigest === inputDigest) {
    return "skipped";
  }

  await upsertCandidateJobAssessment(db, context, {
    personId: args.personId,
    jobId: args.jobId,
    payload: { gaps, unanswered },
    inputDigest,
    generatedAt: args.now,
  });
  return "assessed";
}

/** One walked person's page row — the projection the assess body reads. */
export interface AssessPersonRow {
  id: string;
  resume: unknown;
  onboardedAt: Date | null;
}

/** ONE person's assess outcome — the walk folds these; the person cycle returns it directly. */
export interface AssessPersonOutcome {
  /** Whether the state rule called the person running. */
  running: boolean;
  /**
   * Pairs whose digest matched, and, for a side-job-only person, pairs whose
   * job does not say that it accepts side work — their rows stay untouched.
   */
  skipped: number;
  /** Pairs whose posting vanished or was unpublished between the scan and the run. */
  unavailable: number;
  /** Rows written or rebuilt this pass. */
  assessed: number;
}

/**
 * ONE person's assessment body — the daily walk and the event-driven person
 * cycle call this SAME function, so the state rule, the digest
 * short-circuit, and every ceiling can never drift between the two cadences.
 * Dormant ⇒ NOT ONE ROW anywhere.
 */
export async function assessCandidateAgentPerson(
  db: AnyDb,
  args: {
    person: AssessPersonRow;
    orgs: readonly { id: string }[];
    /** The `generated_at` of every row this pass writes. */
    now: Date;
  },
): Promise<AssessPersonOutcome> {
  const outcome: AssessPersonOutcome = {
    running: false,
    skipped: 0,
    unavailable: 0,
    assessed: 0,
  };
  const profile = args.person.resume as CandidateProfile & { mobility?: string };
  const state = deriveCandidateAgentRunState({
    mobility: profile?.mobility,
    sideJobDesire: profile?.sideJobDesire,
    onboardedAt: args.person.onboardedAt,
    hasProfileMaterial: candidateProfileMatchReadiness(profile).ready,
    hasDesiredLocations: (profile?.desiredLocations?.length ?? 0) > 0,
  });
  if (!state.running) return outcome;
  outcome.running = true;

  // The onboarding→first-assessment latency's "first ever" predicate
  // (ADR-0199), read ONCE per running onboarded person BEFORE anything is
  // written — the upsert cannot distinguish insert from update, and a check
  // after the write would see its own row. A dormant person never reaches
  // here (zero reads, zero writes, unchanged), and a person without
  // `onboardedAt` has no event instant to measure from.
  const awaitingFirstAssessment =
    args.person.onboardedAt !== null &&
    !(await personHasCandidateJobAssessment(db, args.person.id));

  const conditionsDigest = privateConditionsDigest(
    await listPrivateConditionRows(db, args.person.id),
  );
  let assessedForPerson = 0;

  /** Pairs this pass already visited — the oldest-first walk below never re-visits a fact-source pair. */
  const visited = new Set<string>();
  const pairKey = (organizationId: string, jobId: string): string => `${organizationId}:${jobId}`;

  /** Visit ONE pair under the pass's shared ceiling; `false` once the stride is spent. */
  const visitPair = async (organizationId: string, jobId: string): Promise<boolean> => {
    if (assessedForPerson >= MAX_ASSESSMENTS_PER_PERSON_PER_RUN) return false;
    const key = pairKey(organizationId, jobId);
    if (visited.has(key)) return true;
    visited.add(key);
    const pairOutcome = await assessPair(
      db,
      { organizationId },
      {
        personId: args.person.id,
        jobId,
        profile,
        conditionsDigest,
        lens: state.lens,
        now: args.now,
      },
    );
    outcome[pairOutcome] += 1;
    if (pairOutcome !== "assessed") return true;
    assessedForPerson += 1;
    // The FIRST assessment row this person ever received (ADR-0199):
    // record once per pass — later pairs of the same run are not "the
    // first assessment arriving". Sitting on this shared body, the person
    // cycle and the nightly walk record identically. A concurrent pass
    // between the read above and this write can double-record in theory;
    // the row itself stays unique (upsert), and the rare duplicate
    // observation is accepted — recording has no side effects.
    if (awaitingFirstAssessment && outcome.assessed === 1 && args.person.onboardedAt !== null) {
      recordLaneLatency("onboarding_to_first_assessment", {
        eventAt: args.person.onboardedAt,
        outcomeAt: args.now,
      });
    }
    return true;
  };

  // FIRST the pairs a "fill in your profile" suggestion can come from: the posting that asked
  // for a fact is re-read in the first pass after the person wrote it, instead of whenever the oldest-first
  // stride below reaches it. Same `assessPair`, same ceiling — an unchanged digest still skips for free,
  // and a re-read row drops its settled records, so the pair leaves this set by itself. Limited to the
  // organizations the caller walks, so the pass never writes under an organization it was not handed.
  const walkedOrgIds = new Set(args.orgs.map((org) => org.id));
  const factSourcePairs = (
    await listFactSourceAssessmentPairsForPerson(db, {
      personId: args.person.id,
      limit: ASSESS_SUPPLY_SCAN_LIMIT,
    })
  ).filter((pair) => walkedOrgIds.has(pair.organizationId));
  for (const pair of factSourcePairs) {
    if (!(await visitPair(pair.organizationId, pair.jobId))) break;
  }

  // THEN the standing order: organizations as handed, each one's `frame_matched` supply oldest fact first.
  for (const org of args.orgs) {
    if (assessedForPerson >= MAX_ASSESSMENTS_PER_PERSON_PER_RUN) break;
    const jobIds = await listFrameMatchedJobIdsForPerson(
      db,
      { organizationId: org.id },
      { personId: args.person.id, limit: ASSESS_SUPPLY_SCAN_LIMIT },
    );
    if (jobIds.length === 0) continue;
    for (const jobId of jobIds) {
      if (!(await visitPair(org.id, jobId))) break;
    }
  }
  return outcome;
}

function foldPersonOutcome(outcome: AssessPersonOutcome, result: CandidateAgentAssessResult) {
  if (outcome.running) result.running += 1;
  result.skipped += outcome.skipped;
  result.unavailable += outcome.unavailable;
  result.assessed += outcome.assessed;
}

/**
 * Run one candidate-agent assessment pass.
 *
 * The walk mirrors the scan's: organizations read once, persons keyset-walked on the immutable `persons.id`,
 * and the dormant skipped before anything is written. Where it differs is the SUPPLY — instead of re-deriving the
 * frame population, it reads slice ①'s `frame_matched` ledger oldest fact first, so a person whose supply
 * exceeds one run's per-person stride makes progress on the pairs that have waited longest.
 */
export async function runCandidateAgentAssess(
  db: AnyDb,
  deps: CandidateAgentAssessDeps = {},
): Promise<CandidateAgentAssessResult> {
  const now = deps.now?.() ?? new Date();
  const result: CandidateAgentAssessResult = {
    scanned: 0,
    running: 0,
    skipped: 0,
    unavailable: 0,
    assessed: 0,
  };
  const orgs = await db
    .select({ id: organizations.id })
    .from(organizations)
    .orderBy(asc(organizations.createdAt), asc(organizations.id));
  if (orgs.length === 0) return result;

  let after: string | undefined;
  for (;;) {
    const page = await db
      .select({ id: persons.id, resume: persons.resume, onboardedAt: persons.onboardedAt })
      .from(persons)
      .where(after === undefined ? undefined : gt(persons.id, after))
      .orderBy(asc(persons.id))
      .limit(ASSESS_PAGE_LIMIT);
    if (page.length === 0) break;

    for (const person of page) {
      result.scanned += 1;
      const outcome = await assessCandidateAgentPerson(db, { person, orgs, now });
      foldPersonOutcome(outcome, result);
    }

    if (page.length < ASSESS_PAGE_LIMIT) break;
    after = page[page.length - 1]?.id;
  }
  return result;
}

export async function runCandidateAgentAssessTask(db: AnyDb): Promise<CandidateAgentAssessResult> {
  return await runCandidateAgentAssess(db);
}
