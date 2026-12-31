# 0088 — Dev/PR-preview database: Railway Postgres; Neon for production

Status: Accepted (2026-06-29)

## Context

Railway hosts the whole stack and PR Environments clone every service per PR
(ADR-0028, ADR-0047). Managed production Postgres is Neon (ADR-0029); the data
layer is Postgres + pgvector + Drizzle (ADR-0010).

The `matchwire-dev` Railway project and its forked PR environments are
non-production deployments. For PR environments to give each PR an **isolated** database
with no custom automation, the database has to be a **Railway service**: a forked
PR env then clones it and `DATABASE_URL` re-resolves to that env's own instance.
Neon is external, so cloning a Railway env only copies the same Neon
`DATABASE_URL` — every PR would share one Neon database unless we build a GitHub
Action to branch Neon per PR and inject the connection string.

## Decision

**Use Railway Postgres (the `pgvector/pgvector` image) as the database for the
dev environment and all PR-preview environments; keep Neon for managed
production.**

- `DATABASE_URL = ${{Postgres.DATABASE_URL}}` on the backend, worker, **and
  web**, so the dev env and every forked PR env each get their **own isolated
  Postgres** with zero automation. The web tier is a direct DB client
  (ADR-0077); its production boot fails fast when `DATABASE_URL` is missing
  (see `apps/web/app/db.server.ts`).
- **Neon is the managed-production choice (ADR-0029)** — for
  scale-to-zero/serverless operation and on-demand branch evaluation
  against production-shaped data. The app is DB-agnostic (`drizzle-orm/node-postgres`
  over a connection string), so Neon and Railway Postgres are drop-in; no code
  change.
- **Image:** `pgvector/pgvector` — it ships the `vector` extension that Railway's
  stock Postgres omits by design. The self-host compose and CI baseline image
  is `paradedb/paradedb` (ADR-0055/0056), so the images are not
  identical; pg_search is an **optional accelerator** (ADR-0103), so a
  pgvector-only dev/preview DB runs the dense-only ranker
  (`MATCH_RANKER_VERSION_DENSE`) — a sanctioned default, not a degradation.
- **Migrations on deploy:** a backend pre-deploy command runs the root
  `pnpm run db:migrate` (the package's migrate script applying the reviewed
  migration files through drizzle-orm's migrator — never `drizzle-kit push`) so
  each fresh dev/PR database gets the core schema, then
  seeds the default org idempotently (`seed-org -- --if-empty --name matchwire`).
  The community edition runs the core journal only; a deployment with the EE
  package installed — production, and EE-equipped dev — has that same root
  script run the EE journal after the core one (ADR-0248, ADR-0249). This is
  codified in `railway/backend.json`. Managed production migrations run from CI
  per ADR-0029.
- **The pre-deploy command is a single shell-free command.** Railway execs
  `preDeployCommand` / `startCommand` / `buildCommand` directly, without a
  shell: everything from a shell operator onward is dropped silently — no error,
  no log line, and the deployment still reports SUCCESS. A `&&` chain therefore
  ran only its first step, which left every fresh dev/PR database migrated but
  never seeded, and candidate sign-up refusing with `SERVICE_NOT_BOOTSTRAPPED`
  (the zero-organization guard in `apps/web/app/auth/candidate.server.ts`) with
  nothing in the deploy log to say why. That guard has since been removed
  : a candidate belongs to no organization (ADR-0070), so zero
  organizations is an empty market rather than a broken install, and the
  missing seed now shows up as a market with no jobs in it instead of a
  refused sign-up. The failure this bullet describes is unchanged; only its
  symptom moved. The two steps, migrate then seed, live in the root
  `railway:predeploy` package script — pnpm runs script bodies through a shell,
  so `&&` keeps its meaning there — and the manifests call that one command.
  `pnpm railway:check` (`scripts/check-railway-commands.mjs`, CI hard gate)
  fails any Railway command carrying a shell operator, because the failure mode
  is invisible at deploy time and can only be caught statically.

## Alternatives considered

- **Use Neon for deployed PR previews via a custom GitHub Action** (neon
  create-branch → inject `DATABASE_URL` into the PR env via the Railway API): more
  moving parts and ongoing maintenance than Railway's native environment fork.
  Neon branches remain an on-demand evaluation mechanism instead.
- **Railway stock Postgres**: omits pgvector by design — rejected.
- **One shared preview Neon database for all PRs**: loses per-PR isolation.

## Consequences

- PR previews get fully isolated databases for free (fork + reference variable),
  torn down with the PR. The dev/preview DB shares the self-host stack's common
  floor — a **pgvector-capable Postgres** (ADR-0103) — rather than an identical
  image (self-host compose runs `paradedb/paradedb`); the difference from
  hybrid ranking is observable via `ranker_version` on impressions.
- Neon branching is reserved for on-demand embedding/RAG evaluation against
  production-shaped data; it is not the deployed PR-preview mechanism.
- Swapping Railway's managed Postgres image to `pgvector/pgvector` means the
  dashboard's built-in Database query UI is no longer offered for that service
  (the DB still works over `DATABASE_URL`).
- Dev data is disposable and is not treated as durable across database-host
  changes.
- Each PR env runs web + backend + worker + Postgres; Focused PR Environments
  limits deploys to the services a PR actually affects.
