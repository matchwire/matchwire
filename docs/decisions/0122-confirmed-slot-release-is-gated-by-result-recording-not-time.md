# 0122 — Confirmed-slot release is gated by result recording, not time

Status: Accepted (2026-07-25)

## Context

A candidacy's interview scheduling originally enforced "at most one confirmed
slot per candidacy" (a partial unique index on `status = 'confirmed'`). Once an
interview happened, its confirmed slot remained as the record — and as the
anchor of the post-interview result pair (`candidate_verdict` /
`employer_verdict`) — so the next interview's slot could never be
confirmed: one interview per candidacy was structurally fixed.

The product intent — "at most one **future** confirmed slot" — cannot be a
database invariant literally: a partial unique index predicate must be
IMMUTABLE, and `starts_at > now()` is not. Dropping the unique in favor of an
application-only check would lose the concurrency backstop and require new
row-level locking on the candidacy; it would also let a next slot confirm while
the previous interview's result is still unrecorded, which the advance/continue
decision arms' latest-first (`starts_at DESC LIMIT 1`) resolution would then
mask forever — an old undecided slot becomes permanently invisible to the
decision supply.

## Decision

### A pending result in the same selection

The unique invariant is "at most one **undecided** confirmed slot per
candidacy": the partial unique's predicate is
`status = 'confirmed' AND employer_verdict IS NULL`, and the confirm verb's
in-transaction inventory check matches it. Recording the previous interview's
employer verdict or cancelling the slot releases this constraint. Time passing
alone never releases it.

- A future confirmed slot is always undecided (the verdict verbs refuse before
  the interview happened), so the invariant implies "at most one future
  confirmed slot" while also guaranteeing the previous interview's result is
  recorded before the next one is scheduled — the natural order of the result
  pair flow (record advance → confirm the next).
- Decided past confirmed slots accumulate as the candidacy's interview record;
  reads that assumed a single confirmed slot resolve the **latest** one
  (`starts_at DESC`) or filter to the undecided one.
- The candidate's `candidate_verdict` is deliberately NOT part of the
  predicate: continue/withdraw is an intent signal, not a progression
  prerequisite, so an old slot's candidate verdict may stay NULL forever.

This is a one-way door. The migration itself succeeds unconditionally — every
row valid under the old invariant is valid under the new one — but once real
data carries several confirmed rows per candidacy, the old predicate's index
can no longer be recreated without deleting or rewriting rows. The
irreversibility surfaces only as data accumulates, which is why the decision is
fixed here rather than left to a revertable migration.

### Overlapping times across selections

A separate check prevents a candidate or an attending staff member from
confirming two interviews at the same time. The candidate's interviews
count across companies. Staff interviews count within the company, even
on jobs the scheduler cannot see. On agreed terms we use the interviewers
and owners on the calendar (ADR-0229). A cancellation frees the time.
Recording a result leaves the confirmed time on the calendar. An interview
without an end occupies its start. Two interviews may meet at an endpoint.

The unique index on the selection cannot stop two concurrent confirmations
on different selections. After locking the proposal, the transaction takes
advisory locks on the participant IDs in sorted order. It then reads the
confirmed times in a new statement so it sees a concurrent confirmation
that committed while it waited. All confirmation paths must take these
locks. Suggestions and earlier answers cannot reserve a time.

The scheduling query reads times only. The caller learns that the time
cannot be confirmed. Only the existing check for an undecided interview
in the same selection may identify that interview.

## Alternatives considered

- **Time-gated app check only (drop the DB unique)** — loses the concurrency
  backstop, needs new candidacy-level locking, and permanently masks undecided
  old slots from the decision arms (above). Rejected.
- **A `completed` slot status keeping "one active confirmed" unique** — already
  rejected by the result-pair design: time passing is a fact, not a state
  transition; extending the slot machine buys nothing but cancel-edge debt.
- **Archiving decided slots to a history table** — breaks the slot-anchored
  result pair and forces every read face into a two-table join. Rejected.
- **Exclusion constraint or trigger for a DB time gate** — exclusion
  constraints have the same IMMUTABLE restriction; a constraint trigger's
  time-dependent consistency still decays as the clock moves and adds
  unreviewable complexity. Rejected.
- **Requiring the candidate's continue as well (`passed ∧ continue`)** — blocks
  the real flow where the parties agree off-platform (in the chat) and the
  employer proceeds on advance alone. Rejected.

## Consequences

- Second and later interviews are schedulable; the scheduling decision arm
  re-supplies a candidacy once the previous result is recorded, and while a
  completed interview awaits its verdict only the advance (record-the-result)
  arm supplies — the two prompts never stack on one candidacy.
- Every consumer of "the confirmed slot" must state which one it means: the
  undecided one (board notes, inventory checks) or the latest one (timeline
  stage, result-pair anchors). Singular-confirmed assumptions are latent
  fan-out bugs.
- When a confirmation fails, the scheduler can try another time. For a pending
  result in the same selection, the employer can cancel before the interview
  starts or record its result after it ends.
