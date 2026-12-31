# public.match_rankings

## Description

Precomputed match rankings (ADR-0072): the stored FORWARD ranking of one source — a person's top jobs (`person_to_job`) or a job's top persons (`job_to_person`) — exactly as the reciprocal content-RRF engine computed it, so serving reads a standing instead of retrieving. Derived MATERIAL, never a cache and never capture (ADR-0018's cache boundary): every shown row still goes through `recordImpressions`, and this table substitutes for no impression. One row per (direction, person, job); `direction` names whose ranking the row belongs to, so the SAME pair can hold one row per side. Writes go ONLY through `packages/db/src/match-rankings.ts`, as a whole-source replace inside one transaction (ADR-0101 registration).  
  
MUTABLE, ERASABLE work product — the `job_fit_reports` posture: every FK CASCADE, NO `forbid_mutation` trigger. Real `person_id` FK (not a token): the stored `sections` carry resume-derived snippets on the job→person side, so the rows ride the person's erasure.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| direction | text |  | false |  |  | Whose forward ranking the row belongs to: `person_to_job` (the person's table) or `job_to_person` (the job's). |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) | The organization owning `job_id` — resolved by the writer from `jobs.organization_id` inside the transaction, never caller-supplied. |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) |  |
| job_id | uuid |  | false |  | [public.jobs](public.jobs.md) |  |
| rank | integer |  | false |  |  | 0-based position in the source's forward ranking. |
| forward_score | real |  | false |  |  | Normalized forward retrieval score in (0, 1] — the `impressions.score` scale. |
| fused_score | real |  | false |  |  | The pre-normalization fused RRF score. |
| ranking_count | integer |  | false |  |  | Number of fused rankings (the RRF normalization denominator input). |
| retrievers | jsonb |  | false |  |  | Retrieval stages that produced the fused ranking: `["dense"]` or `["dense", "bm25"]`. |
| sections | jsonb |  | false |  |  | `matchRankingEvidenceSchema`'s `sections` — the strongest sections, at most five, each with a snippet of at most 160 characters. |
| profile_version | integer |  | true |  |  | The person's `profile_versions.version` when the ranking was computed; null when none existed. |
| job_version | integer |  | true |  |  | The job's `job_versions.version` when the ranking was computed; null when none existed. |
| ranker_version | text |  | false |  |  | The ranker base segment the computation ran under, stored verbatim (the grammar check belongs to the computing caller). |
| computed_at | timestamp with time zone |  | false |  |  |  |
| created_at | timestamp with time zone | now() | false |  |  |  |

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Search index and vocabulary](viewpoint-search-and-vocabulary.md) | Retrieval-side state: per-section embeddings and the shared vocabularies that typeaheads and normalization read.<br /> |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| match_rankings_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| match_rankings_job_id_jobs_id_fk | FOREIGN KEY | FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE |
| match_rankings_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| match_rankings_pkey | PRIMARY KEY | PRIMARY KEY (id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| match_rankings_pkey | CREATE UNIQUE INDEX match_rankings_pkey ON public.match_rankings USING btree (id) |
| match_rankings_direction_pair_unique | CREATE UNIQUE INDEX match_rankings_direction_pair_unique ON public.match_rankings USING btree (direction, person_id, job_id) |
| match_rankings_direction_job_id_person_id_idx | CREATE INDEX match_rankings_direction_job_id_person_id_idx ON public.match_rankings USING btree (direction, job_id, person_id) |
| match_rankings_person_id_idx | CREATE INDEX match_rankings_person_id_idx ON public.match_rankings USING btree (person_id) |
| match_rankings_job_id_idx | CREATE INDEX match_rankings_job_id_idx ON public.match_rankings USING btree (job_id) |

## Relations

```mermaid
erDiagram

"public.match_rankings" }o--|| "public.organizations" : ""
"public.match_rankings" }o--|| "public.persons" : ""
"public.match_rankings" }o--|| "public.jobs" : ""

"public.match_rankings" {
  uuid id
  text direction
  uuid organization_id FK
  uuid person_id FK
  uuid job_id FK
  integer rank
  real forward_score
  real fused_score
  integer ranking_count
  jsonb retrievers
  jsonb sections
  integer profile_version
  integer job_version
  text ranker_version
  timestamp_with_time_zone computed_at
  timestamp_with_time_zone created_at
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
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
