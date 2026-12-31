# 0139 — The two candidate-list MCP tools outside the three employer lists are retired — no merge into match results, and the ranked limit-only pagination exemption set is empty

Status: Accepted (2026-08-01)

## Context

ADR-0134 set the employer-list constitution — employers meet candidates in
exactly three lists (per-job match results, talent pools, the decision
queue) — and recorded as an open tension that two MCP tools were
employer-facing candidate lists outside the three: the pool-wide
open-to-work browse read (`list_open_to_work_persons`, scope `search`) and
the rising-talent read (`list_rising_talent`, scope `analytics`, the only
member of the ADR-0072 ranked limit-only pagination exemption). The
constitution already applied to them; only the form of their removal was
left to a follow-up ruling. This is that ruling.

The full inventory behind it:

- **Zero consumers beyond the tools themselves.** The web receiving surface
  404'd with ADR-0134; the db read seams (`listOpenToWorkPersons` and the
  whole rising-talent read model, parity oracle included) had the two tools
  as their only production callers; the rising-talent wire contract's only
  consumer was its own snapshot test.
- **The open-to-work browse was legacy debt.** A full-scan read outside the
  ADR-0100 paged/keyed canon, accepting a `DisclosureContext` it never used
  to scope the query, with no exposure records.
- **The rising-talent ranking carried no interpretation.** A deterministic
  two-axis sort (mobility band, then recency) with no score and no
  rationale — nothing per-job match results do not already deliver with
  rationale and ADR-0072 exposure discipline.
- **A candidate-consent reach path.** Scope `search` is grantable in the
  candidate OAuth authorization, so a candidate granting `search:read` to
  their own connected AI also handed it the pool-wide candidate list — an
  employer-list read reachable through candidate authorization.

## Decision

- **Both tools are retired, with no successor surface.** They are not
  merged into match results: the rising-talent read is job-independent (its
  only input is a limit), so it cannot ride per-job match semantics
  (per-job engine supply plus ADR-0072 exposure discipline), and the
  open-to-work signal already enters the engine as match eligibility and
  as the pool-rule / fit-count facet predicates. The engine does the
  finding; there is no residual information for a merge to carry.
- **The retirement is tools-and-wire-contracts only.** The open-to-work
  vocabulary stays fully alive as candidate intent: the mobility-derived
  boolean and its derivation, the intent disclosure gate, the facet
  predicates, engine eligibility, reports, the decision queue, and the
  candidate's own settings surface are untouched, as is their shared
  mobility index. Retiring the reads deletes their tool-only db seams and
  schema mirrors outright — no dormancy, because nothing stored depends on
  them (dormancy is for stored vocabulary that must keep parsing; this is
  code with zero consumers).
- **The ranked limit-only pagination exemption set is empty.** Every
  `list_` read tool speaks the ONE cursor+limit convention with zero
  exemptions, and the empty exemption table is removed rather than kept —
  an empty enumerated exception is a standing invitation to fill it. A
  future ranked read must reintroduce the enumerated exemption
  deliberately, citing ADR-0072's rank-instability and impression
  rationale.
- **The candidate-consent reach path closes with the tools.** `search:read`
  no longer reaches any pool-wide candidate list. The scope vocabulary
  itself is unchanged — both scopes keep live tools — and the candidate
  OAuth allowlist is untouched.
- **Two PRDs are superseded and deleted**: the recommendation MCP PRD and
  its UI pair. Their rescout halves were already cut with ADR-0135; this
  ADR is the supersession record for the remaining rising-talent halves.
- **The retirement is enforced, not just documented.** The two tool names
  join the tool-surface census name-ban, and a dedicated absence sweep
  (`retired-listing-vocab.test.ts`, the retired-search/outreach-vocab
  posture) holds source and active planning documents free of the retired
  listing vocabulary.
- **ADR-0134's open tension (2) is resolved by this ADR.** Tensions (1)
  (pool auto rules population-scan — since resolved: rules retired,
  ADR-0141) and (3) (renaming the surviving `candidate-search` predicate
  modules) stay open and are not decided here.

## Alternatives considered

- **Merge the lists into match results** — rejected. Job-independent
  full-pool listings do not fit per-job match semantics, and the
  open-to-work signal is already engine material; a merge would carry no
  information, only re-brand a pool scan.
- **Keep the db read models dormant** — rejected. The ADR-0134/0135
  dormancy posture exists for stored vocabulary whose existing rows must
  keep parsing; here nothing is stored under the retired shapes, so
  dormant code would be dead code with an implied comeback.
- **Keep only the open-to-work browse** (as the candidate's
  "find me" exposure surface) — rejected. It is precisely an
  employer-facing candidate list outside the three; the candidate's
  discoverability intent reaches employers through match eligibility and
  match results, and the read itself was full-scan legacy debt.
- **Keep the ranked exemption mechanism with an empty set** — rejected. An
  empty exception table is a false signal that exceptions are expected,
  and the test harness rejects empty enumerations; reintroducing the
  mechanism alongside a real ranked read is cheap and deliberate.

## Consequences

- The MCP tool surface shrinks by two; the census, scope map, and
  registry pagination guard now assert a single pagination convention with
  no exemption arm.
- Employer-side candidate discovery has exactly one supply: the engine.
  Anything list-shaped an employer meets is one of the three lists, per
  ADR-0134 — a future employer-facing candidate list still starts by
  superseding that constitution, not this ADR.
- Impressions recorded under the retired rising-talent surface remain as
  historical capture rows; the surface identifier is a free string, so no
  vocabulary ledger needs a dormant entry.
- The proposal's MCP journey starts from the candidate, not from a pool
  scan: the employer answers a listed Express interest with a proposal (ADR-0135's
  candidate-first contact posture).
- Follow-ups deliberately not decided here: ADR-0134 tensions (1) (since
  resolved by ADR-0141) and (3).
  The query planner already has EXPLAIN coverage for each facet (the
  `planner proof for each single-facet index` describe in
  `packages/db/src/candidate-profile.integration.test.ts`, probing the same
  `candidateProfileFilterConditions` fragments the pool rules and fit counts
  share) — no new proof is needed; the retired read's proof covered only the
  retired query shape.
