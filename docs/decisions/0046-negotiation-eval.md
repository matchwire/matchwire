# 0046 — No negotiation eval: matchwire's LLM negotiates no terms, so there is nothing to simulate

Status: Accepted (2026-06-27); retired 2026-09-06

## What was removed

The negotiation evaluation: a simulated alternating-offers lane and outcome
scorers (deal rate, surplus, Nash product, fairness, Pareto efficiency) for a
negotiation matchwire would run on the parties' behalf. We decided against the evaluation before removing its last code
under `packages/evals` and its workflow lane on 2026-09-06. The utility columns of the
capture layer that named it were dropped the next day (2026-09-07, ADR-0064).

## What picks it up

The decision stands: matchwire's LLM takes no seat at the terms table, so
there is nothing to simulate. A proposal for a negotiation simulation, a
bargaining-outcome gate or a trajectory scorer is a product change, not an eval
addition, and is rejected on the legal line — a service whose own AI judges
matching or terms is employment placement. What matchwire's LLM does produce (summaries,
drafts, import structuring, the compilation of a private condition) is
single-output work evaluated under 0019, and retrieval is evaluated under 0017.

## How to bring it back

Only after a product decision that puts matchwire's own AI at the terms table,
which the legal line above forbids today. The former reasoning, its
alternatives and the scorer definitions predate the retirement. See the revisions of this file before 2026-09-06.
