# Candidate profile

## Description

The person and everything they own about themselves — versioned profile, declared availability, calendar connections, verified claims, and the restricted-schema table that holds protected attributes.  


## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.persons](public.persons.md) | 16 | A human. The single owner of PII (name/email/resume). `subjectToken` is the ONLY handle the append-only capture layer may use — deliberately distinct from `id` so erasing the person destroys the token↔person mapping and capture rows become unlinkable pseudonymous events (see `deletePerson`). | BASE TABLE |
| [public.profile_versions](public.profile_versions.md) | 5 | Full resume snapshots, one row per version. PII-bearing, so it lives under the person: append-only by write discipline (no `updatedAt`) but DELETABLE — erasure follows the person (ON DELETE CASCADE), unlike the capture layer. | BASE TABLE |
| [public.availability_signals](public.availability_signals.md) | 7 | Availability is distinct from interest. `kind` e.g. actively_looking / open_to_move / open_to_side_job / not_looking. | BASE TABLE |
| [public.verification_annotations](public.verification_annotations.md) | 12 | Verification is orthogonal to provenance: 0..n annotations per claim. State transitions append rows rather than mutating prior annotations. `claimPath` points into the profile; the canonical schema owns its grammar. | BASE TABLE |
| [restricted.protected_attributes](restricted.protected_attributes.md) | 6 | The protected-attribute compartment (ADR-0064 boundary only): a dedicated Postgres schema so the isolation is structural — nothing in `public` joins it. Kept as the vessel the legal line needs (product canon §4), values still empty. The only intended WRITER is the person's own consent-backed self-declaration through one future choke function in this package (UI and MCP with the same scope; the person's connected AI is the person's means), each row citing the authorizing `consent_records.id` in `consent_ref`; the coordinator never infers or proxies a value. No row-level READER in `public` exists or ever will — protected attributes enter no matching, ordering, disclosure or summary; the only row readers are the person (view, correct, withdraw — the same choke function) and erasure (ON DELETE CASCADE from `persons`), and a fairness audit reads aggregates only, never a row. NOT append-only because the person may correct or withdraw. Collection is regulation-asymmetric per `kind`: in Japan gender and nationality are ordinary PII, while the APPI Art. 20(2) categories need explicit opt-in consent. | BASE TABLE |
| [public.employments](public.employments.md) | 12 | The durable person↔organization tenure record (ADR-0066 employment contract). MUTABLE current-state like `requisitions`/`candidacies`, deliberately NOT capture (no `forbid_mutation` trigger): the fact-of-record is the `candidacy_transitions` row plus the `match_outcomes` `hired` label; this row is the erasable tenure state. Written ONLY by `transitionCandidacy`'s `converted` step (`source: "converted"`; `imported` is a future unit). `person_id` CASCADEs so the tenure record joins the person-erasure sweep. CHECKs mirror the locked `employmentSchema` refinements; the partial unique makes "one current tenure per person per organization" structural (relaxing to concurrent tenures later is an additive index drop). | BASE TABLE |
| [public.trusted_issuers](public.trusted_issuers.md) | 6 | The organization-scoped issuer trust registry records which external VC issuers this organization trusts, and at which level. MUTABLE organization preference (the `subscriptions` posture, NOT capture), no person data. Deny-by-default: `verifyExternalCredential` promotes a credential ONLY when its issuer is listed here, and never fetches from an unregistered origin. Curated by the organization's `admin` (the role gate inside the two choke functions) on a future organization settings surface — web and its MCP mirror, the same scope for staff and their connected AI — which ships in the same change as the presentation tool for the person's AI, once the product canon names a scene for external credentials. Today neither surface exists: nothing in production registers an issuer or presents a credential, so no row can arrive and the feature is structurally off by design (ADR-0096). Written ONLY through `packages/db/src/trusted-issuers.ts` (upsert/remove, choke-write registered); any future surface, operator script included, goes through those two functions. | BASE TABLE |
| [public.profile_import_sources](public.profile_import_sources.md) | 14 | One registered source in the candidate's import tray: a file or a URL, growing a draft fragment asynchronously. MUTABLE working state owned by the person — the `draft` is read by the candidate alone (never on any disclosure path), review consumption is recorded in `draft.resolved`, and nothing here reaches the canonical document except through the human review's `saveCandidateProfile` writes. `person_id` CASCADEs (the subscriptions posture — erasable, deliberately NOT capture; no append-only trigger). `ref` is the stored-object key or the URL — never file contents and NEVER a credential; the pasted-text lane keeps that invariant by carrying its body in the dedicated `content` column with an empty `ref` (no storage dependency — paste works on S3-less installs). The kind CHECK keeps `'lapras'` so existing rows remain readable and deletable after that integration was removed; no new `'lapras'` rows are written. Written only by the `profile-import-sources.ts` choke point (ADR-0101). | BASE TABLE |
| [public.candidate_private_conditions](public.candidate_private_conditions.md) | 9 | The candidate's PRIVATE conditions, ONE ROW PER CONDITION (legal line: ADR-0093 assumption 8; compile lane: ADR-0167): screening preferences the person writes for their own agent. Each row is classified once at save time into the closed vocabulary (`auto`/`protected`/`unsupported`/ `subjective`/`ambiguous`); an `auto` row carries the compiled deterministic rule, and execution afterwards is deterministic only — no LLM at scan/execute/scout time. Deliberately a separate table OUTSIDE `persons.resume` so it can never ride a company-facing projection — the counterpart never learns the text, its existence, or any rule derived from it. A MUTABLE, ERASABLE preference: `person_id` CASCADEs, at most `PRIVATE_CONDITION_ROWS_MAX` rows per person, written ONLY by the `private-conditions.ts` choke point (ADR-0101). | BASE TABLE |
| [public.condition_compile_residues](public.condition_compile_residues.md) | 7 | Compile residues (ADR-0167): the fragments the save-time classifier could NOT faithfully compile (`kind` = the non-`auto` classification), logged so the promotion pipeline can see which concepts people actually ask for (`concept_tags` frequency). Person-owned raw material — `person_id` CASCADEs; the counterpart never sees it. Append-only via upsert-ignore: `digest` (sha256 hex over the fragment, `assessment-digest` family) dedupes the same fragment per person. Written ONLY by the `private-conditions.ts` choke point (ADR-0101). | BASE TABLE |
| [public.person_calendar_connections](public.person_calendar_connections.md) | 12 | The candidate's own calendar connections (ADR-0169) — a PERSON-scoped outbound OAuth axis, deliberately distinct from the organization-scoped import connections above: a calendar is a personal asset, so rows CASCADE with the person and one person may hold several accounts (personal login + work calendar) under UNIQUE(person, provider, external account). The grant only ever covers free/busy — busy intervals are displayed on the availability grid and never persisted, and nothing here auto-writes `availability_slots`. Tokens are stored plaintext like ADR-0148 (outbound tokens must be replayable); every UI-bound read goes through the token-free view projection in the one choke module (`person-calendar-connections.ts`). `invalid_at` is the refresh-death mark — reconnecting (upsert) clears it. | BASE TABLE |
| [public.drafting_instructions](public.drafting_instructions.md) | 5 | A person's own instruction for how matchwire drafts the note to a company in one MOMENT (`match` = answering a match card, `outreach` = reaching out to a job the person found; ADR-0235 §4, D-087). One row per explicit departure from `DEFAULT_DRAFTING_INSTRUCTIONS` — absence of a row MEANS the default, so a default rewrite reaches everyone who never rewrote it while a person's own text survives it; a save that equals the default deletes the row for the same reason. MUTABLE setting, NOT capture (the `notification_preferences` posture): it dies with its owner (`person_id` ON DELETE CASCADE). The person alone reads it — it is never disclosed to a company and leaves no trace on a company's reads. `moment` and the 1–1000 character `instruction` are gated by Zod at the ONE write choke point `setDraftingInstruction` (`drafting-instructions.ts`, ADR-0101) and by the checks below. | BASE TABLE |

