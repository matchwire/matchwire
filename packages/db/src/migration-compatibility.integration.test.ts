import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it, onTestFinished, vi } from "vitest";
import { readProof } from "./migration-compatibility";
import { migrationsApplied, waitForCoreMigrations } from "./schema-readiness";
import { runMigrations } from "./scripts/migrate";
import { createScratchDb } from "./testing/harness";
import { until } from "./testing/lock-race";

const through = 1798581693625;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const old = [
  "CREATE TABLE items(id int PRIMARY KEY, value text)",
  "UPDATE items SET value=upper(value)",
];
const initial = `${old[0]};--> statement-breakpoint\nSELECT pg_advisory_xact_lock(123)`;
const next = "ALTER TABLE items ADD COLUMN note text";

function journal(root: string, scripts: string[], legacy = false) {
  const folder = mkdtempSync(join(root, "journal-"));
  const meta = join(folder, "meta");
  mkdirSync(meta);
  const entries = scripts.map((text, i) => {
    const tag = legacy ? `original_${i}` : i === 0 ? "0000_initial_schema" : "0001_next";
    writeFileSync(join(folder, `${tag}.sql`), text);
    return { tag, when: through + i - (legacy ? 1 : 0) };
  });
  writeFileSync(join(meta, "_journal.json"), JSON.stringify({ entries }));
  if (!legacy)
    writeFileSync(
      join(meta, "_compatibility.json"),
      JSON.stringify({
        version: 1,
        previousRelease: "v1.0.0",
        count: 2,
        ownedSchemas: [],
        digests: [
          hash(JSON.stringify(old.map((text, i) => [String(through - 1 + i), hash(text)]))),
        ],
        entries: entries.map(({ when }, i) => ({
          when,
          hash: hash(scripts[i] ?? ""),
          retired: ["public.retired"],
          relations: [
            {
              name: "public.items",
              kind: "r",
              columns: i ? ["id", "value", "note"] : ["id", "value"],
              retiredColumns: ["removed"],
            },
          ],
        })),
      }),
    );
  return { folder, proof: readProof(folder, entries) };
}

it.each(["new", "old"])("gates migration and worker boot on the %s history", async (history) => {
  const scratch = await createScratchDb("proof");
  const { pool } = scratch;
  const root = mkdtempSync(join(tmpdir(), "migration-gate-"));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { force: true, recursive: true });
    await scratch.drop();
  });
  const db = drizzle(pool);
  const receipts = async () =>
    (await pool.query("SELECT * FROM drizzle.__drizzle_migrations ORDER BY id")).rows;
  const base = journal(root, [initial]);
  const run = (folder = base.folder) => runMigrations(scratch.url, folder);
  const wait = (folder = base.folder) => {
    vi.stubEnv("MW_DB_MIGRATIONS_DIR", folder);
    return waitForCoreMigrations(db, { timeoutMs: 0 });
  };
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  async function refuse(reason: RegExp) {
    const before = await receipts();
    expect(await run()).toBe(1);
    expect(await receipts()).toEqual(before);
    await expect(wait()).rejects.toThrow(reason);
  }
  if (history === "new") {
    expect(await run(journal(root, [initial, "SELECT 1/0"]).folder)).toBe(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("0001_next statement 1/1"));
    expect(await receipts()).toEqual([]);
    expect((await pool.query("SELECT to_regclass('items') AS name")).rows).toEqual([
      { name: null },
    ]);
    const blocker = await pool.connect();
    await blocker.query("SELECT pg_advisory_lock(123)");
    const attempts = Promise.all([run(), run()]);
    let released = false;
    try {
      await until(
        async () =>
          (
            await pool.query(
              "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'",
            )
          ).rowCount === 2,
        15000,
      );
      vi.stubEnv("MW_DB_MIGRATIONS_DIR", base.folder);
      await waitForCoreMigrations(db, {
        sleep: async () => {
          expect(released).toBe(false);
          released = true;
          blocker.release(true);
          expect(await attempts).toEqual([0, 0]);
        },
      });
      expect(released).toBe(true);
    } finally {
      if (!released) blocker.release(true);
      await attempts;
    }
    expect(await receipts()).toHaveLength(1);
    await pool.query("INSERT INTO items VALUES (7,'VALUE')");
  } else {
    expect(await run(journal(root, old.slice(0, 1), true).folder)).toBe(0);
    await pool.query("INSERT INTO items VALUES (7,'value')");
    await refuse(/review against v1.0.0/);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("review against v1.0.0"));
    expect(await run(journal(root, old, true).folder)).toBe(0);
  }
  const rows = await receipts();
  await wait();
  const tail = journal(root, [initial, next]);
  await expect(wait(tail.folder)).rejects.toThrow(/still not applied/);
  for (const folder of [base.folder, base.folder, tail.folder, tail.folder])
    expect(await run(folder)).toBe(0);
  expect(await receipts()).toEqual([...rows, expect.objectContaining({ hash: hash(next) })]);
  expect((await pool.query("SELECT * FROM items")).rows).toEqual([
    { id: 7, value: "VALUE", note: null },
  ]);
  await wait(tail.folder);
  await wait();
  if (history === "old") return;
  const edition = { name: "extra", table: "drizzle.other", through, compatibility: base.proof };
  await expect(migrationsApplied(db, edition)).rejects.toThrow(/Managed objects/);
  await expect(migrationsApplied(db, { ...edition, table: "x.y;" })).rejects.toThrow(/identifier/);
  await pool.query("ALTER TABLE items ADD removed int");
  await refuse(/Managed objects/);
  await pool.query("DROP TABLE items");
  await refuse(/Managed objects/);
  await pool.query("UPDATE drizzle.__drizzle_migrations SET hash=repeat('a',64)");
  await refuse(/review against/);
});
