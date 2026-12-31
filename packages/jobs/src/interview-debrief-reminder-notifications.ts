import {
  type AnyDb,
  type InterviewDebriefReminderScanResult,
  publishInterviewDebriefReminders,
} from "@matchwire/db";

/**
 * The debrief re-ask cron wrapper: the scan+stamp core lives in
 * `@matchwire/db` (`interview-debrief-reminders.ts`) right next to the
 * continue-seat predicate it must agree with, with its fold stamp behind the
 * `interview_slots` choke owner (ADR-0101); this module only names the task
 * and its cadence for the Graphile crontab. Stateless and idempotent — the
 * ordinal dedupe key absorbs overlapping fires, so the payload is ignored
 * (crontab sends `{}`).
 */

/** The Graphile task identifier (crontab + task list). */
export const INTERVIEW_DEBRIEF_REMINDER_TASK = "notifications:interview_debrief_reminder";

/**
 * Cron cadence in minutes; tune the schedule by editing this constant.
 * 15 minutes is the `notifications:*` family's shared profile — the
 * re-ask's own cadence (days) lives in the db core's constants.
 */
export const INTERVIEW_DEBRIEF_REMINDER_CRON_MINUTES = 15;

/** Run one scan (the task body). Returns the scan's observable outcome for the worker log. */
export async function runInterviewDebriefReminderScan(
  db: AnyDb,
): Promise<InterviewDebriefReminderScanResult> {
  return await publishInterviewDebriefReminders(db);
}
