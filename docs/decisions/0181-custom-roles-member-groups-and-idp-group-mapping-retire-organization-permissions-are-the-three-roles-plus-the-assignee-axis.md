# 0181 — Custom roles, member groups, and IdP group mapping retire; organization permissions are the three roles plus the assignee axis

Status: Accepted (2026-08-16)

## Context

The commercial edition added fine-grained role-based access control on top of the three-value
role vocabulary (ADR-0091): named custom roles carrying permission-key sets,
member groups attaching those roles, and a SCIM Groups face that let an IdP
drive group membership. By design the layer could only SUBTRACT below the
core gates, never touch admins, and never widen anything.

Living with it exposed how little that subtraction could do. Confidentiality
of sensitive jobs — the one real demand behind fine-grained access — is
carried by the per-job assignee axis (ADR-0149), which itself adjudicated
that EE permission keys CANNOT hide a confidential job: an unassigned member
holds every key by the allow-by-default posture. Because admins are
untouchable and unassigned members are unrestricted, a custom role could
only ever fine-tune what plain members see — presentation trimming, not
access control — while costing a parallel permission vocabulary, a
surface→key registry, six tables, a second SCIM resource, and an "(EE)"
label leaking into the staff UI.

## Decision

Retire custom roles, member groups, and IdP group mapping — the tables,
the choke module, the permission-key vocabulary, the keyed web gate, the
`/org/roles` surface, the SCIM Groups face, and the edition slot that
evaluated them. Organization permissions are exactly:

- the three-value membership role — `admin` / `member` / `evaluator`
  (ADR-0091 keeps administrator checks and limits full staff access to administrators and members), and
- the per-job assignee axis (ADR-0149) for confidentiality.

SCIM **Users** provisioning stays whole: the EE web bundle's `/scim/v2/Users`
route, the EE journal's `org_scim_users` mirror (cascading on both
`organizations` and `persons` — the IdP's view of a seat) and immediate
revocation are untouched; `/scim/v2/Groups` returns to being an unknown
resource of that route, and a community build has no `/scim/v2/*` route at
all. The EE seam
mechanism (ADR-0037) is untouched — this removes one slot, not the seam.
Pre-launch standing adjudication applies to the data: the six tables drop
with no migration path.

Should a real fine-grained demand materialize later, it is expected to be
about individual jobs rather than organization-wide roles — design it as an
extension of the per-job axis (ADR-0149), not as a revival of an
organization-wide key vocabulary.

## Alternatives considered

- **Keep the layer as shipped** — rejected: it cannot serve the one genuine
  confidentiality demand (ADR-0149 adjudicated that), and its maintenance
  surface (vocabulary, registry sweeps, SCIM Groups, six tables) is priced
  against a capability limited to trimming member-facing menus.
- **Keep the vocabulary but drop the UI** — rejected: a permission-key enum
  with no evaluator is a dead contract; every gate carrying a key would
  assert something the system no longer decides.
- **Narrow instead to admin-only recipients/surfaces** — rejected: the
  community edition always passed every member; narrowing on retirement
  would change community behavior as a side effect of removing an EE layer.

## Consequences

- One full-staff gate: route surfaces gate with `requireFullStaff` or
  `requireOrgAdmin`; the surface→gate registry sweep pins each module's
  exported loader and action to its posture, so neither a keyless surface
  nor a keyless entrance of a gated surface can merge silently.
- IdP onboarding docs shrink to Users provisioning; Okta/Entra group push
  is refused at the wire (404) instead of half-supported.
- Organizations lose member-facing menu trimming; if that resurfaces as a
  real need it re-enters through the per-job axis (see Decision).
- ADR-0091 remains the role/capability canon; its RBAC and
  group-sync amendments are cancelled in place.
