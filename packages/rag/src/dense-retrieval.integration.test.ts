import { chunks, EMBEDDING_DIMENSIONS, jobs, organizations, withTransaction } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { JOB_POSTING_VERSION } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  denseChunkPoolBatchQuery,
  denseChunkPoolQuery,
  fetchDenseChunkPool,
  fetchDenseChunkPoolBatch,
} from "./dense-retrieval";
import { EMBEDDING_MODEL } from "./embed";
import {
  hasIterativeScanCapability,
  resetIterativeScanCapabilityCache,
} from "./pgvector-capability";

/**
 * These database integration tests prove the dense retrieval SQL is
 * HNSW-eligible and behaves correctly past the ef_search
 * horizon.
 *
 * - Planner proof over the real query: the three dense surfaces besides the
 *   precompute (search.ts `searchByEmbedding`, job-search.ts,
 *   candidate-similar.ts) issue their chunk pools through the ONE builder
 *   `denseChunkPoolQuery`, so EXPLAINing that builder per source IS the EXPLAIN
 *   of all three surfaces: `Index Scan using chunks_embedding_<source>_idx` —
 *   the partial index of THAT source (ADR-0191) — no `Sort` node, no
 *   `Seq Scan`.
 * - Merge proof: an unrestricted `fetchDenseChunkPool` walks both partial
 *   indexes and merges best-first — the global top `limit`, never a
 *   per-source allotment, ties on id regardless of source.
 * - LATERAL batch proof: the precompute's one-statement-per-owner batch
 *   (`denseChunkPoolBatchQuery`) plans as a Nested Loop whose inner path is
 *   the SAME partial-index walk — `Function Scan on unnest`, exactly one
 *   `Index Scan using chunks_embedding_<source>_idx`, no Sort, no Seq Scan —
 *   and its pools equal the single-query fetch pool by pool past the
 *   ef_search horizon, ties and all.
 * - Iterative scan proof: with more matching rows than `hnsw.ef_search`
 *   (default 40) behind the index path, a non-iterative scan silently
 *   under-fills; `fetchDenseChunkPool` must return the full LIMIT.
 * - Publication: the job pool holds published jobs' chunks only and still
 *   fills its LIMIT.
 * - Tie determinism: identical embeddings order by (similarity DESC,
 *   id ASC), stable across runs — the app-side re-sort carries the
 *   determinism the ORDER BY no longer can.
 * - Probe: `pg_extension.extversion` answers ≥ 0.8 on this image, memoized.
 */

let t: TestDb;

/** A distinct unit-ish 1536-dim embedding: cos/sin in the first two axes. */
function angleEmbedding(radians: number): number[] {
  const v = new Array<number>(1536).fill(0);
  v[0] = Math.cos(radians);
  v[1] = Math.sin(radians);
  return v;
}

const queryEmbedding = angleEmbedding(0);

function chunkRow(
  embedding: number[],
  text: string,
  source: "resume" | "job" = "resume",
  ownerId: string = crypto.randomUUID(),
) {
  return {
    ownerType: source === "resume" ? ("person" as const) : ("job" as const),
    ownerId,
    source,
    section: "summary",
    text,
    embedding,
    embeddingModel: EMBEDDING_MODEL,
    embeddingDims: EMBEDDING_DIMENSIONS,
  };
}

async function seedJob(publishedAt: Date | null): Promise<string> {
  const organization = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  );
  const title = "Role";
  const posting = {
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description: "seeded",
    hiringOrganization: { name: "organization" },
  };
  return first(
    await t.db
      .insert(jobs)
      .values({ organizationId: organization.id, title, posting, publishedAt })
      .returning(),
  ).id;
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
 * EXPLAIN the exact SQL production issues. On a tiny test corpus the
 * planner prefers seq/bitmap scans + an explicit Sort, so those strategies
 * are cost-penalized (`enable_seqscan/bitmapscan/sort = off`) — what
 * remains cheap is an index path that already provides the ORDER BY order.
 * Disabled strategies are cost penalties rather than prohibitions, so the
 * assertions still verify that the chosen plan contains no Sort.
 * EXPLAIN cannot carry bind parameters, so the query is PREPAREd and
 * EXPLAIN EXECUTEd with literal arguments inside one transaction — under
 * `plan_cache_mode = force_generic_plan`, because a prepared statement
 * converges to the generic plan and that is the plan the partial index
 * predicate must be provable from: with the source as a bind parameter the
 * generic plan cannot use the partial index and falls to Seq Scan + Sort
 * (measured), which is why the builder embeds the source as a literal.
 */
