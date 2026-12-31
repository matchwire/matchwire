import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DrizzleQueryError } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool, type PoolClient } from "pg";
import { inspectMigrations, migrationHistoryDigest, readProof } from "../migration-compatibility";

/**
 * The package's `db:migrate`: drizzle-orm's migrator — the function
 * drizzle-kit's `migrate` command wraps — between a report of the database's state
 * before applying and a report of the failing statement after.
 *
 * drizzle-kit's `migrate` command draws the migrator under a spinner whose
 * rejected frame is the same `applying migrations...` line, and exits 1
 * before its own error handler runs, so a deploy log ends there with no
 * reason. This script keeps the migrator's semantics — every pending entry
 * in ONE transaction, the same `drizzle.__drizzle_migrations` bookkeeping,
 * the same journal order — and adds only what the log needs: the latest
 * applied tag and the pending tags up front, Postgres NOTICEs forwarded,
 * and on failure the tag, the statement's position, the Postgres error
 * fields, the statement text and the state after rollback.
 *
 * Imports only local code, `node:*`, `drizzle-orm`, `zod` and `pg`: the journal and its SQL
 * are the whole input, so no workspace package has to be built first (the
 * pg18 lane in ci.yml and the deploy-prod migrate job rely on that).
 * `MW_DB_MIGRATIONS_DIR` points it at another journal (the tests' fixtures).
 * The connection string is never printed — a failure names the error's
 * message, not the URL.
 */

/** drizzle.config.ts's fallback, so a bare local run reaches the compose database. */
export const DEFAULT_DATABASE_URL = "postgresql://matchwire:matchwire@localhost:5432/matchwire";

/** The marker drizzle-kit writes between statements; the migrator splits on it verbatim. */
export const STATEMENT_BREAKPOINT = "--> statement-breakpoint";

export interface JournalEntry {
  readonly tag: string;
  /** The journal's `when`: the migrator's `folderMillis`, the bookkeeping row's `created_at`. */
  readonly when: number;
  /** sha256 of the whole file — the migrator's `hash`, what the bookkeeping row stores. */
  readonly hash: string;
  /** The file split on the breakpoint marker, each piece run as-is (no trimming). */
  readonly statements: readonly string[];
}

/** One row of `drizzle.__drizzle_migrations`; pg returns `bigint` as text. */
export interface BookkeepingRow {
  readonly hash: string;
  readonly created_at: string | number | null;
}

export interface StatementLocation {
  readonly tag: string;
  /** 1-based position inside the entry. */
  readonly index: number;
  readonly count: number;
}

/**
 * The journal the way the migrator reads it (`readMigrationFiles`): entries
 * in journal order, each file split on the breakpoint and hashed whole.
 * Read here as well so the report can name tags — the migrator keeps none.
 */
export function readJournal(folder: string): JournalEntry[] {
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
    entries: ReadonlyArray<{ tag: string; when: number }>;
  };
  return journal.entries.map(({ tag, when }) => {
    const text = readFileSync(join(folder, `${tag}.sql`), "utf8");
    return {
      tag,
      when,
      hash: createHash("sha256").update(text).digest("hex"),
      statements: text.split(STATEMENT_BREAKPOINT),
    };
  });
}

/** The migrator's own predicate: an entry is pending when its `when` is past the latest row. */
export function pendingEntries(
  entries: readonly JournalEntry[],
  latest: BookkeepingRow | undefined,
): JournalEntry[] {
  if (latest === undefined) return [...entries];
  const appliedAt = Number(latest.created_at);
  return entries.filter((entry) => appliedAt < entry.when);
}

/**
 * The tag the latest bookkeeping row stands for: the entry whose file hash
 * the row stores, else the entry whose `when` the row's `created_at` is (a
 * file edited after it was applied — the migrator never compares hashes, so
 * the row still stands for that tag), else a description of the row (a
 * foreign journal). Display only; pending is decided by `when` alone.
 */
export function latestAppliedTag(
  latest: BookkeepingRow | undefined,
  entries: readonly JournalEntry[],
): string {
  if (latest === undefined) return "(none)";
  const byHash = entries.find((candidate) => candidate.hash === latest.hash);
  if (byHash !== undefined) return byHash.tag;
  const appliedAt = Number(latest.created_at);
  const byWhen = entries.find((candidate) => candidate.when === appliedAt);
  if (byWhen !== undefined) return `${byWhen.tag} (file changed since it was applied)`;
  return `hash not in journal (created_at=${String(latest.created_at)}, hash=${latest.hash.slice(0, 12)})`;
}

/**
 * Which entry and position a failed query came from. The migrator runs each
 * split piece through `sql.raw`, so the error's query IS the piece, byte for
 * byte; entries are searched in journal order, which is the order they ran.
 * `undefined` for a query that is no journal statement — the migrator's own
 * bookkeeping insert or transaction control.
 */
export function locateStatement(
  query: string,
  entries: readonly JournalEntry[],
): StatementLocation | undefined {
  for (const entry of entries) {
    const index = entry.statements.indexOf(query);
    if (index !== -1) return { tag: entry.tag, index: index + 1, count: entry.statements.length };
  }
  return undefined;
}

/** The fields pg's `DatabaseError` carries, in the order a reader wants them. */
const PG_ERROR_FIELDS = [
  "code",
  "message",
  "detail",
  "hint",
  "position",
  "where",
  "schema",
  "table",
  "column",
  "constraint",
] as const;

