export interface RrfOptions {
  /** Dampening constant; larger flattens the rank weighting. Default 60 (standard). */
  k?: number;
}

export interface FusedResult {
  id: string;
  /** Summed reciprocal-rank score across the input rankings. */
  score: number;
}

/**
 * Reciprocal Rank Fusion. Each ranking contributes `1 / (k + rank + 1)` per id
 * (rank 0-based); ids are returned sorted by summed score, descending, ties
 * broken by first appearance. RRF needs only *order*, not comparable scores, so
 * it fuses dense (cosine) and sparse (BM25) results cleanly. See ADR-0021.
 */
export function fuseRankings(rankings: string[][], options: RrfOptions = {}): FusedResult[] {
  const k = options.k ?? 60;
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((id, rank) => {
      const contribution = 1 / (k + rank + 1);
      scores.set(id, (scores.get(id) ?? 0) + contribution);
    });
  }
  // Map preserves insertion order, so a stable sort breaks ties by first-seen.
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);
}
