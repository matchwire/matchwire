# Organization

An employer with its profile and people, and the settings and sources its jobs draw on. 

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"organizations" ||--o{ "org_memberships" : ""
"organizations" ||--o{ "talent_pool_members" : ""
"talent_pool_members" }o--|| "talent_pools" : ""
"organizations" ||--o{ "talent_pools" : ""
"organizations" ||--o{ "trusted_issuers" : ""
"organizations" ||--o{ "org_staff_invitations" : ""
"organizations" ||--o| "organization_profiles" : ""
"organizations" ||--o{ "organization_import_sources" : ""
"organizations" ||--o{ "organization_brief_default_versions" : ""
"organizations" ||--o| "organization_brief_defaults" : ""
"organizations" ||--o{ "organization_source_connections" : ""
"organizations" ||--o{ "organization_known_names" : ""
"organizations" {
  first_publication_job_id jobs
}
"org_memberships" {
  organization_id organizations FK
  person_id persons FK
}
"talent_pool_members" {
  organization_id organizations FK
  pool_id talent_pools FK
  person_id persons FK
}
"talent_pools" {
  organization_id organizations FK
  job_id jobs FK
}
"trusted_issuers" {
  organization_id organizations FK
}
"org_staff_invitations" {
  organization_id organizations FK
  invited_by_person_id persons FK
}
"organization_profiles" {
  organization_id organizations FK
}
"organization_import_sources" {
  organization_id organizations FK
  job_id jobs FK
}
"org_signup_requests" {
}
"organization_brief_default_versions" {
  organization_id organizations FK
}
"organization_brief_defaults" {
  organization_id organizations FK
}
"organization_source_connections" {
  organization_id organizations FK
}
"organization_known_names" {
  organization_id organizations FK
}
```

Solid line: foreign key. Dotted line, or a row that names a table without `FK`: a reference the database does not enforce.
[How to read the diagrams](README.md) · [All diagrams](README.md#diagrams)

## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.organizations](public.organizations.md) | 10 | An employer organization — one hiring company in the shared marketplace, not an isolation boundary. | BASE TABLE |
| [public.org_memberships](public.org_memberships.md) | 7 | Org membership (ADR-0091): which persons form the organization's team, and with which role — `admin` / `member` / `evaluator`, the three values of `ORG_MEMBER_ROLES` in `packages/schema/src/org-membership.ts` (ADR-0091, ADR-0181; the Zod enum at the choke points is the only validator, no PG enum type). One membership per person (`UNIQUE(organization_id, person_id)`); role changes are in-place updates, removal is DELETE — mutable relation, deliberately NOT capture (the `subscriptions` reasoning, ADR-0068): the person FK CASCADE sweeps the membership on erasure, and role-change history is an EE audit concern. | BASE TABLE |
| [public.talent_pool_members](public.talent_pool_members.md) | 6 | A person's membership of a pool. `person_id` is a real foreign key with DELETE CASCADE because this is mutable working state, not capture: erasure removes the person from every pool structurally. `source` is the provenance seat (`manual` is the whole vocabulary today — additive-only, validated at the choke points); the organization-leading unique is the idempotency lock — a re-add is a no-op, never a duplicate. | BASE TABLE |
| [public.talent_pools](public.talent_pools.md) | 7 | A named, organization-scoped collection of the organization's candidates. `kind` is derived by the choke points (`talent-pools.ts`): `target` vs `pool` from whether a `job_id` is set, `watchlist` by its own arm — `talentPoolKindSchema` is the contract-side vocabulary (text column, never a PG enum — ADR-0091 posture). The CHECKs make the shape total: a `target` pool is exactly a job-anchored one, and the watchlist never carries an auto-add rule. At most ONE watchlist per organization (a partial unique index) — ★ always has exactly one destination. | BASE TABLE |
| [public.trusted_issuers](public.trusted_issuers.md) | 6 | The organization-scoped issuer trust registry records which external VC issuers this organization trusts, and at which level. MUTABLE organization preference (the `subscriptions` posture, NOT capture), no person data. Deny-by-default: `verifyExternalCredential` promotes a credential ONLY when its issuer is listed here, and never fetches from an unregistered origin. Curated by the organization's `admin` (the role gate inside the two choke functions) on a future organization settings surface — web and its MCP mirror, the same scope for staff and their connected AI — which ships in the same change as the presentation tool for the person's AI, once the product canon names a scene for external credentials. Today neither surface exists: nothing in production registers an issuer or presents a credential, so no row can arrive and the feature is structurally off by design (ADR-0096). Written ONLY through `packages/db/src/trusted-issuers.ts` (upsert/remove, choke-write registered); any future surface, operator script included, goes through those two functions. | BASE TABLE |
| [public.org_staff_invitations](public.org_staff_invitations.md) | 11 | Staff-account invitations are one of the two account-issuance paths (plus `bootstrap-admin`); the other is JIT provisioning through a organization's verified IdP (`staff_auth_sso_providers`). `token_hash` is the sha256 the acceptance lookup matches; `token_sealed` keeps the same token sealed (AES-256-GCM under a key derived from the staff realm's secret, ADR-0245) so an admin can copy the SAME invitation URL for as long as the invitation is valid — NULL when the row was written without a sealer or once accepted. Acceptance resolves the person, grants the membership, and consumes the row. Writes go through the `@matchwire/db` choke points `createStaffInvitation` / `acceptStaffInvitation` — never insert directly. | BASE TABLE |
| [public.organization_profiles](public.organization_profiles.md) | 5 | Canonical company profile storage — intro / facts / links, ONE row per organization (`UNIQUE(organization_id)`), the jsonb contract pattern of `persons.resume` / `jobs.posting`. Written ONLY through `saveCompanyProfile` (`company-profile.ts`, CHOKE_WRITE_PROTECTION per ADR-0101). Mutable business data, deliberately NOT capture — no append-only trigger; no person-referencing columns (erasure posture `no_person_data`, the `organizations` stance). The organization's legal title stays on `organizations` and is never duplicated here. | BASE TABLE |
| [public.organization_import_sources](public.organization_import_sources.md) | 13 | One registered source in the employer import tray: a URL or a PDF, growing a face-specific draft fragment asynchronously. The tray is ORG-OWNED working state — `job_id` is the face discriminator (NULL = company face `/company`, non-NULL = job face `/jobs/:jobId/brief`) and the row deliberately has NO person column (the `organization_profiles` posture: `no_person_data`, never on any erasure or disclosure path). Row lifecycle and failure vocabulary are shared with the candidate tray (`importSourceStatusSchema` / `importSourceErrorCodeSchema`); nothing here reaches `organization_profiles` or `jobs.posting` except through a human's three review operations (there is no automatic confirmation). `ref` is the stored-object key or the URL — never file contents, never a credential; the pasted-text lane keeps that invariant by carrying its body in the dedicated `content` column with an empty `ref` (no storage dependency — paste works on S3-less installs). Written ONLY by the `organization-import-sources.ts` choke point (ADR-0101). | BASE TABLE |
| [public.org_signup_requests](public.org_signup_requests.md) | 10 | Pending self-serve org signups (ADR-0120): the verification-pending ledger the `/org/signup` application writes. DELIBERATELY holds no credential material and no FK — nothing exists yet: the organization, person, membership, and staff account are issued in ONE transaction only when the emailed token is consumed (`completeOrgSignup`). Tokens are handed out once in plaintext and stored sha256-only (the Bearer key posture). Rows are transient pre-account PII — mutable and time-limited, NOT capture: the daily `org:signup_purge` cron DELETEs expired-unconsumed and consumed rows, and the `deletePerson` sweep clears rows addressed to an erased person's email. | BASE TABLE |
| [public.organization_brief_default_versions](public.organization_brief_default_versions.md) | 5 | Full org-defaults snapshots, one row per version, each with the whole org document, so pinned composition and the recheck diff can always resolve exactly what version {n} said. Append-only by write discipline (no `updatedAt`, writes only through `saveOrgBriefDefaults`'s real-change arm) but DELETABLE — the row dies with its organization (FK CASCADE); deliberately NO `forbid_mutation` trigger, so this table is NOT in the capture-partition universe. Erasure posture `no_person_data`. | BASE TABLE |
| [public.organization_brief_defaults](public.organization_brief_defaults.md) | 5 | Organization-wide brief defaults: ONE versioned row document per organization — the company's shared judgment principles every job brief inherits at its CONFIRMED version (`job_briefs.org_defaults_version`). Written ONLY through `saveOrgBriefDefaults` (`org-brief-defaults.ts`, CHOKE_WRITE_PROTECTION per ADR-0101) behind the same ADR-0146 lexicon as the brief itself. Mutable org configuration, deliberately NOT capture — no append-only trigger, no person-referencing columns (erasure posture `no_person_data`, the `organizations` stance). Same disclosure boundary as `job_briefs`: agent-only judgment material, never published, matched, shown to candidates, or projected into chunks. | BASE TABLE |
| [public.organization_source_connections](public.organization_source_connections.md) | 11 | Organization-scoped outbound OAuth connections to external import sources (Google Drive / Notion — ADR-0148). The connection is the ORGANIZATION's asset: one per (organization, provider), replaced on reconnect. It does not record who connected it, and it stays when a staff member leaves. A person's erasure deletes a Google Drive row whose account address is proved to be the person's. Tokens are stored plaintext (outbound tokens must be replayable — ADR-0148 records the posture); every read that reaches a UI goes through the token-free view projection in the one choke module (`organization-source-connections.ts`). `invalid_at` is the worker's refresh-death mark — reconnecting (upsert) clears it. | BASE TABLE |
| [public.organization_known_names](public.organization_known_names.md) | 4 | Only `org-known-names.ts` may change these names. Adding or removing a name must not retroactively change existing refusals. Check declared names during registration and rename. Bind only certain results and keep suggestions separate (ADR-0203). | BASE TABLE |

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
