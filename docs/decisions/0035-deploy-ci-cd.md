# 0035 — Deploy CI/CD: GitHub Actions + Turborepo + platform git deploy

Status: Accepted (2026-06-24)

## Context

The monorepo (pnpm + Turborepo) needs build/test on every change and deploys to
Railway without rerunning unchanged work unnecessarily. Dev should integrate
continuously, while production must move only when a deliberate release is cut
(ADR-0041).

## Decision

**GitHub Actions drives build/test with Turborepo (full-graph runs, cache hits
for unchanged packages); Railway handles deploys via its GitHub integration.
Dev deploys on `main`, production deploys on releases via the `production`
branch.**

- `ci.yml` runs every gate on every push but the release PR's (ADR-0041) — plain
  `turbo run` over the whole graph, no affected filtering — and relies on the restored `.turbo` local
  cache (Blacksmith runners, ADR-0062) to make unchanged packages cache hits.
  Affected filtering was evaluated and rejected in ADR-0062: a cache hit still
  verifies the task-hash chain, a skipped task verifies nothing.
- **Migration parity gate** (2026-07-24): `ci.yml` also smoke-applies the
  full drizzle migration journal to a fresh PostgreSQL of the same major
  version the persistent environments actually run (a step of the
  `db-int` job against a second service container,
  `pgvector/pgvector:pg18` — deliberately the same floating `pg18` tag
  Railway dev deploys, so the step tracks the exact server dev gets; the required `db-int` job now includes
  what used to run separately as `pg18-migrate-smoke`). The test harness rides ParadeDB pg16 (compose.yaml, the db-int
  job), so a migration can be green there yet fail only at deploy time
  under a newer major's semantics — PG18 executes maintenance commands
  (CREATE INDEX, REINDEX, ANALYZE) under `search_path = pg_catalog, pg_temp`,
  which is how migration 0075's unqualified user-function call took every
  dev/PR/prod backend deploy down while CI stayed green. The step
  turns that class of version skew into a PR failure
  instead of a deploy failure. Re-point the image when the persistent
  environments move majors; retire the step only if the primary harness
  itself reaches version parity (ParadeDB pg18).
