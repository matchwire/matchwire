import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client, escapeIdentifier, Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { jobs, llmSpendLedger, organizationKnownNames, organizations } from "../schema";
import {
  acquireMigrationReplayLock,
  APP_TABLES,
  type CreateTestDbOptions,
  createScratchDb,
  createTestDb,
  dropDeadRuns,
  first,
  seedEngineExposure,
  seedJob,
  markRun,
  renameDatabase,
  type TestDb,
  testDatabaseLikePattern,
  templateDatabaseName,
  testDatabasePrefix,
  truncateAll,
  withAdmin,
} from "./harness";

// Deterministic teardown: dropping a per-file test database must
// never surface an unhandled FATAL 57P01 (the db-int CI flake).

function databaseNameOf(url: string): string {
  return new URL(url).pathname.slice(1);
}

async function databaseExists(name: string): Promise<boolean> {
  return withAdmin(async (admin) => {
    const { rows } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    return rows.length > 0;
  });
}

/** The names of the databases under `prefix`, sorted. */
async function databasesUnder(prefix: string): Promise<string[]> {
  return withAdmin(async (admin) => {
    const { rows } = await admin.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY datname",
      [testDatabaseLikePattern(prefix)],
    );
    return rows.map((row) => row.datname);
  });
}

// One guard sits behind both entrances. The graceful drop and the absorbed
// FORCE drop are asserted through the migrated clone and through the empty
// database alike; the FORCE backstop and the logged pool error run through
// the empty database alone, because both entrances end in the same teardown.
const openScratch = (options?: Pick<CreateTestDbOptions, "dropWaitMs">) =>
  createScratchDb("teardown", options);
const entrances = [
  ["createTestDb", (options?: Pick<CreateTestDbOptions, "dropWaitMs">) => createTestDb(options)],
  ["createScratchDb", openScratch],
] as const;

describe.each(entrances)("harness teardown through %s", (_entrance, open) => {
  // Raised budgets on the two path tests (this one and the FORCE backstop
  // below): the discrimination leans on latency, so they must absorb
  // pathological cluster contention (a concurrent foreign checkout's sweep
  // once pushed a single DROP DATABASE past 28 s) without becoming flakes
  // themselves.
  it("drop() holds while an extra connection lives, then completes via the graceful path", {
    timeout: 120_000,
  }, async () => {
    // The injected wait is so far above the graceful path's real latency
    // that the two completion paths cannot be confused: a backstop
    // completion must first exhaust the ~10 min wait, while a graceful one
    // lands inside the 60 s post-release bound even under contention that
    // collapses the rest of the lane (observed worst: ~28 s).
    const testDb = await open({ dropWaitMs: 600_000 });
    const name = databaseNameOf(testDb.url);

    const extra = new Client({ connectionString: testDb.url });
    const extraCodes: unknown[] = [];
    // Collect (never rethrow) error codes: the graceful-path proof below
    // asserts no FATAL 57P01 ever reached this client.
    extra.on("error", (error) => extraCodes.push((error as { code?: unknown }).code));
    await extra.connect();

    const dropped = testDb.drop();
    await sleep(500);
    // The extra backend is alive, so the bounded wait is still holding the DROP.
    expect(await databaseExists(name)).toBe(true);

    await extra.end();
    const released = Date.now();
    await dropped;
    // A poll regression that waits out the full window cannot sneak under
    // this: it would land ≥ ~10 min post-release, 10x the bound.
    expect(Date.now() - released).toBeLessThan(60_000);
    // The graceful path never FORCE-terminates a live backend — a 57P01
    // here could only mean the backstop fired.
    expect(extraCodes).not.toContain("57P01");
    expect(await databaseExists(name)).toBe(false);
  });

  it("absorbs a FORCE drop against an idle, un-ended pool without reproducing the CI crash", async () => {
    const testDb = await open();
    const name = databaseNameOf(testDb.url);

    // One query parks an idle client in the pool — the exact state of the
    // dying client in both failing CI jobs (_txStatus: 'I').
    await testDb.pool.query("SELECT 1");

    // Out-of-band FORCE drop WITHOUT ending the pool: the backend sends
    // FATAL 57P01 down the idle client's socket, pg-pool re-emits it as a
    // pool "error". Without the harness handlers this file fails with an
    // unhandled error — the red half of the repro.
    await withAdmin((admin) => admin.query(`DROP DATABASE ${name} WITH (FORCE)`));
    await sleep(500); // let the FATAL reach the idle client

    // Green half: no unhandled error was recorded, and teardown still works
    // (pool.end() completes; the DROP IF EXISTS inside is a no-op).
    await testDb.drop();
    expect(await databaseExists(name)).toBe(false);
  });
});

