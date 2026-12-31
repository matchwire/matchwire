# public.candidacy_decision_records

## Description

Candidacy decision records — the append-only ledger of what a staff decision RECORDED: the stage's aspect answers as text snapshots (same jsonb shape as `evaluation_request_items.aspect_answers`) plus the two notes — deciding factor (`deciding_note`) and questions to clarify in the interview (`handoff_note`, the read seam the interview evaluation surface opens with). One decision writes at most ONE row, inside the deciding verb's own transaction, and an all-blank record writes none — "recorded" and "didn't" never blur, and the decision's own fact stays in `candidacy_transitions` (or the slot verdict). Append-only by CHOKE discipline — the DB layer carries NO `forbid_mutation` trigger, because `person_id` and `organization_id` CASCADE must run (the ledger dies with its person and its organization), so the two deciding chokes are the only writers and neither updates nor deletes: a re-decision after a decline release appends a NEW row, and readers take the latest. `stage` stays a text column validated by Zod at the choke (ADR-0091 posture). Org-internal, never candidate-visible; the candidate axis is a real FK ON DELETE CASCADE — the ledger dies with its person. Two stages share the home: `doc` rows ride `transitionCandidacy`, `interview` rows ride `recordInterviewVerdict` (deciding factor only: aspect answers stay in the evaluation items, handoff stays NULL).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| candidacy_id | uuid |  | false |  | [public.candidacies](public.candidacies.md) | The candidacy decided on — the record dies with it. |
| job_id | uuid |  | true |  | [public.jobs](public.jobs.md) | The job the decision happened on — half of the handoff read key (job, person); null on the agreed terms (ADR-0229). |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) | The candidate decided on — the record dies with them. |
| stage | text |  | false |  |  | `EvaluationAspectStage` — which stage's aspects were answered; validated at the choke, stored as text. |
| aspect_answers | jsonb | '[]'::jsonb | false |  |  | `[{ aspect, type, answer }]` — the aspects as ANSWERED, text snapshotted at decision time; unanswered aspects have no entry. |
| deciding_note | text |  | true |  |  | Deciding factor — free text (≤500 at the choke), org-internal, never candidate-visible. Null, never "". |
| handoff_note | text |  | true |  |  | Questions to clarify in the interview — free text (≤500 at the choke); the interview evaluation surface reads the latest non-null per (job, person). Null, never "". |
| created_at | timestamp with time zone | now() | false |  |  |  |
| agreement_id | uuid |  | true |  | [public.agreements](public.agreements.md) | The agreed terms the decision happened on — the record dies with them; null on a job seat. The handoff read is job-keyed, so these rows are read by candidacy. |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| candidacy_decision_records_seat_check | CHECK | CHECK ((num_nonnulls(job_id, agreement_id) = 1)) |
| candidacy_decision_records_stage_check | CHECK | CHECK ((stage = ANY (ARRAY['doc'::text, 'interview'::text]))) |
| candidacy_decision_records_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| candidacy_decision_records_job_id_jobs_id_fk | FOREIGN KEY | FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE |
| candidacy_decision_records_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| candidacy_decision_records_candidacy_id_candidacies_id_fk | FOREIGN KEY | FOREIGN KEY (candidacy_id) REFERENCES candidacies(id) ON DELETE CASCADE |
| candidacy_decision_records_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| candidacy_decision_records_agreement_id_agreements_id_fk | FOREIGN KEY | FOREIGN KEY (agreement_id) REFERENCES agreements(id) ON DELETE CASCADE |

## Indexes

| Name | Definition |
| ---- | ---------- |
| candidacy_decision_records_pkey | CREATE UNIQUE INDEX candidacy_decision_records_pkey ON public.candidacy_decision_records USING btree (id) |
| candidacy_decision_records_handoff_read_idx | CREATE INDEX candidacy_decision_records_handoff_read_idx ON public.candidacy_decision_records USING btree (organization_id, job_id, person_id, created_at) |
| candidacy_decision_records_candidacy_id_idx | CREATE INDEX candidacy_decision_records_candidacy_id_idx ON public.candidacy_decision_records USING btree (candidacy_id, created_at) |
| candidacy_decision_records_person_id_idx | CREATE INDEX candidacy_decision_records_person_id_idx ON public.candidacy_decision_records USING btree (person_id) |
| candidacy_decision_records_job_id_idx | CREATE INDEX candidacy_decision_records_job_id_idx ON public.candidacy_decision_records USING btree (job_id) |
| candidacy_decision_records_agreement_id_idx | CREATE INDEX candidacy_decision_records_agreement_id_idx ON public.candidacy_decision_records USING btree (agreement_id) |

## Relations

```mermaid
erDiagram

"public.candidacy_decision_records" }o--|| "public.organizations" : ""
"public.candidacy_decision_records" }o--|| "public.candidacies" : ""
"public.candidacy_decision_records" }o--o| "public.jobs" : ""
"public.candidacy_decision_records" }o--|| "public.persons" : ""
"public.candidacy_decision_records" }o--o| "public.agreements" : ""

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
