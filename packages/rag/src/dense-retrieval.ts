import { chunks as chunksTable, jobRecruitingSql, jobs, type Transaction } from "@matchwire/db";
import { and, asc, cosineDistance, type SQL, sql } from "drizzle-orm";
import { EMBEDDING_MODEL } from "./embed";
import { enableIterativeScan, type IterativeScanProbe } from "./pgvector-capability";
import { sortHitsBestFirst } from "./search-shared";
import type { ChunkSource } from "./types";

/**
 * The dense chunk retrieval primitive is the one place that knows the
 * HNSW-eligible SQL shape. Every dense search surface (`match.ts`'s
 * `retrieveOwnerRankings`, `search.ts`'s `searchByEmbedding`, `job-search.ts`,
 * `candidate-similar.ts`) fetches its chunk pool through here; none builds its
 * own `ORDER BY` over `chunks.embedding`.
 *
 * The shape pgvector's HNSW gives an index path to is EXACTLY
 * `ORDER BY embedding <=> $query ASC LIMIT n` — a raw distance expression,
 * ascending, no secondary key. Both of the old form's deviations
 * (`1 - (…)` DESC arithmetic wrap, `id` tiebreak column) independently
 * disqualify the index and force a seq scan + full sort, so:
 *
 * - similarity (`1 - distance`) is computed in the SELECT list ONLY;
 * - the `id` tiebreak moves to an application-side re-sort of the fetched
 *   pool ({@link sortHitsBestFirst}: similarity DESC, id ASC — ≤ `limit`
 *   rows per source, cheap in memory), preserving the observable "chunks arrive
 *   best-first with deterministic ties" contract every caller relies on;
 * - the transaction is made iterative-scan-capable first
 *   ({@link enableIterativeScan}), so an index path bounded by
 *   `hnsw.ef_search` (default 40) cannot silently under-fill a pool
 *   larger than 40.
 *
 * The index is PARTIAL, one per source (ADR-0191): `chunks.embedding` carries
 * no mixed HNSW graph, only `chunks_embedding_<source>_idx` with
 * `WHERE source = '<source>'`. A query therefore names exactly one source,
 * as a LITERAL the planner can prove against the index predicate — a bind
 * parameter would not be provable under a generic plan. "Both sources" is
 * not a query shape at all: it is two single-source queries merged in
 * memory ({@link mergeDensePools}).
 *
 * Every engine statement that puts `chunks.embedding` into a distance
 * expression carries the running embedder's predicate (`embedding_model =
 * EMBEDDING_MODEL`): a row another embedder made lives in another
 * space, and its cosine against this query is noise. The predicate is a bind
 * parameter, NOT part of the partial index (the running value is no
 * literal), so it is a heap recheck after the graph walk — and the iterative
 * scan walks on past rows the rebuild has not reached yet until `LIMIT` rows
 * pass it, bounded by `hnsw.max_scan_tuples`. The two pool builders here are
 * every such statement. The engine's two reads that load stored vectors as
 * queries (`match-precompute.ts`, `candidate-similar.ts`) carry the predicate
 * too, and `occupationNeighbourQuery` in `@matchwire/db` filters
 * `occupations.embedding` the same way.
 *
 * The single-query pool returns a job chunk only while its job is published and
 * recruiting ({@link jobChunkIsOffered}, ADR-0082, ADR-0234). That condition is a recheck during
 * the graph walk too, so the walk goes on, within the same bound, until `LIMIT`
 * such chunks are found: no other job takes the place of one on offer. The batch pool has no such condition: it feeds
 * the stored rankings, and their reader checks publication when it loads the
 * jobs.
 */

/** One retrieved chunk row — the superset every dense surface projects from. */
export interface DenseChunkHit {
  /** Chunk id — the deterministic tiebreak key (and hybrid fusion key). */
  id: string;
  ownerType: "person" | "job";
  ownerId: string;
  section: string;
  text: string;
  similarity: number;
}

export interface DenseChunkPoolInput {
  /** The precomputed query embedding. */
  embedding: number[];
  /** Restrict to one document kind; omit for both (two index walks, merged). */
  source?: ChunkSource | undefined;
  /** Pool size to fetch (the caller's over-fetch is its own concern). */
  limit: number;
}

/** The single-source query input — the shape the builder accepts. */
export interface DenseChunkQueryInput extends DenseChunkPoolInput {
  source: ChunkSource;
}

