# public.material_requests

## Description

A share request (ADR-0163) — one employer ask for one shareable on the (organization, job, person) pair axis (one axis covers every candidacy of the pair). The asked `kind` is a material kind OR a subject kind (`identity` — the person's name; one grammar for every shareable, D-038). Five origins share the object: `declaration` rows are generated from the job posting's declared submission materials at milestone reach, `adhoc` rows are filed by a staff member from the selection room, `offer` rows are the platform's own identity ask when a candidacy reaches `offered` while the name is still closed (the floor under acceptance, ADR-0200), `interview` rows are its contact asks at a confirmed interview, and `company_stage` rows are its asks for the name or a contact channel at the stage the organization set (`organizations.name_request_stage` / `contact_request_stage`). MUTABLE, ERASABLE working state, deliberately NOT capture (the `interview_slots` posture); a request is a TRANSACTION beside the consent streams — fulfilment lands as an ordinary grant on the asked subject's own stream (`company_granted` for a material, `consent_records` for the name), declining writes NO consent event (only this row's status). The `note` is a plain column, not a message ref: requests are filed from thread-less faces and the whole row CASCADEs with its person, so erasability holds without a spine. A new round is a NEW row; only the `open` partial unique constrains multiplicity. Written ONLY through the `src/material-requests.ts` choke points.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| job_id | uuid |  | true |  | [public.jobs](public.jobs.md) | The seat's job; null when the ask rides the agreed terms (ADR-0229). |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) |  |
| origin | text |  | false |  |  | `declaration` / `adhoc` / `offer` / `interview` / `company_stage` — Zod-enforced at the choke points, plain text here. |
| kind | text |  | false |  |  | Share the schema's set of material and subject kinds. |
| detail | text |  | true |  |  | Free text naming or narrowing a material ask — REQUIRED for kind `other` (its name), optional for the other material kinds, NULL on subject kinds. |
| stage | text |  | true |  |  | The declared stage a `declaration` row was generated for; NULL on every other origin. |
| note | text |  | true |  |  | The requester's word to the candidate — `adhoc` rows only. |
| requested_by_person_id | uuid |  | true |  | [public.persons](public.persons.md) | The filing staff member (`adhoc`); SET NULL on erasure — the ask stands. |
| status | text | 'open'::text | false |  |  | `open` / `fulfilled` / `declined` — `MATERIAL_REQUEST_TRANSITIONS` at the choke points. |
| resolution | text |  | true |  |  | How a fulfilled row was answered (`grant` / `delegation`); NULL otherwise. |
| resolved_material_id | uuid |  | true |  |  | The material a `grant` resolution shared (`profile_import_sources.id`) — deliberately NO FK (the ADR-0159 posture): the answered fact survives the material's later deletion; a dangling id is the designed post-deletion state, never an error. Read by the pair and person-axis request projections (`listMaterialRequestsForPair`, `listMaterialRequestsPage`), which leftJoin the material's current label for both rooms' resolved rows and the MCP request rows — a dangling id renders as "deleted". |
| resolved_at | timestamp with time zone |  | true |  |  |  |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| decline_note | text |  | true |  |  | The candidate's optional word accompanying a decline; non-NULL only on declined rows. |
| agreement_id | uuid |  | true |  | [public.agreements](public.agreements.md) | The seat's agreed terms — the ask dies with the record; null on a job seat. |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| material_requests_company_stage_kind_check | CHECK | CHECK (((origin <> 'company_stage'::text) OR (kind = ANY (ARRAY['identity'::text, 'email'::text, 'phone'::text])))) |
| material_requests_declaration_seat_check | CHECK | CHECK (((origin <> 'declaration'::text) OR (job_id IS NOT NULL))) |
| material_requests_decline_note_check | CHECK | CHECK (((decline_note IS NULL) OR (status = 'declined'::text))) |
| material_requests_detail_presence_check | CHECK | CHECK (((kind <> 'other'::text) OR (detail IS NOT NULL))) |
| material_requests_kind_check | CHECK | CHECK ((kind = ANY (ARRAY['work_history'::text, 'resume'::text, 'portfolio'::text, 'other'::text, 'identity'::text, 'email'::text, 'phone'::text]))) |
| material_requests_note_origin_check | CHECK | CHECK (((note IS NULL) OR (origin = 'adhoc'::text))) |
| material_requests_origin_check | CHECK | CHECK ((origin = ANY (ARRAY['declaration'::text, 'adhoc'::text, 'offer'::text, 'interview'::text, 'company_stage'::text]))) |
| material_requests_resolution_check | CHECK | CHECK (((resolution IS NULL) OR (resolution = ANY (ARRAY['grant'::text, 'delegation'::text])))) |
| material_requests_resolution_presence_check | CHECK | CHECK (((status = 'fulfilled'::text) = (resolution IS NOT NULL))) |
| material_requests_resolved_at_presence_check | CHECK | CHECK (((status <> 'open'::text) = (resolved_at IS NOT NULL))) |
| material_requests_seat_check | CHECK | CHECK ((num_nonnulls(job_id, agreement_id) = 1)) |
| material_requests_stage_check | CHECK | CHECK (((stage IS NULL) OR (stage = ANY (ARRAY['match'::text, 'scheduling'::text, 'interview_passed'::text])))) |
| material_requests_stage_presence_check | CHECK | CHECK (((origin = 'declaration'::text) = (stage IS NOT NULL))) |
| material_requests_status_check | CHECK | CHECK ((status = ANY (ARRAY['open'::text, 'fulfilled'::text, 'declined'::text]))) |
| material_requests_subject_kind_check | CHECK | CHECK (((kind <> ALL (ARRAY['identity'::text, 'email'::text, 'phone'::text])) OR ((origin <> 'declaration'::text) AND (detail IS NULL) AND (stage IS NULL) AND (resolved_material_id IS NULL)))) |
| material_requests_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| material_requests_job_id_jobs_id_fk | FOREIGN KEY | FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE |
| material_requests_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| material_requests_requested_by_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (requested_by_person_id) REFERENCES persons(id) ON DELETE SET NULL |
| material_requests_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| material_requests_agreement_id_agreements_id_fk | FOREIGN KEY | FOREIGN KEY (agreement_id) REFERENCES agreements(id) ON DELETE CASCADE |

## Indexes

| Name | Definition |
| ---- | ---------- |
| material_requests_pkey | CREATE UNIQUE INDEX material_requests_pkey ON public.material_requests USING btree (id) |
| material_requests_open_unique | CREATE UNIQUE INDEX material_requests_open_unique ON public.material_requests USING btree (organization_id, job_id, person_id, kind, COALESCE(detail, ''::text)) WHERE (status = 'open'::text) |
| material_requests_person_idx | CREATE INDEX material_requests_person_idx ON public.material_requests USING btree (person_id, status, created_at, id) |
| material_requests_pair_idx | CREATE INDEX material_requests_pair_idx ON public.material_requests USING btree (organization_id, job_id, person_id, created_at) |
| material_requests_declaration_unique | CREATE UNIQUE INDEX material_requests_declaration_unique ON public.material_requests USING btree (organization_id, job_id, person_id, kind, COALESCE(detail, ''::text), stage) WHERE ((origin = 'declaration'::text) AND (status <> 'declined'::text)) |
| material_requests_offer_unique | CREATE UNIQUE INDEX material_requests_offer_unique ON public.material_requests USING btree (organization_id, job_id, person_id, kind) WHERE (origin = 'offer'::text) |
| material_requests_interview_unique | CREATE UNIQUE INDEX material_requests_interview_unique ON public.material_requests USING btree (organization_id, job_id, person_id, kind) WHERE (origin = 'interview'::text) |
| material_requests_agreement_open_unique | CREATE UNIQUE INDEX material_requests_agreement_open_unique ON public.material_requests USING btree (organization_id, agreement_id, person_id, kind, COALESCE(detail, ''::text)) WHERE ((status = 'open'::text) AND (agreement_id IS NOT NULL)) |
| material_requests_agreement_offer_unique | CREATE UNIQUE INDEX material_requests_agreement_offer_unique ON public.material_requests USING btree (organization_id, agreement_id, person_id, kind) WHERE ((origin = 'offer'::text) AND (agreement_id IS NOT NULL)) |
| material_requests_agreement_id_idx | CREATE INDEX material_requests_agreement_id_idx ON public.material_requests USING btree (agreement_id) |
| material_requests_company_stage_unique | CREATE UNIQUE INDEX material_requests_company_stage_unique ON public.material_requests USING btree (organization_id, person_id, kind) WHERE ((origin = 'company_stage'::text) AND (status <> 'fulfilled'::text)) |

## Relations

```mermaid
erDiagram

"public.material_requests" }o--|| "public.organizations" : ""
"public.material_requests" }o--o| "public.jobs" : ""
"public.material_requests" }o--|| "public.persons" : ""
"public.material_requests" }o--o| "public.persons" : ""
"public.material_requests" }o--o| "public.agreements" : ""

"public.material_requests" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid person_id FK
  text origin
  text kind
  text detail
  text stage
  text note
  uuid requested_by_person_id FK
  text status
  text resolution
  uuid resolved_material_id
  timestamp_with_time_zone resolved_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text decline_note
  uuid agreement_id FK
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
"public.agreements" {
  uuid id
  uuid organization_id FK
  uuid person_id FK
  uuid thread_id FK
  text origin
  uuid recorded_by_person_id FK
  timestamp_with_time_zone recorded_at
  text answer
  timestamp_with_time_zone answered_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