describe("harness teardown through createScratchDb alone", () => {
  it("drop() completes via the FORCE backstop when a connection never closes", {
    timeout: 120_000,
  }, async () => {
    // A small injected wait keeps the backstop path quick; the completion
    // bound is 120x that wait, so even the pathological contention above
    // cannot fail it while it still proves bounded completion.
    const testDb = await openScratch({ dropWaitMs: 500 });
    const name = databaseNameOf(testDb.url);

    const leaked = new Client({ connectionString: testDb.url });
    const leakedCodes: unknown[] = [];
    leaked.on("error", (error) => leakedCodes.push((error as { code?: unknown }).code));
    await leaked.connect();

    const started = Date.now();
    await testDb.drop();
    expect(Date.now() - started).toBeLessThan(60_000);
    // Positive proof the backstop, not a graceful close, completed the
    // drop: only FORCE terminates the leaked backend with FATAL 57P01.
    expect(leakedCodes).toContain("57P01");
    expect(await databaseExists(name)).toBe(false);
  });

  it("logs, never throws, a non-57P01 pool error", async () => {
    const testDb = await openScratch();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const synthetic = new Error("synthetic pool failure");
      testDb.pool.emit("error", synthetic);
      await sleep(50);
      expect(consoleError).toHaveBeenCalledWith("test db pool error:", synthetic);
    } finally {
      consoleError.mockRestore();
      await testDb.drop();
    }
  });
});

