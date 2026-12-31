import { chunks as chunksTable, getDb, QUERY_EMBEDDING_TIMEOUT_MS } from "@matchwire/db";
import type { DisclosureContext } from "@matchwire/schema";
import { and, eq, inArray, or } from "drizzle-orm";
import { bm25Search } from "./bm25";
import { jobChunkIsOffered } from "./dense-retrieval";
import { embedTexts } from "./embed";
import type { EmbedTexts } from "./reindex";
import { fuseRankings } from "./rrf";
import type { SearchOptions } from "./search";
import { searchByEmbedding } from "./search";

export interface HybridHit {
  id: string;
  ownerType: "person" | "job";
  ownerId: string;
  section: string;
  text: string;
  /** Reciprocal-rank-fusion score (higher = better). */
  rrfScore: number;
}

export interface HybridSearchOptions extends SearchOptions {
  /** Candidates pulled from each retriever before fusion. Default = 4× limit. */
  poolSize?: number;
  /** RRF dampening constant. Default 60. */
  rrfK?: number;
}

/** Injectable seams (defaults are the real ones), the `SearchDeps` pattern. */
export interface HybridSearchDeps {
  /** The query-embedding seam. Default {@link embedTexts} (needs `OPENAI_API_KEY`). */
  embed?: EmbedTexts;
  /**
   * How long the search waits on `embed` for the query vector. Default
   * `QUERY_EMBEDDING_TIMEOUT_MS` (`@matchwire/db`); a test passes a shorter one.
   */
  queryEmbeddingTimeoutMs?: number;
}

/**
 * Hybrid retrieval: dense (pgvector cosine) + sparse (BM25) fused with RRF
 * (ADR-0021). Each retriever returns a `poolSize` pool; the pools are fused and
 * the top `limit` chunks re-hydrated.
 *
 * Opt-in: vector-only stays the default until hybrid clears the +5% NDCG gate on
 * the golden dataset (see `compareNdcg`). Needs `OPENAI_API_KEY`, a database, and
 * the ParadeDB `pg_search` index.
 *
 * Retrieval and re-hydration are service-global over the shared chunk
 * corpus; `context` keeps the lane shape. The re-hydration returns job chunks
 * of published jobs only, so the result can hold fewer than `limit` hits.
 */
export async function hybridSearch(
  query: string,
  context: DisclosureContext,
  options: HybridSearchOptions = {},
  deps: HybridSearchDeps = {},
): Promise<HybridHit[]> {
  const embed = deps.embed ?? embedTexts;
  const queryEmbeddingTimeoutMs = deps.queryEmbeddingTimeoutMs ?? QUERY_EMBEDDING_TIMEOUT_MS;
  const limit = options.limit ?? 10;
  const poolSize = options.poolSize ?? limit * 4;

  const [embedding] = await embed([query], {
    abortSignal: AbortSignal.timeout(queryEmbeddingTimeoutMs),
  });
  if (!embedding) return [];

  const [dense, sparse] = await Promise.all([
    // This dormant lane keeps its direct `getDb()` call localized at its own
    // boundary until it is adopted and receives explicit DB injection.
    searchByEmbedding(getDb(), context, {
      embedding,
      source: options.source,
      limit: poolSize,
    }),
    bm25Search(query, context, { source: options.source, limit: poolSize }),
  ]);

  const fused = fuseRankings([dense.map((h) => h.id), sparse.map((h) => h.id)], {
    k: options.rrfK,
  }).slice(0, limit);
  if (fused.length === 0) return [];

  const rows = await getDb()
    .select({
      id: chunksTable.id,
      ownerType: chunksTable.ownerType,
      ownerId: chunksTable.ownerId,
      section: chunksTable.section,
      text: chunksTable.text,
    })
    .from(chunksTable)
    .where(
      and(
        inArray(
          chunksTable.id,
          fused.map((f) => f.id),
        ),
        or(eq(chunksTable.source, "resume"), jobChunkIsOffered()),
      ),
    );

  const byId = new Map(rows.map((row) => [row.id, row]));
  return fused.flatMap(({ id, score }) => {
    const row = byId.get(id);
    return row ? [{ ...row, rrfScore: score }] : [];
  });
}
