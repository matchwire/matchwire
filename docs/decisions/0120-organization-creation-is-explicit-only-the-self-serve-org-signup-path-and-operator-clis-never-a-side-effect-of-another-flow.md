# 0120 — Organization creation is explicit-only — the self-serve org signup path and operator CLIs, never a side effect of another flow

Status: Accepted (2026-07-25) — decided at Gate 1; the
signup path shipped on 2026-07-26. The creation routes in code
are now exactly the two this decision names: the self-serve signup
completion (`completeOrgSignup` → the `createOrganization` choke in
`packages/db/src/org.ts`) and the operator CLIs.

## Context

The 2026-07-03 gate ruling "the product path never auto-creates a tenant"
confined `organizations` creation to operator scripts
(seed, `bootstrap-admin`). Its grounds were the sole-tenant operating model:
candidate sign-up resolved "the" single organization, an accidentally created
second row was an integrity hazard, and workspace isolation (RLS dual-mode)
was not enforced. ADR-0070's single-shared-marketplace ruling removed that
model wholesale — `organizations` is the employer entity, not an isolation
boundary, and candidates are one service-global pool — so the old ruling's
grounds are gone. What remained was its side effect: no product path exists
for an employer to join at all, so every participating company costs operator
work (per-company seeding plus invitations under ADR-0098's issuance
semantics), capping employer acquisition at operator throughput.

## Decision

`organizations` rows are created through exactly two kinds of routes:

- **The explicit self-serve org signup path** — a dedicated public flow whose
  sole purpose is founding an organization (`/org/signup`). Mandatory email
  verification precedes any persistence of the organization; on verification
  the organization, its founder's person anchor, the `admin` membership
  (ADR-0091), and the staff account are issued in one transaction through a
  `createOrganization` choke verb inside the table's ADR-0101-registered
  owner module. The path is deployment-opt-in (`MW_ORG_SELF_SIGNUP`, default
  off, and structurally absent without SMTP); self-host bootstrap stays
  `bootstrap-admin`.
- **Operator CLIs and harnesses** — seed and `bootstrap-admin` scripts for
  dev/e2e/self-host bootstrap, outside the product surface (test harnesses
  seeding organizations directly stay legitimate for the same reason).

No other product flow — candidate sign-up, imports, MCP tools, invitation
acceptance — may create an organization as a side effect. Explicit founding
intent plus a verified email replaces the old blanket prohibition; this
decision supersedes the 2026-07-03 ruling.

## Alternatives considered

- **Keep the 2026-07-03 prohibition (CLI-only creation)** — its motivating
  hazards left with the isolation machinery (ADR-0070); keeping it pins
  employer acquisition to manual operations indefinitely.
- **Create on demand as a side effect** (a first staff sign-in or an import
  auto-vivifies an organization) — side-effect creation is exactly the
  accident class the old ruling guarded against; it stays banned.
- **Moderated signup (an operator approves each organization)** — reintroduces
  the manual bottleneck as the default; the abuse posture rests on
  verification, rate limiting, and the disclosure gate instead, and a
  moderation tier can layer on later without revisiting this decision.

## Consequences

- An employer can join without asking an operator to seed the company.
  [completeOrgSignup](../../packages/db/src/org-signup.ts) verifies the
  request before it calls [createOrganization](../../packages/db/src/org.ts).
  Candidate registration and staff sign-in must work without assuming
  that the installation has exactly one organization.
- ADR-0098's staff-issuance semantics gain the organization-founder
  self-serve path (revised in place alongside this decision).
- The env gate keeps the public surface a per-deployment choice: hosted
  operation enables it; a self-host that never sets it keeps
  bootstrap-admin-only behavior.
- An open registration surface makes spam and fake organizations a product
  concern; the floor is mandatory email verification, rate limiting, and
  consent/disclosure gating of all candidate visibility, with moderation
  knobs as follow-on work.
- Zero organizations is a NORMAL state, not a pre-bootstrap transient
  : candidate sign-up used to refuse it, which read as "an
  organization must be inferred from somewhere" — the opposite of this
  decision. A candidate belongs to no organization (ADR-0070), so an install
  with no employers is a market with no jobs in it, and the invariant this
  ADR states — that sign-up creates no `organizations` row — is now the
  assertion the bootstrap e2e makes.
