import type { TestDatabase } from "@matchwire/db/testing";
import { CONVERSATION_REPLY_DRAFT_TASK } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { expect } from "vitest";

/**
 * Assert the graphile queue drained — consumed, not merely attempted (a failed
 * run keeps its retry row with attempts > 0). Polled, not one-shot: worker
 * completion is fire-and-forget inside graphile-worker, so `runOnce` can
 * resolve before the completed row's DELETE commits.
 *
 * ONE kind of row is not part of the drain: the chat's reply draft, never
 * attempted and scheduled for later. It waits a minute by design, so any suite
 * that posts a company message leaves one behind; a worker pass cannot consume
 * it yet and it is no failure. The exemption names that task alone — any other
 * task sitting in the future, and any retry row (future `run_at`, non-zero
 * `attempts`), still fails the drain.
 */
export async function expectQueueDrained(db: TestDatabase): Promise<void> {
  await expect
    .poll(
      async () => {
        const queued = await db.execute(
          sql`SELECT task_identifier AS task, attempts FROM graphile_worker.jobs
              WHERE NOT (task_identifier = ${CONVERSATION_REPLY_DRAFT_TASK}
                         AND attempts = 0 AND run_at > now())`,
        );
        return queued.rows;
      },
      { timeout: 5000 },
    )
    .toEqual([]);
}

/**
 * Read every queue row's `last_error` once the worker has let go of them all
 * (`locked_at` back to null). Polled, not one-shot: the failure write is
 * fire-and-forget inside graphile-worker just as completion is, so `runOnce`
 * can resolve while a failed row still shows its lock and a null `last_error`.
 * A row still held at the ceiling fails the test.
 */
export async function readQueueLastErrors(db: TestDatabase): Promise<string[]> {
  let lastErrors: string[] = [];
  await expect
    .poll(
      async () => {
        const queued = await db.execute(
          sql`SELECT last_error, locked_at FROM graphile_worker._private_jobs`,
        );
        lastErrors = queued.rows.map((row) => String(row.last_error));
        return queued.rows.filter((row) => row.locked_at !== null).length;
      },
      { timeout: 5000 },
    )
    .toBe(0);
  return lastErrors;
}
