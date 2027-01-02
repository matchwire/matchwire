# 0133 — Billing never affects ranking — paid state cannot buy placement, and the matching quota constrains volume, not placement

Status: Accepted (2026-07-28)

## Context

A candidate should be able to trust that the order of job matches reflects
the match criteria (ADR-0072). The same holds for the order in which a
company sees candidates. Neither party should have to wonder whether
someone paid to appear first.

A company can use credits to start new relationships. When its balance
reaches zero and automatic replenishment is off, the edition can pause
new relationships (ADR-0132). The question is where to enforce that limit
so that a company's balance never changes a score or the order of a list.

The team also considered the disclosure of paid influence on display
order under Article 43-6 of Japan's Employment Security Act. Matchwire
states in its public pricing that payment has no effect on ranking.

## Decision

- **Paid state can never buy placement.** Billing tier, spend, credit
  purchases, or any other billing state must not influence ranking, display
  order, matching order or score, disclosure, or any other placement surface,
  for any party, permanently. Paid top placement and paid boosts are
  permanently rejected.
- **The principle governs placement, not volume.** The prepaid credit
  (ADR-0132), consumed when a candidate and the company become mutual and
  their chat opens, constrains how many new relationships an organization
  starts. At zero credit with auto-replenish off, no not-yet-mutual person
  is shown to the company — new match cards stop, standing cards, inbound
  interest and unanswered cards fold behind one paused sentence — the
  company cannot propose (it already cannot at usable zero, the balance net
  of holds), and the company's jobs stop accepting new interest
  from candidates: to a candidate those jobs wear the same paused face a job
  on hold wears, with no billing word anywhere, and the anonymous public job
  page stays published (posting is free and unlimited, never a billing
  surface). That is a volume consequence, not bought placement: whenever
  matching runs at all, billing state has zero effect on who surfaces or in
  what order, and mutual pairs continue across zero untouched — chat,
  scheduling, confirmation and evaluation never read the balance.
- **Neutrality is published, not just implemented.** The art. 43-6 disclosure
  framework is used affirmatively: public pricing states that billing does not
  affect ranking.
- Candidate permanent-free is already fixed as ADR-0093 premise 4 and is not
  restated here.

## Alternatives considered

- **Sell boosts or the top position.** A boost would let a company move
  its job ahead of another match by paying more. Even a clearly labelled
  boost would change which job the candidate sees first.
- **Keep starting relationships after the company runs out of credits.**
  This would let the company open a new chat by mutual agreement without
  spending the required credit. The edition can enforce the limit before
  a new relationship starts while leaving the ranking calculation alone.
- **Pause only proposals from the company.** If the job still accepted
  new interest, a candidate could wait for a reply while the company
  lacked the credit to open a chat. Letting the pair become mutual for free
  would bypass the limit. The pause therefore covers new interest too.
  ADR-0132 explains when a company can still reply to a candidate who
  chose the job before the pause.
- **Tell candidates that the company ran out of credits.** Candidates
  need to know whether the job accepts interest. The usual status for a
  job on hold answers that question and keeps the company's billing
  details private.

## Consequences

- Ranking, matching, and disclosure code paths must never read billing state;
  the only sanctioned billing-driven gate is the zero-credit stop on
  not-yet-mutual relationships — new matching, the company's proposals,
  and new interest from candidates.
- Every door through which a new relationship with an organization forms
  asks the edition the same one question first — the match round, a
  candidate's interest, the web proposal, the MCP `match` tool and the EE
  edition's REST mirror `POST /v1/matches` (ADR-0052). One answer of the
  core's own comes before that question: a job that is on hold, filled or
  closed forms no new relationship whatever the edition says (ADR-0234). The
  mirror asks through the helper the MCP tool uses and, on a refusal, answers
  409 without running the match, carrying the core's `not_accepting` or the
  module's reason verbatim.
- A candidate's discovery asks the same question of each organization: job
  search, the jobs in their frame, and the recommendations of the MCP tools
  `recommend_jobs` and `match`. A job that takes no new interest is left out
  without a reason. In recommendations it leaves before the limit applies, so
  it takes no place from a job that accepts interest. The order and the
  scores of the remaining jobs do not change.
- The AGPL core learns only whether an organization accepts new
  relationships, through the organization relationship gate slot, and never
  why.
- Public pricing can promise that payment has zero effect on ranking.
  The same rule applies to every plan.
- Any future feature that would let money influence placement requires
  revising this ADR first, not a configuration or product toggle.
