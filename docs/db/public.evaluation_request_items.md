# public.evaluation_request_items

## Description

One requested candidate of an `evaluation_requests` row — the (request, person) pair the evaluator is being asked to grade, and THE home of that evaluation (the request's seat × evaluator × candidate): the overall grade, the seat's aspects as graded (a job's form, as text snapshots — the form's later edits never reach a saved row; the agreed terms declare none), the comment, and `evaluated_at` (first save). A request completes when every item carries `evaluated_at`; the organization-level `candidate_evaluations` row is a separate quick grade and never completes a request. Unique per pair, and the item dies with either its request or the candidate.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| request_id | uuid |  | false |  | [public.evaluation_requests](public.evaluation_requests.md) |  |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) | The candidate to evaluate — the item dies with them. |
| created_at | timestamp with time zone | now() | false |  |  |  |
| grade | text |  | true |  |  | The evaluator's overall grade (S/A/B), null while unanswered or cleared. |
| aspect_answers | jsonb | '[]'::jsonb | false |  |  | `[{ aspect, type, answer }]` — the aspects as ANSWERED, text snapshotted at save time; unanswered aspects have no entry. |
| note | text | ''::text | false |  |  | The evaluator's comment (≤ 300 chars, `EVALUATION_COMMENT_MAX_LENGTH`). |
| evaluated_at | timestamp with time zone |  | true |  |  | Stamped on the first save of this item's evaluation; re-saves keep it. The request's completion fact. |

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Evaluation and interviews](viewpoint-evaluation-and-interviews.md) | Asking a colleague to evaluate a candidate — against the job's own evaluation form — and the scheduling seam that turns availability into a confirmed interview.<br /> |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| evaluation_request_items_grade_check | CHECK | CHECK ((grade = ANY (ARRAY['S'::text, 'A'::text, 'B'::text]))) |
| evaluation_request_items_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| evaluation_request_items_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| evaluation_request_items_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| evaluation_request_items_request_id_person_id_unique | UNIQUE | UNIQUE (request_id, person_id) |
| evaluation_request_items_request_id_evaluation_requests_id_fk | FOREIGN KEY | FOREIGN KEY (request_id) REFERENCES evaluation_requests(id) ON DELETE CASCADE |

## Indexes

| Name | Definition |
| ---- | ---------- |
| evaluation_request_items_pkey | CREATE UNIQUE INDEX evaluation_request_items_pkey ON public.evaluation_request_items USING btree (id) |
| evaluation_request_items_request_id_person_id_unique | CREATE UNIQUE INDEX evaluation_request_items_request_id_person_id_unique ON public.evaluation_request_items USING btree (request_id, person_id) |
| evaluation_request_items_organization_id_person_id_idx | CREATE INDEX evaluation_request_items_organization_id_person_id_idx ON public.evaluation_request_items USING btree (organization_id, person_id) |
| evaluation_request_items_person_id_idx | CREATE INDEX evaluation_request_items_person_id_idx ON public.evaluation_request_items USING btree (person_id) |

## Relations

```mermaid
erDiagram

"public.evaluation_request_items" }o--|| "public.organizations" : ""
"public.evaluation_request_items" }o--|| "public.evaluation_requests" : ""
"public.evaluation_request_items" }o--|| "public.persons" : ""

"public.evaluation_request_items" {
  uuid id
  uuid organization_id FK
  uuid request_id FK
  uuid person_id FK
  timestamp_with_time_zone created_at
  text grade
  jsonb aspect_answers
  text note
  timestamp_with_time_zone evaluated_at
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
"public.evaluation_requests" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid requester_person_id FK
  uuid evaluator_person_id FK
  timestamp_with_time_zone canceled_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text origin
  uuid interview_slot_id FK
  timestamp_with_time_zone last_reminded_at
  integer reminder_count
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
