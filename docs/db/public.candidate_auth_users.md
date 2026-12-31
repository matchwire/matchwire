# public.candidate_auth_users

## Description

The candidate realm's account row — one per signed-up candidate, linked to its `persons` anchor by `person_id`. Every other table in this block hangs off it.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false | [public.candidate_auth_accounts](public.candidate_auth_accounts.md) [public.candidate_auth_sessions](public.candidate_auth_sessions.md) [public.candidate_auth_oauth_access_tokens](public.candidate_auth_oauth_access_tokens.md) [public.candidate_auth_oauth_clients](public.candidate_auth_oauth_clients.md) [public.candidate_auth_oauth_consents](public.candidate_auth_oauth_consents.md) [public.candidate_auth_passkeys](public.candidate_auth_passkeys.md) [public.candidate_auth_two_factors](public.candidate_auth_two_factors.md) [public.candidate_auth_oauth_refresh_tokens](public.candidate_auth_oauth_refresh_tokens.md) |  |  |
| name | text |  | false |  |  |  |
| email | text |  | false |  |  |  |
| email_verified | boolean | false | false |  |  |  |
| image | text |  | true |  |  |  |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) |  |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| two_factor_enabled | boolean | false | true |  |  | twoFactor plugin user extension (field name: twoFactorEnabled) — candidate-chosen, never enforced (ADR-0098). |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| candidate_auth_users_email_length_check | CHECK | CHECK ((char_length(email) <= 254)) |
| candidate_auth_users_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| candidate_auth_users_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| candidate_auth_users_email_unique | UNIQUE | UNIQUE (email) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| candidate_auth_users_pkey | CREATE UNIQUE INDEX candidate_auth_users_pkey ON public.candidate_auth_users USING btree (id) |
| candidate_auth_users_email_unique | CREATE UNIQUE INDEX candidate_auth_users_email_unique ON public.candidate_auth_users USING btree (email) |
| candidate_auth_users_person_id_idx | CREATE INDEX candidate_auth_users_person_id_idx ON public.candidate_auth_users USING btree (person_id) |

## Relations

```mermaid
erDiagram

"public.candidate_auth_accounts" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_sessions" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_oauth_access_tokens" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_oauth_clients" }o--o| "public.candidate_auth_users" : ""
"public.candidate_auth_oauth_consents" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_passkeys" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_two_factors" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_oauth_refresh_tokens" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_users" }o--|| "public.persons" : ""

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
"public.candidate_auth_accounts" {
  uuid id
  text account_id
  text provider_id
  uuid user_id FK
  text access_token
  text refresh_token
  text id_token
  timestamp_with_time_zone access_token_expires_at
  timestamp_with_time_zone refresh_token_expires_at
  text scope
  text password
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.candidate_auth_sessions" {
  uuid id
  timestamp_with_time_zone expires_at
  text token
  text ip_address
  text user_agent
  uuid user_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  timestamp_with_time_zone last_verified_at
}
"public.candidate_auth_oauth_access_tokens" {
  uuid id
  text client_id FK
  uuid user_id FK
  text__ scopes
  timestamp_with_time_zone created_at
  text token
  uuid session_id FK
  text reference_id
  text authorization_code_id
  text__ resources
  text__ requested_user_info_claims
  uuid refresh_id FK
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone revoked
  jsonb confirmation
}
"public.candidate_auth_oauth_clients" {
  uuid id
  text name
  text icon
  jsonb metadata
  text client_id
  text client_secret
  boolean disabled
  uuid user_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text client_discovery_id
  boolean skip_consent
  boolean enable_end_session
  text subject_type
  text__ scopes
  text__ client_credentials_scopes
  text uri
  text__ contacts
  text tos
  text policy
  text software_id
  text software_version
  text software_statement
  text__ redirect_uris
  text__ post_logout_redirect_uris
  text backchannel_logout_uri
  boolean backchannel_logout_session_required
  text token_endpoint_auth_method
  text application_type
  text jwks
  text jwks_uri
  text__ grant_types
  text__ response_types
  boolean require_pkce
  boolean dpop_bound_access_tokens
  text reference_id
}
"public.candidate_auth_oauth_consents" {
  uuid id
  text client_id FK
  uuid user_id FK
  text__ scopes
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text reference_id
  text__ resources
  text__ requested_user_info_claims
}
"public.candidate_auth_passkeys" {
  uuid id
  text name
  text public_key
  uuid user_id FK
  text credential_id
  integer counter
  text device_type
  boolean backed_up
  text transports
  timestamp_with_time_zone created_at
  text aaguid
}
"public.candidate_auth_two_factors" {
  uuid id
  text secret
  text backup_codes
  uuid user_id FK
  boolean verified
  integer failed_verification_count
  timestamp_with_time_zone locked_until
}
"public.candidate_auth_oauth_refresh_tokens" {
  uuid id
  text token
  text client_id FK
  uuid session_id FK
  uuid user_id FK
  text reference_id
  text authorization_code_id
  text__ resources
  text__ requested_user_info_claims
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone revoked
  timestamp_with_time_zone rotated_at
  text rotation_replay_response
  timestamp_with_time_zone rotation_replay_expires_at
  timestamp_with_time_zone auth_time
  jsonb confirmation
  text__ scopes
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
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
