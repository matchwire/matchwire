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

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Overview](viewpoint-overview.md) | The tables that carry a hire between a company and a person, from a job to an evaluated interview.<br /> |
| [Selection](viewpoint-selection.md) | From agreed terms to a seat, a candidacy, interviews and their evaluation.<br /> |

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
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"agreements" |o--o{ "requisitions" : ""
"agreements" |o--o{ "evaluation_requests" : ""
"agreements" |o--o{ "match_declines" : ""
"agreements" |o--o{ "material_requests" : ""
"agreements" |o--o{ "candidacy_decision_records" : ""
"organizations" ||--o{ "agreements" : ""
"agreements" }o--o| "persons" : ""
"agreements" }o--o| "threads" : ""
"agreements" }o--o| "persons" : ""
"agreements" {
  organization_id organizations FK
  person_id persons FK
  thread_id threads FK
  recorded_by_person_id persons FK
}
"requisitions" {
  organization_id organizations FK
  job_id jobs FK
  agreement_id agreements FK
}
"evaluation_requests" {
  organization_id organizations FK
  job_id jobs FK
  requester_person_id persons FK
  evaluator_person_id persons FK
  interview_slot_id interview_slots FK
  agreement_id agreements FK
}
"match_declines" {
  organization_id organizations FK
  person_id persons FK
  job_id jobs FK
  decided_by persons FK
  released_by persons FK
  agreement_id agreements FK
}
"material_requests" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
  requested_by_person_id persons FK
  resolved_material_id profile_import_sources
  agreement_id agreements FK
}
"candidacy_decision_records" {
  organization_id organizations FK
  candidacy_id candidacies FK
  job_id jobs FK
  person_id persons FK
  agreement_id agreements FK
}
"organizations" {
  first_publication_job_id jobs
}
"persons" {
}
"threads" {
  organization_id organizations FK
  subject_ref by_subject_kind
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
