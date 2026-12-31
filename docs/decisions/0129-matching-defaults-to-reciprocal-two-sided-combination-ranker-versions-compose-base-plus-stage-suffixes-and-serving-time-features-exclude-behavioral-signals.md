# 0129 — Matching defaults to reciprocal two-sided combination, ranker versions compose base plus stage suffixes, and serving-time features exclude behavioral signals

Status: Accepted (2026-07-27)

## Context

ADR-0072 shipped matching as a reversible content-RRF engine with two named
seams reserved for the engine promotion: a pass-through combine
stage and the ADR-0022 rerank seam. The capture substrate that promotion
trains and audits on — impressions through `recordImpressions`, interests
through `recordInterest`, `match_outcomes` through the interest fold — is
live and format-locked (ADR-0064). The strategy layer locked the two-sided
paradigm itself (ADR-0119: two-sided representation and matching are
baseline capabilities), the matching design names competition-relative reciprocity
as the core matching quantity for a two-sided market, and ADR-0107 fixed the
fairness definition around the same seams. Three engine-level questions
remained open, and the maintainer resolved them when reviewing the ranking spec
(Gate 1): whether reciprocity is opt-in or the default, how composed ranker
stages stay distinguishable on one exposure log (ADR-0072's requirement), and
whether behavioral signals may become serving-time ranking features.

## Decision

1. **Reciprocal two-sided combination is the engine's DEFAULT behavior, not
   an opt-in.** The combine seam's default stage re-scores the top
   `min(limit × 2, cap)` fused owners (never fewer than `limit`) as the
   harmonic mean of the forward normalized score and the source owner's
   normalized standing in the counterpart's own reverse ranking — the
   min-dominated, competition-relative quantity of the matching design. The
   reverse pass is engine-orchestrated inside the same transaction, reuses
   the retrieve machinery and the ADR-0103 capability gate unchanged, and
   writes nothing: reverse retrieval is engine arithmetic, never exposure
   (the exposure log stays unchanged). A source owner absent from a
   windowed counterpart's reverse pool gets a deterministic positive floor —
   absent reverse evidence demotes, never zeroes. Window and floor are
   versioned constants of the ranker: tuning them is a ranking-behavior
   change and bumps the base version segment. `passthroughCombine` stays
   exported as the injectable forward-only regression twin.
2. **Ranker versions compose: one base segment naming the retrieve mode,
   plus one suffix per active optional stage.** `matchRankerVersion` is the
   ONE pure mapping from (retrievers, active stages) to the stamped id:
   the reciprocal base per capability mode (hybrid / dense-only, ADR-0103),
   then `+learned:<artifactId>` and `+fair:<policyId>` in that locked order
   when those stages are active. Stage payloads are regex-locked
   (`MATCH_STAGE_ID_PATTERN` in `@matchwire/schema`) so a stamped id can
   never smuggle grammar separators, and a malformed or misordered stage
   list throws rather than stamping a lying version. This keeps ADR-0072's
   log discipline under composition: every distinct ranking behavior —
   including which trained artifact or fairness policy was live — stays
   distinguishable on the same impressions log, and explanation-only changes
   still never bump any segment. The explanation payload (format version 2)
   carries the executed stage list and the per-pair reciprocal evidence, so
   logged ≡ returned ≡ explained extends to the composed pipeline.
3. **Serving-time ranking features are retrieval-derived only; behavioral
   signals enter ranking exclusively through offline-trained weights.**
   Reading `interests` / `match_outcomes` at serving time would (a) cross
   organization scopes on candidate-facing surfaces and (b) let
   counterpart-side negatives move visible rank — a side channel violating
   ADR-0084's rule that negatives never surface to the counterpart. The
   learned stage's feature registry is therefore compile-visibly limited to
   proposal-time retrieval quantities (forward / reverse / combined scores,
   ranks, ranking counts, section weights); interaction data shapes ranking
   only as labels in the offline trainer. A behavioral-signal serving
   feature would need its own disclosure design and a revision of this ADR.

## Alternatives considered

- **Opt-in reciprocity behind a flag** (the ADR-0021 hybrid-promotion
  precedent) — leaves default product ranking one-sided when the paradigm is
  already locked two-sided (ADR-0119) and content reciprocity is
  cold-start-safe; the promotion would remain undone. Rejected; the golden
  suite re-anchor path ADR-0104 explicitly sanctions absorbs the baseline
  change.
- **Pairwise-cosine reverse scoring** (source × counterpart chunks only, no
  corpus scan) — cheaper, but measures the same content affinity the forward
  pass already measured; the two-sided quantity is where the source stands in
  the counterpart's own market view. Kept as a fallback if the reverse pass
  must get cheaper.
- **A monolithic version id per configuration** (mint a new opaque string
  for every combination) — loses the machine-readable structure audits key
  on (base mode × artifact × policy) and invites ad-hoc naming. Rejected for
  the composed grammar.
- **Interest/outcome features at serving time** — richer model, but crosses
  disclosure scopes and leaks suppressed negatives through rank movement.
  Rejected for the compile-visible retrieval-only registry.

## Consequences

- Since ADR-0072's 2026-08-23 precompute revision, a match call
  runs no reverse pass at read time: the serve joins the source's stored
  forward ranking (at most the precompute depth, 100 rows) with the
  counterparts' stored standings in ONE `IN` read, combines EVERY row
  two-sided (the deterministic floor where a counterpart's own table does not
  rank the source — `windowed` in the explanation now means "reverse evidence
  existed"), and applies the live predicates — no retrieve statement, no
  read-time window. The reverse pass's cost moved to the precompute (one
  owner table per recompute, fan-out ≡ the stored depth — ADR-0072; the
  nightly walk stays as ADR-0198's repair floor). The absolute per-call
  bound still lives in the call surfaces' `limit` clamps (the MCP/REST
  tool schemas and the web loaders' fixed limits), which now bound only the
  returned set; the base segments are `match:reciprocal-rrf:2` /
  `match:reciprocal-rrf-dense:2`.
- The golden retrieval baseline (ADR-0104) re-anchors to the reciprocal base
  versions with two-sided cases added; on the saturated ledger the +5%
  adoption gate resolves as the justified re-anchor that ADR-0104 predicts
  for a ceiling ledger.
- The learned and fairness stages (off by default, ADR-0107 binding) plug in
  as version suffixes without touching call sites, storage, or the log
  format; operators can attribute any logged ranking to the exact artifact
  and policy that produced it.
- Those optional stages reorder only WITHIN the returned set: `applyReranker`
  truncates to `limit` before they run, so neither the learned nor the
  fairness stage can pull an item up from below that cut — the oversized
  candidate window (top 50–100 in, top `limit` out) benefits the ADR-0022
  reranker alone. A returned set filled from a single bucket therefore
  leaves the fairness stage structurally powerless, and ADR-0107's exposure
  targets can be unreachable at serving time (the audit still surfaces the
  miss). Widening a stage's window is a ranking-behavior change and starts
  with revising this ADR.
- Surfaces that display the pipeline id derive it from the proposal's
  explanation through the same `matchRankerVersion` mapping, so display and
  log can never disagree.
