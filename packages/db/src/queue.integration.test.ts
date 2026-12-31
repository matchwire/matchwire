import { randomUUID } from "node:crypto";
import {
  CONVERSATION_REPLY_DRAFT_TASK,
  conversationReplyDraftJobKey,
  DELIVER_EMAIL_TASK,
  JOB_FAN_TASK,
  jobFanJobKey,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  REINDEX_PERSON_TASK,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { enqueueJobInTx } from "./queue";
import { createTestDb, type TestDb } from "./testing/harness";
import { withTransaction } from "./transaction";

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

// The public `graphile_worker.jobs` view carries no payload column, so the
// payload assertions read the underlying storage tables directly — a test-only
// read; production code never touches them.
/** Pending queue rows for ONE person's cycle (the task's payload is ids-only). */
async function pendingCycleRows(personId: string): Promise<Array<Record<string, unknown>>> {
  const result = await t.db.execute(
    sql`SELECT t.identifier AS task_identifier, j.payload, j.key
        FROM graphile_worker._private_jobs j
        JOIN graphile_worker._private_tasks t ON t.id = j.task_id
        WHERE t.identifier = ${PERSON_CYCLE_TASK} AND j.payload->>'personId' = ${personId}`,
  );
  return result.rows;
}

/** All pending rows of the task, for the no-write assertions. */
async function pendingTaskCount(): Promise<number> {
  const result = await t.db.execute(
    sql`SELECT count(*)::int AS count FROM graphile_worker.jobs
        WHERE task_identifier = ${PERSON_CYCLE_TASK}`,
  );
  return (result.rows[0] as { count: number }).count;
}

const enqueue = async (payload: unknown, jobKey?: string) =>
  await withTransaction(t.db, async (tx) => {
    await enqueueJobInTx(tx, PERSON_CYCLE_TASK, payload, jobKey === undefined ? {} : { jobKey });
  });

describe("agent:person_cycle enqueue contract (AC1)", () => {
  it("a valid payload lands one job row carrying the parsed ids-only payload", async () => {
    const personId = randomUUID();
    await enqueue({ personId }, personCycleJobKey(personId));
    const rows = await pendingCycleRows(personId);
    expect(rows).toEqual([
      {
        task_identifier: PERSON_CYCLE_TASK,
        payload: { personId },
        key: personCycleJobKey(personId),
      },
    ]);
  });

  it("a stray key is stripped by the envelope before the row is written", async () => {
    const personId = randomUUID();
    await enqueue({ personId, stray: "x" }, personCycleJobKey(personId));
    const rows = await pendingCycleRows(personId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toEqual({ personId });
  });

  it("a payload missing personId is refused by zod and no write reaches the queue", async () => {
    const before = await pendingTaskCount();
    await expect(enqueue({})).rejects.toThrow(ZodError);
    expect(await pendingTaskCount()).toBe(before);
  });

  it("a mistyped personId is refused by zod and no write reaches the queue", async () => {
    const before = await pendingTaskCount();
    await expect(enqueue({ personId: "nope" })).rejects.toThrow(ZodError);
    expect(await pendingTaskCount()).toBe(before);
  });
});

describe("agent:job_fan enqueue contract", () => {
  /** Pending fan rows for ONE job (ids-only payload). */
  async function pendingFanRows(jobId: string): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT t.identifier AS task_identifier, j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks t ON t.id = j.task_id
          WHERE t.identifier = ${JOB_FAN_TASK} AND j.payload->>'jobId' = ${jobId}`,
    );
    return result.rows;
  }

  const enqueueFan = async (payload: unknown, jobKey?: string) =>
    await withTransaction(t.db, async (tx) => {
      await enqueueJobInTx(tx, JOB_FAN_TASK, payload, jobKey === undefined ? {} : { jobKey });
    });

  it("a valid payload lands one job-keyed row carrying the parsed ids-only payload", async () => {
    const organizationId = randomUUID();
    const jobId = randomUUID();
    await enqueueFan({ organizationId, jobId }, jobFanJobKey(jobId));
    expect(await pendingFanRows(jobId)).toEqual([
      {
        task_identifier: JOB_FAN_TASK,
        payload: { organizationId, jobId },
        key: jobFanJobKey(jobId),
      },
    ]);
  });

  /** All pending rows of the task, for the no-write assertions. */
  async function pendingFanCount(): Promise<number> {
    const result = await t.db.execute(
      sql`SELECT count(*)::int AS count FROM graphile_worker.jobs
          WHERE task_identifier = ${JOB_FAN_TASK}`,
    );
    return (result.rows[0] as { count: number }).count;
  }

  it("a payload missing jobId is refused by zod and no write reaches the queue", async () => {
    const before = await pendingFanCount();
    await expect(enqueueFan({ organizationId: randomUUID() })).rejects.toThrow(ZodError);
    expect(await pendingFanCount()).toBe(before);
  });

  it("a mistyped jobId is refused by zod and no write reaches the queue", async () => {
    const before = await pendingFanCount();
    await expect(enqueueFan({ organizationId: randomUUID(), jobId: "nope" })).rejects.toThrow(
      ZodError,
    );
    expect(await pendingFanCount()).toBe(before);
  });
});

describe("enqueueJobInTx writes the task's band onto the job row (ADR-0199)", () => {
  /** The priority the public jobs view reports for ONE keyed row. */
  async function priorityOfKey(key: string): Promise<number[]> {
    const result = await t.db.execute(
      sql`SELECT priority::int AS priority FROM graphile_worker.jobs WHERE key = ${key}`,
    );
    return result.rows.map((row) => (row as { priority: number }).priority);
  }

  it("a delivery task lands at -20 and a default-band task at graphile's own 0", async () => {
    const emailKey = `deliver-email:${randomUUID()}`;
    const reindexKey = `reindex-person:${randomUUID()}`;
    await withTransaction(t.db, async (tx) => {
      await enqueueJobInTx(
        tx,
        DELIVER_EMAIL_TASK,
        { organizationId: randomUUID(), emailDeliveryId: randomUUID() },
        { jobKey: emailKey },
      );
      await enqueueJobInTx(
        tx,
        REINDEX_PERSON_TASK,
        { personId: randomUUID() },
        { jobKey: reindexKey },
      );
    });
    expect(await priorityOfKey(emailKey)).toEqual([-20]);
    expect(await priorityOfKey(reindexKey)).toEqual([0]);
  });
});

describe("per-person job key folds pending cycles (AC2)", () => {
  it("two enqueues for the SAME person leave one pending row", async () => {
    const personId = randomUUID();
    await enqueue({ personId }, personCycleJobKey(personId));
    await enqueue({ personId }, personCycleJobKey(personId));
    expect(await pendingCycleRows(personId)).toHaveLength(1);
  });

  it("two DIFFERENT persons keep one pending row each", async () => {
    const a = randomUUID();
    const b = randomUUID();
    await enqueue({ personId: a }, personCycleJobKey(a));
    await enqueue({ personId: b }, personCycleJobKey(b));
    expect(await pendingCycleRows(a)).toHaveLength(1);
    expect(await pendingCycleRows(b)).toHaveLength(1);
  });
});

describe("enqueueJobInTx schedules a job with runAt, and a re-key pushes the pending run back", () => {
  const pendingDraftRows = async (threadId: string) => {
    const result = await t.db.execute(
      sql`SELECT j.payload, j.key, j.run_at, j.priority
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks t ON t.id = j.task_id
          WHERE t.identifier = ${CONVERSATION_REPLY_DRAFT_TASK} AND j.payload->>'threadId' = ${threadId}`,
    );
    return result.rows as Array<{ payload: unknown; key: string; run_at: Date; priority: number }>;
  };
  const enqueueDraft = async (threadId: string, personId: string, runAt?: Date) =>
    await withTransaction(t.db, async (tx) => {
      await enqueueJobInTx(
        tx,
        CONVERSATION_REPLY_DRAFT_TASK,
        { threadId, personId },
        { jobKey: conversationReplyDraftJobKey(threadId, personId), ...(runAt && { runAt }) },
      );
    });

  it("the row carries the given run time, the ids-only payload and the reaction band", async () => {
    const threadId = randomUUID();
    const personId = randomUUID();
    const runAt = new Date(Date.now() + 60_000);
    await enqueueDraft(threadId, personId, runAt);
    const rows = await pendingDraftRows(threadId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toEqual({ threadId, personId });
    expect(new Date(rows[0]?.run_at ?? 0).getTime()).toBe(runAt.getTime());
    expect(rows[0]?.priority).toBe(-10);
  });

  it("a second enqueue under the same key stays ONE row and moves its run time later", async () => {
    const threadId = randomUUID();
    const personId = randomUUID();
    const first = new Date(Date.now() + 60_000);
    const second = new Date(Date.now() + 120_000);
    await enqueueDraft(threadId, personId, first);
    await enqueueDraft(threadId, personId, second);
    const rows = await pendingDraftRows(threadId);
    expect(rows).toHaveLength(1);
    expect(new Date(rows[0]?.run_at ?? 0).getTime()).toBe(second.getTime());
  });

  it("an omitted runAt is runnable now (the existing callers' behaviour)", async () => {
    const threadId = randomUUID();
    const before = Date.now();
    await enqueueDraft(threadId, randomUUID());
    const [row] = await pendingDraftRows(threadId);
    expect(new Date(row?.run_at ?? 0).getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(new Date(row?.run_at ?? 0).getTime()).toBeGreaterThanOrEqual(before - 60_000);
  });
});
