# public.persons

## Description

A human. The single owner of PII (name/email/resume). `subjectToken` is the ONLY handle the append-only capture layer may use — deliberately distinct from `id` so erasing the person destroys the token↔person mapping and capture rows become unlinkable pseudonymous events (see `deletePerson`).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false | [public.profile_versions](public.profile_versions.md) [restricted.protected_attributes](restricted.protected_attributes.md) [public.messages](public.messages.md) [public.thread_participants](public.thread_participants.md) [public.candidacies](public.candidacies.md) [public.interview_slots](public.interview_slots.md) [public.thread_workstates](public.thread_workstates.md) [public.org_memberships](public.org_memberships.md) [public.talent_pool_members](public.talent_pool_members.md) [public.candidate_evaluations](public.candidate_evaluations.md) [public.employments](public.employments.md) [public.candidate_auth_users](public.candidate_auth_users.md) [public.org_staff_invitations](public.org_staff_invitations.md) [public.staff_auth_users](public.staff_auth_users.md) [public.evaluation_request_items](public.evaluation_request_items.md) [public.evaluation_requests](public.evaluation_requests.md) [public.availability_slots](public.availability_slots.md) [public.candidate_standing_delegations](public.candidate_standing_delegations.md) [public.profile_import_sources](public.profile_import_sources.md) [public.suggestion_dismissals](public.suggestion_dismissals.md) [public.job_staff_assignments](public.job_staff_assignments.md) [public.notification_preferences](public.notification_preferences.md) [public.push_subscriptions](public.push_subscriptions.md) [public.candidate_job_assessments](public.candidate_job_assessments.md) [public.job_fit_reports](public.job_fit_reports.md) [public.candidate_refusals](public.candidate_refusals.md) [public.match_declines](public.match_declines.md) [public.material_requests](public.material_requests.md) [public.candidate_private_conditions](public.candidate_private_conditions.md) [public.condition_compile_residues](public.condition_compile_residues.md) [public.person_calendar_connections](public.person_calendar_connections.md) [public.match_rankings](public.match_rankings.md) [public.person_webhook_endpoints](public.person_webhook_endpoints.md) [public.candidacy_decision_records](public.candidacy_decision_records.md) [public.frame_consultation_dismissals](public.frame_consultation_dismissals.md) [public.sms_spend_ledger](public.sms_spend_ledger.md) [public.phone_verification_requests](public.phone_verification_requests.md) [public.candidate_refusal_suggestion_dismissals](public.candidate_refusal_suggestion_dismissals.md) [public.agreements](public.agreements.md) [public.proposal_requests](public.proposal_requests.md) [public.match_cards](public.match_cards.md) [public.sms_code_sends](public.sms_code_sends.md) [public.drafting_instructions](public.drafting_instructions.md) [public.conversation_reply_drafts](public.conversation_reply_drafts.md) [public.conversation_asked_facts](public.conversation_asked_facts.md) [public.interest_note_drafts](public.interest_note_drafts.md) [public.reply_assist_consents](public.reply_assist_consents.md) |  |  |
| subject_token | uuid | gen_random_uuid() | false |  |  |  |
| name | text |  | false |  |  |  |
| email | text |  | true |  |  |  |
| resume | jsonb |  | false |  |  | Canonical profile contract negotiated by the candidate AI. |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| time_zone | text |  | true |  |  | The person's IANA time zone is a setting, not part of the profile contract (never inside `resume`; no CANDIDATE_PROFILE_VERSION bump). NULL = the display layer infers from the device. Validated at the write choke point (`setPersonTimeZone`) with `timeZoneSchema`. |
| onboarded_at | timestamp with time zone |  | true |  |  | When the person completed the first-run onboarding. This is a setting, not part of the profile contract (never inside `resume`; no CANDIDATE_PROFILE_VERSION bump). NULL means not yet onboarded (the redirect-guard chain pulls them into the linear profile→conditions→ready flow). Set once, idempotently, at the write choke point (`markPersonOnboarded`) when the person selects Home on `/ready`; the first-pass time is preserved. |
| locale | text | 'en'::text | false |  |  | Explicit recipient locale is an erasable person setting, not profile/capture. Workers re-read it at send time; en is the product default for existing and newly-created people (ADR-0099). |
| avatar_ref | text |  | true |  |  | Stored-object key of the person's avatar ORIGINAL — a setting, not part of the profile contract (never inside `resume`; no CANDIDATE_PROFILE_VERSION bump). The stored bytes are client-produced and are delivered back to their owner ONLY (ADR-0157); employer-facing surfaces presign `avatar_display_ref` instead (ADR-0158). NULL = the initials chip. Swapped atomically at the write choke point (`setPersonAvatarRef`) with `avatarRefSchema`; erasure deletes the named objects fail-closed (`erasePerson`). |
| avatar_display_ref | text |  | true |  |  | Stored-object key of the WORKER-generated display raster (`person_avatar:render_display` — a square JPEG re-encode of `avatar_ref`), the ONLY avatar object employer-facing surfaces may presign (ADR-0158). Cleared in the SAME transaction as every `avatar_ref` swap, so non-NULL always means "derived from the current original"; NULL = the initials chip (render pending, spent, or no avatar). Written only by the settle choke (`setPersonAvatarDisplayRef`). |
| interview_lead_time_value | integer |  | true |  |  | Interview lead time, value half of the `{value, unit}` pair: how far ahead a proposed interview slot must start for the person's own screen to offer it as a choice while they have availability registered (the calendar hatches the period before that). Display only — it refuses no accept: the person's hand and their agent answer through the same choke with the same meaning. The entrusted coordinator answers only the slots that screen offers — on or after the boundary AND inside the registered availability, drawn in `time_zone` (UTC when unset) — a selection predicate, never a refusal. Both columns NULL = unset (readers apply the product default of 1 day). A setting, not part of the profile contract (never inside `resume`; no CANDIDATE_PROFILE_VERSION bump). Validated at the write choke point (`setPersonInterviewLeadTime`) with `interviewLeadTimeSchema`; the CHECKs mirror it. |
| interview_lead_time_unit | text |  | true |  |  | Interview lead time, unit half of the `{value, unit}` pair: 'day' counts calendar days in the person's time zone (the boundary lands on a local midnight), 'hour' counts rolling hours from now. Always set and cleared together with the value column. |
| phone | text |  | true |  |  | Verified phone number in E.164 — the account's ONE number (D-011), a setting, not part of the profile contract (never inside `resume`; no CANDIDATE_PROFILE_VERSION bump). Only a completed 6-digit SMS verification writes it (D-008) at the write choke (`phone-verification.ts`); in-flight numbers live in `phone_verification_requests` only. NULL = no number registered. |
| phone_contact_use | boolean | false | false |  |  | Whether the number may be used as a contact channel (true) or is auth-only (false). The value is the entry lane's declaration (D-012), applied atomically when verification consumes; promotable to true later without re-verification (D-018). |

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Candidate profile](viewpoint-candidate-profile.md) | The person and everything they own about themselves — versioned profile, declared availability, calendar connections, verified claims, and the restricted-schema table that holds protected attributes.<br /> |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| persons_email_length_check | CHECK | CHECK ((char_length(email) <= 254)) |
| persons_interview_lead_time_pair_check | CHECK | CHECK (((interview_lead_time_value IS NULL) = (interview_lead_time_unit IS NULL))) |
| persons_interview_lead_time_unit_check | CHECK | CHECK (((interview_lead_time_unit IS NULL) OR (interview_lead_time_unit = ANY (ARRAY['day'::text, 'hour'::text])))) |
| persons_interview_lead_time_value_check | CHECK | CHECK (((interview_lead_time_value IS NULL) OR ((interview_lead_time_value >= 0) AND (((interview_lead_time_unit = 'day'::text) AND (interview_lead_time_value <= 14)) OR ((interview_lead_time_unit = 'hour'::text) AND (interview_lead_time_value <= 336)))))) |
| persons_locale_length_check | CHECK | CHECK ((char_length(locale) <= 35)) |
| persons_phone_length_check | CHECK | CHECK ((char_length(phone) <= 16)) |
| persons_time_zone_length_check | CHECK | CHECK ((char_length(time_zone) <= 64)) |
| persons_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| persons_subject_token_unique | UNIQUE | UNIQUE (subject_token) |
| persons_email_unique | UNIQUE | UNIQUE (email) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| persons_pkey | CREATE UNIQUE INDEX persons_pkey ON public.persons USING btree (id) |
| persons_subject_token_unique | CREATE UNIQUE INDEX persons_subject_token_unique ON public.persons USING btree (subject_token) |
| persons_desired_locations_idx | CREATE INDEX persons_desired_locations_idx ON public.persons USING gin (((resume -> 'desiredLocations'::text))) |
| persons_mobility_open_idx | CREATE INDEX persons_mobility_open_idx ON public.persons USING btree (((resume ->> 'mobility'::text))) WHERE ((resume ->> 'openToWork'::text))::boolean |
| persons_desired_occupations_idx | CREATE INDEX persons_desired_occupations_idx ON public.persons USING gin (((resume -> 'desiredOccupations'::text))) |
| persons_skill_names_idx | CREATE INDEX persons_skill_names_idx ON public.persons USING gin (mw_normalized_skill_names(resume)) |
| persons_updated_at_id_idx | CREATE INDEX persons_updated_at_id_idx ON public.persons USING btree (updated_at DESC NULLS LAST, id) |
| persons_email_unique | CREATE UNIQUE INDEX persons_email_unique ON public.persons USING btree (email) |
| persons_company_names_idx | CREATE INDEX persons_company_names_idx ON public.persons USING gin (mw_normalized_company_names(resume)) |
| persons_certificate_names_idx | CREATE INDEX persons_certificate_names_idx ON public.persons USING gin (mw_normalized_certificate_names(resume)) |

