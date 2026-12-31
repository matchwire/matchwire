# public.staff_auth_users

## Description

The staff realm's account row — one per company user. Unlike its candidate twin it carries two anchors: the `persons` identity and the `organizations` seat the user acts for, so the organization is known from the session alone.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false | [public.staff_auth_accounts](public.staff_auth_accounts.md) [public.staff_auth_passkeys](public.staff_auth_passkeys.md) [public.staff_auth_sessions](public.staff_auth_sessions.md) [public.staff_auth_two_factors](public.staff_auth_two_factors.md) [public.staff_auth_sso_providers](public.staff_auth_sso_providers.md) [public.staff_auth_oauth_access_tokens](public.staff_auth_oauth_access_tokens.md) [public.staff_auth_oauth_clients](public.staff_auth_oauth_clients.md) [public.staff_auth_oauth_consents](public.staff_auth_oauth_consents.md) [public.staff_auth_oauth_refresh_tokens](public.staff_auth_oauth_refresh_tokens.md) |  |  |
| name | text |  | false |  |  |  |
| email | text |  | false |  |  |  |
| email_verified | boolean | false | false |  |  |  |
| image | text |  | true |  |  |  |
| two_factor_enabled | boolean | false | true |  |  | twoFactor plugin user extension (field name: twoFactorEnabled). |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| require_password_change | boolean | false | false |  |  | bootstrap-admin creates its account with true; the staff gate holds every company surface at /org/onboarding until the terminal-printed initial password is replaced. Invitation acceptance (a self-chosen password) leaves it false. |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| staff_auth_users_email_length_check | CHECK | CHECK ((char_length(email) <= 254)) |
| staff_auth_users_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| staff_auth_users_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| staff_auth_users_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| staff_auth_users_email_unique | UNIQUE | UNIQUE (email) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| staff_auth_users_pkey | CREATE UNIQUE INDEX staff_auth_users_pkey ON public.staff_auth_users USING btree (id) |
| staff_auth_users_email_unique | CREATE UNIQUE INDEX staff_auth_users_email_unique ON public.staff_auth_users USING btree (email) |
| staff_auth_users_person_id_idx | CREATE INDEX staff_auth_users_person_id_idx ON public.staff_auth_users USING btree (person_id) |
| staff_auth_users_organization_id_idx | CREATE INDEX staff_auth_users_organization_id_idx ON public.staff_auth_users USING btree (organization_id) |

## Relations

```mermaid
erDiagram

"public.staff_auth_accounts" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_passkeys" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_sessions" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_two_factors" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_sso_providers" }o--o| "public.staff_auth_users" : ""
"public.staff_auth_oauth_access_tokens" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_oauth_clients" }o--o| "public.staff_auth_users" : ""
"public.staff_auth_oauth_consents" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_oauth_refresh_tokens" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_users" }o--|| "public.persons" : ""
"public.staff_auth_users" }o--|| "public.organizations" : ""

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
"public.staff_auth_accounts" {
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
"public.staff_auth_passkeys" {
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
"public.staff_auth_sessions" {
  uuid id
  timestamp_with_time_zone expires_at
  text token
  text ip_address
  text user_agent
  uuid user_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text sso_provider_id
  timestamp_with_time_zone last_verified_at
}
"public.staff_auth_two_factors" {
  uuid id
  text secret
  text backup_codes
  uuid user_id FK
  boolean verified
  integer failed_verification_count
  timestamp_with_time_zone locked_until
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
"public.staff_auth_oauth_access_tokens" {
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
"public.staff_auth_oauth_clients" {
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
"public.staff_auth_oauth_consents" {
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
"public.staff_auth_oauth_refresh_tokens" {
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