async function explainDensePool(source: "resume" | "job"): Promise<string> {
  return await withTransaction(t.db, async (tx) => {
    await tx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
    await tx.execute(sql`SET LOCAL enable_sort = off`);
    const query = denseChunkPoolQuery(tx, {
      embedding: queryEmbedding,
      source,
      limit: 10,
    });
    const { sql: text, params } = query.toSQL();
    await tx.execute(sql.raw(`PREPARE dense_planner_probe AS ${text}`));
    const result = await tx.execute(
      sql.raw(`EXPLAIN EXECUTE dense_planner_probe(${params.map(toLiteral).join(", ")})`),
    );
    await tx.execute(sql.raw("DEALLOCATE dense_planner_probe"));
    return (result.rows as Array<{ "QUERY PLAN": string }>)
      .map((row) => row["QUERY PLAN"])
      .join("\n");
  });
}

/**
 * The batch builder's EXPLAIN, under the same penalties and the same generic
 * plan as {@link explainDensePool}; the builder is raw `sql`, so the dialect
 * renders it (the single-query builder carries its own `toSQL`).
 */
async function explainDenseBatch(source: "resume" | "job"): Promise<string> {
  return await withTransaction(t.db, async (tx) => {
    await tx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
    await tx.execute(sql`SET LOCAL enable_sort = off`);
    const { sql: text, params } = new PgDialect().sqlToQuery(
      denseChunkPoolBatchQuery({
        embeddings: [queryEmbedding, angleEmbedding(0.3), angleEmbedding(0.6)],
        source,
        limit: 10,
      }),
    );
    await tx.execute(sql.raw(`PREPARE dense_batch_planner_probe AS ${text}`));
    const result = await tx.execute(
      sql.raw(`EXPLAIN EXECUTE dense_batch_planner_probe(${params.map(toLiteral).join(", ")})`),
    );
    await tx.execute(sql.raw("DEALLOCATE dense_batch_planner_probe"));
    return (result.rows as Array<{ "QUERY PLAN": string }>)
      .map((row) => row["QUERY PLAN"])
      .join("\n");
  });
}

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  resetIterativeScanCapabilityCache();
  await truncateAll(t.db);
});

describe("HNSW index eligibility", () => {
  // Both sources are seeded in every case, so the planner has the OTHER
  // source's partial index available and the assertion on the index NAME is
  // what proves the predicate routed the walk to the right graph.
  it.each([
    ["resume", "chunks_embedding_resume_idx"],
    ["job", "chunks_embedding_job_idx"],
  ] as const)(
    "the dense pool query for %s plans as an Index Scan over %s, no Sort, no Seq Scan",
    async (source, indexName) => {
      await t.db
        .insert(chunks)
        .values([
          chunkRow(angleEmbedding(0.1), "seeded resume", "resume"),
          chunkRow(angleEmbedding(0.1), "seeded job", "job"),
        ]);
      const plan = await explainDensePool(source);
      expect(plan).toContain(`Index Scan using ${indexName}`);
      expect(plan).not.toContain("Sort");
      expect(plan).not.toContain("Seq Scan");
      // Exactly one walk of the graph, and it is this source's. A job chunk's
      // job is read by id, through whichever unique index the planner picks.
      expect(plan.match(/Index Scan using \S+ on chunks/g)).toEqual([
        `Index Scan using ${indexName} on chunks`,
      ]);
      expect(plan.match(/Index Scan using \S+ on jobs/g) ?? []).toHaveLength(
        source === "job" ? 1 : 0,
      );
    },
  );

  it.each([
    ["resume", "chunks_embedding_resume_idx"],
    ["job", "chunks_embedding_job_idx"],
  ] as const)(
    "the LATERAL batch for %s plans as a Nested Loop over unnest with ONE inner Index Scan over %s, no Sort, no Seq Scan",
    async (source, indexName) => {
      await t.db
        .insert(chunks)
        .values([
          chunkRow(angleEmbedding(0.1), "seeded resume", "resume"),
          chunkRow(angleEmbedding(0.1), "seeded job", "job"),
        ]);
      const plan = await explainDenseBatch(source);
      expect(plan).toContain("Nested Loop");
      expect(plan).toMatch(/Function Scan on (pg_catalog\.)?unnest/);
      expect(plan).toContain(`Index Scan using ${indexName}`);
      expect(plan).not.toContain("Sort");
      expect(plan).not.toContain("Seq Scan");
      // Exactly one index walk (the inner path, rescanned per element), and it
      // is this source's partial index — never the other source's, never both.
      expect(plan.match(/Index Scan using \S+/g)).toEqual([`Index Scan using ${indexName}`]);
    },
  );
});

