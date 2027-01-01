# public.employments

## Description

The durable person↔organization tenure record (ADR-0066 employment contract). MUTABLE current-state like `requisitions`/`candidacies`, deliberately NOT capture (no `forbid_mutation` trigger): the fact-of-record is the `candidacy_transitions` row plus the `match_outcomes` `hired` label; this row is the erasable tenure state. Written ONLY by `transitionCandidacy`'s `converted` step (`source: "converted"`; `imported` is a future unit). `person_id` CASCADEs so the tenure record joins the person-erasure sweep. CHECKs mirror the locked `employmentSchema` refinements; the partial unique makes "one current tenure per person per organization" structural (relaxing to concurrent tenures later is an additive index drop).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) | The employing organization. |
| candidacy_id | uuid |  | true |  | [public.candidacies](public.candidacies.md) | The candidacy that converted — required iff `source = 'converted'` (CHECK below). |
| title | text |  | true |  |  |  |
| employment_type | text |  | true |  |  |  |
| start_date | date |  | false |  |  |  |
| end_date | date |  | true |  |  |  |
| state | text |  | false |  |  |  |
| source | text |  | false |  |  |  |
| end_reason | text |  | true |  |  | `resignation` / `termination` / `internal_move`, present iff `state = 'ended'` (the CHECK below). |
| created_at | timestamp with time zone | now() | false |  |  |  |

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Candidate profile](viewpoint-candidate-profile.md) | The person and everything they own about themselves — versioned profile, declared availability, calendar connections, verified claims, and the restricted-schema table that holds protected attributes.<br /> |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| employments_converted_candidacy_check | CHECK | CHECK (((source = 'converted'::text) = (candidacy_id IS NOT NULL))) |
| employments_date_order_check | CHECK | CHECK (((end_date IS NULL) OR (start_date <= end_date))) |
| employments_ended_end_date_check | CHECK | CHECK (((state = 'ended'::text) = (end_date IS NOT NULL))) |
| employments_ended_end_reason_check | CHECK | CHECK (((state = 'ended'::text) = (end_reason IS NOT NULL))) |
| employments_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| employments_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| employments_candidacy_id_candidacies_id_fk | FOREIGN KEY | FOREIGN KEY (candidacy_id) REFERENCES candidacies(id) ON DELETE CASCADE |
| employments_pkey | PRIMARY KEY | PRIMARY KEY (id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| employments_pkey | CREATE UNIQUE INDEX employments_pkey ON public.employments USING btree (id) |
| employments_person_id_idx | CREATE INDEX employments_person_id_idx ON public.employments USING btree (person_id) |
| employments_candidacy_id_idx | CREATE INDEX employments_candidacy_id_idx ON public.employments USING btree (candidacy_id) |
| employments_organization_id_idx | CREATE INDEX employments_organization_id_idx ON public.employments USING btree (organization_id) |
| employments_active_unique | CREATE UNIQUE INDEX employments_active_unique ON public.employments USING btree (organization_id, person_id) WHERE (state = 'active'::text) |

## Relations

```mermaid
erDiagram

"public.employments" }o--|| "public.persons" : ""
"public.employments" }o--|| "public.organizations" : ""
"public.employments" }o--o| "public.candidacies" : ""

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
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
