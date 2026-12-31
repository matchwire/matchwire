import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { guardPoolReentry, poolReentryGuardEnabled } from "./pool-reentry";
import * as schema from "./schema";

export type Database = NodePgDatabase<typeof schema>;

/**
 * `DATABASE_URL` or throw: the one environment check used by the worker runner
 * and the WorkerUtils singleton (`@matchwire/jobs`) consume this instead of
 * re-implementing the same three lines.
 */
export function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not set");
  }
  return url;
}

let cached: Database | undefined;
let cachedPool: Pool | undefined;

/**
 * The one thing a lost connection writes: the error's code — Postgres's
 * SQLSTATE, or Node's for the socket — and never the error. A connection
 * error from Node carries the host and the port as own properties, and this
 * line is written by processes whose stderr names no address (the web
 * server's is held to that).
 */
function connectionLossLine(error: unknown): string {
  const code =
    typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return `[db] connection lost (${typeof code === "string" && /^\w+$/.test(code) ? code : "unknown"})`;
}

/**
 * Take the `error` of the pool and of every connection it opens, for the
 * connection's whole life. An `error` nobody listens for ends the process,
 * and pg-pool listens only while a connection waits in the pool: one lent out
 * for a transaction carries no listener of the library's at all. `connect` is
 * the one place that sees every connection the pool will ever open.
 *
 * The listeners take nothing a caller awaits — the work on a cut connection
 * is still rejected to its caller by the library. A connection that is cut
 * raises `error` more than once (the server's notice, then the socket's end)
 * and, while it waits, on the pool as well: it writes one line.
 */
function guardConnectionLoss(pool: Pool): void {
  const reported = new WeakSet<object>();
  const report = (connection: object | undefined, error: unknown) => {
    if (connection !== undefined) {
      if (reported.has(connection)) return;
      reported.add(connection);
    }
    console.error(connectionLossLine(error));
  };
  pool.on("connect", (client) => {
    client.on("error", (error) => report(client, error));
  });
  pool.on("error", (error, client) => report(client, error));
}

/**
 * How long a caller waits for a connection of the shared pool before the
 * library rejects it: `timeout exceeded when trying to connect` for a caller
 * queued behind the ten that are lent out, `Connection terminated due to
 * connection timeout` for one whose new connection did not open in time.
 * Without a bound, a pool whose every connection is held by work that waits
 * for one more never answers again; with it the waiters fail, their
 * transactions roll back and the connections return. One number for every
 * process, read from no environment variable.
 */
export const POOL_ACQUIRE_TIMEOUT_MS = 10_000;

/**
 * Build the shared pool and its Drizzle client: the acquire bound, the
 * connection-loss listeners and — only where the integration lanes turn it
 * on — the re-entry guard. `getDb()` is the one production caller; a test
 * hands a shorter bound to watch it fire.
 */
export function openSharedDb(
  connectionString: string,
  acquireTimeoutMs: number = POOL_ACQUIRE_TIMEOUT_MS,
): { db: Database; pool: Pool } {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: acquireTimeoutMs });
  guardConnectionLoss(pool);
  const db = drizzle(pool, { schema });
  if (poolReentryGuardEnabled()) guardPoolReentry(pool, db);
  return { db, pool };
}

/**
 * Lazily build the Drizzle client from `DATABASE_URL`. Lazy so importing the
 * schema/types never requires the env to be set (e.g. during a build).
 */
export function getDb(): Database {
  if (!cached) {
    const opened = openSharedDb(requireDatabaseUrl());
    cachedPool = opened.pool;
    cached = opened.db;
  }
  return cached;
}

/**
 * Close the cached pool and forget it (the next `getDb()` rebuilds from the
 * current `DATABASE_URL`). For test teardown and graceful shutdown — e.g. the
 * integration harness force-drops its per-file database, which would
 * otherwise kill this pool's connections mid-flight.
 */
export async function closeDb(): Promise<void> {
  const pool = cachedPool;
  cached = undefined;
  cachedPool = undefined;
  await pool?.end();
}
