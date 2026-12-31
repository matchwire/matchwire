import {
  type AnyDb,
  type InterviewSlotNudgeScanResult,
  publishInterviewSlotNudges,
} from "@matchwire/db";

/**
 * The slot-nudge cron wrapper: the scan+publish core lives in
 * `@matchwire/db` (`interview-slot-nudges.ts`) next to the decision-queue
 * predicates it must agree with; this module only names the task and its
 * cadence for the Graphile crontab. Stateless and idempotent — the
 * notification dedupe ledger absorbs overlapping fires, so the payload is
 * ignored (crontab sends `{}`).
 */

/** The Graphile task identifier (crontab + task list). */
export const INTERVIEW_SLOT_NUDGE_TASK = "notifications:interview_slot_nudge";

/**
 * Cron cadence in minutes; tune the schedule by editing this constant.
 * 15 minutes keeps each nudge within a quarter hour of its window point,
 * sharing the reminder scan's load profile.
 */
export const INTERVIEW_SLOT_NUDGE_CRON_MINUTES = 15;

/** Run one scan (the task body). Returns the scan's observable outcome for the worker log. */
export async function runInterviewSlotNudgeScan(db: AnyDb): Promise<InterviewSlotNudgeScanResult> {
  return await publishInterviewSlotNudges(db);
}
