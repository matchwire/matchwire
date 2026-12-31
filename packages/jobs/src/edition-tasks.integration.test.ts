import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  workerTaskBundleSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneWorkerTask, resetEditionState } from "@matchwire/edition/testing";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { runOnce } from "graphile-worker";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { workerRunnerOptions } from "./runner";
import { expectQueueDrained } from "./testing/queue-drain";

/**
 * A task an EE module's bundle added is one a real Graphile Worker pass runs:
 * a job enqueued through the production SQL seam (`graphile_worker.add_job`)
 * is consumed by `runOnce` running the task list `workerRunnerOptions`
 * composed — the fake's own function, written without graphile-worker's types.
 * With no bundle the same job stays in the queue: nothing runs it.
 */

const METADATA = { name: "@matchwire/edition-tasks-integration-test", version: "0.0.1" };
const PAYLOAD = { marker: "edition-tasks-integration", n: 1 };

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

// Each case starts from an empty queue, cleared through graphile-worker's own function.
beforeEach(async () => {
  await t.db.execute(
    sql`SELECT graphile_worker.complete_jobs(ARRAY(SELECT id FROM graphile_worker.jobs))`,
  );
  expect(await queuedJobs()).toEqual([]);
});

afterEach(() => {
  resetEditionState();
});

async function enqueueFakeTask(): Promise<void> {
  await t.db.execute(
    sql`SELECT graphile_worker.add_job('test-ee-task', payload := ${JSON.stringify(PAYLOAD)}::json)`,
  );
}

async function queuedJobs(): Promise<Array<{ task: string; attempts: number }>> {
  const result = await t.db.execute(
    sql`SELECT task_identifier AS task, attempts FROM graphile_worker.jobs`,
  );
  return result.rows as Array<{ task: string; attempts: number }>;
}

/** One real worker pass with the task list the worker would be started on. */
async function runWorkerPass(): Promise<void> {
  const { taskList } = workerRunnerOptions(t.url, {});
  if (taskList === undefined) throw new Error("workerRunnerOptions returned no task list");
  await runOnce({ connectionString: t.url, concurrency: 1 }, taskList);
}

describe("a bundle task on a real queue", () => {
  it("plugged in: the worker pass runs the module's task with the enqueued payload", async () => {
    const fake = oneWorkerTask();
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(workerTaskBundleSlot, [fake]);
    });
    await enqueueFakeTask();
    expect(await queuedJobs()).toEqual([{ task: "test-ee-task", attempts: 0 }]);

    await runWorkerPass();

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.payload).toEqual(PAYLOAD);
    await expectQueueDrained(t.db);
  });

  it("not plugged in: the same job stays queued, never attempted", async () => {
    const fake = oneWorkerTask();
    await loadEdition({ env: {} });
    await enqueueFakeTask();

    await runWorkerPass();

    expect(fake.calls).toHaveLength(0);
    expect(await queuedJobs()).toEqual([{ task: "test-ee-task", attempts: 0 }]);
  });
});
