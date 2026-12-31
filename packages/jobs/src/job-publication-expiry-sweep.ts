import {
  type AnyDb,
  type JobPublicationExpirySweepResult,
  sweepExpiredJobPublications,
} from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";

/**
 * The listing deadline's cron face (ADR-0234): the per-job event write lives
 * in `@matchwire/db` (`job-publication-outbox.ts`, the outbox choke) — this
 * module only names the task and its cadence for the Graphile crontab, the
 * `interview-slot-sweep` posture. Stateless and idempotent: every fire
 * re-derives the reached deadlines from row state, and a series that already
 * ends on `removed` writes nothing, so overlapping or missed fires converge.
 * The anonymous page never waits for this sweep — its 410 is the DB clock on
 * read — so a sweep that is down delays only the search engines' notice.
 */

/** The Graphile task identifier (crontab + task list). */
export const PUBLICATION_EXPIRY_SWEEP_TASK = "publication:expiry_sweep";

/**
 * Cron cadence in minutes; tune the schedule by editing this constant. Five
 * minutes bounds how long a reached deadline waits for its removal notice —
 * the page itself answers 410 the instant the deadline passes.
 */
export const PUBLICATION_EXPIRY_SWEEP_CRON_MINUTES = 5;
export const PUBLICATION_EXPIRY_SWEEP_CRON = `*/${PUBLICATION_EXPIRY_SWEEP_CRON_MINUTES} * * * * ${PUBLICATION_EXPIRY_SWEEP_TASK} ?priority=${JOB_PRIORITY.sweep}`;

/** Run one sweep (the task body). Returns the observable outcome for the worker log. */
export async function runPublicationExpirySweep(
  db: AnyDb,
): Promise<JobPublicationExpirySweepResult> {
  return await sweepExpiredJobPublications(db);
}
