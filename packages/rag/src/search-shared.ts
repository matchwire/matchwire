/**
 * Shared search-lane building blocks: the inner pure pieces the dense
 * search lanes (free-word search, job search, candidate-similar) have in
 * COMMON. Each lane keeps its own pipeline and ranker version on purpose —
 * only the lane-agnostic pure pieces live here.
 */

import { embeddingFailureCause } from "./embed";

/**
 * Typed "search unavailable" signal: the query embedding could not be
 * computed (missing key, unreachable provider, no answer within the
 * search's time limit). Browse is
 * embedding-free, so callers degrade only the free-word lane on this error.
 * The message names the cause as one closed-vocabulary word
 * (`embeddingFailureCause`) and nothing else of it.
 */
export class QueryEmbeddingUnavailableError extends Error {
  override name = "QueryEmbeddingUnavailableError";
  constructor(cause: unknown) {
    super(
      `query embedding unavailable (${embeddingFailureCause(cause)}) — free-word search cannot run`,
      { cause },
    );
  }
}

/**
 * Deterministic best-first order for a fetched dense chunk pool:
 * similarity DESC, chunk id ASC. The SQL keeps the HNSW-eligible shape (raw
 * distance ASC, no secondary key — a tiebreak column would disqualify the
 * index path), so the tiebreak happens here, over the fetched rows already in
 * memory. Uuid ids compare byte-wise in Postgres, which for the canonical
 * lowercase-hex text form is exactly the `<` string order — no locale in the
 * loop.
 */
export function sortHitsBestFirst<T extends { id: string; similarity: number }>(
  hits: readonly T[],
): T[] {
  return [...hits].sort(
    (a, b) => b.similarity - a.similarity || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** Owner-level best chunk: score + that chunk's text. */
export interface OwnerBest {
  score: number;
  snippet: string;
}

interface BestChunk extends OwnerBest {
  section: string;
}

/**
 * Reduce a best-first dense chunk ranking to owner level: the first chunk
 * seen per owner IS its best chunk (score = similarity clamped into (0, 1],
 * snippet = that chunk's text). A non-positive similarity is not a match
 * (and would violate the hit contract's (0, 1] score).
 */
export function ownerBestByFirstHit(
  hits: readonly { ownerId: string; text: string; section: string; similarity: number }[],
): Map<string, BestChunk> {
  const best = new Map<string, BestChunk>();
  for (const hit of hits) {
    if (hit.similarity <= 0) continue;
    if (!best.has(hit.ownerId)) {
      best.set(hit.ownerId, {
        score: Math.min(1, hit.similarity),
        snippet: hit.text,
        section: hit.section,
      });
    }
  }
  return best;
}
