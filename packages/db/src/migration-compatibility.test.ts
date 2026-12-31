import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { readProof, validateProof, verifiedPrefix } from "./migration-compatibility";

const hash = (sql: string) => createHash("sha256").update(sql).digest("hex");
const row = (time: number, sql: string) => ({ created_at: String(time), hash: hash(sql) });
const old = [row(1, "create"), row(2, "convert"), row(3, "drop")];
const mixed = [row(1, "create -- comment"), ...old.slice(1)];
const initial = row(3, "initial");
const tail = row(4, "later");
const metadata = {
  version: 1,
  previousRelease: "v1.2.3",
  count: 3,
  ownedSchemas: [],
  digests: [old, mixed].map((rows) =>
    hash(JSON.stringify(rows.map((r) => [r.created_at, r.hash]))),
  ),
  entries: [initial, tail].map((r) => ({
    when: Number(r.created_at),
    hash: r.hash,
    relations: [{ name: "public.people", kind: "r", columns: ["id"] }],
    retired: [],
  })),
};
const proof = validateProof(metadata, 4);

it("pairs each reviewed digest with its own count and ends the prefix at the cutover", () => {
  const extra = [...old.slice(0, 2), row(3, "backfill"), row(4, "drop")];
  const standard = [...old.slice(0, 2), row(4, "drop")];
  const sequence = (rows: typeof old) =>
    hash(JSON.stringify(rows.map((r) => [r.created_at, r.hash])));
  const entry = (count: number) =>
    validateProof(
      {
        ...metadata,
        digests: [sequence(standard)],
        additionalHistories: [{ count, digest: sequence(extra) }],
        entries: metadata.entries.map((e) => ({ ...e, when: e.when + 1 })),
      },
      5,
    );
  const reviewed = entry(4);
  const next = row(5, "later");
  for (const rows of [standard, extra]) {
    expect(verifiedPrefix(reviewed, rows)).toBe(1);
    expect(verifiedPrefix(reviewed, [...rows, next])).toBe(2);
  }
  expect(() => verifiedPrefix(entry(3), extra)).toThrow(/review/);
  for (const rows of [
    extra.slice(1),
    [extra[1], extra[0], ...extra.slice(2)],
    [extra[0], ...extra],
    [...extra.slice(0, 2), row(3, "another conversion"), extra[3]],
    [...extra, row(5, "other")],
    [row(1, "create -- comment"), ...extra.slice(1)],
  ])
    expect(() => verifiedPrefix(reviewed, rows)).toThrow(/review/);
});

it("recognizes complete reviewed histories, known tails and a newer build", () => {
  expect(verifiedPrefix(proof, [])).toBe(0);
  for (const base of [old, mixed, [initial]]) {
    expect(verifiedPrefix(proof, base)).toBe(1);
    expect(verifiedPrefix(proof, [...base, tail, row(5, "future")])).toBe(2);
  }
});

it("rejects unknown conversions, foreign receipts and gaps even behind a newer timestamp", () => {
  for (const rows of [
    old.slice(0, 2),
    [...old.slice(1), tail],
    [old[0], row(2, "skip"), old[2]],
    [row(3, "foreign")],
    [initial, row(4, "foreign")],
    [...old, row(5, "future")],
    [initial, initial],
    [tail, initial],
    [initial, tail, tail],
    [initial, tail, { ...tail, created_at: null }],
    [initial, tail, { created_at: "5", hash: "bad" }],
  ])
    expect(() => verifiedPrefix(proof, rows)).toThrow(/review against v1.2.3/);
});

it("requires matching versioned data and shipped SQL exactly when marked", () => {
  const folder = mkdtempSync(join(tmpdir(), "migration-proof-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, "meta"));
  const path = join(folder, "meta", "_compatibility.json");
  const entries = [
    { tag: "0000_initial_schema", when: 3, hash: initial.hash },
    { tag: "later", when: 4, hash: tail.hash },
  ] as const;
  const plain = [{ tag: "plain", when: 3 }];
  expect(readProof(folder, plain)).toBeUndefined();
  expect(() => readProof(folder, entries)).toThrow();
  writeFileSync(path, "{");
  expect(() => readProof(folder, entries)).toThrow();
  writeFileSync(path, JSON.stringify(metadata));
  expect(readProof(folder, entries)).toEqual(proof);
  expect(() => readProof(folder, plain)).toThrow();
  expect(() => readProof(folder, [{ ...entries[0], hash: hash("changed") }, entries[1]])).toThrow();
  for (const invalid of [
    { version: 2 },
    { count: 0 },
    { digests: ["BAD"] },
    { additionalHistories: [{ count: 0, digest: hash("bad") }] },
    { sql: "select 1" },
    { ownedSchemas: ["a.b"] },
    { entries: [...metadata.entries, ...metadata.entries] },
  ]) {
    expect(() => validateProof({ ...metadata, ...invalid }, 4)).toThrow();
  }
  expect(() => validateProof(metadata, 5)).toThrow();
});

it("advertises the compatibility version that this build actually ships", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const folder = join(root, "drizzle");
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8"));
  const shipped = readProof(folder, journal.entries);
  expect(manifest.matchwireMigrationCompatibility).toBe(1);
  expect(shipped?.version).toBe(manifest.matchwireMigrationCompatibility);
  for (const entry of shipped?.entries ?? []) {
    for (const parent of ["impressions", "candidacy_transitions", "notification_deliveries"]) {
      const relation = entry.relations.find((r) => r.name === `public.${parent}`);
      expect(relation?.defaultPartition).toBe(`public.${parent}_default`);
    }
  }
});
