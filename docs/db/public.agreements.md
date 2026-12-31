# public.agreements

## Description

An agreement: the fact that a candidate and a company agreed on terms independently of any job posting (product canon §3 6., ADR-0229). The company records it in the pair's chat; the person answers "proceed with this agreement" in Decisions, and the chat's topic becomes the agreement (`thread_topics.kind = 'agreement'`, `ref` = this row's id). The row holds NOTHING of the terms — matchwire does not read or judge the discussion — only who recorded it, when, and the person's answer: history keeps the one sentence that the agreement is independent of any posting. MUTABLE current-state (the `candidacies` posture, not capture: the answer is written once, in place). The candidate's erasure clears `person_id` (SET NULL) and leaves the row: the agreement seat's selection history (`candidacy_transitions`, `match_outcomes`) keeps the seat it was recorded on, read by the same staff as before the erasure (ADR-0149), and a person-less row names nobody — every candidate-facing read keys on `person_id`, so to the candidate side it is no record. Written only by the `agreements.ts` choke (`recordAgreement` / `answerAgreement` / the proposal cores / the sharing-end clock's `lapseAgreementsOfClosedChats`). `thread_id` is NULL while a proposal-born record (`origin = 'proposal'`, the jobless proposal) awaits the person's answer; the interested answer that opens (or re-topics) the pair's chat fills it. A chat-born record always names its chat.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false | [public.requisitions](public.requisitions.md) [public.evaluation_requests](public.evaluation_requests.md) [public.match_declines](public.match_declines.md) [public.material_requests](public.material_requests.md) [public.candidacy_decision_records](public.candidacy_decision_records.md) |  |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| person_id | uuid |  | true |  | [public.persons](public.persons.md) | The candidate the terms are with; SET NULL once the candidate is erased (or closes the candidate account) — the record stays as the seat of the selection history it carries, naming nobody. |
| thread_id | uuid |  | true |  | [public.threads](public.threads.md) | The pair's chat the terms were agreed in; NULL while a proposal-born record awaits its answer, filled by the interested answer that opens (or re-topics) the pair's chat. |
| origin | text |  | false |  |  | Where the record came from: `chat` (the company's move in the chat) or `proposal` (the jobless proposal, pre-chat). |
| recorded_by_person_id | uuid |  | true |  | [public.persons](public.persons.md) | The staff member who recorded it; SET NULL once that person is gone. |
| recorded_at | timestamp with time zone |  | false |  |  | The record's instant — the decision seat's `waitingSince`. |
| answer | text |  | true |  |  | The person's answer, or `lapsed` once the sharing-end clock closed the record's chat unanswered (stamped with the closure instant); NULL while the record awaits its answer. |
| answered_at | timestamp with time zone |  | true |  |  |  |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| agreements_answer_both_or_neither_check | CHECK | CHECK (((answer IS NULL) = (answered_at IS NULL))) |
| agreements_answer_check | CHECK | CHECK ((answer = ANY (ARRAY['proceed'::text, 'decline'::text, 'lapsed'::text]))) |
| agreements_chat_origin_thread_check | CHECK | CHECK (((origin <> 'chat'::text) OR (thread_id IS NOT NULL))) |
| agreements_origin_check | CHECK | CHECK ((origin = ANY (ARRAY['chat'::text, 'proposal'::text]))) |
| agreements_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| agreements_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE SET NULL |
| agreements_recorded_by_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (recorded_by_person_id) REFERENCES persons(id) ON DELETE SET NULL |
| agreements_thread_id_threads_id_fk | FOREIGN KEY | FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE |
| agreements_pkey | PRIMARY KEY | PRIMARY KEY (id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| agreements_pkey | CREATE UNIQUE INDEX agreements_pkey ON public.agreements USING btree (id) |
| agreements_open_unique | CREATE UNIQUE INDEX agreements_open_unique ON public.agreements USING btree (organization_id, person_id) WHERE (answer IS NULL) |
| agreements_organization_id_person_id_idx | CREATE INDEX agreements_organization_id_person_id_idx ON public.agreements USING btree (organization_id, person_id) |
| agreements_person_id_idx | CREATE INDEX agreements_person_id_idx ON public.agreements USING btree (person_id) |
| agreements_thread_id_idx | CREATE INDEX agreements_thread_id_idx ON public.agreements USING btree (thread_id) |

## Relations

```mermaid
erDiagram

"public.requisitions" }o--o| "public.agreements" : ""
"public.evaluation_requests" }o--o| "public.agreements" : ""
"public.match_declines" }o--o| "public.agreements" : ""
"public.material_requests" }o--o| "public.agreements" : ""
"public.candidacy_decision_records" }o--o| "public.agreements" : ""
"public.agreements" }o--|| "public.organizations" : ""
"public.agreements" }o--o| "public.persons" : ""
"public.agreements" }o--o| "public.threads" : ""
"public.agreements" }o--o| "public.persons" : ""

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
"public.requisitions" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text state
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  uuid agreement_id FK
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
"public.match_declines" {
  uuid id
  uuid organization_id FK
  uuid person_id FK
  uuid job_id FK
  text kind
  text note
  uuid decided_by FK
  timestamp_with_time_zone resume_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone released_at
  uuid released_by FK
  timestamp_with_time_zone lapsed_at
  text lapse_cause
  uuid agreement_id FK
}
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
"public.threads" {
  uuid id
  uuid organization_id FK
  text subject_kind
  uuid subject_ref
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  timestamp_with_time_zone closed_at
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
