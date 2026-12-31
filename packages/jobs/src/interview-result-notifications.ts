import {
  type AnyDb,
  type InterviewCompletionScanResult,
  publishInterviewCompletionNotifications,
} from "@matchwire/db";

/**
 * Keep notification selection next to the shared database predicate. The deduplication
 * ledger makes retries safe.
 */

/** The Graphile task identifier (crontab + task list). */
export const INTERVIEW_RESULT_TASK = "notifications:interview_result";

/**
 * Cron cadence in minutes; tune the schedule by editing this constant.
 * 15 minutes balances the "record the result right after the interview"
 * experience against scan load (the spec's proposed default).
 */
export const INTERVIEW_RESULT_CRON_MINUTES = 15;

/** Run one scan (the task body). Returns the scan's observable outcome for the worker log. */
export async function runInterviewResultScan(db: AnyDb): Promise<InterviewCompletionScanResult> {
  return await publishInterviewCompletionNotifications(db);
}
