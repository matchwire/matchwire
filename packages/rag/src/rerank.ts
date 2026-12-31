export interface RerankCandidate {
  id: string;
  text: string;
}

export interface RerankResult {
  id: string;
  /** Relevance score (higher = better). */
  score: number;
}

/**
 * A cross-encoder reranking stage: re-score retrieved candidates against the
 * query and return them best-first. Reranking is deferred for the MVP
 * (ADR-0022). `teiReranker` (`tei.ts`, ADR-0024) implements this interface for
 * a self-hosted model; one for Cohere Rerank v4 can slot in later.
 */
export interface Reranker {
  rerank(query: string, candidates: RerankCandidate[], topN?: number): Promise<RerankResult[]>;
}

/**
 * No-op reranker: keeps the input order (the MVP default). Lets the search
 * pipeline carry a reranking stage today at zero cost, so introducing a real
 * model later is a one-line swap rather than a pipeline change.
 */
export const identityReranker: Reranker = {
  rerank(_query, candidates, topN) {
    const limit = topN ?? candidates.length;
    return Promise.resolve(
      candidates.slice(0, limit).map((candidate, index) => ({
        id: candidate.id,
        score: 1 / (index + 1),
      })),
    );
  },
};

/**
 * Apply a {@link Reranker} to retrieval hits (anything with `id` + `text`),
 * returning the hits reordered best-first and truncated to `topN`. Hits the
 * reranker drops are removed; ids it returns that aren't in `hits` are ignored.
 * With {@link identityReranker} this is a pass-through.
 */
export async function applyReranker<T extends { id: string; text: string }>(
  reranker: Reranker,
  query: string,
  hits: T[],
  topN?: number,
): Promise<T[]> {
  const ranked = await reranker.rerank(
    query,
    hits.map((hit) => ({ id: hit.id, text: hit.text })),
    topN,
  );
  const byId = new Map(hits.map((hit) => [hit.id, hit]));
  return ranked.flatMap((result) => {
    const hit = byId.get(result.id);
    return hit ? [hit] : [];
  });
}
