# public.profile_import_sources

## Description

One registered source in the candidate's import tray: a file or a URL, growing a draft fragment asynchronously. MUTABLE working state owned by the person — the `draft` is read by the candidate alone (never on any disclosure path), review consumption is recorded in `draft.resolved`, and nothing here reaches the canonical document except through the human review's `saveCandidateProfile` writes. `person_id` CASCADEs (the subscriptions posture — erasable, deliberately NOT capture; no append-only trigger). `ref` is the stored-object key or the URL — never file contents and NEVER a credential; the pasted-text lane keeps that invariant by carrying its body in the dedicated `content` column with an empty `ref` (no storage dependency — paste works on S3-less installs). The kind CHECK keeps `'lapras'` so existing rows remain readable and deletable after that integration was removed; no new `'lapras'` rows are written. Written only by the `profile-import-sources.ts` choke point (ADR-0101).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) |  |
| kind | text |  | false |  |  | Source kind (`importSourceKindSchema` at the choke point; text, never a PG enum). |
| ref | text |  | false |  |  | Stored-object key (files) or URL (url kind); the fixed string "lapras" for LAPRAS; `""` on `pasted_text`. |
| label | text |  | false |  |  | Display attribution: file name / URL / "LAPRAS" — rides into review chips. |
| status | text |  | false |  |  |  |
| error | text |  | true |  |  | Closed failure-code vocabulary (`importSourceErrorCodeSchema`); i18n at read time. |
| draft | jsonb |  | true |  |  | Draft fragment + review record; URL rows may carry it while queued/processing/failed. |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| stage | text |  | true |  |  | Worker stage while `processing` (`importSourceStageSchema`); NULL outside processing. |
| thumbnail_ref | text |  | true |  |  | Stored thumbnail object key (`imports/…/thumbnails/…`); NULL until rendered. Never file contents. |
| thumbnail_status | text |  | true |  |  | Thumbnail lane state (`importSourceThumbnailStatusSchema`); NULL = the row has no thumbnail lane. |
| content | text |  | true |  |  | Pasted text body (`pasted_text` rows only — no storage dependency); NULL on referenced kinds. |

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Candidate profile](viewpoint-candidate-profile.md) | The person and everything they own about themselves — versioned profile, declared availability, calendar connections, verified claims, and the restricted-schema table that holds protected attributes.<br /> |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| profile_import_sources_error_check | CHECK | CHECK (((error IS NULL) OR (error = ANY (ARRAY['unfetchable_url'::text, 'fetch_failed'::text, 'fetch_refused'::text, 'content_too_large'::text, 'unsupported_content_type'::text, 'extraction_unavailable'::text, 'no_extractable_content'::text, 'extraction_failed'::text, 'invalid_json_resume'::text, 'storage_unavailable'::text, 'unsupported_kind'::text, 'connector_unauthorized'::text, 'unsupported_format'::text, 'upload_failed'::text])))) |
| profile_import_sources_kind_check | CHECK | CHECK ((kind = ANY (ARRAY['file_json_resume'::text, 'file_document'::text, 'url'::text, 'lapras'::text, 'pasted_text'::text]))) |
| profile_import_sources_stage_check | CHECK | CHECK ((stage = ANY (ARRAY['reading'::text, 'extracting'::text]))) |
| profile_import_sources_status_check | CHECK | CHECK ((status = ANY (ARRAY['queued'::text, 'processing'::text, 'drafted'::text, 'failed'::text]))) |
| profile_import_sources_thumbnail_status_check | CHECK | CHECK ((thumbnail_status = ANY (ARRAY['queued'::text, 'processing'::text, 'ready'::text, 'failed'::text]))) |
| profile_import_sources_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| profile_import_sources_pkey | PRIMARY KEY | PRIMARY KEY (id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| profile_import_sources_pkey | CREATE UNIQUE INDEX profile_import_sources_pkey ON public.profile_import_sources USING btree (id) |
| profile_import_sources_person_created_at_idx | CREATE INDEX profile_import_sources_person_created_at_idx ON public.profile_import_sources USING btree (person_id, created_at) |

## Relations

```mermaid
erDiagram

"public.profile_import_sources" }o--|| "public.persons" : ""

"public.profile_import_sources" {
  uuid id
  uuid person_id FK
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
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
