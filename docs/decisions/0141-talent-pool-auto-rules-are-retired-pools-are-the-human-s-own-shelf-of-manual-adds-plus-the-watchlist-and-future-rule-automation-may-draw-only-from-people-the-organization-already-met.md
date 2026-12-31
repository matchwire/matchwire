# 0141 — Talent-pool auto rules are retired — pools are the human's own shelf of manual adds plus the watchlist, and future rule automation may draw only from people the organization already met

Status: Accepted (2026-08-01)

## Context

ADR-0134 set the employer-list constitution — employers meet candidates in
exactly three lists, and **people appear only out of matches; the engine, not
the employer, does the finding** — and deliberately left one tension to a
follow-up ruling: talent-pool auto rules population-scan the candidate pool.
This decision records the result of that review of how users encounter
each other.

What the rule mechanism was, concretely:

- **The rule contract was the retired search grammar.** A pool's auto-add
  rule was exactly the candidate-search facet contract (the strict six-axis
  schema), composed freely by the employer in a web editing band that was the
  retired search surface's own band and wire codec, deliberately shared.
- **Evaluation scanned the whole market.** Two paths — a run-now backfill
  (one `INSERT…SELECT` over `persons`) and an event-driven worker task that
  matched every profile write against **every organization's** rules. The
  market is one shared pool, so both paths scanned all candidates of all
  organizations, including closed (openToWork-off) people unless the rule
  happened to carry a mobility facet.
- **The output was named people with an actionable path onward.** Rule hits
  materialized as named members on the pool shelf, linking into the candidate
  detail page, whose proposal picker offers the organization's published
  jobs — and a proposal notifies the candidate. Engine matches are computed
  at serve time with no persisted match rows, so no structural guard could
  make that path match-scoped: the rule was a standing employer-composed
  query feeding named, un-met people into a proposal-capable surface,
  outside every piece of engine discipline (reciprocal ranking, one active
  pair, the matching quota, exposure-ranked serving).

