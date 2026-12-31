# 0072 — Matching is a reversible content-RRF engine over chunks; exposure logs through one choke point

Status: Accepted (2026-07-02, revised 2026-07-27, revised 2026-08-23)

## Context

The matching pipeline turns the RAG stack (ADR-0021/0022) into the product's matching engine —
the first producer of the `MatchProposal` result type (ADR-0065; a code name
for one ranked match row — the product's proposal is the employer's move,
not the engine's output). The matching design splits matching
into an irreversible part (signal capture formats, locked by ADR-0064) and a
reversible part (the ranking algorithm, replaceable at will as long as it
computes on and writes through the locked formats). Stage1 is cold-start: there
is no interaction data to train a reciprocal or learned ranker on, so whatever
ships now must make the later upgrade a drop-in, distinguishable on
the same log.

## Decision

- **The engine is a reversible layer, and its retrieve is precomputed**
  (revised 2026-08-23): `matchJobsForPerson` / `matchPersonsForJob`
  (`@matchwire/rag`) remain the engine API — no LLM, no embedding call at serve
  time. The retrieve no longer runs on demand per call: a precompute job
  computes, per owner (person or job), that owner's forward ranking — queries
  are the owner's own chunk embeddings and texts (dense pgvector per chunk,
  plus BM25 where the capability exists — the BM25 leg is capability-gated,
  ADR-0103 — RRF-fused at owner level), which keeps both directions symmetric
  and embedding-free — to depth `MATCH_PRECOMPUTE_DEPTH`, and stores it in
  `match_rankings`: one row per (direction, source owner, counterpart), with
  the decision-time version pins and the evidence the explanation needs. Serve
  reads the owner's forward rows plus the counterparts' forward rows that name
  this owner (the reverse standing is a table reference, not a second
  retrieve), combines them through the reciprocal stage below, and applies the
  live eligibility predicates, the rerank seams, and `recordImpressions`
  exactly as before. `match_rankings` is DERIVED data — reversible means
  rebuildable, not table-less: it is dropped and rebuilt from `chunks` at will
  (`match:recompute_all`), and a ranker change rebuilds it — and it is
  MATERIAL, not a cache: serve always writes its impressions, the precompute
  job never does. Score is a monotone normalization of the fused score into
  `(0, 1]`; rationale is a deterministic template over the stored retrieval
  evidence.
- **Named seams, realized by the ranker upgrade in ADR-0129**: the combine
  seam defaults to reciprocal two-sided combination (an engine-orchestrated
  reverse pass feeding a pure harmonic-mean stage — since the 2026-08-23
  revision the reverse side is the counterpart's stored forward row rather than
  a second retrieve, the harmonic-mean stage unchanged; `passthroughCombine`
  remains the injectable forward-only twin), and the ADR-0022 reranker seam is
  where the off-by-default learned / fairness rerank stages plug in. A ranker
  version is stamped on every logged impression through the composed grammar
  `matchRankerVersion` (ADR-0129): a base segment per retrieve mode —
  `MATCH_RANKER_VERSION` when the hybrid retrieve ran,
  `MATCH_RANKER_VERSION_DENSE` when the capability gate (ADR-0103) selected
  dense-only — plus one suffix per active optional stage; any ranker change
  bumps its segment, so ranking behaviors stay distinguishable on one log.
- **Exposure logs through ONE choke point**: `recordImpressions` in
  `@matchwire/db` (the `publishNotification`/`postMessage` precedent) is the
  only writer of the `impressions` capture table — Zod-gated
  (`impressionInputSchema`, `@matchwire/schema`), all-rows-in-one-transaction.
  The engine calls it at the return boundary: exactly one row per RETURNED
  match row (candidates cut by limit or rerank are never logged — "shown" is
  only true when shown), and a failed write fails the whole call —
  returning unlogged exposure is unrecoverable, so the call must not succeed
  without its log.
