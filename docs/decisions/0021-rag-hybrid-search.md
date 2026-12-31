# 0021 — RAG hybrid search: dense + BM25 fused with RRF (ParadeDB)

Status: Accepted (2026-06-23)

## Context

Vector-only search (ADR-0013) misses exact-token queries that matter in hiring:
“Python 3年” (three years of Python), "TOEIC 800", a skill tag, a certification, a company name, a salary
threshold. Semantic similarity blurs precisely where a candidate/job needs an
exact match. Postgres' built-in `tsvector` is unusable for Japanese (it tokenizes
“人工知能” (artificial intelligence) as one token), so lexical search needs a real analyzer.

## Decision

Add **hybrid retrieval: dense (pgvector cosine) + sparse (BM25), fused with
Reciprocal Rank Fusion (RRF)**.

- **BM25 via ParadeDB `pg_search`** (Rust/Tantivy, AGPLv3 — license-aligned with
  matchwire, container/managed-compatible). The self-host alternative,
  PGroonga+MeCab, needs superuser and rules out managed Postgres.
- **RRF fusion in TypeScript** (`fuseRankings`): each retriever contributes
  `1/(k+rank)` per id. RRF needs only rank order, not comparable scores, so it
  fuses cosine and BM25 cleanly and stays unit-testable. The BM25 query itself is
  raw SQL (`@@@`, `paradedb.score`) since Drizzle does not model the operator.
- **pgvectorscale (StreamingDiskANN)** is the path for p95 on _filtered_ vector
  search at scale — documented as an opt-in index swap, enabled after
  benchmarking rather than by default.

**Adoption is gated.** Hybrid ships **opt-in**; vector-only stays the default
until hybrid clears **+5% relative NDCG** over vector-only on the golden dataset
(`compareNdcg`). The heavier path must earn its place, measured on the same IR
metrics as ADR-0017. This NDCG-gated opt-in governs the free-search lane
(`bm25Search` / `hybridSearch`); the match engine's BM25 leg is
capability-gated at runtime instead — hybrid where `pg_search` + the BM25
index exist, vector-only elsewhere (ADR-0103).

## Alternatives considered

- **PGroonga + MeCab**: strong Japanese FTS but needs superuser and a custom
  build — incompatible with managed Postgres and heavier to self-host than the
  ParadeDB extension.
- **Weight-blend dense and sparse scores**: requires normalizing incomparable
  score scales; RRF sidesteps that with rank-only fusion.
- **Stay vector-only**: leaves exact-token recall broken — the whole reason for
  this issue.

## Consequences

- Exact-token recall is recoverable via the BM25 half without losing semantic
  recall; RRF needs no score calibration.
- Hybrid needs ParadeDB (extension + BM25 index) — opt-in infra behind
  `packages/db/paradedb/`, not required for the default path.
- The +5% NDCG gate keeps the decision empirical: if hybrid doesn't beat
  vector-only on our data, we don't pay its cost.
