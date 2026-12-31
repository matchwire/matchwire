# 0091 — Org membership is a flat additive role vocabulary

Status: Accepted (2026-07-04, revised 2026-07-20; 2026-07-26 boundary
wording follows the Gate 1 ruling — organization-IdP login is
protocol-neutral core; 2026-08-16 the EE fine-grained-RBAC
and SCIM-group amendments are cancelled by ADR-0181 — the vocabulary and
every core rule below are unchanged)

## Context

The organization needs an explicit team relation so candidates and hiring staff do
not derive authority merely from sharing `persons` storage. Membership in
`org_memberships` and the administrator checks on organization settings
define the team boundary. The lasting choice is the role
vocabulary because every staff surface, the two authentication realms
(ADR-0098), and the EE RBAC boundary build on it.

The core/EE boundary is already locked
(the edition boundary, ADR-0037): basic team
management is AGPL core; SSO enforcement, SCIM, and audit logging are
commercial EE — organization-IdP login itself (OIDC and SAML alike) is
core (ADR-0098). Fine-grained/custom RBAC and member groups were built on
that seam and later retired whole (ADR-0181):
organization permissions are the three roles below plus the per-job
assignee axis (ADR-0149).

## Decision

- **The role vocabulary is `ORG_MEMBER_ROLES = ["admin", "member", "evaluator"]`**
  (`@matchwire/schema`), with additive-only growth — the capture-format
  posture (untyped `text` column, Zod enum as the only gate; ADR-0064).
  `admin` manages the organization (profile, members); `member` belongs to
  the team; `evaluator` is the limited-permission evaluation
  seat: `requireFullStaff` route-level gating keeps it on the
  evaluation-request surface (+ own security page). The DB stores the
  role as `text`; `orgMemberRoleSchema` at the choke points is the only
  validator (no PG enum type, so a new value never needs a migration). The
  open core never grows a rich model — that is EE's seam.
- **Membership is a mutable, erasable RELATION, not capture**: one
  `org_memberships` row per `UNIQUE(organization_id, person_id)`, role changes
  update in place, removal is DELETE, and the `persons` FK CASCADE sweeps
  the membership on erasure (the `subscriptions` reasoning, ADR-0068).
  Role-change history/audit is an EE concern.
- **Membership writes have one owning module plus one audited invitation
  acceptance path.** Direct management goes through `addOrgMember`,
  `changeOrgMemberRole`, and `removeOrgMember`; staff-invitation acceptance
  may only add the invited membership with `onConflictDoNothing` and never
  changes roles or bypasses the last-admin invariant. Both owners are listed
  in `CHOKE_WRITE_PROTECTION` (ADR-0101).
- **A connected AI inherits the staff member's permissions.** Its OAuth
  tier and connection settings limit the actions it can take. The
  administrator sets the member's role. The member's AI can run a job's
  selections only while that job is published (ADR-0083).
- **Last-admin protection is structural**: demoting or removing the
  organization's sole admin refuses (`LastAdminError`), checked `FOR UPDATE`
  inside the write transaction so concurrent demotes serialize. No UI or
  choke-point write path can take an organization from admin to adminless (only
  the operator CLI can seed member-only organizations, and the 403 guidance
  keys off the admin set, so the bootstrap fix is always named).
- **Bootstrap is explicit**: the first admin is seeded by
  `pnpm --filter @matchwire/db grant-member`;
  the product path never auto-creates privilege. Subsequent staff join through
  the invite-only company realm (ADR-0098), whose acceptance path adds the
  invited membership.

## Alternatives considered

- **Hierarchical roles (`owner`/`admin`/`member`) or a `recruiter` role** —
  more hierarchy and vocabulary than the product consumes; additive enum
  growth can introduce another flat role without a database migration.
- **A `role` column on `persons`** — conflates candidates with staff and
  makes membership non-relational (no join semantics, awkward removal).
  Rejected.
- **First-sign-in auto-admin bootstrap** — silent privilege by race;
  the original gate required an explicit seed and ruled out automatic creation.
  Rejected in favor of the explicit script.
- **Direct staff sign-up or first-sign-in membership creation** — bypasses
  the invite-only company realm and grants authority by race. Rejected in
  favor of explicit invitations and acceptance.

## Consequences

- Every company surface role-gates through ONE lookup (`getOrgMembership`):
  organization administration uses `requireOrgAdmin`, ordinary staff product
  surfaces use `requireFullStaff` (the evaluator subtraction), and the
  `evaluator` seat is confined to its evaluation-request, home, and
  own-security surfaces. The decision reads answer that seat in the same
  terms, whoever calls them: an open evaluation request addressed to it and
  no other decision, and none of the decided log, which names candidates and
  colleagues' decisions. The MCP surface asks the same lookup about the
  person an employer credential is bound to, on every call: the `evaluator`
  seat reaches the evaluation-request tools — the request's own and the two
  on one of its candidates — and nothing else, and a person with no
  membership row reaches no tool (ADR-0105).
- New role values are additive (schema enum + choke-point handling), never
  a migration; anything richer than a flat role set must not be smuggled
  into core — and after ADR-0181, an organization-wide rich model is not
  an EE seam either: a future fine-grained demand re-enters through the
  per-job assignee axis (ADR-0149).
- The two real-auth realms (ADR-0098) authenticate people; this membership
  seam authorizes company surfaces without moving identity or credentials
  into the organization model. Core organization-IdP SSO JIT provisioning
  (OIDC and SAML) grants `member` through this seam's choke point, and EE
  SSO enforcement/SCIM layers on the same seam. SCIM provisioning
  never joined the membership writer set: its create/deactivate verbs
  COMPOSE the existing audited writers (`provisionStaffSsoIdentity` /
  `removeOrgMember`), so the LastAdmin and non-demotion invariants hold for
  IdP-driven writes by construction.
