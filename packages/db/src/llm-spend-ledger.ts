import { eq, sql } from "drizzle-orm";
import { LLM_SPEND_LANES, type LlmSpendLane, llmSpendLedger } from "./schema";
import type { AnyDb } from "./transaction";

/**
 * The daily LLM spend ledger's choke points (ADR-0199): every read and write
 * of `llm_spend_ledger` lives here. The ledger observes and never stops —
 * accounting is after the fact, at attempt granularity, so `queue-status`
 * read mid-morning already shows what the reaction lanes spent.
 *
 * The budget day runs 07:00 JST to 07:00 JST. JST is UTC+9 and Japan has no
 * DST, so subtracting the 07:00 boundary leaves a fixed +2h shift: the budget
 * day of an instant is the UTC DATE of `instant + 2h` (UTC value, JST
 * intent — the `WORKER_CRONTAB` stance). The boundary itself belongs to the
 * new day: 21:59:59Z still labels the old day, 22:00:00Z the next.
 */

const BUDGET_DAY_SHIFT_MS = 2 * 60 * 60 * 1000;

/** The budget-day label (YYYY-MM-DD) the ledger keys on — 07:00 JST boundary. */
export function llmBudgetDay(now: Date): string {
  const shifted = new Date(now.getTime() + BUDGET_DAY_SHIFT_MS);
  return shifted.toISOString().slice(0, 10);
}

/**
 * Record `count` measured LLM attempts on the (budget day, lane) row —
 * insert-or-atomic-increment, so concurrent runs both land on the UNIQUE
 * pair. Attempts, not successes: a failing call costs exactly as much as a
 * succeeding one.
 */
export async function recordLlmSpend(
  db: AnyDb,
  { lane, count, now }: { lane: LlmSpendLane; count: number; now: Date },
): Promise<void> {
  await db
    .insert(llmSpendLedger)
    .values({ day: llmBudgetDay(now), lane, count })
    .onConflictDoUpdate({
      target: [llmSpendLedger.day, llmSpendLedger.lane],
      set: {
        count: sql`${llmSpendLedger.count} + ${count}`,
      },
    });
}

/**
 * The ledger's ONE entry point for a live LLM call (ADR-0199): every attempt
 * the worker's floors and reactions make, and every call a person's or a
 * staff member's own action starts on a screen or over MCP, passes through
 * here and lands on the (day × lane) row. Run ONE attempt and record it the
 * moment the call completes — success or failure alike (`finally`), so a
 * crash mid-run loses at most the in-flight call. Attempt granularity on
 * purpose: the write volume is bounded by the walks and the presses
 * themselves. Observation only — nothing here reads the day's total, and
 * nothing stops a call: how much a run does is bounded structurally by its
 * own walk, a press by the caller's rate limit, and the cost guardrail is the
 * provider console's limit plus the runbook's monitors. A failing ledger
 * WRITE propagates (deliberately, even over a successful seam call): the
 * ledger stands on the same database as everything else, so a db this write
 * cannot reach is a run that should stop, not spend unobserved.
 */
export async function spendLlmAttempt<T>(
  db: AnyDb,
  args: { lane: LlmSpendLane; now: Date },
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } finally {
    await recordLlmSpend(db, { lane: args.lane, count: 1, now: args.now });
  }
}

/**
 * The injectable shape of {@link spendLlmAttempt} the screen-side and MCP
 * entrances take in their `deps`: the lane and the call, the database and
 * the clock already bound. Tests inject one that counts; the default is
 * {@link llmSpendSeam} over the caller's database.
 */
export type LlmSpendSeam = <T>(lane: LlmSpendLane, fn: () => Promise<T>) => Promise<T>;

export function llmSpendSeam(db: AnyDb): LlmSpendSeam {
  return (lane, fn) => spendLlmAttempt(db, { lane, now: new Date() }, fn);
}

/**
 * Total attempts recorded for `now`'s budget day, summed over every lane —
 * the service-wide number (lanes are attribution, never separate counters
 * an operator sizes).
 */
export async function llmSpendForDay(db: AnyDb, now: Date): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${llmSpendLedger.count}), 0)::int` })
    .from(llmSpendLedger)
    .where(eq(llmSpendLedger.day, llmBudgetDay(now)));
  return row?.total ?? 0;
}

/**
 * Attempts recorded for `now`'s budget day, one row per lane that spent —
 * the attribution face `queue-status` prints beside the total. Lane order is
 * the vocabulary's own (`LLM_SPEND_LANES`), and a lane that spent nothing is
 * absent, not zero.
 */
export async function llmSpendByLaneForDay(
  db: AnyDb,
  now: Date,
): Promise<Array<{ lane: LlmSpendLane; count: number }>> {
  const rows = await db
    .select({ lane: llmSpendLedger.lane, count: llmSpendLedger.count })
    .from(llmSpendLedger)
    .where(eq(llmSpendLedger.day, llmBudgetDay(now)));
  return rows.sort((a, b) => LLM_SPEND_LANES.indexOf(a.lane) - LLM_SPEND_LANES.indexOf(b.lane));
}
