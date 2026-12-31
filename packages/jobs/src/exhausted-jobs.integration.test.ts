import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { Logger, runOnce } from "graphile-worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countExhaustedJobs } from "./exhausted-jobs";

/**
 * The count against a real queue: jobs added through the SQL seam the
 * product uses (`graphile_worker.add_job`) and failed by a real
 * graphile-worker pass, so "used up its attempts" is whatever Graphile Worker
 * itself leaves behind, not a row this file wrote by hand.
 */

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

const silent = new Logger(() => () => {});

async function addJob(task: string, maxAttempts: number, runAt?: Date): Promise<void> {
  await t.db.execute(
    sql`SELECT graphile_worker.add_job(${task}, payload := '{}'::json, max_attempts := ${maxAttempts}, run_at := ${runAt?.toISOString() ?? null}::timestamptz)`,
  );
}

describe("countExhaustedJobs", () => {
  it("counts, per task, only the jobs whose attempts ran out — never one with attempts left or one not yet run", async () => {
    const before = new Date();
    await addJob("test:dies", 1);
    await addJob("test:dies", 1);
    await addJob("test:retries", 3);
    await addJob("test:waits", 1, new Date(Date.now() + 60 * 60 * 1000));
    const fail = async (): Promise<void> => {
      throw new Error("planted failure");
    };
    await runOnce(
      { connectionString: t.url, concurrency: 1, logger: silent },
      { "test:dies": fail, "test:retries": fail, "test:waits": async () => {} },
    );
    const after = new Date();

    const counted = await countExhaustedJobs(t.db);

    expect(counted.map(({ task, count }) => ({ task, count }))).toEqual([
      { task: "test:dies", count: 2 },
    ]);
    const [dies] = counted;
    if (dies === undefined) throw new Error("no count for test:dies");
    expect(dies.oldestCreatedAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect(dies.lastFailedAt.getTime()).toBeGreaterThanOrEqual(dies.oldestCreatedAt.getTime());
    expect(dies.lastFailedAt.getTime()).toBeLessThanOrEqual(after.getTime() + 1000);
  });

  it("does not count a job while it runs its last attempt", async () => {
    await addJob("test:running", 1);
    let seenWhileRunning: Array<{ task: string; count: number }> | undefined;
    await runOnce(
      { connectionString: t.url, concurrency: 1, logger: silent },
      {
        "test:running": async () => {
          const counted = await countExhaustedJobs(t.db);
          seenWhileRunning = counted.map(({ task, count }) => ({ task, count }));
        },
      },
    );
    // The handler ran, and the job it ran — at its maximum already — is not counted.
    expect(seenWhileRunning).toBeDefined();
    expect(seenWhileRunning?.map(({ task }) => task)).not.toContain("test:running");
  });
});
