import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import {
  coreMigrationsApplied,
  lastShippedCoreMigration,
  waitForCoreMigrations,
} from "./schema-readiness";
import { acquireMigrationReplayLock, createScratchDb, replayMigrations } from "./testing/harness";

/**
 * MATCHWIRE-WORKER-4F: the worker service carries no preDeployCommand, so in
 * a freshly created environment it reached an EMPTY database — not a database
 * one table short — and every application query raised "relation does not
 * exist". The predicate is therefore exercised against a real empty database
 * first, then against one whose chain stops short of this build's journal,
 * and only then against a fully migrated one.
 */

const here = dirname(fileURLToPath(import.meta.url));
const drizzleDir = join(here, "..", "drizzle");

// This file's tests run the role migrations, so the file holds the replay
// lock while they run. It waits for the lock where no time limit runs.
let releaseReplayLock: () => Promise<void>;
beforeAll(async () => {
  releaseReplayLock = await acquireMigrationReplayLock();
}, 0);
afterAll(() => releaseReplayLock());

describe("the worker's migration gate against a real database", () => {
  it("reads an untouched database as not ready instead of raising, then lets a caught-up one through", async () => {
    const scratch = await createScratchDb("readiness");
    onTestFinished(() => scratch.drop());
    const { pool } = scratch;
    const db = drizzle(pool);
    const shipped = lastShippedCoreMigration();

    // Nothing at all — no `drizzle` schema, no bookkeeping table. The
    //    query the worker runs must answer, not throw: this is the state the
    //    crash loop was reporting as a production error.
    await expect(coreMigrationsApplied(db, shipped)).resolves.toBe(false);

    await pool.query(
      "CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations (created_at bigint)",
    );
    const through = 100;
    await expect(coreMigrationsApplied(db, through)).resolves.toBe(false);
    for (const when of [through - 1, through, through + 1]) {
      await pool.query("TRUNCATE drizzle.__drizzle_migrations");
      await pool.query("INSERT INTO drizzle.__drizzle_migrations VALUES ($1)", [when]);
      await expect(coreMigrationsApplied(db, through)).resolves.toBe(when >= through);
    }
  });

  it("lets the worker boot after the real journal runs from scratch", async () => {
    const fresh = await createScratchDb("worker");
    try {
      const db = drizzle(fresh.pool);
      const shipped = lastShippedCoreMigration();
      await replayMigrations(db, drizzleDir);
      await expect(coreMigrationsApplied(db, shipped)).resolves.toBe(true);
      // The wait is then a no-op — the ordinary boot pays nothing for the gate.
      await expect(waitForCoreMigrations(db, { timeoutMs: 0, pollMs: 0 })).resolves.toBeUndefined();
    } finally {
      await fresh.drop();
    }
  }, 180_000);
});
