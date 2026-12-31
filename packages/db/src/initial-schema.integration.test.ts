import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { waitForCoreMigrations } from "./schema-readiness";
import { runMigrations } from "./scripts/migrate";
import { createTestDb } from "./testing/harness";
import {
  journal,
  standard,
  mixed,
  record,
  refuseUpgrade,
  repeatUpgrade,
} from "./testing/initial-schema";

it.each([
  { name: "fresh", receipts: null },
  { name: "standard", receipts: standard },
  { name: "mixed", receipts: mixed },
])("accepts the $name history and applies a later entry just once", async ({ receipts }) => {
  const t = await createTestDb();
  const folder = mkdtempSync(join(tmpdir(), "upgrade-"));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    rmSync(folder, { force: true, recursive: true });
    await t.drop();
  });
  if (receipts) await record(t, receipts);
  const ledger = async () =>
    (await t.pool.query("SELECT * FROM drizzle.__drizzle_migrations ORDER BY id")).rows;
  const existing = await ledger();
  const person = (
    await t.pool.query("INSERT INTO persons(name,resume) VALUES ('original','{}') RETURNING *")
  ).rows;
  await repeatUpgrade(t);
  await repeatUpgrade(t);
  expect(await ledger()).toEqual(existing);

  cpSync(journal, folder, { recursive: true });
  const path = join(folder, "meta", "_journal.json");
  const meta = join(folder, "meta", "_compatibility.json");
  const next = JSON.parse(readFileSync(path, "utf8"));
  const proof = JSON.parse(readFileSync(meta, "utf8"));
  const idx = next.entries.length;
  const when = next.entries.at(-1).when + 1;
  const tag = `${String(idx).padStart(4, "0")}_probe`;
  next.entries.push({ idx, when, tag, version: "7", breakpoints: true });
  writeFileSync(path, JSON.stringify(next));
  const text = "CREATE TABLE public.migration_probe(id integer PRIMARY KEY);";
  const hash = createHash("sha256").update(text).digest("hex");
  writeFileSync(join(folder, `${tag}.sql`), text);
  const last = proof.entries.at(-1);
  proof.entries.push({
    ...last,
    when,
    hash,
    relations: [...last.relations, { name: "public.migration_probe", kind: "r", columns: ["id"] }],
  });
  writeFileSync(meta, JSON.stringify(proof));

  vi.stubEnv("MW_DB_MIGRATIONS_DIR", folder);
  await expect(waitForCoreMigrations(t.db, { timeoutMs: 0 })).rejects.toThrow(/still not applied/);
  for (let i = 0; i < 2; i++) expect(await runMigrations(t.url, folder)).toBe(0);
  await waitForCoreMigrations(t.db, { timeoutMs: 0 });
  vi.unstubAllEnvs();
  await repeatUpgrade(t);
  expect(await ledger()).toEqual([
    ...existing,
    expect.objectContaining({ hash, created_at: String(when) }),
  ]);
  // Switching the prefix after a later migration must preserve the exact
  // tail, including its ID. Replaying the CREATE TABLE would fail.
  const applied = (await ledger()).at(-1);
  await record(t, mixed);
  expect((await ledger()).at(-1)).toEqual(applied);
  expect(await runMigrations(t.url, folder)).toBe(0);
  expect((await ledger()).at(-1)).toEqual(applied);
  expect((await t.pool.query("SELECT * FROM persons")).rows).toEqual(person);
});

it("rejects absent and retired objects despite a complete history", async () => {
  const t = await createTestDb();
  onTestFinished(() => t.drop());
  await record(t, mixed);
  for (const [alter, repair] of [
    ["CREATE TABLE approval_requests(id int)", "DROP TABLE approval_requests"],
    [
      "ALTER TABLE candidate_job_assessments ADD model_id text",
      "ALTER TABLE candidate_job_assessments DROP COLUMN model_id",
    ],
    [
      "ALTER TABLE employments RENAME COLUMN end_date TO missing",
      "ALTER TABLE employments RENAME COLUMN missing TO end_date",
    ],
    ["ALTER TABLE persons RENAME TO missing", "ALTER TABLE missing RENAME TO persons"],
  ] as const) {
    await t.pool.query(alter);
    await refuseUpgrade(t, /Managed objects/);
    await t.pool.query(repair);
  }
  await repeatUpgrade(t);
});

it.each([
  { parent: "impressions", receipts: null },
  { parent: "candidacy_transitions", receipts: standard },
  { parent: "notification_deliveries", receipts: mixed },
])("requires the permanent DEFAULT child of $parent", async ({ parent, receipts }) => {
  const t = await createTestDb();
  onTestFinished(() => t.drop());
  if (receipts) await record(t, receipts);
  await t.pool.query(`ALTER TABLE public.${parent} DETACH PARTITION public.${parent}_default`);
  await refuseUpgrade(t, /Managed objects/);
  await t.pool.query(`DROP TABLE public.${parent}_default`);
  await refuseUpgrade(t, /Managed objects/);
});
