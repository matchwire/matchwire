# public.evaluation_requests

## Description

Evaluation request: requester → evaluator × candidate set × the request's seat (a job, or the agreed terms) — the BizReach Assist mode request workflow. MUTABLE, ERASABLE working state (the `candidate_evaluations` posture): every person axis is a real FK ON DELETE CASCADE — the request dies with its requester or evaluator, an item with its candidate — no append-only trigger, never capture. There is deliberately NO status column: status derives at read time from `canceled_at` plus the items' current evaluation state (`resolveEvaluationRequestStatus`), honest regardless of grading path. Writes go ONLY through `packages/db/src/evaluation-requests.ts` (ADR-0101 registration).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false | [public.evaluation_request_items](public.evaluation_request_items.md) |  |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| job_id | uuid |  | true |  | [public.jobs](public.jobs.md) | The seat's job; null when the request is about an interview on the agreed terms (ADR-0229). |
| requester_person_id | uuid |  | true |  | [public.persons](public.persons.md) | The requesting staff member — the request dies with them. NULL for a workflow-filed request (`origin = 'interview'`): nobody's name is invented as the requester. |
| evaluator_person_id | uuid |  | false |  | [public.persons](public.persons.md) | The staff member asked to evaluate — likewise. |
| canceled_at | timestamp with time zone |  | true |  |  | Stamped once by cancelEvaluationRequest; null while the request stands. |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| origin | text | 'manual'::text | false |  |  | How the request was filed: `manual` (a staff member) or `interview` (the post-interview workflow). |
| interview_slot_id | uuid |  | true |  | [public.interview_slots](public.interview_slots.md) | The interview a workflow-filed request is about; with the evaluator it is the scan's idempotency key (partial unique below). SET NULL if the slot goes — the request stands on its own. |
| last_reminded_at | timestamp with time zone |  | true |  |  | When the agent last re-pinned the evaluator about this still-open request — null until the first reminder. The read-side fold of the `notification_deliveries` ledger (the permanent per-send record): stamped in the same transaction as the publish, so the two never disagree. |
| reminder_count | integer | 0 | false |  |  | How many reminders were sent — the engine's bounded-retries counter. |
| agreement_id | uuid |  | true |  | [public.agreements](public.agreements.md) | The seat's agreed terms — the request dies with the record, which outlives its candidate: the candidate's erasure takes the items and leaves the request, as on a job seat. Null on a job seat. |

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Overview](viewpoint-overview.md) | The tables that carry a hire between a company and a person, from a job to an evaluated interview.<br /> |
| [Selection](viewpoint-selection.md) | From agreed terms to a seat, a candidacy, interviews and their evaluation.<br /> |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| evaluation_requests_origin_check | CHECK | CHECK ((origin = ANY (ARRAY['manual'::text, 'interview'::text]))) |
| evaluation_requests_seat_check | CHECK | CHECK ((num_nonnulls(job_id, agreement_id) = 1)) |
| evaluation_requests_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| evaluation_requests_job_id_jobs_id_fk | FOREIGN KEY | FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE |
| evaluation_requests_evaluator_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (evaluator_person_id) REFERENCES persons(id) ON DELETE CASCADE |
| evaluation_requests_requester_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (requester_person_id) REFERENCES persons(id) ON DELETE CASCADE |
| evaluation_requests_interview_slot_id_interview_slots_id_fk | FOREIGN KEY | FOREIGN KEY (interview_slot_id) REFERENCES interview_slots(id) ON DELETE SET NULL |
| evaluation_requests_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| evaluation_requests_agreement_id_agreements_id_fk | FOREIGN KEY | FOREIGN KEY (agreement_id) REFERENCES agreements(id) ON DELETE CASCADE |

## Indexes

| Name | Definition |
| ---- | ---------- |
| evaluation_requests_pkey | CREATE UNIQUE INDEX evaluation_requests_pkey ON public.evaluation_requests USING btree (id) |
| evaluation_requests_received_page_idx | CREATE INDEX evaluation_requests_received_page_idx ON public.evaluation_requests USING btree (organization_id, evaluator_person_id, created_at, id) |
| evaluation_requests_sent_page_idx | CREATE INDEX evaluation_requests_sent_page_idx ON public.evaluation_requests USING btree (organization_id, requester_person_id, created_at, id) |
| evaluation_requests_interview_evaluator_unique | CREATE UNIQUE INDEX evaluation_requests_interview_evaluator_unique ON public.evaluation_requests USING btree (interview_slot_id, evaluator_person_id) WHERE (origin = 'interview'::text) |
| evaluation_requests_evaluator_person_id_idx | CREATE INDEX evaluation_requests_evaluator_person_id_idx ON public.evaluation_requests USING btree (evaluator_person_id) |
| evaluation_requests_requester_person_id_idx | CREATE INDEX evaluation_requests_requester_person_id_idx ON public.evaluation_requests USING btree (requester_person_id) |
| evaluation_requests_job_id_idx | CREATE INDEX evaluation_requests_job_id_idx ON public.evaluation_requests USING btree (job_id) |
| evaluation_requests_agreement_id_idx | CREATE INDEX evaluation_requests_agreement_id_idx ON public.evaluation_requests USING btree (agreement_id) |

## Relations

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"evaluation_request_items" }o--|| "evaluation_requests" : ""
"organizations" ||--o{ "evaluation_requests" : ""
"jobs" |o--o{ "evaluation_requests" : ""
"evaluation_requests" }o--o| "persons" : ""
"evaluation_requests" }o--|| "persons" : ""
"interview_slots" |o--o{ "evaluation_requests" : ""
"agreements" |o--o{ "evaluation_requests" : ""
"evaluation_requests" {
  organization_id organizations FK
  job_id jobs FK
  requester_person_id persons FK
  evaluator_person_id persons FK
  interview_slot_id interview_slots FK
  agreement_id agreements FK
}
"evaluation_request_items" {
  organization_id organizations FK
  request_id evaluation_requests FK
  person_id persons FK
}
"organizations" {
  first_publication_job_id jobs
}
"jobs" {
  organization_id organizations FK
}
"persons" {
}
"interview_slots" {
  organization_id organizations FK
  candidacy_id candidacies FK
  confirmed_by_person_id persons FK
  cancelled_by_person_id persons FK
}
"agreements" {
  organization_id organizations FK
  person_id persons FK
  thread_id threads FK
  recorded_by_person_id persons FK
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
