# public.threads

## Description

The ONE chat between a candidate and a company. A job is a topic inside it: every mutual interest between the pair changes the topic, and the earlier topics stay readable as history in `thread_topics`. `subject_kind` / `subject_ref` are the COPY of the current topic — the `thread_topics` row with the greatest `(opened_at, id)` — kept so every reader of "the job this chat is about" reads one column pair; the messaging seam is the only writer of both, in one transaction. A subjectless thread is a free-standing conversation (both NULL, the CHECK below). Single-organization in Stage1 (internal marketplace); cross-organization scouts (Stage2) ride the disclosure gate seam without a shape change.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false | [public.messages](public.messages.md) [public.thread_participants](public.thread_participants.md) [public.thread_workstates](public.thread_workstates.md) [public.thread_topics](public.thread_topics.md) [public.agreements](public.agreements.md) [public.proposal_requests](public.proposal_requests.md) [public.conversation_reply_drafts](public.conversation_reply_drafts.md) [public.conversation_asked_facts](public.conversation_asked_facts.md) |  |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) | ON DELETE NO ACTION: a organization cannot be silently deleted out from under its threads. |
| subject_kind | text |  | true |  |  |  |
| subject_ref | uuid |  | true |  |  |  |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| closed_at | timestamp with time zone |  | true |  |  | When the sharing-end clock closed this room: after closure the thread is a read-only record on both realms — `postMessage` refuses (`thread_closed`) and no reply can be posted on either side. NULL = the room is open. Written only by the messaging seam's close arm. |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| threads_subject_both_or_neither_check | CHECK | CHECK (((subject_kind IS NULL) = (subject_ref IS NULL))) |
| threads_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) |
| threads_pkey | PRIMARY KEY | PRIMARY KEY (id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| threads_pkey | CREATE UNIQUE INDEX threads_pkey ON public.threads USING btree (id) |
| threads_organization_id_idx | CREATE INDEX threads_organization_id_idx ON public.threads USING btree (organization_id) |

## Relations

```mermaid
erDiagram

"public.messages" }o--|| "public.threads" : ""
"public.thread_participants" }o--|| "public.threads" : ""
"public.thread_workstates" }o--|| "public.threads" : ""
"public.thread_topics" }o--|| "public.threads" : ""
"public.agreements" }o--o| "public.threads" : ""
"public.proposal_requests" }o--|| "public.threads" : ""
"public.conversation_reply_drafts" }o--|| "public.threads" : ""
"public.conversation_asked_facts" }o--|| "public.threads" : ""
"public.threads" }o--|| "public.organizations" : ""

"public.threads" {
  uuid id
  uuid organization_id FK
  text subject_kind
  uuid subject_ref
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  timestamp_with_time_zone closed_at
}
"public.messages" {
  uuid id
  uuid organization_id FK
  uuid thread_id FK
  uuid sender_person_id FK
  text body
  timestamp_with_time_zone created_at
  text origin
}
"public.thread_participants" {
  uuid id
  uuid organization_id FK
  uuid thread_id FK
  uuid person_id FK
  text role
  timestamp_with_time_zone created_at
}
"public.thread_workstates" {
  uuid id
  uuid organization_id FK
  uuid thread_id FK
  text status
  uuid assignee_person_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.thread_topics" {
  uuid id
  uuid organization_id FK
  uuid thread_id FK
  text kind
  uuid ref
  timestamp_with_time_zone opened_at
  timestamp_with_time_zone created_at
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
"public.proposal_requests" {
  uuid id
  uuid organization_id FK
  uuid person_id FK
  uuid thread_id FK
  timestamp_with_time_zone requested_at
  timestamp_with_time_zone created_at
}
"public.conversation_reply_drafts" {
  uuid id
  uuid thread_id FK
  uuid person_id FK
  uuid message_id FK
  text body
  timestamp_with_time_zone generated_at
}
"public.conversation_asked_facts" {
  uuid id
  uuid thread_id FK
  uuid person_id FK
  uuid message_id FK
  text section_id
  timestamp_with_time_zone recorded_at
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
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
