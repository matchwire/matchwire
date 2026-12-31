import {
  type AnyDb,
  type EvaluationReminderScanResult,
  remindOpenEvaluationRequests,
} from "@matchwire/db";

/**
 * The evaluation-collection reminder cron wrapper: the scan+stamp
 * core lives in `@matchwire/db` (`evaluation-requests.ts`) because the
 * reminder stamp writes `evaluation_requests` and ADR-0101 admits no other
 * writer; this module only names the task and its cadence for the Graphile
 * crontab. Stateless and idempotent — the ordinal dedupe key absorbs
 * overlapping fires, so the payload is ignored (crontab sends `{}`).
 */

/** The Graphile task identifier (crontab + task list). */
export const EVALUATION_REMINDER_TASK = "notifications:evaluation_reminder";

/**
 * Cron cadence in minutes; tune the schedule by editing this constant.
 * 15 minutes is the `notifications:*` family's shared profile — the
 * reminder's own cadence (days) lives in the db core's constants.
 */
export const EVALUATION_REMINDER_CRON_MINUTES = 15;

/** Run one scan (the task body). Returns the scan's observable outcome for the worker log. */
export async function runEvaluationReminderScan(db: AnyDb): Promise<EvaluationReminderScanResult> {
  return await remindOpenEvaluationRequests(db);
}
