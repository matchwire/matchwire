# public.candidacies

## Description

One person's pursuit of one seat (ADR-0066 candidacy contract) — MUTABLE current-state written ONLY by the `ensureCandidacyCore`/`transitionCandidacy` choke points. Carries no PII itself; `person_id` is a real FK ON DELETE CASCADE so the candidacy joins the person-erasure sweep (its append-only history in `candidacy_transitions` survives, as capture must).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false | [public.interview_slots](public.interview_slots.md) [public.employments](public.employments.md) [public.candidacy_decision_records](public.candidacy_decision_records.md) |  |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| requisition_id | uuid |  | false |  | [public.requisitions](public.requisitions.md) |  |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) |  |
| state | text |  | false |  |  |  |
| profile_version | integer |  | true |  |  | Pins the `profile_versions` row current at application time; NULL when none exists. |
| applied_at | timestamp with time zone |  | false |  |  |  |
| state_changed_at | timestamp with time zone |  | false |  |  |  |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| candidacies_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| candidacies_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| candidacies_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| candidacies_requisition_id_requisitions_id_fk | FOREIGN KEY | FOREIGN KEY (requisition_id) REFERENCES requisitions(id) ON DELETE CASCADE |

## Indexes

| Name | Definition |
| ---- | ---------- |
| candidacies_pkey | CREATE UNIQUE INDEX candidacies_pkey ON public.candidacies USING btree (id) |
| candidacies_active_unique | CREATE UNIQUE INDEX candidacies_active_unique ON public.candidacies USING btree (organization_id, requisition_id, person_id) WHERE (state = ANY (ARRAY['applied'::text, 'screening_passed'::text, 'interviewing'::text, 'offered'::text, 'accepted'::text])) |
| candidacies_organization_id_idx | CREATE INDEX candidacies_organization_id_idx ON public.candidacies USING btree (organization_id) |
| candidacies_person_id_idx | CREATE INDEX candidacies_person_id_idx ON public.candidacies USING btree (person_id) |

## Relations

```mermaid
erDiagram

"public.interview_slots" }o--|| "public.candidacies" : ""
"public.employments" }o--o| "public.candidacies" : ""
"public.candidacy_decision_records" }o--|| "public.candidacies" : ""
"public.candidacies" }o--|| "public.organizations" : ""
"public.candidacies" }o--|| "public.requisitions" : ""
"public.candidacies" }o--|| "public.persons" : ""

"public.candidacies" {
  uuid id
  uuid organization_id FK
  uuid requisition_id FK
  uuid person_id FK
  text state
  integer profile_version
  timestamp_with_time_zone applied_at
  timestamp_with_time_zone state_changed_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.interview_slots" {
  uuid id
  uuid organization_id FK
  uuid candidacy_id FK
  timestamp_with_time_zone starts_at
  timestamp_with_time_zone ends_at
  text status
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text candidate_response
  timestamp_with_time_zone responded_at
  uuid confirmed_by_person_id FK
  timestamp_with_time_zone confirmed_at
  uuid cancelled_by_person_id FK
  timestamp_with_time_zone cancelled_at
  text candidate_verdict
  timestamp_with_time_zone candidate_verdict_at
  text employer_verdict
  timestamp_with_time_zone employer_verdict_at
  integer debrief_reminder_count
  timestamp_with_time_zone debrief_last_reminded_at
  jsonb contact
  text cancelled_by
  text candidate_availability_note
  timestamp_with_time_zone candidate_availability_registered_at
}
"public.employments" {
  uuid id
  uuid person_id FK
  uuid organization_id FK
  uuid candidacy_id FK
  text title
  text employment_type
  date start_date
  date end_date
  text state
  text source
  text end_reason
  timestamp_with_time_zone created_at
}
"public.candidacy_decision_records" {
  uuid id
  uuid organization_id FK
  uuid candidacy_id FK
  uuid job_id FK
  uuid person_id FK
  text stage
  jsonb aspect_answers
  text deciding_note
  text handoff_note
  timestamp_with_time_zone created_at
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
"public.requisitions" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text state
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  uuid agreement_id FK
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
