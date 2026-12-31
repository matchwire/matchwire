import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

// RETURNING samples the database clock after any wait for a row lock.
export const writeTime = sql<string>`to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * Schema-agnostic Drizzle client parameter type: the shared alias
 * for functions that accept any schema's Database (production client,
 * cross-schema test client, or test double): every query type-checks through
 * the table objects it imports, so nothing depends on the schema generic.
 * Deliberately distinct from `Database` in `client.ts` (the schema-CONCRETE
 * production client type) — do not merge them.
 */
// biome-ignore lint/suspicious/noExplicitAny: accept any schema's Database (nothing here depends on the schema shape).
export type AnyDb = NodePgDatabase<any>;
/** The transaction handed to {@link withTransaction}'s callback. */
export type Transaction = Parameters<Parameters<AnyDb["transaction"]>[0]>[0];

/**
 * A database handle that is NOT an open transaction. A drizzle transaction is
 * structurally an {@link AnyDb} (it extends the database class), so `AnyDb`
 * alone cannot refuse one; `rollback` is the one member a transaction has and
 * a database lacks, and pinning it absent is what makes the refusal a type
 * error. The outermost writers whose tail runs AFTER their own commit (the
 * post-commit notifications and the pair-milestone announcement) take this,
 * so a caller cannot hand them a transaction-typed value and have that tail
 * ride inside it — a composite writer uses their `…InTx` halves instead. The
 * limit: `AnyDb` itself is admitted (an `AnyDb`-typed value has no
 * `rollback`), so a forwarding layer keeps the concrete `Database` or this
 * type and never widens to `AnyDb`.
 */
export type OuterDb = AnyDb & { readonly rollback?: never };

/**
 * The data layer's transaction choke point: run `fn` inside a transaction.
 *
 * Also accepts a {@link Transaction}: a composite choke point (e.g.
 * `saveIntent`) can run another choke point inside ITS transaction — the
 * inner call becomes a savepoint, so the inner failure rolls back to it
 * without discarding the outer transaction.
 */
export async function withTransaction<T>(
  db: AnyDb | Transaction,
  fn: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return await db.transaction(async (tx) => await fn(tx));
}
