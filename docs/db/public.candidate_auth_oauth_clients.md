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

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Agent connections](viewpoint-agent-connections.md) | The OAuth clients, tokens and consents that connect a person's own AI over MCP, one set per realm.<br /> |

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
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"candidate_auth_oauth_access_tokens" }o--|| "candidate_auth_oauth_clients" : ""
"candidate_auth_oauth_consents" }o--|| "candidate_auth_oauth_clients" : ""
"candidate_auth_oauth_client_resources" }o--|| "candidate_auth_oauth_clients" : ""
"candidate_auth_oauth_refresh_tokens" }o--|| "candidate_auth_oauth_clients" : ""
"candidate_auth_oauth_clients" }o--o| "candidate_auth_users" : ""
"candidate_auth_oauth_clients" {
  user_id candidate_auth_users FK
}
"candidate_auth_oauth_access_tokens" {
  client_id candidate_auth_oauth_clients FK
  user_id candidate_auth_users FK
  session_id candidate_auth_sessions FK
  refresh_id candidate_auth_oauth_refresh_tokens FK
}
"candidate_auth_oauth_consents" {
  client_id candidate_auth_oauth_clients FK
  user_id candidate_auth_users FK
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
"candidate_auth_users" {
  person_id persons FK
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
