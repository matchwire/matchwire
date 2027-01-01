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
erDiagram

"public.jobs" }o--|| "public.organizations" : ""
"public.interests" }o--|| "public.organizations" : ""
"public.match_outcomes" }o--|| "public.organizations" : ""
"public.consent_records" }o--|| "public.organizations" : ""
"public.disclosure_events" }o--|| "public.organizations" : ""
"public.messages" }o--|| "public.organizations" : ""
"public.thread_participants" }o--|| "public.organizations" : ""
"public.threads" }o--|| "public.organizations" : ""
"public.job_versions" }o--|| "public.organizations" : ""
"public.candidacies" }o--|| "public.organizations" : ""
"public.requisitions" }o--|| "public.organizations" : ""
"public.interview_slots" }o--|| "public.organizations" : ""
"public.thread_workstates" }o--|| "public.organizations" : ""
"public.org_memberships" }o--|| "public.organizations" : ""
"public.talent_pool_members" }o--|| "public.organizations" : ""
"public.talent_pools" }o--|| "public.organizations" : ""
"public.candidate_evaluations" }o--|| "public.organizations" : ""
"public.employments" }o--|| "public.organizations" : ""
"public.trusted_issuers" }o--|| "public.organizations" : ""
"public.org_staff_invitations" }o--|| "public.organizations" : ""
"public.staff_auth_users" }o--|| "public.organizations" : ""
"public.evaluation_request_items" }o--|| "public.organizations" : ""
"public.evaluation_requests" }o--|| "public.organizations" : ""
"public.delegation_consumptions" }o--|| "public.organizations" : ""
"public.agent_activity_events" }o--|| "public.organizations" : ""
"public.organization_profiles" |o--|| "public.organizations" : ""
"public.job_briefs" }o--|| "public.organizations" : ""
"public.job_staff_assignments" }o--|| "public.organizations" : ""
"public.organization_import_sources" }o--|| "public.organizations" : ""
"public.employer_ask_responses" }o--|| "public.organizations" : ""
"public.impressions" }o--|| "public.organizations" : ""
"public.candidacy_transitions" }o--|| "public.organizations" : ""
"public.notification_deliveries" }o--|| "public.organizations" : ""
"public.staff_auth_sso_providers" }o--|| "public.organizations" : ""
"public.candidate_job_assessments" }o--|| "public.organizations" : ""
"public.interview_confirmations" }o--|| "public.organizations" : ""
"public.job_brief_criteria" }o--|| "public.organizations" : ""
"public.job_brief_versions" }o--|| "public.organizations" : ""
"public.job_fit_reports" }o--|| "public.organizations" : ""
"public.candidate_refusals" }o--o| "public.organizations" : ""
"public.match_declines" }o--|| "public.organizations" : ""
"public.job_brief_revision_proposals" }o--|| "public.organizations" : ""
"public.organization_brief_default_versions" }o--|| "public.organizations" : ""
"public.organization_brief_defaults" |o--|| "public.organizations" : ""
"public.organization_source_connections" }o--|| "public.organizations" : ""
"public.material_consent_records" }o--o| "public.organizations" : ""
"public.material_requests" }o--|| "public.organizations" : ""
"public.job_evaluation_forms" }o--|| "public.organizations" : ""
"public.match_rankings" }o--|| "public.organizations" : ""
"public.candidacy_decision_records" }o--|| "public.organizations" : ""
"public.contact_share_records" }o--|| "public.organizations" : ""
"public.organization_known_names" }o--|| "public.organizations" : ""
"public.candidate_refusal_suggestion_dismissals" }o--|| "public.organizations" : ""
"public.job_external_publications" }o--|| "public.organizations" : ""
"public.job_external_publication_changes" }o--|| "public.organizations" : ""
"public.job_conditions" }o--|| "public.organizations" : ""
"public.thread_topics" }o--|| "public.organizations" : ""
"public.agreements" }o--|| "public.organizations" : ""
"public.proposal_requests" }o--|| "public.organizations" : ""
"public.job_publication_outbox" }o--|| "public.organizations" : ""
"public.match_cards" }o--|| "public.organizations" : ""
"public.job_publication_deliveries" }o--|| "public.organizations" : ""
"public.erased_selection_counts" }o--|| "public.organizations" : ""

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
"public.interests" {
  uuid id
  uuid organization_id FK
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid actor_token
  text direction
  uuid person_token
  uuid job_id
  text kind
  text rationale
  text note
}
"public.match_outcomes" {
  uuid id
  uuid organization_id FK
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  uuid job_id
  text kind
  jsonb detail
  uuid agreement_id
}
"public.consent_records" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  uuid grantee_organization_id FK
  text kind
  text level
  text grant_trigger
  text end_trigger
}
"public.disclosure_events" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  uuid grantee_organization_id FK
  uuid material_id
  text material_action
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
"public.threads" {
  uuid id
  uuid organization_id FK
  text subject_kind
  uuid subject_ref
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  timestamp_with_time_zone closed_at
}
"public.job_versions" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  integer version
  jsonb posting
  timestamp_with_time_zone created_at
}
"public.candidacies" {
  uuid id
  uuid organization_id FK
  uuid requisition_id FK
  uuid person_id FK
  text state
  integer profile_version
  timestamp_with_time_zone applied_at
  timestamp_with_time_zone state_changed_at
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
"public.interview_slots" {
  uuid id
  uuid organization_id FK
  uuid candidacy_id FK
  timestamp_with_time_zone starts_at
  timestamp_with_time_zone ends_at
  text status
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text candidate_response
  timestamp_with_time_zone responded_at
  uuid confirmed_by_person_id FK
  timestamp_with_time_zone confirmed_at
  uuid cancelled_by_person_id FK
  timestamp_with_time_zone cancelled_at
  text candidate_verdict
  timestamp_with_time_zone candidate_verdict_at
  text employer_verdict
  timestamp_with_time_zone employer_verdict_at
  integer debrief_reminder_count
  timestamp_with_time_zone debrief_last_reminded_at
  jsonb contact
  text cancelled_by
  text candidate_availability_note
  timestamp_with_time_zone candidate_availability_registered_at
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
"public.org_memberships" {
  uuid id
  uuid organization_id FK
  uuid person_id FK
  text role
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  timestamp_with_time_zone onboarded_at
}
"public.talent_pool_members" {
  uuid id
  uuid organization_id FK
  uuid pool_id FK
  uuid person_id FK
  text source
  timestamp_with_time_zone created_at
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
"public.candidate_evaluations" {
  uuid id
  uuid organization_id FK
  uuid person_id FK
  text grade
  text note
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.employments" {
  uuid id
  uuid person_id FK
  uuid organization_id FK
  uuid candidacy_id FK
  text title
  text employment_type
  date start_date
  date end_date
  text state
  text source
  text end_reason
  timestamp_with_time_zone created_at
}
"public.trusted_issuers" {
  uuid id
  uuid organization_id FK
  text issuer_ref
  text display_name
  text trust_level
  timestamp_with_time_zone created_at
}
"public.org_staff_invitations" {
  uuid id
  uuid organization_id FK
  text email
  text role
  text token_hash
  uuid invited_by_person_id FK
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone accepted_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text token_sealed
}
"public.staff_auth_users" {
  uuid id
  text name
  text email
  boolean email_verified
  text image
  boolean two_factor_enabled
  uuid person_id FK
  uuid organization_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  boolean require_password_change
}
"public.evaluation_request_items" {
  uuid id
  uuid organization_id FK
  uuid request_id FK
  uuid person_id FK
  timestamp_with_time_zone created_at
  text grade
  jsonb aspect_answers
  text note
  timestamp_with_time_zone evaluated_at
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
"public.delegation_consumptions" {
  uuid id
  uuid organization_id FK
  uuid delegation_id
  uuid person_token
  uuid job_id
  text tool_name
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  text provenance
  uuid agreement_id
}
"public.agent_activity_events" {
  uuid id
  uuid organization_id FK
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  text kind
  uuid job_id
}
"public.organization_profiles" {
  uuid id
  uuid organization_id FK
  jsonb profile
  timestamp_with_time_zone created_at
  integer version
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
"public.impressions" {
  uuid id
  uuid organization_id FK
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid viewer_token
  text item_kind
  uuid item_ref
  text surface
  integer rank
  text set_hash
  text ranker_version
  real score
  jsonb context
}
"public.candidacy_transitions" {
  uuid id
  uuid organization_id FK
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid candidacy_id
  uuid subject_token
  uuid job_id
  text from_state
  text to_state
  uuid actor_token
  uuid agreement_id
}
"public.notification_deliveries" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid recipient_token
  text kind
  text channel
  text subject_kind
  text subject_ref
  text dedupe_key
  uuid organization_id FK
  uuid job_id
  uuid seat_job_id
  uuid seat_agreement_id
  text addressed_to
}
"public.staff_auth_sso_providers" {
  uuid id
  text issuer
  text domain
  text oidc_config
  text saml_config
  uuid user_id FK
  text provider_id
  uuid organization_id FK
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
"public.interview_confirmations" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid organization_id FK
  uuid job_id
  uuid candidacy_ref
  uuid agreement_id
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
"public.candidate_refusals" {
  uuid id
  uuid person_id FK
  uuid refused_org_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone revoked_at
  text company_name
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
"public.organization_brief_default_versions" {
  uuid id
  uuid organization_id FK
  integer version
  jsonb doc
  timestamp_with_time_zone created_at
}
"public.organization_brief_defaults" {
  uuid id
  uuid organization_id FK
  jsonb doc
  integer version
  timestamp_with_time_zone created_at
}
"public.organization_source_connections" {
  uuid id
  uuid organization_id FK
  text provider
  text access_token
  text refresh_token
  timestamp_with_time_zone access_token_expires_at
  text scope
  text account_label
  timestamp_with_time_zone invalid_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.material_consent_records" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  uuid material_id
  text kind
  text policy
  uuid grantee_organization_id FK
  text grant_trigger
  text end_trigger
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
"public.contact_share_records" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  uuid grantee_organization_id FK
  text subject
  text grant_trigger
}
"public.organization_known_names" {
  uuid id
  uuid organization_id FK
  text name
  timestamp_with_time_zone created_at
}
"public.candidate_refusal_suggestion_dismissals" {
  uuid id
  uuid person_id FK
  uuid dismissed_org_id FK
  timestamp_with_time_zone dismissed_at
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
"public.job_publication_outbox" {
  bigint id
  uuid job_id
  uuid organization_id FK
  integer public_version
  text kind
  timestamp_with_time_zone occurred_at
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
"public.job_publication_deliveries" {
  text destination
  uuid job_id
  integer public_version
  uuid organization_id FK
  text notification
  text status
  text last_outcome
  integer attempts
  timestamp_with_time_zone next_attempt_at
  timestamp_with_time_zone accepted_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.erased_selection_counts" {
  uuid organization_id FK
  uuid requisition_id FK
  integer activity_count
  integer funnel_count
  timestamp_with_time_zone__ deadlines
  timestamp_with_time_zone created_at
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