- **The log explains itself**: every impression row the engine
  writes carries `context.explanation` — the strict, PII-free
  `matchExplanationCaptureSchema` payload (`@matchwire/schema`): matched
  sections with summed RRF weights (strongest first), retrievers, ranking
  count, pre-normalization fused score, the decision-time
  `profile_versions`/`job_versions` pins (`null` when none exists), and a
  deterministic counterfactual (top section's name, the normalized score
  without its contribution, whether that still clears the returned set's
  cutoff — the engine's own arithmetic, CJEU C-203/22 style). The returned
  `MatchProposal.explanation` is the same payload plus display-only snippets;
  logged ≡ returned ≡ explained rides the same exposure-or-fail write.
  Snippet text (PII) never enters capture — the version pins make it lawfully
  recomputable for an authorized reader. `formatVersion` inside the payload
  absorbs additive growth (version 2 added the reciprocal evidence and the
  executed-stage list, ADR-0129); `MATCH_RANKER_VERSION` does NOT
  bump for explanation changes — it is reserved for ranking-behavior changes.

## Alternatives considered

- **Embed a synthetic query per match call** (whole-document
  `hybridSearch`) — costs an embedding call per match, loses
  section-awareness, and is asymmetric between directions; the stored chunks
  are already the canonical embedded projection.
- **LLM-scored / LLM-rationalized match rows** — cold-start content matching
  needs no model; deterministic evidence is testable, explainable, and free.
- **Consumers write their own impressions** — N call sites re-implementing a
  one-way-door write; the engine is the one place that knows the final ranked
  set.
- **Precomputed match table / cache** — rejected at birth (2026-07-02): it
  added schema to a layer that must stay reversible, and on-demand compute
  over `chunks` was fast at Stage1 scale. **The table half of that rejection
  is RETRACTED (2026-08-23)** — the trigger this ADR's own
  consequences named, "a precompute job can be added behind the same API when
  a consumer needs it", has fired: ADR-0129 made every call run the reverse
  pass (O(chunks) → O(chunks × window)), ADR-0134 moved the call from "per
  search" to "per page view" of the job page, and all of it runs serially on
  ONE connection of the shared pg Pool (default `max` 10), so ten concurrent
  job pages exhaust the process's database connections regardless of data
  volume. Reversibility is rebuildability, which a derived table satisfies.
  The CACHE
  half stands: a cached result set is exposure served without its impression
  write (ADR-0018's caching boundary), which is exactly why `match_rankings`
  is material read by a serve that still logs.
- **Implement reciprocal combination now** — at Stage1 birth there was no
  interaction data to justify it; the combine seam plus the symmetric log
  made it a drop-in, and content reciprocity later became the default
  through exactly that seam (ADR-0129).

## Consequences

- The ranker upgrade replaced the stages (combine/rerank) and bumped
  `MATCH_RANKER_VERSION` without touching call sites, storage, or the log
  format — the seam design worked as intended (ADR-0129 records the
  promotion's rulings).
- Every surface that shows match results must call the engine with its real
  display window (or record its own surface via `recordImpressions`) — never
  re-log, half-log, or write `impressions` directly.
- Caching a search/match result set in any consumer violates exposure-or-fail —
  a cache hit is exposure served without its impression write. See ADR-0018's
  caching boundary for the normative rule and the only lawful exception
  (re-record impressions through `recordImpressions` per serve).
- **Notification-derived surfaces capture exposure exactly once, at publish
  time** (resolving the earlier question of when to count exposure): a publish path
  that exposes a person writes its ONE impression row in the delivery's own
  transaction (`surface: "notification:new_candidate"`, dedupe-keyed), and
  render-at-read consumers of those deliveries — the web notification reads
  and their MCP twins alike — write ZERO impressions: re-reading a delivery
  is not a new exposure event, and a read that logged again would turn
  polling frequency into exposure data (a party's own AI and the person must
  observe identical exposure semantics for identical surfaces). This does
  not touch the caching boundary above: a notification inbox is not a
  cached result set — its ledger is the append-only delivery row itself.
- **A company's exposure figure counts people, not serves**: the
  log keeps every serve — a page that re-reads itself after a write, a
  reload and an agent repeating a call each write their rows, so a
  re-display stays a re-exposure on the record — while the organization's
  activity summary reads each surface's exposure as the number of distinct
  viewers in the window (all-time and the last 30 days), and the overall
  figure as the distinct viewers across surfaces. How often a page or an
  agent re-reads therefore never inflates the company's number, for the
  reason a notification re-read writes nothing; the per-serve count is not
  reported. Surfaces with their own write rule keep it.
- Consumers need a viewer identity: the resolver in ADR-0073 derives both the organization
  and the viewer token per caller from one bearer API credential (retiring
  the interim `MW_VIEWER_TOKEN`/`MW_TENANT_ID` env placeholders) — matching
  without an attributable viewer fails loudly rather than logging
  misattributed exposure.
- On-demand fan-out was O(chunks) queries per call at birth and
  O(chunks × window) after ADR-0129 — fine at Stage1 scale, and this ADR said
  a precompute job could be added behind the same API when a consumer needed
  it. That consumer arrived (ADR-0134's per-view job page), and the
  2026-08-23 revision adopts precompute: serve issues no retrieve statement
  (its statements are the stored-row reads, the live counterpart load, and
  the impression write), and freshness is a contract rather than an instant —
  an owner's own table follows its reindex within the worker's latency, the
  owner appears in its top-K counterparts' tables within minutes (bounded
  fan-out), and in everyone else's by the nightly full recompute. The
  read-path switch bumps the base segments to `match:reciprocal-rrf:2` /
  `match:reciprocal-rrf-dense:2` and walks ADR-0104's justified re-anchor of
  the golden baseline.
- **Implementation state (2026-08-23)**: this revision adopted precomputation.
  The team added `match_rankings` storage, the precompute engine and
  triggers for recomputation. It then switched reads to stored rankings.
  `matchJobsForPerson` / `matchPersonsForJob` read the
  source's stored forward ranking and the counterparts' stored standings,
  combine every row two-sided, apply the live predicates, and log
  impressions — no retrieve statement, no read-time window — under
  `match:reciprocal-rrf:2` / `match:reciprocal-rrf-dense:2`; an empty table
  surfaces as the `precompute_pending` degradation. ADR-0191 covers the
  related change to HNSW indexes partitioned by source. Later work batched
  retrieval for precomputation with LATERAL and added the match-band display.
