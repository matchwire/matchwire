# 0127 — Email subaddress ban is an env-gated sign-up refusal, default off

Status: Accepted (2026-07-26)

## Context

Provider subaddressing (`user+tag@…`) lets one human register unlimited
distinct accounts, which production wants to stop. But the permissive
behavior is load-bearing everywhere else: dev, PR, and local test flows mint
throwaway accounts with `+` tags, and the local/CI e2e lanes run the
production bundle (`NODE_ENV=production`), so any build-mode-derived policy
would break them. ADR-0120 deliberately shipped org self-signup with no
address policy beyond deliverability; this decision narrows that posture for
all self-serve registration without revisiting it for admin-controlled
addresses (staff invitations, SAML provisioning).

## Decision

A ban on subaddressed emails — a `+` anywhere in the local part — enforced
at every self-serve registration entrance, gated by the env flag
`MW_EMAIL_SUBADDRESS_BAN` with the strict-`"true"` comparison and default
OFF (the `MW_ORG_SELF_SIGNUP` shape). Policy is deployment configuration,
never derived from `NODE_ENV` or platform environment names.

The gate REFUSES with an explicit, localized message; it never rewrites the
address. Subaddressing is a provider convention — RFC-wise `a+b@x` is a
distinct mailbox — so silently collapsing variants onto a base address could
merge genuinely different mailboxes on arbitrary domains (and heuristic
rewrites are already banned posture here).

The gate guards account CREATION only. Existing accounts registered with
`+` addresses keep every flow — sign-in on all methods, resets,
verification — regardless of the flag. In the candidate realm this falls
out structurally by enforcing inside the user-create hook, the single choke
all three self-serve entrances (email+password, social first registration,
magic-link first registration) pass through; per-entrance pre-flights that
refuse only when no account exists would double as an account-existence
oracle, which the realm's no-enumeration posture forbids.

## Alternatives considered

- Derive the policy from `NODE_ENV` / `RAILWAY_ENVIRONMENT_NAME` — conflates
  build mode with business policy and breaks the e2e lanes, which run the
  production bundle expecting permissive registration.
- Normalize instead of refuse (strip `+tag`, dedupe onto the base address) —
  an implicit rewrite of user identity that is only correct on subaddressing
  providers, wrong on arbitrary domains, and invisible to the person.
- Canonical-email column with a unique index (provider-aware `+` and
  dot-stripping) — the airtight version, but it needs a migration, backfill,
  and a per-provider rule table; deliberately deferred, not rejected. The
  refusal gate neither blocks nor presumes it.

## Consequences

- Production can turn the ban on with one env var; every other environment
  stays permissive with zero configuration.
- Multi-accounting cost rises but is not eliminated: dot variants on Gmail
  and disposable domains still pass — separate decisions if ever needed.
- A new self-serve registration entrance must remember to call the shared
  gate; the spec's acceptance tests cover the known entrances, and the
  single-choke placement in each realm keeps the wiring small.
