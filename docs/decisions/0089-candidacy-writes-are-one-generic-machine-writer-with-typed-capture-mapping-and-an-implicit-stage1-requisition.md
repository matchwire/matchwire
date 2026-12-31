# 0089 — Candidacy writes are one generic machine writer with typed capture mapping and an implicit Stage1 requisition

Status: Accepted (2026-07-04, revised 2026-07-20, 2026-08-19 and 2026-12-27 —
the end of a selection before any interview was proposed opens a record
too, only to end it)

## Context

ADR-0066 locked the candidacy/requisition contracts, the
8-state machine (`canTransitionCandidacy`) and the typed
candidacy→capture mapping (`CANDIDACY_CAPTURE_MAP`) — deliberately with no
DDL and no writers ("tables arrive with their first writer"). This decision introduces that
first writer. A candidate's Express interest toward a published job (the application)
meets the employer's proposal, the pair is mutual (mutual interest), and the selection
record opens; the candidate tracks their own progress and withdraws (withdrawal).
The seam it establishes is what the Express interest MCP tool and the
employer pipeline will reuse, so the write conventions chosen here
are effectively one-way doors: two writers of one machine drift, funnel
events not captured when they happen are unrecoverable (the matching design), and
the `accepted`/`converted` edges are the hire milestones every downstream
record attributes to (AI Act Art. 26) — the whether an action constitutes employment placement line itself is
drawn by who judges, the person and their own AI, not by any edge
(the legal analysis).

## Decision

- **One generic transition writer.** `transitionCandidacy` in
  `@matchwire/db` is THE single writer of the candidacy machine — generic
  over all states so the MCP tools and later pipeline steps can reuse it unchanged. The selection record
  opens through ONE core (`ensureCandidacyCore`): the employer's first
  interview-slot proposal on a mutual pair with an open conversation
  (`proposeConversationInterviewSlot`) opens the candidacy at `applied` and
  hangs the slot off it — the one road into selection, mutual interest → Chat →
  Interview scheduling (product canon §3), never a door that bypasses mutual — the
  candidate-side door (`applyToJob`) and the mechanisms it alone used retired
  together. One other writer calls the core: `endSelection` ends a
  selection on agreed terms (ADR-0229) or on a job, and when no interview was
  proposed yet it opens the record and ends it in the same transaction, so no
  selection runs that a proposal did not open. That opening starts nothing,
  so it asks neither for open recruitment nor for the answers to required
  screening questions; the end of a record that runs still asks for those
  answers. On a job the company's pass uses it; no page and no tool calls its
  arm for the person there. A record that was opened only to be ended says so
  by its rows (`openedOnlyToBeEndedSql`), and the surfaces that tell the start
  of a selection leave its start out. Nothing else writes `candidacies` or `candidacy_transitions`; `requisitions` has
  exactly two writers — the core's implicit-seat ensure and
  `transitionRequisition`
  (the explicit ADR-0066 lifecycle writer in the same package, reusing the
  identical insert-if-absent ensure before updating `state`).
  Every edge is validated by `canTransitionCandidacy`
  (forward-only; a regression is a terminal plus a new candidacy), and every
  refusal is typed and writes nothing, with nonexistent and cross-organization
  indistinguishable (no existence oracle).
- **Capture emissions are driven exclusively by the typed map.**
  What a state entry emits comes from `CANDIDACY_CAPTURE_MAP` — never from
  ad-hoc writer code — so a new state without a mapping is a compile error
  and a missed emission is structurally impossible. The `applied` mapping
  emits nothing: the record opens on a pair whose two strong verbs already
  stand in the `interests` stream (ADR-0084 keeps `recordInterest` the
  single `interests` writer; the entrance composes no row).
- **Funnel history is an append-only capture table.**
  `candidacy_transitions` records every transition in the writing
  transaction (PII-free: tokens only; `candidacy_id` is a deliberately
  FK-less opaque ref so history survives candidacy erasure; `forbid_mutation`
  trigger). Candidacy creation is NOT a transition (the locked event shape
  requires `from ≠ to`) — the pair's mutual is creation's capture, written
  before the record opens.
- **The actor token is optional.** The writer stores the supplied
  `actorToken` in the transition history or `null` if the caller omits it.
  The hiring team controls publication beforehand. The writer creates the employment
  record in the same transaction as the move to `converted` (ADR-0066).
- **Requisitions are implicit.** The opening core ensures one `open` seat per
  job OR per agreement (ADR-0229): a seat names exactly one of
  `job_id` / `agreement_id` (`num_nonnulls = 1` CHECK), insert-if-absent
  under `UNIQUE(organization_id, job_id)` on the job side and the partial
  unique `(organization_id, agreement_id)` on the agreement side; the seat
  carries no headcount and no visibility — the canon defines neither, and
  requisition major 2 dropped both — and `seatOf()` is the one reader of the
  either-or. Candidacies use the canonical ADR-0066 contract shape
  from day one, and `transitionRequisition` took over the explicit
  lifecycle exactly that way: extending rows (state updates over the same
  ensure), not shape. A non-`open`
  seat refuses the opening core (`not_accepting`) — the first interview-slot
  proposal and Express interest alike. An agreement seat opens only on the person's
  own `proceed` (`agreement_not_available` otherwise), and its stage changes
  run the same machine: every capture and ledger row the writer emits
  carries the seat's own axis — `job_id` or `agreement_id`, exactly one —
  through one reading (`seatColumns`). At most one ACTIVE candidacy
  per person×seat is DB-enforced (partial unique index over the five active
  states).

## Alternatives considered

- **`job_id` directly on `candidacies` (skip `requisitions`)** — rejected:
  drifts from the locked shape (a candidacy requires a requisition,
  ADR-0066); the implicit-seat table is additive and the later lifecycle writer inherits the
  shape instead of a migration.
- **Withdraw-only writer now, generic writer later in the pipeline** — rejected: two
  writers of one machine invite drift; the typed map makes the generic
  writer barely larger.
- **Emit an `applied` interests row from the entrance** — rejected: the
  record opens only on an already-mutual pair, so the row would duplicate
  the candidate's standing Express interest; ADR-0084 keeps `recordInterest` the
  single interests writer either way.
- **Defer `candidacy_transitions` until the later pipeline stages** — rejected: the first
  writer already records transitions, and funnel events not captured when they
  happen are unrecoverable (the matching design).
- **Event-sourced candidacies** — rejected in ADR-0066 already: mutable
  current-state + append-only capture is the locked posture (ADR-0064/0066).

## Consequences

- The employer pipeline calls `transitionCandidacy` unchanged and
  adds explicit requisition management additively on the same rows; the
  candidate-side Express interest tool writes `interests`, never a record.
- Extending `candidacyStateSchema` forces a `CANDIDACY_CAPTURE_MAP` entry
  (compile error otherwise) and the writer picks it up with zero new wiring.
- The partial unique index hard-codes the five active states in SQL; if
  `ACTIVE_CANDIDACY_STATES` ever changes, the index must move with it (a
  migration, flagged here deliberately).
- The transition writer also handles pipeline notifications without
  touching capture (the `new_candidate` fan-out retired with the
  candidate-side door).
