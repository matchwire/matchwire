import type { Transaction } from "@matchwire/db";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type DenseChunkHit,
  denseChunkPoolBatchQuery,
  denseChunkPoolQuery,
  fetchDenseChunkPoolBatch,
  mergeDensePools,
} from "./dense-retrieval";
import { EMBEDDING_MODEL } from "./embed";
import type { ChunkSource } from "./types";

/**
 * DB-free proofs of the two pure halves of dense retrieval (ADR-0191):
 *
 * - `mergeDensePools` is the best-first order over the concatenation cut at
 *   `limit` — so an unrestricted read is the global top `limit`, never a
 *   per-source allotment, and the pools' order never shows.
 * - the builder embeds the source as a LITERAL the partial index predicate
 *   is defined on (never a bind parameter), and refuses a value outside the
 *   literal table before touching the transaction at all.
 */

const hitArb: fc.Arbitrary<DenseChunkHit> = fc.record({
  id: fc.uuid(),
  ownerType: fc.constantFrom("person", "job"),
  ownerId: fc.uuid(),
  section: fc.constantFrom("summary", "work", "skills", "description"),
  text: fc.string({ maxLength: 8 }),
  // A coarse grid, so ties are frequent and the id tiebreak is exercised.
  similarity: fc.integer({ min: -4, max: 4 }).map((n) => n / 4),
});
const poolsArb = fc.array(fc.array(hitArb, { maxLength: 12 }), { maxLength: 4 });
const limitArb = fc.integer({ min: 0, max: 30 });

describe("mergeDensePools", () => {
  it("is invariant under the order of the pools", () => {
    fc.assert(
      fc.property(poolsArb, limitArb, (pools, limit) => {
        const merged = mergeDensePools(pools, limit);
        expect(mergeDensePools([...pools].reverse(), limit)).toEqual(merged);
        // One pool per row is the same multiset — same answer.
        expect(
          mergeDensePools(
            pools.flat().map((hit) => [hit]),
            limit,
          ),
        ).toEqual(merged);
      }),
    );
  });

  it("returns min(limit, total) rows, best-first with ties on id ascending", () => {
    fc.assert(
      fc.property(poolsArb, limitArb, (pools, limit) => {
        const merged = mergeDensePools(pools, limit);
        expect(merged).toHaveLength(Math.min(limit, pools.flat().length));
        for (let i = 1; i < merged.length; i++) {
          const previous = merged[i - 1] as DenseChunkHit;
          const current = merged[i] as DenseChunkHit;
          expect(
            previous.similarity > current.similarity ||
              (previous.similarity === current.similarity && previous.id < current.id),
          ).toBe(true);
        }
      }),
    );
  });

  it("takes the global top limit across pools, never a per-source allotment", () => {
    // Every resume hit outranks every job hit; limit 3 must return only resume.
    const resume = ["a", "b", "c", "d"].map((id) => ({ id, similarity: 0.9 }));
    const job = ["e", "f", "g", "h"].map((id) => ({ id, similarity: 0.1 }));
    expect(mergeDensePools([job, resume], 3).map((hit) => hit.id)).toEqual(["a", "b", "c"]);
  });
});

describe("denseChunkPoolQuery's source literal table", () => {
  /** A drizzle instance whose driver records calls and never reaches a database. */
  function queryOnlyTx(): { tx: Transaction; calls: () => number } {
    let callCount = 0;
    const db = drizzle(async () => {
      callCount += 1;
      return { rows: [] };
    });
    return { tx: db as unknown as Transaction, calls: () => callCount };
  }
  const embedding = [0.25, 0.5, 0.75];

  it.each<ChunkSource>(["resume", "job"])(
    "%s: the predicate is the literal the partial index is defined on, not a parameter",
    (source) => {
      const { tx, calls } = queryOnlyTx();
      const { sql, params } = denseChunkPoolQuery(tx, { embedding, source, limit: 7 }).toSQL();
      expect(sql).toContain(`"chunks"."source" = '${source}'`);
      expect(params).not.toContain(source);
      // The embedding appears twice because both the projection and the sort use it.
      const vector = JSON.stringify(embedding);
      expect(params).toEqual([vector, EMBEDDING_MODEL, vector, 7]);
      expect(sql).toContain(`"chunks"."embedding_model" = $2`);
      // HNSW-eligible shape: raw distance ascending, no secondary key.
      expect(sql).toMatch(/order by "chunks"\."embedding" <=> \$3 asc limit \$4$/);
      // Only the job walk reads the owner, and the pinned parameters above show
      // that this read binds nothing.
      expect(sql.includes('FROM "jobs"')).toBe(source === "job");
      expect(calls()).toBe(0);
    },
  );

  it("refuses a source outside the table before any SQL is assembled", () => {
    const { tx, calls } = queryOnlyTx();
    for (const source of ["cover_letter", "", "toString", "constructor"]) {
      expect(() =>
        denseChunkPoolQuery(tx, { embedding, source: source as ChunkSource, limit: 7 }),
      ).toThrow(/unknown chunk source/);
    }
    expect(calls()).toBe(0);
  });
});

describe("denseChunkPoolBatchQuery (the LATERAL batch the precompute issues)", () => {
  const embeddings = [
    [0.25, 0.5, 0.75],
    [0.5, 0.25, 0.125],
  ];

  it.each<ChunkSource>(["resume", "job"])(
    "%s: one vector[] parameter unnested WITH ORDINALITY, the source a literal, the single-query shape inside the LATERAL",
    (source) => {
      const { sql, params } = new PgDialect().sqlToQuery(
        denseChunkPoolBatchQuery({ embeddings, source, limit: 9 }),
      );
      expect(sql).toMatch(/unnest\(\$1::vector\[\]\) with ordinality/i);
      expect(sql).toMatch(/cross join lateral/i);
      expect(sql).toContain(`source = '${source}'`);
      expect(params).not.toContain(source);
      // The embeddings travel as ONE array parameter of per-vector JSON — never
      // tuple-expanded into one parameter per vector — and the running embedder
      // and the limit are the only other parameters.
      expect(params).toEqual([
        embeddings.map((embedding) => JSON.stringify(embedding)),
        EMBEDDING_MODEL,
        9,
      ]);
      expect(sql).toMatch(/AND embedding_model = \$2/);
      // HNSW-eligible inner shape: raw distance ascending against the unnested
      // vector, no secondary key, the limit right after.
      expect(sql).toMatch(/order by embedding <=> q\.vec\s+limit \$3\s*\)/i);
      // No outer ORDER BY: the per-pool order is decided in memory.
      expect(sql.match(/order by/gi)).toHaveLength(1);
    },
  );

  it("refuses a source outside the literal table before any SQL is assembled", () => {
    for (const source of ["cover_letter", "", "toString", "constructor"]) {
      expect(() =>
        denseChunkPoolBatchQuery({ embeddings, source: source as ChunkSource, limit: 9 }),
      ).toThrow(/unknown chunk source/);
    }
  });

  it("fetchDenseChunkPoolBatch with no embeddings issues no statement and returns []", async () => {
    let callCount = 0;
    const db = drizzle(async () => {
      callCount += 1;
      return { rows: [] };
    });
    const pools = await fetchDenseChunkPoolBatch(db as unknown as Transaction, {
      embeddings: [],
      source: "resume",
      limit: 9,
    });
    expect(pools).toEqual([]);
    expect(callCount).toBe(0);
  });
});