/**
 * The `source` predicate, per source, as the SQL literal the partial index is
 * defined on. A `Record` over the union: adding a source to `ChunkSource`
 * fails typecheck here until its literal — and, by ADR-0191, its partial
 * index — exists. The lookup is the runtime check as well: a value outside
 * the table throws before any SQL is assembled.
 */
const SOURCE_LITERALS: Record<ChunkSource, SQL> = {
  resume: sql.raw("'resume'"),
  job: sql.raw("'job'"),
};

/**
 * Whether the job that owns a chunk is on offer now: published, and neither on
 * hold, filled nor closed. A chunk whose job row is gone reads NULL and does
 * not pass.
 *
 * A scalar subquery, not `EXISTS`: the planner can turn `EXISTS` into a join
 * and may then sort instead of walking the HNSW index in distance order. A
 * scalar subquery stays a filter on that walk, whatever the statistics of
 * `jobs` say.
 */
export function jobChunkIsOffered(): SQL {
  return sql`(SELECT ${jobs.publishedAt} IS NOT NULL AND ${jobRecruitingSql()} FROM ${jobs} WHERE ${jobs.id} = ${chunksTable.ownerId}) IS TRUE`;
}

/**
 * What the owner of a chunk must satisfy, per source, for the chunk to be
 * returned; `undefined` = no condition. A `Record` over the union, so a new
 * source fails typecheck until its condition is decided.
 */
const OWNER_CONDITIONS: Record<ChunkSource, () => SQL | undefined> = {
  // Person visibility depends on the reader, so the callers judge it.
  resume: () => undefined,
  job: jobChunkIsOffered,
};

/** The order in which an unrestricted pool walks the per-source indexes. */
const ALL_SOURCES: readonly ChunkSource[] = ["resume", "job"];

function sourceLiteral(source: ChunkSource): SQL {
  const literal = Object.hasOwn(SOURCE_LITERALS, source) ? SOURCE_LITERALS[source] : undefined;
  if (literal === undefined) {
    throw new Error(`dense retrieval: unknown chunk source ${JSON.stringify(source)}`);
  }
  return literal;
}

/**
 * The single-source query builder, exported separately so the db-int EXPLAIN
 * acceptance can inspect the EXACT SQL the surfaces issue (`Index Scan using
 * chunks_embedding_<source>_idx`, no `Sort` node) without duplicating it in a
 * test.
 */
export function denseChunkPoolQuery(tx: Transaction, input: DenseChunkQueryInput) {
  const source = sourceLiteral(input.source);
  const distance = cosineDistance(chunksTable.embedding, input.embedding);
  return (
    tx
      .select({
        id: chunksTable.id,
        ownerType: chunksTable.ownerType,
        ownerId: chunksTable.ownerId,
        section: chunksTable.section,
        text: chunksTable.text,
        similarity: sql<number>`1 - (${distance})`,
      })
      .from(chunksTable)
      // Retrieval is service-global: chunks live in the single shared
      // marketplace, so the filters are the source kind — spelled as the
      // literal the partial index predicate is defined on — and the running
      // embedder (a bind, rechecked on the heap), plus the owner's condition
      // for that source.
      .where(
        and(
          sql`${chunksTable.source} = ${source} AND ${chunksTable.embeddingModel} = ${EMBEDDING_MODEL}`,
          OWNER_CONDITIONS[input.source](),
        ),
      )
      // HNSW requires raw distance ASC with no secondary key.
      .orderBy(asc(distance))
      .limit(input.limit)
  );
}

/** The many-query input: one pool per embedding, all over ONE source. */
export interface DenseChunkPoolBatchInput {
  /** The precomputed query embeddings, in the order their pools come back. */
  embeddings: ReadonlyArray<number[]>;
  /** The one document kind every pool is drawn from. */
  source: ChunkSource;
  /** Pool size per embedding. */
  limit: number;
}

/**
 * The many-query sibling of {@link denseChunkPoolQuery}: every embedding's
 * pool in ONE statement. The embeddings travel as a single `vector[]`
 * parameter (`sql.param` — a bare array in the `sql` template would expand
 * to a tuple) unnested WITH ORDINALITY, and a LATERAL subquery per element
 * runs the single-query shape without the owner's condition — the same source
 * literal, the same raw-distance `ORDER BY`, the same `LIMIT` — so the
 * planner's inner path is the same partial-index walk, once per element, under
 * the same iterative scan. No outer `ORDER BY`: the per-pool order is decided in memory
 * ({@link sortHitsBestFirst}) exactly as for one query, and an outer sort
 * would only stand a `Sort` node over N × limit rows. The `idx` column is
 * how the rows find their pool again.
 */
