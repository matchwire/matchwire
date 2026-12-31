# 0017 — RAG evaluation: IR metrics first (matching axis)

Status: Accepted (2026-06-23)

## Context

RAG has two distinct eval problems: (A) retrieval quality (IR metrics) — how
well the candidate's job search and the match lists' content-proximity
ordering retrieve what a golden query should find — and (B) generation
faithfulness. They must not be conflated. matchwire's own golden dataset is
the ground truth (public benchmarks are self-reported).

## Decision

Implement axis (A) as **pure TypeScript IR metrics** in `@matchwire/rag`
(`evaluateRanking`, `aggregateMetrics`: Recall@K, Precision@K, MRR, NDCG@K, Hit
Rate), unit-tested and deterministic. Axis (B) generation eval (faithfulness,
groundedness) uses **Ragas / DeepEval in Python**, sampled from production traces
— separate and later. Regression gating over these metrics is the deterministic
golden retrieval suite in `@matchwire/rag` (ADR-0104) — a vitest
integration gate on every PR, not a Promptfoo wrapper: the metrics need a real
database and no LLM, so the LLM eval harness adds nothing here. The +5% NDCG
adoption bar these metrics feed (ADR-0021) is what ADR-0103's hybrid-promotion
decision waits on, enforced by the same gate on any ranker-version change.

## Alternatives considered

- **Promptfoo for the IR metrics directly**: Promptfoo is the LLM eval harness;
  the metric math is simpler and more testable as our own pure functions, which
  the golden retrieval gate (ADR-0104) then consumes.
- **A library for IR metrics**: trivial to implement correctly in-house and keeps
  the dependency surface small.

## Consequences

- Measure hybrid retrieval and reranking on the same golden dataset.
  Adopt a layer only when it beats the baseline.
