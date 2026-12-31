import { closeDb } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { runOnce } from "graphile-worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PARTITION_LOOKAHEAD_MONTHS, PARTITION_MAINTENANCE_TASK } from "./partition-maintenance";
import { taskList } from "./tasks";
import { expectQueueDrained } from "./testing/queue-drain";

/**
 * This test runs the full enqueue→worker→effect pipeline against a real
 * Postgres. A job row inserted through the production SQL seam
 * (`graphile_worker.add_job`, the exact form `packages/db/src/queue.ts` uses)
 * is consumed by a real graphile-worker pass (`runOnce`) running the
 * production `taskList` — no direct task-function calls, no test-local tasks.
 *
 * It rides the `capture:partition_maintenance` lane: partition maintenance
 * consults no external seam, so the pass stays hermetic while still landing
 * real DDL through the production task body — whose idempotent pre-create
 * makes the cross-pass re-run proof.
 *
 * The wrappers in `tasks.ts` resolve their DB from `process.env.DATABASE_URL`
 * (`getDb()`), so this file points that env at the per-file test database and
 * restores it on teardown. The integration config uses `pool: "forks"`, so
 * the mutation is process-private to this file.
 */

let t: TestDb;
let savedDatabaseUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  savedDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
});

afterAll(async () => {
  if (savedDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = savedDatabaseUrl;
  }
  // No pool may outlive the database drop: the wrapper-built `getDb()` pool
  // must close before `t.drop()` force-drops the database.
  await closeDb();
  await t.drop();
});

/** Queue rows via the graphile-worker observability view. */
async function queuedJobs(): Promise<Array<{ task: string; attempts: number }>> {
  const result = await t.db.execute(
    sql`SELECT task_identifier AS task, attempts FROM graphile_worker.jobs`,
  );
  return result.rows as Array<{ task: string; attempts: number }>;
}

/** Enqueue through the SQL seam — the exact production shape. */
async function enqueueMaintenance(): Promise<void> {
  await t.db.execute(
    sql`SELECT graphile_worker.add_job(${PARTITION_MAINTENANCE_TASK}, payload := ${JSON.stringify({})}::json)`,
  );
}

/** One real worker pass over the queue, with the PRODUCTION task list. */
async function runWorkerPass(): Promise<void> {
  await runOnce({ connectionString: t.url, concurrency: 1 }, taskList);
}

/** The `impressions_YYYYMM` child for a UTC month `offset` months out. */
function lookaheadPartitionName(offset: number): string {
  const now = new Date();
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
  return `impressions_${month.getUTCFullYear()}${`${month.getUTCMonth() + 1}`.padStart(2, "0")}`;
}

async function attachedImpressionPartitions(): Promise<string[]> {
  const result = await t.db.execute(sql`
    SELECT c.relname AS name
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'public.impressions'::regclass
    ORDER BY c.relname
  `);
  return (result.rows as { name: string }[]).map((row) => row.name);
}

describe("worker pipeline (enqueue → real worker → effect)", () => {
  it("consumes an add_job row with the production taskList and lands the idempotent partition DDL", async () => {
    await truncateAll(t.db);
    // The template database may already carry the full lookahead window —
    // drop the farthest (empty) child first, so this pass has real DDL to
    // land and its re-appearance can only come from the worker.
    const farthest = lookaheadPartitionName(PARTITION_LOOKAHEAD_MONTHS);
    await t.db.execute(sql.raw(`DROP TABLE IF EXISTS "${farthest}"`));
    expect(await attachedImpressionPartitions()).not.toContain(farthest);

    await enqueueMaintenance();
    expect(await queuedJobs()).toEqual([{ task: PARTITION_MAINTENANCE_TASK, attempts: 0 }]);

    await runWorkerPass();
    expect(await attachedImpressionPartitions()).toContain(farthest);

    await expectQueueDrained(t.db);

    // Cross-pass idempotency: a second enqueue + second REAL pass (the
    // production re-enqueue shape) converges — the pre-create skips what
    // exists and the pass drains cleanly.
    const afterFirst = await attachedImpressionPartitions();
    await enqueueMaintenance();
    await runWorkerPass();
    expect(await attachedImpressionPartitions()).toEqual(afterFirst);
    await expectQueueDrained(t.db);
  });
});
