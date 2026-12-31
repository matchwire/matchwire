import { jobs, organizations, persons, withTransaction } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bm25ChunkPoolBatchQuery, bm25ChunkPoolQuery } from "./match";
import { reindexJob, reindexPerson } from "./reindex";

/**
 * These database integration tests prove that the match engine's BM25 leg
 * evaluates its `source` predicate inside the
 * ParadeDB index scan, and the top-N optimization × filter combination
 * returns every matching row of the filtered source up to LIMIT on
 * the pinned pg_search 0.24.1.
 *
 * - Planner proof over the real query: the BM25 leg's single-term shape is
 *   the ONE builder `bm25ChunkPoolQuery`, and the statement the precompute
 *   issues (match.ts `retrieveOwnerRankings`) is its LATERAL batch
 *   `bm25ChunkPoolBatchQuery` — EXPLAINing both IS the EXPLAIN of the
 *   production leg: the predicate appears as a Tantivy `term` query inside
 *   the ParadeDB custom scan, no `heap_filter` re-check, and the batch keeps
 *   that inner scan under its Nested Loop.
 * - Row-drop proof: with the few weak-scoring resume chunks flooded
 *   by ≫ LIMIT higher-BM25-scoring chunks in the other `source`, the leg
 *   still returns every target row and
 *   nothing else, pinning the current-version behavior.
 */

/** The probe term: letters-only (survives `bm25QueryFrom` unchanged). */
const TERM = "quasar";
/** The LIMIT of the probe queries. The precompute's own pool is `MATCH_PRECOMPUTE_POOL`. */
const POOL_SIZE = 40;
/** Flood rows per side — comfortably ≫ POOL_SIZE. */
const FLOOD = 60;
/** Target rows the flood tries to starve out. */
const TARGET_COUNT = 3;

/** Deterministic unit vector on a text-derived axis (dense leg is not under test). */
function embeddingFor(text: string): number[] {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const vector = new Array<number>(1536).fill(0);
  vector[hash % 1536] = 1;
  return vector;
}

const fakeEmbed = async (texts: string[]): Promise<number[][]> => texts.map(embeddingFor);

/**
 * A resume whose summary chunk matches TERM exactly once amid long filler —
 * a deliberately WEAK BM25 score (low term frequency, long field).
 */
function weakResume(i: number): CandidateProfile {
  // Long filler drives the BM25 length normalization down hard, so the
  // TERM-saturated short job chunks provably outscore every target row
  // (the flood's non-vacuity depends on this gap).
  const filler = Array.from({ length: 400 }, (_, j) => `plain word ${i} ${j}`).join(" ");
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: `Target ${i}`, label: "Engineer", summary: `${TERM} ${filler}` },
  });
}

/** A posting whose description chunk is TERM-saturated (the other source). */
function strongPosting(i: number): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: `Flood role ${i}`,
    description: `${TERM} `.repeat(16) + i,
    hiringOrganization: { name: "matchwire" },
  });
}

let t: TestDb;
/** The sole organization (jobs stay org-owned; the queue envelope carries it). */
let organizationId: string;
/** The TARGET_COUNT persons whose chunks the leg must return. */
let targetPersonIds: string[];

async function seedPerson(doc: CandidateProfile): Promise<string> {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: doc.basics.name ?? "", resume: doc })
      .returning(),
  );
  await reindexPerson(t.db, { personId: person.id }, { embed: fakeEmbed });
  return person.id;
}

async function seedJob(doc: JobPosting): Promise<string> {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
        title: doc.title,
        posting: doc,
        publishedAt: new Date(),
      })
      .returning(),
  );
  await reindexJob(t.db, { organizationId, jobId: job.id }, { embed: fakeEmbed });
  return job.id;
}

interface PoolRow {
  ownerId: string;
  text: string;
  score: number;
}

/** Run the single-term BM25 pool query for one source. */
async function fetchBm25Pool(source: "resume" | "job"): Promise<PoolRow[]> {
  return await withTransaction(t.db, async (tx) => {
    const result = await tx.execute(bm25ChunkPoolQuery(source, TERM, POOL_SIZE));
    return result.rows.map((row) => ({
      ownerId: String(row.owner_id),
      text: String(row.text),
      score: Number(row.score),
    }));
  });
}

/** Single-quoted SQL literal (probe arguments are test-controlled). */
function toLiteral(value: unknown): string {
  if (typeof value === "number") return String(value);
  const raw = Array.isArray(value)
    ? `{${value.map((element) => `"${String(element)}"`).join(",")}}`
    : String(value);
  return `'${raw.replaceAll("'", "''")}'`;
}

