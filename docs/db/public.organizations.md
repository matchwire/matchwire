# public.organizations

## Description

An employer organization — one hiring company in the shared marketplace, not an isolation boundary.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false | [public.jobs](public.jobs.md) [public.interests](public.interests.md) [public.match_outcomes](public.match_outcomes.md) [public.consent_records](public.consent_records.md) [public.disclosure_events](public.disclosure_events.md) [public.messages](public.messages.md) [public.thread_participants](public.thread_participants.md) [public.threads](public.threads.md) [public.job_versions](public.job_versions.md) [public.candidacies](public.candidacies.md) [public.requisitions](public.requisitions.md) [public.interview_slots](public.interview_slots.md) [public.thread_workstates](public.thread_workstates.md) [public.org_memberships](public.org_memberships.md) [public.talent_pool_members](public.talent_pool_members.md) [public.talent_pools](public.talent_pools.md) [public.candidate_evaluations](public.candidate_evaluations.md) [public.employments](public.employments.md) [public.trusted_issuers](public.trusted_issuers.md) [public.org_staff_invitations](public.org_staff_invitations.md) [public.staff_auth_users](public.staff_auth_users.md) [public.evaluation_request_items](public.evaluation_request_items.md) [public.evaluation_requests](public.evaluation_requests.md) [public.delegation_consumptions](public.delegation_consumptions.md) [public.agent_activity_events](public.agent_activity_events.md) [public.organization_profiles](public.organization_profiles.md) [public.job_briefs](public.job_briefs.md) [public.job_staff_assignments](public.job_staff_assignments.md) [public.organization_import_sources](public.organization_import_sources.md) [public.employer_ask_responses](public.employer_ask_responses.md) [public.impressions](public.impressions.md) [public.candidacy_transitions](public.candidacy_transitions.md) [public.notification_deliveries](public.notification_deliveries.md) [public.staff_auth_sso_providers](public.staff_auth_sso_providers.md) [public.candidate_job_assessments](public.candidate_job_assessments.md) [public.interview_confirmations](public.interview_confirmations.md) [public.job_brief_criteria](public.job_brief_criteria.md) [public.job_brief_versions](public.job_brief_versions.md) [public.job_fit_reports](public.job_fit_reports.md) [public.candidate_refusals](public.candidate_refusals.md) [public.match_declines](public.match_declines.md) [public.job_brief_revision_proposals](public.job_brief_revision_proposals.md) [public.organization_brief_default_versions](public.organization_brief_default_versions.md) [public.organization_brief_defaults](public.organization_brief_defaults.md) [public.organization_source_connections](public.organization_source_connections.md) [public.material_consent_records](public.material_consent_records.md) [public.material_requests](public.material_requests.md) [public.job_evaluation_forms](public.job_evaluation_forms.md) [public.match_rankings](public.match_rankings.md) [public.candidacy_decision_records](public.candidacy_decision_records.md) [public.contact_share_records](public.contact_share_records.md) [public.organization_known_names](public.organization_known_names.md) [public.candidate_refusal_suggestion_dismissals](public.candidate_refusal_suggestion_dismissals.md) [public.job_external_publications](public.job_external_publications.md) [public.job_external_publication_changes](public.job_external_publication_changes.md) [public.job_conditions](public.job_conditions.md) [public.thread_topics](public.thread_topics.md) [public.agreements](public.agreements.md) [public.proposal_requests](public.proposal_requests.md) [public.job_publication_outbox](public.job_publication_outbox.md) [public.match_cards](public.match_cards.md) [public.job_publication_deliveries](public.job_publication_deliveries.md) [public.erased_selection_counts](public.erased_selection_counts.md) |  |  |
| name | text |  | false |  |  |  |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| require_staff_two_factor | boolean | true | false |  |  | Organization policy: staff sign-ins must have TOTP registered before company surfaces open (enforced by the staff session gate). Default enforce (secure by default) — an org admin can still opt out via the org settings toggle; existing rows were never backfilled (the migration is SET DEFAULT only). |
| first_publication_at | timestamp with time zone |  | true |  |  | When this organization first put any job on the market. Written once, by the trigger on `jobs`. Null means no publication yet, or unknown when `publication_history_known` is false. |
| first_publication_job_id | uuid |  | true |  |  | The job of that first publication. No foreign key, so the ID remains after the job is deleted. |
| publication_history_known | boolean | true | false |  |  | True if the database has watched this organization's publications since the row was inserted. False marks a row older than the record: its first publication stays unknown. |
| name_request_stage | text |  | true |  |  | The stage of a selection at which matchwire asks a candidate for the name on this organization's behalf (ADR-0163). Null asks only at the offer. The value only files a sharing request: it opens nothing, and no posting, selection step or eligibility rule reads it. Written only by `setSharingRequestStages`. |
| contact_request_stage | text |  | true |  |  | The same for contact details: one stage for the email address and the phone number. Null asks only when an interview is confirmed. |

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Overview](viewpoint-overview.md) | The tables that carry a hire between a company and a person, from a job to an evaluated interview.<br /> |
| [Organization](viewpoint-organization.md) | An employer with its profile and people, and the settings and sources its jobs draw on.<br /> |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| organizations_contact_request_stage_check | CHECK | CHECK (((contact_request_stage IS NULL) OR (contact_request_stage = ANY (ARRAY['match'::text, 'scheduling'::text])))) |
| organizations_first_publication_known_check | CHECK | CHECK ((publication_history_known OR (first_publication_at IS NULL))) |
| organizations_first_publication_pair_check | CHECK | CHECK (((first_publication_at IS NULL) = (first_publication_job_id IS NULL))) |
| organizations_name_request_stage_check | CHECK | CHECK (((name_request_stage IS NULL) OR (name_request_stage = ANY (ARRAY['match'::text, 'scheduling'::text, 'interview_passed'::text])))) |
| organizations_pkey | PRIMARY KEY | PRIMARY KEY (id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| organizations_pkey | CREATE UNIQUE INDEX organizations_pkey ON public.organizations USING btree (id) |
| organizations_name_trgm_idx | CREATE INDEX organizations_name_trgm_idx ON public.organizations USING gin (name gin_trgm_ops) |
| organizations_name_core_idx | CREATE INDEX organizations_name_core_idx ON public.organizations USING btree (mw_company_name_core(name)) |

## Relations

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"organizations" ||--o{ "jobs" : ""
"organizations" ||--o{ "interests" : ""
"organizations" ||--o{ "match_outcomes" : ""
"organizations" ||--o{ "consent_records" : ""
"organizations" ||--o{ "disclosure_events" : ""
"organizations" ||--o{ "messages" : ""
"organizations" ||--o{ "thread_participants" : ""
"organizations" ||--o{ "threads" : ""
"organizations" ||--o{ "job_versions" : ""
"organizations" ||--o{ "candidacies" : ""
"organizations" ||--o{ "requisitions" : ""
"organizations" ||--o{ "interview_slots" : ""
"organizations" ||--o{ "thread_workstates" : ""
"organizations" ||--o{ "org_memberships" : ""
"organizations" ||--o{ "talent_pool_members" : ""
"organizations" ||--o{ "talent_pools" : ""
"organizations" ||--o{ "candidate_evaluations" : ""
"organizations" ||--o{ "employments" : ""
"organizations" ||--o{ "trusted_issuers" : ""
"organizations" ||--o{ "org_staff_invitations" : ""
"organizations" ||--o{ "staff_auth_users" : ""
"organizations" ||--o{ "evaluation_request_items" : ""
"organizations" ||--o{ "evaluation_requests" : ""
"organizations" ||--o{ "delegation_consumptions" : ""
"organizations" ||--o{ "agent_activity_events" : ""
"organizations" ||--o| "organization_profiles" : ""
"organizations" ||--o{ "job_briefs" : ""
"organizations" ||--o{ "job_staff_assignments" : ""
"organizations" ||--o{ "organization_import_sources" : ""
"organizations" ||--o{ "employer_ask_responses" : ""
"organizations" ||--o{ "impressions" : ""
"organizations" ||--o{ "candidacy_transitions" : ""
"organizations" ||--o{ "notification_deliveries" : ""
"organizations" ||--o{ "staff_auth_sso_providers" : ""
"organizations" ||--o{ "candidate_job_assessments" : ""
"organizations" ||--o{ "interview_confirmations" : ""
"organizations" ||--o{ "job_brief_criteria" : ""
"organizations" ||--o{ "job_brief_versions" : ""
"organizations" ||--o{ "job_fit_reports" : ""
"organizations" |o--o{ "candidate_refusals" : ""
"organizations" ||--o{ "match_declines" : ""
"organizations" ||--o{ "job_brief_revision_proposals" : ""
"organizations" ||--o{ "organization_brief_default_versions" : ""
"organizations" ||--o| "organization_brief_defaults" : ""
"organizations" ||--o{ "organization_source_connections" : ""
"organizations" |o--o{ "material_consent_records" : ""
"organizations" ||--o{ "material_requests" : ""
"organizations" ||--o{ "job_evaluation_forms" : ""
"organizations" ||--o{ "match_rankings" : ""
"organizations" ||--o{ "candidacy_decision_records" : ""
"organizations" ||--o{ "contact_share_records" : ""
"organizations" ||--o{ "organization_known_names" : ""
"organizations" ||--o{ "candidate_refusal_suggestion_dismissals" : ""
"organizations" ||--o{ "job_external_publications" : ""
"organizations" ||--o{ "job_external_publication_changes" : ""
"organizations" ||--o{ "job_conditions" : ""
"organizations" ||--o{ "thread_topics" : ""
"organizations" ||--o{ "agreements" : ""
"organizations" ||--o{ "proposal_requests" : ""
"organizations" ||--o{ "job_publication_outbox" : ""
"organizations" ||--o{ "match_cards" : ""
"organizations" ||--o{ "job_publication_deliveries" : ""
"organizations" ||--o{ "erased_selection_counts" : ""
"organizations" {
  first_publication_job_id jobs
}
"jobs" {
  organization_id organizations FK
}
"interests" {
  organization_id organizations FK
  actor_token persons
  person_token persons
  job_id jobs
}
"match_outcomes" {
  organization_id organizations FK
  person_token persons
  job_id jobs
  agreement_id agreements
}
"consent_records" {
  person_token persons
  grantee_organization_id organizations FK
}
"disclosure_events" {
  person_token persons
  grantee_organization_id organizations FK
  material_id profile_import_sources
}
"messages" {
  organization_id organizations FK
  thread_id threads FK
  sender_person_id persons FK
}
"thread_participants" {
  organization_id organizations FK
  thread_id threads FK
  person_id persons FK
}
"threads" {
  organization_id organizations FK
  subject_ref by_subject_kind
}
"job_versions" {
  organization_id organizations FK
  job_id jobs FK
}
"candidacies" {
  organization_id organizations FK
  requisition_id requisitions FK
  person_id persons FK
}
"requisitions" {
  organization_id organizations FK
  job_id jobs FK
  agreement_id agreements FK
}
"interview_slots" {
  organization_id organizations FK
  candidacy_id candidacies FK
  confirmed_by_person_id persons FK
  cancelled_by_person_id persons FK
}
"thread_workstates" {
  organization_id organizations FK
  thread_id threads FK
  assignee_person_id persons FK
}
"org_memberships" {
  organization_id organizations FK
  person_id persons FK
}
"talent_pool_members" {
  organization_id organizations FK
  pool_id talent_pools FK
  person_id persons FK
}
"talent_pools" {
  organization_id organizations FK
  job_id jobs FK
}
"candidate_evaluations" {
  organization_id organizations FK
  person_id persons FK
}
"employments" {
  person_id persons FK
  organization_id organizations FK
  candidacy_id candidacies FK
}
"trusted_issuers" {
  organization_id organizations FK
}
"org_staff_invitations" {
  organization_id organizations FK
  invited_by_person_id persons FK
}
"staff_auth_users" {
  person_id persons FK
  organization_id organizations FK
}
"evaluation_request_items" {
  organization_id organizations FK
  request_id evaluation_requests FK
  person_id persons FK
}
"evaluation_requests" {
  organization_id organizations FK
  job_id jobs FK
  requester_person_id persons FK
  evaluator_person_id persons FK
  interview_slot_id interview_slots FK
  agreement_id agreements FK
}
"delegation_consumptions" {
  organization_id organizations FK
  delegation_id candidate_standing_delegations
  person_token persons
  job_id jobs
  agreement_id agreements
}
"agent_activity_events" {
  organization_id organizations FK
  person_token persons
  job_id jobs
}
"organization_profiles" {
  organization_id organizations FK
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
"impressions" {
  organization_id organizations FK
  occurred_at timestamptz PK
  viewer_token persons
  item_ref jobs_or_persons
}
"candidacy_transitions" {
  organization_id organizations FK
  occurred_at timestamptz PK
  candidacy_id candidacies
  subject_token persons
  job_id jobs
  actor_token persons
  agreement_id agreements
}
"notification_deliveries" {
  occurred_at timestamptz PK
  recipient_token persons
  subject_ref by_subject_kind
  organization_id organizations FK
  job_id jobs
  seat_job_id jobs
  seat_agreement_id agreements
}
"staff_auth_sso_providers" {
  user_id staff_auth_users FK
  organization_id organizations FK
}
"candidate_job_assessments" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
}
"interview_confirmations" {
  organization_id organizations FK
  job_id jobs
  candidacy_ref candidacies
  agreement_id agreements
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
"candidate_refusals" {
  person_id persons FK
  refused_org_id organizations FK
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
"organization_brief_default_versions" {
  organization_id organizations FK
}
"organization_brief_defaults" {
  organization_id organizations FK
}
"organization_source_connections" {
  organization_id organizations FK
}
"material_consent_records" {
  person_token persons
  material_id profile_import_sources
  grantee_organization_id organizations FK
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
"contact_share_records" {
  person_token persons
  grantee_organization_id organizations FK
}
"organization_known_names" {
  organization_id organizations FK
}
"candidate_refusal_suggestion_dismissals" {
  person_id persons FK
  dismissed_org_id organizations FK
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
"thread_topics" {
  organization_id organizations FK
  thread_id threads FK
  ref jobs_or_agreements
}
"agreements" {
  organization_id organizations FK
  person_id persons FK
  thread_id threads FK
  recorded_by_person_id persons FK
}
"proposal_requests" {
  organization_id organizations FK
  person_id persons FK
  thread_id threads FK
}
"job_publication_outbox" {
  job_id jobs
  organization_id organizations FK
}
"match_cards" {
  person_id persons FK
  job_id jobs FK
  organization_id organizations FK
}
"job_publication_deliveries" {
  destination text PK
  job_id jobs PK
  public_version integer PK
  organization_id organizations FK
}
"erased_selection_counts" {
  organization_id organizations PK, FK
  requisition_id requisitions PK, FK
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
