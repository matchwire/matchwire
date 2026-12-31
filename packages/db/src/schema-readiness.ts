import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MigrationJournal } from "@matchwire/edition";
import { inspectMigrations, readProof, validateProof } from "./migration-compatibility";
import { sql } from "drizzle-orm";
import type { AnyDb } from "./transaction";

/**
 * Whether the database has caught up with the migrations THIS build ships —
 * the predicate a long-lived process that does not migrate needs before it
 * touches an application table.
 *
 * Only the `backend` service carries `preDeployCommand`
 * (`railway/backend.json` → `pnpm run railway:predeploy`); the `worker`
 * service (`railway/worker.json`) has none, and both deploy at once. In a
 * freshly created environment — a per-PR preview, a new region — the worker
 * therefore reaches its first application query while the backend's
 * migrations are still running, gets `relation ... does not exist`, exits,
 * and `restartPolicyType: ON_FAILURE` restarts it into the same wall until
 * the migrations land. A crash loop is a defensible way to wait, but it
 * reports every turn as a production error. Waiting here does the same
 * waiting silently, and still fails loudly if the migrations never arrive.
 *
 * Ordinary journals use the latest applied timestamp. A consolidated
 * journal shares that timestamp with its predecessor, so prove the ordered
 * receipts and required objects together in a single database snapshot.
 *
 * `pnpm db:migrate` runs one journal per package, core first, each against
 * its own bookkeeping table (drizzle's migrator compares one journal to one
 * table, so two journals sharing a table would skip each other's entries).
 * The core journal is this package's own and is read from disk here; a later
 * journal belongs to a package the AGPL core must not import — today
 * `@matchwire/ee`, which loads at runtime through `MW_EE_MODULE` and is never
 * a package dependency (ADR-0037). Such a journal reaches the gate as DATA
 * instead, through the edition seam's migration-journal slot, which is why
 * {@link waitForMigrations} takes its table and its target rather than
 * finding them itself.
 */

/** Drizzle's default bookkeeping schema/table for the core journal. */
const CORE_MIGRATIONS_TABLE = "drizzle.__drizzle_migrations";

/** What the core journal is called in this seam's log and throw lines. */
const CORE_JOURNAL_NAME = "core";

const here = dirname(fileURLToPath(import.meta.url));

/** One drizzle journal, as the gate needs to see it. */
export interface MigrationJournalRef extends MigrationJournal {
  /** Names the journal in the log and the throw — `core`, `@matchwire/ee`. */
  name: string;
}

/**
 * `when` of the last entry in the core journal — the build-time constant the
 * database is compared against. The journal sits one level above both the
 * bundled `dist/index.js` and this source file, so the same relative path
 * resolves under tsup and under vitest.
 */
export function lastShippedCoreMigration(
  journalPath = join(here, "..", "drizzle", "meta", "_journal.json"),
): number {
  return lastJournalEntry(journalPath);
}

/**
 * `when` of the last entry in any drizzle journal file — the same read the
 * core does, exported so a package whose journal the core must not import can
 * compute its own target and hand it over as data.
 */
export function lastJournalEntry(journalPath: string): number {
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries?: { when: number }[];
  };
  const entries = journal.entries ?? [];
  const last = entries.at(-1);
  if (last === undefined) {
    throw new Error(`migration journal has no entries: ${journalPath}`);
  }
  return last.when;
}

/**
 * Split `schema.table` into two identifiers, refusing anything else.
 *
 * A table name is an identifier, not a value, so it cannot be bound as a
 * parameter and has to be interpolated. Every caller today passes a constant,
 * but one of them passes a constant that arrives across the edition seam from
 * a module this package never sees — so the shape is checked here rather than
 * trusted, and the check is what makes the interpolation below readable as
 * safe.
 */
function splitQualified(table: string): [string, string] {
  const parts = table.split(".");
  const [schema, name] = parts;
  const isUnqualified = parts.length !== 2 || schema === undefined || name === undefined;
  if (isUnqualified) {
    throw new Error(`migration bookkeeping table must be qualified as schema.table: ${table}`);
  }
  for (const part of parts) {
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(part)) {
      throw new Error(`migration bookkeeping table is not a plain identifier: ${table}`);
    }
  }
  return [schema, name];
}