// Postgres refuses a forced drop (55006) when a backend it signalled has not
// left within five seconds. The refusal is stood in for here, on this
// database's statement only: making a real backend deaf to the signal needs a
// stopped server process, which a test cannot reach.
describe("forced drop refusal", () => {
  function refusal(code: string): Error {
    return Object.assign(new Error(`synthetic ${code}`), { code });
  }

  function standIn(
    name: string,
    answers: { drop: (sent: number) => Error | undefined; sessions?: Error },
  ) {
    const originalQuery = Pool.prototype.query;
    let sent = 0;
    const query = vi.spyOn(Pool.prototype, "query").mockImplementation(async function (
      this: Pool,
      ...args: unknown[]
    ) {
      const statement = args[0];
      if (typeof statement === "string" && statement.includes(name)) {
        if (statement.startsWith("DROP DATABASE ")) {
          sent += 1;
          const refused = answers.drop(sent);
          if (refused) throw refused;
        }
      } else if (
        answers.sessions &&
        typeof statement === "string" &&
        statement.includes("backend_type")
      ) {
        throw answers.sessions;
      }
      return Reflect.apply(originalQuery, this, args);
    } as typeof Pool.prototype.query);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    return {
      sent: () => sent,
      warnings: () => warn.mock.calls.map((call) => String(call[0])),
      restore() {
        query.mockRestore();
        warn.mockRestore();
      },
    };
  }

  /** The refused database is still there, and `drop()` ended its pool already. */
  async function discard(name: string): Promise<void> {
    await withAdmin((admin) => admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  }

  it("sends the drop again after one refusal and names who was still connected", {
    timeout: 120_000,
  }, async () => {
    const scratch = await createScratchDb("refusal", { dropWaitMs: 100 });
    const leaked = new Client({ connectionString: scratch.url });
    leaked.on("error", () => {});
    await leaked.connect();
    const { pid } = first(
      (await leaked.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows,
    );

    const postgres = standIn(scratch.name, {
      drop: (sent) => (sent === 1 ? refusal("55006") : undefined),
    });
    try {
      await scratch.drop();
      expect(postgres.sent()).toBe(2);
      const warnings = postgres.warnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(scratch.name);
      expect(warnings[0]).toContain("attempt 1 of 3");
      expect(warnings[0]).toContain(`"pid":${pid},"backend_type":"client backend"`);
      expect(warnings[0]).not.toContain("\n");
      expect(warnings[0]).not.toContain('"query"');
    } finally {
      postgres.restore();
    }
    expect(await databaseExists(scratch.name)).toBe(false);
  });

  it("gives up after three refusals with Postgres's own error", async () => {
    const scratch = await createScratchDb("refusal");
    const postgres = standIn(scratch.name, { drop: () => refusal("55006") });
    try {
      await expect(scratch.drop()).rejects.toMatchObject({ code: "55006" });
      expect(postgres.sent()).toBe(3);
      expect(postgres.warnings()).toHaveLength(3);
      expect(postgres.warnings()[2]).toContain("attempt 3 of 3");
    } finally {
      postgres.restore();
      await discard(scratch.name);
    }
  });

  it("does not send the drop again after any other error", async () => {
    const scratch = await createScratchDb("refusal");
    const other = refusal("XX000");
    const postgres = standIn(scratch.name, { drop: () => other });
    try {
      await expect(scratch.drop()).rejects.toBe(other);
      expect(postgres.sent()).toBe(1);
      expect(postgres.warnings()).toEqual([]);
    } finally {
      postgres.restore();
      await discard(scratch.name);
    }
  });

  it("sends the drop again when the sessions cannot be read", async () => {
    const scratch = await createScratchDb("refusal");
    const postgres = standIn(scratch.name, {
      drop: (sent) => (sent === 1 ? refusal("55006") : undefined),
      sessions: new Error("synthetic read failure"),
    });
    try {
      await scratch.drop();
      expect(postgres.sent()).toBe(2);
      expect(postgres.warnings()).toHaveLength(1);
      expect(postgres.warnings()[0]).toContain("sessions unreadable: synthetic read failure");
    } finally {
      postgres.restore();
    }
    expect(await databaseExists(scratch.name)).toBe(false);
  });
});

describe("renaming a database that a session still holds", () => {
  it("ends the session that stayed and renames the database", async () => {
    const scratch = await createScratchDb("rename");
    const renamed = `${scratch.name}_to`;
    await scratch.pool.end();
    const lingering = new Client({ connectionString: scratch.url });
    const ended = new Promise<void>((resolve) => lingering.on("error", () => resolve()));
    await lingering.connect();
    try {
      await withAdmin((admin) => renameDatabase(admin, scratch.name, renamed, 100));
      await ended;
      expect(await databaseExists(scratch.name)).toBe(false);
      expect(await databaseExists(renamed)).toBe(true);
    } finally {
      await lingering.end().catch(() => {});
      await withAdmin(async (admin) => {
        for (const name of [scratch.name, renamed]) {
          await admin.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(name)} WITH (FORCE)`);
        }
      });
    }
  });
});

describe("scratch database", () => {
  it("is unmigrated, under this checkout's prefix, and its own for each call with one tag", async () => {
    const scratches = [await createScratchDb("twin"), await createScratchDb("twin")] as const;
    try {
      expect(scratches[0].name).not.toBe(scratches[1].name);
      for (const scratch of scratches) {
        expect(scratch.name.startsWith(`${testDatabasePrefix()}twin_`)).toBe(true);
        expect(databaseNameOf(scratch.url)).toBe(scratch.name);
        // No migration has run: neither its journal nor a table of the app.
        // (The image's own template may carry an extension's table.)
        const { rows } = await scratch.pool.query(
          "SELECT to_regnamespace('drizzle') AS journal, to_regclass('public.organizations') AS app",
        );
        expect(rows).toEqual([{ journal: null, app: null }]);
      }
    } finally {
      await scratches[0].drop();
      await scratches[1].drop();
    }
    expect(await databaseExists(scratches[0].name)).toBe(false);
    expect(await databaseExists(scratches[1].name)).toBe(false);
  });

  it("refuses a tag that would carry the name past Postgres's identifier limit", async () => {
    await expect(createScratchDb("x".repeat(64))).rejects.toThrow("exceeds 63 bytes");
  });
});

describe("harness acquisition ownership", () => {
  it.each(["acknowledgement", "admin close"])(
    "drops a committed clone when %s fails before handle return",
    async (failure) => {
      const previousWorker = process.env.VITEST_POOL_ID;
      const worker = `acq${randomBytes(4).toString("hex")}`;
      process.env.VITEST_POOL_ID = worker;
      const ownedPattern = testDatabaseLikePattern(
        `${testDatabasePrefix()}${worker}_${process.pid}_`,
      );
      const originalQuery = Pool.prototype.query;
      const originalEnd = Pool.prototype.end;
      let created = "";
      let fail = true;
      const query = vi.spyOn(Pool.prototype, "query").mockImplementation(async function (
        this: Pool,
        ...args: unknown[]
      ) {
        const result = await Reflect.apply(originalQuery, this, args);
        const statement = args[0];
        if (typeof statement === "string" && statement.startsWith("CREATE DATABASE ")) {
          // Observe the server's actual database name, not a guessed fixture ID.
          const names = await Reflect.apply(originalQuery, this, [
            "SELECT datname FROM pg_database WHERE datname LIKE $1",
            [ownedPattern],
          ]);
          created = names.rows[0].datname;
          if (failure === "acknowledgement" && fail) {
            fail = false;
            throw new Error("synthetic lost acknowledgement");
          }
        }
        return result;
      } as typeof Pool.prototype.query);
      const end = vi.spyOn(Pool.prototype, "end").mockImplementation(async function (this: Pool) {
        await Reflect.apply(originalEnd, this, []);
        if (failure === "admin close" && created && fail) {
          fail = false;
          throw new Error("synthetic admin close failure");
        }
      });
      try {
        await expect(createTestDb({ timeoutMs: 1000 })).rejects.toThrow("synthetic");
      } finally {
        query.mockRestore();
        end.mockRestore();
        if (previousWorker === undefined) delete process.env.VITEST_POOL_ID;
        else process.env.VITEST_POOL_ID = previousWorker;
      }
      expect(created).not.toBe("");
      expect(await databaseExists(created)).toBe(false);
    },
  );

  it("bounds opted-in SQL while leaving the default server timeout unchanged", async () => {
    const normal = await createTestDb();
    const bounded = await createTestDb({ timeoutMs: 1000 });
    try {
      expect((await normal.pool.query("SHOW statement_timeout")).rows[0].statement_timeout).toBe(
        "0",
      );
      expect((await bounded.pool.query("SHOW statement_timeout")).rows[0].statement_timeout).toBe(
        "1s",
      );
      await expect(bounded.pool.query("SELECT pg_sleep(60)")).rejects.toMatchObject({
        code: "57014",
      });
    } finally {
      await bounded.drop();
      await normal.drop();
    }
  });
});

// The between-test reset is one `TRUNCATE … CASCADE` over `APP_TABLES`. What
// it empties is therefore the list plus everything that references the list
// through a foreign key — a set nobody wrote down. These tests read that set
// from the catalogue of a clone and hold the rest of the schema to a named
// list, so a table the reset cannot reach is a red test and not a row that
// leaks into the next case.

/** Schemas the walk leaves out, with the reason each one is not reset. */
const SCHEMAS_OUTSIDE_THE_RESET = {
  drizzle: "the migration journal: the clone is migrated once, in the template",
  graphile_worker: "the queue: a test that counts queue rows clears them itself",
} as const;

/** Tables in a walked schema that the reset leaves alone, with the reason. */
const TABLES_OUTSIDE_THE_RESET = {
  candidate_auth_oauth_resources:
    "configuration the auth library seeds once per process and never re-seeds",
  staff_auth_oauth_resources:
    "configuration the auth library seeds once per process and never re-seeds",
} as const;

interface WalkedTable {
  /** The `APP_TABLES` spelling: bare in `public`, `schema.table` elsewhere. */
  name: string;
  /** The same table as a quoted SQL identifier and as a quoted SQL literal. */
  identifier: string;
  literal: string;
  partition: boolean;
  reached: boolean;
}

/**
 * Every ordinary table of the database outside `SCHEMAS_OUTSIDE_THE_RESET`
 * and outside an extension's ownership, each marked with whether the reset
 * reaches it: it is in `APP_TABLES`, references a reached table through a
 * foreign key, or is a partition of one. Read from the catalogue, never from
 * a list of names, so a table added tomorrow is walked without an edit here.
 */
async function walkTables(pool: Pool): Promise<WalkedTable[]> {
  const { rows } = await pool.query<WalkedTable>(
    `WITH RECURSIVE reach(oid) AS (
       SELECT name::regclass::oid FROM unnest($1::text[]) AS name
       UNION
       SELECT edge.oid
       FROM reach, LATERAL (
         SELECT conrelid AS oid FROM pg_constraint
         WHERE contype = 'f' AND confrelid = reach.oid
         UNION ALL
         -- Partitions only: the cascade does not descend into the plain
         -- inheritance children of a table it added, so the walk does not
         -- either; a partition is reached through its own copy of the key.
         -- A plain child of a listed table is reached by the reset but walks
         -- as unreached, which errs to red; the schema has no such child.
         SELECT inhrelid FROM pg_inherits
         JOIN pg_class child ON child.oid = inhrelid AND child.relispartition
         WHERE inhparent = reach.oid
       ) AS edge
     )
     SELECT CASE WHEN n.nspname = 'public' THEN c.relname::text
                 ELSE n.nspname || '.' || c.relname END AS name,
            format('%I.%I', n.nspname, c.relname) AS identifier,
            format('%L', n.nspname || '.' || c.relname) AS literal,
            c.relispartition AS partition,
            EXISTS (SELECT 1 FROM reach WHERE reach.oid = c.oid) AS reached
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p')
       AND c.relpersistence <> 't'
       AND n.nspname !~ '^pg_'
       AND n.nspname <> 'information_schema'
       AND n.nspname <> ALL ($2::text[])
       AND NOT EXISTS (
         SELECT 1 FROM pg_depend d
         WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
       )
     ORDER BY 1`,
    [[...APP_TABLES], Object.keys(SCHEMAS_OUTSIDE_THE_RESET)],
  );
  return rows;
}

/** The walked tables the reset does not reach; a partition counts as its parent. */
function unreached(tables: WalkedTable[]): string[] {
  return tables
    .filter((table) => !table.reached && !table.partition)
    .map((table) => table.name)
    .sort();
}

/** The reached tables that hold a row, read in one statement. */
async function reachedTablesWithRows(pool: Pool): Promise<string[]> {
  const reached = (await walkTables(pool)).filter((table) => table.reached);
  const { rows } = await pool.query<{ name: string }>(
    reached
      .map(
        (table) =>
          `SELECT ${table.literal} AS name WHERE EXISTS (SELECT 1 FROM ${table.identifier})`,
      )
      .join(" UNION ALL "),
  );
  return rows.map((row) => row.name).sort();
}

describe("reset reach", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(async () => {
    await t.drop();
  });
  // Every case starts from the reset state, so none of them depends on which
  // case ran before it in this clone.
  beforeEach(async () => {
    await truncateAll(t.db);
  });

  async function seedOrganization(): Promise<string> {
    return first(await t.db.insert(organizations).values({ name: "organization" }).returning()).id;
  }

  async function appendOutboxEvent(organizationId: string, jobId: string): Promise<string> {
    const { rows } = await t.pool.query<{ id: string }>(
      `INSERT INTO job_publication_outbox
         (job_id, organization_id, public_version, kind)
       VALUES ($1, $2,
         (SELECT count(*) + 1 FROM job_publication_outbox WHERE job_id = $1),
         'updated')
       RETURNING id`,
      [jobId, organizationId],
    );
    return first(rows).id;
  }

  async function rowsIn(table: string): Promise<number> {
    const { rows } = await t.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
    return first(rows).n;
  }

  it("leaves out exactly the tables named as outside the reset", async () => {
    const tables = await walkTables(t.pool);
    // A walk that found nothing would agree with any list.
    expect(tables.filter((table) => table.reached).length).toBeGreaterThan(20);
    expect(unreached(tables)).toEqual(Object.keys(TABLES_OUTSIDE_THE_RESET).sort());
  });

  it("reports a table with no foreign-key path that the list does not name", async () => {
    try {
      await t.pool.query("CREATE TABLE reset_reach_probe_orphan (id integer)");
      await t.pool.query("CREATE SCHEMA reset_reach_probe");
      await t.pool.query("CREATE TABLE reset_reach_probe.orphan (id integer)");
      expect(unreached(await walkTables(t.pool))).toEqual(
        [
          ...Object.keys(TABLES_OUTSIDE_THE_RESET),
          "reset_reach_probe.orphan",
          "reset_reach_probe_orphan",
        ].sort(),
      );
    } finally {
      await t.pool.query("DROP SCHEMA IF EXISTS reset_reach_probe CASCADE");
      await t.pool.query("DROP TABLE IF EXISTS reset_reach_probe_orphan");
    }
  });

  it("reaches a table the list does not name through its foreign key", async () => {
    try {
      await t.pool.query(
        `CREATE TABLE reset_reach_probe_child (
           organization_id uuid NOT NULL REFERENCES organizations (id)
         )`,
      );
      await t.pool.query("INSERT INTO reset_reach_probe_child VALUES ($1)", [
        await seedOrganization(),
      ]);
      const tables = await walkTables(t.pool);
      expect(tables.find((table) => table.name === "reset_reach_probe_child")?.reached).toBe(true);
      expect(unreached(tables)).toEqual(Object.keys(TABLES_OUTSIDE_THE_RESET).sort());

      await truncateAll(t.db);
      expect(await rowsIn("reset_reach_probe_child")).toBe(0);
    } finally {
      await t.pool.query("DROP TABLE IF EXISTS reset_reach_probe_child");
    }
  });

  it("empties every reached table, without the job deletion's tombstone", async () => {
    const seed = async () => {
      const organizationId = await seedOrganization();
      // Reached only through the cascade: the list does not name it.
      await t.db.insert(organizationKnownNames).values({ organizationId, name: "Known name" });
      // Named in the list, with no foreign key to anything.
      await t.db.insert(llmSpendLedger).values({ day: "2000-01-01", lane: "fit_judgement" });
      const jobId = await seedJob(t.db, organizationId);
      // Partitioned and append-only: its trigger refuses DELETE.
      await seedEngineExposure(t.db, { organizationId }, { personToken: randomUUID(), jobId });
      // An announced job: deleting its row appends a tombstone.
      await appendOutboxEvent(organizationId, jobId);
      return jobId;
    };

    // The fixture is live: a DELETE of the job leaves one more outbox row.
    const deleted = await seed();
    await t.db.delete(jobs).where(eq(jobs.id, deleted));
    expect(await rowsIn("job_publication_outbox")).toBe(2);
    await truncateAll(t.db);

    await seed();
    expect(await reachedTablesWithRows(t.pool)).toEqual(
      expect.arrayContaining([
        "public.impressions",
        "public.job_publication_outbox",
        "public.jobs",
        "public.llm_spend_ledger",
        "public.organization_known_names",
        "public.organizations",
      ]),
    );
    expect(APP_TABLES).not.toContain("organization_known_names");

    await truncateAll(t.db);
    expect(await reachedTablesWithRows(t.pool)).toEqual([]);
  });

  it("restarts the outbox's identity after a write that rolled back", async () => {
    const organizationId = await seedOrganization();
    const client = await t.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO job_publication_outbox
           (job_id, organization_id, public_version, kind)
         VALUES ($1, $2, 1, 'updated')`,
        [randomUUID(), organizationId],
      );
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    // No row is left, and the sequence moved all the same.
    expect(await rowsIn("job_publication_outbox")).toBe(0);
    const { rows } = await t.pool.query<{ last: number | null }>(
      `SELECT last_value::int AS last FROM pg_sequences
       WHERE schemaname || '.' || sequencename =
         pg_get_serial_sequence('job_publication_outbox', 'id')`,
    );
    expect(rows).toEqual([{ last: 1 }]);

    await truncateAll(t.db);
    expect(await appendOutboxEvent(await seedOrganization(), randomUUID())).toBe("1");
  });

  it("waits for another connection's uncommitted row, then removes it", async () => {
    const writer = new Client({ connectionString: t.url });
    await writer.connect();
    let reset: Promise<void> | undefined;
    try {
      await writer.query("BEGIN");
      await writer.query("INSERT INTO organizations (name) VALUES ('uncommitted')");
      const writerPid = first(
        (await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows,
      ).pid;

      let settled = false;
      reset = truncateAll(t.db).then(() => {
        settled = true;
      });
      // The observation is the lock graph, never elapsed time: one backend
      // is waiting on the writer's, and in this clone only the reset can be.
      await vi.waitFor(
        async () => {
          const { rows } = await t.pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND $1 = ANY (pg_blocking_pids(pid))`,
            [writerPid],
          );
          expect(rows).toEqual([{ n: 1 }]);
        },
        { timeout: 20_000, interval: 25 },
      );
      expect(settled).toBe(false);

      await writer.query("COMMIT");
      await reset;
      expect(await rowsIn("organizations")).toBe(0);
    } finally {
      await writer.query("ROLLBACK").catch(() => {});
      await reset?.catch(() => {});
      await writer.end();
    }
  });

  it("leaves the queue's rows where they are", async () => {
    const queued = () =>
      rowsIn(
        `graphile_worker._private_jobs j
         JOIN graphile_worker._private_tasks task ON task.id = j.task_id
         WHERE task.identifier = 'fixture:reset-reach'`,
      );
    try {
      await t.pool.query("SELECT graphile_worker.add_job('fixture:reset-reach', '{}'::json)");
      expect(await queued()).toBe(1);

      await truncateAll(t.db);
      expect(await queued()).toBe(1);
    } finally {
      await t.pool.query("DELETE FROM graphile_worker._private_jobs");
    }
  });
});

// Every run has a namespace of its own and holds a mark on it while it lives.
// Each case is a run beside this lane's own: the harness loaded afresh, which
// takes a token of its own.
describe("two runs in one checkout", () => {
  const own = { prefix: testDatabasePrefix(), run: process.env.MW_TEST_DB_RUN };
  async function anotherRun() {
    vi.resetModules();
    vi.stubEnv("MW_TEST_DB_TEMPLATE", `${own.prefix}template`);
    return await import("./harness");
  }
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    process.env.MW_TEST_DB_RUN = own.run;
  });

  it("gives the second run its own databases at once, and its teardown leaves the first run's", async () => {
    const mine = await createTestDb();
    try {
      const second = await anotherRun();
      await second.buildTemplateDatabase();
      const prefix = second.testDatabasePrefix();
      try {
        expect(prefix).not.toBe(own.prefix);
        expect(prefix.slice(0, -8)).toBe(own.prefix.slice(0, -8));
        const theirs = await second.createTestDb();
        expect(databaseNameOf(theirs.url).startsWith(prefix)).toBe(true);
        await theirs.pool.query("SELECT 1 FROM jobs LIMIT 1");
      } finally {
        await second.dropTestDatabases();
      }
      expect(await databasesUnder(prefix)).toEqual([]);
      // The first run's template and its open database are where they were.
      expect(await databaseExists(`${own.prefix}template`)).toBe(true);
      await mine.pool.query("SELECT 1 FROM jobs LIMIT 1");
    } finally {
      await mine.drop();
    }
  });

  it("drops what a dead run left, and leaves a live run's databases", async () => {
    const stem = own.prefix.slice(0, -8);
    const dead = `${stem}r${randomBytes(3).toString("hex")}_`;
    const live = `${stem}r${randomBytes(3).toString("hex")}_`;
    const mark = await markRun(live);
    expect(mark).toBeDefined();
    try {
      await withAdmin(async (admin) => {
        for (const name of [`${dead}template`, `${dead}1_2_3_abcd`, `${live}template`]) {
          await admin.query(`CREATE DATABASE ${escapeIdentifier(name)}`);
        }
      });
      // A second mark on a live run's namespace is refused, never waited for.
      expect(await markRun(live)).toBeUndefined();
      await dropDeadRuns(own.prefix);
      expect(await databasesUnder(dead)).toEqual([]);
      expect(await databasesUnder(live)).toEqual([`${live}template`]);
      expect(await databaseExists(`${own.prefix}template`)).toBe(true);
      // What the server sees when the run's process is killed: its session ends.
      await mark?.end();
      await dropDeadRuns(own.prefix);
      expect(await databasesUnder(live)).toEqual([]);
    } finally {
      await mark?.end().catch(() => {});
      await withAdmin(async (admin) => {
        for (const name of [`${dead}template`, `${dead}1_2_3_abcd`, `${live}template`]) {
          await admin.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(name)} WITH (FORCE)`);
        }
      });
    }
  });
});

async function replayWaiter(pool: Pool): Promise<number> {
  return vi.waitFor(
    async () => {
      const { rows } = await pool.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
       WHERE datname = 'postgres' AND application_name = $1
       AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
        [`mw-replay-lock ${process.pid}`],
      );
      expect(rows).toHaveLength(1);
      return first(rows).pid;
    },
    { timeout: 20_000, interval: 25 },
  );
}

// A replay that runs a role migration holds the one replay lock of the
// server; a replay that starts after them holds nothing. The describe holds
// the lock itself, taken where no time limit runs, so each case shows what a
// replay does while another run holds it.
describe("replays and the replay lock", () => {
  const drizzleDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "drizzle");
  const journal = JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ tag: string; when: number }>;
  };
  const folders: string[] = [];
  /** The chain clipped to its first `count` entries. */
  function clipped(count: number): string {
    const folder = mkdtempSync(join(tmpdir(), "harness-replay-"));
    folders.push(folder);
    cpSync(drizzleDir, folder, { recursive: true });
    writeFileSync(
      join(folder, "meta", "_journal.json"),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }),
    );
    return folder;
  }
  /** The harness as another process has it: it knows of no lock that this one holds. */
  async function inAnotherProcess() {
    vi.resetModules();
    return await import("./harness");
  }

  let release: () => Promise<void>;
  beforeAll(async () => {
    release = await acquireMigrationReplayLock();
  }, 0);
  afterAll(async () => {
    await release();
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.resetModules();
  });

  it("replays a fully applied initial entry without waiting for the lock", async () => {
    const through = 0;
    const scratch = await createScratchDb("norole", { afterRoleMigrations: true });
    try {
      const newest = async () =>
        Number(
          first(
            (
              await scratch.pool.query<{ newest: string }>(
                "SELECT max(created_at)::text AS newest FROM drizzle.__drizzle_migrations",
              )
            ).rows,
          ).newest,
        );
      expect(await newest()).toBe(journal.entries[through]?.when);
      const other = await inAnotherProcess();
      await other.replayMigrations(drizzle(scratch.pool), clipped(through + 1));
      expect(await newest()).toBe(journal.entries[through]?.when);
    } finally {
      await scratch.drop();
    }
  });

  it.each(["pending initial migration", "changed SQL under a known tag"])(
    "makes a replay with %s wait for the lock",
    async (kind) => {
      const folder = clipped(1);
      if (kind === "changed SQL under a known tag") {
        writeFileSync(
          join(folder, `${first(journal.entries).tag}.sql`),
          "CREATE TABLE unexpected (id int);",
        );
      }
      const scratch = await createScratchDb("role");
      try {
        const other = await inAnotherProcess();
        const settled = other.replayMigrations(drizzle(scratch.pool), folder).then(
          () => "replayed",
          (error: unknown) => error,
        );
        const waiting = await replayWaiter(scratch.pool);
        try {
          const { rows } = await scratch.pool.query(
            "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS started",
          );
          expect(rows).toEqual([{ started: false }]);
        } finally {
          await scratch.pool.query("SELECT pg_cancel_backend($1)", [waiting]);
        }
        expect(await settled).toMatchObject({ code: "57014" });
      } finally {
        await scratch.drop();
      }
    },
  );
});