The natural contrast is the job's fit count, which ADR-0134 kept: it counts
over the structured conditions the employer registered on the job (three
fixed axes, no facet UI; nothing is derived from the job's text), returns a
bare aggregate count, and surfaces no people. The rule differed on both axes
that matter — who composes the query (employer free composition vs. the
job's registered conditions) and what comes out (named people vs. a number)
— so it was never an "internal predicate" in the ADR-0134 sense; it was a
user-facing standing query surface wearing the retired grammar.

## Decision

- **Talent-pool auto rules are retired, as concept and as implementation.**
  The rule contract, both evaluation paths (run-now and the event-driven
  worker task with its queue vocabulary), the web rule card and its editing
  band and wire codec, and the rule-execution MCP tool are removed. A pool is
  the human's own shelf: manual adds plus the one-click watchlist, of people
  the organization already met — matched to one of its jobs, or who sent it
  an interest. The add refuses anyone else exactly as it refuses an id that
  names no one, and a membership is not a meeting, so a pool never justifies
  the next add. Profile writes feed the search index and nothing else.
- **The constitution needs no exception clause.** ADR-0134's "people appear
  only out of matches" stands unqualified; its facet-predicate survival
  clause narrows to the fit count and engine internals. Canonizing the rule
  as a constitutional exception was rejected — see Alternatives.
- **Stored rule state was dropped with the lane.** The rule column, its
  watchlist CHECK, the `rule` provenance value (existing rows normalised to
  `manual`) and the rule-presence boolean on the pool MCP projection went in
  migration 0197 (talent-pool-entry and talent-pool-member-entry major 2,
  ADR-0065 Decision 5). `source` stays as the provenance seat — a one-value
  additive-only vocabulary (ADR-0068 posture) rather than a constant, because
  the re-entry bar below keeps a place for automation over the already-met.
  The provenance badge and source breakdown, constant once `manual` was the
  whole vocabulary, were removed under `docs/design/decisions.md` D-053.
- **The re-entry bar: automation may organize, never source.** If rule-like
  automation ever returns, the only constitutional shape is a rule whose
  population is bounded to people the organization already met through the
  three lists — automation over the met, not discovery of the un-met. A
  standing employer-composed query over the open market is not reintroducible
  without superseding ADR-0134 itself.
- **The retirement is enforced, not just documented.** The rule-execution
  tool name joins the tool-surface census name-ban, and a dedicated absence
  sweep (`retired-pool-rule-vocab.test.ts`, the retired-search/outreach/
  listing-vocab posture) holds source and active planning documents free of
  the retired rule vocabulary.

## Alternatives considered

- **Canonize the rule as an explicit constitutional exception ("internal
  predicate of the human's shelf", docs-only)** — rejected. The premise —
  that the rule sits in the fit count's internal-predicate class — fails on
  the implementation facts: free six-axis composition through the retired
  search surface's own editing band versus the job's three registered axes,
  and named people two clicks from a candidate-notifying proposal versus a
  bare count. Canonizing it would make the constitution's central sentence
  false on precisely the surface where employers manage candidates daily,
  and would contradict ADR-0134's own retirement of the same mechanism (a
  standing condition evaluated by the worker) under saved searches.
- **Keep the rule with a narrowed population (openToWork-only, mandatory
  mobility facet)** — rejected. It fixes the closed-people leak but keeps
  the violation's core: an employer-composed standing condition producing
  named people from the open market. And it forfeits the only advantage of
  the docs-only option (zero behavior change).
- **Re-engineer the population to "people this organization already met"** —
  rejected as this unit, recorded as the only constitutional re-entry shape
  (see Decision). Automating the shelf over already-met people is
  constitutional, but it deletes the shipped value's core — the standing
  watch for people you have not met — so it is a new feature wearing the old
  name: larger surgery than retirement, less coherent as a rescue.
- **Delete the facet contract with the rule** — rejected; the fit count is a
  live constitutional consumer (ADR-0134 decided this explicitly).
- **Retire only one evaluation path (run-now, or event-driven)** — rejected;
  the objection is the standing scan itself, and half a retirement merely
  slows the violation.
- **Keep rules but anonymize rule-added members** — rejected; the shelf's
  value is human judgment over named people, so anonymization kills triage
  and keeps the scan — the worst trade available.
- **Record the ruling by editing ADR-0134 in place (no new ADR)** — rejected;
  0134 explicitly deferred this as undecided, so deciding it is a new
  decision (repo convention: new decision, new number). 0134 receives only
  the tension-resolution follow-up edit.

## Consequences

- The pool detail page loses the rule card; what remains is the member list
  and the evaluation/triage surface. The shared condition band and the facet
  wire codec lose their last web consumer and are removed with it — the
  facet wire grammar has no re-entry seam in the web tier.
- The MCP surface shrinks by the rule-execution tool, and later by the
  rule-presence boolean (talent-pool-entry major 2, migration 0197).
- Profile-write transactions enqueue only the search-index task; the rule
  task's queue vocabulary is deleted. Pending rule tasks at deploy time die
  with the vocabulary — at pre-launch scale a failed unknown-task row is
  inert and drains harmlessly (the pre-launch data posture, AGENTS.md).
- Two PRDs (talent-pool list UI, talent-pool MCP) are edited in place to
  drop the rule promises, with supersession notes pointing here.
- ADR-0134's open tension (1) is resolved; its facet-survival clause, the
  ADR-0136 alternative that cites the shared predicate grammar, and the
  ADR-0139 tension recap are edited in place to match. Open tension (3)
  (renaming the surviving `candidate-search` predicate modules) remains
  open and is not decided here.
- A follow-up question this ruling exposes but does not decide: the
  candidate detail page's proposal picker offers the organization's
  published jobs without match context — after this retirement the shelf's
  supply is manual adds, and whether the proposal needs a precondition on
  the candidate is an independent ruling. Since resolved — the proposal
  requires a candidate the organization may see (engine exposure to any of
  its jobs, or the candidate's own Express interest), the picker lists the
  organization's published jobs, and a job the candidate's private
  conditions exclude shows “Cannot propose”; see ADR-0143.
