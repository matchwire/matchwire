# public.match_cards

## Description

Both parties read the same drawn pair. Record the answer on that row so a decision on one side reaches the other. Leave unanswered cards eligible for the daily release (ADR-0235). Each draw derives the reserve from the `frame_matched` ledger and stored ranking. Never persist the reserve. Record exposure separately in `impressions` when drawing the card (ADR-0072).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) |  |
| job_id | uuid |  | false |  | [public.jobs](public.jobs.md) |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) | The job's owning organization at draw time — the company side's axis. |
| drawn_at | timestamp with time zone | now() | false |  |  | When the card entered a round — the card's `waitingSince`, and the standing window's origin. |
| round | integer |  | false |  |  | The person's draw count this card belongs to (1-based). |
| position | integer |  | false |  |  | The card's place inside its round (0-based) — the draw's order, the stored ranking's strength first. |
| answered_at | timestamp with time zone |  | true |  |  | When the person answered on the card; NULL while open. |
| answer | text |  | true |  |  | `interested` / `passed` — the answer's kind (text validated at the choke); NULL while open. |
| released_at | timestamp with time zone |  | true |  |  | Stamped by the daily sweep when the card left the round unanswered; NULL otherwise. |
| draft | text |  | true |  |  | matchwire's draft of the person's note to the company (D-087): prepared when the card enters a round and replaced when the person asks for a new one — the input box's initial text, visible to its owner alone; NULL until prepared. Erasable working text, never capture (dies with the card). |
| draft_generated_at | timestamp with time zone |  | true |  |  | When `draft` was last written; NULL while no draft exists. |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| match_cards_answer_check | CHECK | CHECK (((answered_at IS NULL) = (answer IS NULL))) |
| match_cards_answer_kind_check | CHECK | CHECK (((answer IS NULL) OR (answer = ANY (ARRAY['interested'::text, 'passed'::text])))) |
| match_cards_draft_check | CHECK | CHECK (((draft IS NULL) = (draft_generated_at IS NULL))) |
| match_cards_position_check | CHECK | CHECK (("position" >= 0)) |
| match_cards_round_check | CHECK | CHECK ((round > 0)) |
| match_cards_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| match_cards_job_id_jobs_id_fk | FOREIGN KEY | FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE |
| match_cards_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| match_cards_pkey | PRIMARY KEY | PRIMARY KEY (id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| match_cards_pkey | CREATE UNIQUE INDEX match_cards_pkey ON public.match_cards USING btree (id) |
| match_cards_open_pair_unique | CREATE UNIQUE INDEX match_cards_open_pair_unique ON public.match_cards USING btree (person_id, job_id) WHERE ((answered_at IS NULL) AND (released_at IS NULL)) |
| match_cards_person_id_idx | CREATE INDEX match_cards_person_id_idx ON public.match_cards USING btree (person_id) |
| match_cards_job_id_idx | CREATE INDEX match_cards_job_id_idx ON public.match_cards USING btree (job_id) |

## Relations

```mermaid
erDiagram

"public.match_cards" }o--|| "public.persons" : ""
"public.match_cards" }o--|| "public.jobs" : ""
"public.match_cards" }o--|| "public.organizations" : ""

"public.match_cards" {
  uuid id
  uuid person_id FK
  uuid job_id FK
  uuid organization_id FK
  timestamp_with_time_zone drawn_at
  integer round
  integer position
  timestamp_with_time_zone answered_at
  text answer
  timestamp_with_time_zone released_at
  text draft
  timestamp_with_time_zone draft_generated_at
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
