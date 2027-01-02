# 0134 — Employer-side candidate search is retired — employers meet candidates only as per-job match results, pools, and the decision queue

Status: Accepted (2026-07-29)

## Context

The employer realm shipped a self-serve candidate discovery lane: a faceted
browse/search surface with NL query interpretation, employer-owned saved
searches (a `subscriptions` kind with a worker-side evaluator), search MCP
tools, and an engine-pickup rail attached to the search surface. A 2026-07-14
maintainer ruling in the original spec had explicitly protected this
lane: "the direct-search path (candidate search → detail → scout) is not to be
removed", and the surviving surfaces were being rebuilt around it.

The 2026-07-28 UX audit adjudication
reversed that premise as a constitution-level product ruling: matchwire's
employer experience is match-driven, not employer-sourced — the AI coordinator's
matching supplies the candidates, and the employer never sources. An
employer-side self-serve search lane pulls the product back toward a
sourcing-operator tool, splits the "where do candidates come from" answer,
and competes with the match-driven loop the product is built around.

Reversing a recorded maintainer decision is a NEW decision, not drift — hence
a new ADR rather than an in-place edit (AGENTS.md decision conventions).

## Decision

- **Employer-side candidate search is retired, as concept and as
  implementation.** Candidates never surface to an employer through an
  employer-composed query. This covers the web search/browse surface and its
  facet UI, employer-side NL query interpretation (the LLM lane included),
  employer-owned saved searches (UI, MCP tools, and the worker evaluator),
  and the search/list/similar candidate MCP tools. Search facets and saved
  searches as an employer-side product concept are cancelled, not deferred.
- **The constitution: employers meet candidates in exactly three lists** —
  per-job match results (living on the job page, where a candidate who sent
  Express interest from search is told apart from an engine match), talent pools
  (the human's own shelf), and the decision queue. People appear only out of
  matches; the engine — the AI coordinator's matching — not the employer, does
  the finding. Any future employer-facing candidate list must be one of these
  three or supersede this ADR first.
- **Match results live on the job page.** The engine pickup for a job renders
  on that job's page (exposure-or-fail impression discipline unchanged,
  ADR-0072), not on a search surface. The candidate detail page and its
  RBAC keys survive — it is the judgment-material page match rows open into,
  and the page the proposal is made from.
- **The 2026-07-14 ruling is overturned, knowingly.** What that ruling
  protected — an employer's manual sourcing need — is real, but serving it
  with a search lane contradicts the match-driven thesis; the product serves
  it through match results plus pools instead. The original spec's search-half
  designs (faceted rebuild, saved-condition lens, NL chips on an employer
  search box) are superseded by this ADR; its non-search rulings (page
  absorption, org surface reflow, template retirement) stand.
- **Facet vocabulary survives only as an internal predicate.** The candidate
  search facet schema and its matching fold remain solely as the predicate
  engine for the job's fit count — a bare count over the structured
  conditions the employer registered on the job, never anything derived from
  the job's text — and for engine internals — never again
  as a user-facing search grammar (talent-pool auto rules, originally named
  here as a predicate consumer, were since retired as a standing query
  surface, ADR-0141). Their `candidate-search` module naming was acknowledged
  debt; the follow-up rename merged as `candidate-facets` /
  `candidate-facet-codec`.
- **Retired stored vocabulary leaves with its rows when nothing has to keep
  parsing.** Pre-launch there were zero `saved_search` rows, so the kind, its
  `criteria`/`name`/`deleted_at` columns, the partial unique, and the
  stored-criteria JSON contract were dropped outright (the destructive
  pre-launch posture ADR-0146 took for `webhook_endpoints`); `subscriptions`
  is the market-benchmark opt-in only. The `new_candidate` notification kind
  keeps its schema membership with zero issuers — DORMANT since the
  application door retired — (closed additive-only
  vocabulary: already-delivered rows keep reading — the ADR-0068 dormant-kind
  posture).
- **Retirement is enforced, not just documented.** The retired MCP tool names
  are name-banned in the tool-surface census test, and a repo absence sweep
  (`retired-search-vocab.test.ts`, following the retired-tenant-vocab
  posture) fails any source or active planning document that reintroduces the
  employer search surface vocabulary.

## Alternatives considered

- **Keep a reduced search (facets only, no saved searches)** — still answers
  "where do candidates come from" with employer sourcing; the ruling is that
  the answer is matches, with pools as the only manual shelf.
- **Redirect the retired routes to the pool list** — rejected; it would brand
  pools as the successor of search. Retired routes 404 (the established
  low-traffic retirement posture).
- **Delete the facet vocabulary with the surface** — rejected; pool auto
  rules and the fit count were same-shaped predicates with live consumers,
  and deleting them here would decide the pool-rule question as a side
  effect (that question was since ruled separately: rules retired, the fit
  count stays, ADR-0141).
- **Keep the `saved_search` kind dormant with its columns and contract** —
  rejected once the DB review found the rows at zero: dormancy exists to keep
  stored rows parseable, and with none stored it only preserves a Zod schema,
  a contract snapshot and three columns that no reader consults.
- **Record the reversal by editing the original spec in place** — rejected;
  in-place edits are for drift, and this is a new decision overturning a
  recorded one. The repo convention requires a new number.

## Consequences

- The employer web IA loses the search entry; the pool list becomes a
  standalone page and the job page gains the match-results section. The
  fit-count read on the job editor keeps working (it counts over the job's
  registered conditions through the facet predicate, not the search
  surface).
- Four PRDs are superseded and deleted with this decision: candidate search
  faceted UI, candidate search MCP, saved searches UI, saved searches MCP.
  This ADR is their supersession record.
- The employer-side NL interpretation LLM lane (prompt, generation
  function, eval lane) is removed; the candidate-side interpretation lane is
  untouched, as is the whole candidate-side job search.
- Matching engine, impressions, BM25 acceleration, and the golden-retrieval
  gate are untouched — retiring the employer query surface does not touch how
  matching itself retrieves.
- Open tensions deliberately left to follow-up rulings, not decided here:
  (1) talent-pool auto rules population-scan the candidate pool, which sits
  in tension with "people appear only out of matches" (resolved: retired —
  pools are the human's shelf of manual adds plus the watchlist,
  ADR-0141); (2) the
  `list_open_to_work_persons` and `list_rising_talent` MCP tools are
  employer-facing candidate lists outside the three — this constitution
  applies to them, and their removal is a follow-up decision (resolved:
  both retired without a successor, ADR-0139); (3) renaming
  the surviving `candidate-search` predicate modules (resolved: renamed to
  `candidate-facets` / `candidate-facet-codec`).
- Neighboring rulings from the same adjudication ship separately: employer
  active outreach retirement, one-engine-match-at-a-time, decision-queue
  unification, vocabulary alignment, and the navigation redesign.
