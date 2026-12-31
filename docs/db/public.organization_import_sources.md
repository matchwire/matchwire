# public.organization_import_sources

## Description

One registered source in the employer import tray: a URL or a PDF, growing a face-specific draft fragment asynchronously. The tray is ORG-OWNED working state — `job_id` is the face discriminator (NULL = company face `/company`, non-NULL = job face `/jobs/:jobId/brief`) and the row deliberately has NO person column (the `organization_profiles` posture: `no_person_data`, never on any erasure or disclosure path). Row lifecycle and failure vocabulary are shared with the candidate tray (`importSourceStatusSchema` / `importSourceErrorCodeSchema`); nothing here reaches `organization_profiles` or `jobs.posting` except through a human's three review operations (there is no automatic confirmation). `ref` is the stored-object key or the URL — never file contents, never a credential; the pasted-text lane keeps that invariant by carrying its body in the dedicated `content` column with an empty `ref` (no storage dependency — paste works on S3-less installs). Written ONLY by the `organization-import-sources.ts` choke point (ADR-0101).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| job_id | uuid |  | true |  | [public.jobs](public.jobs.md) | Face discriminator: NULL = company face, non-NULL = that job's face. |
| kind | text |  | false |  |  | Source kind (`orgImportSourceKindSchema` at the choke point; text, never a PG enum). |
| ref | text |  | false |  |  | Stored-object key (`imports/org/\<organization\>/…`) or URL; empty string on `pasted_text` rows. |
| label | text |  | false |  |  | Display attribution: file name / URL — rides into the draft chips; a confirmed fact carries no provenance (D-156). |
| status | text |  | false |  |  |  |
| error | text |  | true |  |  | Closed failure-code vocabulary (`importSourceErrorCodeSchema`); i18n at read time. |
| draft | jsonb |  | true |  |  | The grown face-specific fragment + review consumption record; NULL until drafted. |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| content | text |  | true |  |  | Pasted text body (`pasted_text` rows only — no storage dependency); NULL on referenced kinds. |
| stage | text |  | true |  |  | Worker stage while `processing` (`importSourceStageSchema`); NULL outside processing. |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| organization_import_sources_error_check | CHECK | CHECK (((error IS NULL) OR (error = ANY (ARRAY['unfetchable_url'::text, 'fetch_failed'::text, 'fetch_refused'::text, 'content_too_large'::text, 'unsupported_content_type'::text, 'extraction_unavailable'::text, 'no_extractable_content'::text, 'extraction_failed'::text, 'invalid_json_resume'::text, 'storage_unavailable'::text, 'unsupported_kind'::text, 'connector_unauthorized'::text, 'unsupported_format'::text, 'upload_failed'::text])))) |
| organization_import_sources_kind_check | CHECK | CHECK ((kind = ANY (ARRAY['url'::text, 'file_document'::text, 'pasted_text'::text, 'google_drive_file'::text, 'notion_page'::text]))) |
| organization_import_sources_stage_check | CHECK | CHECK ((stage = ANY (ARRAY['reading'::text, 'extracting'::text]))) |
| organization_import_sources_status_check | CHECK | CHECK ((status = ANY (ARRAY['queued'::text, 'processing'::text, 'drafted'::text, 'failed'::text]))) |
| organization_import_sources_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| organization_import_sources_job_id_jobs_id_fk | FOREIGN KEY | FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE |
| organization_import_sources_pkey | PRIMARY KEY | PRIMARY KEY (id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| organization_import_sources_pkey | CREATE UNIQUE INDEX organization_import_sources_pkey ON public.organization_import_sources USING btree (id) |
| organization_import_sources_organization_job_created_at_idx | CREATE INDEX organization_import_sources_organization_job_created_at_idx ON public.organization_import_sources USING btree (organization_id, job_id, created_at) |

## Relations

```mermaid
erDiagram

"public.organization_import_sources" }o--|| "public.organizations" : ""
"public.organization_import_sources" }o--o| "public.jobs" : ""

"public.organization_import_sources" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text kind
  text ref
  text label
  text status
  text error
  jsonb draft
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text content
  text stage
}
"public.organizations" {
  uuid id
  text name
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  boolean require_staff_two_factor
  timestamp_with_time_zone first_publication_at
  uuid first_publication_job_id
  boolean publication_history_known
  text name_request_stage
  text contact_request_stage
}
"public.jobs" {
  uuid id
  text title
  jsonb posting
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  uuid organization_id FK
  timestamp_with_time_zone published_at
  boolean assignee_only
  timestamp_with_time_zone first_published_at
  boolean publication_history_known
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
