# public.candidate_auth_oauth_clients

## Description

OAuth 2.1 clients of the candidate realm's MCP surface, in either of the two forms the authorization server accepts: RFC 7591 dynamic registration (`client_discovery_id` null) or a Client ID Metadata Document (`client_discovery_id = "cimd"`, `client_id` the document's HTTPS URL). `client_id` — not `id` — is what the tokens and consents below reference.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| name | text |  | true |  |  | Nullable although better-auth models it required: RFC 7591 dynamic client registration admits a request without `client_name`, and the register endpoint passes the missing field straight through. |
| icon | text |  | true |  |  |  |
| metadata | jsonb |  | true |  |  | RFC 7591 registration metadata the plugin keeps verbatim (json in the 1.7 schema). |
| client_id | text |  | false | [public.candidate_auth_oauth_access_tokens](public.candidate_auth_oauth_access_tokens.md) [public.candidate_auth_oauth_consents](public.candidate_auth_oauth_consents.md) [public.candidate_auth_oauth_client_resources](public.candidate_auth_oauth_client_resources.md) [public.candidate_auth_oauth_refresh_tokens](public.candidate_auth_oauth_refresh_tokens.md) |  |  |
| client_secret | text |  | true |  |  |  |
| disabled | boolean | false | false |  |  |  |
| user_id | uuid |  | true |  | [public.candidate_auth_users](public.candidate_auth_users.md) | SET NULL, deviating from better-auth's declared CASCADE: the registrant link is provenance, not ownership — a client row registered while some user's session happened to be present may later hold OTHER persons' tokens/consents (which cascade from THIS row via client_id), so erasing the registrant must not destroy everyone else's connections. |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| client_discovery_id | text |  | true |  |  | The better-auth 1.7 `oauthClient` columns: the plugin owns every value (registration and discovery write them; nothing in matchwire reads them); `redirect_uris` is the one the plugin models required. This one names the form the client arrived in: null for an RFC 7591 dynamic registration, "cimd" for a client resolved from its Client ID Metadata Document — then `client_id` is the document's HTTPS URL, `name` its `client_name`, and the plugin refreshes the row from the document. |
| skip_consent | boolean |  | true |  |  |  |
| enable_end_session | boolean |  | true |  |  |  |
| subject_type | text |  | true |  |  |  |
| scopes | text[] |  | true |  |  | The DCR-registered scope allowlist — a better-auth-owned array; a scope-less authorize request mints exactly this set. |
| client_credentials_scopes | text[] | '{}'::text[] | true |  |  |  |
| uri | text |  | true |  |  |  |
| contacts | text[] |  | true |  |  |  |
| tos | text |  | true |  |  |  |
| policy | text |  | true |  |  |  |
| software_id | text |  | true |  |  |  |
| software_version | text |  | true |  |  |  |
| software_statement | text |  | true |  |  |  |
| redirect_uris | text[] |  | false |  |  |  |
| post_logout_redirect_uris | text[] |  | true |  |  |  |
| backchannel_logout_uri | text |  | true |  |  |  |
| backchannel_logout_session_required | boolean |  | true |  |  |  |
| token_endpoint_auth_method | text |  | true |  |  |  |
| application_type | text |  | true |  |  |  |
| jwks | text |  | true |  |  |  |
| jwks_uri | text |  | true |  |  |  |
| grant_types | text[] |  | true |  |  |  |
| response_types | text[] |  | true |  |  |  |
| require_pkce | boolean |  | true |  |  |  |
| dpop_bound_access_tokens | boolean | false | true |  |  |  |
| reference_id | text |  | true |  |  |  |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| candidate_auth_oauth_clients_user_id_candidate_auth_users_id_fk | FOREIGN KEY | FOREIGN KEY (user_id) REFERENCES candidate_auth_users(id) ON DELETE SET NULL |
| candidate_auth_oauth_clients_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| candidate_auth_oauth_clients_client_id_unique | UNIQUE | UNIQUE (client_id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| candidate_auth_oauth_clients_pkey | CREATE UNIQUE INDEX candidate_auth_oauth_clients_pkey ON public.candidate_auth_oauth_clients USING btree (id) |
| candidate_auth_oauth_clients_client_id_unique | CREATE UNIQUE INDEX candidate_auth_oauth_clients_client_id_unique ON public.candidate_auth_oauth_clients USING btree (client_id) |
| candidate_auth_oauth_clients_user_id_idx | CREATE INDEX candidate_auth_oauth_clients_user_id_idx ON public.candidate_auth_oauth_clients USING btree (user_id) |

## Relations

```mermaid
erDiagram

"public.candidate_auth_oauth_access_tokens" }o--|| "public.candidate_auth_oauth_clients" : ""
"public.candidate_auth_oauth_consents" }o--|| "public.candidate_auth_oauth_clients" : ""
"public.candidate_auth_oauth_client_resources" }o--|| "public.candidate_auth_oauth_clients" : ""
"public.candidate_auth_oauth_refresh_tokens" }o--|| "public.candidate_auth_oauth_clients" : ""
"public.candidate_auth_oauth_clients" }o--o| "public.candidate_auth_users" : ""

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
"public.candidate_auth_oauth_client_resources" {
  uuid id
  text client_id FK
  text resource_id FK
  jsonb metadata
  timestamp_with_time_zone created_at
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
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