/**
 * Whether every entry in `journal` up to its `through` is applied.
 *
 * Two statements, not one: a relation named in `FROM` is resolved while the
 * statement is PARSED, so a guard in the same query's `WHERE` never runs on
 * the untouched database this seam exists for — the parse raises first.
 * `to_regclass` answers NULL for an absent relation instead of raising, so
 * the first statement turns "no bookkeeping table yet" into a plain `false`
 * rather than an exception to classify. The table itself is created ahead of
 * the migration transaction, so it can also stand there empty: `MAX` of no
 * rows is NULL, the comparison is NULL, and `COALESCE` reads that as not yet.
 */
export async function migrationsApplied(db: AnyDb, journal: MigrationJournalRef): Promise<boolean> {
  const [schema, table] = splitQualified(journal.table);
  if (journal.compatibility !== undefined) {
    const proof = validateProof(journal.compatibility, journal.through);
    const applied = await db.transaction((tx) => inspectMigrations(tx, journal.table, proof), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
    return applied === proof.entries.length;
  }
  const present = await db.execute(
    sql`SELECT to_regclass(${journal.table}) IS NOT NULL AS "present"`,
  );
  if ((present.rows.at(0) as { present?: boolean } | undefined)?.present !== true) return false;
  const result = await db.execute(sql`
    SELECT COALESCE(MAX(created_at) >= ${journal.through}, false) AS "applied"
    FROM ${sql.identifier(schema)}.${sql.identifier(table)}
  `);
  const row = result.rows.at(0) as { applied?: boolean } | undefined;
  return row?.applied === true;
}

export async function coreMigrationsApplied(db: AnyDb, through: number): Promise<boolean> {
  return migrationsApplied(db, {
    name: CORE_JOURNAL_NAME,
    table: CORE_MIGRATIONS_TABLE,
    through,
  });
}

/** The seams {@link waitForMigrations} takes so its clock is testable. */
export interface WaitForMigrationsOptions {
  /** Give up after this long and throw. */
  timeoutMs?: number;
  /** Gap between attempts. */
  pollMs?: number;
  logger?: { info(message: string): void };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface WaitForCoreMigrationsOptions extends WaitForMigrationsOptions {
  /** The journal's last `when`; defaults to this build's journal. */
  through?: number;
}

/** One minute of migrations is normal; ten means nobody is coming. */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_POLL_MS = 2_000;

/**
 * Block until {@link migrationsApplied} is true for `journal`, or throw once
 * the deadline passes. The throw is the honest end of the wait: a database
 * that is still unmigrated after ten minutes is a broken deployment, and a
 * process that kept polling would hide it — as would one that shrugged and
 * carried on, which is the shape that turns a single misconfigured
 * environment into a standing error every time a job touches the tables that
 * journal creates.
 */
export async function waitForMigrations(
  db: AnyDb,
  journal: MigrationJournalRef,
  options: WaitForMigrationsOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const now = options.now ?? (() => Date.now());
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutMs;
  let waited = false;
  while (true) {
    if (await migrationsApplied(db, journal)) {
      if (waited) {
        options.logger?.info(`${journal.name} migrations applied — continuing boot`);
      }
      return;
    }
    if (now() >= deadline) {
      throw new Error(
        `${journal.name} migrations still not applied after ${timeoutMs}ms (waiting for journal entry ${journal.through})`,
      );
    }
    if (!waited) {
      waited = true;
      options.logger?.info(
        `waiting for ${journal.name} migrations (journal entry ${journal.through}); the migrating service has not finished yet`,
      );
    }
    await sleep(pollMs);
  }
}

export async function waitForCoreMigrations(
  db: AnyDb,
  options: WaitForCoreMigrationsOptions = {},
): Promise<void> {
  const folder = process.env.MW_DB_MIGRATIONS_DIR ?? join(here, "..", "drizzle");
  const path = join(folder, "meta", "_journal.json");
  const { entries } = JSON.parse(readFileSync(path, "utf8")) as {
    entries: { tag: string; when: number }[];
  };
  const through = options.through ?? entries.at(-1)?.when;
  if (through === undefined) throw new Error(`migration journal has no entries: ${path}`);
  return waitForMigrations(
    db,
    {
      name: CORE_JOURNAL_NAME,
      table: CORE_MIGRATIONS_TABLE,
      through,
      compatibility: readProof(
        folder,
        entries.map(({ tag, when }) => ({ tag, when })),
      ),
    },
    options,
  );
}
