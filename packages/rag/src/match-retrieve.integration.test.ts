import { chunks as chunksTable, type Transaction, withTransaction } from "@matchwire/db";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DenseChunkHit, fetchDenseChunkPool } from "./dense-retrieval";
import {
  type Bm25ChunkPoolHit,
  bm25ChunkPoolQuery,
  type MatchRetrieval,
  type MatchRetrieveDeps,
  retrieveOwnerRankings,
} from "./match";
import { MATCH_PRECOMPUTE_POOL } from "./match-precompute";
import { seedGoldenCorpus } from "./testing/golden-retrieval/run";
import type { ChunkSource } from "./types";

/**
 * Retrieval identity: the precompute's retrieve stage issues one LATERAL
 * statement per leg per owner instead of one statement per chunk, and this
 * suite proves — over the golden corpus on a BM25-capable database, for EVERY
 * owner with chunks — that the rankings and the evidence it returns are
 * EXACTLY what the per-chunk fetchers return through the same absorb, ties
 * included. The per-chunk fetchers are injected through the retrieve's
 * `deps` seam; nothing else differs. On a dense-only database, the retriever
 * names are read by match-precompute's "dense-only: rows carry the dense
 * ranker id…".
 */

/** The per-chunk dense fetcher — one `fetchDenseChunkPool` call per embedding. */
const perChunkDense: NonNullable<MatchRetrieveDeps["fetchDensePools"]> = async (
  tx,
  embeddings,
  source,
  limit,
) => {
  const pools: DenseChunkHit[][] = [];
  for (const embedding of embeddings) {
    pools.push(await fetchDenseChunkPool(tx, { embedding, source, limit }));
  }
  return pools;
};

/** The per-chunk BM25 fetcher — one `bm25ChunkPoolQuery` per term, SQL order kept. */
const perChunkBm25: NonNullable<MatchRetrieveDeps["fetchBm25Pools"]> = async (
  tx,
  terms,
  source,
  limit,
) => {
  const pools: Bm25ChunkPoolHit[][] = [];
  for (const term of terms) {
    const result = await tx.execute(bm25ChunkPoolQuery(source, term, limit));
    pools.push(
      (result.rows as Array<{ owner_id: string; section: string; text: string }>).map((row) => ({
        ownerId: String(row.owner_id),
        section: String(row.section),
        text: String(row.text),
      })),
    );
  }
  return pools;
};

/** The last pool dropped — the retrieve MUST refuse, never zip one short. */
const droppedDense: NonNullable<MatchRetrieveDeps["fetchDensePools"]> = async (...args) =>
  (await perChunkDense(...args)).slice(0, -1);
const droppedBm25: NonNullable<MatchRetrieveDeps["fetchBm25Pools"]> = async (...args) =>
  (await perChunkBm25(...args)).slice(0, -1);

interface Owner {
  ownerType: "person" | "job";
  ownerId: string;
}

/** The same owner enumeration and chunk read order as the precompute engine. */
async function ownersWithChunks(t: TestDb): Promise<Owner[]> {
  return await t.db
    .selectDistinct({ ownerType: chunksTable.ownerType, ownerId: chunksTable.ownerId })
    .from(chunksTable)
    .orderBy(asc(chunksTable.ownerType), asc(chunksTable.ownerId));
}

async function ownerChunks(tx: Transaction, owner: Owner) {
  return await tx
    .select({ text: chunksTable.text, embedding: chunksTable.embedding })
    .from(chunksTable)
    .where(and(eq(chunksTable.ownerType, owner.ownerType), eq(chunksTable.ownerId, owner.ownerId)))
    .orderBy(chunksTable.section, chunksTable.text, chunksTable.id);
}

function counterpartOf(owner: Owner): ChunkSource {
  return owner.ownerType === "person" ? "job" : "resume";
}

/** A `Map` is compared by its entries IN ORDER — insertion order is part of the identity. */
function comparable(retrieval: MatchRetrieval) {
  return { rankings: retrieval.rankings, evidence: [...retrieval.evidence.entries()] };
}

for (const mode of ["hybrid"] as const) {
  describe(`retrieveOwnerRankings identity over the golden corpus (${mode})`, () => {
    let t: TestDb;
    let owners: Owner[];
    const bm25Capable = mode === "hybrid";

    beforeAll(async () => {
      t = await createTestDb();
      await seedGoldenCorpus(t);
      owners = await ownersWithChunks(t);
    }, 180_000);
    afterAll(async () => {
      await t.drop();
    });

    it("returns the same rankings and evidence as the per-chunk fetchers for every owner", async () => {
      expect(owners.length).toBeGreaterThan(0);
      let multiChunkOwnerCount = 0;
      let longRankingOwnerCount = 0;
      await withTransaction(t.db, async (tx) => {
        for (const owner of owners) {
          const sourceChunks = await ownerChunks(tx, owner);
          const source = counterpartOf(owner);
          const batched = await retrieveOwnerRankings(
            tx,
            sourceChunks,
            source,
            MATCH_PRECOMPUTE_POOL,
            bm25Capable,
          );
          const perChunk = await retrieveOwnerRankings(
            tx,
            sourceChunks,
            source,
            MATCH_PRECOMPUTE_POOL,
            bm25Capable,
            { fetchDensePools: perChunkDense, fetchBm25Pools: perChunkBm25 },
          );
          expect(comparable(batched), `${owner.ownerType} ${owner.ownerId}`).toEqual(
            comparable(perChunk),
          );
          expect(batched.retrievers).toEqual(bm25Capable ? ["dense", "bm25"] : ["dense"]);
          if (sourceChunks.length >= 2) multiChunkOwnerCount += 1;
          if (batched.rankings.some((ranking) => ranking.length >= 2)) longRankingOwnerCount += 1;
        }
      });
      // Anti-vacuity: the comparison saw owners whose batch spans several
      // chunks, and rankings where order can actually differ.
      expect(multiChunkOwnerCount).toBeGreaterThan(0);
      expect(longRankingOwnerCount).toBeGreaterThan(0);
    }, 180_000);

    it("refuses a fetcher that comes back one pool short (RangeError), never zips the rest", async () => {
      const owner = owners.find((candidate) => candidate.ownerType === "person");
      expect(owner).toBeDefined();
      if (owner === undefined) return;
      await withTransaction(t.db, async (tx) => {
        const sourceChunks = await ownerChunks(tx, owner);
        expect(sourceChunks.length).toBeGreaterThan(0);
        await expect(
          retrieveOwnerRankings(
            tx,
            sourceChunks,
            counterpartOf(owner),
            MATCH_PRECOMPUTE_POOL,
            bm25Capable,
            {
              fetchDensePools: droppedDense,
            },
          ),
        ).rejects.toThrow(RangeError);
        if (bm25Capable) {
          await expect(
            retrieveOwnerRankings(
              tx,
              sourceChunks,
              counterpartOf(owner),
              MATCH_PRECOMPUTE_POOL,
              true,
              {
                fetchBm25Pools: droppedBm25,
              },
            ),
          ).rejects.toThrow(RangeError);
        }
      });
    });
  });
}