## Relations

```mermaid
erDiagram

"public.profile_versions" }o--|| "public.persons" : ""
"restricted.protected_attributes" }o--|| "public.persons" : ""
"public.employments" }o--|| "public.persons" : ""
"public.profile_import_sources" }o--|| "public.persons" : ""
"public.candidate_private_conditions" }o--|| "public.persons" : ""
"public.condition_compile_residues" }o--|| "public.persons" : ""
"public.person_calendar_connections" }o--|| "public.persons" : ""
"public.drafting_instructions" }o--|| "public.persons" : ""

"public.persons" {
  uuid id
  uuid subject_token
  text name
  text email
  jsonb resume
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text time_zone
  timestamp_with_time_zone onboarded_at
  text locale
  text avatar_ref
  text avatar_display_ref
  integer interview_lead_time_value
  text interview_lead_time_unit
  text phone
  boolean phone_contact_use
}
"public.profile_versions" {
  uuid id
  uuid person_id
  integer version
  jsonb resume
  timestamp_with_time_zone created_at
}
"public.availability_signals" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  text kind
  timestamp_with_time_zone effective_from
}
"public.verification_annotations" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  text claim_path
  text state
  text method
  timestamp_with_time_zone verified_at
  uuid verified_by_token
  text issuer_trust_level
  jsonb evidence_ref
}
"restricted.protected_attributes" {
  uuid id
  uuid person_id
  text kind
  jsonb value
  text consent_ref
  timestamp_with_time_zone collected_at
}
"public.employments" {
  uuid id
  uuid person_id
  uuid organization_id
  uuid candidacy_id
  text title
  text employment_type
  date start_date
  date end_date
  text state
  text source
  text end_reason
  timestamp_with_time_zone created_at
}
"public.trusted_issuers" {
  uuid id
  uuid organization_id
  text issuer_ref
  text display_name
  text trust_level
  timestamp_with_time_zone created_at
}
"public.profile_import_sources" {
  uuid id
  uuid person_id
  text kind
  text ref
  text label
  text status
  text error
  jsonb draft
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text stage
  text thumbnail_ref
  text thumbnail_status
  text content
}
"public.candidate_private_conditions" {
  uuid id
  uuid person_id
  text text
  integer position
  text classification
  boolean enabled
  jsonb rule
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.condition_compile_residues" {
  uuid id
  uuid person_id
  text fragment
  text kind
  jsonb concept_tags
  text digest
  timestamp_with_time_zone created_at
}
"public.person_calendar_connections" {
  uuid id
  uuid person_id
  text provider
  text external_account_id
  text account_email
  text access_token
  text refresh_token
  timestamp_with_time_zone access_token_expires_at
  text scope
  timestamp_with_time_zone invalid_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.drafting_instructions" {
  uuid id
  uuid person_id
  text moment
  text instruction
  timestamp_with_time_zone created_at
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
