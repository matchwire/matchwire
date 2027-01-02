# Local development

[Project](../../README.md) · [Documentation](../README.md) · [Contributing](../../.github/CONTRIBUTING.md)

Run the web app, API/MCP backend, and worker against local infrastructure.
For release containers, use the [Docker guide](../../docker/README.md).
Run commands from the repository root unless a step says otherwise.

## Prerequisites

- [mise](https://mise.jdx.dev/) for the Node and pnpm versions in [mise.toml](../../mise.toml).
  The package engine requires Node >=22.22; use the repository's pinned pnpm.
- Docker with Compose, running before infrastructure commands.
- [just](https://github.com/casey/just) for local operator workflows.
- `jq` and `sha256sum` for repository test scripts.
- GitHub CLI (`gh`); native review transport tests exercise `gh api --include`
  against an ephemeral localhost fixture using a synthetic token.

## Start from a fresh checkout

For a [trial with fictional accounts](#explore-with-sample-data), skip to that section.
For development, clone your fork and work on a branch. The commands below use the upstream checkout to try the app.

```bash
git clone https://github.com/matchwire/matchwire.git
cd matchwire
mise install
just install
just up
just dev
```

Use a shell with mise activated, or run commands through `mise exec --`.
`just install` creates `.env` from `.env.example` only if it is absent.
Keep an existing `.env`; change local configuration deliberately rather than
overwriting it when switching branches.

The root [compose.yaml](../../compose.yaml) provides ParadeDB (PostgreSQL with
pgvector and pg_search), Redis, S3-compatible object storage (SeaweedFS),
Mailpit, and Langfuse with its supporting services. `just dev` applies core DB
migrations first. `pnpm dev` starts the same processes without running
migrations or setting the ports that `just` chooses.

### If ClickHouse delays startup

If `just up` reports an unhealthy ClickHouse dependency, check its state
and recent logs. Compose probes `/ping` inside the container on port `8123`.

```bash
docker compose --profile infra ps -a
docker compose --profile infra logs --tail 50 clickhouse
docker compose --profile infra exec -T clickhouse wget -qO- http://localhost:8123/ping
```

If the probe returns `Ok.` and the state becomes healthy, rerun `just up`.
Check `ps -a` again. Both `langfuse-web` and `langfuse-worker` should be
running. If ClickHouse stays unhealthy or exits, stop retrying and report
the first error from the logs. Leave the shared stack and volumes intact.

### How development builds work

Both `just dev` and `pnpm dev` run the apps natively. Each app handles edits to its own
source. When you edit a library, Turbo pauses the apps and worker that
depend on it. It rebuilds each affected library once in dependency order,
then restarts each process when its dependencies are ready. If a build
fails, fix the error and save the file to let Turbo retry.

A single development session now waits for schema declarations before
building mail. An older cache entry can still contain incomplete declarations.
Another command in the same checkout can also overwrite them. If
`@matchwire/mail` cannot find `SupportedLocale` in `@matchwire/schema`, stop the
watchers and other builds in this checkout. Rebuild both packages with the
same environment mode that development uses so Turbo replaces those cache entries.

```bash
pnpm turbo run build --filter=@matchwire/mail --force --env-mode=loose
```

If the build passes, retry `just dev`. If the error persists, report the
commit and the first TypeScript error.

### If an old object store occupies port 9000

A machine that ran the stack before the object store changed servers keeps the
retired container, which still holds host port `9000` and stops the new service
from binding it. Its service no longer exists in `compose.yaml`, which makes it
an _orphan_, and `--remove-orphans` is what takes it away: measured on Compose
v5.1.4, the command below without that flag leaves it running. (A plain `down`
does remove it when the project is named by `-p` on the command line instead,
which is not how these recipes address the shared project — ADR-0055.) The
volume is a separate line because `down` never removes volumes.
Coordinate with everyone using this project before stopping shared services.

```bash
docker compose --profile infra down --remove-orphans # from any checkout — the project is shared
just up
docker volume rm matchwire_minio-data                # optional: the retired store's dev data
```

### Check that the app is ready

With `just dev` running, find this checkout's URLs in another terminal.

```bash
just urls
```

Open the printed **web** URL. The main checkout defaults to web `5173`, backend
`8080`; linked worktrees get their own port pairs. The docs app follows the same rule — `3000` in
the main checkout, its own port elsewhere — and `just urls` prints it. Mailpit
uses `8025` and Langfuse `3001`. To preview the docs alone, see
[apps/docs](../../apps/docs/README.md).

`just dev` prints the same addresses before it starts the servers. To use
other ports for one run, override the `web_port`, `backend_port` and
`docs_port` variables. A variable you leave out keeps this checkout's port.

```bash
just web_port=35173 backend_port=38080 docs_port=33000 dev
```

Pass the same overrides to `just urls`. Without them it prints this checkout's
own ports, not the ports of that run.

Vite can print a URL before it compiles the first page. On the web origin,
open `/signin` and `/org/signin`. Expect HTTP 200 and the candidate and
hiring team forms respectively. Check the other processes separately.

- Web `/api/health` checks database access. Backend `/health` checks process
  liveness. In Community, expect HTTP 200 and JSON with `status: "ok"`,
  `edition: "community"` and [a null local commit](../crawler-policy.md#deployed-commit).
- Run `pnpm --filter @matchwire/jobs queue-status` in another terminal.
  Check the worker logs in `just dev` too. Reading the queue alone cannot
  confirm that the worker processes jobs.

If a web request returns HTTP 500, save the first Vite error. For a
`fetchModule` timeout on `/app/entry.server.tsx`, let competing builds
finish. Press Ctrl+C in this checkout's `just dev` terminal, wait for
its processes to exit, then run `just dev` alone. Repeat the checks above.
If the error persists or differs, report the commit, host load, concurrent
builds, failing URLs, responses and first error. Remove private details.
For a web-only comparison, follow the [standalone recipe](../../apps/web/README.md#run).

When you're ready to test a change, [stop the watchers first](#check-a-change).

## Create the first hiring team

Candidates register at `/signin`. Staff use a separate account realm at
`/org/signin`; candidate registration does not create an organization.
Keep the worker running in `just dev`. Before creating the first employer,
wait until `pnpm --filter @matchwire/jobs queue-status` can read the queue.

```bash
pnpm --filter @matchwire/db bootstrap-admin -- \
  --email you@example.com --org-name "Example company"
```

The command prints the initial staff password once. Sign in at `/org/signin`,
change that password, and complete the organization's two-factor setup. Invite
other staff from organization settings. Candidate and staff credentials remain
separate even if the same person uses both roles.

Import occupations so the picker can match exact display names.

```bash
pnpm --filter @matchwire/db import-occupations
```

Only run the paid embedding step if you configured `OPENAI_API_KEY`.

```bash
pnpm --filter @matchwire/rag embed-occupations
```

Migrations do not populate the vocabulary. See the [DB guide](../../packages/db/README.md)
for provenance, repeat imports, and other operator commands.

Every embedded row records the model that produced it. To change the model,
set the new `EMBEDDING_MODEL`, then rebuild what the old one made by hand —
nothing rebuilds on its own:

```bash
pnpm --filter @matchwire/jobs queue-status                                          # stale occupations=… chunks=…
pnpm --filter @matchwire/jobs run-task -- rag:reembed_all --payload '{"scope":"stale"}'
pnpm --filter @matchwire/jobs queue-status                                          # … until both are 0
```

Until the rebuild finishes, rows the old model made are outside the meaning
search and the match pools.

## Explore with sample data

Follow [A journey through the codebase](codebase-journey.md) to see how a
candidate’s interest reaches a hiring team through Web or MCP and when a
chat opens. You can read it without loading the sample data below.

The [acceptance seed](../../packages/db/src/scripts/seed-acceptance.ts) creates
fictional candidates, a company, jobs, conversations, and interview states.
Use it only with a fresh, disposable local database for the walkthrough.

To try both roles on a release, build the web app's dependencies and start
only the web server. Use the full stack on the default branch for development.

With the [prerequisites](#prerequisites), use a private machine, a fresh shell,
an unused project and free ports 5432 and 5173. Run the
[source check](https://matchwire.dev/docs/self-hosting#quickstart) in that
shell first. It sets `release_tag` to the newest release tag, and the clone
below reads it. Leave model keys
unset. Stop on any error.

```bash
git clone --branch "$release_tag" --single-branch \
  https://github.com/matchwire/matchwire.git trial
cd trial
mise install
just install
export COMPOSE_PROJECT_NAME=mw_trial
just up --wait db
docker compose exec -T db createdb -U matchwire mw_readme_demo
```

If the database already exists, stop and choose a new name in both commands.
Keep the following URL exported from this same root until the server stops.
Skip the paid embedding command that the import suggests.

```bash
export DATABASE_URL=postgresql://matchwire:matchwire@127.0.0.1:5432/mw_readme_demo
pnpm turbo run build --filter=@matchwire/web^...
pnpm db:migrate
pnpm --filter @matchwire/db import-occupations
pnpm --filter @matchwire/db seed-acceptance
pnpm --filter @matchwire/web dev --host 127.0.0.1
```

Open the local URL printed by the web server. Use the accounts and passwords
printed by the seed. After the walkthrough, press Ctrl+C and run the following
at the trial root. Close that shell before switching tasks. The volume stays
on disk. Never reuse it or these accounts for a real market.

```bash
docker compose --profile infra down
unset DATABASE_URL COMPOSE_PROJECT_NAME
```

| Role                          | Entrance      | Sample email                    | Local fixture password |
| ----------------------------- | ------------- | ------------------------------- | ---------------------- |
| Candidate with activity       | `/signin`     | `miura@example.com`             | `acceptance-walk-594`  |
| Candidate at first onboarding | `/signin`     | `hoshikawa@example.com`         | `acceptance-walk-594`  |
| Candidate with a match card   | `/signin`     | `kasai@example.com`             | `acceptance-walk-594`  |
| Hiring-team admin             | `/org/signin` | `hoshino@aoba-keiso.example.jp` | `acceptance-walk-616`  |

The seed also prints available accounts. These public fixture values are never
credentials for a shared deployment. Separate browser profiles keep the two
roles apart, though the paths no longer collide: with both sessions, `/` is the
candidate home and `/decisions` the candidate's decisions, while `/org` is the
hiring-team home and `/org/decisions` the hiring team's decisions.

Try this route through the product:

1. Candidate: open **Profile**, review imported drafts, then **Terms**
   and **Privacy**. Inspect what is stored and what may be shared.
2. Open **Search**, inspect a job and its condition comparison, save it, and
   confirm it appears in the saved-jobs tab. Saving is private; expressing
   interest is a separate action that reaches the employer.
3. Open **Home** for decisions and ongoing activity, **Calendar** for availability,
   and **Reports** for market counts and activity history.
4. Staff: open **Job postings**, a job's overview, its pipeline, and a candidate
   detail. Open **Messages** for a conversation and team ownership.
5. Match cards: sign in as the candidate with a match card and open **Home** or
   **Decisions** → **Matched jobs** for the one card the engine drew; pass it,
   then undo from the toast. The seed's closing lines name the drawn job and the
   job owner's staff e-mail: sign in as that owner and find the same pair under
   **Matched candidates** on the hiring-team home, on `/org/decisions`, and in
   the job's own room.
6. On either side, open the avatar menu → **Settings** → **AI agents** for the
   connection card. The roles use different MCP URLs.

In Chrome with fictional data, we checked candidate sign-in, profile drafts,
preferences, search, condition comparisons, home, calendar, privacy and reports.
Saving a job increased the saved list from two to three. On the staff side
we checked sign-in, home, jobs, pipeline, candidate detail, conversation
ownership and the connection guide with no configured URL.

We did not send messages, change interviews, complete external OAuth or test
live model calls, embeddings, matching after indexing, email, SMS, payments,
calendar connections or a fresh deployment of release containers.

## Run the schedule by hand

Use a development database. Check `DATABASE_URL` before running a task.
The worker runs the schedule in `packages/jobs/src/runner.ts` in UTC.
The daily group runs in the order needed for the 07:30 JST notifications.
Use the commands below to test a task without waiting for its scheduled run.
If the configured edition fails to load, correct the configuration first.

```bash
pnpm --filter @matchwire/jobs queue-status                       # queue per task, last cron fires, LLM attempts per lane
pnpm --filter @matchwire/jobs run-task -- agent:candidate_scan   # one crontab row, now; waits for quiescence
pnpm --filter @matchwire/jobs run-task -- --group daily          # the night in JST order, one row at a time
pnpm --filter @matchwire/jobs run-task -- --all                  # daily, then weekly, then the sweeps
pnpm --filter @matchwire/jobs run-task -- agent:person_cycle --payload '{"personId":"…"}'
pnpm --filter @matchwire/jobs run-task -- agent:job_fit_person_rejudge --payload '{"personId":"…"}'   # rewrite one person's fit reports now
pnpm --filter @matchwire/jobs queue-prune -- --execute           # drop permanently failed jobs older than 7 days
```

A crontab row is enqueued exactly as the schedule enqueues it; a reaction task
takes its payload through the same envelope the product's writes use. A group
replays one row at a time and waits for the queue to go quiescent between rows,
printing the LLM ledger's movement per step so a replay can be weighed as
spend (ADR-0199). The worker must be running against the same
database, or the rows only queue up.

The dataset's market facts (company scale, offices, tech stacks, salary bands,
working conditions, remote posture) were read off public engineering job
listings; the posting and profile prose is composed by the generator, and every
candidate is a synthetic persona.

For a hosted dev or PR-preview database the same script runs unchanged; the
entrance that supplies its `DATABASE_URL` is an operator concern and lives
with the infrastructure repository, not here. To hand the same state to an
environment where only `psql` reaches the database, render the seeded result
once and replay it there:

```bash
docker compose exec db pg_dump -U matchwire -d matchwire \
  --data-only --disable-triggers --schema=public \
  -T occupations -T spatial_ref_sys > dev-dataset.sql
psql "$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 -f dev-dataset.sql
```

The target has to be migrated and carry the occupation vocabulary first. Prefer
re-running the seed script where the toolchain is available: the dump is a
snapshot of one schema version, while the script re-derives its writes.

## Configure features

[.env.example](../../.env.example) is the development configuration reference.
Local servers load `.env`; exported shell values take precedence.

| Feature                                | Configuration / behavior                                                                                                                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database                               | `DATABASE_URL`; `MW_DB_PORT` changes the Compose host port only, so keep them consistent — `just up` / `migrate` / `db-docs` refuse when the running shared db publishes another host port, or none                        |
| Embedding/indexing                     | `OPENAI_API_KEY`; the worker must process indexing jobs before semantic matching has data                                                                                                                                  |
| LLM-assisted imports and drafts        | `ANTHROPIC_API_KEY`; overrides: `MW_MODEL_FAST`, `MW_MODEL_REASONING`                                                                                                                                                      |
| Email verification, magic links, reset | Both `MW_SMTP_URL` and `MW_SMTP_FROM`; the dev template uses Mailpit                                                                                                                                                       |
| AI connection URL                      | `MW_PUBLIC_BACKEND_URL` must name this checkout's backend origin; the template's `8080` is not a worktree port                                                                                                             |
| MCP OAuth discovery                    | `MW_PUBLIC_WEB_URL` and `MW_PUBLIC_BACKEND_URL` on both services, using origins reachable by the client; the backend origin must be `https://` or loopback `http://` (a plain-http LAN origin refuses to boot the web app) |
| Auth behind a public proxy             | `BETTER_AUTH_URL` is the public web origin                                                                                                                                                                                 |
| Uploaded materials                     | `S3_*`; the local object store is in the infrastructure stack                                                                                                                                                              |
| External imports and free/busy         | Provider-specific `MW_CONNECTOR_*`, distinct from sign-in OAuth clients                                                                                                                                                    |

Without model keys you can explore seeded screens and manual workflows, but you
have not exercised model output or semantic retrieval. An empty index does not
mean “no suitable candidates.” Ordinary Redis alone does not provide the
Upstash REST API expected by `@matchwire/cache`.

## Check a change

Press Ctrl+C in this checkout's `just dev` terminal. Wait for the watchers
to exit and other builds in this checkout to finish. Separate commands can
write to the same `dist` directories. Leave the shared services running.

Before your first `pnpm test` or `pnpm check`, install the Chromium version
that this workspace's Playwright expects. Repeat after Playwright updates
or if the browser cache is missing. CI runs the same install.

```bash
pnpm --filter @matchwire/web-e2e exec playwright install chromium
```

Both checks run helper tests that launch Chromium. If Playwright reports
`Executable doesn't exist`, repeat the install and retry the failed command.
The [UI exploration tests](../../apps/web-e2e/README.md#ui-exploration-browser)
use their own browser.

Run one check at a time. See [How matchwire is tested](testing.md) to choose
a check from a symptom, trace its assertions and see when CI runs it.

```bash
pnpm lint
pnpm typecheck
pnpm readmes:check
pnpm test
pnpm build
pnpm check
```

If TypeScript reports TS7016 for `@matchwire/schema` or mail fails to
generate declarations, check that the watchers have stopped. Force Turbo
to rebuild mail and its dependencies for the checks.

```bash
pnpm turbo run build --filter=@matchwire/mail --force
```

A check can also fail inside another library's `dist`, for example with
TS1005 or TS1010 in `packages/db/dist/index.d.ts`. Turbo's cache can hold an
incomplete declaration, for example after two builds wrote the same `dist`,
and Turbo then restores the same file on every run. The mail command leaves
that library alone. Name the package that owns the file instead, here
`@matchwire/db`. The forced build reads no cache. It rebuilds that package
and its dependencies and replaces their cache entries, so you delete nothing.

```bash
pnpm turbo run build --filter=@matchwire/db --force
```

Retry the command that failed. If it still fails, report the commit, the
command and the first error. For a failure during `just dev`, use the
[development build](#how-development-builds-work) with `--env-mode=loose`.

`pnpm check` is the full repository gate. Database integration and full
browser journeys need extra services and run separately. `just test-int` runs every
integration lane, `just test-int rag web` the named ones, in `db-test`, a
throwaway database with durability off that the recipe starts when it is down
(`MW_TEST_DATABASE_URL` points them elsewhere); the development `db` is left
alone. The lanes run with what CI has: the recipe leaves every name your `.env`
assigns out of them and prints which:

```bash
just test-int
just test-e2e
just test-vrt
WEB_E2E_PORT=$(node scripts/dev-ports.mjs web) pnpm --filter @matchwire/web-e2e test:axe
```

PRs also run one mutation job over every package with a Stryker config
([prompts](../../packages/prompts/README.md), [schema](../../packages/schema/README.md),
[vc](../../packages/vc/README.md), [rag](../../packages/rag/README.md),
[observability](../../packages/observability/README.md));
it measures only the packages the PR diff reaches (`scripts/mutation-affected.mjs`
hands each to turbo as `--filter=...<name>`, and turbo's dependency graph adds
their dependents; a package reached only by files that stay outside its Stryker
sandbox, its Stryker config and `mutate` task untouched, goes in as
`--filter=...^<name>`, its dependents alone) and is
otherwise a short green row. The package guides list the same local commands; the
job needs no service credentials.

Stop the ordinary dev web server before browser lanes use its port. Those lanes
prepare their own databases. See [browser testing](../../apps/web-e2e/README.md)
and [integration prerequisites](../../packages/db/README.md#integration-test-preconditions).

After editing the root README or English product manuals, run `pnpm llms` and
`pnpm llms:check`. Format Markdown with Prettier through pnpm; `pnpm format`
formats the whole repository.

For code/configuration changes, use [README maintenance](../readme-maintenance.md)
to inspect affected guides and record the result in the PR. Start with
`pnpm readmes:impact --base <PR-base-ref>`; the default HEAD base covers only
uncommitted changes.

## Troubleshooting and shutdown

| Symptom                                                               | Next check                                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| DB-backed pages fail                                                  | Check the web health route, database target, and migrations                                                  |
| Occupation picker returns nothing                                     | Run `import-occupations` against the same database                                                           |
| Matches are still preparing                                           | Check worker logs, indexing jobs, and embedding configuration                                                |
| Connection URL is absent or incorrect                                 | Set `MW_PUBLIC_BACKEND_URL` and restart the app                                                              |
| Local email does not arrive                                           | Open Mailpit from `just urls`; verify both SMTP variables                                                    |
| Missing/stale `dist` in integration tests                             | Run the prerequisite build or use `just test-int`                                                            |
| `test-int: could not start db-test`                                   | Follow the fix it prints; the full table is in `packages/db/README.md`                                       |
| Port is occupied                                                      | Identify its owner and use the checkout's ports; leave unrelated services alone                              |
| Local gate green, CI red after a route rename or an interrupted build | turbo replayed a stale or half-written result: rebuild the package with `--force`, then `pnpm check --force` |

Stop native servers with Ctrl+C. `just down` stops the Compose stack and keeps
its volumes. Infrastructure can be shared by other worktrees; leave it running
while they still need it.

A test file removes the temp directories it makes, and the node lanes
(`pnpm test`'s last step, `just test-harness`) fail a green run that leaves one
under its `os.tmpdir()`. On macOS, the command below removes old directories
with specific test prefixes. It skips directories modified in the last hour.
Run it only after the tests finish. On Linux the two roots are
one, `"${TMPDIR:-/tmp}"`.

```bash
find "$(getconf DARWIN_USER_TEMP_DIR)" /private/tmp -maxdepth 1 -type d \( -name 'compact-progress-*' -o -name 'compact-guard-*' -o -name 'mw-renovate-liveness-*' -o -name 'stop-gate-*' -o -name 'sync-main-*' -o -name 'format-changed-*' -o -name 'ensure-deps-*' -o -name 'progress-ledger-*' -o -name 'post-write-*' -o -name 'mw-gitignore-guard-*' -o -name 'graphify-refresh-fixtures-*' -o -name 'wtcreate-fixtures-*' -o -name 'e2e-summary-*' -o -name 'mw-vrt-summary-*' -o -name 'eval-score-reporter-*' -o -name 'golden-live-*' \) -mmin +60 -exec rm -rf {} +
```

For help with a change, see [the contribution guide](../../.github/CONTRIBUTING.md)
or [working with AI](building-with-ai.md). Maintainers can find
[review and dependency workflows](maintenance.md) in a separate guide.
