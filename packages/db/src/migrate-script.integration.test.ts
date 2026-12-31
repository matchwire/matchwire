import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import {
  acquireMigrationReplayLock,
  createScratchDb,
  createTestDb,
  type ScratchDb,
} from "./testing/harness";

/**
 * The migrate script as the deploy path runs it: a child process over the
 * real journal into a fresh database, then over fixture journals that fail,
 * raise a NOTICE, or refuse like a guard — reading what the log would say.
 */

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..");
const drizzleDir = join(packageRoot, "drizzle");
const tsxBin = join(packageRoot, "node_modules", ".bin", "tsx");
const script = join(packageRoot, "src", "scripts", "migrate.ts");

interface Journal {
  entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
}

const realJournal = JSON.parse(
  readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as Journal;
const lastEntry = realJournal.entries[realJournal.entries.length - 1];
if (lastEntry === undefined) throw new Error("the committed journal is empty");

let fixturesRoot: string;
let scratch: ScratchDb;
let pool: Pool;

function runMigrate(env: Record<string, string>) {
  const result = spawnSync(tsxBin, [script], {
    cwd: packageRoot,
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: scratch.url, ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * A copy of the journal with one more entry after the real last one. Only
 * what the script reads is copied — `meta/_journal.json` and the `.sql`
 * files — not the snapshots beside them.
 */
function fixtureJournal(tag: string, sql: string): string {
  const dir = mkdtempSync(join(fixturesRoot, `${tag}-`));
  mkdirSync(join(dir, "meta"));
  copyFileSync(join(drizzleDir, "meta", "_journal.json"), join(dir, "meta", "_journal.json"));
  for (const file of readdirSync(drizzleDir)) {
    if (file.endsWith(".sql")) copyFileSync(join(drizzleDir, file), join(dir, file));
  }
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
  // Keep these diagnostic fixtures on the ordinary journal path. The SQL
  // and its hash are unchanged, so the cloned receipt still matches.
  const first = journal.entries[0];
  if (!first) throw new Error("no migration to copy");
  copyFileSync(join(dir, `${first.tag}.sql`), join(dir, "original.sql"));
  first.tag = "original";
  journal.entries.push({
    idx: journal.entries.length,
    version: "7",
    when: (lastEntry?.when ?? 0) + 1,
    tag,
    breakpoints: true,
  });
  writeFileSync(journalPath, JSON.stringify(journal));
  writeFileSync(join(dir, `${tag}.sql`), sql);
  return dir;
}

/**
 * A port on 127.0.0.1 where nothing listens, held until `close`: a server
 * listens on it, accepts one connection from this file and stops listening,
 * and the accepted connection keeps the server's binding of the port, so a
 * connection to it is refused. Linux gives a bound port to no server that
 * asks for any free port meanwhile; a listener that closes with no
 * connection left frees its port for anyone at once.
 */
async function refusingPort(): Promise<{ port: number; close(): Promise<void> }> {
  const held: Socket[] = [];
  const anchor = createServer((socket) => held.push(socket));
  const port = await new Promise<number>((resolve) =>
    anchor.listen(0, "127.0.0.1", () => resolve((anchor.address() as AddressInfo).port)),
  );
  const accepted = new Promise<void>((resolve) => anchor.once("connection", () => resolve()));
  const holder = connect(port, "127.0.0.1");
  await accepted;
  // Stops listening at once; the callback waits for the accepted connection.
  const closed = new Promise<void>((resolve) => anchor.close(() => resolve()));
  return {
    port,
    close: async () => {
      holder.destroy();
      for (const socket of held) socket.destroy();
      await closed;
    },
  };
}

async function bookkeeping(source: Pool = pool) {
  const { rows } = await source.query<{ hash: string; created_at: string }>(
    "select hash, created_at from drizzle.__drizzle_migrations order by created_at",
  );
  return rows;
}

// This file's tests run the role migrations, so the file holds the replay
// lock while they run. It waits for the lock where no time limit runs.
let releaseReplayLock: () => Promise<void>;
beforeAll(async () => {
  releaseReplayLock = await acquireMigrationReplayLock();
}, 0);
afterAll(() => releaseReplayLock());

beforeAll(async () => {
  fixturesRoot = mkdtempSync(join(tmpdir(), "mw-migrate-script-"));
  scratch = await createScratchDb("migrate");
  pool = scratch.pool;
});

afterAll(async () => {
  await scratch.drop();
  rmSync(fixturesRoot, { recursive: true, force: true });
});

describe("the migrate script over the committed journal", () => {
  it("applies every entry into a fresh database with the migrator's bookkeeping, then has nothing pending", async () => {
    const first = runMigrate({});
    expect(first.stderr).not.toContain("migration failed");
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(
      `journal: ${realJournal.entries.length} entries, last ${lastEntry.tag}`,
    );
    expect(first.stdout).toContain("verified through: (none)");
    expect(first.stdout).toContain(
      `pending: ${realJournal.entries.length} — ${realJournal.entries.map((e) => e.tag).join(", ")}`,
    );
    expect(first.stdout).toContain(
      `applied ${realJournal.entries.length} migrations, now at ${lastEntry.tag}`,
    );
    expect(first.stdout).not.toContain("notice:");
    const rows = await bookkeeping();
    expect(rows.length).toBe(realJournal.entries.length);
    for (const [i, entry] of realJournal.entries.entries()) {
      const text = readFileSync(join(drizzleDir, `${entry.tag}.sql`), "utf8");
      expect(rows[i]?.hash).toBe(createHash("sha256").update(text).digest("hex"));
      expect(Number(rows[i]?.created_at)).toBe(entry.when);
    }

    const second = runMigrate({});
    expect(second.status).toBe(0);
    expect(second.stdout).toContain(`verified through: ${lastEntry.tag}`);
    expect(second.stdout).toContain("pending: nothing pending");
    expect((await bookkeeping()).length).toBe(realJournal.entries.length);
  }, 180_000);
});

describe("the migrate script's report", () => {
  it("names the failing entry, its statement position, the Postgres fields and the state after rollback", async () => {
    const clone = await createTestDb();
    onTestFinished(() => clone.drop());
    const tag = "9999_fixture_red";
    const failing = 'ALTER TABLE "migration_fixture_missing" ADD COLUMN "x" integer;';
    const dir = fixtureJournal(
      tag,
      ['CREATE TABLE "migration_fixture_probe" ("id" integer);', failing, "SELECT 1;"].join(
        "\n--> statement-breakpoint\n",
      ),
    );
    const before = await bookkeeping(clone.pool);

    const run = runMigrate({ DATABASE_URL: clone.url, MW_DB_MIGRATIONS_DIR: dir });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain(`pending: 1 — ${tag}`);
    expect(run.stderr).toContain(`migration failed: ${tag} statement 2/3`);
    expect(run.stdout).not.toContain("migration history:");
    expect(run.stderr).toContain("code=42P01");
    expect(run.stderr).toContain(failing);
    expect(run.stderr).toContain(
      `after rollback: latest applied ${realJournal.entries.length === 1 ? "original" : lastEntry.tag}`,
    );

    const probe = await clone.pool.query(
      "select 1 from pg_tables where schemaname = 'public' and tablename = 'migration_fixture_probe'",
    );
    expect(probe.rows).toEqual([]);
    expect(await bookkeeping(clone.pool)).toEqual(before);

    // Simulate a different release at the same timestamp. Put this receipt
    // first by ID, so sorting by timestamp or reading local files would fail.
    const older = before.at(-1);
    if (!older) throw new Error("expected an initial receipt");
    if (before.length === 1) {
      // Even with a single entry, the report must distinguish receipt ID
      // order from timestamp order. Add a backfill only to this clone.
      const backfill = {
        created_at: String(Number(older.created_at) - 1),
        hash: createHash("sha256").update("backfill").digest("hex"),
      };
      await clone.pool.query(
        "INSERT INTO drizzle.__drizzle_migrations (created_at, hash) VALUES ($1, $2)",
        [backfill.created_at, backfill.hash],
      );
      before.unshift(backfill);
    }
    const otherHash = createHash("sha256").update("previous SQL").digest("hex");
    await clone.pool.query(
      "UPDATE drizzle.__drizzle_migrations SET id = -1, hash = $1 WHERE created_at = $2",
      [otherHash, older.created_at],
    );
    older.hash = otherHash;
    const fixed = 'CREATE TABLE "migration_fixture_probe" ("id" integer);';
    writeFileSync(join(dir, `${tag}.sql`), fixed);
    const retry = runMigrate({ DATABASE_URL: clone.url, MW_DB_MIGRATIONS_DIR: dir });
    expect(retry.status).toBe(0);
    expect(retry.stdout).toContain(`applied 1 migrations, now at ${tag}`);
    const applied = [
      ...before,
      {
        hash: createHash("sha256").update(fixed).digest("hex"),
        created_at: String(lastEntry.when + 1),
      },
    ];
    expect(await bookkeeping(clone.pool)).toEqual(applied);
    expect((await clone.pool.query("SELECT * FROM migration_fixture_probe")).rows).toEqual([]);
    const again = runMigrate({ DATABASE_URL: clone.url, MW_DB_MIGRATIONS_DIR: dir });
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("pending: nothing pending");
    expect(await bookkeeping(clone.pool)).toEqual(applied);
    const pairs = [older, ...before.slice(0, -1), applied.at(-1)].map((row) => [
      row?.created_at,
      row?.hash,
    ]);
    const expected = createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
    for (const output of [retry.stdout, again.stdout]) {
      expect(output.split("\n").filter((line) => line.startsWith("migration history:"))).toEqual([
        `migration history: count=${applied.length} sha256=${expected}`,
      ]);
      expect(output).not.toContain(otherHash);
    }
  });

  it("reports a guard's RAISE EXCEPTION with its code and message", async () => {
    const tag = "9999_fixture_guard";
    const dir = fixtureJournal(
      tag,
      "DO $$ BEGIN RAISE EXCEPTION 'fixture migration refused'; END $$;",
    );
    const before = await bookkeeping();

    const run = runMigrate({ MW_DB_MIGRATIONS_DIR: dir });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`migration failed: ${tag} statement 1/1`);
    expect(run.stderr).toContain("code=P0001");
    expect(run.stderr).toContain("fixture migration refused");
    expect(await bookkeeping()).toEqual(before);
  });

  it("names the connection failure without the URL", async () => {
    // The child runs while `spawnSync` blocks this process; the kernel holds the port.
    const { port, close } = await refusingPort();
    onTestFinished(close);
    const secret = "fixture-secret-password";
    const url = `postgresql://matchwire:${secret}@127.0.0.1:${port}/matchwire`;

    const run = runMigrate({ DATABASE_URL: url });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("migration failed:");
    expect(run.stderr).toContain("ECONNREFUSED");
    expect(run.stdout + run.stderr).not.toContain(secret);
    expect(run.stdout + run.stderr).not.toContain(url);
  });

  // Last: this fixture applies, so the database's bookkeeping moves past the
  // committed journal and the runs above would read "hash not in journal".
  it("forwards a Postgres NOTICE to stdout", async () => {
    const tag = "9999_fixture_notice";
    const dir = fixtureJournal(tag, "DO $$ BEGIN RAISE NOTICE 'fixture migration notice'; END $$;");

    const run = runMigrate({ MW_DB_MIGRATIONS_DIR: dir });
    expect(run.stderr).not.toContain("migration failed");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("notice: fixture migration notice");
    expect(run.stdout).toContain(`applied 1 migrations, now at ${tag}`);

    const after = runMigrate({});
    expect(after.status).toBe(0);
    expect(after.stdout).toContain(`verified through: ${lastEntry.tag}`);
    expect(after.stdout).toContain("pending: nothing pending");
  });
});
