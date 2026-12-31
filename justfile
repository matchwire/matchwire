# matchwire operator console for humans and AI agents.
# Install: brew install just   (https://github.com/casey/just)
#
# Command layering — place new commands by audience, not implementation:
# - package.json scripts are the CI-parity standard interface over the repo's
#   TRACKED artifacts (lint/typecheck/build/test, generators, guards). CI and
#   contributors run them directly; none of them requires just.
# - The justfile hosts OPERATOR workflows: anything machine-local or
#   cross-worktree (worktree lifecycle, local infra, the untracked loop
#   ledger). Bodies live as script+test under scripts/ and are invoked here,
#   never from package.json.

# Every recipe sees the repo-root .env (variables already set in the shell
# win), so `just test-int` etc. work in shells that never exported
# DATABASE_URL — agents run non-interactive shells.
set dotenv-load := true

# Dev ports are per-checkout: the main checkout keeps the canonical defaults;
# a linked worktree and a plain clone named `core-checkout` (the public checkout
# inside an EE worktree) get a stable pair derived from the path, and a docs
# port a fixed offset above the web one (scripts/dev-ports.mjs). The MCP
# endpoint shares the backend origin (/mcp), so it follows backend_port.
web_port := `node scripts/dev-ports.mjs web`
backend_port := `node scripts/dev-ports.mjs backend`
docs_port := `node scripts/dev-ports.mjs docs`
mailpit_smtp_port := env_var_or_default("MW_MAILPIT_SMTP_PORT", "1025")
mailpit_ui_port := env_var_or_default("MW_MAILPIT_UI_PORT", "8025")

# List recipes
default:
    @just --list

# Install dependencies; first run also seeds .env from .env.example (recipes
# and the dev servers auto-load it; shell-set variables win).
install:
    pnpm install
    @test -f .env || { cp .env.example .env && echo "seeded .env from .env.example"; }

# Start long-lived infra (db, db-test, redis, objectstore, mailpit, langfuse) in the background (ADR-0055).
# Append `--profile inference` for TEI. Leave it up across issues/worktrees.
# The gate first: a checkout whose MW_DB_PORT (MW_TEST_DB_PORT for db-test) is
# not the host port the RUNNING shared container publishes — another port, or
# none at all — would make compose recreate that container (its host port is in
# the config hash) — refused before compose runs, with the fix named;
# MW_SKIP_DB_PORT_CHECK=1 recreates it on purpose.
up *args:
    node scripts/check-db-port.mjs
    docker compose --profile infra up -d {{args}}

# Apply DB migrations (the drizzle chain only — the BM25 search index stays
# an opt-in accelerator applied manually; ADR-0103, see the db service note
# in compose.yaml). Waits for the db container to be healthy first (scoped
# to db: the one-shot objectstore-init would break a profile-wide --wait).
# Idempotent — a no-op when the schema is current. Uses .env's DATABASE_URL
# via dotenv-load (shell-set wins). Same shared-db port gate as `just up`.
# The root script runs the core journal, then the EE journal when the
# installed `@matchwire/ee` (a `just ee-dev` checkout, the production backend
# image) resolves from apps/backend — the same line every deploy path runs.
# Before the migrations, every run writes the shared db's server settings into
# its volume with `ALTER SYSTEM` and reloads its configuration, silently on
# success (ADR-0055; never in compose.yaml, whose config hash would make
# checkouts recreate the shared container). Each `ALTER SYSTEM` needs its own
# `-c`: one `-c` runs as one transaction, which `ALTER SYSTEM` refuses. When
# psql fails, its own error is printed and the leading `-` goes on to the
# migrations. shared_buffers takes effect when the db next starts.
migrate:
    node scripts/check-db-port.mjs db
    docker compose --profile infra up -d --wait db
    -@docker compose exec -T db psql -X -U matchwire -d matchwire -c "ALTER SYSTEM SET recovery_init_sync_method = 'syncfs'" -c "ALTER SYSTEM SET shared_buffers = '256MB'" -c "SELECT pg_reload_conf()" > /dev/null
    pnpm run db:migrate

