import {
  type AnyDb,
  type InterviewSlotSweepResult,
  sweepExpiredProposedInterviewSlots,
} from "@matchwire/db";

/**
 * Keep expiration separate from reminders. A reminder requires a future start, while only
 * the slot writer can close proposals at or past their start. A retry skips rows that the
 * previous run already closed.
 */

/** The Graphile task identifier (crontab + task list). */
export const INTERVIEW_SLOT_SWEEP_TASK = "scheduling:interview_slot_sweep";

/**
 * Cron cadence in minutes; tune the schedule by editing this constant.
 * 15 minutes bounds how long a lapsed proposal can linger visibly, matching
 * the sibling interview scans' load profile.
 */
export const INTERVIEW_SLOT_SWEEP_CRON_MINUTES = 15;

/** Run one sweep (the task body). Returns the sweep's observable outcome for the worker log. */
export async function runInterviewSlotSweep(db: AnyDb): Promise<InterviewSlotSweepResult> {
  return await sweepExpiredProposedInterviewSlots(db);
}
