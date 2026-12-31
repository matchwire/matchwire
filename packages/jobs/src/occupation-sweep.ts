import { type AnyDb, sweepUnreferencedOccupations } from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";

/**
 * The nightly unreferenced-occupation sweep (ADR-0237 Decision 5):
 * a row a typed word became that no person's desired occupations and no
 * posting's occupations reference, once its grace has passed, leaves the
 * table. The delete itself lives in `@matchwire/db` (`occupations.ts`,
 * `sweepUnreferencedOccupations`, the two-statement lock-then-recount
 * shape that keeps a concurrent save from being orphaned) — this module
 * only names the task and its cadence for the Graphile crontab, the
 * `match-card-sweep` posture. Stateless and idempotent: a missed night is
 * paid the next, a doubled fire deletes nothing the second time. Counts
 * only in the log — never a row id or the word someone typed.
 */

/** The Graphile task identifier (crontab + task list). */
export const OCCUPATION_SWEEP_TASK = "occupation:sweep_unreferenced";

/**
 * Daily 05:30 JST (20:30 UTC) — inside the deep-night maintenance window,
 * after the occupation tidy (05:00 JST; the near-duplicate merge
 * is that task body's second stage, so it too precedes this) and before
 * the brief-revision net (06:00 JST). UTC value, JST intent (ADR-0198's
 * maintenance class). The tidy's retry budget (`?max=9`) can run it as late as
 * 06:19 JST beside this sweep; that is safe because the two never write the
 * same fact — the tidy marks and re-embeds rows it read and writes no
 * reference, the sweep reads no mark: a row this sweep deleted first
 * answers the tidy's `WHERE … AND normalized_at IS NULL` with zero rows
 * (`applied: false`), and a row the tidy marked first is deleted only if
 * still unreferenced.
 */
export const OCCUPATION_SWEEP_SCHEDULE = "30 20 * * *";
export const OCCUPATION_SWEEP_CRON = `${OCCUPATION_SWEEP_SCHEDULE} ${OCCUPATION_SWEEP_TASK} ?priority=${JOB_PRIORITY.maintenance}`;

/** Run one sweep (the task body). Returns the observable outcome for the worker log. */
export async function runOccupationSweep(db: AnyDb): Promise<{ deleted: number }> {
  return await sweepUnreferencedOccupations(db);
}