# Run the app (web + backend + Graphile Worker, MCP at /mcp) natively with HMR
# — background jobs/cron run too, not just the servers; reuses the
# running infra. Applies pending DB migrations first (`just migrate`) so the
# app never starts against a stale schema; fails fast if migrate fails.
# Ports are per-checkout — see `just urls`. (`pnpm dev` directly skips the
# migrate step — the managed-Postgres / no-Docker escape hatch.) A checkout
# connected to the EE by `just ee-dev` is refused first when that connection
# went stale (scripts/check-ee-dev-fresh.mjs) — the app would run an old EE.
dev:
    node scripts/check-ee-dev-fresh.mjs
    @just migrate
    @# Pass the three ports by name: a nested just works them out again from
    @# the checkout's path, and would print those under an override.
    @just web_port={{web_port}} backend_port={{backend_port}} docs_port={{docs_port}} urls
    # The auth base URL stays UNPINNED while no social provider is configured:
    # both realms trust the request's own origin (requestOriginTrust),
    # so daily local walks exercise the same pinless path every zero-config
    # deploy relies on. A configured provider flips that — better-auth resolves
    # its base URL once at init, and unpinned it emits the OAuth `redirect_uri`
    # as a bare path that providers reject — so the script below pins this
    # checkout's own origin then, and only then. Pin it yourself in
    # .env (that always wins) for a tunnel origin, or when mailed absolute URLs
    # must be right without OAuth.
    BETTER_AUTH_URL="$(node scripts/dev-auth-base-url.mjs {{web_port}})" \
      MW_WEB_PORT={{web_port}} MW_BACKEND_PORT={{backend_port}} \
      MW_DOCS_PORT={{docs_port}} pnpm dev

# Connect the private tree's Enterprise Edition to THIS checkout (usage: just
# ee-dev ../matchwire-ee): builds and packs @matchwire/ee there, installs the
# tarball into web and backend with a `file:` line each, builds the core dists
# the EE reads, and writes MW_EE_MODULE / MW_EE_WEB_MODULE as a marked block in
# the existing .env (never creates one, ADR-0125). `just dev` then boots EE and
# /api/health answers edition "ee". The pinned lines never commit — lefthook's
# ee-pin and `pnpm ee-pin:check` refuse them (ADR-0248). Body: scripts/ee-dev.mjs.
ee-dev path:
    node scripts/ee-dev.mjs on {{quote(path)}}

# Disconnect the EE: drops the two `file:` lines, reinstalls, removes the .env
# block and .ee-dev/, then names (never reverts) any other change left in the
# manifests, lockfile or workspace file.
ee-off:
    node scripts/ee-dev.mjs off

# Print this checkout's dev URLs (web, backend, MCP, docs) plus the shared
# Mailpit SMTP / Web UI endpoints.
urls:
    @echo "web      http://localhost:{{web_port}}"
    @echo "backend  http://localhost:{{backend_port}}"
    @echo "mcp      http://localhost:{{backend_port}}/mcp"
    @echo "docs     http://localhost:{{docs_port}}"
    @echo "smtp     smtp://localhost:{{mailpit_smtp_port}}"
    @echo "mailpit  http://localhost:{{mailpit_ui_port}}"

# Exercise candidate sign-up against the real DB + shared Mailpit. This is an
# explicit operator smoke, not part of `pnpm check`: Docker, SMTP, and the live
# Mailpit API are intentionally absent from the ordinary CI contract.
# The SMTP target travels under the smoke's own names: the integration lane
# holds MW_SMTP_URL / MW_SMTP_FROM unset in its workers (ADR-0125), and the
# smoke hands the pair to the product itself.
mailpit-smoke:
    pnpm turbo run build --filter=@matchwire/web^...
    node scripts/check-int-preconditions.mjs @matchwire/web
    MW_MAILPIT_LIVE=1 \
      MW_MAILPIT_UI_URL="http://localhost:{{mailpit_ui_port}}" \
      MW_MAILPIT_WEB_ORIGIN="http://localhost:{{web_port}}" \
      MW_MAILPIT_SMTP_URL="smtp://localhost:{{mailpit_smtp_port}}" \
      MW_MAILPIT_SMTP_FROM="matchwire <mailpit@example.test>" \
      pnpm --filter @matchwire/web exec vitest run \
        --config vitest.integration.config.ts app/testing/mailpit-live.integration.test.ts

# Stop the local stack (containers + network; named volumes/data are kept).
down *args:
    docker compose down {{args}}