describe("a template from one initial migration", () => {
  const tag = "0000_initial";
  const when = 100;
  const ddl = `CREATE TABLE chunks (id bigint PRIMARY KEY, text text, source text); -- ${randomUUID()}`;
  const hash = createHash("sha256").update(ddl).digest("hex");
  // A unique SQL comment gives this fixture its own disposable cache.
  const digest = createHash("sha256").update(`${tag}\n${when}\n${ddl}`).digest("hex").slice(0, 12);
  const base = `mw_test_roles_${digest}`;
  let folder: string;
  let child: typeof import("./harness");
  const ownRun = process.env.MW_TEST_DB_RUN;

  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "harness-initial-"));
    mkdirSync(join(folder, "meta"));
    const journal = join(folder, "meta", "_journal.json");
    writeFileSync(join(folder, `${tag}.sql`), ddl);
    writeFileSync(journal, JSON.stringify({ entries: [] }));

    // Redirect only the harness's package lookup. Use the installed migrator
    // and the real BM25 asset, without adding a public fixture entrance.
    const real = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "drizzle");
    vi.resetModules();
    vi.stubEnv("MW_TEST_DB_KEY", `ti${randomBytes(4).toString("hex")}`);
    vi.stubEnv("MW_TEST_DB_TEMPLATE", undefined);
    vi.doMock("node:path", async (original) => {
      const path = await original<typeof import("node:path")>();
      return {
        ...path,
        join: (...parts: string[]) => {
          const result = path.join(...parts);
          return result === real ? folder : result;
        },
      };
    });
    child = await import("./harness");
    await expect(child.ensureRoleEraDatabase()).rejects.toThrow("journal is empty");
    writeFileSync(
      journal,
      JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: [{ idx: 0, tag, when, version: "7", breakpoints: true }],
      }),
    );
    const release = await acquireMigrationReplayLock();
    const building = child.buildTemplateDatabase();
    try {
      await Promise.race([
        withAdmin(replayWaiter),
        building.then(() => {
          throw new Error("unlocked build");
        }),
      ]);
      expect(await databaseExists(`${base}_build`)).toBe(false);
      expect(await databaseExists(base)).toBe(false);
    } finally {
      await release();
      await building;
    }
  }, 0);

  afterAll(async () => {
    try {
      await child?.dropTestDatabases();
    } finally {
      vi.doUnmock("node:path");
      vi.unstubAllEnvs();
      vi.resetModules();
      process.env.MW_TEST_DB_RUN = ownRun;
      if (folder) rmSync(folder, { recursive: true, force: true });
      await withAdmin(async (admin) => {
        for (const name of [base, `${base}_build`])
          await admin.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(name)} WITH (FORCE)`);
      });
    }
  });

  it("clones the cached receipt into scratch and finishes the template independently", async () => {
    expect(await databaseExists(base)).toBe(true);
    const scratch = await child.createScratchDb("base", { afterRoleMigrations: true });
    try {
      const receipt = "SELECT hash,created_at FROM drizzle.__drizzle_migrations";
      const expected = [{ hash, created_at: String(when) }];
      expect((await scratch.pool.query(receipt)).rows).toEqual(expected);
      expect(
        (await scratch.pool.query("SELECT to_regclass('chunks_bm25_idx') AS index")).rows,
      ).toEqual([{ index: null }]);
      await scratch.pool.query("INSERT INTO chunks VALUES (1,'scratch','job')");
      const clone = await child.createTestDb();
      try {
        expect((await clone.pool.query(receipt)).rows).toEqual(expected);
        expect(
          (await clone.pool.query("SELECT to_regclass('chunks_bm25_idx') AS index")).rows,
        ).toEqual([{ index: "chunks_bm25_idx" }]);
        expect((await clone.pool.query("SELECT * FROM chunks")).rows).toEqual([]);
      } finally {
        await clone.drop();
      }
    } finally {
      await scratch.drop();
    }
  });
});

// A process that a test starts runs under a namespace of its own and gets the
// name of the lane's template, so it waits for no migration replay inside that
// test's time limit. Each case is such a process: the harness loaded afresh
// under another key.
describe("a template cloned from the one a run has built", () => {
  async function startedByATest(template: string) {
    vi.resetModules();
    vi.stubEnv("MW_TEST_DB_KEY", `tc${randomBytes(4).toString("hex")}`);
    vi.stubEnv("MW_TEST_DB_TEMPLATE", template);
    return await import("./harness");
  }
  // A global setup writes its run's token into the environment, and these
  // cases run one inside this lane's own worker.
  const ownRun = process.env.MW_TEST_DB_RUN;
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    process.env.MW_TEST_DB_RUN = ownRun;
  });

  it("holds the migrated schema under the process's own prefix", async () => {
    const template = templateDatabaseName();
    const child = await startedByATest(template);
    expect(child.testDatabasePrefix()).not.toBe(testDatabasePrefix());
    try {
      await child.buildTemplateDatabase();
      const testDb = await child.createTestDb();
      expect(databaseNameOf(testDb.url).startsWith(child.testDatabasePrefix())).toBe(true);
      const { rows } = await testDb.pool.query(
        "SELECT to_regclass('jobs') IS NOT NULL AS app, to_regclass('graphile_worker.jobs') IS NOT NULL AS queue, to_regclass('chunks_bm25_idx') IS NOT NULL AS bm25",
      );
      expect(rows).toEqual([{ app: true, queue: true, bm25: true }]);
      await testDb.drop();
    } finally {
      await child.dropTestDatabases();
    }
    // The clone's teardown leaves the template it was made from.
    expect(await databaseExists(template)).toBe(true);
  });

  it("fails instead of replaying the migrations when that template is not there", async () => {
    const child = await startedByATest("mw_test_absent_template");
    try {
      await expect(child.buildTemplateDatabase()).rejects.toMatchObject({ code: "3D000" });
      expect(await databaseExists(child.templateDatabaseName())).toBe(false);
    } finally {
      await child.dropTestDatabases();
    }
  });

  it("refuses a name that is no template of the harness", async () => {
    const child = await startedByATest("matchwire");
    await expect(child.buildTemplateDatabase()).rejects.toThrow(
      'MW_TEST_DB_TEMPLATE "matchwire" is no template of this harness',
    );
  });
});
