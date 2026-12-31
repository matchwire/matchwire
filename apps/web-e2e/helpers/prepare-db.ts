import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// The between-run reset truncates the SAME list the @matchwire/db harness
// resets between tests — one list, not a mirror that drifts.
import { APP_TABLES } from "@matchwire/db/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { runMigrations } from "graphile-worker";
import { Client, escapeIdentifier, Pool } from "pg";
import { ADMIN_DATABASE_URL, E2E_DATABASE_NAME, E2E_DATABASE_URL } from "./db.ts";

/**
 * Prepare the dedicated e2e database: create it when missing, apply
 * the @matchwire/db migrations plus the opt-in ParadeDB BM25 index (the
 * infra Postgres is ParadeDB per ADR-0055, and the room's match band runs
 * the real match engine), install the graphile_worker schema, and truncate
 * the app tables so every run starts clean. Idempotent — safe to run both as
 * the standalone `db:prepare` pre-step (CI runs it before Playwright
 * so the prod-bundle webServer never boots against a missing database) and
 * again from global-setup.ts on every run. The organization itself is NOT
 * seeded here — the bootstrap project first proves the no-org sign-in error,
 * then seeds explicitly because the product path never
 * auto-creates a organization).
 *
 * Prepare one database at a time. Migrations 0006 and 0084 create and drop two
 * roles that all databases of the server share, and two first preparations at
 * once can deadlock on them.
 */

export interface E2eDatabaseTarget {
  name: string;
  url: string;
}

export async function prepareE2eDatabase(
  // Default: the pinned-lane database. The pinless regression lane
  // passes its own `mw_e2e_<port>` twin (helpers/db.ts) — same idempotent
  // preparation, different database.
  target: E2eDatabaseTarget = { name: E2E_DATABASE_NAME, url: E2E_DATABASE_URL },
): Promise<void> {
  const admin = new Client({ connectionString: ADMIN_DATABASE_URL });
  await admin.connect();
  try {
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [
      target.name,
    ]);
    if (rowCount === 0) {
      // CREATE DATABASE cannot take the identifier as a $1 parameter — quote
      // it so a future non-constant target.name cannot break the DDL.
      await admin.query(`CREATE DATABASE ${escapeIdentifier(target.name)}`);
    }
  } finally {
    await admin.end();
  }

  // @matchwire/db ships its migrations in its package `drizzle/` dir; the
  // workspace symlink under our node_modules points straight at it (this
  // helper lives one level below the package root, hence the `..`).
  const here = dirname(fileURLToPath(import.meta.url));
  const dbPackage = join(here, "..", "node_modules", "@matchwire", "db");
  const pool = new Pool({ connectionString: target.url });
  // graphile-worker's runMigrations warns on pools without pool AND
  // per-client error handlers; this pool is setup-scoped, so a log suffices.
  pool.on("error", (error) => console.error("e2e setup pool error:", error));
  pool.on("connect", (client) => {
    client.on("error", (error) => console.error("e2e setup client error:", error));
  });
  try {
    await migrate(drizzle(pool), { migrationsFolder: join(dbPackage, "drizzle") });
    // Opt-in BM25 index (deliberately outside the drizzle chain — it needs
    // ParadeDB); the harness applies the same file to its template database.
    await pool.query(readFileSync(join(dbPackage, "paradedb", "0001_bm25_index.sql"), "utf8"));
    // The `graphile_worker` schema must pre-exist: the web server's
    // ensureWorkerSchema() runs once at server-bundle load and only
    // warn-and-continues outside production, and Playwright may start the
    // webServer before this setup has created the database — so on a fresh
    // checkout the first sign-up would hit `schema "graphile_worker" does
    // not exist` inside the write choke points' raw SQL `add_job`.
    // Installing it here (same pattern as the @matchwire/db harness
    // template) makes the first run deterministic.
    await runMigrations({ pgPool: pool });
    await pool.query(`TRUNCATE ${APP_TABLES.join(", ")} RESTART IDENTITY CASCADE`);
  } finally {
    await pool.end();
  }
}
