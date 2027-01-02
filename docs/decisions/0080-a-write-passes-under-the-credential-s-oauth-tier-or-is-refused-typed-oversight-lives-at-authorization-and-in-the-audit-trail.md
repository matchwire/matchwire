# 0080 — Each write requires the right scope and records who acted

Status: Accepted (2026-07-03, revised 2026-07-20, 2026-12-28)

## Context

A candidate can ask their AI to express interest, answer a proposal or
choose an interview slot. A staff member can ask their AI to publish a job
or propose it to a candidate. Both parties can send messages in the chat.
Each person needs control over what their AI can do and a record of who
acted. The web app and MCP must enforce the same permissions.

## Decision

**The registry checks each tool's category and operation.** A candidate's
AI needs `application:write` to answer an interview invitation, cancel a
confirmed interview before it starts or withdraw from selection. Withdrawing
a document share needs `material:write`. On the staff side, cancelling an
interview needs `pipeline:write`, while deleting a job condition needs
`posting:write`. Each operation still checks access to the record and
any time limits. There is no separate permission for deleting or undoing
something, and matchwire asks for no additional confirmation per action
or counterparty.

- **The person controls authorization.** For an OAuth request that includes
  eligible reads and writes, the person can keep the requested access or
  grant only the reads and eligible identity and renewal scopes (ADR-0073).
  A narrower approval leaves existing tokens valid. To end earlier access,
  revoke the connection in **Settings → AI agents** before reconnecting.
  Revocation invalidates its tokens in the same transaction (ADR-0175 R4).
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
- **A refusal protects private data.** A missing scope produces
  `forbidden` with reason `insufficient_scope` in the registry.
  On HTTP the host can catch it first and return a `403` challenge
  (ADR-0073). A client can ask for authorization again. Neither the
  challenge nor a refusal changes the grant. A write to a record the
  caller cannot see returns the same message as the corresponding read.

## Alternatives considered

A durable workflow engine would add a dependency for an operation that
already fits in the handler's transaction. ADR-0049 reserves DBOS for
work that must survive across steps.

## Consequences

- A listed tool can still require a scope the client lacks. Even with
  that scope, a call can return `refused` for a domain rule such as
  the requirement for a published job (ADR-0083).
- A capture table in use refuses UPDATE and DELETE by trigger, and only its
  registered owners write it; a future capture table copies this
  pattern.
