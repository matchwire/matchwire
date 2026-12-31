import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool } from "pg";

/**
 * A connection of the pool was asked for from inside a transaction of the
 * same pool. Enough of these at once and every connection is held by a
 * transaction that waits for one more: the pool stops. The message names the
 * entrance and nothing a caller passed.
 */
export class PoolReentryError extends Error {
  constructor() {
    super(
      "pool connection requested inside a transaction of the same pool: read through the transaction's handle",
    );
    this.name = "PoolReentryError";
  }
}

/** The pools with a transaction open in the current asynchronous context. */
const openTransactions = new AsyncLocalStorage<ReadonlySet<object>>();

const NONE: ReadonlySet<object> = new Set();

/** What turns the guard on: the integration lanes pin it, nothing else sets it. */
export function poolReentryGuardEnabled(): boolean {
  return process.env.MW_POOL_REENTRY_GUARD === "1";
}

type Transact = (fn: (tx: unknown) => Promise<unknown>, config?: unknown) => Promise<unknown>;
type Connect = (callback?: (error: Error) => void) => unknown;

/**
 * Make `pool` refuse a connection asked for inside a transaction `db` opened
 * on it. The transaction's callback runs in a context that names the pool,
 * and `connect` — which a query on the outer handle, a second transaction on
 * it and a bare `pool.query` all go through — reads that context before it
 * queues. The transaction's own handle (savepoints included) holds its
 * connection already and never reaches `connect`. The context names pools,
 * so a connection of ANOTHER pool is not this pool's second one.
 *
 * Work started inside the callback and left running keeps the context after
 * the commit: reaching the pool from there is refused too. Nothing lifts the
 * mark — a caller that plays a second party holds a second pool.
 */
export function guardPoolReentry(pool: Pool, db: { transaction: unknown }): void {
  const transaction = (db.transaction as Transact).bind(db);
  db.transaction = ((fn, config) =>
    transaction((tx) => {
      const open = openTransactions.getStore() ?? NONE;
      return openTransactions.run(new Set([...open, pool]), () => fn(tx));
    }, config)) satisfies Transact;

  const connect = (pool.connect as Connect).bind(pool);
  (pool as { connect: unknown }).connect = ((callback) => {
    if (openTransactions.getStore()?.has(pool) !== true) return connect(callback);
    const error = new PoolReentryError();
    if (callback === undefined) return Promise.reject(error);
    callback(error);
    return undefined;
  }) satisfies Connect;
}
