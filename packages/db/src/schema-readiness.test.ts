import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  lastShippedCoreMigration,
  migrationsApplied,
  waitForCoreMigrations,
  waitForMigrations,
} from "./schema-readiness";
import type { AnyDb } from "./transaction";

/**
 * The failure this seam answers (MATCHWIRE-WORKER-4F): the worker service has
 * no preDeployCommand, so in a freshly created environment it reaches the
 * database while the migrating service is still running the chain. What
 * matters here is that it WAITS instead of throwing, and that it still throws
 * when nobody ever migrates. Whether the predicate reads a real database
 * correctly is the integration test's question.
 */

const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function journalFile(entries: { when: number }[]): string {
  const dir = mkdtempSync(join(tmpdir(), "schema-readiness-journal-"));
  dirs.push(dir);
  const path = join(dir, "_journal.json");
  writeFileSync(path, JSON.stringify({ version: "7", dialect: "postgresql", entries }));
  return path;
}

/**
 * A database that answers `answers[n]` to the nth readiness attempt, and
 * `false` once the script runs out. Each attempt is two statements — the
 * `to_regclass` presence probe, then the applied-through comparison — so the
 * fake alternates; the bookkeeping table is always present here, because its
 * absence is exactly what the integration test drives.
 */
function fakeDb(answers: boolean[]): { db: AnyDb; attempts: () => number } {
  let attemptCount = 0;
  let probing = true;
  const execute = vi.fn(async () => {
    if (probing) {
      probing = false;
      return { rows: [{ present: true }] };
    }
    probing = true;
    const applied = answers[attemptCount] ?? false;
    attemptCount += 1;
    return { rows: [{ applied }] };
  });
  return { db: { execute } as unknown as AnyDb, attempts: () => attemptCount };
}

describe("lastShippedCoreMigration", () => {
  it("reads the newest journal entry's `when` — the value drizzle stores as `created_at`", () => {
    expect(lastShippedCoreMigration(journalFile([{ when: 1 }, { when: 42 }]))).toBe(42);
  });

  it("names an empty journal rather than reporting every database as caught up", () => {
    expect(() => lastShippedCoreMigration(journalFile([]))).toThrow(/no entries/);
  });

  it("finds this build's own journal without being told where it is", () => {
    expect(lastShippedCoreMigration()).toBeGreaterThan(0);
  });
});

describe("waitForCoreMigrations", () => {
  beforeEach(() => {
    const folder = mkdtempSync(join(tmpdir(), "ordinary-journal-"));
    dirs.push(folder);
    mkdirSync(join(folder, "meta"));
    writeFileSync(
      join(folder, "meta", "_journal.json"),
      JSON.stringify({ entries: [{ tag: "ordinary", when: 42 }] }),
    );
    vi.stubEnv("MW_DB_MIGRATIONS_DIR", folder);
  });

  it("returns without sleeping when the chain is already applied", async () => {
    const sleep = vi.fn(async () => {});
    const { db, attempts } = fakeDb([true]);
    await waitForCoreMigrations(db, { through: 42, sleep, now: () => 0 });
    expect(sleep).not.toHaveBeenCalled();
    expect(attempts()).toBe(1);
  });

  it("waits through an unmigrated database and continues once the chain lands", async () => {
    const sleep = vi.fn(async () => {});
    const logger = { info: vi.fn() };
    const { db, attempts } = fakeDb([false, false, true]);
    await waitForCoreMigrations(db, {
      through: 42,
      sleep,
      logger,
      now: () => 0,
      timeoutMs: 1_000,
      pollMs: 5,
    });
    expect(attempts()).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(5);
    // One line on the way in and one on the way out: a loop that logged every turn would fill the
    // log with noise.
    expect(logger.info).toHaveBeenCalledTimes(2);
  });

  it("throws at the deadline, so a deployment that never migrates stays loud", async () => {
    const sleep = vi.fn(async () => {});
    let clock = 0;
    const { db } = fakeDb([]);
    await expect(
      waitForCoreMigrations(db, {
        through: 42,
        sleep,
        timeoutMs: 10,
        pollMs: 5,
        now: () => {
          clock += 6;
          return clock;
        },
      }),
    ).rejects.toThrow(/still not applied after 10ms/);
  });
});

describe("migrationsApplied against a journal that is not the core's", () => {
  /** Captures the SQL each statement carries, so the FROM clause is readable. */
  function recordingDb(): { db: AnyDb; queries: () => string[] } {
    const queries: string[] = [];
    let probing = true;
    const execute = vi.fn(async (query: { queryChunks?: unknown[] }) => {
      queries.push(JSON.stringify(query));
      if (probing) {
        probing = false;
        return { rows: [{ present: true }] };
      }
      probing = true;
      return { rows: [{ applied: true }] };
    });
    return { db: { execute } as unknown as AnyDb, queries: () => queries };
  }

  it("reads the bookkeeping table it is handed, not the core's", async () => {
    const { db, queries } = recordingDb();
    await expect(
      migrationsApplied(db, {
        name: "@matchwire/ee",
        table: "drizzle.__drizzle_migrations_ee",
        through: 42,
      }),
    ).resolves.toBe(true);
    expect(queries().join(" ")).toContain("__drizzle_migrations_ee");
    expect(queries().join(" ")).not.toContain('"__drizzle_migrations"');
  });

  // The table name is an identifier, so it cannot be bound as a parameter and
  // has to be interpolated; it also arrives from a module this package never
  // imports. Refusing anything that is not two plain identifiers is what makes
  // that interpolation safe, and it fails at the gate rather than inside a
  // statement nobody would read again.
  it.each([
    ["not qualified", "__drizzle_migrations_ee"],
    ["three parts", "a.b.c"],
    ["quotes its own way out", 'drizzle."x"; DROP TABLE users; --'],
    ["empty", ""],
  ])("refuses a bookkeeping table that is %s", async (_label, table) => {
    const { db } = recordingDb();
    await expect(migrationsApplied(db, { name: "ee", table, through: 1 })).rejects.toThrow(
      /bookkeeping table/,
    );
  });
});

describe("waitForMigrations", () => {
  it("names the journal it is waiting on, so two chains are told apart in one boot log", async () => {
    const sleep = vi.fn(async () => {});
    const logger = { info: vi.fn() };
    const { db } = fakeDb([false, true]);
    await waitForMigrations(
      db,
      { name: "@matchwire/ee", table: "drizzle.__drizzle_migrations_ee", through: 7 },
      { sleep, logger, now: () => 0, timeoutMs: 1_000, pollMs: 5 },
    );
    expect(logger.info.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining("waiting for @matchwire/ee migrations (journal entry 7)"),
      expect.stringContaining("@matchwire/ee migrations applied"),
    ]);
  });

  it("throws under that name at the deadline — a chain that never arrives fails the boot, it does not become a job error every ten minutes", async () => {
    let clock = 0;
    const { db } = fakeDb([]);
    await expect(
      waitForMigrations(
        db,
        { name: "@matchwire/ee", table: "drizzle.__drizzle_migrations_ee", through: 7 },
        {
          sleep: vi.fn(async () => {}),
          timeoutMs: 10,
          pollMs: 5,
          now: () => {
            clock += 6;
            return clock;
          },
        },
      ),
    ).rejects.toThrow(/@matchwire\/ee migrations still not applied after 10ms/);
  });
});