# Run integration tests against a real DB (ADR-0056) — every lane, or the ones
# named (usage: just test-int [db|rag|jobs|mcp|backend|web …]). They run in
# `db-test`, the throwaway test database (compose.yaml, durability off), never
# in the dev `db`; this recipe starts it when it is down. MW_TEST_DATABASE_URL
# (shell or .env) points them elsewhere instead and leaves db-test alone;
# DATABASE_URL does not, since .env always sets it. A bare
# `pnpm --filter <pkg> test:int` keeps DATABASE_URL's dev db.
# The build the script runs first is NOT optional and is not a convenience:
# every lane imports its workspace dependencies as dist subpath exports
# (@matchwire/db/testing), so a stale dist runs OLD code and fails as unrelated
# SQL errors. This mirrors the ci.yml db-int job; each test:int also
# hard-fails on a stale dist via scripts/check-int-preconditions.mjs.
# After a rebase turbo can answer that build from its cache and leave a dist
# older than src; the script rebuilds those packages without the cache before
# the lanes. A bare `test:int` needs the build with `--force`.
# The lanes themselves never see the .env this recipe loaded: the script
# leaves every name it assigns out of each lane's process and prints which
# (ADR-0125). `pnpm --filter <pkg> test:int` passes a variable on
# purpose. Body: scripts/test-int.mjs.
test-int *lanes:
    node scripts/test-int.mjs {{quote(lanes)}}

# Tests of the loop instruments, hooks and worktree recipes (the harness lane
# of scripts/test-lanes.mjs). Not in `pnpm test` (ADR-0220) — CI runs them on
# PRs touching `scripts/` etc. (ci.yml's `harness` job) and on manual dispatch
# (`Harness tests`); locally, here.
test-harness:
    pnpm test:harness

# Run the Playwright e2e suite (ADR-0057). Starts/reuses the app automatically
# on this checkout's web port, so worktrees don't reuse each other's server.
test-e2e:
    WEB_E2E_PORT={{web_port}} pnpm --filter @matchwire/web-e2e test:e2e

# Visual regression (ADR-0097 layer ④). The package script is the shared
# local/CI launcher: Linux verifies its repo-owned CJK font contract before
# the focused determinism probe and full suite; macOS/Windows stay advisory.
# Committed baselines change only through the CI failure-artifact flow.
test-vrt:
    WEB_E2E_PORT={{web_port}} pnpm --filter @matchwire/web-e2e test:vrt

# Deploy the skills and hooks of the harness/ apm package with `apm install` (ADR-0053)
sync:
    pnpm agents:sync

# Render docs/db — the committed schema documentation and ER diagrams (ADR-0166)
# — by replaying the migration chain into a throwaway database. Pass --check to
# compare instead of write (the gate CI's db-int job runs). Needs local infra up
# (`just up`) and tbls from mise.toml (`mise install`). Same shared-db port
# gate as `just up`.
db-docs *args:
    node scripts/check-db-port.mjs db
    docker compose --profile infra up -d --wait db
    pnpm --filter @matchwire/db db:docs -- {{args}}

# Two in-flight branches, judged on the tree they would produce TOGETHER. A
# text conflict and a red gate are different answers here and carry different
# exit codes (3 and 1) — `git merge-tree`'s silence is evidence about the text
# alone, and the collisions that take `main` down leave the text clean.
# `quote()`, never a bare interpolation: just substitutes textually and `sh`
# would then evaluate backticks and `$(…)` inside a ref name or the gate.
# The merged tree gets its own offline `pnpm install` (≈25 s per counterpart) and
# no dist: a gate that needs built workspace packages names turbo
# (`pnpm exec turbo run typecheck --filter=<pkg>`); exit 2 = the gate never ran,
# or a signal ended it.
# (usage: just merged-gates HEAD 'pnpm exec turbo run typecheck --filter=@matchwire/db' 'origin/feature/example …')
# Run one gate on the tree an in-flight branch and yours would produce together
merged-gates ours gate *theirs:
    @node packages/harness/src/merged-gates.mjs {{quote(ours)}} {{quote(gate)}} {{quote(theirs)}}

# Create a git worktree + branch for a parallel agent, branched from a fresh
# origin/main (usage: just worktree unit-slug [feature/unit-slug]; branch defaults to
# name). A branch that origin already holds (a pushed draft) is continued from
# its tip and tracks it instead; a local branch of that name stops it. Carries
# this checkout's .env and the main worktree's PROGRESS.md (untracked ledger,
# ADR-0110) over, then runs `pnpm install --frozen-lockfile`
# in the new worktree so the local guards (stop-gate, biome format hook,
# lefthook) are effective from the first edit/commit. Body lives in
# `@matchwire/harness`'s worktree-create.mjs (script+test shape, like
# worktree-clean/sweep).
worktree name branch="":
    node packages/harness/src/worktree-create.mjs "{{name}}" "{{branch}}"