## Relations

```mermaid
erDiagram

"public.profile_versions" }o--|| "public.persons" : ""
"restricted.protected_attributes" }o--|| "public.persons" : ""
"public.messages" }o--|| "public.persons" : ""
"public.thread_participants" }o--|| "public.persons" : ""
"public.candidacies" }o--|| "public.persons" : ""
"public.interview_slots" }o--o| "public.persons" : ""
"public.interview_slots" }o--o| "public.persons" : ""
"public.thread_workstates" }o--o| "public.persons" : ""
"public.org_memberships" }o--|| "public.persons" : ""
"public.talent_pool_members" }o--|| "public.persons" : ""
"public.candidate_evaluations" }o--|| "public.persons" : ""
"public.employments" }o--|| "public.persons" : ""
"public.candidate_auth_users" }o--|| "public.persons" : ""
"public.org_staff_invitations" }o--|| "public.persons" : ""
"public.staff_auth_users" }o--|| "public.persons" : ""
"public.evaluation_request_items" }o--|| "public.persons" : ""
"public.evaluation_requests" }o--|| "public.persons" : ""
"public.evaluation_requests" }o--o| "public.persons" : ""
"public.availability_slots" }o--|| "public.persons" : ""
"public.candidate_standing_delegations" }o--|| "public.persons" : ""
"public.profile_import_sources" }o--|| "public.persons" : ""
"public.suggestion_dismissals" }o--|| "public.persons" : ""
"public.job_staff_assignments" }o--|| "public.persons" : ""
"public.notification_preferences" }o--|| "public.persons" : ""
"public.push_subscriptions" }o--|| "public.persons" : ""
"public.candidate_job_assessments" }o--|| "public.persons" : ""
"public.job_fit_reports" }o--|| "public.persons" : ""
"public.candidate_refusals" }o--|| "public.persons" : ""
"public.match_declines" }o--o| "public.persons" : ""
"public.match_declines" }o--|| "public.persons" : ""
"public.match_declines" }o--o| "public.persons" : ""
"public.material_requests" }o--|| "public.persons" : ""
"public.material_requests" }o--o| "public.persons" : ""
"public.candidate_private_conditions" }o--|| "public.persons" : ""
"public.condition_compile_residues" }o--|| "public.persons" : ""
"public.person_calendar_connections" }o--|| "public.persons" : ""
"public.match_rankings" }o--|| "public.persons" : ""
"public.person_webhook_endpoints" }o--|| "public.persons" : ""
"public.candidacy_decision_records" }o--|| "public.persons" : ""
"public.frame_consultation_dismissals" }o--|| "public.persons" : ""
"public.sms_spend_ledger" }o--|| "public.persons" : ""
"public.phone_verification_requests" }o--|| "public.persons" : ""
"public.candidate_refusal_suggestion_dismissals" }o--|| "public.persons" : ""
"public.agreements" }o--o| "public.persons" : ""
"public.agreements" }o--o| "public.persons" : ""
"public.proposal_requests" }o--|| "public.persons" : ""
"public.match_cards" }o--|| "public.persons" : ""
"public.sms_code_sends" }o--|| "public.persons" : ""
"public.drafting_instructions" }o--|| "public.persons" : ""
"public.conversation_reply_drafts" }o--|| "public.persons" : ""
"public.conversation_asked_facts" }o--|| "public.persons" : ""
"public.interest_note_drafts" }o--|| "public.persons" : ""
"public.reply_assist_consents" }o--|| "public.persons" : ""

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
"public.profile_versions" {
  uuid id
  uuid person_id FK
  integer version
  jsonb resume
  timestamp_with_time_zone created_at
}
"restricted.protected_attributes" {
  uuid id
  uuid person_id FK
  text kind
  jsonb value
  text consent_ref
  timestamp_with_time_zone collected_at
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
"public.candidate_auth_users" {
  uuid id
  text name
  text email
  boolean email_verified
  text image
  uuid person_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  boolean two_factor_enabled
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
"public.availability_slots" {
  uuid id
  uuid person_id FK
  timestamp_with_time_zone starts_at
  timestamp_with_time_zone ends_at
  text source
  timestamp_with_time_zone created_at
}
"public.candidate_standing_delegations" {
  uuid id
  uuid person_id FK
  text verb
  timestamp_with_time_zone revoked_at
}
"public.profile_import_sources" {
  uuid id
  uuid person_id FK
  text kind
  text ref
  text label
  text status
  text error
  jsonb draft
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text stage
  text thumbnail_ref
  text thumbnail_status
  text content
}
"public.suggestion_dismissals" {
  uuid id
  uuid person_id FK
  text rule_key
  text source_ref
  text kind
  timestamp_with_time_zone dismissed_at
}
"public.job_staff_assignments" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid person_id FK
  text role
  timestamp_with_time_zone created_at
}
"public.notification_preferences" {
  uuid id
  uuid person_id FK
  text kind
  text channel
  boolean enabled
  timestamp_with_time_zone created_at
}
"public.push_subscriptions" {
  uuid id
  uuid person_id FK
  text endpoint
  text p256dh
  text auth
  text user_agent
  timestamp_with_time_zone last_used_at
  timestamp_with_time_zone disabled_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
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
"public.candidate_private_conditions" {
  uuid id
  uuid person_id FK
  text text
  integer position
  text classification
  boolean enabled
  jsonb rule
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.condition_compile_residues" {
  uuid id
  uuid person_id FK
  text fragment
  text kind
  jsonb concept_tags
  text digest
  timestamp_with_time_zone created_at
}
"public.person_calendar_connections" {
  uuid id
  uuid person_id FK
  text provider
  text external_account_id
  text account_email
  text access_token
  text refresh_token
  timestamp_with_time_zone access_token_expires_at
  text scope
  timestamp_with_time_zone invalid_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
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
"public.person_webhook_endpoints" {
  uuid id
  uuid person_id FK
  text url
  text secret
  text__ kinds
  boolean active
  timestamp_with_time_zone auto_disabled_at
  integer consecutive_failures
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text registered_client_id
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
"public.frame_consultation_dismissals" {
  uuid id
  uuid person_id FK
  text axis
  timestamp_with_time_zone dismissed_at
}
"public.sms_spend_ledger" {
  uuid id
  date day
  uuid person_id FK
  integer count
  timestamp_with_time_zone created_at
}
"public.phone_verification_requests" {
  uuid id
  uuid person_id FK
  text phone
  text code_hash
  boolean contact_use
  integer attempt_count
  integer resend_count
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone consumed_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.candidate_refusal_suggestion_dismissals" {
  uuid id
  uuid person_id FK
  uuid dismissed_org_id FK
  timestamp_with_time_zone dismissed_at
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
"public.sms_code_sends" {
  uuid id
  uuid person_id FK
  text purpose
  text provider_message_id
  text provider_status
  integer provider_error_code
  timestamp_with_time_zone provider_status_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.drafting_instructions" {
  uuid id
  uuid person_id FK
  text moment
  text instruction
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
"public.interest_note_drafts" {
  uuid id
  uuid person_id FK
  uuid job_id FK
  text body
  timestamp_with_time_zone generated_at
}
"public.reply_assist_consents" {
  uuid id
  uuid person_id FK
  text notice_version
  timestamp_with_time_zone granted_at
  timestamp_with_time_zone withdrawn_at
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
