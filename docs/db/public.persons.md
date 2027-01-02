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
| [Overview](viewpoint-overview.md) | The tables that carry a hire between a company and a person, from a job to an evaluated interview.<br /> |
| [Matching and search](viewpoint-matching.md) | What was shown to whom and how each side answered, plus the embeddings and vocabularies that search reads.<br /> |
| [Candidate](viewpoint-candidate.md) | What a person keeps about themselves, and what they consented to, disclosed and delegated.<br /> |
| [Notifications and usage](viewpoint-notifications.md) | What was sent to a person on each channel, and the daily counts of what sending and model calls cost.<br /> |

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
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"profile_versions" }o--|| "persons" : ""
"restricted.protected_attributes" }o--|| "persons" : ""
"messages" }o--|| "persons" : ""
"thread_participants" }o--|| "persons" : ""
"candidacies" }o--|| "persons" : ""
"interview_slots" }o--o| "persons" : ""
"interview_slots" }o--o| "persons" : ""
"thread_workstates" }o--o| "persons" : ""
"org_memberships" }o--|| "persons" : ""
"talent_pool_members" }o--|| "persons" : ""
"candidate_evaluations" }o--|| "persons" : ""
"employments" }o--|| "persons" : ""
"candidate_auth_users" }o--|| "persons" : ""
"org_staff_invitations" }o--|| "persons" : ""
"staff_auth_users" }o--|| "persons" : ""
"evaluation_request_items" }o--|| "persons" : ""
"evaluation_requests" }o--|| "persons" : ""
"evaluation_requests" }o--o| "persons" : ""
"availability_slots" }o--|| "persons" : ""
"candidate_standing_delegations" }o--|| "persons" : ""
"profile_import_sources" }o--|| "persons" : ""
"suggestion_dismissals" }o--|| "persons" : ""
"job_staff_assignments" }o--|| "persons" : ""
"notification_preferences" }o--|| "persons" : ""
"push_subscriptions" }o--|| "persons" : ""
"candidate_job_assessments" }o--|| "persons" : ""
"job_fit_reports" }o--|| "persons" : ""
"candidate_refusals" }o--|| "persons" : ""
"match_declines" }o--o| "persons" : ""
"match_declines" }o--|| "persons" : ""
"match_declines" }o--o| "persons" : ""
"material_requests" }o--|| "persons" : ""
"material_requests" }o--o| "persons" : ""
"candidate_private_conditions" }o--|| "persons" : ""
"condition_compile_residues" }o--|| "persons" : ""
"person_calendar_connections" }o--|| "persons" : ""
"match_rankings" }o--|| "persons" : ""
"person_webhook_endpoints" }o--|| "persons" : ""
"candidacy_decision_records" }o--|| "persons" : ""
"frame_consultation_dismissals" }o--|| "persons" : ""
"sms_spend_ledger" }o--|| "persons" : ""
"phone_verification_requests" }o--|| "persons" : ""
"candidate_refusal_suggestion_dismissals" }o--|| "persons" : ""
"agreements" }o--o| "persons" : ""
"agreements" }o--o| "persons" : ""
"proposal_requests" }o--|| "persons" : ""
"match_cards" }o--|| "persons" : ""
"sms_code_sends" }o--|| "persons" : ""
"drafting_instructions" }o--|| "persons" : ""
"conversation_reply_drafts" }o--|| "persons" : ""
"conversation_asked_facts" }o--|| "persons" : ""
"interest_note_drafts" }o--|| "persons" : ""
"reply_assist_consents" }o--|| "persons" : ""
"persons" {
}
"profile_versions" {
  person_id persons FK
}
"restricted.protected_attributes" {
  person_id persons FK
  consent_ref consent_records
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
"candidacies" {
  organization_id organizations FK
  requisition_id requisitions FK
  person_id persons FK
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
"candidate_evaluations" {
  organization_id organizations FK
  person_id persons FK
}
"employments" {
  person_id persons FK
  organization_id organizations FK
  candidacy_id candidacies FK
}
"candidate_auth_users" {
  person_id persons FK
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
"availability_slots" {
  person_id persons FK
}
"candidate_standing_delegations" {
  person_id persons FK
}
"profile_import_sources" {
  person_id persons FK
}
"suggestion_dismissals" {
  person_id persons FK
}
"job_staff_assignments" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
}
"notification_preferences" {
  person_id persons FK
}
"push_subscriptions" {
  person_id persons FK
}
"candidate_job_assessments" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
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
"material_requests" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
  requested_by_person_id persons FK
  resolved_material_id profile_import_sources
  agreement_id agreements FK
}
"candidate_private_conditions" {
  person_id persons FK
}
"condition_compile_residues" {
  person_id persons FK
}
"person_calendar_connections" {
  person_id persons FK
}
"match_rankings" {
  organization_id organizations FK
  person_id persons FK
  job_id jobs FK
}
"person_webhook_endpoints" {
  person_id persons FK
  registered_client_id candidate_auth_oauth_clients
}
"candidacy_decision_records" {
  organization_id organizations FK
  candidacy_id candidacies FK
  job_id jobs FK
  person_id persons FK
  agreement_id agreements FK
}
"frame_consultation_dismissals" {
  person_id persons FK
}
"sms_spend_ledger" {
  person_id persons FK
}
"phone_verification_requests" {
  person_id persons FK
}
"candidate_refusal_suggestion_dismissals" {
  person_id persons FK
  dismissed_org_id organizations FK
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
"match_cards" {
  person_id persons FK
  job_id jobs FK
  organization_id organizations FK
}
"sms_code_sends" {
  person_id persons FK
}
"drafting_instructions" {
  person_id persons FK
}
"conversation_reply_drafts" {
  thread_id threads FK
  person_id persons FK
  message_id messages FK
}
"conversation_asked_facts" {
  thread_id threads FK
  person_id persons FK
  message_id messages FK
}
"interest_note_drafts" {
  person_id persons FK
  job_id jobs FK
}
"reply_assist_consents" {
  person_id persons FK
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
