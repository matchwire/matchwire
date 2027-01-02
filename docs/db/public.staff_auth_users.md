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

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Sign-in](viewpoint-sign-in.md) | How staff and candidates sign in. The two realms share no table.<br /> |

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
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"staff_auth_accounts" }o--|| "staff_auth_users" : ""
"staff_auth_passkeys" }o--|| "staff_auth_users" : ""
"staff_auth_sessions" }o--|| "staff_auth_users" : ""
"staff_auth_two_factors" }o--|| "staff_auth_users" : ""
"staff_auth_sso_providers" }o--o| "staff_auth_users" : ""
"staff_auth_oauth_access_tokens" }o--|| "staff_auth_users" : ""
"staff_auth_oauth_clients" }o--o| "staff_auth_users" : ""
"staff_auth_oauth_consents" }o--|| "staff_auth_users" : ""
"staff_auth_oauth_refresh_tokens" }o--|| "staff_auth_users" : ""
"staff_auth_users" }o--|| "persons" : ""
"organizations" ||--o{ "staff_auth_users" : ""
"staff_auth_users" {
  person_id persons FK
  organization_id organizations FK
}
"staff_auth_accounts" {
  user_id staff_auth_users FK
}
"staff_auth_passkeys" {
  user_id staff_auth_users FK
}
"staff_auth_sessions" {
  user_id staff_auth_users FK
  sso_provider_id staff_auth_sso_providers
}
"staff_auth_two_factors" {
  user_id staff_auth_users FK
}
"staff_auth_sso_providers" {
  user_id staff_auth_users FK
  organization_id organizations FK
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
"staff_auth_oauth_refresh_tokens" {
  client_id staff_auth_oauth_clients FK
  session_id staff_auth_sessions FK
  user_id staff_auth_users FK
}
"persons" {
}
"organizations" {
  first_publication_job_id jobs
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