describe("the running embedder's predicate", () => {
  it("a row another embedder made never enters a pool — single query, batch, and the unrestricted merge alike", async () => {
    // Two rows with the SAME vector: one by the running embedder, one by
    // another. Only the running one may answer, and the pool still fills.
    const current = chunkRow(queryEmbedding, "current");
    const other = { ...chunkRow(queryEmbedding, "other"), embeddingModel: "embedder-elsewhere" };
    const filler = Array.from({ length: 5 }, (_, i) =>
      chunkRow(angleEmbedding((i + 1) * 0.1), `filler ${i}`),
    );
    const otherJob = {
      ...chunkRow(queryEmbedding, "other job", "job"),
      embeddingModel: "embedder-elsewhere",
    };
    await t.db.insert(chunks).values([current, other, otherJob, ...filler]);

    const { single, batch, merged, statement } = await withTransaction(t.db, async (tx) => ({
      single: await fetchDenseChunkPool(tx, {
        embedding: queryEmbedding,
        source: "resume",
        limit: 3,
      }),
      batch: await fetchDenseChunkPoolBatch(tx, {
        embeddings: [queryEmbedding],
        source: "resume",
        limit: 3,
      }),
      merged: await fetchDenseChunkPool(tx, { embedding: queryEmbedding, limit: 10 }),
      statement: denseChunkPoolQuery(tx, {
        embedding: queryEmbedding,
        source: "resume",
        limit: 3,
      }).toSQL(),
    }));

    expect(single.map((hit) => hit.text)).toEqual(["current", "filler 0", "filler 1"]);
    expect(batch[0]?.map((hit) => hit.text)).toEqual(["current", "filler 0", "filler 1"]);
    expect(merged.map((hit) => hit.text)).not.toContain("other");
    expect(merged.map((hit) => hit.text)).not.toContain("other job");
    expect(merged).toHaveLength(6);
    // The predicate is a bind, never a literal in the statement, and it is
    // the running embedder's id.
    expect(statement.sql).toMatch(/"embedding_model" = \$\d/);
    expect(statement.params).toContain(EMBEDDING_MODEL);
  });
});

