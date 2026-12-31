/**
 * The ONE writer of `sms_spend_ledger` (ADR-0101 registration) — the
 * per-person daily SMS attempt counter behind `@matchwire/sms`'s
 * `SmsSpendStore` seam (ADR-0213). Day boundary: the SAME `llmBudgetDay`
 * label the LLM spend ledger keys on (07:00 JST) — one clock for every
 * daily cost ledger. Insert-or-atomic-increment on the (day, person)
 * UNIQUE pair, so concurrent sends serialize on the brief row lock only —
 * no table lock, no reservation.
 */
import type { SmsSpendStore } from "@matchwire/sms";
import { and, eq, sql } from "drizzle-orm";
import { llmBudgetDay } from "./llm-spend-ledger";
import { smsSpendLedger } from "./schema";
import type { AnyDb } from "./transaction";

/** Charge one send attempt to the person's budget day (attempt-based: failed sends charge too). */
export async function recordSmsAttempt(
  db: AnyDb,
  { personId, now }: { personId: string; now: Date },
): Promise<void> {
  await db
    .insert(smsSpendLedger)
    .values({ day: llmBudgetDay(now), personId, count: 1 })
    .onConflictDoUpdate({
      target: [smsSpendLedger.day, smsSpendLedger.personId],
      set: {
        count: sql`${smsSpendLedger.count} + 1`,
      },
    });
}

export async function smsAttemptsForDay(
  db: AnyDb,
  { personId, now }: { personId: string; now: Date },
): Promise<number> {
  const [row] = await db
    .select({ count: smsSpendLedger.count })
    .from(smsSpendLedger)
    .where(and(eq(smsSpendLedger.day, llmBudgetDay(now)), eq(smsSpendLedger.personId, personId)));
  return row?.count ?? 0;
}

/** The production `SmsSpendStore`: hands `@matchwire/sms` this ledger as its injected counter. */
export function createSmsSpendStore(db: AnyDb): SmsSpendStore {
  return {
    attemptsForDay: (personId: string, now: Date) => smsAttemptsForDay(db, { personId, now }),
    recordAttempt: (personId: string, now: Date) => recordSmsAttempt(db, { personId, now }),
  };
}
