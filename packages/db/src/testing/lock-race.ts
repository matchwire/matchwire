import { setTimeout as sleep } from "node:timers/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { type AnyDb, type Transaction, withTransaction } from "../transaction";
import type { TestDb } from "./harness";

const BARRIER_POLL_MS = 10;

export async function until(probe: () => Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await probe())) {
    if (Date.now() >= deadline) throw new Error("barrier timeout");
    await sleep(BARRIER_POLL_MS);
  }
}

export function latch() {
  let release = () => {};
  const promise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("latch timeout")), 8000);
    release = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  return { release, wait: () => promise };
}

export type Observed<T> = Promise<{ value: T | undefined; error: unknown }>;
/** Settle a racer into a value-or-error record so a refusal is data, not an unhandled rejection. */
export function observe<T>(jobs: Promise<unknown>[], work: Promise<T>): Observed<T> {
  const result = work.then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
  jobs.push(result);
  return result;
}

/**
 * Two-connection lock races for integration suites: `a` holds a transaction
 * open on a latch while `b` runs the competing statement, and `blocked()`
 * proves — through `pg_blocking_pids` — that `b` actually reached the lock
 * instead of racing past it. Every waiter is bounded (statement/lock
 * timeouts, latch timeout) and both connections are released in `finally`.
 */
export async function pair(
  t: TestDb,
  run: (
    a: AnyDb,
    b: AnyDb,
    blocked: () => Promise<void>,
    hold: ReturnType<typeof latch>,
    jobs: Promise<unknown>[],
  ) => Promise<void>,
): Promise<void> {
  const a = await t.pool.connect();
  const b = await t.pool.connect();
  const hold = latch();
  const jobs: Promise<unknown>[] = [];
  try {
    for (const c of [a, b]) await c.query("SET statement_timeout = '6s'; SET lock_timeout = '5s'");
    const pid = (await b.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0]?.pid;
    const blocked = () =>
      until(
        async () =>
          (
            await t.pool.query<{ blocked: boolean }>(
              "SELECT cardinality(pg_blocking_pids($1)) > 0 blocked",
              [pid],
            )
          ).rows[0]?.blocked === true,
      );
    await run(drizzle(a), drizzle(b), blocked, hold, jobs);
  } finally {
    hold.release();
    await Promise.allSettled(jobs);
    await a.query("RESET statement_timeout; RESET lock_timeout");
    await b.query("RESET statement_timeout; RESET lock_timeout");
    a.release();
    b.release();
  }
}

/**
 * `work` runs on the second connection while the first holds `held`'s writes
 * uncommitted, and the first commits only once `work` is proven waiting on
 * them — the ordered overlap for a writer that loses a unique-index race.
 * `work`'s refusal comes back as data in `outcome.error`.
 */
export async function behindUncommitted<H, T>(
  t: TestDb,
  held: (tx: Transaction) => Promise<H>,
  work: (b: AnyDb) => Promise<T>,
): Promise<{ held: H; outcome: Awaited<Observed<T>> }> {
  let result: { held: H; outcome: Awaited<Observed<T>> } | undefined;
  await pair(t, async (a, b, blocked, hold, jobs) => {
    let written: { value: H } | undefined;
    const holding = observe(
      jobs,
      withTransaction(a, async (tx) => {
        written = { value: await held(tx) };
        await hold.wait();
      }),
    );
    await until(async () => written !== undefined);
    const working = observe(jobs, work(b));
    await blocked();
    hold.release();
    const committed = await holding;
    if (committed.error !== undefined) throw committed.error;
    if (written === undefined) throw new Error("the held write never ran");
    result = { held: written.value, outcome: await working };
  });
  if (result === undefined) throw new Error("the race never ran");
  return result;
}
