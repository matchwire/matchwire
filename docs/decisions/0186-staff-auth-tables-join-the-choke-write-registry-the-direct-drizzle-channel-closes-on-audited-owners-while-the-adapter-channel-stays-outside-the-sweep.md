# 0186 — Staff auth tables join the choke-write registry: the direct drizzle channel closes on audited owners while the adapter channel stays outside the sweep

Status: Accepted (2026-08-21)

## Context

The staff auth realm's `staff_auth_*` tables (ADR-0098) are written through two
channels. The first is better-auth's drizzle adapter: the auth server maps the
whole realm through its schema binding, and every framework flow — sessions,
verifications, SSO/SAML JIT provisioning, OAuth grants — writes through that
adapter dynamically. The ADR-0101 regex sweep is structurally blind to this
channel: it detects only the literal `.insert/.update/.delete(<table symbol>)`
form, and the adapter never spells it. The second channel is ordinary direct
drizzle writes, which the sweep CAN police. A writer census found that channel
real and growing: org bootstrap mints the staff user and its credential
account, member removal deletes the user row, the password choke releases the
must-change flag, and member revocation deletes the member's MCP OAuth grants —
while the remaining tables of the realm had no direct writer at all. Left
unregistered, any module could grow a new direct write to any of the ten tables
without review.

## Decision

Register the whole staff auth realm in `CHOKE_WRITE_PROTECTION`, closing the
direct drizzle channel to the audited owner set. Four postures make up the
decision:

- **Registration constrains only the direct channel.** better-auth's adapter
  channel is invisible to the sweep either way, so registering the tables does
  not compete with adapter management — it closes the one channel the gate can
  see, instead of leaving it open because the other channel is unpoliceable.
- **Tables with no direct writer register with an empty owner list** (the
  `scout_recalls` posture). An empty list is a measured zero-writer claim, not
  a gap: it makes ANY future direct write a sweep failure, forcing the writer
  to be argued in review. Adapter-managed writes continue unaffected.
- **An owner outside `packages/db` is acceptable.** The registry's owner set
  had been `packages/db/src/*` throughout, but that uniformity was emergent,
  not required by ADR-0101: the registry is a ledger of where audited writers
  actually live, not a rule about where writes must live. Relocating a web-tier
  write into `packages/db` to preserve uniformity would buy indirection without
  adding enforcement, so the password choke's web-side module is registered at
  its real address.
- **The candidate auth realm stays unregistered.** Registration is preceded by
  a writer census, and only the staff realm's census has been taken. The
  posture decided here — registration closes the direct channel and does not
  conflict with adapter management — is the precedent for that realm, but
  applying it is a separate decision behind its own census.

A schema↔registry identity pin accompanies the registration: the set of
`staff_auth_*` tables in the schema must equal the set of registered
`staff_auth_*` keys, so a new table in the realm cannot be born unregistered —
its registration (or argued exclusion) is forced at the PR gate.

## Alternatives considered

- ADR-only ("adapter-managed, out of scope") — records the two-channel
  distinction but leaves the direct channel open while its writer set is
  demonstrably growing. Rejected.
- Register only the tables that have direct writers — empty-owner entries are
  nearly free, and omitting the rest leaves future direct writes to six tables
  unpoliced. Rejected.
- Relocate the web-tier write into `packages/db` to keep owner uniformity —
  cost (forced indirection) without enforcement gain. Rejected; uniformity is
  not a registry invariant.

## Consequences

- A new direct drizzle write to any `staff_auth_*` table outside the audited
  owners fails the PR gate and must be argued in review.
- The adapter channel remains unpoliced by the sweep — deliberately: its
  integrity rests on better-auth's own flows and the realm's integration
  suites, as ADR-0101 already records for dynamic writes.
- The registry now contains a non-`packages/db` owner; future registrations
  may record writers at their real addresses instead of relocating them.
- The candidate auth realm's registration remains open until its writer census
  is taken.
- The operator CLIs no longer lean on the `packages/db/src/scripts/` sweep
  exclusion for staff credentials: `bootstrap-admin` and
  `seed-acceptance` mint the staff user + credential account through
  `org.ts`'s `mintStaffCredentialAccount` compose verb — the
  `import-occupations` posture — and a lightweight static pin keeps direct
  `staff_auth_*` inserts out of those two scripts without widening the
  sweep's scope. The one exception is seed-acceptance's single display-name
  UPDATE (no rename verb exists; documented in place).
