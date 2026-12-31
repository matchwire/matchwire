# 0183 — Organization field settings retire whole, and the v1 MCP contract drops their two required ride-along fields under the pre-launch data posture

Status: Accepted (2026-08-18)

## Context

ADR-0121 built per-organization field-projection settings: one deviation-only
document per organization (`organization_field_settings`) controlling which
optional canonical fields its forms hide and which they additionally require,
expanded by `resolveFieldPolicy` and consumed by the job editor, the publish
gate's `required` overlay, the apply-time profile-section gate, and the
employer-context hidden-section projection on candidate reads.

Living with it showed the mechanism answered the wrong question at both ends.
On the organization side, what companies actually wanted per job — "what do we
want to say about this posting" — shipped as the organization brief defaults
plus per-job deviation (`organization_brief_defaults`), a different
model that does not reshape forms. The form-level settings that remained were
instance-operator concerns (which fields exist on this deployment) mistaken
for per-organization ones. On the candidate side the mechanism was
structurally at odds with the profile being the person's own and
service-global (ADR-0070): the write-side enforcement was already carved out
(the hidden-section write gate had already been removed), leaving a read projection
and an apply-time requirement whose value never materialized — and the
projection made the same person read differently through different employers'
eyes, a disclosure-adjacent behavior with no disclosure rationale.

On 2026-08-16 the maintainer decided to retire the entire mechanism.

What made the removal non-trivial is its MCP contract surface. Two v1
contract fields existed only to carry this mechanism, both REQUIRED in their
output schemas: `get_candidate_profile.sectionPolicy` (nullable but required) and `publishReadiness.organizationItems` on the four job-posting
tools that return readiness (`create/get/update/list_job_postings`;
`publish_job_posting` mentioned it in prose only). The contracts README says
removing a field is a breaking change, not allowed within v1 — and requires
any such diff to declare itself as a breaking change in the PR body.

## Decision

1. **The mechanism retires whole.** The `/org/fields` surface, the
   `organization_field_settings` table (dropped by forward migration under
   the pre-launch standing adjudication — no rows migrated),
   the `@matchwire/schema` module (`organizationFieldSettingsSchema`,
   `resolveFieldPolicy`, the configurable-key vocabularies, the deviation
   projections), the `@matchwire/db` choke, the publish-gate `required`
   overlay, the apply-time `profile_sections_required` refusal and its
   locale vocabulary, and the employer-context hidden-section projection are
   all removed. Employer-context candidate reads return the same whole
   document as every other reader; the publish gate is the statutory floor
   alone; the job editor renders every field group unconditionally with
   canonical-contract requiredness only.

2. **The two required contract fields are removed inside v1, with an
   explicit breaking-change declaration in the PR body** — the path the
   contracts README itself prescribes for a breaking diff. Removed exactly:
   `sectionPolicy` on `get_candidate_profile` (both faces of its union), and
   `publishReadiness.organizationItems` on `create_job_posting`,
   `get_job_posting`, `update_job_posting`, and `list_job_postings`, plus
   the prose mention on `publish_job_posting` and the
   `organization-field-settings.v1.schema.json` document contract. The
   ground is the standing pre-launch data policy: no external client and no external credential exists, so
   the "existing readers" a v1 field-removal ban protects are not yet real,
   and the alternative — a dead required field describing a retired
   mechanism forever inside v1 — would make the contract lie permanently
   once additive-only discipline resumes.

3. **This ruling does not lean on ADR-0172's licence.** That licence was a
   one-time permission to break three self-declared additive-only
   VOCABULARIES across four families (notification kinds, API scope members,
   MCP tool names, persisted enum members/prefixes) and is explicitly not
   precedent for a second break. Contract field removal is none of those
   four families; it is adjudicated here independently, on the same
   pre-launch ground, and inherits the same boundary: **after launch,
   contract-field removal returns to expand-contract** (a major version, or
   parallel change), and this ADR is not precedent for removing a field
   with real external readers.

4. **Future field-level configurability, if ever needed, is instance-level**
   — `MW_*` environment variables in the ADR-0123 shape, owned by the
   self-host operator — not a per-organization document. That is a new
   decision for whoever needs it; nothing is pre-built.

ADR-0121 is superseded by this decision. Its Status line points here, and
since 2026-12-13 its body is the short record of the retired
mechanism.

## Alternatives considered

- **Keep the fields, return empty values forever** (`sectionPolicy` always
  the empty deviation lists / null, `organizationItems` always `[]`) — the
  contract stays unbroken, but once additive-only discipline resumes the
  dead required fields become unremovable inside v1: the public contract
  would permanently describe a mechanism that does not exist. Cheap removal
  exists only now, pre-launch. Rejected.
- **Cut a major (v2 contracts)** — MCP's wire has no per-tool version
  negotiation, so `.v2.json` files are a repository-internal ritual: an
  external client sees the same tool names change schema either way. With
  zero clients this buys only parallel-change upkeep — the same reasoning
  by which ADR-0172 rejected alias periods. Rejected.
- **Stretch ADR-0172's licence to cover the removal** — that ADR bounds
  itself to four families and forbids being precedent for a second break;
  contract fields are not among them. Rejected in favor of an independent
  ruling (this one) on the shared pre-launch ground.
- **Record the retirement by editing ADR-0121 in place** — the in-place rule
  covers drift in a living decision; retirement plus a contract-breaking
  ruling is a NEW decision, and burying it in an old ADR's edit history
  makes it undiscoverable. The pointer-plus-new-ADR shape follows the
  ADR-0135/ADR-0172 retirement precedents. Rejected.

## Consequences

- Anything an organization "hid" becomes visible on its forms and reads;
  anything it "required" stops binding applications and publishing. No
  production organization had saved settings (pre-launch), so no live
  behavior changes.
- The MCP tool surface shrinks by two ride-along fields; agents read
  `publishReadiness` as the statutory shape and plan profile writes without
  a per-organization advisory.
- `specs/archive/` prose, `CHANGELOG.md`, frozen drizzle
  migrations/snapshots (0085–0135), and ADR-0121's short record keep the retired
  vocabulary as history; a retired-vocabulary sweep pins the live tree
  clean.
