import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./testing/harness";

/**
 * Real-database coverage that the opt-in BM25 DDL
 * is ONE re-runnable file — the same `psql -f` serves fresh installs and
 * upgrades (transactional drop-and-recreate, ADR-0103 keeps it outside the
 * drizzle chain). The harness template build exercises FIRST application;
 * this test exercises re-application on an already-indexed database.
 */

const bm25IndexSql = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "paradedb",
  "0001_bm25_index.sql",
);

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

describe("paradedb/0001_bm25_index.sql re-runnability", () => {
  it("re-applying the file (twice) succeeds and leaves exactly one chunks_bm25_idx", async () => {
    const ddl = readFileSync(bm25IndexSql, "utf8");
    // The template already applied it once (harness.ts); these are the
    // upgrade path — the same file against an already-indexed database.
    // (One multi-statement pool.query runs the file in a single implicit
    // transaction — the harness/e2e application path. Operators' per-
    // statement `psql -f` path uses the file's own BEGIN/COMMIT instead.)
    await t.pool.query(ddl);
    await t.pool.query(ddl);

    const { rows } = await t.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_class WHERE relname = 'chunks_bm25_idx' AND relkind = 'i'",
    );
    expect(rows[0]?.n).toBe(1);
  });

  it("covers the source filter column", async () => {
    const { rows } = await t.pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'chunks_bm25_idx'",
    );
    const indexdef = rows[0]?.indexdef ?? "";
    expect(indexdef).toContain("bm25");
    expect(indexdef).toContain("source");
  });
});
