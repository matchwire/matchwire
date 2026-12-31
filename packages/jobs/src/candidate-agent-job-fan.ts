import {
  type AnyDb,
  type CandidateAgentJobFanResult,
  runCandidateAgentJobFan,
} from "@matchwire/db";
import type { JobFanPayload } from "@matchwire/schema";
import { isNewMatchingPaused, jobsNotAccepting } from "./matching-pause";

/**
 * The candidate agent's publication fan-out: the fan core lives in
 * `@matchwire/db` (`candidate-agent-job-fan.ts`) next to the frame predicates
 * and the scan body it must agree with; this module only wires the REAL pause
 * reads into the core's injected seams (the daily scan wrapper's split).
 * Event-driven ONLY — `agent:job_fan` never appears in `WORKER_CRONTAB`; the
 * enqueue rides `publishJobPosting`'s fresh-publish transaction.
 */
export async function runCandidateAgentJobFanTask(
  db: AnyDb,
  payload: JobFanPayload,
): Promise<CandidateAgentJobFanResult> {
  return await runCandidateAgentJobFan(db, payload, {
    isOrganizationExcluded: isNewMatchingPaused,
    // The one question for this one job (ADR-0133), injected so the fan core
    // stays edition-free — a job the module refuses fans nothing.
    excludedJobIds: jobsNotAccepting,
  });
}
