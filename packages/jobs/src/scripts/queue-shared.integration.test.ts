import { createTestDb, type TestDb } from "@matchwire/db/testing";
import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  workerTaskBundleSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneWorkerTask, resetEditionState } from "@matchwire/edition/testing";
import { sql } from "drizzle-orm";
import { Logger, runOnce } from "graphile-worker";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activeJobCount, queueSnapshot } from "./queue-shared";
import { collectSteps } from "./run-task";

/**
 * The operator scripts against a real queue: what Graphile Worker writes when
 * it takes a job and when the job fails, and what its `add_job` stores for a
 * replayed crontab row.
 */

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

afterEach(async () => {
  await t.db.execute(
    sql`SELECT graphile_worker.complete_jobs(ARRAY(SELECT id FROM graphile_worker.jobs))`,
  );
});

describe("the counts of a job on its last attempt", () => {
  const counts = async () => ({
    active: await activeJobCount(t.db),
    snapshot: await queueSnapshot(t.db),
  });
  const row = { identifier: "test:last-attempt", runnable: 0, scheduled: 0, locked: 0, dead: 0 };

  it("is locked and active while a worker holds it, and dead and not active once it failed", async () => {
    await t.db.execute(sql`SELECT graphile_worker.add_job('test:last-attempt', max_attempts := 1)`);
    let held: Awaited<ReturnType<typeof counts>> | undefined;
    await runOnce(
      { connectionString: t.url, concurrency: 1, logger: new Logger(() => () => {}) },
      {
        "test:last-attempt": async () => {
          held = await counts();
          throw new Error("planted failure");
        },
      },
    );
    expect(held).toEqual({ active: 1, snapshot: [{ ...row, locked: 1 }] });

    // Graphile Worker moves a failed job's time ahead even after its last
    // attempt. Made due again, only its used-up attempts keep it from counting.
    await t.db.execute(
      sql`SELECT graphile_worker.reschedule_jobs(ARRAY(SELECT id FROM graphile_worker.jobs), run_at := now())`,
    );
    expect(await counts()).toEqual({ active: 0, snapshot: [{ ...row, dead: 1 }] });
  });
});

describe("a replayed crontab row", () => {
  async function replay(...tasks: string[]) {
    const { steps } = await collectSteps(tasks);
    for (const step of steps) await step.run(t.db);
    // The public `jobs` view leaves the payload out.
    const result = await t.db.execute(sql`
      SELECT jobs.task_identifier AS task, jobs.priority, jobs.max_attempts, jobs.queue_name, jobs.key, stored.payload
      FROM graphile_worker.jobs JOIN graphile_worker._private_jobs AS stored USING (id)
      ORDER BY jobs.id
    `);
    return result.rows;
  }

  it("has the priority, retry limit and queue of its row, and Graphile Worker's defaults for the rest", async () => {
    expect(
      await replay("publication:deliver", "occupation:normalize", "notifications:message_digest"),
    ).toEqual([
      {
        task: "publication:deliver",
        priority: 10,
        max_attempts: 1,
        queue_name: "publication_deliver",
        key: null,
        payload: {},
      },
      {
        task: "occupation:normalize",
        priority: 20,
        max_attempts: 9,
        queue_name: null,
        key: null,
        payload: {},
      },
      {
        task: "notifications:message_digest",
        priority: 0,
        max_attempts: 25,
        queue_name: null,
        key: null,
        payload: {},
      },
    ]);
  });

  it("has the job key, its mode and the payload that a bundle's row declares", async () => {
    const cron =
      '0 0 * * * test-ee-task ?jobKey=nightly&jobKeyMode=preserve_run_at {"scope":"all"}';
    const runAt = async () =>
      (await t.db.execute(sql`SELECT run_at FROM graphile_worker.jobs`)).rows;
    resetEditionState();
    try {
      await loadInlineEdition((registry: EditionRegistry) => {
        registry.register(editionMetadataSlot, { name: "@matchwire/queue-test", version: "0.0.1" });
        registry.register(workerTaskBundleSlot, [{ ...oneWorkerTask(), cron }]);
      });
      await replay("test-ee-task");
      const first = await runAt();
      expect(await replay("test-ee-task")).toMatchObject([
        { task: "test-ee-task", key: "nightly", payload: { scope: "all" } },
      ]);
      // The mode keeps the first replay's time; without it the second replay moves the time.
      expect(await runAt()).toEqual(first);
    } finally {
      resetEditionState();
      await loadEdition({ env: {} });
    }
  });
});
