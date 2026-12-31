# 0196 — The first-read stamp retires with its column — a read fact with permanently zero readers is dropped, not kept as discipline

Status: Accepted (2026-08-27)

## Context

`thread_participants.first_read_at` was born as the honesty anchor of scout
recall (ADR-0118): "Revocable while unread" needed a real read fact. Its one
reader — the recall gate — retired with employer active outreach (ADR-0135),
and the recall capture table plus its shared exclusion predicate followed
(ADR-0172 §5). What survived was a write-once stamp with one writer
(`markThreadRead`), three stamping surfaces (the candidate web chat loader,
the meet decision detail, MCP `get_conversation`), a six-file integration pin
net — and zero production readers. An earlier review deferred the product
decision. The write stayed in place pending a choice between
keeping it as a discipline and dropping it.

Re-measurement on 2026-08-27 settled the three facts the decision turns on.
First, no reader was ever born: the evaluation-reminder engine —
the most concrete "future consumer" candidate — drives entirely off its own
domain state (`reminder_count`, `last_reminded_at`) and never reaches for the
read fact. Second, the maintenance tax is permanent and growing: every new
body-rendering surface must re-derive the no side channel reasoning (stamp or not,
under which employer — the rebuild of the decision screens did it
again), and the six-file pin net re-fixes each answer. Third, the write-once
guarantee had thinned to the SQL predicate alone after the advisory lock
retired — nobody's contract. Pre-launch data posture means zero rows exist:
dropping costs one migration and migrates nothing.

## Decision

Drop the column and its whole apparatus: the `first_read_at` column (plain
`DROP COLUMN` migration, no row migration), the `markThreadRead` writer and
its export, the stamp calls on all three surfaces (with their no side channel
comment blocks), and the six files' worth of stamp pins — deleted together
with the mechanism they pin, never to green a lane.

The adjudication standard is ADR-0195's: a fact class whose contract-level
promise no reader in product code implements is dropped, not renewed. A read
stamp's promise IS being read; with the recall gate gone that promise had no
implementor and none arrived. The candidate's first-read time is behavioral
personal data, and collecting it with no reader means no specifiable purpose
— data minimization argues the same direction as code hygiene.

Rebuilding is deliberately preserved as a doorway, not a residue: ADR-0118's
revisit clause stands — any future read receipt, unread badge, or reminder
suppression feature designs its disclosure semantics and rebuilds the
mechanism fresh through that ADR, rather than inheriting a column whose
accumulated history would span a period with no stated retention purpose.

## Alternatives considered

- **Keep as discipline (the status quo)** — puts a permanent, growing
  stamp-obligation tax on every future body surface to preserve data nobody
  reads; the "observed fact cannot be reconstructed later" argument protects
  zero rows pre-launch. Rejected.
- **Keep the column, stop the writer** — the worst hybrid: accumulation
  stops, so no future history accrues either, yet the column's existence
  cost stays. Rejected.
- **Build a reader now (unread badge etc.)** — product-scope expansion
  outside a fate adjudication; wanting one later is exactly what the
  ADR-0118 revisit clause is for. Rejected.
- **Drop the column but leave the discipline prose** — ADR-0118 and
  domain-conventions would command stamping a column that does not exist,
  misleading every new body-surface implementor (a problem an earlier cleanup
  had already addressed). Rejected.

## Consequences

- New body-rendering surfaces owe no stamp reasoning and no employer-anchor
  choice; the no side channel obligation retires with the choke it fed.
- `thread_participants` is pure membership (identity, role, tenancy) —
  no behavioral timestamps.
- Read receipts, if ever wanted, cost a fresh design through ADR-0118 —
  including the launch-to-decision read history that will not have been
  collected in the meantime; ADR-0129's offline learning labels likewise
  rebuild column-and-trainer together (a pre-launch empty column would have
  contributed nothing).
- MCP `get_conversation` and the web chat/meet loaders become pure reads
  with no write side effect.
