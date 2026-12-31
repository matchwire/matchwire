# public.jobs

## Description

A company's job posting — the anchor the employer side hangs off: requisitions, briefs, staff assignments, target pools, assessments, fit reports and interview slots (through the candidacy) all key on it. `posting` holds the canonical advertised contract, snapshotted per edit into `job_versions` — the record an Employment Security Act accurate-representation dispute is settled against. Two orthogonal visibility axes and no status column: `published_at` decides whether the market sees the posting at all (ADR-0082) and `assignee_only` decides which staff do (ADR-0149), while hiring state belongs to the ADR-0066 requisition lifecycle. The organization's private side — the registered conditions matching runs on (`job_conditions`) and the brief its own agent talks from (`job_briefs`) — is physically elsewhere by construction; this row is the published face. Mutable, erasable business data, deliberately NOT capture; erasure posture `no_person_data`.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false | [public.job_versions](public.job_versions.md) [public.requisitions](public.requisitions.md) [public.talent_pools](public.talent_pools.md) [public.evaluation_requests](public.evaluation_requests.md) [public.job_briefs](public.job_briefs.md) [public.job_staff_assignments](public.job_staff_assignments.md) [public.organization_import_sources](public.organization_import_sources.md) [public.employer_ask_responses](public.employer_ask_responses.md) [public.candidate_job_assessments](public.candidate_job_assessments.md) [public.job_brief_criteria](public.job_brief_criteria.md) [public.job_brief_versions](public.job_brief_versions.md) [public.job_fit_reports](public.job_fit_reports.md) [public.match_declines](public.match_declines.md) [public.job_brief_revision_proposals](public.job_brief_revision_proposals.md) [public.material_requests](public.material_requests.md) [public.job_evaluation_forms](public.job_evaluation_forms.md) [public.match_rankings](public.match_rankings.md) [public.candidacy_decision_records](public.candidacy_decision_records.md) [public.job_external_publications](public.job_external_publications.md) [public.job_external_publication_changes](public.job_external_publication_changes.md) [public.job_conditions](public.job_conditions.md) [public.match_cards](public.match_cards.md) [public.interest_note_drafts](public.interest_note_drafts.md) |  |  |
| title | text |  | false |  |  |  |
| posting | jsonb |  | false |  |  | Canonical posting contract negotiated by the company AI. |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| organization_id | uuid |  | false | [public.job_external_publications](public.job_external_publications.md) [public.job_external_publication_changes](public.job_external_publication_changes.md) | [public.organizations](public.organizations.md) | The organization that owns this posting. A duplicate employer column once provisioned for agency / sub-organization posting never diverged and was dropped; reintroducing that split is an additive column. |
| published_at | timestamp with time zone |  | true |  |  | Published ⇔ non-null (ADR-0082): a visibility fact, not a status enum — no stored state vocabulary competing with the ADR-0066 requisition lifecycle. The timestamp records when the advertised conditions went live for accurate-representation accountability. Drafts (`NULL`) are invisible to matching: `reindexJob` converges their chunks to zero. |
| assignee_only | boolean | false | false |  |  | Staff-side confidentiality (ADR-0149): `true` hides the job's very existence from every staff face except the job's own assignees (`job_staff_assignments` × active membership, both roles equal) — admins included, with the assignee-orphan escheat as the only recovery window. The ONE read predicate is `jobStaffVisibilitySql`; the ONE toggle writer is `setJobAssigneeOnly`. Orthogonal to `published_at`: the market (candidate) side never sees this axis. |
| first_published_at | timestamp with time zone |  | true |  |  | When the job first went on the market (ADR-0082). A trigger copies `published_at` here once, and editing, withdrawal and republication leave it alone. Null means never published, or unknown when `publication_history_known` is false. |
| publication_history_known | boolean | true | false |  |  | True if the database has watched this job's publications since the row was inserted. False marks a row older than the record: its first publication stays unknown. |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| jobs_first_published_known_check | CHECK | CHECK ((publication_history_known OR (first_published_at IS NULL))) |
| jobs_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| jobs_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| jobs_id_organization_id_unique | UNIQUE | UNIQUE (id, organization_id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| jobs_pkey | CREATE UNIQUE INDEX jobs_pkey ON public.jobs USING btree (id) |
| jobs_occupations_idx | CREATE INDEX jobs_occupations_idx ON public.jobs USING gin (((posting -> 'occupations'::text))) |
| jobs_organization_id_idx | CREATE INDEX jobs_organization_id_idx ON public.jobs USING btree (organization_id) |
| jobs_id_organization_id_unique | CREATE UNIQUE INDEX jobs_id_organization_id_unique ON public.jobs USING btree (id, organization_id) |
| jobs_skill_names_idx | CREATE INDEX jobs_skill_names_idx ON public.jobs USING gin (mw_normalized_job_skill_names(posting)) |

## Triggers

| Name | Definition |
| ---- | ---------- |
| jobs_first_publication | CREATE TRIGGER jobs_first_publication BEFORE INSERT OR UPDATE OF published_at ON public.jobs FOR EACH ROW WHEN ((new.published_at IS NOT NULL)) EXECUTE FUNCTION job_first_publication() |
| jobs_publication_tombstone | CREATE TRIGGER jobs_publication_tombstone AFTER DELETE ON public.jobs FOR EACH ROW EXECUTE FUNCTION job_publication_tombstone() |

## Relations

```mermaid
erDiagram

"public.job_versions" }o--|| "public.jobs" : ""
"public.requisitions" }o--o| "public.jobs" : ""
"public.talent_pools" }o--o| "public.jobs" : ""
"public.evaluation_requests" }o--o| "public.jobs" : ""
"public.job_briefs" |o--|| "public.jobs" : ""
"public.job_staff_assignments" }o--|| "public.jobs" : ""
"public.organization_import_sources" }o--o| "public.jobs" : ""
"public.employer_ask_responses" }o--|| "public.jobs" : ""
"public.candidate_job_assessments" }o--|| "public.jobs" : ""
"public.job_brief_criteria" }o--|| "public.jobs" : ""
"public.job_brief_versions" }o--|| "public.jobs" : ""
"public.job_fit_reports" }o--|| "public.jobs" : ""
"public.match_declines" }o--o| "public.jobs" : ""
"public.job_brief_revision_proposals" }o--|| "public.jobs" : ""
"public.material_requests" }o--o| "public.jobs" : ""
"public.job_evaluation_forms" |o--|| "public.jobs" : ""
"public.match_rankings" }o--|| "public.jobs" : ""
"public.candidacy_decision_records" }o--o| "public.jobs" : ""
"public.job_external_publications" }o--|| "public.jobs" : ""
"public.job_external_publication_changes" }o--|| "public.jobs" : ""
"public.job_conditions" }o--|| "public.jobs" : ""
"public.match_cards" }o--|| "public.jobs" : ""
"public.interest_note_drafts" }o--|| "public.jobs" : ""
"public.jobs" }o--|| "public.organizations" : ""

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
"public.job_versions" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  integer version
  jsonb posting
  timestamp_with_time_zone created_at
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
"public.talent_pools" {
  uuid id
  uuid organization_id FK
  text kind
  text name
  uuid job_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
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
"public.job_briefs" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text meet_criteria
  text decline_criteria
  text salary_latitude
  text talking_points
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  integer version
  integer org_defaults_version
  jsonb org_overrides
}
"public.job_staff_assignments" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid person_id FK
  text role
  timestamp_with_time_zone created_at
}
"public.organization_import_sources" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text kind
  text ref
  text label
  text status
  text error
  jsonb draft
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text content
  text stage
}
"public.employer_ask_responses" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text rule
  text ref_key
  text response
  timestamp_with_time_zone created_at
}
"public.candidate_job_assessments" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid person_id FK
  jsonb payload
  text input_digest
  timestamp_with_time_zone generated_at
  timestamp_with_time_zone created_at
}
"public.job_brief_criteria" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  integer brief_version
  jsonb payload
  text input_digest
  text model_id
  timestamp_with_time_zone created_at
}
"public.job_brief_versions" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  integer version
  timestamp_with_time_zone created_at
}
"public.job_fit_reports" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid person_id FK
  jsonb payload
  text input_digest
  text model_id
  timestamp_with_time_zone generated_at
  timestamp_with_time_zone created_at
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
"public.job_brief_revision_proposals" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  integer brief_version
  jsonb payload
  text input_digest
  text model_id
  timestamp_with_time_zone generated_at
  text status
  timestamp_with_time_zone decided_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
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
"public.job_evaluation_forms" {
  uuid job_id FK
  uuid organization_id FK
  jsonb aspects
  timestamp_with_time_zone created_at
}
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
"public.job_external_publications" {
  uuid job_id FK
  uuid organization_id FK
  text mode
  integer version
  integer policy_version
  timestamp_with_time_zone original_published_at
  timestamp_with_time_zone first_published_at
  timestamp_with_time_zone content_updated_at
  timestamp_with_time_zone valid_through
  text stop_reason
}
"public.job_external_publication_changes" {
  uuid id
  uuid job_id FK
  uuid organization_id FK
  integer version
  integer posting_version
  integer policy_version
  text operation
  timestamp_with_time_zone changed_at
  uuid subject_token
  text actor_kind
  uuid credential_id
  text client_id
}
"public.job_conditions" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text text
  integer position
  text classification
  boolean enabled
  jsonb rule
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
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
"public.interest_note_drafts" {
  uuid id
  uuid person_id FK
  uuid job_id FK
  text body
  timestamp_with_time_zone generated_at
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
