import {
  type CandidateProfile,
  deriveCandidateAgentRunState,
  frameFromProfile,
  candidateProfileMatchReadiness,
  jobAcceptsSideWork,
  type JobPosting,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
} from "@matchwire/schema";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { recordAgentActivityEventsIfNew } from "./agent-activity";
import { SCAN_PAGE_LIMIT } from "./candidate-agent-scan";
import { isPublishedJobInFrame } from "./job-frame";
import { jobRecruitingSql } from "./job-recruitment";
import { enabledConditionRules } from "./private-conditions";
import { enqueueJobInTx } from "./queue";
import { jobs, persons } from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * ONE job's publication fan-out: the `agent:job_fan` task body,
 * enqueued by `publishJobPosting` in the SAME transaction as a fresh publish.
 * It walks the whole person population, records the exploration ledger rows
 * (LLM-free — `considered`, plus `frame_matched` when the posting sits inside
 * the person's own frame) for EVERY running person the posting's side-job
 * lens admits, and enqueues `agent:person_cycle` for the frame-matched HEAD
 * of the walk, so a matching person's reaction starts minutes after the
 * publish instead of waiting for the nightly walk.
 *
 * The reused judgements are the daily scan's, never re-implemented: the run
 * state is the shared `deriveCandidateAgentRunState`, the frame is
 * `frameFromProfile(...)` with `enabledConditionRules(...)` beside it (each
 * relaxation applies inside its scope, ADR-0167), frame membership is
 * `isPublishedJobInFrame` (the SAME `framePredicates` composition, narrowed to
 * this one posting), and
 * the ledger writer is `recordAgentActivityEventsIfNew` (ADR-0101 choke,
 * UNIQUE-deduped). Deliberately NOT here, exactly like the scan: no LLM, no
 * impression (ADR-0072 — a background walk shows nothing), no notification.
 *
 * Idempotent against itself and the walks: the ledger's UNIQUE anchor absorbs
 * a re-fired fan's rows, and the per-person cycle `job_key` folds pending
 * cycles, so at-least-once delivery never doubles a row or a cycle.
 */

/**
 * Ceiling on `agent:person_cycle` enqueues per fan, taken in walk order
 * (`persons.id` ascending — deterministic, stateless). A reaction-class
 * bound (ADR-0198): one publish wakes at most this many people at once,
 * each cycle costing at most the per-person assess ceiling of 10. Past the
 * ceiling the ledger rows still land; the daily walk's assess stage is the
 * floor that picks the pairs up.
 */
export const MAX_CYCLES_PER_JOB_FAN = 20;

/** Injectable seams (defaults are the real ones — the scan deps' shape plus the test ceiling). */
export interface CandidateAgentJobFanDeps {
  /** The fan's "now" — the `occurred_at` every ledger row of this run carries. */
  now?: () => Date;
  /** The caller-injected matching-pause read (this module stays billing-free). */
  isOrganizationExcluded?: (organizationId: string) => Promise<boolean>;
  /** The edition's one question for a list of jobs (the scan deps' seam) — asked once per run, with this one job. */
  excludedJobIds?: (
    organizationId: string,
    jobIds: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  /** Cycle-enqueue ceiling override (tests); production runs {@link MAX_CYCLES_PER_JOB_FAN}. */
  maxCycles?: number;
}

/** One fan's observable outcome — the worker logs it in one line (R8). */
export interface CandidateAgentJobFanResult {
  /** Non-null = the structural skip that ended the run with zero writes. */
  skipped: "missing" | "unpublished" | "not_recruiting" | "org_paused" | "job_paused" | null;
  /** Persons walked, running or not. */
  scanned: number;
  /** Persons the state rule called running (the side-job lens applied). */
  running: number;
  /** Running persons whose frame contains this posting. */
  matched: number;
  /** Ledger rows this run newly appended (dedupe-suppressed replays excluded). */
  inserted: number;
  /** `agent:person_cycle` enqueues this run issued (≤ the ceiling). */
  cyclesEnqueued: number;
}

const skippedResult = (
  skipped: Exclude<CandidateAgentJobFanResult["skipped"], null>,
): CandidateAgentJobFanResult => ({
  skipped,
  scanned: 0,
  running: 0,
  matched: 0,
  inserted: 0,
  cyclesEnqueued: 0,
});

/**
 * Run one job's publication fan-out. Re-reads every premise at run time
 * (R3): a vanished row, an unpublished posting, a job that stopped recruiting, a
 * paused organization, or a paused job ends the run as a structural skip — not one row written, no
 * retry spent. Each admitted person's ledger write and cycle enqueue ride ONE
 * transaction (R7), so a mid-walk failure leaves whole persons, never halves.
 */
export async function runCandidateAgentJobFan(
  db: AnyDb,
  input: { organizationId: string; jobId: string },
  deps: CandidateAgentJobFanDeps = {},
): Promise<CandidateAgentJobFanResult> {
  const now = deps.now?.() ?? new Date();
  const maxCycles = deps.maxCycles ?? MAX_CYCLES_PER_JOB_FAN;
  const context = { organizationId: input.organizationId };

  const [job] = await db
    .select({
      posting: jobs.posting,
      publishedAt: jobs.publishedAt,
      recruiting: sql<boolean>`${jobRecruitingSql()}`,
    })
    .from(jobs)
    .where(and(eq(jobs.id, input.jobId), eq(jobs.organizationId, input.organizationId)))
    .limit(1);
  if (job === undefined) return skippedResult("missing");
  if (job.publishedAt === null) return skippedResult("unpublished");
  if (!job.recruiting) return skippedResult("not_recruiting");
  if (
    deps.isOrganizationExcluded !== undefined &&
    (await deps.isOrganizationExcluded(input.organizationId))
  ) {
    return skippedResult("org_paused");
  }
  if (
    deps.excludedJobIds !== undefined &&
    (await deps.excludedJobIds(input.organizationId, [input.jobId])).has(input.jobId)
  ) {
    return skippedResult("job_paused");
  }
  // A fact of the posting, so the side-job lens is judged ONCE for the whole
  // fan (the scan judges it per read for the same reason in reverse).
  const acceptsSideWork = jobAcceptsSideWork(job.posting as JobPosting);

  const result: CandidateAgentJobFanResult = {
    skipped: null,
    scanned: 0,
    running: 0,
    matched: 0,
    inserted: 0,
    cyclesEnqueued: 0,
  };
  // The scan's keyset walk on immutable `persons.id`: a profile edited
  // mid-run can neither be visited twice nor skipped.
  let after: string | undefined;
  for (;;) {
    const page = await db
      .select({ id: persons.id, resume: persons.resume, onboardedAt: persons.onboardedAt })
      .from(persons)
      .where(after === undefined ? undefined : gt(persons.id, after))
      .orderBy(asc(persons.id))
      .limit(SCAN_PAGE_LIMIT);
    if (page.length === 0) break;

    for (const person of page) {
      result.scanned += 1;
      const profile = person.resume as CandidateProfile & { mobility?: string };
      const state = deriveCandidateAgentRunState({
        mobility: profile?.mobility,
        sideJobDesire: profile?.sideJobDesire,
        onboardedAt: person.onboardedAt,
        hasProfileMaterial: candidateProfileMatchReadiness(profile).ready,
        hasDesiredLocations: (profile?.desiredLocations?.length ?? 0) > 0,
      });
      if (!state.running) continue;
      // Under the side-job lens BOTH funnel stages narrow (the scan's rule):
      // a posting the person could not take was never "considered" either.
      if (state.lens === "side_job_only" && !acceptsSideWork) continue;
      result.running += 1;

      const matched = await isPublishedJobInFrame(db, {
        jobId: input.jobId,
        frame: frameFromProfile(profile),
        relaxRules: await enabledConditionRules(db, person.id),
      });
      if (matched) result.matched += 1;
      const enqueueCycle = matched && result.cyclesEnqueued < maxCycles;
      const written = await withTransaction(db, async (tx) => {
        const { inserted } = await recordAgentActivityEventsIfNew(tx, context, [
          {
            personId: person.id,
            kind: "considered" as const,
            jobId: input.jobId,
            occurredAt: now,
            provenance: "inferred" as const,
          },
          ...(matched
            ? [
                {
                  personId: person.id,
                  kind: "frame_matched" as const,
                  jobId: input.jobId,
                  occurredAt: now,
                  provenance: "inferred" as const,
                },
              ]
            : []),
        ]);
        if (enqueueCycle) {
          await enqueueJobInTx(
            tx,
            PERSON_CYCLE_TASK,
            { personId: person.id },
            {
              jobKey: personCycleJobKey(person.id),
            },
          );
        }
        return inserted;
      });
      result.inserted += written;
      if (enqueueCycle) result.cyclesEnqueued += 1;
    }

    if (page.length < SCAN_PAGE_LIMIT) break;
    after = page[page.length - 1]?.id;
  }
  return result;
}
