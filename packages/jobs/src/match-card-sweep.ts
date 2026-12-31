import { type AnyDb, sweepStandingMatchCards } from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";

/**
 * The match cards' daily release (ADR-0235 §1): a card left
 * unanswered past the standing window leaves the round and returns the
 * company's place. The stamp itself lives in `@matchwire/db`
 * (`match-cards.ts`, `sweepStandingMatchCards`) — this module only names the
 * task and its cadence for the Graphile crontab, the `sharing-end-sweep`
 * posture. Stateless and idempotent: the readers already hide the rows by
 * the same window, so a missed or doubled fire changes no count; a re-run
 * stamps nothing.
 */

/** The Graphile task identifier (crontab + task list). */
export const MATCH_CARD_SWEEP_TASK = "match:card_sweep";

/**
 * Daily 02:00 JST (17:00 UTC) — inside the deep-night maintenance window,
 * between the candidate scan (01:00 JST) and the ranking recompute (03:00
 * JST), so a card the sweep releases is drawable again by the morning read.
 */
export const MATCH_CARD_SWEEP_SCHEDULE = "0 17 * * *";
export const MATCH_CARD_SWEEP_CRON = `${MATCH_CARD_SWEEP_SCHEDULE} ${MATCH_CARD_SWEEP_TASK} ?priority=${JOB_PRIORITY.maintenance}`;

/** Run one sweep (the task body). Returns the observable outcome for the worker log. */
export async function runMatchCardSweep(db: AnyDb): Promise<{ released: number }> {
  return await sweepStandingMatchCards(db);
}
