# 0080 — The credential's OAuth tier governs writes. Authorization and the audit trail provide oversight

Status: Accepted (2026-07-03, revised 2026-07-20, 2026-12-28)

## Context

A candidate can ask their AI to express interest, answer a proposal or
choose an interview slot. A staff member can ask their AI to publish a job
or propose it to a candidate. Both parties can send messages in the chat.
Each person needs control over what their AI can do and a record of who
acted. The web app and MCP must enforce the same permissions.

## Decision

**The registry checks the credential before it runs the tool.** The person
chooses an OAuth tier when they connect their AI. The tiers are read, act
as the person, and revoke and delete. The registry allows a write within
the tier and connection settings or immediately returns a typed refusal
(ADR-0073).

- **The person controls authorization.** The OAuth screen appears when a person first
  connects a client. In connection settings the person can see each
  client and revoke its access. Revocation invalidates its tokens in the
  same transaction (ADR-0175 R4).
- **Decisions belong to the parties.** A candidate can answer a proposal,
  an interview invitation or a proposed agreement. Company staff can
  confirm an interview and record its evaluation. A connected AI can do
  the same within its user's permissions (ADR-0108).
- **Every agent write is attributed in the audit stream.** The write's
  capture row records its origin (screen or MCP) and, over MCP, the
  credential it rode — the person-bound token and its client, or the
  lane-B key — so “whose authority allowed the action” is always readable without a
  separate ledger. That attribution lives in the domain's own capture row,
  append-only (ADR-0064/0066) and written by the one seat its owning module
  holds under `CHOKE_WRITE_PROTECTION` (ADR-0101); erasure is token
  unlinkability (ADR-0064), never row deletion.
- **Migration 0292 removes two unused tables.** On 2026-12-26 the
  maintainer decided to drop both tables and end their six-month retention
  rule immediately. Nobody counted the rows in production before that
  decision. The migration stops if either table records activity on or
  after 2026-12-26 at 00:00 UTC. If it proceeds, even records younger than
  six months are lost. Only a backup can restore them. The retention rule
  for the remaining capture tables is unchanged.
- **A refusal protects private data.** The registry returns `forbidden`
  when the credential lacks the required tier. A write to something the
  caller cannot see returns the same message as the corresponding read.
  The message can suggest a higher tier or a new key with the required
  scope without revealing whether the target exists.

## Alternatives considered

A durable workflow engine would add a dependency for an operation that
already fits in the handler's transaction. ADR-0049 reserves DBOS for
work that must survive across steps.

## Consequences

- Agents learn their reach from the tool list and the tier they were
  granted, not from parsing refusal wording; a `forbidden` envelope is the
  whole story of that reach. A `refused` one names a fact of the product
  instead, such as a job that is not published (ADR-0083).
- Revoking a connection is the person's one kill switch; a re-authorization
  starts from a fresh screen.
- A capture table in use refuses UPDATE and DELETE by trigger, and only its
  registered owners write it; a future capture table copies this
  pattern.
