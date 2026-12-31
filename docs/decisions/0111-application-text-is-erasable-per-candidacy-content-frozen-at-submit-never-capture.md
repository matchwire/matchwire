# 0111 — Application text is erasable per-candidacy content frozen at submit, never capture

Status: Accepted (2026-07-18, revised 2026-07-20; writer retired 2026-09-06; table dropped 2026-12-25)

## Context

The original job page design called for candidates to include application
text when they chose Express interest. Only the candidate would see a
suggested draft. Both parties would see the exact text the candidate
submitted, including in the history. At the time, the candidate action
accepted only `{personId, jobId}`. Application text must be erasable, like
message bodies (ADR-0069). The capture layer is append-only (ADR-0064).
The text therefore belongs in a separate record with a foreign key to
`persons` and ON DELETE CASCADE.

This decision covers application text, but the chosen storage model
is a one-way door every later candidacy-attached text will want to reuse — so
the posture is decided here, once.

## Decision

Application text is **erasable per-candidacy content**. It was stored in the
table `application_texts` and frozen at submit. The table is gone, with every
row it held (see Consequences). The posture stays the rule for any later text
attached to a candidacy. As built, it was:

- **Posture = ADR-0069's message-body posture extended to candidacy-attached
  content**: the table was organization-scoped through its candidacy, with a `candidacy_id` FK ON DELETE
  CASCADE (erasure classification `erased_cascade` via `candidacies`), no
  append-only trigger, and no copy in capture tables. It held one row per candidacy
  (`UNIQUE(candidacy_id)`), with `body` stored byte-for-byte as received.
- **Frozen atomically with the act**: the only writer was the candidate-side
  door's transaction core (`packages/db/src/candidacies.ts`, registered in
  `CHOKE_WRITE_PROTECTION`), which inserted the text row in the same
  transaction as the candidacy row. What the person (or their own AI, over
  MCP) submitted was what was stored and what the employer read —
  byte-identical, no post-hoc normalization. v1
  had no edit path; withdrawal transitioned the candidacy but left the text row
  as audit (it died only with the person, via CASCADE erasure).
- **Readers were the existing organization-scoped candidacy read models** (candidate's
  own engagement detail; employer's pipeline candidacy detail behind
  `requireFullStaff`) — no new disclosure surface, no new scan shape.
- **Draft generation persisted nothing**: the LLM seam
  (`packages/agent`, `modelFor(role)`, injected deps, web-tier rate limit —
  ADR-0018/0020) returned a string the person read alone; what they submitted was their
  own text, and only the submit wrote. Generation failure degraded honestly to a no-text application —
  the storage layer treated text as optional.

## Consequences

- Any later candidacy-attached text reuses this posture rather than
  inventing one: erasable content, CASCADE to its person, outside capture —
  it does not get to relitigate where free text lives.
- Editing / instructed-rewrite of the draft is a future design point; when it
  arrives, the byte-freeze invariant moves to "the last bytes the person
  confirmed", not away.
- A later table for such text joins the standard new-table gates:
  `PERSON_ERASURE_CLASSIFICATION` and
  `CHOKE_WRITE_PROTECTION` — each enforced by existing PR-gate sweeps.
- The writer retired with the candidate-side door: an application
  is the candidate expressing interest (product canon §7) and the record
  opens on the employer's first interview-slot proposal, so no act carries a
  text any more. The posture above stays the ruling for any later
  candidacy-attached text.
- The table is gone. It had no writer and no reader left, so migration
  `0276_drop_unread_text_copies` dropped it with its rows, and its
  registry rows went with it. Only a database backup taken before that
  migration still holds the texts.
