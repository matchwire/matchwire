# public.match_declines

## Description

Reasoned employer declines — the org-internal suppression records behind the three reasons for declining (ADR-0137). One row per registration: the reason `kind` (closed 3-kind vocabulary from `@matchwire/schema`), optional free-text `note` (mandatory for `company_unfit` at the choke), the deciding staff person, and — for `timing_not_now` only — the chosen `resume_at` date evaluated at serve time (waiting is DB state, ADR-0080; the timestamp predicate cannot live in the partial unique, which must stay IMMUTABLE). A row suppresses while `released_at IS NULL AND lapsed_at IS NULL`: an explicit release stamps `released_at`/`released_by`, a write-time projection change stamps `lapsed_at`/`lapse_cause` (`requirements_unmet` only), and a later decline is a NEW row after the choke releases the old one (supersede). MUTABLE, ERASABLE, org-owned — never capture (`candidacy_transitions` is append-only, FK-less and free-text-averse by design; a suppression needs a releasable row). The reason NEVER crosses to the candidate side: no candidate-facing wire field, no MCP contract, no notification (ADR-0084 extended). Written ONLY by the `match-declines.ts` choke module.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) |  |
| job_id | uuid |  | true |  | [public.jobs](public.jobs.md) | The job the decline happened on (`company_unfit` still records its origin seat); null on the agreed terms (ADR-0229). |
| kind | text |  | false |  |  | `MatchDeclineKind` — validated at the choke point, stored as text. |
| note | text |  | true |  |  | Free-text rationale (≤500 at the choke) — org-internal, never candidate-visible. |
| decided_by | uuid |  | true |  | [public.persons](public.persons.md) | The deciding staff person; survives that person's erasure as NULL. |
| resume_at | timestamp with time zone |  | true |  |  | `timing_not_now` only: suppress until this instant (serve-time predicate `now() \< resume_at`). |
| created_at | timestamp with time zone | now() | false |  |  |  |
| released_at | timestamp with time zone |  | true |  |  | Set once on explicit release; a suppressing row has NULL here. |
| released_by | uuid |  | true |  | [public.persons](public.persons.md) | The releasing staff person; survives that person's erasure as NULL. |
| lapsed_at | timestamp with time zone |  | true |  |  | Set once when the write-time projection comparison lapses the row (`requirements_unmet`). |
| lapse_cause | text |  | true |  |  | `MatchDeclineLapseCause` — which side's matching-relevant content changed. |
| agreement_id | uuid |  | true |  | [public.agreements](public.agreements.md) | The agreed terms the decline happened on — a RECORD of the reasoned decline, which never suppresses a match: the eligibility readers key on jobs and never see it (ADR-0137). Dies with the record; null on a job seat. |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| match_declines_seat_check | CHECK | CHECK ((num_nonnulls(job_id, agreement_id) = 1)) |
| match_declines_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| match_declines_job_id_jobs_id_fk | FOREIGN KEY | FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE |
| match_declines_decided_by_persons_id_fk | FOREIGN KEY | FOREIGN KEY (decided_by) REFERENCES persons(id) ON DELETE SET NULL |
| match_declines_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| match_declines_released_by_persons_id_fk | FOREIGN KEY | FOREIGN KEY (released_by) REFERENCES persons(id) ON DELETE SET NULL |
| match_declines_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| match_declines_agreement_id_agreements_id_fk | FOREIGN KEY | FOREIGN KEY (agreement_id) REFERENCES agreements(id) ON DELETE CASCADE |

## Indexes

| Name | Definition |
| ---- | ---------- |
| match_declines_pkey | CREATE UNIQUE INDEX match_declines_pkey ON public.match_declines USING btree (id) |
| match_declines_active_unique | CREATE UNIQUE INDEX match_declines_active_unique ON public.match_declines USING btree (organization_id, person_id, job_id) WHERE ((released_at IS NULL) AND (lapsed_at IS NULL)) |
| match_declines_person_id_idx | CREATE INDEX match_declines_person_id_idx ON public.match_declines USING btree (person_id) |
| match_declines_job_id_idx | CREATE INDEX match_declines_job_id_idx ON public.match_declines USING btree (job_id) |
| match_declines_agreement_active_unique | CREATE UNIQUE INDEX match_declines_agreement_active_unique ON public.match_declines USING btree (organization_id, person_id, agreement_id) WHERE ((agreement_id IS NOT NULL) AND (released_at IS NULL) AND (lapsed_at IS NULL)) |
| match_declines_agreement_id_idx | CREATE INDEX match_declines_agreement_id_idx ON public.match_declines USING btree (agreement_id) |

## Relations

```mermaid
erDiagram

"public.match_declines" }o--|| "public.organizations" : ""
"public.match_declines" }o--|| "public.persons" : ""
"public.match_declines" }o--o| "public.jobs" : ""
"public.match_declines" }o--o| "public.persons" : ""
"public.match_declines" }o--o| "public.persons" : ""
"public.match_declines" }o--o| "public.agreements" : ""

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