describe("LATERAL batch identity with the single-query fetch", () => {
  it("returns one pool per embedding equal to fetchDenseChunkPool's, past the ef_search horizon, ties included", async () => {
    // 60 resume rows: 50 distinct angles plus 10 PLANTED duplicates of the
    // first ten angles (identical embeddings → tied similarity, distinct
    // ids), and a few job rows the source predicate must keep out. limit 60
    // ≥ every row, so no tie straddles the cut and the identity is exact.
    const rows = [
      ...Array.from({ length: 50 }, (_, i) => chunkRow(angleEmbedding((i + 1) * 0.01), `r ${i}`)),
      ...Array.from({ length: 10 }, (_, i) =>
        chunkRow(angleEmbedding((i + 1) * 0.01), `r dup ${i}`),
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        chunkRow(angleEmbedding((i + 1) * 0.01), `j ${i}`, "job"),
      ),
    ];
    await t.db.insert(chunks).values(rows);
    const queries = [queryEmbedding, angleEmbedding(0.3), angleEmbedding(0.6)];

    const { batch, single } = await withTransaction(t.db, async (tx) => {
      const batch = await fetchDenseChunkPoolBatch(tx, {
        embeddings: queries,
        source: "resume",
        limit: 60,
      });
      const single = [];
      for (const embedding of queries) {
        single.push(await fetchDenseChunkPool(tx, { embedding, source: "resume", limit: 60 }));
      }
      return { batch, single };
    });

    expect(batch).toHaveLength(3);
    expect(batch).toEqual(single);
    // Anti-vacuity: (a) every pool is FULL — 60 > ef_search's 40, so a
    // non-iterative inner scan would have stopped at 40 …
    for (const pool of batch) expect(pool).toHaveLength(60);
    // … (b) the comparison covered tied neighbours (equal similarity,
    // different id) …
    const tiedPairs = batch
      .flatMap((pool) => pool.slice(1).map((hit, i) => [pool[i], hit] as const))
      .filter(([a, b]) => a !== undefined && a.similarity === b.similarity && a.id !== b.id);
    expect(tiedPairs.length).toBeGreaterThan(0);
    // … and (c) the pools are pairwise distinct, so a pool landing one
    // ordinality off could not pass.
    expect(batch[0]).not.toEqual(batch[1]);
    expect(batch[1]).not.toEqual(batch[2]);
    expect(batch[0]).not.toEqual(batch[2]);
    // The predicate held inside the LATERAL: nothing from the other source.
    expect(batch.flat().every((hit) => hit.ownerType === "person")).toBe(true);
  });

  it("gives an embedding with no counterpart row an EMPTY pool, never a missing one", async () => {
    await t.db
      .insert(chunks)
      .values(Array.from({ length: 4 }, (_, i) => chunkRow(angleEmbedding(i * 0.1), `r ${i}`)));
    const pools = await withTransaction(t.db, (tx) =>
      fetchDenseChunkPoolBatch(tx, {
        embeddings: [queryEmbedding, angleEmbedding(0.3), angleEmbedding(0.6)],
        source: "job",
        limit: 10,
      }),
    );
    expect(pools).toEqual([[], [], []]);
  });
});

describe("unrestricted pool: one walk per source, merged best-first", () => {
  it("interleaves both sources by similarity and cuts at limit", async () => {
    // resume at odd angles, job at even angles: similarity strictly
    // decreases along the angle, so a best-first merge alternates sources.
    const jobId = await seedJob(new Date());
    const rows = Array.from({ length: 12 }, (_, i) =>
      i % 2 === 0
        ? chunkRow(angleEmbedding((i + 1) * 0.01), `chunk ${i}`)
        : chunkRow(angleEmbedding((i + 1) * 0.01), `chunk ${i}`, "job", jobId),
    );
    await t.db.insert(chunks).values(rows);

    const hits = await withTransaction(t.db, (tx) =>
      fetchDenseChunkPool(tx, { embedding: queryEmbedding, limit: 8 }),
    );

    expect(hits).toHaveLength(8);
    const similarities = hits.map((hit) => hit.similarity);
    expect(similarities).toEqual([...similarities].sort((a, b) => b - a));
    expect(hits.map((hit) => hit.text)).toEqual(Array.from({ length: 8 }, (_, i) => `chunk ${i}`));
    expect(hits.map((hit) => hit.ownerType)).toEqual([
      "person",
      "job",
      "person",
      "job",
      "person",
      "job",
      "person",
      "job",
    ]);
  });

  it("breaks ties on id ascending regardless of source, identically across runs", async () => {
    // The same embedding in both sources: the merged order is id ascending
    // across the two pools (a per-source concatenation would group them).
    const embedding = angleEmbedding(0.2);
    const jobId = await seedJob(new Date());
    await t.db
      .insert(chunks)
      .values([
        ...Array.from({ length: 3 }, (_, i) => chunkRow(embedding, `tie resume ${i}`, "resume")),
        ...Array.from({ length: 3 }, (_, i) => chunkRow(embedding, `tie job ${i}`, "job", jobId)),
      ]);

    const runs: Array<Array<{ id: string; ownerType: "person" | "job" }>> = [];
    for (let i = 0; i < 3; i++) {
      runs.push(
        await withTransaction(t.db, (tx) =>
          fetchDenseChunkPool(tx, { embedding: queryEmbedding, limit: 6 }),
        ),
      );
    }

    const [firstRun, ...rest] = runs;
    expect(firstRun).toHaveLength(6);
    const ids = (firstRun ?? []).map((hit) => hit.id);
    // Six DISTINCT rows (a predicate-less walk would return duplicates).
    expect(new Set(ids).size).toBe(6);
    expect(ids).toEqual([...ids].sort());
    expect(new Set((firstRun ?? []).map((hit) => hit.ownerType))).toEqual(
      new Set(["person", "job"]),
    );
    for (const run of rest) {
      expect(run.map((hit) => hit.id)).toEqual(ids);
    }
  });
});

