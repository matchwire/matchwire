/**
 * matchwire RAG pipeline: section-aware chunking, embeddings, base pgvector
 * search, and opt-in hybrid dense+BM25 retrieval. See
 * docs/decisions/0012, 0013, and 0021.
 */
export { EMBEDDING_MODEL, EmbeddingUnavailableError, embedTexts } from "./embed";
export {
  type EmbedTexts,
  ReindexEmbeddingUnavailableError,
  type ReindexResult,
  reindexJob,
  reindexPerson,
} from "./reindex";
// `searchByEmbedding` is deliberately not exported because it records
// no impressions, so it stays a package-internal retrieval primitive — a
// surface wired to it directly would be an unlogged exposure path (ADR-0072).
export { search, type SearchHit } from "./search";
export type { FusedResult } from "./rrf";
export { hybridSearch, type HybridHit } from "./hybrid";
export {
  MATCH_RANKER_VERSION,
  matchJobsForPerson,
  matchPersonsForJob,
  passthroughCombine,
} from "./match";
// Share the score bands with the data layer so stored and live scores use the same
// thresholds.
export {
  MATCH_SCORE_BAND_THRESHOLDS,
  MATCH_SCORE_BANDS,
  type MatchScoreBand,
  matchScoreBand,
} from "@matchwire/schema";
export {
  MATCH_RECOMPUTE_FANOUT,
  type MatchOwner,
  recomputeMatchesForOwner,
  type RecomputeMatchesResult,
} from "./match-precompute";
export { type MatchDegradationSignal, matchDegradation } from "./degradation";
export { resetLearnedArtifactCache } from "./learned";
export { resetFairnessPolicyCache } from "./fairness";
export { searchJobsForViewer } from "./job-search";
export { QueryEmbeddingUnavailableError } from "./search-shared";
export type { Reranker } from "./rerank";
export { expandSkill, type StructuredExtractor } from "./domain";
export { teiReranker, teiEmbeddingModel } from "./tei";