/**
 * EXPLAIN a BM25 pool query, by default the single-term one. EXPLAIN cannot
 * carry bind parameters, so the builder's query is PREPAREd and EXPLAIN
 * EXECUTEd with literal arguments inside one transaction.
 * VERBOSE exposes the ParadeDB custom scan's compiled Tantivy query — the
 * surface that shows whether a predicate is an indexed `term` filter or a
 * per-row `heap_filter` re-check.
 */
async function explainBm25Pool(
  query = bm25ChunkPoolQuery("resume", TERM, POOL_SIZE),
): Promise<string> {
  return await withTransaction(t.db, async (tx) => {
    const { sql: text, params } = new PgDialect().sqlToQuery(query);
    await tx.execute(sql.raw(`PREPARE bm25_planner_probe AS ${text}`));
    const result = await tx.execute(
      sql.raw(
        `EXPLAIN (VERBOSE, COSTS OFF) EXECUTE bm25_planner_probe(${params.map(toLiteral).join(", ")})`,
      ),
    );
    await tx.execute(sql.raw("DEALLOCATE bm25_planner_probe"));
    return (result.rows as Array<{ "QUERY PLAN": string }>)
      .map((row) => row["QUERY PLAN"])
      .join("\n");
  });
}

beforeAll(async () => {
  t = await createTestDb();
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "target" }).returning(),
  ).id;

  // All seeding through the REAL reindex pipeline — never direct chunk INSERTs.
  targetPersonIds = [];
  for (let i = 0; i < TARGET_COUNT; i++) {
    targetPersonIds.push(await seedPerson(weakResume(i)));
  }
  for (let i = 0; i < FLOOD; i++) {
    await seedJob(strongPosting(i)); // flood: the other source
  }
}, 120_000);
afterAll(async () => {
  await t.drop();
});

function expectParadeDbCustomScan(plan: string) {
  expect(plan).toContain("Custom Scan (ParadeDB");
  expect(plan).toContain("Index: chunks_bm25_idx");
  expect(plan).toContain("TopKScanExecState");
}

describe("BM25 filter pushdown", () => {
  it("plans source as an indexed term filter inside the ParadeDB scan, no heap filter", async () => {
    const plan = await explainBm25Pool();
    // The leg runs as a ParadeDB custom scan over the contract-named index,
    // with the top-N (ORDER BY score LIMIT n) optimization active.
    expectParadeDbCustomScan(plan);
    // The predicate compiles to an indexed Tantivy `term` query…
    expect(plan).toContain('"term":{"field":"source"');
    // …and nothing re-checks it against the heap: no per-row heap_filter
    // inside the Tantivy query, no Postgres Filter node on the scan.
    expect(plan).not.toContain("heap_filter");
    expect(plan).not.toMatch(/^\s*Filter:/m);
  });

  it("the LATERAL batch keeps that indexed scan under its Nested Loop: no heap filter, no Filter node", async () => {
    const plan = await explainBm25Pool(
      bm25ChunkPoolBatchQuery("resume", [TERM, `${TERM} pulsar`], POOL_SIZE),
    );
    expect(plan).toContain("Nested Loop");
    expect(plan).toMatch(/Function Scan on (pg_catalog\.)?unnest/);
    expect(plan).toContain("Custom Scan (ParadeDB");
    expect(plan).toContain("Index: chunks_bm25_idx");
    expect(plan).toContain("TopKScanExecState");
    expect(plan).toContain('"term":{"field":"source"');
    expect(plan).not.toContain("heap_filter");
    expect(plan).not.toMatch(/^\s*Filter:/m);
  });
});

describe("top-N and filter row integrity under flood", () => {
  it("the flood really outscores the target rows (non-vacuity)", async () => {
    const targetRows = await fetchBm25Pool("resume");
    const crossSourceFlood = await fetchBm25Pool("job");

    // The flood fills the entire pool on its own…
    expect(crossSourceFlood).toHaveLength(POOL_SIZE);
    // …and every flood row outscores every target row: without the filter,
    // the target rows would place far outside the top LIMIT.
    const maxTargetScore = Math.max(...targetRows.map((row) => row.score));
    expect(Math.min(...crossSourceFlood.map((row) => row.score))).toBeGreaterThan(maxTargetScore);
  });

  it("returns every matching row of the filtered source and nothing else", async () => {
    const rows = await fetchBm25Pool("resume");

    // All TARGET_COUNT weak-scoring rows survive — the top-N optimization
    // does not let higher-scoring rows of the other source starve the
    // filtered pool (no row-drop, no under-fill).
    expect(rows).toHaveLength(TARGET_COUNT);
    expect(new Set(rows.map((row) => row.ownerId))).toEqual(new Set(targetPersonIds));
    // Zero cross-source leakage.
    for (const row of rows) {
      expect(targetPersonIds).toContain(row.ownerId);
      expect(row.text).toContain(TERM);
    }
  });
});
