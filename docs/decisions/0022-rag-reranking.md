# 0022 — RAG reranking: deferred for MVP, seam in place

Status: Accepted (2026-06-23)

## Context

A cross-encoder reranking stage (re-score the top 50–100 retrieved candidates,
keep the top 10) can lift resume↔job matching sharply — published cases show
Hit@1 jumping ~+20pp. But it adds latency, a model dependency, and cost, and its
value is only provable against our own business metrics.

## Decision

**Defer reranking for the MVP. Measure baseline NDCG first** (ADR-0017 / 0019),
and ship only the seam: `Reranker` (interface) + `identityReranker` (no-op
default) + `applyReranker` in `@matchwire/rag`. The pipeline can carry a
reranking stage today at zero cost, so turning it on later is a one-line swap.

**Introduction trigger**: a business-metric plateau (e.g. match-to-application
conversion stalls) or a retrieval-quality ceiling that hybrid (ADR-0021)
doesn't clear.

**When introduced**:

1. **Cohere Rerank v4 (API)** for a fast A/B (top-50–100 → top-10; +10–20pp NDCG
   expected). No infra — prove the lift before paying for self-host.
2. If it pays off, **self-host via TEI** for data sovereignty:
   `cl-nagoya/ruri-v3-reranker-310m` (JQaRA 0.7712, best Japanese) or
   `bge-reranker-v2-m3`.

**Licensing**: only Apache-2.0 rerankers (bge-reranker-v2-m3, Qwen3-Reranker,
ruri-v3-reranker). **Jina Reranker v3 is CC-BY-NC — no commercial use — avoid.**

## Alternatives considered

- **Rerank from day one**: pays latency/cost/complexity before there's evidence
  it beats hybrid on our data; premature.
- **No seam (add it later)**: would force a pipeline change when the trigger
  fires; a no-op interface now is nearly free and keeps that change to a swap.
- **Jina Reranker v3**: strong, but CC-BY-NC blocks commercial use — incompatible.

## Consequences

- The retrieval pipeline has a defined reranking insertion point, off by default.
- The provider order (Cohere API → self-host TEI) and the license guardrail are
  recorded, so introduction is a swap, not a redesign.
- Adoption stays empirical: reranking goes in when a metric says it's needed.