describe("iterative scan past the ef_search horizon", () => {
  it("returns the full LIMIT when matching rows exceed hnsw.ef_search's default 40", async () => {
    // 60 distinct-distance rows in one source. A plain (non-
    // iterative) HNSW scan yields at most ef_search (default 40) tuples, so
    // limit=60 would silently under-fill; strict_order iterative scan keeps
    // walking the graph until the LIMIT is satisfied.
    const rows = Array.from({ length: 60 }, (_, i) =>
      chunkRow(angleEmbedding((i + 1) * 0.01), `chunk ${i}`),
    );
    await t.db.insert(chunks).values(rows);

    const hits = await withTransaction(t.db, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      return await fetchDenseChunkPool(tx, {
        embedding: queryEmbedding,
        source: "resume",
        limit: 60,
      });
    });

    expect(hits).toHaveLength(60);
    // Best-first: distances grow with the angle, so similarity is strictly
    // descending — the fetched pool arrives in exact distance order.
    const similarities = hits.map((hit) => hit.similarity);
    expect(similarities).toEqual([...similarities].sort((a, b) => b - a));
  });
});

describe("job chunks of published jobs only", () => {
  it("fills the limit with published jobs' chunks past more than ef_search nearer ones of other jobs", async () => {
    const published = await seedJob(new Date());
    const unpublished = await seedJob(null);
    await t.db
      .insert(chunks)
      .values([
        ...Array.from({ length: 60 }, (_, i) =>
          chunkRow(angleEmbedding((i + 1) * 0.001), `unpublished ${i}`, "job", unpublished),
        ),
        ...Array.from({ length: 5 }, (_, i) =>
          chunkRow(angleEmbedding((i + 1) * 0.001), `no job row ${i}`, "job"),
        ),
        ...Array.from({ length: 10 }, (_, i) =>
          chunkRow(angleEmbedding(0.5 + i * 0.01), `published ${i}`, "job", published),
        ),
      ]);

    const hits = await withTransaction(t.db, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      return await fetchDenseChunkPool(tx, { embedding: queryEmbedding, source: "job", limit: 8 });
    });

    expect(hits.map((hit) => hit.text)).toEqual(
      Array.from({ length: 8 }, (_, i) => `published ${i}`),
    );
  });
});

describe("pgvector capability probe on the real database", () => {
  it("reports true (this image ships pgvector ≥ 0.8), memoized after the first probe", async () => {
    await withTransaction(t.db, async (tx) => {
      expect(await hasIterativeScanCapability(tx)).toBe(true);
      // Memoized: a probe that would throw is never consulted.
      expect(
        await hasIterativeScanCapability(tx, async () => {
          throw new Error("must not be called");
        }),
      ).toBe(true);
    });
  });
});
