# Sign-in

How staff and candidates sign in. The two realms share no table. 

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"candidate_auth_accounts" }o--|| "candidate_auth_users" : ""
"candidate_auth_sessions" }o--|| "candidate_auth_users" : ""
"staff_auth_accounts" }o--|| "staff_auth_users" : ""
"staff_auth_passkeys" }o--|| "staff_auth_users" : ""
"staff_auth_sessions" }o--|| "staff_auth_users" : ""
"staff_auth_two_factors" }o--|| "staff_auth_users" : ""
"staff_auth_sso_providers" }o--o| "staff_auth_users" : ""
"candidate_auth_passkeys" }o--|| "candidate_auth_users" : ""
"candidate_auth_two_factors" }o--|| "candidate_auth_users" : ""
"staff_auth_sessions" }o..o| "staff_auth_sso_providers" : ""
"candidate_auth_accounts" {
  user_id candidate_auth_users FK
}
"candidate_auth_sessions" {
  user_id candidate_auth_users FK
}
"candidate_auth_users" {
  person_id persons FK
}
"candidate_auth_verifications" {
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
"staff_auth_users" {
  person_id persons FK
  organization_id organizations FK
}
"staff_auth_verifications" {
}
"staff_auth_sso_providers" {
  user_id staff_auth_users FK
  organization_id organizations FK
}
"candidate_auth_passkeys" {
  user_id candidate_auth_users FK
}
"candidate_auth_two_factors" {
  user_id candidate_auth_users FK
}
```

Solid line: foreign key. Dotted line, or a row that names a table without `FK`: a reference the database does not enforce.
[How to read the diagrams](README.md) · [All diagrams](README.md#diagrams)

## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.candidate_auth_accounts](public.candidate_auth_accounts.md) | 13 | The sign-in methods of a candidate account: the password hash for the email/password provider, and the account id at each linked OAuth provider. Every write stores null in the token, expiry and scope columns, because the product never calls a sign-in provider again (ADR-0098). The columns stay because the auth library requires them. | BASE TABLE |
| [public.candidate_auth_sessions](public.candidate_auth_sessions.md) | 9 | Live candidate sign-in sessions — one row per issued session token. | BASE TABLE |
| [public.candidate_auth_users](public.candidate_auth_users.md) | 9 | The candidate realm's account row — one per signed-up candidate, linked to its `persons` anchor by `person_id`. Every other table in this block hangs off it. | BASE TABLE |
| [public.candidate_auth_verifications](public.candidate_auth_verifications.md) | 6 | Short-lived candidate verification tokens (email verification, password reset), addressed by `identifier` rather than by user — the row precedes, or outlives, the account it speaks for. | BASE TABLE |
| [public.staff_auth_accounts](public.staff_auth_accounts.md) | 13 | The sign-in methods of a staff account: the password hash for the email/password provider, and the account id at each linked provider. The candidate table's shape verbatim, with the same null token columns — the two realms never share a row. | BASE TABLE |
| [public.staff_auth_passkeys](public.staff_auth_passkeys.md) | 11 | passkey plugin table (WebAuthn credentials; property names are the plugin's). | BASE TABLE |
| [public.staff_auth_sessions](public.staff_auth_sessions.md) | 10 | Live staff sign-in sessions — one row per issued session token. Sessions born of a tenant-IdP SSO callback are marked by `sso_provider_id` and satisfy the organization's two-factor gate on the IdP's behalf. | BASE TABLE |
| [public.staff_auth_two_factors](public.staff_auth_two_factors.md) | 7 | twoFactor plugin table (TOTP secret + encrypted backup codes + lockout). | BASE TABLE |
| [public.staff_auth_users](public.staff_auth_users.md) | 11 | The staff realm's account row — one per company user. Unlike its candidate twin it carries two anchors: the `persons` identity and the `organizations` seat the user acts for, so the organization is known from the session alone. | BASE TABLE |
| [public.staff_auth_verifications](public.staff_auth_verifications.md) | 6 | Short-lived staff verification tokens (email verification, password reset), addressed by `identifier` rather than by user — invitation acceptance mints one before any staff account exists to point at. | BASE TABLE |
| [public.staff_auth_sso_providers](public.staff_auth_sso_providers.md) | 9 | sso plugin table (organization IdPs — OIDC or SAML, exactly one of `oidc_config`/`saml_config` per row). Property names are the plugin's. Rows are written only by the server-side admin registration path — the plugin's own management HTTP endpoints are disabled. `oidc_config` JSON carries the client secret: never index it, never surface it in list reads. | BASE TABLE |
| [public.candidate_auth_passkeys](public.candidate_auth_passkeys.md) | 11 | passkey plugin table for the CANDIDATE realm (WebAuthn credentials). | BASE TABLE |
| [public.candidate_auth_two_factors](public.candidate_auth_two_factors.md) | 7 | twoFactor plugin table for the CANDIDATE realm (TOTP secret + encrypted backup codes + lockout) — the staff table's shape verbatim; the two realms never share credential storage (ADR-0098). | BASE TABLE |

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