export function denseChunkPoolBatchQuery(input: DenseChunkPoolBatchInput): SQL {
  const source = sourceLiteral(input.source);
  const vectors = sql.param(input.embeddings.map((embedding) => JSON.stringify(embedding)));
  return sql`
    SELECT q.idx, c.id, c.owner_type, c.owner_id, c.section, c.text, c.similarity
    FROM unnest(${vectors}::vector[]) WITH ORDINALITY AS q(vec, idx)
    CROSS JOIN LATERAL (
      SELECT id, owner_type, owner_id, section, text, 1 - (embedding <=> q.vec) AS similarity
      FROM chunks
      WHERE source = ${source} AND embedding_model = ${EMBEDDING_MODEL}
      ORDER BY embedding <=> q.vec
      LIMIT ${input.limit}
    ) c
  `;
}

/**
 * Merge per-source pools into one best-first pool of at most `limit` rows:
 * the best-first order over the CONCATENATION (similarity DESC, id ASC), cut
 * at `limit`. Pure; the pools' order does not matter, and `source` never
 * enters the ranking — an unrestricted read means "the global top `limit`
 * across both sources", never a per-source allotment.
 */
export function mergeDensePools<T extends { id: string; similarity: number }>(
  pools: ReadonlyArray<readonly T[]>,
  limit: number,
): T[] {
  return sortHitsBestFirst(pools.flat()).slice(0, limit);
}

/**
 * Fetch a dense chunk pool, best-first with deterministic ties: enable
 * iterative scan for this transaction (pgvector ≥ 0.8, probe-first), run the
 * HNSW-eligible query per source, re-sort the fetched pool (similarity DESC,
 * id ASC). With `source` given that is one index walk; without it, one walk
 * per source (each `LIMIT limit`) merged through {@link mergeDensePools}.
 */
export async function fetchDenseChunkPool(
  tx: Transaction,
  input: DenseChunkPoolInput,
  probe?: IterativeScanProbe,
): Promise<DenseChunkHit[]> {
  await enableIterativeScan(tx, probe);
  const sources = input.source === undefined ? ALL_SOURCES : [input.source];
  const pools: DenseChunkHit[][] = [];
  for (const source of sources) {
    pools.push(await denseChunkPoolQuery(tx, { ...input, source }));
  }
  return mergeDensePools(pools, input.limit);
}

/**
 * Fetch one dense pool per embedding in ONE statement, each ordered and cut
 * like one {@link fetchDenseChunkPool} call (best-first, deterministic ties, at
 * most `limit` rows). A job chunk can belong to a job that is not on offer, so
 * whoever shows a job from these pools checks that itself. The result
 * has EXACTLY `embeddings.length` pools in input order — an embedding with no
 * row (a source with no chunks) owns an empty pool rather than going missing,
 * so a caller zipping pools back onto its queries can never slip by one. No
 * embeddings → no statement, `[]`.
 */
export async function fetchDenseChunkPoolBatch(
  tx: Transaction,
  input: DenseChunkPoolBatchInput,
  probe?: IterativeScanProbe,
): Promise<DenseChunkHit[][]> {
  if (input.embeddings.length === 0) return [];
  await enableIterativeScan(tx, probe);
  const result = await tx.execute(denseChunkPoolBatchQuery(input));
  const pools: DenseChunkHit[][] = Array.from({ length: input.embeddings.length }, () => []);
  for (const row of result.rows as Array<{
    idx: string | number;
    id: string;
    owner_type: "person" | "job";
    owner_id: string;
    section: string;
    text: string;
    similarity: number;
  }>) {
    // WITH ORDINALITY counts from 1 and arrives as a bigint (a string).
    const poolIndex = Number(row.idx) - 1;
    const pool = pools[poolIndex];
    if (pool === undefined) {
      throw new RangeError(
        `dense retrieval: ordinality ${String(row.idx)} outside ${input.embeddings.length} query embeddings`,
      );
    }
    pool.push({
      id: String(row.id),
      ownerType: row.owner_type,
      ownerId: String(row.owner_id),
      section: String(row.section),
      text: String(row.text),
      similarity: Number(row.similarity),
    });
  }
  return pools.map((pool) => sortHitsBestFirst(pool));
}
