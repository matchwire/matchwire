# Agent connections

The OAuth clients, tokens and consents that connect a person's own AI over MCP, one set per realm. 

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"candidate_auth_oauth_access_tokens" }o--|| "candidate_auth_oauth_clients" : ""
"candidate_auth_oauth_access_tokens" }o--o| "candidate_auth_oauth_refresh_tokens" : ""
"candidate_auth_oauth_consents" }o--|| "candidate_auth_oauth_clients" : ""
"staff_auth_oauth_access_tokens" }o--|| "staff_auth_oauth_clients" : ""
"staff_auth_oauth_access_tokens" }o--o| "staff_auth_oauth_refresh_tokens" : ""
"staff_auth_oauth_consents" }o--|| "staff_auth_oauth_clients" : ""
"candidate_auth_oauth_client_resources" }o--|| "candidate_auth_oauth_clients" : ""
"candidate_auth_oauth_client_resources" }o--|| "candidate_auth_oauth_resources" : ""
"candidate_auth_oauth_refresh_tokens" }o--|| "candidate_auth_oauth_clients" : ""
"staff_auth_oauth_client_resources" }o--|| "staff_auth_oauth_clients" : ""
"staff_auth_oauth_client_resources" }o--|| "staff_auth_oauth_resources" : ""
"staff_auth_oauth_refresh_tokens" }o--|| "staff_auth_oauth_clients" : ""
"candidate_auth_oauth_access_tokens" {
  client_id candidate_auth_oauth_clients FK
  user_id candidate_auth_users FK
  session_id candidate_auth_sessions FK
  refresh_id candidate_auth_oauth_refresh_tokens FK
}
"candidate_auth_oauth_clients" {
  user_id candidate_auth_users FK
}
"candidate_auth_oauth_consents" {
  client_id candidate_auth_oauth_clients FK
  user_id candidate_auth_users FK
}
"staff_auth_oauth_access_tokens" {
  client_id staff_auth_oauth_clients FK
  user_id staff_auth_users FK
  session_id staff_auth_sessions FK
  refresh_id staff_auth_oauth_refresh_tokens FK
}
"staff_auth_oauth_clients" {
  user_id staff_auth_users FK
}
"staff_auth_oauth_consents" {
  client_id staff_auth_oauth_clients FK
  user_id staff_auth_users FK
}
"candidate_auth_oauth_client_assertions" {
}
"candidate_auth_oauth_client_resources" {
  client_id candidate_auth_oauth_clients FK
  resource_id candidate_auth_oauth_resources FK
}
"candidate_auth_oauth_refresh_tokens" {
  client_id candidate_auth_oauth_clients FK
  session_id candidate_auth_sessions FK
  user_id candidate_auth_users FK
}
"candidate_auth_oauth_resources" {
}
"staff_auth_oauth_client_assertions" {
}
"staff_auth_oauth_client_resources" {
  client_id staff_auth_oauth_clients FK
  resource_id staff_auth_oauth_resources FK
}
"staff_auth_oauth_refresh_tokens" {
  client_id staff_auth_oauth_clients FK
  session_id staff_auth_sessions FK
  user_id staff_auth_users FK
}
"staff_auth_oauth_resources" {
}
```

Solid line: foreign key. Dotted line, or a row that names a table without `FK`: a reference the database does not enforce.
[How to read the diagrams](README.md) · [All diagrams](README.md#diagrams)

## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.candidate_auth_oauth_access_tokens](public.candidate_auth_oauth_access_tokens.md) | 15 | Access tokens minted for one OAuth client acting for one candidate (the refresh tokens live in their own table since better-auth 1.7). Always person-bound: `user_id` is NOT NULL, so an unattributable token cannot exist by construction. | BASE TABLE |
| [public.candidate_auth_oauth_clients](public.candidate_auth_oauth_clients.md) | 36 | OAuth 2.1 clients of the candidate realm's MCP surface, in either of the two forms the authorization server accepts: RFC 7591 dynamic registration (`client_discovery_id` null) or a Client ID Metadata Document (`client_discovery_id = "cimd"`, `client_id` the document's HTTPS URL). `client_id` — not `id` — is what the tokens and consents below reference. | BASE TABLE |
| [public.candidate_auth_oauth_consents](public.candidate_auth_oauth_consents.md) | 9 | A candidate's standing consent to one client: the scopes granted on the consent screen (a denial writes no row). Dies with either the client or the candidate. | BASE TABLE |
| [public.staff_auth_oauth_access_tokens](public.staff_auth_oauth_access_tokens.md) | 15 | Access tokens minted for one OAuth client acting for one staff member (the refresh tokens live in their own table since better-auth 1.7). Always person-bound: `user_id` is NOT NULL, so an unattributable token cannot exist by construction. | BASE TABLE |
| [public.staff_auth_oauth_clients](public.staff_auth_oauth_clients.md) | 36 | OAuth 2.1 clients of the staff realm's MCP surface, in either of the two forms the authorization server accepts: RFC 7591 dynamic registration (`client_discovery_id` null) or a Client ID Metadata Document (`client_discovery_id = "cimd"`, `client_id` the document's HTTPS URL). `client_id` — not `id` — is what the tokens and consents below reference. | BASE TABLE |
| [public.staff_auth_oauth_consents](public.staff_auth_oauth_consents.md) | 9 | A staff member's standing consent to one client: the scopes granted on the consent screen (a denial writes no row). Dies with either the client or the member. | BASE TABLE |
| [public.candidate_auth_oauth_client_assertions](public.candidate_auth_oauth_client_assertions.md) | 2 | Single-use `private_key_jwt` client-assertion ids (better-auth 1.7 `oauthClientAssertion`): the plugin passes the id — a digest of the per-client `jti` — so the primary key is text, the one place the realm's uuid id generation is bypassed. The plugin uses the row to refuse a second use of the same assertion. ADR-0098 says why both realms accept the method and when the row is deleted. No person data. | BASE TABLE |
| [public.candidate_auth_oauth_client_resources](public.candidate_auth_oauth_client_resources.md) | 5 | The client ↔ resource link table (better-auth 1.7 `oauthClientResource`). Authoritative only under `enforcePerClientResources: true`, which both realms leave OFF (one resource per realm makes the link a tautology); the plugin still writes a row per dynamic registration. No person data. | BASE TABLE |
| [public.candidate_auth_oauth_refresh_tokens](public.candidate_auth_oauth_refresh_tokens.md) | 18 | Refresh tokens minted with `offline_access` for one OAuth client acting for one candidate (better-auth 1.7 `oauthRefreshToken`) — their own table now, one row per rotation. `token` is the SHA-256 of the issued secret. Person-bound like the access tokens: `user_id` is NOT NULL (better- auth models it required here too), so the erasure CASCADE and member removal reach every row through the one user FK. A refresh token outlives the session that issued it (`session_id` SET NULL), which is what keeps an MCP connection alive across sign-out and the staff realm's 12-hour absolute session. | BASE TABLE |
| [public.candidate_auth_oauth_resources](public.candidate_auth_oauth_resources.md) | 15 | Protected resources the candidate realm's authorization server issues tokens for (better-auth 1.7 `oauthResource`): exactly one row per realm — the canonical MCP URL — seeded by the plugin at init (`insertOnly`), never written by matchwire. No person data. | BASE TABLE |
| [public.staff_auth_oauth_client_assertions](public.staff_auth_oauth_client_assertions.md) | 2 | Single-use `private_key_jwt` client-assertion ids (better-auth 1.7 `oauthClientAssertion`): the plugin passes the id — a digest of the per-client `jti` — so the primary key is text, the one place the realm's uuid id generation is bypassed. The plugin uses the row to refuse a second use of the same assertion. ADR-0098 says why both realms accept the method and when the row is deleted. No person data. | BASE TABLE |
| [public.staff_auth_oauth_client_resources](public.staff_auth_oauth_client_resources.md) | 5 | The client ↔ resource link table (better-auth 1.7 `oauthClientResource`). Authoritative only under `enforcePerClientResources: true`, which both realms leave OFF (one resource per realm makes the link a tautology); the plugin still writes a row per dynamic registration. No person data. | BASE TABLE |
| [public.staff_auth_oauth_refresh_tokens](public.staff_auth_oauth_refresh_tokens.md) | 18 | Refresh tokens minted with `offline_access` for one OAuth client acting for one staff member (better-auth 1.7 `oauthRefreshToken`) — their own table now, one row per rotation. `token` is the SHA-256 of the issued secret. Person-bound like the access tokens: `user_id` is NOT NULL (better- auth models it required here too), so the erasure CASCADE and member removal reach every row through the one user FK. A refresh token outlives the session that issued it (`session_id` SET NULL), which is what keeps an MCP connection alive across sign-out and the staff realm's 12-hour absolute session. | BASE TABLE |
| [public.staff_auth_oauth_resources](public.staff_auth_oauth_resources.md) | 15 | Protected resources the staff member realm's authorization server issues tokens for (better-auth 1.7 `oauthResource`): exactly one row per realm — the canonical MCP URL — seeded by the plugin at init (`insertOnly`), never written by matchwire. No person data. | BASE TABLE |

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
