# public.staff_auth_oauth_access_tokens

## Description

Access tokens minted for one OAuth client acting for one staff member (the refresh tokens live in their own table since better-auth 1.7). Always person-bound: `user_id` is NOT NULL, so an unattributable token cannot exist by construction.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| client_id | text |  | false |  | [public.staff_auth_oauth_clients](public.staff_auth_oauth_clients.md) |  |
| user_id | uuid |  | false |  | [public.staff_auth_users](public.staff_auth_users.md) | NOT NULL although better-auth models it optional: every token is minted through the consent flow with a live staff session, so the person-binding invariant is DB-enforced, not convention. |
| scopes | text[] |  | false |  |  | better-auth-owned array (the 1.7 shape of the scope grant). |
| created_at | timestamp with time zone | now() | false |  |  |  |
| token | text |  | true |  |  | The better-auth 1.7 `oauthAccessToken` columns: `token` is the SHA-256 of the issued secret (the plugin's `storeTokens: "hashed"`; `hashOAuthToken` in oauth-tokens.ts is the resolvers' twin of that hasher), `session_id` records the session the grant ran under (a sign-out deletes that row and leaves the token as it is; the resolvers never gate on it, so neither a sign-out nor an expired-but-present staff session ends the connection), `refresh_id` chains it to the refresh token that minted it (the refresh row's deletion takes it along). Nullable like the plugin models it: a JWT access token has no stored secret. |
| session_id | uuid |  | true |  | [public.staff_auth_sessions](public.staff_auth_sessions.md) |  |
| reference_id | text |  | true |  |  |  |
| authorization_code_id | text |  | true |  |  |  |
| resources | text[] |  | true |  |  |  |
| requested_user_info_claims | text[] |  | true |  |  |  |
| refresh_id | uuid |  | true |  | [public.staff_auth_oauth_refresh_tokens](public.staff_auth_oauth_refresh_tokens.md) |  |
| expires_at | timestamp with time zone |  | false |  |  |  |
| revoked | timestamp with time zone |  | true |  |  |  |
| confirmation | jsonb |  | true |  |  |  |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| staff_auth_oauth_access_tokens_session_id_staff_auth_sessions_i | FOREIGN KEY | FOREIGN KEY (session_id) REFERENCES staff_auth_sessions(id) ON DELETE SET NULL |
| staff_auth_oauth_access_tokens_user_id_staff_auth_users_id_fk | FOREIGN KEY | FOREIGN KEY (user_id) REFERENCES staff_auth_users(id) ON DELETE CASCADE |
| staff_auth_oauth_access_tokens_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| staff_auth_oauth_access_tokens_token_unique | UNIQUE | UNIQUE (token) |
| staff_auth_oauth_access_tokens_client_id_staff_auth_oauth_clien | FOREIGN KEY | FOREIGN KEY (client_id) REFERENCES staff_auth_oauth_clients(client_id) ON DELETE CASCADE |
| staff_auth_oauth_access_tokens_refresh_id_staff_auth_oauth_refr | FOREIGN KEY | FOREIGN KEY (refresh_id) REFERENCES staff_auth_oauth_refresh_tokens(id) ON DELETE CASCADE |

## Indexes

| Name | Definition |
| ---- | ---------- |
| staff_auth_oauth_access_tokens_pkey | CREATE UNIQUE INDEX staff_auth_oauth_access_tokens_pkey ON public.staff_auth_oauth_access_tokens USING btree (id) |
| staff_auth_oauth_access_tokens_client_id_idx | CREATE INDEX staff_auth_oauth_access_tokens_client_id_idx ON public.staff_auth_oauth_access_tokens USING btree (client_id) |
| staff_auth_oauth_access_tokens_user_id_idx | CREATE INDEX staff_auth_oauth_access_tokens_user_id_idx ON public.staff_auth_oauth_access_tokens USING btree (user_id) |
| staff_auth_oauth_access_tokens_session_id_idx | CREATE INDEX staff_auth_oauth_access_tokens_session_id_idx ON public.staff_auth_oauth_access_tokens USING btree (session_id) |
| staff_auth_oauth_access_tokens_authorization_code_id_idx | CREATE INDEX staff_auth_oauth_access_tokens_authorization_code_id_idx ON public.staff_auth_oauth_access_tokens USING btree (authorization_code_id) |
| staff_auth_oauth_access_tokens_refresh_id_idx | CREATE INDEX staff_auth_oauth_access_tokens_refresh_id_idx ON public.staff_auth_oauth_access_tokens USING btree (refresh_id) |
| staff_auth_oauth_access_tokens_token_unique | CREATE UNIQUE INDEX staff_auth_oauth_access_tokens_token_unique ON public.staff_auth_oauth_access_tokens USING btree (token) |

## Relations

```mermaid
erDiagram

"public.staff_auth_oauth_access_tokens" }o--|| "public.staff_auth_oauth_clients" : ""
"public.staff_auth_oauth_access_tokens" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_oauth_access_tokens" }o--o| "public.staff_auth_sessions" : ""
"public.staff_auth_oauth_access_tokens" }o--o| "public.staff_auth_oauth_refresh_tokens" : ""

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
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
