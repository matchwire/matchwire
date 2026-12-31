# 0033 — Secrets management: platform env first, then Infisical

Status: Accepted (2026-06-24)

## Context

Environment variables and secrets need scoping across dev/staging/prod. We want
the lowest-overhead start that still has a self-hostable path.

## Decision

**Start with Railway's built-in env management** (per-service / per-environment
scopes). When a dedicated tool is warranted (many environments, team growth),
adopt **Infisical** (MIT, self-hostable, syncing via GitHub Actions / Railway) —
aligned with the open-core / self-host-first stance.

Cross-cutting: variables that affect a build's **output** must be declared in
turbo `env` so they enter the task hash — otherwise a stale cache can ship
staging config to production. The only such package is
`@matchwire/web`, so the declaration lives in `apps/web/turbo.json` (Package
Configuration), not the root: `VITE_*` (inlined into the client bundle; turbo's
Vite framework inference also covers these, but we declare explicitly rather
than rely on implicit detection), `MW_SENTRY_SOURCEMAPS` (adds the
Sentry build plugin) and `RAILWAY_ENVIRONMENT_NAME` (overrides the inlined
Sentry environment). No `globalEnv`: no variable affects every
package's build output.

## Alternatives considered

- **Doppler**: great DX but proprietary, SaaS-only (no self-host) — counter to the
  self-host-first stance.
- **HashiCorp Vault**: BSL-licensed and heavy to operate; overkill at this stage.

## Consequences

- Near-zero secrets overhead initially; a clear, self-hostable upgrade (Infisical)
  when scope grows.
- Turbo env hygiene must be maintained to keep cache from leaking config across
  environments: a new build-output-affecting variable in `apps/web` must be
  added to `apps/web/turbo.json` (`scripts/turbo-env-decl.test.mjs` guards the
  declared set against drift).
