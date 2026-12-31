# 0107 — The default matching-fairness definition is qualified-pool equal opportunity of exposure, measured behind the rerank seam

Status: Accepted (2026-07-11, revised 2026-07-20)

## Context

The team concluded that
while the matching _algorithm_ is reversible, the choice of the platform's
default **fairness definition is normative and irreversible**: by the
Kleinberg/Chouldechova impossibility results, equal-opportunity-style error
parity, demographic parity, and calibration cannot hold simultaneously
(except in degenerate cases), so picking one forecloses the others — and a
later switch retroactively changes what every past match, audit, and
exposure log _meant_. That conclusion never went into any ADR, PRD, or
issue, while the machinery that depends on
it is already built around reserved seams:

- ADR-0072 reserves the rerank seam as the insertion point for a fairness
  intervention and logs every shown result through `recordImpressions`
  (rank, candidate set, ranker version, score) — the audit substrate.
- ADR-0064 reserves the `restricted` Postgres schema for protected
  attributes: isolated from matching, aggregate-only, values collected
  later under consent (`consent_ref`).
- ADR-0093 (assumption 3) binds every ranking surface to expose **no
  protected-attribute or near-proxy features**.

The product thesis constrains the choice too: matching is content-based
evidence (ADR-0072's deterministic rationale), and the _decision_ is always
the person's or their own AI's. The engine computes exposure from that
evidence; it does not judge. A fairness default that silently rewrites ranking
by group membership would contradict that division as well as ADR-0093's
no-protected-features constraint.

## Decision

The platform's default fairness definition is **equal opportunity of
exposure relative to the qualified pool** (equal opportunity · share of the qualified pool):

> Among candidates (or jobs) that are comparably qualified for a given
> query, exposure — presence and rank in shown results, as captured in
> `impressions` — must not depend on protected-group membership. The
> target distribution for any fairness measurement or intervention is the
> group composition of the **qualified pool for that query**, never the
> composition of the general population or the whole marketplace.

Operationally:

1. **Measurement of record.** Fairness audits compute exposure-skew
   metrics (Skew@k / NDKL, per Geyik KDD 2019, LinkedIn's production
   precedent) against qualified-pool proportions, aggregated in the
   `restricted` compartment (ADR-0064). The Stage1 operational proxy for
   "qualified pool" is the engine's own retrieved candidate set for the
   query — exactly what `recordImpressions` already captures via the
   candidate-set hash, ranked membership, and scores (ADR-0072).
   Refinements to the qualification predicate are additive and versioned;
   they never require re-capturing past exposure.
2. **Intervention shape.** If a fairness intervention is ever enabled, it
   is a deterministic post-processing re-rank at the reserved ADR-0072
   rerank seam, off by default, targeting qualified-pool exposure
   proportions, and it bumps `MATCH_RANKER_VERSION`. Protected attributes
   never become retrieval or scoring features (ADR-0093 stays binding);
   the intervention consumes only aggregate targets from the restricted
   compartment.
3. **What is deliberately not promised.** Demographic parity over the
   general population is **not** the platform's fairness claim, and score
   calibration across groups is **not** guaranteed (the impossibility
   results make both unpromisable alongside the chosen default).
   Calibration remains available as a diagnostic lens once outcome labels
   exist, but it never overrides the default definition.
4. **Scope.** This definition governs person↔job matching exposure
   (ADR-0072 and its successors).

Why this definition: (a) it matches the legal frame the product operates
in — Japanese employment law (Equal Employment Opportunity Act) is an
equal-_opportunity_ regime with no disparate-impact quota doctrine, and EU
AI Act bias-monitoring duties require examination, not population parity;
(b) it is the only one of the three that is enforceable without putting
protected attributes into the ranking path, preserving ADR-0093; (c) it
has a shipped industrial precedent at hiring scale (LinkedIn's
deterministic re-ranking with no business-metric loss); (d) it composes
with the merit-based content engine instead of overriding it — the
qualified pool is defined by the same evidence the engine ranks on.

## Alternatives considered

- **Demographic parity (population-proportional exposure)** — simplest to
  measure (no qualification predicate needed) and the strongest guarantee
  against structural exclusion, but it enforces outcome proportions even
  where qualification distributions differ, overriding the content-based
  merit signal; as a _default_ it amounts to quota logic that Japanese
  equal-opportunity law does not require (and only narrowly permits as
  opt-in positive action), and it cannot be enforced without group
  membership effectively steering ranking. Rejected as the default;
  an organization-level opt-in positive-action mode at the same seam remains
  possible later without revisiting this ADR's measurement substrate.
- **Calibration (scores mean the same across groups)** — the natural frame
  for a learned ranker with outcome labels, but the cold-start engine's
  score is a monotone normalization of RRF fusion, not a probability, and
  no outcome labels exist to calibrate against; choosing it would also
  foreclose equal opportunity by the impossibility results. Kept as a
  future diagnostic, rejected as the default.
- **Defer the choice again** — the audit substrate looks
  definition-agnostic, but it is not: qualified-pool measurement is only
  possible because the candidate set and scores are captured per
  impression, and every audit, eval metric, and fairness-seam design
  decision made without a fixed definition embeds one implicitly.
  the matching design explicitly requires the decision before the rerank seam is
  implemented. Rejected.
- **Equalized odds / error-rate parity on outcomes** — requires outcome
  labels (hires, mutual interest) per group at volumes Stage1 does not
  have, and reduces to the chosen definition's spirit ("conditioned on
  qualification, treatment is group-independent") once exposure is the
  quantity of interest. Folded into the default's future refinement path
  rather than adopted standalone.

## Consequences

- Fairness checks during reranking have a fixed
  target: qualified-pool exposure proportions, deterministic re-rank,
  off by default, `MATCH_RANKER_VERSION` bump. No fairness unit re-opens
  the definition question.
- Fairness audits become possible incrementally: exposure and qualified
  pools are already logged (ADR-0072); what is missing is only the
  protected-attribute aggregates, which arrive later under ADR-0064's
  consent-based, restricted-compartment path. Until then, audits can
  still run on non-protected segmentations.
- The choice is knowingly irreversible in meaning: past exposure logs are
  to be read as "fair iff exposure tracked the qualified pool". Revising
  the definition (this ADR, in place) would change the interpretation of
  historical audits and must be treated as a product-policy change, not a
  tuning decision.
- We cannot claim population-level demographic parity or cross-group
  calibration in marketing, sales, or compliance material — statements
  about fairness must say "equal opportunity relative to the qualified
  pool".
- The qualification predicate is a new versioned surface: any future
  tightening (e.g., from "retrieved set" to an explicit eligibility rule)
  must be stamped the way ranker versions are, so audits remain
  comparable across time.
