import { type AnyDb, type CandidateAgentScanResult, runCandidateAgentScan } from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";
import { isNewMatchingPaused, jobsNotAccepting } from "./matching-pause";

/**
 * The candidate agent's daily supply scan: the scan core lives in
 * `@matchwire/db` (`candidate-agent-scan.ts`) next to the frame predicates it
 * must agree with; this module only names the task and its cadence for the
 * Graphile crontab (the `interview-reminder-notifications` / `org-signup-purge`
 * split).
 *
 * Stateless and idempotent — the ledger's UNIQUE dedupe anchor absorbs
 * overlapping fires, so the payload is ignored (crontab sends `{}`).
 */

/** The Graphile task identifier (crontab + task list). */
export const CANDIDATE_AGENT_SCAN_TASK = "agent:candidate_scan";

/**
 * Daily at 16:00 UTC = 01:00 JST — the nightly walk's opening move (ADR-0198
 * maintenance class: the agent works in the deep-night JST window; graphile's crontab
 * fires in UTC, so the intent is written in JST and the value in UTC). On
 * success the task shell chains `agent:candidate_assess` immediately, so this
 * instant starts the whole scan→assess chain.
 */
export const CANDIDATE_AGENT_SCAN_SCHEDULE = "0 16 * * *";
export const CANDIDATE_AGENT_SCAN_CRON = `${CANDIDATE_AGENT_SCAN_SCHEDULE} ${CANDIDATE_AGENT_SCAN_TASK} ?priority=${JOB_PRIORITY.sweep}`;

/**
 * Run one scan (the task body). Returns the scan's observable outcome for the
 * worker log. Deliberately named apart from `@matchwire/db`'s
 * `runCandidateAgentScan`: that one carries the injectable clock, and a module
 * importing both barrels must not be able to pick up the seamless wrapper by
 * accident.
 */
export async function runCandidateAgentScanTask(db: AnyDb): Promise<CandidateAgentScanResult> {
  return await runCandidateAgentScan(db, {
    isOrganizationExcluded: isNewMatchingPaused,
    // The one question for the organization's jobs (ADR-0133), injected so
    // the scan core stays edition-free — a job the module refuses is skipped
    // while the rest of the organization keeps scanning.
    excludedJobIds: jobsNotAccepting,
  });
}
