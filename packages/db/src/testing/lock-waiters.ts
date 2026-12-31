import { sql } from "drizzle-orm";
import type { TestDatabase } from "./harness";

/** Resolve once `expected` backends of this database are blocked on a row lock. */
export async function waitForLockWaiters(db: TestDatabase, expected: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const result = await db.execute(
      sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND wait_event IN ('transactionid', 'tuple')`,
    );
    if (Number(result.rows[0]?.n ?? 0) >= expected) return;
    if (Date.now() > deadline) throw new Error(`lock waiters never reached ${expected}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
