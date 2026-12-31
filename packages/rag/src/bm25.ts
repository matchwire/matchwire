import { getDb } from "@matchwire/db";
import type { DisclosureContext } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import type { ChunkSource } from "./types";

export interface Bm25Hit {
  id: string;
  /** BM25 relevance score (higher = better). */
  score: number;
}

export interface Bm25Options {
  /** Max hits to return. Default 10. */
  limit?: number;
  /** Restrict to one document kind. */
  source?: ChunkSource;
}

/**
 * Sparse BM25 retrieval over chunk text via ParadeDB `pg_search` (the `@@@`
 * match operator). Returns chunk ids ranked by BM25 score — the lexical half of
 * hybrid search, catching exact tokens (skills, certs, company names) that dense
 * search misses. Raw SQL because Drizzle does not model `@@@`.
 *
 * Requires the `pg_search` extension and the `chunks_bm25_idx` index — see
 * `packages/db/paradedb/` and ADR-0021. Needs a reachable database.
 *
 * Retrieval over chunks is service-global (the single shared marketplace);
 * `context` keeps the `(query, context, options)` lane shape.
 */
export async function bm25Search(
  query: string,
  _context: DisclosureContext,
  options: Bm25Options = {},
): Promise<Bm25Hit[]> {
  const limit = options.limit ?? 10;
  const sourceFilter = options.source ? sql`AND source = ${options.source}` : sql``;

  // This lane has no production caller; match.ts uses `bm25ChunkPoolBatchQuery`
  // inside `withTransaction`. Before adoption through ADR-0021's NDCG gate, replace
  // this localized `getDb()` call with `(db, context)` injection (ADR-0103).
  const result = await getDb().execute(sql`
    SELECT id, paradedb.score(id) AS score
    FROM chunks
    WHERE text @@@ ${query} ${sourceFilter}
    ORDER BY score DESC
    LIMIT ${limit}
  `);

  const rows = result.rows as Array<{ id: string; score: number }>;
  return rows.map((row) => ({ id: String(row.id), score: Number(row.score) }));
}
