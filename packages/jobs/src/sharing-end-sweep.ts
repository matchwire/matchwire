import {
  type AnyDb,
  pruneSelectionDeadlines,
  type SharingEndSweepResult,
  sweepEndedSharing,
} from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";

/**
 * The sharing-end clock's cron face: the per-pair closure
 * transaction lives in `@matchwire/db` (`sharing-end.ts`, composing the
 * consent / material / messaging seam arms) — this module only names the
 * task and its cadence for the Graphile crontab, the
 * `interview-slot-sweep` posture. Stateless and idempotent: every fire
 * re-derives the due pairs from row state, and a re-visited pair writes
 * nothing, so overlapping or missed fires converge.
 */

/** The Graphile task identifier (crontab + task list). */
export const SHARING_END_SWEEP_TASK = "consent:sharing_end_sweep";

/**
 * Hourly, off the top-of-hour crowd. The grace period is days long
 * (SHARING_END_GRACE_DAYS), so an hour of sweep latency is invisible next
 * to it; the screens read the clock at serve time either way. One run
 * closes at most `SHARING_END_SWEEP_MAX_PAIRS` pairs, so the first
 * production run meets the historical backlog over a few hours rather than
 * in one connection — the cadence is what drains it.
 */
export const SHARING_END_SWEEP_SCHEDULE = "15 * * * *";
export const SHARING_END_SWEEP_CRON = `${SHARING_END_SWEEP_SCHEDULE} ${SHARING_END_SWEEP_TASK} ?priority=${JOB_PRIORITY.maintenance}`;

/** Run one sweep (the task body). Returns the observable outcome for the worker log. */
export async function runSharingEndSweep(db: AnyDb): Promise<SharingEndSweepResult> {
  try {
    return await sweepEndedSharing(db);
  } finally {
    // Expired opening times must go even when no pair closes or a closure fails.
    await pruneSelectionDeadlines(db);
  }
}
