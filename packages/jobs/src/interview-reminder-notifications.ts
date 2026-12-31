import {
  type AnyDb,
  type InterviewReminderScanResult,
  publishInterviewReminders,
} from "@matchwire/db";

/**
 * The pre-interview reminder cron wrapper: the scan+publish core lives in
 * `@matchwire/db` (`interview-reminders.ts`) next to the slot predicates it
 * must agree with; this module only names the task and its cadence for the
 * Graphile crontab. Stateless and idempotent — the notification dedupe
 * ledger absorbs overlapping fires, so the payload is ignored (crontab
 * sends `{}`).
 */

/** The Graphile task identifier (crontab + task list). */
export const INTERVIEW_REMINDER_TASK = "notifications:interview_reminder";

/**
 * Cron cadence in minutes; tune the schedule by editing this constant.
 * 15 minutes keeps each reminder within a quarter hour of its window
 * point while sharing the completion scan's load profile.
 */
export const INTERVIEW_REMINDER_CRON_MINUTES = 15;

/** Run one scan (the task body). Returns the scan's observable outcome for the worker log. */
export async function runInterviewReminderScan(db: AnyDb): Promise<InterviewReminderScanResult> {
  return await publishInterviewReminders(db);
}