# Fast-forward the main worktree's `main` onto origin/main — the loop's
# instrument shelf (ADR-0179). Run it on every wake, BEFORE reading a runbook or
# launching any scripts/*.mjs: merges land on GitHub, so nothing else on this
# machine ever advances that checkout, and `git fetch` moves refs without moving
# it. `git merge --ff-only origin/main` is the only command here that moves the
# checkout; after it, the checkout's ensure-deps hook installs dependencies when
# the lockfile is not the one installed last (exit 1 when that fails).
# Refuses — changing nothing, never reset/checkout/stash — when the main
# worktree is off `main`, carries modified tracked files, is shallow or unrelated,
# or has diverged; every refusal names the instruments that have drifted.
# Untracked files (PROGRESS.md, .env, graphify-out/) never block it. Safe from
# any checkout and a no-op when the checkout and its installed dependencies are
# already current, so run it unconditionally.
#
# A checkout too old to hold the script holds no such recipe either; the entry
# that repairs it runs the script straight from origin/main (ADR-0179, LOOP.md).
main-sync:
    @node packages/harness/src/sync-main-checkout.mjs

# Append one typed line to the untracked loop ledger (ADR-0110) — its ONE
# writer. Three kinds and no field for an instruction: `done <issue key>
# <pr-url> '<summary>' --issue-url <url> [--unblocked '<…>'] [--learning '<…>']`, `pending <dep> '<what>'`
# / `pending <dep> resolved`, `loop-end '<reason>'`. `pending` records a write
# that an outage kept from the tracker, and nothing else: an issue that waits
# says so on the issue. Anything else exits 2 and writes nothing; the written
# line is printed to stdout. Always the main worktree's copy.
[positional-arguments]
progress-append *args:
    @node packages/harness/src/progress-append.mjs "$@"

# Print the untracked loop ledger (ADR-0110) as it is — the main worktree's
# copy, resolved the way the writer resolves it; the archive is never read.
progress-tail:
    @node packages/harness/src/progress-tail.mjs

# Compact the untracked loop ledger (ADR-0110) once it outgrows its
# rolling-tail budget: the newest lines stay, older lines rotate into
# PROGRESS-archive.md beside it, and open entries (a `pending` not yet `resolved`)
# are carried forward. Always operates on the main
# worktree's copy, so it is safe from any checkout; a no-op under budget — the
# loop runs it on every rehydrate.
progress-compact:
    node packages/harness/src/compact-progress.mjs

# Open a multi-layer series as a native GitHub stack (usage: just open-stack
# [--hold] <base-branch> <next-branch> …; layers bottom→top). Use this instead
# of `gh stack submit`: Railway clones a PR environment whole only for a PR
# opened on the default branch, so every layer opens there as a draft, upper
# layers are retargeted onto their parents once Railway has cloned them, and
# `gh stack link --open` forms the stack last (ADR-0150).
open-stack *args:
    node packages/harness/src/open-stack.mjs {{args}}

# Remove one unit's worktree + branch after its PR merged (usage: just
# worktree-clean unit-slug [feature/unit-slug]; branch defaults to name). Targeted,
# never a sweep. Refuses unless the worktree is clean, not locked by somebody and
# without another worktree inside it, and the branch tip and the commit checked
# out in the worktree are merge-safe: an ancestor of origin/main, or the head of
# a merged (squashed) PR.
worktree-clean name branch="":
    node packages/harness/src/worktree-clean.mjs "{{name}}" "{{ if branch == '' { name } else { branch } }}"

# Sweep every stale worktree + local branch in one idempotent pass (usage: just
# worktree-sweep [max_age_min]; default 60). The backstop to worktree-clean:
# deletes only what is provably safe (clean tree, merge-safe tip, idle past the
# age threshold), skips everything else with a reason, and works regardless of
# which AI coding agent created the tree. Safe to run any time.
worktree-sweep max_age_min="60":
    node packages/harness/src/worktree-sweep.mjs --max-age-min "{{max_age_min}}"

# Drop orphaned e2e databases. The suite's `mw_e2e_<port>` database
# is port-keyed per checkout (ADR-0071) and reused across runs, never dropped
# — so every deleted worktree leaves one behind. Keeps every live worktree's
# database and anything with open connections; safe to run any time.
e2e-db-sweep:
    pnpm --filter @matchwire/web-e2e db:sweep
