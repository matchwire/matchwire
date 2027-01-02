# Candidate

What a person keeps about themselves, and what they consented to, disclosed and delegated. 

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"profile_versions" }o--|| "persons" : ""
"restricted.protected_attributes" }o--|| "persons" : ""
"availability_slots" }o--|| "persons" : ""
"candidate_standing_delegations" }o--|| "persons" : ""
"profile_import_sources" }o--|| "persons" : ""
"candidate_private_conditions" }o--|| "persons" : ""
"condition_compile_residues" }o--|| "persons" : ""
"person_calendar_connections" }o--|| "persons" : ""
"drafting_instructions" }o--|| "persons" : ""
"reply_assist_consents" }o--|| "persons" : ""
"availability_signals" }o..o| "persons" : ""
"verification_annotations" }o..o| "persons" : ""
"verification_annotations" }o..o| "persons" : ""
"restricted.protected_attributes" }o..o| "consent_records" : ""
"consent_records" }o..o| "persons" : ""
"disclosure_events" }o..o| "persons" : ""
"disclosure_events" }o..o| "profile_import_sources" : ""
"material_consent_records" }o..o| "persons" : ""
"material_consent_records" }o..o| "profile_import_sources" : ""
"legal_acceptances" }o..o| "persons" : ""
"disclosure_policy_records" }o..o| "persons" : ""
"contact_share_records" }o..o| "persons" : ""
"persons" {
}
"profile_versions" {
  person_id persons FK
}
"availability_signals" {
  person_token persons
}
"verification_annotations" {
  person_token persons
  verified_by_token persons
}
"restricted.protected_attributes" {
  person_id persons FK
  consent_ref consent_records
}
"consent_records" {
  person_token persons
  grantee_organization_id organizations FK
}
"disclosure_events" {
  person_token persons
  grantee_organization_id organizations FK
  material_id profile_import_sources
}
"availability_slots" {
  person_id persons FK
}
"candidate_standing_delegations" {
  person_id persons FK
}
"profile_import_sources" {
  person_id persons FK
}
"material_consent_records" {
  person_token persons
  material_id profile_import_sources
  grantee_organization_id organizations FK
}
"candidate_private_conditions" {
  person_id persons FK
}
"condition_compile_residues" {
  person_id persons FK
}
"person_calendar_connections" {
  person_id persons FK
}
"legal_acceptances" {
  person_token persons
}
"disclosure_policy_records" {
  person_token persons
}
"contact_share_records" {
  person_token persons
  grantee_organization_id organizations FK
}
"drafting_instructions" {
  person_id persons FK
}
"reply_assist_consents" {
  person_id persons FK
}
```

Solid line: foreign key. Dotted line, or a row that names a table without `FK`: a reference the database does not enforce.
[How to read the diagrams](README.md) · [All diagrams](README.md#diagrams)

## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.persons](public.persons.md) | 16 | A human. The single owner of PII (name/email/resume). `subjectToken` is the ONLY handle the append-only capture layer may use — deliberately distinct from `id` so erasing the person destroys the token↔person mapping and capture rows become unlinkable pseudonymous events (see `deletePerson`). | BASE TABLE |
| [public.profile_versions](public.profile_versions.md) | 5 | Full resume snapshots, one row per version. PII-bearing, so it lives under the person: append-only by write discipline (no `updatedAt`) but DELETABLE — erasure follows the person (ON DELETE CASCADE), unlike the capture layer. | BASE TABLE |
| [public.availability_signals](public.availability_signals.md) | 7 | Availability is distinct from interest. `kind` e.g. actively_looking / open_to_move / open_to_side_job / not_looking. | BASE TABLE |
| [public.verification_annotations](public.verification_annotations.md) | 12 | Verification is orthogonal to provenance: 0..n annotations per claim. State transitions append rows rather than mutating prior annotations. `claimPath` points into the profile; the canonical schema owns its grammar. | BASE TABLE |
| [restricted.protected_attributes](restricted.protected_attributes.md) | 6 | The protected-attribute compartment (ADR-0064 boundary only): a dedicated Postgres schema so the isolation is structural — nothing in `public` joins it. Kept as the vessel the legal line needs (product canon §4), values still empty. The only intended WRITER is the person's own consent-backed self-declaration through one future choke function in this package (UI and MCP with the same scope; the person's connected AI is the person's means), each row citing the authorizing `consent_records.id` in `consent_ref`; the coordinator never infers or proxies a value. No row-level READER in `public` exists or ever will — protected attributes enter no matching, ordering, disclosure or summary; the only row readers are the person (view, correct, withdraw — the same choke function) and erasure (ON DELETE CASCADE from `persons`), and a fairness audit reads aggregates only, never a row. NOT append-only because the person may correct or withdraw. Collection is regulation-asymmetric per `kind`: in Japan gender and nationality are ordinary PII, while the APPI Art. 20(2) categories need explicit opt-in consent. | BASE TABLE |
| [public.consent_records](public.consent_records.md) | 10 | Append-only consent event stream (never a mutable flag): a grant or a withdrawal per `(person_token, grantee_organization_id)`; the current state is the pure fold `resolveConsentState` (GDPR Art. 7 demonstrable consent). `level` is required-iff-`granted` at the Zod boundary; the column stays loose. No FK to `persons` (erasure unlinkability, ADR-0064 posture). | BASE TABLE |
| [public.disclosure_events](public.disclosure_events.md) | 8 | Append-only record of every disclosure of one of the person's materials to a specific organization across the organization boundary (`material_id` + `material_action`: opened / viewed / downloaded — ADR-0159). This is not an impression: impressions capture per-item ranking exposure for learning; this captures a boundary crossing for the person's own accountability trail ("which company opened what, when"). Whole-profile crossings are gated by `canDisclose` over `consent_records` and write no row here — the consent stream is their record; same-organization reads are not logged. The grantee is the only party recorded: no accessor identity, no level/basis columns (every row is a `full`-level consent-based disclosure by construction). | BASE TABLE |
| [public.availability_slots](public.availability_slots.md) | 6 | The candidate's available times use real date-time availability slots. Organization-wide (one list per person, shared across every job/company), person-OWNED and erasable — deliberately NOT capture (no `forbid_mutation` trigger; rows are only ever added and hard-DELETEd, so no `updated_at`). Contents are NEVER disclosed to the counterpart: they are only the candidate side's response and filtering material. Written by the `availability-slots.ts` choke point (ADR-0101); `person_id` CASCADEs so the slots join the person-erasure sweep. The weekday×time recurring-pattern design is abolished — every row is a real instant interval. | BASE TABLE |
| [public.candidate_standing_delegations](public.candidate_standing_delegations.md) | 4 | A candidate can delegate slot answers to the coordinator. Keep one setting per person and verb. A connected agent acts through its own authorization (ADR-0109). | BASE TABLE |
| [public.profile_import_sources](public.profile_import_sources.md) | 14 | One registered source in the candidate's import tray: a file or a URL, growing a draft fragment asynchronously. MUTABLE working state owned by the person — the `draft` is read by the candidate alone (never on any disclosure path), review consumption is recorded in `draft.resolved`, and nothing here reaches the canonical document except through the human review's `saveCandidateProfile` writes. `person_id` CASCADEs (the subscriptions posture — erasable, deliberately NOT capture; no append-only trigger). `ref` is the stored-object key or the URL — never file contents and NEVER a credential; the pasted-text lane keeps that invariant by carrying its body in the dedicated `content` column with an empty `ref` (no storage dependency — paste works on S3-less installs). The kind CHECK keeps `'lapras'` so existing rows remain readable and deletable after that integration was removed; no new `'lapras'` rows are written. Written only by the `profile-import-sources.ts` choke point (ADR-0101). | BASE TABLE |
| [public.material_consent_records](public.material_consent_records.md) | 11 | Append-only material consent event stream (ADR-0159) — the per-material counterpart of `consent_records`, same capture discipline (append-only trigger, PII-free, tokens not FKs, organization FK ON DELETE no action) and the same fold grammar: the current state is the pure fold `resolveMaterialConsentState`, latest event per axis wins. Deliberately its OWN stream — the whole-profile `consent_records` grammar stays untouched (ADR-0067 vocabulary is irreversible), and the two folds never mix. Written ONLY by the `material-disclosure.ts` choke verbs (ADR-0101). | BASE TABLE |
| [public.candidate_private_conditions](public.candidate_private_conditions.md) | 9 | The candidate's PRIVATE conditions, ONE ROW PER CONDITION (legal line: ADR-0093 assumption 8; compile lane: ADR-0167): screening preferences the person writes for their own agent. Each row is classified once at save time into the closed vocabulary (`auto`/`protected`/`unsupported`/ `subjective`/`ambiguous`); an `auto` row carries the compiled deterministic rule, and execution afterwards is deterministic only — no LLM at scan/execute/scout time. Deliberately a separate table OUTSIDE `persons.resume` so it can never ride a company-facing projection — the counterpart never learns the text, its existence, or any rule derived from it. A MUTABLE, ERASABLE preference: `person_id` CASCADEs, at most `PRIVATE_CONDITION_ROWS_MAX` rows per person, written ONLY by the `private-conditions.ts` choke point (ADR-0101). | BASE TABLE |
| [public.condition_compile_residues](public.condition_compile_residues.md) | 7 | Compile residues (ADR-0167): the fragments the save-time classifier could NOT faithfully compile (`kind` = the non-`auto` classification), logged so the promotion pipeline can see which concepts people actually ask for (`concept_tags` frequency). Person-owned raw material — `person_id` CASCADEs; the counterpart never sees it. Append-only via upsert-ignore: `digest` (sha256 hex over the fragment, `assessment-digest` family) dedupes the same fragment per person. Written ONLY by the `private-conditions.ts` choke point (ADR-0101). | BASE TABLE |
| [public.person_calendar_connections](public.person_calendar_connections.md) | 12 | The candidate's own calendar connections (ADR-0169) — a PERSON-scoped outbound OAuth axis, deliberately distinct from the organization-scoped import connections above: a calendar is a personal asset, so rows CASCADE with the person and one person may hold several accounts (personal login + work calendar) under UNIQUE(person, provider, external account). The grant only ever covers free/busy — busy intervals are displayed on the availability grid and never persisted, and nothing here auto-writes `availability_slots`. Tokens are stored plaintext like ADR-0148 (outbound tokens must be replayable); every UI-bound read goes through the token-free view projection in the one choke module (`person-calendar-connections.ts`). `invalid_at` is the refresh-death mark — reconnecting (upsert) clears it. | BASE TABLE |
| [public.legal_acceptances](public.legal_acceptances.md) | 10 | Append-only legal-acceptance stream: one row per document a person explicitly accepted on the consent face of their first session (creation itself asks for nothing, ADR-0201) — who (`person_token`, FK-less, erasure-unlinkable), when (`occurred_at`, server-fixed), and WHICH document (`document_kind` + the opaque `document_version` identifier + the `document_url` shown at acceptance time, kept verbatim as evidence). Deliberately its OWN stream beside `consent_records` (disclosure consent, ADR-0067) — the two vocabularies never mix, which is why the name avoids the word "consent". Written ONLY by the `legal-acceptance.ts` choke (`recordLegalAcceptance`); no dedupe — a re-acceptance appends, and the pure fold `latestAcceptedVersions` (`@matchwire/schema`) makes the newest row win. "No row = not accepted" is the data guarantee the re-consent flow builds on. | BASE TABLE |
| [public.disclosure_policy_records](public.disclosure_policy_records.md) | 7 | Keep policy events separate from recorded openings. A change in policy governs later milestones and must not rewrite the history of access (ADR-0200). | BASE TABLE |
| [public.contact_share_records](public.contact_share_records.md) | 8 | Append-only contact-share ledger: one grant row per `(person_token, grantee_organization_id, subject)` — the moment a contact channel was shared with a company, and why. Grant-only by design (D-010 — a delivered contact does not come back; there is no withdrawal verb), and value-free (D-006 — the granted thing is "reach me by this channel"; a rotated value flows as the same channel's current state, so readers always resolve the CURRENT value on `persons`). NOT a `consent_records` rider: that stream's rows speak the name = whole-profile vocabulary (`granted`/`full`) and its idempotence guard is pair-scoped — a shareable on a different axis gets its own ledger, the `material_consent_records` precedent. Written ONLY by `contact-share.ts` — two grant arms, the milestone seam arm `recordContactAutoOpens` and the person's own answer `recordContactGrantByAnswer` (`grant_trigger = 'request'`), and no withdrawal verb; policy loosening and later number registration write nothing here (non-retroactivity is structural). Same capture discipline as `consent_records` (append-only trigger, PII-free, person token not FK, organization FK ON DELETE no action). | BASE TABLE |
| [public.drafting_instructions](public.drafting_instructions.md) | 5 | A person's own instruction for how matchwire drafts the note to a company in one MOMENT (`match` = answering a match card, `outreach` = reaching out to a job the person found; ADR-0235 §4, D-087). One row per explicit departure from `DEFAULT_DRAFTING_INSTRUCTIONS` — absence of a row MEANS the default, so a default rewrite reaches everyone who never rewrote it while a person's own text survives it; a save that equals the default deletes the row for the same reason. MUTABLE setting, NOT capture (the `notification_preferences` posture): it dies with its owner (`person_id` ON DELETE CASCADE). The person alone reads it — it is never disclosed to a company and leaves no trace on a company's reads. `moment` and the 1–1000 character `instruction` are gated by Zod at the ONE write choke point `setDraftingInstruction` (`drafting-instructions.ts`, ADR-0101) and by the checks below. | BASE TABLE |
| [public.reply_assist_consents](public.reply_assist_consents.md) | 5 | A person's consent to reply assistance, which sends a company's messages in the person's chats to the model provider, to draft the person's reply and to find the profile sections those messages ask for (ADR-0281). A row stands while `withdrawn_at` is NULL, and it counts only for the notice version it names: a consent given to an earlier notice no longer counts. Stopping sets `withdrawn_at` once; consenting again appends a NEW row, so the times of each consent and each stop stay readable while the person lives. No row means the person never consented, which is every person's state until they consent. MUTABLE, ERASABLE, person-owned preference, deliberately NOT capture (the `candidate_standing_delegations` posture): the rows die with their person. Written ONLY by `reply-assist-consent.ts` (ADR-0101). | BASE TABLE |

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
