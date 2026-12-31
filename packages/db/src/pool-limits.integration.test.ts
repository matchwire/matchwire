import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Database, openSharedDb } from "./client";
import { PoolReentryError } from "./pool-reentry";
import { createTestDb, type TestDb } from "./testing/harness";

/**
 * The two limits of the shared pool. The acquire bound is watched on the
 * shape that stops an unbounded pool for good: every connection held by a
 * transaction that waits for one more. The bound is handed in short, so the
 * test waits it out. The re-entry guard refuses that same shape before it
 * queues; it is watched on the handle `getDb()` builds and on the harness's
 * own, with the lane's switch as the lane set it.
 */

const POOL_SIZE = 10;
const ACQUIRE_MS = 2_000;
const GUARD = "MW_POOL_REENTRY_GUARD";

let t: TestDb;
const opened: Pool[] = [];

/** `openSharedDb` on this file's database, closed after the test. */
function open(acquireTimeoutMs?: number): { db: Database; pool: Pool } {
  const shared = openSharedDb(t.url, acquireTimeoutMs);
  opened.push(shared.pool);
  return shared;
}

/** The innermost error: drizzle wraps what a query rejects with. */
function root(error: unknown): unknown {
  let current = error;
  while (current instanceof Error && current.cause !== undefined) current = current.cause;
  return current;
}

/** What `work` rejects with, unwrapped; `undefined` when it does not. */
async function rejection(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return root(error);
  }
  return undefined;
}

beforeAll(async () => {
  t = await createTestDb();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  // Bounded: a pool whose connections never came back never ends.
  await Promise.all(opened.splice(0).map((pool) => Promise.race([pool.end(), sleep(2_000)])));
});

afterAll(async () => {
  await t.drop();
});

describe("the shared pool's acquire bound", () => {
  it("fails the waiters of a used-up pool, answers a bystander and takes the connections back", async () => {
    // The shape under test IS the one the guard refuses: this pool is opened
    // without it, and only this pool.
    vi.stubEnv(GUARD, "");
    const { db, pool } = open(ACQUIRE_MS);

    let holding = 0;
    let allHold!: () => void;
    const everyoneHolds = new Promise<void>((resolve) => {
      allHold = resolve;
    });
    const started = Date.now();
    const callers = Array.from({ length: POOL_SIZE }, () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        holding += 1;
        if (holding === POOL_SIZE) allHold();
        await everyoneHolds;
        await db.execute(sql`select 1`);
      }),
    );
    await everyoneHolds;
    expect(pool.idleCount).toBe(0);

    // Asked half a bound after the callers: when their bound returns the
    // connections, half of its own is left.
    const bystander = sleep(ACQUIRE_MS / 2).then(() => db.execute(sql`select 1 as one`));

    const stillWaiting = Symbol("still waiting");
    const settled = await Promise.race([
      Promise.allSettled(callers),
      sleep(ACQUIRE_MS * 5).then(() => stillWaiting),
    ]);
    if (settled === stillWaiting) {
      throw new Error(`the callers were still waiting ${Date.now() - started} ms in`);
    }
    const outcomes = settled as PromiseSettledResult<void>[];
    const failures = outcomes.flatMap((each) =>
      each.status === "rejected" ? [root(each.reason)] : [],
    );
    expect(failures.length).toBeGreaterThan(0);
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe("timeout exceeded when trying to connect");
    }

    expect((await bystander).rows).toEqual([{ one: 1 }]);
    expect((await db.execute(sql`select 2 as two`)).rows).toEqual([{ two: 2 }]);
    expect(pool.waitingCount).toBe(0);
    expect(pool.totalCount - pool.idleCount).toBe(0);
  });
});

describe("the pool re-entry guard", () => {
  const one = sql`select 1`;

  it("is on in this lane, on each of the harness's handles", async () => {
    for (const handle of [t.db, t.other]) {
      expect(
        await rejection(handle.transaction(async () => await handle.execute(one))),
      ).toBeInstanceOf(PoolReentryError);
    }
  });

  it("refuses a second connection of the pool inside its transaction, and nothing else", async () => {
    const { db, pool } = open();

    const refused: Record<string, () => Promise<unknown>> = {
      "a query on the outer handle": () => db.transaction(async () => await db.execute(one)),
      "a second transaction on the outer handle": () =>
        db.transaction(async () => await db.transaction(async (inner) => await inner.execute(one))),
      "a function handed in that reaches the pool": () => {
        const seam = async () => await pool.query("select 1");
        return db.transaction(async () => await seam());
      },
      "a query on the outer handle from inside another pool's transaction": () =>
        db.transaction(async () => await t.other.transaction(async () => await db.execute(one))),
    };
    for (const [shape, run] of Object.entries(refused)) {
      const error = await rejection(run());
      expect(error, shape).toBeInstanceOf(PoolReentryError);
      // The entrance, and nothing of the statement or the address.
      expect((error as Error).message, shape).not.toMatch(/select|127\.0\.0\.1|localhost|:\/\//);
    }

    const allowed: Record<string, () => Promise<unknown>> = {
      "the transaction's own handle": () => db.transaction(async (tx) => await tx.execute(one)),
      "a savepoint": () =>
        db.transaction(async (tx) => await tx.transaction(async (sp) => await sp.execute(one))),
      "a read after the commit": async () => {
        await db.transaction(async (tx) => await tx.execute(one));
        await db.execute(one);
      },
      "two transactions side by side": () =>
        Promise.all([
          db.transaction(async (tx) => await tx.execute(sql`select pg_sleep(0.05)`)),
          db.transaction(async (tx) => await tx.execute(sql`select pg_sleep(0.05)`)),
        ]),
      "a connection of another pool": () =>
        db.transaction(async () => await t.other.transaction(async (tx) => await tx.execute(one))),
    };
    for (const [shape, run] of Object.entries(allowed)) {
      expect(await rejection(run()), shape).toBeUndefined();
    }
    expect(pool.totalCount - pool.idleCount).toBe(0);
  });

  it("adds nothing to the pool or the handle where the switch is not held at its one value", async () => {
    // Unset is what every process outside the lanes has; the others are not "1".
    for (const value of [undefined, "", "0", "true"]) {
      vi.stubEnv(GUARD, value);
      const { db, pool } = open();
      expect(Object.hasOwn(pool, "connect"), String(value)).toBe(false);
      expect(Object.hasOwn(db, "transaction"), String(value)).toBe(false);
      expect(
        await rejection(db.transaction(async () => await db.execute(one))),
        String(value),
      ).toBeUndefined();
    }
  });
});
