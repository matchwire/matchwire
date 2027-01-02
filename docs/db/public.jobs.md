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

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Overview](viewpoint-overview.md) | The tables that carry a hire between a company and a person, from a job to an evaluated interview.<br /> |
| [Jobs](viewpoint-jobs.md) | One posting, its private brief and its publication outside the market.<br /> |
| [Matching and search](viewpoint-matching.md) | What was shown to whom and how each side answered, plus the embeddings and vocabularies that search reads.<br /> |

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
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"jobs" ||--o{ "job_versions" : ""
"jobs" |o--o{ "requisitions" : ""
"jobs" |o--o{ "talent_pools" : ""
"jobs" |o--o{ "evaluation_requests" : ""
"jobs" ||--o| "job_briefs" : ""
"jobs" ||--o{ "job_staff_assignments" : ""
"jobs" |o--o{ "organization_import_sources" : ""
"jobs" ||--o{ "employer_ask_responses" : ""
"jobs" ||--o{ "candidate_job_assessments" : ""
"jobs" ||--o{ "job_brief_criteria" : ""
"jobs" ||--o{ "job_brief_versions" : ""
"jobs" ||--o{ "job_fit_reports" : ""
"jobs" |o--o{ "match_declines" : ""
"jobs" ||--o{ "job_brief_revision_proposals" : ""
"jobs" |o--o{ "material_requests" : ""
"jobs" ||--o| "job_evaluation_forms" : ""
"jobs" ||--o{ "match_rankings" : ""
"jobs" |o--o{ "candidacy_decision_records" : ""
"jobs" ||--o{ "job_external_publications" : ""
"jobs" ||--o{ "job_external_publication_changes" : ""
"jobs" ||--o{ "job_conditions" : ""
"jobs" ||--o{ "match_cards" : ""
"jobs" ||--o{ "interest_note_drafts" : ""
"organizations" ||--o{ "jobs" : ""
"jobs" {
  organization_id organizations FK
}
"job_versions" {
  organization_id organizations FK
  job_id jobs FK
}
"requisitions" {
  organization_id organizations FK
  job_id jobs FK
  agreement_id agreements FK
}
"talent_pools" {
  organization_id organizations FK
  job_id jobs FK
}
"evaluation_requests" {
  organization_id organizations FK
  job_id jobs FK
  requester_person_id persons FK
  evaluator_person_id persons FK
  interview_slot_id interview_slots FK
  agreement_id agreements FK
}
"job_briefs" {
  organization_id organizations FK
  job_id jobs FK
}
"job_staff_assignments" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
}
"organization_import_sources" {
  organization_id organizations FK
  job_id jobs FK
}
"employer_ask_responses" {
  organization_id organizations FK
  job_id jobs FK
}
"candidate_job_assessments" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
}
"job_brief_criteria" {
  organization_id organizations FK
  job_id jobs FK
}
"job_brief_versions" {
  organization_id organizations FK
  job_id jobs FK
}
"job_fit_reports" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
}
"match_declines" {
  organization_id organizations FK
  person_id persons FK
  job_id jobs FK
  decided_by persons FK
  released_by persons FK
  agreement_id agreements FK
}
"job_brief_revision_proposals" {
  organization_id organizations FK
  job_id jobs FK
}
"material_requests" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
  requested_by_person_id persons FK
  resolved_material_id profile_import_sources
  agreement_id agreements FK
}
"job_evaluation_forms" {
  job_id jobs PK, FK
  organization_id organizations FK
}
"match_rankings" {
  organization_id organizations FK
  person_id persons FK
  job_id jobs FK
}
"candidacy_decision_records" {
  organization_id organizations FK
  candidacy_id candidacies FK
  job_id jobs FK
  person_id persons FK
  agreement_id agreements FK
}
"job_external_publications" {
  job_id jobs PK, FK
  organization_id organizations FK
}
"job_external_publication_changes" {
  job_id jobs FK
  organization_id organizations FK
  subject_token persons
}
"job_conditions" {
  organization_id organizations FK
  job_id jobs FK
}
"match_cards" {
  person_id persons FK
  job_id jobs FK
  organization_id organizations FK
}
"interest_note_drafts" {
  person_id persons FK
  job_id jobs FK
}
"organizations" {
  first_publication_job_id jobs
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
