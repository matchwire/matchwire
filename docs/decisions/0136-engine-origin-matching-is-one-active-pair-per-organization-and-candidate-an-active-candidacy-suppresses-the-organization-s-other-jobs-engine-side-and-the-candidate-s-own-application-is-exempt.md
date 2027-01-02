# 0136 — Engine-origin matching is one active pair per organization and candidate — an active candidacy suppresses the organization's other jobs engine-side, and a proposal answered inside the existing chat is exempt

Status: Accepted (2026-07-30)

## Context

The matching engine (`@matchwire/rag`) proposed counterparts on content alone:
a candidate already deep in one job's selection could keep surfacing as a
fresh match for every other job of the same organization, so the engine kept
serving the same person to that organization's staff under job after job
while one selection was already in progress. The 2026-07-28 UX audit
adjudication (see ADR-0134 and ADR-0135 for search and outreach) ruled
as constitution: the engine-origin match between one organization and one
candidate is single — while a selection is in progress, the engine matches
that organization's other jobs to that candidate in neither direction, and
the next match becomes possible when the progression ends. The parties' own
moves are outside the restriction: the engine stops serving, but the
employer may still propose another of its jobs inside the pair's one chat
and the candidate may answer it Express interest (ADR-0135). The same adjudication
rejected a cross-job history panel (its P1-6 row): the only surviving
display is one context line on the candidate detail page, shown exactly when
it bears on the decision.

Candidacies are per-seat (`candidacies_active_unique` is organization ×
requisition × person), every candidacy opens at mutual — the candidate's
Express interest plus the employer's proposal (ADR-0135/0142) — and the engine's
established exclusion point is the counterpart load, where a dropped row is
indistinguishable from one erased between phases and falls BEFORE the
impressions write (ADR-0072).

## Decision

- **One active engine-origin match per organization × candidate.** While a
  person holds an ACTIVE candidacy with an organization, the engine proposes
  no OTHER job of that organization for that person — in both directions
  (`matchPersonsForJob` and `matchJobsForPerson`). The seat's own job stays
  proposable: the one match IS that pursuit. Any TERMINAL transition
  (`converted` / `withdrawn` / `declined`) makes the pair eligible again from
  the next serve; what happens after a decline is the pass/decline rules'
  own decision at the same seam, not this one.
- **The enforcement point is engine-internal — the eligibility seam.** The
  predicate is ONE SQL builder in `@matchwire/db` (`matchEligibilitySql`),
  composed into both directions' counterpart loads inside the engine.
  Default-on, no caller parameter, no opt-out: every serve path (the job
  page, candidate pickup, MCP tools, the bearer REST surface) inherits it
  without
  code of its own, so a caller cannot forget it the way opt-in exclusion
  arms have been forgotten. The one optional field of the predicate belongs
  to the proposal path, which serves nobody: it lifts the intentions rule for
  a person who came to the organization themselves (ADR-0143). Excluded counterparts drop before the
  impressions write (shown = returned = logged; under-filling the limit is
  accepted). Eligibility is not a ranking stage: the ranker version grammar
  (ADR-0129) is untouched, and the golden retrieval suite must pass
  unchanged.
- **A proposal answered inside the existing chat is exempt — by
  construction, not by flag.** The candidacy machine is unchanged: no
  organization-level unique, no warning, no new origin recording (the
  existing `origin` column keeps meaning external vs internal mobility,
  ADR-0066 — it plays no part here). The candidate does not go back to
  search to apply to the same company's other jobs — a further job reaches
  them as a proposal inside the pair's one chat (ADR-0142), and a proposal
  answered Express interest is the parties' move, not the engine's. Because the
  engine blocks engine-origin concurrency, a second concurrent
  same-organization ACTIVE candidacy can only mean a proposal answered
  Express interest while a candidacy was active — that origin is derivable at read
  time.
- **The exception surfaces as one context line, never a panel.** When the
  viewed job's candidacy and another same-organization candidacy are both
  ACTIVE, the candidate detail page's match card carries one text line —
  “{title} selection in progress · This job starts with a proposal” — naming the
  latest-progressed other seat only. No link, no state color, no cross-job
  history inventory (the adjudication's P1-6 rejection, recorded here).
- **A job that is not recruiting is served to nobody.** While a job's
  requisition is on hold, filled or closed, the seam excludes the job in both
  directions, so the engine neither offers it nor returns people for it. A job
  without a requisition is open (ADR-0089). `match` called for such a job by
  the company's own staff refuses with `not_accepting` instead of returning an
  empty list, which would read as "nobody fits". When the job reopens, the next
  serve includes it again. For a candidate, the engine also drops a job that is
  unpublished or not recruiting from the stored ranking before the limit
  applies, because such a job would otherwise take a place from one the
  candidate can answer. The seam still decides what is shown, because a job can
  stop between the two reads.
- **Future eligibility rules compose at the same seam.** The pass/decline
  gates (the adjudication's P1-1: candidate-side refusals and the three
  see-off reasons with their release conditions) extend `matchEligibilitySql`
  — never new caller parameters, never a second enforcement point.

## Alternatives considered

- **Caller opt-in parameter (an `exclude…` input arm)** — rejected; a
  constitution-grade rule must not depend on every caller's memory. The
  existing opt-in exclusions were already missing from one production
  caller when this was decided.
- **Adding the predicate to `CandidateProfileListFilter`** — rejected; that
  grammar also feeds the job-brief fit count (and fed pool auto rules until
  their retirement, ADR-0141), which would silently start dropping
  in-selection people from non-engine lists. The rule governs engine-origin
  matching only.
- **Organization-level DB unique on active candidacies** — rejected; a
  second candidacy from a proposal answered inside the chat is legal. The
  rule is an invariant of engine serve OUTPUT, not of the data.
- **Blocking or warning at candidacy creation** — rejected; the
  adjudication's exemption is exactly this path — the parties' own move
  inside the chat. Creation stays unrestricted.
- **Gating the mutual/interest phase too** — rejected; interests have no
  terminal vocabulary, so a stalled mutual would block the pair forever with
  no release valve. The adjudication's release list (agreement · Pass · withdrawal) is
  candidacy vocabulary. The seam can take this later if it earns a design.
- **Unpublishing a job when it stops recruiting** — rejected; the candidate
  would read "not found" where the job page says that recruitment has ended,
  and the public page would lose the face that ADR-0234 gives it.
- **Dropping at the rerank/combine stage instead of the load** — rejected;
  shown = logged requires exclusions to land before the impressions write,
  and a rerank-stage drop would re-open limit back-filling noise.
- **Showing the context line whenever any other ACTIVE exists (without the
  viewed job's own candidacy)** — rejected; the adjudication grants the line
  to the proposal-made parallel only. See-off-history lines are the
  pass/decline rules' territory.

## Consequences

- All serve paths gain the rule at once, with no transport changes; results
  may under-fill their limit while a candidacy is active (accepted — a short
  honest list over re-ranking noise).
- Staff meet a candidate in one chat, always; a second concurrent candidacy
  with the same organization exists only when a proposal was answered
  Express interest while another candidacy was active — and the candidate detail page
  says so in one line.
- The eligibility seam exists as a named composition point; pass/decline
  rules and any later eligibility work go there without touching engine
  call sites.
- Terminal release is immediate: until decline-specific suppression ships at
  the seam, a declined candidate can re-surface on the very next serve.
- The context line is derived from live candidacy rows at render time; no
  schema change, no new column, nothing new to erase.