- **Consolidating migrations**. Keep the last timestamp of the old
  journal on the initial migration so the previous worker still recognizes
  a completed installation. The timestamp alone can hide missing conversions.
  The final hash alone can hide an altered middle entry. A catalog alone
  cannot prove a data conversion. For a [marked journal](../../packages/db/README.md#upgrading-through-the-initial-migration)
  the command and worker therefore require an approved ordered history and
  the expected objects. The command serializes concurrent attempts and
  lets Drizzle apply all pending entries in one transaction. A partial
  installation must finish on the verified previous release first.
  Switch only after all planned removals settle, the complete chain ships
  and every target confirms successful migration. Rehearse upgrade and
  rollback and refresh the evidence after any further removal. A failed
  deployment cannot establish completion. An older worker that checks
  only timestamps cannot detect an incomplete history during rollback.
- **Deploys**: Railway consumes the repo through its GitHub integration. Each
  service has its own watch paths (declared per-service in `railway/*.json`) so a
  change rebuilds only the affected services. A service's watch paths cover what
  its image build and its manifest's own commands read, so a change to such a
  file deploys the service; `scripts/railway-watch-patterns.test.mjs` holds all
  four services (docs, web, backend and worker: the eight manifests) and is red
  when a list falls short. An image's context holds more than its build reads
  (every workspace manifest, the whole of each package; below), so "is in the
  image" cannot be the measure. A file is read when a tracked file names it: the
  service's app directory and the packages its `workspace:` dependencies reach,
  the paths those packages spell, the words of its Dockerfile and of the
  manifest's commands (a `pnpm run` followed through the root scripts it runs),
  and what a script found that way reads in turn. The root files the build's
  tools read with no path to see (`package.json`, `pnpm-lock.yaml`,
  `pnpm-workspace.yaml`, `turbo.json`) are a table kept by hand in the test, on
  every list except that `package.json` and `pnpm-workspace.yaml` are left off
  the docs lists on purpose (every release writes the first); what only tests
  read is named in the test and watched by no list. **Preview** =
  Railway's per-PR environments (the whole stack per PR); **dev** = the
  matchwire-dev project, which tracks the `development` branch (next bullet).
- **Dev follows `main` through a branch of its own.** Railway holds a commit for
  approval when the account that pushed it is linked to no member of the
  workspace, and a bot that merges into `main` is such an account. So the dev
  services track `development`, and a deploy key moves it. When `ci.yml` ends
  green on a push to `main`, `deploy-dev.yml` fast-forwards `development` to
  that commit. It refuses a commit that `main` does not have, pushes without
  force, and succeeds without a push when `development` already contains the
  commit. The push uses the repository's one write deploy key, which only the
  `prod-deploy` environment holds. So the run on `main` holds no key: it starts
  the workflow again on the `production` branch, and that run pushes. Two things
  follow: an edit of the pushing job takes effect with the next release, and dev
  waits for `main`'s CI, where it used to build at the merge. Both jobs run only
  where the repository variable `MW_DEV_DEPLOY` is `enabled`. The operator sets
  it after `production` holds `deploy-dev.yml`, because the start fails before
  that.
- **Image inputs**: each app image is built from the files one
  table lists for it, `scripts/image-inputs.mjs`: the app's directory, the
  workspace packages its build reaches, what the build or the running image
  reads outside them, and what every image shares — the root files the install
  and turbo read, `tsconfig.base.json`, `LICENSE` and every workspace manifest
  (the frozen install and the backend's pre-deploy `pnpm run` hold the
  lockfile's importers to them, ADR-0249). Each Dockerfile keeps `COPY . .`;
  the `<Dockerfile>.dockerignore` beside it, generated from the table, is its
  context, and `scripts/image-inputs.test.mjs` holds the three files to the
  table and each image's packages to its app's `workspace:` closure. A builder
  that reads no per-Dockerfile ignore file falls back to the root
  `.dockerignore` and the whole tree. The same table chooses `docker.yml`'s
  jobs: on a pull request its `select` job starts the jobs of the images
  whose list the diff reaches (`compose-config` for the rest of `docker/`)
  except `ee`, which no pull request starts (ADR-0209); on a push to `main`
  it starts `ee` alone, for the app images the push reaches; on a manual run
  it starts every job. A diff it cannot read counts as reaching every image.
  The workflow's
  `paths` are the union of the lists, held equal by the same test. A version
  tag starts none of them, because no image is published (ADR-0036): the
  verifications already ran on the pull requests that reached each image, and
  `ee` runs on the push to `main` that carries the release commit, the commit
  the tag names.
- **Production** = the matchwire-prod project (matchwire-infra
  `environments/prod`), release-driven: merging the release-please release PR
  tags `v<version>` (ADR-0041), and `deploy-prod.yml` on that tag first runs
  drizzle migrations against Neon prod in CI (ADR-0029 — prod never migrates
  in the container; `railway/prod/backend.json` has no `preDeployCommand`),
  then fast-forwards the **`production` branch** to the tag. The prod services
  track `production`, so the branch push is the deploy; a non-fast-forward
  push fails loudly. `promote` pushes over SSH, without force, with the
  repository's one write deploy key. Like every job of the workflow that uses a
  secret, it runs in the `prod-deploy` deployment environment, which admits runs
  on the `production` branch and on `v*` tags only and alone holds that key. The
  job's token is handed no permission, so the ruleset on `production` can let
  that deploy key alone update the branch, and a workflow that someone pushes on
  another branch cannot reach the key. The step pins github.com's published host
  key instead of scanning it at run time, and runs git, ssh and the shell only,
  so no dependency code shares its environment with the key (ADR-0209). A manual
  run of the workflow is accepted on the `production` branch only: on any other
  ref `migrate` would apply that ref's migrations to production and `promote`
  would ship that ref, so anyone who can push a branch could deploy it. The
  environment refuses `rc-verify` on any ref but `production` and a `v*` tag,
  before its first step. On a `v*` tag, `rc-verify`'s first step refuses a
  manual run before the checkout and before any step is handed a secret. It
  reads the event as well as the ref, so a tag push passes it. A manual run executes the copy of the workflow
  at the ref it names, so the two refusals cover only refs whose copy carries
  them: a ref cut before them, or one that edits the workflow, can start. What
  limits such a run is enforced by GitHub outside the ref: the `prod-deploy`
  environment, which gives the deploy key that `promote` pushes with, the
  production database URL and its other secrets to no job on another ref, a
  ruleset on `production` whose only exception is that deploy key, and rulesets
  on `v*` tags, which let the release App alone create such a tag and nobody
  move or delete it. While a repository secret of the same name
  exists beside the
  environment's, a workflow on any branch can still read that copy. A manual run
  on `production` re-verifies the release that the branch already names, and
  `promote` writes the same commit. Dispatched there with an `ee_version` input,
  it applies an edition version's journal ahead of that version (Consequences).
  No manual run seeds or recovers production: whoever may update the branch
  places a first `production`. A tag run that went red for a transient cause is
  re-run (`gh run rerun`), which keeps its tag ref and its event, and a red that
  the release caused is repaired by the next release. A red that the edition
  version pinned for production caused is repaired by moving that version
  (Consequences), and every release stops at `rc-verify` until it moves.
- **Production deploys are off until the operator turns them on.** The first job of
  `deploy-prod.yml`, `rc-verify`, runs only where the repository variable
  `MW_PROD_DEPLOY` is `enabled`, and every later job runs only past a green one before
  it. So a `v*` tag in a fork, or in a repository that is not connected to a production,
  skips the whole workflow and reads no secret. It is a repository variable because
  GitHub decides a job's `if` before the job enters its environment. The variable is a
  switch, not the protection: the secrets stay in the `prod-deploy` environment, which
  admits the refs above alone.
- **Production's schema waits for the packages.** `publish.yml` starts on the same tag and
  runs beside `deploy-prod.yml`. A release that did not send all its packages is repaired by the
  next release (ADR-0041), so the last step before `migrate` reads that run and waits up
  to ten minutes for its green. On any other end, or when the wait is over, `migrate` is
  red and neither the schema nor the `production` branch moves. Re-running the job reads
  the run again. A manual run has no tag and skips the wait. So whoever places a first
  `production` puts it at a release whose publish is green.
- **Production's schema waits for a branch that can follow it.** Before that wait, `migrate`
  reads `production` and is red when the branch is missing or the release is not ahead of
  it, because `promote` pushes without force. No job can read whether the branch rules let
  the deploy key push. So the operator puts the rules
  and the key in place before the variable.
- **Pre-promote verification**: before the prod migration and the
  branch push, an `rc-verify` job builds the release ref's Docker images
  in-workflow (the same `docker/Dockerfile` / `apps/backend/Dockerfile` Railway
  builds; nothing restored from a branch-writable cache may influence a
  release-gate verdict), boots them against an ephemeral Postgres migrated
  with the release ref's migration chain (the CI db-int image), and probes the
  endpoints smoke probes (web `/`, `/signin`, `/api/health`; backend
  `/health`). Red blocks migrate AND promote — prod's schema and the
  `production` pointer stay untouched, and prod keeps serving the previous
  release. `mw-main-reds`, the daily reader of red runs, files the red job
  under `deploy-prod.yml#rc-verify`, a key of its own beside the one of a
  smoke failure, and matchwire-ee's deploy-alert writes the run to its queue
  under the failed job's name (ADR-0115, ADR-0262): a blocked gate is a
  different urgency class than prod possibly serving errors. This closes the
  "healthcheck passes but real routes are broken" class pre-promote; the
  class CI cannot see (Railway-side variable wiring) stays contained by the
  web boot fail-fast + Railway healthcheck gate. Spend-free: CI
  minutes only, no standing staging environment, no new secrets — the deploy
  mechanism stays the git integration.

  **Where production deploys are on, `rc-verify` runs on every release tag and on every
  manual run.** Skipping it on a tag would assume that the next release can
  repair a broken one. That does not hold for the edition version that
  production pins (ADR-0249). When a release refuses the pinned version of
  `@matchwire/ee`, the backend image stops at boot and the platform keeps the
  previous backend, while the release still migrates the schema and promotes web
  and worker past it. No later release repairs that: only a move of
  `MW_EE_VERSION` does. `docker.yml`'s `ee` job builds the same
  image with the same version on `main` and stays green, because it loads the
  edition without starting the server. `rc-verify` boots both images with the
  pinned version against a migrated database, so the same break ends red
  before `migrate`, and production's schema, web, worker and backend all stay
  on the previous release.

  `migrate` runs only after a green `rc-verify`, and `promote`, `smoke` and
  `docs-indexnow` each run only after the job they wait on is green. Each of
  these conditions names a result because GitHub skips every job below a
  skipped one unless the job names a status function. This was measured on a
  real runner: a job with no condition was skipped two levels below a skipped
  job, although the job it waited on was green. A red `rc-verify` that the
  check itself caused, such as a registry read that failed, is re-run. An
  image that passes the check but breaks a route that neither it nor `smoke`
  probes reaches production.

- **Post-deploy verification**: after the branch push, a
  `smoke` job polls Railway's public GraphQL API (project token,
  verification-only — the deploy mechanism stays the git integration) until the
  deployment whose `meta.commitHash` is the released ref reaches SUCCESS (or
  SKIPPED — watch paths legitimately skip untouched services) for every
  service. It then holds what is answering to that record: backend, web and
  docs each name the commit of their running process on their health endpoint
  (`docs/crawler-policy.md`, "Deployed commit"), and
  `scripts/smoke-deployed-commit.mjs` compares it with the release. A service
  recorded SUCCESS must name the release commit itself — an ancestor there is
  a stale process. A service recorded SKIPPED keeps its previous deployment
  and must name the release commit or an ancestor of it
  (`git merge-base --is-ancestor`; `production` only fast-forwards, so every
  earlier head is one). `commit: null` and an endpoint that cannot be read
  fail under either record. worker has no public endpoint and stays on the
  record alone. Old and new containers can both answer during a switch-over,
  so the endpoints are re-read until each has passed several times in a row,
  and the comparison fails at a deadline. Last, the job probes the public
  endpoints (backend `/health`, web `/` and `/api/health`, a docs page and a
  schema URL). Deterministic curl + jq and dependency-free Node scripts; no
  agent or MCP in the deploy path. Failure turns the release run red, which
  `mw-main-reds` files for the loop and matchwire-ee's
  deploy-alert watcher writes to its private queue (ADR-0115, ADR-0262),
  nothing more: no deploy step
  waits on `smoke`, and there is **no automatic rollback** — recovery stays the
  deliberate act below.

  Two decisions say which operator values the job may name. They are separate
  because the two kinds of value differ in who already publishes them.
  - **Service IDs live in the deployment environment.** The wait step reads
    one secret of `prod-deploy` for each service: `PROD_SERVICE_ID_BACKEND`,
    `PROD_SERVICE_ID_WORKER`, `PROD_SERVICE_ID_WEB` and
    `PROD_SERVICE_ID_DOCS`. The workflow keeps the four service names and no
    ID. `scripts/smoke-services.mjs` turns the names into IDs and fails
    before the first request when an ID is unset, is not a UUID or is shared
    by two names, because an unset secret is an empty string and a wait over
    an empty list would pass without reading any service. An ID selects a
    service and grants nothing without the project token, so the risk of
    naming one is small. A secret is still the better home than source or an
    Actions variable. GitHub masks a secret in run logs and prints the value
    of a variable. The operator's infrastructure code owns the services and
    publishes the secrets, so a recreated service changes a secret and no
    line of the workflow.
  - **The workflow names only addresses that the operator publishes.** The
    commit comparison, the probes and the edition check read
    `https://api.matchwire.ai`, `https://app.matchwire.ai` and
    `https://matchwire.dev`. The operator already publishes these, so
    nothing is left to hide or to configure, and the job checks what users
    reach. The address that the platform gives a service directly reaches the
    same process, so probing it would add no coverage and would name an
    address that the operator does not publish. The cost is that a DNS or certificate fault on
    a published address turns `smoke` red. Users see that fault too, and
    the only job that waits on `smoke`, `docs-indexnow`, reads the same
    docs host.

- **Change notification** (ADR-0252): after `smoke`, a `docs-indexnow` job
  tells IndexNow which documentation pages changed. It reads the deployed docs
  host — its page versions, and that it serves the key the job holds as a
  secret — rather than the release ref, so it is not part of the deploy and
  cannot undo one; without the secret, or before the host serves that key, it
  sends nothing. It is the one job after `promote` that writes to the
  repository: the record of accepted versions on the `indexnow-receipts`
  branch. Its red reaches the same watcher and means a setting or a page to
  fix; re-running the failed job is the recovery.
- **Turborepo Remote Cache**: off (ADR-0062). CI reuses the `.turbo` entries
  that a pull request, its base branch or `main` saved.

## Alternatives considered

- **Deploy from GitHub Actions directly** (build + push): re-implements what
  Railway's GitHub integration does for free, and loses preview URLs.
- **Affected filtering (git-diff-based `--filter` / `--affected`)**: build/test
  only packages changed against the base branch. Rejected in ADR-0062: it
  changes what the merge gate verifies by
  skipping tasks based on the git diff, silently narrowing `check` whenever an
  input is not modeled in the task graph; the warm turbo cache gives most of
  the speed without narrowing the gate.
- **Prod deploy via Railway CLI on the tag** (`railway redeploy`/`up` from
  Actions): needs a long-lived `RAILWAY_TOKEN` in the app repo and abandons the
  git integration for prod only; the `production` branch keeps one deploy
  mechanism everywhere and leaves an auditable pointer to what is live. (The
  `PROD_RAILWAY_TOKEN` is different in kind: an environment-scoped
  project token used read-only to _verify_ the deploy, not to perform it.)
- **Fast-forwarding `production` through the REST API with the job's
  `GITHUB_TOKEN`**: needs no key, but the ruleset on `production` would then
  have to let GitHub Actions through, and any workflow that holds
  `contents: write`, on any branch that someone can push, could move
  `production` and so deploy.
- **A GitHub App token for the push**: the action that mints the token runs as
  dependency code in the step that holds the App's private key, the App's
  permissions reach further than one repository's deploy key, and the ruleset
  would let the whole App through rather than one key.
- **A second write deploy key for `development`**: the exception that a ruleset
  makes for deploy keys names no key, so it admits all of them. A key that a
  run on `main` can read would also move `production`, past `rc-verify` and
  `migrate`.
- **A job of `ci.yml` that starts `deploy-dev.yml`**: its red would be CI's, and
  the release pull request moves only after a green CI (ADR-0041), so a failed
  dev deploy would hold back a release.
- **Approving the held dev deployments from a job**: it would pass every commit
  through the check that Railway makes on who pushed.
- **Agentic post-deploy verification** (Railway MCP / `railway-agent` in the
  release workflow): the smoke gate must be deterministic and auditable;
  agents/MCP stay useful for interactive diagnosis, not for the deploy path
  (2026-07-04 Railway MCP utilization review).
- **Prod deploys on every `main` merge**: ships
  unreleased code; the release should stay the one act that moves production.
  A release PR changes only the version and lands once it is approved and green,
  with no person in between (ADR-0041).
- **Skipping `rc-verify` on a tag until production has users**: taken on
  2026-12-14 and reversed on 2026-12-31 (Pre-promote verification). Railway's
  healthcheck did keep the broken backend out, but only that one service:
  the schema, web and worker moved on, and the red `smoke` of nine releases
  changed nothing, because the cause was outside every release.
- **A smaller job on a tag that boots the backend with the pinned edition
  alone**: new code for part of what `rc-verify` checks, and the web image
  loads the same edition bundle.
- **Starting the backend in `docker.yml`'s `ee` job**: it would be red on
  `main` before the release, but nothing waits on it, so the release would
  still migrate and promote.

## Consequences

- Fast CI (turbo cache hits for unchanged packages) and zero-config
  preview/dev deploys; the merge gate always verifies the full graph.
- Deploys are owned by Railway, so CI stays focused on quality gates; the
  IaC plan/apply pipeline (ADR-0025) is separate.
- What production runs is always a tagged release, and `production` (branch)
  points at it. Rollback = revert on `main` and cut a release, whose tag
  deploys like any other, or reset `production` deliberately, which whoever
  may update the branch does outside `deploy-prod.yml`.
- The schema moves before the code that needs it, for both journals;
  expand-contract discipline applies. A release's migrations are applied before
  promotion (a release whose code requires the new schema deploys only after
  migrate succeeds — a failed migrate leaves the previous release running).
  The edition package's journal (ADR-0249) rides the same job, at the version
  `MW_EE_VERSION` names. A move of that version alone is no release: the
  variable and the services' build argument move together in matchwire-infra,
  and the services rebuild on the spot, with no migrate. So a version that
  adds to the edition journal reaches production's database first —
  `deploy-prod.yml` dispatched on the `production` branch with the
  `ee_version` input runs the gate and the migrate with that version under the
  release that is already running, and promotes `production` to the commit it
  already names, so nothing redeploys. A manual run on any other ref is
  refused, with or without the input. The run's `ee pre-migrate <version>`
  job is the record that the journal is applied; matchwire-infra reads it
  before the variable moves. Until the variable moves, the previous edition
  version runs on the newer schema, as every release's previous code does.
- Every tag pays the cost of two no-cache image builds and two boots, and a
  tag whose images fail to build or boot — with the edition version that
  production pins — is stopped in CI before prod mutates at all. While that
  version cannot boot with the releases, every release stops there, and
  production stays on the last release that passed until the version moves.
  A manual run, accepted on `production` alone, checks the release that the
  branch already names, or that release under the edition version of its
  `ee_version` input.
- The version moves through that manual run, which boots the new edition
  version with the release that `production` names: the previous one, while
  a red `rc-verify` holds the branch back. So the edition version that
  unblocks the releases must boot with both the previous release and the new
  one. A pair that boots only together has no path through this workflow,
  and the edition package then needs a version that boots with both first.
