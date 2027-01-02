# public.candidate_auth_oauth_access_tokens

## Description

Access tokens minted for one OAuth client acting for one candidate (the refresh tokens live in their own table since better-auth 1.7). Always person-bound: `user_id` is NOT NULL, so an unattributable token cannot exist by construction.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| client_id | text |  | false |  | [public.candidate_auth_oauth_clients](public.candidate_auth_oauth_clients.md) |  |
| user_id | uuid |  | false |  | [public.candidate_auth_users](public.candidate_auth_users.md) | NOT NULL although better-auth models it optional: every token is minted through the consent flow with a live candidate session, so the person-binding invariant is DB-enforced, not convention. |
| scopes | text[] |  | false |  |  | better-auth-owned array (the 1.7 shape of the scope grant). |
| created_at | timestamp with time zone | now() | false |  |  |  |
| token | text |  | true |  |  | The better-auth 1.7 `oauthAccessToken` columns: `token` is the SHA-256 of the issued secret (the plugin's `storeTokens: "hashed"`; `hashOAuthToken` in oauth-tokens.ts is the resolvers' twin of that hasher), `session_id` records the session the grant ran under (a sign-out deletes that row and leaves the token as it is; the resolvers never gate on it, so neither a sign-out nor an expired-but-present staff session ends the connection), `refresh_id` chains it to the refresh token that minted it (the refresh row's deletion takes it along). Nullable like the plugin models it: a JWT access token has no stored secret. |
| session_id | uuid |  | true |  | [public.candidate_auth_sessions](public.candidate_auth_sessions.md) |  |
| reference_id | text |  | true |  |  |  |
| authorization_code_id | text |  | true |  |  |  |
| resources | text[] |  | true |  |  |  |
| requested_user_info_claims | text[] |  | true |  |  |  |
| refresh_id | uuid |  | true |  | [public.candidate_auth_oauth_refresh_tokens](public.candidate_auth_oauth_refresh_tokens.md) |  |
| expires_at | timestamp with time zone |  | false |  |  |  |
| revoked | timestamp with time zone |  | true |  |  |  |
| confirmation | jsonb |  | true |  |  |  |

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Agent connections](viewpoint-agent-connections.md) | The OAuth clients, tokens and consents that connect a person's own AI over MCP, one set per realm.<br /> |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| candidate_auth_oauth_access_tokens_session_id_candidate_auth_se | FOREIGN KEY | FOREIGN KEY (session_id) REFERENCES candidate_auth_sessions(id) ON DELETE SET NULL |
| candidate_auth_oauth_access_tokens_user_id_candidate_auth_users | FOREIGN KEY | FOREIGN KEY (user_id) REFERENCES candidate_auth_users(id) ON DELETE CASCADE |
| candidate_auth_oauth_access_tokens_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| candidate_auth_oauth_access_tokens_token_unique | UNIQUE | UNIQUE (token) |
| candidate_auth_oauth_access_tokens_client_id_candidate_auth_oau | FOREIGN KEY | FOREIGN KEY (client_id) REFERENCES candidate_auth_oauth_clients(client_id) ON DELETE CASCADE |
| candidate_auth_oauth_access_tokens_refresh_id_candidate_auth_oa | FOREIGN KEY | FOREIGN KEY (refresh_id) REFERENCES candidate_auth_oauth_refresh_tokens(id) ON DELETE CASCADE |

## Indexes

| Name | Definition |
| ---- | ---------- |
| candidate_auth_oauth_access_tokens_pkey | CREATE UNIQUE INDEX candidate_auth_oauth_access_tokens_pkey ON public.candidate_auth_oauth_access_tokens USING btree (id) |
| candidate_auth_oauth_access_tokens_client_id_idx | CREATE INDEX candidate_auth_oauth_access_tokens_client_id_idx ON public.candidate_auth_oauth_access_tokens USING btree (client_id) |
| candidate_auth_oauth_access_tokens_user_id_idx | CREATE INDEX candidate_auth_oauth_access_tokens_user_id_idx ON public.candidate_auth_oauth_access_tokens USING btree (user_id) |
| candidate_auth_oauth_access_tokens_session_id_idx | CREATE INDEX candidate_auth_oauth_access_tokens_session_id_idx ON public.candidate_auth_oauth_access_tokens USING btree (session_id) |
| candidate_auth_oauth_access_tokens_authorization_code_id_idx | CREATE INDEX candidate_auth_oauth_access_tokens_authorization_code_id_idx ON public.candidate_auth_oauth_access_tokens USING btree (authorization_code_id) |
| candidate_auth_oauth_access_tokens_refresh_id_idx | CREATE INDEX candidate_auth_oauth_access_tokens_refresh_id_idx ON public.candidate_auth_oauth_access_tokens USING btree (refresh_id) |
| candidate_auth_oauth_access_tokens_token_unique | CREATE UNIQUE INDEX candidate_auth_oauth_access_tokens_token_unique ON public.candidate_auth_oauth_access_tokens USING btree (token) |

## Relations

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"candidate_auth_oauth_access_tokens" }o--|| "candidate_auth_oauth_clients" : ""
"candidate_auth_oauth_access_tokens" }o--|| "candidate_auth_users" : ""
"candidate_auth_oauth_access_tokens" }o--o| "candidate_auth_sessions" : ""
"candidate_auth_oauth_access_tokens" }o--o| "candidate_auth_oauth_refresh_tokens" : ""
"candidate_auth_oauth_access_tokens" {
  client_id candidate_auth_oauth_clients FK
  user_id candidate_auth_users FK
  session_id candidate_auth_sessions FK
  refresh_id candidate_auth_oauth_refresh_tokens FK
}
"candidate_auth_oauth_clients" {
  user_id candidate_auth_users FK
}
"candidate_auth_users" {
  person_id persons FK
}
"candidate_auth_sessions" {
  user_id candidate_auth_users FK
}
"candidate_auth_oauth_refresh_tokens" {
  client_id candidate_auth_oauth_clients FK
  session_id candidate_auth_sessions FK
  user_id candidate_auth_users FK
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
