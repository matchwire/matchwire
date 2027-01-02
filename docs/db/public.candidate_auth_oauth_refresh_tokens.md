# public.candidate_auth_oauth_refresh_tokens

## Description

Refresh tokens minted with `offline_access` for one OAuth client acting for one candidate (better-auth 1.7 `oauthRefreshToken`) — their own table now, one row per rotation. `token` is the SHA-256 of the issued secret. Person-bound like the access tokens: `user_id` is NOT NULL (better- auth models it required here too), so the erasure CASCADE and member removal reach every row through the one user FK. A refresh token outlives the session that issued it (`session_id` SET NULL), which is what keeps an MCP connection alive across sign-out and the staff realm's 12-hour absolute session.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false | [public.candidate_auth_oauth_access_tokens](public.candidate_auth_oauth_access_tokens.md) |  |  |
| token | text |  | false |  |  |  |
| client_id | text |  | false |  | [public.candidate_auth_oauth_clients](public.candidate_auth_oauth_clients.md) |  |
| session_id | uuid |  | true |  | [public.candidate_auth_sessions](public.candidate_auth_sessions.md) |  |
| user_id | uuid |  | false |  | [public.candidate_auth_users](public.candidate_auth_users.md) |  |
| reference_id | text |  | true |  |  |  |
| authorization_code_id | text |  | true |  |  |  |
| resources | text[] |  | true |  |  |  |
| requested_user_info_claims | text[] |  | true |  |  |  |
| expires_at | timestamp with time zone |  | false |  |  |  |
| created_at | timestamp with time zone | now() | false |  |  |  |
| revoked | timestamp with time zone |  | true |  |  |  |
| rotated_at | timestamp with time zone |  | true |  |  |  |
| rotation_replay_response | text |  | true |  |  |  |
| rotation_replay_expires_at | timestamp with time zone |  | true |  |  |  |
| auth_time | timestamp with time zone |  | true |  |  |  |
| confirmation | jsonb |  | true |  |  |  |
| scopes | text[] |  | false |  |  | better-auth-owned array (the 1.7 shape of the scope grant). |

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Agent connections](viewpoint-agent-connections.md) | The OAuth clients, tokens and consents that connect a person's own AI over MCP, one set per realm.<br /> |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| candidate_auth_oauth_refresh_tokens_session_id_candidate_auth_s | FOREIGN KEY | FOREIGN KEY (session_id) REFERENCES candidate_auth_sessions(id) ON DELETE SET NULL |
| candidate_auth_oauth_refresh_tokens_user_id_candidate_auth_user | FOREIGN KEY | FOREIGN KEY (user_id) REFERENCES candidate_auth_users(id) ON DELETE CASCADE |
| candidate_auth_oauth_refresh_tokens_client_id_candidate_auth_oa | FOREIGN KEY | FOREIGN KEY (client_id) REFERENCES candidate_auth_oauth_clients(client_id) ON DELETE CASCADE |
| candidate_auth_oauth_refresh_tokens_pkey | PRIMARY KEY | PRIMARY KEY (id) |
| candidate_auth_oauth_refresh_tokens_token_unique | UNIQUE | UNIQUE (token) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| candidate_auth_oauth_refresh_tokens_pkey | CREATE UNIQUE INDEX candidate_auth_oauth_refresh_tokens_pkey ON public.candidate_auth_oauth_refresh_tokens USING btree (id) |
| candidate_auth_oauth_refresh_tokens_token_unique | CREATE UNIQUE INDEX candidate_auth_oauth_refresh_tokens_token_unique ON public.candidate_auth_oauth_refresh_tokens USING btree (token) |
| candidate_auth_oauth_refresh_tokens_client_id_idx | CREATE INDEX candidate_auth_oauth_refresh_tokens_client_id_idx ON public.candidate_auth_oauth_refresh_tokens USING btree (client_id) |
| candidate_auth_oauth_refresh_tokens_session_id_idx | CREATE INDEX candidate_auth_oauth_refresh_tokens_session_id_idx ON public.candidate_auth_oauth_refresh_tokens USING btree (session_id) |
| candidate_auth_oauth_refresh_tokens_user_id_idx | CREATE INDEX candidate_auth_oauth_refresh_tokens_user_id_idx ON public.candidate_auth_oauth_refresh_tokens USING btree (user_id) |
| candidate_auth_oauth_refresh_tokens_authorization_code_id_idx | CREATE INDEX candidate_auth_oauth_refresh_tokens_authorization_code_id_idx ON public.candidate_auth_oauth_refresh_tokens USING btree (authorization_code_id) |

## Relations

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"candidate_auth_oauth_access_tokens" }o--o| "candidate_auth_oauth_refresh_tokens" : ""
"candidate_auth_oauth_refresh_tokens" }o--|| "candidate_auth_oauth_clients" : ""
"candidate_auth_oauth_refresh_tokens" }o--o| "candidate_auth_sessions" : ""
"candidate_auth_oauth_refresh_tokens" }o--|| "candidate_auth_users" : ""
"candidate_auth_oauth_refresh_tokens" {
  client_id candidate_auth_oauth_clients FK
  session_id candidate_auth_sessions FK
  user_id candidate_auth_users FK
}
"candidate_auth_oauth_access_tokens" {
  client_id candidate_auth_oauth_clients FK
  user_id candidate_auth_users FK
  session_id candidate_auth_sessions FK
  refresh_id candidate_auth_oauth_refresh_tokens FK
}
"candidate_auth_oauth_clients" {
  user_id candidate_auth_users FK
}
"candidate_auth_sessions" {
  user_id candidate_auth_users FK
}
"candidate_auth_users" {
  person_id persons FK
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
