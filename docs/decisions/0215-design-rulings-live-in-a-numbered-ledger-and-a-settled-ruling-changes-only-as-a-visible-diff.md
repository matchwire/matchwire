# 0215 — Design rulings live in a numbered ledger, and a settled ruling changes only as a visible diff

Status: Accepted (2026-08-31)

## Context

Design for this product happens as review conversations with the maintainer
over HTML mockups. The decisions those conversations
settle — "rulings" — are finer-grained than an ADR and arrive dozens per
session: which verb a row carries, what a default is, in which order an
enrollment reveals its stages. Until now they lived in two places: the chat
context of the session that made them, and per-page header comments on the
mocks.

Readers could see the resulting page but could not reconstruct the scope of a ruling or tell whether a later change had superseded it. Chat context is summarized between sessions, so
a ruling degrades into an agent's paraphrase, and paraphrases drift toward
overgeneralization. Header comments are page-local, so a cross-page ruling has
no single home and no supersession procedure. The failure class this produces
is SILENT REGRESSION of settled decisions: during this design cycle an
approved control (the contact-use declaration on the 2FA enrollment stage) was
removed as collateral of an unrelated rollback, and later work reasoned from
"that control class was abolished" — an overgeneralization of a ruling that
had been scoped to one surface — until a stale header comment happened to
preserve the evidence. The recovery was luck: a record survived where a
mechanism did not exist.

## Decision

`docs/design/decisions.md` is the design-ruling ledger. One entry per ruling:
an id (`D-###`, allocated in order), the date it was settled, a status (Enabled,
or a pointer to the superseding entry), and the ruling itself in one or two
sentences, in the language the rulings are made in (Japanese).

Three rules give the ledger its force:

- Mocks and design issues cite ruling ids instead of restating rulings, so the
  ledger is the single home and prose copies cannot drift apart.
- A change that touches a settled ruling — including removing an element a
  maintainer has already been shown — edits the ledger in the SAME commit. A
  regression therefore appears as a reviewable diff, never as silent drift.
- Open questions stay out (they live in issues); when implementation codifies
  a ruling as an ADR or a domain convention, the entry's status records where
  it graduated instead of the entry being deleted.

The ADR series keeps its existing charter (tooling and architecture
decisions); design rulings are too fine and too many for one ADR each, which
is why they get a ledger rather than numbers in this series.

This ADR is the home of the working discipline that consumes the ledger —
AGENTS.md carries only the ledger pointer and the same-commit rule, because
its byte budget (ADR-0003) keeps operational detail in the ADR it cites. The
discipline is: before presenting a surface, answer four questions — who
stands on this screen (walk it in that person's state); which ruling grounds
each part; which existing surface carries the same act (same act, same form);
is every difference from a transcription source an instructed difference? A
removal of anything a maintainer has already been shown is named in the
handoff, never silent. And when a transcription source conflicts with the
reality of the person on the screen, neither side wins silently — the
conflict is named in one line and presented with a proposed ruling.

## Consequences

- Settled decisions survive session boundaries as checkable artifacts rather
  than as an agent's memory, so review cycles spend themselves on new ground
  instead of relearning old ground.
- The maintainer can detect a regression by reading a diff, without replaying
  the conversation that settled the ruling.
- The ledger grows at ruling grain, which is bounded by review throughput; it
  does not become a second copy of the mocks, because mocks cite ids instead
  of being described.