export function formatPgError(cause: unknown): string[] {
  if (typeof cause !== "object" || cause === null) return [`cause=${String(cause)}`];
  const record = cause as Record<string, unknown>;
  const lines: string[] = [];
  for (const field of PG_ERROR_FIELDS) {
    const value = record[field];
    if (value === undefined || value === null || value === "") continue;
    lines.push(`${field}=${String(value)}`);
  }
  if (lines.length === 0) lines.push(`cause=${describeError(cause)}`);
  return lines;
}

/** Name and message only — never the error object, whose fields could carry the URL. */
export function describeError(error: unknown): string {
  if (error instanceof AggregateError) {
    const inner = error.errors.map(describeError).join("; ");
    return `${error.name}: ${error.message} [${inner}]`;
  }
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/** The journal to apply: this package's `drizzle/`, or the directory the test seam names. */
export function migrationsFolder(): string {
  return (
    process.env.MW_DB_MIGRATIONS_DIR ??
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "drizzle")
  );
}

/**
 * The bookkeeping's latest row. A fresh database has no table yet — that
 * reads as "nothing applied"; the migrator creates the schema and the table
 * itself, so no DDL (and no "already exists, skipping" NOTICE) is issued here.
 */
async function readLatest(pool: PoolClient): Promise<BookkeepingRow | undefined> {
  const table = await pool.query<{ exists: string | null }>(
    "select to_regclass('drizzle.__drizzle_migrations') as exists",
  );
  if (table.rows[0]?.exists == null) return undefined;
  const { rows } = await pool.query<BookkeepingRow>(
    "select hash, created_at from drizzle.__drizzle_migrations order by created_at desc limit 1",
  );
  return rows[0];
}

/** A reporting failure cannot roll back a completed migration. */
async function reportHistory(client: PoolClient): Promise<void> {
  try {
    const { rows } = await client.query<{ created_at: string | null; hash: string }>(
      "SELECT created_at::text, hash FROM drizzle.__drizzle_migrations ORDER BY id",
    );
    console.log(`migration history: count=${rows.length} sha256=${migrationHistoryDigest(rows)}`);
  } catch {
    console.warn("migration history unavailable");
  }
}

async function reportFailure(
  error: unknown,
  pending: readonly JournalEntry[],
  entries: readonly JournalEntry[],
  pool: PoolClient,
  transition: boolean,
): Promise<void> {
  if (error instanceof DrizzleQueryError) {
    const location = locateStatement(error.query, pending);
    if (location === undefined) {
      console.error(
        "migration failed in a migrator statement (bookkeeping), not a journal statement",
      );
    } else {
      console.error(
        `migration failed: ${location.tag} statement ${location.index}/${location.count}`,
      );
    }
    for (const line of formatPgError(error.cause)) {
      if (!transition || line.startsWith("code=")) console.error(line);
    }
    // Display only: the split piece keeps its leading newline, which the
    // match above needs and the log does not.
    console.error("statement:");
    console.error(error.query.trimStart());
  } else {
    console.error(`migration failed: ${describeError(error)}`);
  }
  try {
    const latest = await readLatest(pool);
    console.error(`after rollback: latest applied ${latestAppliedTag(latest, entries)}`);
  } catch (readError) {
    console.error(`after rollback: bookkeeping unreadable (${describeError(readError)})`);
  }
}

export async function runMigrations(connectionString: string, folder: string): Promise<number> {
  // One connection, like drizzle-kit's own pool: the URL's own `sslmode`
  // and the rest of the connection behaviour stay exactly what they were.
  const pool = new Pool({
    connectionString,
    max: 1,
  });
  let client: PoolClient | undefined;
  try {
    const entries = readJournal(folder);
    const proof = readProof(folder, entries);
    client = await pool.connect();
    console.log(`journal: ${entries.length} entries, last ${entries.at(-1)?.tag ?? "(empty)"}`);
    let pending: JournalEntry[];
    if (proof) {
      await client.query("SELECT pg_advisory_lock(hashtext('drizzle.__drizzle_migrations'))");
      const applied = await inspectMigrations(
        drizzle(client),
        "drizzle.__drizzle_migrations",
        proof,
      );
      pending = entries.slice(applied);
      console.log(`verified through: ${entries[applied - 1]?.tag ?? "(none)"}`);
    } else {
      client.on("notice", (notice) => {
        console.log(`notice: ${notice.message}`);
      });
      const latest = await readLatest(client);
      console.log(`latest applied: ${latestAppliedTag(latest, entries)}`);
      pending = pendingEntries(entries, latest);
    }
    if (pending.length === 0) {
      console.log("pending: nothing pending");
      if (!proof) await reportHistory(client);
      return 0;
    }
    console.log(`pending: ${pending.length} — ${pending.map((entry) => entry.tag).join(", ")}`);
    try {
      await migrate(drizzle(client), { migrationsFolder: folder });
    } catch (error) {
      await reportFailure(error, pending, entries, client, !!proof);
      return 1;
    }
    console.log(`applied ${pending.length} migrations, now at ${pending[pending.length - 1]?.tag}`);
    if (!proof) await reportHistory(client);
    return 0;
  } catch (error) {
    console.error(`migration failed: ${describeError(error)}`);
    return 1;
  } finally {
    // Close the session on every path, releasing its advisory lock even after rollback.
    client?.release(true);
    await pool.end();
  }
}

// Import-safe entry point: the unit test imports the pure helpers above
// without opening a connection.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runMigrations(
    process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    migrationsFolder(),
  );
}
