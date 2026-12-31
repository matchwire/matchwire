# 0056 — Real-database test harness: no-mock, per-file clone, taxonomy

Status: Accepted (2026-07-01)

## Context

matchwire's data layer is Drizzle over Postgres with **pgvector** and **pg_search**
(ParadeDB BM25) driving hybrid search (ADR-0021). Most of this code is AI-written, so the
tautological-test failure mode ADR-0045 fights is acute: a **mocked database** lets an
agent assert against a fake it also shaped, so the suite is green while real SQL, index
behaviour, and extension semantics go unexercised. The parts most worth testing —
`paradedb.score()` under a `WHERE` clause, RRF fusion, `search_path`, migrations — are
exactly the parts a mock cannot reproduce. We need a harness that runs against a **real**
Postgres, isolates parallel Vitest workers without cross-talk, and stays fast enough to
gate every PR.

## Decision

- **No mocked DB, ever.** Data-layer tests run against real Postgres via Drizzle / real
  SQL. Mocking the database is banned; it recreates the tautological failure of ADR-0045.
- **Isolation = one database per test file via template clone.** Vitest `globalSetup`
  builds one migrated, extension-loaded template (`mw_test_<key>_<run>_template`, where `<key>`
  is the per-checkout web port from `scripts/dev-ports.mjs` — or `MW_TEST_DB_KEY` — and
  `<run>` is the token of the run, so neither parallel worktrees nor parallel runs touch
  each other's databases) **once**; each test file
  then calls `createTestDb()` in its `beforeAll`, which runs
  `CREATE DATABASE mw_test_<key>_<run>_<VITEST_POOL_ID>_<pid>_<counter>_<random> TEMPLATE mw_test_<key>_<run>_template`
  and drops the clone in `afterAll`. This gives **physical isolation** — no file sees
  another file's rows, in the same Vitest worker or in another.
- **Every run has databases of its own, and no run waits for another.** Two
  runs in one checkout take the same key. While the key was the whole
  namespace they shared the template and every database under it: the second
  run's setup dropped the template that the first was cloning, and the first
  run's teardown dropped the second's databases (`template database … does
not exist`, a destroyed clone mid-test). `buildTemplateDatabase` therefore
  draws a token for the run and writes it to `MW_TEST_DB_RUN`, which the
  run's workers and the processes they start inherit, and every name of the
  run is `mw_test_<key>_<run>_…`. `dropTestDatabases` drops that namespace and
  nothing else.
  - **A run marks its namespace while it lives.** The mark is a session-level
    advisory lock on the maintenance database, keyed by the namespace and held
    by a connection of the run's main process. Nothing waits for it. A run
    that is killed loses the mark with its connection, and the setup of the
    next run on the server drops every database under a namespace that
    nobody marks, in any checkout. That setup also drops the names under its
    own key that carry no token, which only the harness before this decision
    wrote.
- **Cache a base for each distinct migration prefix.** In the former journal, 0006
  created two cluster-wide roles and grants to them, and migration 0084
  revoked the grants and dropped the roles. Two replays of that stretch at once
  deadlock on `pg_authid`, so each holds one lock of the server. While every
  template build and every test of a clipped chain replayed from an empty
  database, all of them queued at that lock, and the tests queued inside
  their time limits: with three `db` lanes side by side, a session waited for
  the lock in 368 of 580 samples taken two seconds apart, each lane took 1338
  to 1394 s where one lane alone takes 303 s, and one replay test ran out of
  its 120 s.

  The harness caches a base through 0084 for the former chain. The current
  journal has neither marker and uses its first entry as the base. Global setup builds a
  missing base under the lock and names it `mw_test_roles_<hash>`. The
  hash covers each tag, timestamp and SQL file in the prefix. The template
  and `createScratchDb(tag, { afterRoleMigrations: true })` clone that base.
  Only the template applies the rest of the journal automatically.

  A copied file can still change a role even when its tag is familiar.
  `replayMigrations` locks the replay if any pending entry falls between
  0006 and 0084 inclusive or differs from the shipped entry at that
  position in tag, timestamp or SQL bytes. Known entries before 0006
  and after 0084 run without the lock. When the package journal lacks
  the pair, any pending SQL requires the lock. Files that need it use a
  `beforeAll` with the time limit 0 so that no test spends time waiting
  for another run.

- **A file's time limits follow the machine's load.** A time limit is
  wall-clock time, and the test server and every lane share the machine's
  cores (ADR-0178). With four `db` lanes beside the test runs of other
  sessions the one-minute load average of a 10-core machine stood between 70
  and 97, no session waited for a lock, and a file that takes 58 s beside two
  other lanes took 395 s; one test passed its 30 s at 32 s in all four lanes.
  Each lane therefore names a `load-setup.ts` first among its setup files.
  It multiplies the lane's two limits, 30 s for a test and 60 s for a hook, by
  the number of runnable processes that wait for each core as that file
  starts, rounded up and held between one and ten
  (`stretchedLaneTimeouts` in `packages/db/src/testing/lane-env.ts`). On a
  machine with a free core the factor is one. A limit that a test states
  itself is not stretched, and a test that hangs still fails.
- **Within a file, the reset between cases is one statement:**
  `TRUNCATE <APP_TABLES> RESTART IDENTITY CASCADE` (`truncateAll`; the e2e suite's reset
  runs the same statement over the same list). It rebuilds every table it reaches whatever
  state the table is in, so the reset never has to know who wrote a row — the test, a
  trigger, another connection, a child process, a write that rolled back.
  - **What it reaches** is the list and every table that references a listed table through
    a foreign key, transitively, with their partitions — the Enterprise Edition's tables
    included, which carry no seat in the list and are reached through their `organizations`
    and `persons` foreign keys (`docs/domain-conventions.md`).
  - **What it leaves** is named: the two `*_auth_oauth_resources` tables (configuration the
    auth library seeds once per process), the migration journal, and the queue's schema —
    a test that counts queue rows clears them itself.
  - **The reach is a test, not a convention.** `harness.integration.test.ts` walks a
    clone's catalogue — every ordinary table outside an extension's ownership — and is red
    when a table is neither reached nor named as left out. A new table with no foreign key
    to a reached one must take its seat in the list.
  - **`TRUNCATE` takes `ACCESS EXCLUSIVE` on every table it reaches,** so the reset waits
    for another connection's open transaction and removes its rows with the rest. A row
    written after the reset returns still reaches the next case.
- **Provisioning.** Local integration tests run in `db-test`, a long-lived compose
  **paradedb/paradedb** Postgres of their own (ADR-0055 infra profile), shared by every
  checkout and separate from the development `db`; CI uses the **same image** as a GitHub
  Actions **service container** (`ci.yml`'s `db-int` job). Nothing in either
  outlives a run — every suite rebuilds its template and drops its clones — so both switch
  `fsync`, `synchronous_commit` and `full_page_writes` off (`.github/actions/ephemeral-db`
  in CI, the service's `command` locally). `db-test` keeps no named volume: one whose data an abrupt stop broke is
  discarded with its anonymous volume (`docker compose rm -sfv db-test`) and started fresh. The development `db` holds the maintainer's data and e2e's databases and keeps its
  durability. The per-file clone is a small helper
  (`packages/db/src/testing/harness.ts`) built on Postgres-native `TEMPLATE`, so we take
  **no dependency** on niche provisioning libs (IntegreSQL, pgtestdb, Testcontainers).
- **Taxonomy via per-package Vitest config pairs + file-suffix conventions** (each
  package pairs its unit config with a `vitest.integration.config.ts` — or the
  inverse in `packages/db` — carrying the per-package differences: setupFiles,
  pool, globalSetup, timeouts). There is no root `vitest.config`; bundling the
  packages as Vitest projects was adjudicated and rejected — it would
  bypass the `check-int-preconditions.mjs` guard below (which lives in the
  package-script layer), create a second execution surface outside turbo's
  per-package cache, and duplicate the per-package config differences:
  - **unit** (`*.test.ts`) — pure logic; optional PGlite fast lane.
  - **integration** (`*.integration.test.ts`) — real DB + extensions.
  - **e2e** — defined in ADR-0057.
  - **vrt** — visual regression against `/styleguide` (ADR-0097 layer ④).
- **There is no separate `contract` layer (`*.contract.test.ts`).** MCP/REST boundary tests
  keep integration naming: in-process `InMemoryTransport.createLinkedPair()` tests
  (ADR-0014) that need a DB are `*.integration.test.ts`; DB-free surface checks are
  plain `*.test.ts`. No dedicated contract suffix exists or will be introduced — the
  machine gate for the schema boundary is the Zod→OpenAPI diff (`openapi.yml`,
  ADR-0052).
- **PGlite is an optional fast lane only** for extension-independent pure logic. WASM
  Postgres cannot run pg_search (BM25), the core of hybrid search (ADR-0021), so it is
  **never** used for search or core-DB tests.
- **Every integration lane runs at most three test files at once.**
  `INTEGRATION_LANE_WIDTH` in `packages/db/src/testing/lane-env.ts` is three,
  or vitest's own width (one fewer than the cores, at least one) on a machine
  where that is smaller, and every integration config sets `maxWorkers` to it,
  so `just test-int <lane>`, a bare `pnpm --filter <pkg> test:int` and the
  lane's step of CI's `db-int` all run at one width. The backend lane took
  this width first, for the reason measured below. The `db`, `rag`, `jobs`,
  `mcp` and `web` lanes use the same limit because all checkouts share
  one database server's connection budget. On a 10-core laptop, Vitest
  starts nine forks per lane by default.
  Each fork opens its own pools on `db-test`, which every checkout shares and
  which accepts 100 connections. Two lanes of two checkouts at nine forks each
  reached `sorry, too many clients already`. At three forks each, two whole
  `just test-int` runs started together in two checkouts held at most 41
  connections between them, up to 23 in one checkout, and the server held 45
  at that moment with the other work of the machine. CI runs these lanes on 4 vCPU, where
  vitest's width is already three, so CI's width does not move.

  The backend lane's
  quality files start, per test, a backend child process, `tsx` children and
  database clones, and one of them a build in a second checkout, so at
  vitest's width on a 10-core laptop (nine files) the lane fills the machine
  by itself. Measured
  2026-12-09 on that laptop, no other test run or build beside the lane but
  what a row names (the load was 3–9 before a run, the upper end right after
  the run before it; the load column is the runs that sampled it each minute,
  every sample after the first), the tree
  otherwise `main`'s, 32 files and 173 tests:

  | Width                                         | Load (1 min) during | Result            | Wall      | Test time     | Test time ÷ wall |
  | --------------------------------------------- | ------------------- | ----------------- | --------- | ------------- | ---------------- |
  | nine (vitest's own), two runs                 | 16–25               | 3 and 4 tests red | 555–568 s | 4,159–4,627 s | 7.5–8.1          |
  | three, four runs                              | 6–13                | green, each run   | 517–701 s | 1,524–2,067 s | 2.9              |
  | three, beside four CPU-bound processes, twice | 9–22                | green, each run   | 735–831 s | 2,154–2,438 s | 2.9              |
  | three, beside eight CPU-bound processes, once | 19–27               | 1 test red        | 1,010 s   | 2,963 s       | 2.9              |

  At nine files the red tests were each at a time limit of their own, and the
  same set never turned red in two runs (two earlier runs the same day: 4 and 2 red);
  alone, each of those files is green in a fraction of the time it takes inside
  the lane (`quality-record`: 51 s alone, 355 s in the lane). The extra test
  time at nine files is waiting, not work. The width is not bought for speed:
  within one hour on one tree nine files took 568 s and three took 610–701 s.
  Three is the width the required check already runs at on its 4 vCPU runner
  (25 pushes to `main` on 2026-12-08: 444–751 s wall, test time 2.8 times the
  wall, none red), so CI's width and cost do not move. The lane's time limits
  stay as they are: what a test loses to contention has no upper bound
  (ADR-0178), so a longer limit moves the red to another test and finds a
  stalled one later. What is left is load from outside the lane — beside eight
  CPU-bound processes one test's 20 s child budget ran out at three files too.
  A runner wider than 4 vCPU does not make this lane faster until the number is
  measured again.

- **What the backend lane's quality tests do inside a time limit is the work
  they test.** Set-up that a test repeats, or that waits for another checkout,
  spends the limit on something the test does not check. On 2026-12-26, beside
  other checkouts' work, the lane had two red tests at its width of three,
  although no other test command of this change's own checkouts ran beside it
  (the table below). Tracing the lane's processes and the database server
  revealed three causes of delay. Each change below addresses one cause.
  - **A child clones the lane's template.** A test that starts another process
    under a namespace of its own hands it `templateDatabaseName()` as
    `MW_TEST_DB_TEMPLATE`, and `buildTemplateDatabase` clones that template.
    Before, the child replayed every migration behind the server's one replay
    lock. `quality-actor-owner`, run without the rest of the lane, ran out of
    its 45 s there; in the run after it up to 11 sessions waited for that
    lock. A missing template is an error and never a replay. The workers of
    `quality-revisions.integration.test.ts` run another checkout's code and
    still build their template from its migrations.
  - **A tool's schema is compiled once per process.** The MCP client of the
    time compiled the output schema of every tool each time it listed the
    tools, 0.4 to 0.8 s of CPU. In one test that was 10 of 21.5 s. The client
    that replaced it compiles all of them at the first call after each
    listing, 0.3 to 0.4 s.
    `apps/backend/src/testing/quality-validator.ts` keeps the compiled schema
    under its text, and the clients of the quality worlds validate through it.
  - **Node strips the types of a world's product processes.** The backend and
    the delivery worker of a world start with
    `apps/backend/src/testing/quality-source.ts` in the place of `tsx`. In
    the traces of the table a backend child used 3.4 s of CPU in its whole life
    before and 2.4 and 2.1 s after, and the lane starts 126 such processes.

  The lane before and after, 31 files and 142 tests. No other test command of
  this change's own checkouts ran beside it.
  In the first run after, the build that `quality-revisions` makes ran one
  package at a time; the second run has it at turbo's own width again:

  |                                       | Before      | After     | After, second run |
  | ------------------------------------- | ----------- | --------- | ----------------- |
  | Result                                | 2 tests red | green     | green             |
  | Load (1 min) at the start and the end | 23 and 34   | 37 and 34 | 21 and 15         |
  | Wall                                  | 803 s       | 470 s     | 342 s             |
  | Test time                             | 2,297 s     | 1,308 s   | 939 s             |
  | `quality-actor-owner`, limit 45 s     | red at 45 s | 19 s      | 10 s              |
  | The other red test, limit 30 s        | red at 30 s | 18 s      | 13 s              |
  | `quality-record`, all its tests       | 321 s       | 125 s     | 118 s             |

  The replay alone did not carry it: with only that repaired, and the second
  checkout built one package at a time, the tests of `quality-record` took 302 s
  at a load of 29 to 47.

- **Selective invocation through `just`** recipes (`test`, `test-int`, `test-e2e`,
  `test-vrt`) over turbo — the shared human/agent interface (ADR-0054). Mutation is
  **not** a `just` recipe: it runs as a per-package `pnpm mutate` script and the
  one PR job in `mutation.yml` (ADR-0045).
- **This extends ADR-0045.** Spec-derived, property-based (fast-check), and mutation
  layers ride on top; deterministic package mutation checks run on the PRs
  whose diff reaches a mutated package.
- **CI owns routine integration runs.** Two concurrent local runs of the
  MCP lane took 13,342 and 13,288 seconds. Tests that timed out passed
  on isolated servers. Selecting lanes by package also started the
  whole MCP suite for a change to descriptions. Serializing local runs would keep
  the duplicate work and make other checkouts wait.
  The required `db-int` job already checks each ordinary PR revision,
  including each layer of a stack. The
  [Rust compiler guide](https://rustc-dev-guide.rust-lang.org/tests/running.html)
  also separates focused local tests from broader CI coverage.
  [Django](https://docs.djangoproject.com/en/dev/internals/contributing/writing-code/unit-tests/#running-only-some-of-the-tests)
  lets contributors select individual tests to get feedback sooner.
- **CI depth by trigger.** Every PR but the release PR (ADR-0041) runs unit (`check`) + **all** integration lanes
  (db/jobs/rag/mcp/backend/web via `ci.yml` `db-int`, merge-blocking, on Blacksmith
  runners) + vrt + full E2E and fixed MCP/UI journeys (`e2e.yml`). Every stack
  layer runs both journeys; manual dispatch preserves production reproduction.
  Mutation's one job runs on every PR and measures only the packages the diff
  reaches (`scripts/mutation-affected.mjs`, handed to turbo as one `--filter`
  per package so turbo's dependency graph adds their dependents), plus on demand
  (`mutation.yml`).
- **CI replays an integration suite whose inputs did not move.** The `db-int` job runs each
  suite as turbo's `test:int` task, one package after another, and a suite whose hash a
  saved entry answers is not run again (ADR-0062). The hash covers the package's own
  files, the build of every workspace dependency — so a migration in `packages/db` or a
  change to `packages/schema` runs all six — the external packages the lockfile resolves
  for it, `check-int-preconditions.mjs`, and the two files that decide the database, `ci.yml` (the image
  digest) and `.github/actions/ephemeral-db/action.yml`. Two packages add to that: web's
  suite waits for its own build, because it boots the real server bundle, and the
  backend's hashes `pnpm-lock.yaml` and `pnpm-workspace.yaml`, because
  `quality-revisions.integration.test.ts` installs and builds a second checkout of the
  tree. `scripts/turbo-root-inputs.test.mjs` is red when an integration test spells a
  path outside its package that its task does not hash, and the daily run of `db-int`
  replays nothing. Turbo withholds every environment variable a task does not name, so
  the task passes `DATABASE_URL` and the mail decoys through (ADR-0125); a variable a
  suite comes to need is added there. `just test-int` runs the package scripts directly
  and never replays: whoever asks for the suite by hand wants it run.

- **Local preconditions are a checked contract, not a convention.** A lane
  consumes its workspace dependencies as **built `dist` subpath exports**
  (`@matchwire/db/testing`), so the harness that runs is compiled output, not `src`. The harness keeps its declared
  `graphile-worker` dependency external: its CommonJS dynamic requires must run
  in the native package for standalone Node consumers as well as Vitest.
  Three preconditions therefore hold before any lane runs, and each is enforced rather
  than documented:
  - **Dependencies are built.** Every `test:int` script runs
    `scripts/check-int-preconditions.mjs` first, which compares each transitive workspace
    dependency's `dist` mtime against its `src` and hard-fails, listing every offender plus
    `pnpm turbo run build --filter=<pkg>^...`. It lives in the manifest (always current
    source), not in the harness — a check shipped inside a stale `dist` cannot detect its
    own staleness. It never rebuilds automatically: explicit hard error over implicit
    repair. `MW_SKIP_INT_PRECHECK=1` is the escape hatch, and `just test-int` performs the
    same build the CI lane does.
    The comparison is timestamps, so a rebase or checkout that rewrites a `src` file with
    the same content leaves `dist` looking stale while turbo answers the build from its
    cache and does not rewrite `dist`. The gate still stops and names the build that ends
    it (`--force`); `just test-int`, which owns the build, rebuilds exactly the packages the
    gate would flag as stale without the cache before it starts a lane.
  - **The target is resolved in one order.** `DATABASE_URL` → repo-root `.env` → the
    built-in `localhost:5432` default. `just test-int` is the entrance that fixes the head of
    that order: it hands every lane `DATABASE_URL` set to the test database —
    `MW_TEST_DATABASE_URL` when set, else `db-test` on `MW_TEST_DB_PORT` (default 5433),
    which it starts when it is down — so the harness, a test and a child process all reach
    the same cluster. A bare `pnpm --filter <pkg> test:int` fixes nothing and reaches the
    development `db` through `.env`. A `test:int` test that hands
    the cluster to another process — a replay that starts its own worker, a spawned
    script — asks the harness for the resolved URL (`baseDatabaseUrl()`, or
    `urlForDatabase()` for one database on it) and never reads `DATABASE_URL` from its
    own environment: in a shell that exported nothing the variable is absent while the
    harness has already resolved the target.
  - **A wrong target says so.** Failed admin connections are wrapped with the URL dialed
    (password redacted), its source, and the recovery path — `28P01` specifically names a
    foreign Postgres occupying the port. A cluster without `pg_search` warns (ParadeDB is
    the supported target; plain Postgres + pgvector still runs the non-search lanes).
    The compose host ports are `MW_DB_PORT` (default `5432`) and `MW_TEST_DB_PORT`
    (default `5433`) for machines where one is taken.
  - **The symptom table is the entry point.** A stale `dist` does not announce itself
    as staleness — it surfaces as unrelated SQL or vocabulary errors raised by code the
    working tree no longer contains. `packages/db/README.md` carries the
    symptom → cause → recovery table for exactly that class, and it is the document to
    reach for before debugging a lane failure that makes no sense against `src`.

## Alternatives considered

- **Mock the DB** — rejected: reproduces the tautological failure mode (ADR-0045) and
  hides the extension / SQL behaviour we most need to test.
- **Transaction-rollback isolation** — rejected as default: connection pools, the queue's
  workers and async work commit **outside** a single test transaction, so an outer
  rollback is unsound.
- **Truncate only the tables that hold rows** — rejected: it keeps the isolation and
  returns almost nothing. Postgres refuses to truncate a table a foreign key references
  unless the referencing tables are truncated in the same statement, empty or not, so
  `CASCADE` stays; a dirty `organizations` reaches 90 tables and a dirty `persons` 75
  (123 together, of the 144 the full reset rebuilds, partitions counted). Over 1,149
  resets sampled from `packages/db`'s lane, `organizations` was dirty in 90% and
  `persons` in 76%, and the dirty-only statement still rebuilt a median 88% (mean 77%)
  of what the full reset rebuilds: 115 ms against 146–192 ms on a database with CI's
  durability settings. That is about 15 ms a test, bought with a detection query and a
  separate identity restart.
- **Reset with `DELETE`** — rejected: 5–17 ms against 146–206 ms, and the previous case
  leaks into the next in three ways, each reproduced. BM25 keeps deleted documents in its
  statistics: three documents scored 0.3050 / 0.1557 after 200 deleted ones, 0.5909 /
  0.4700 after a `TRUNCATE` or in a fresh database. HNSW counts dead rows as candidates:
  a top-5 query over five live vectors returned none after 300 nearer ones were deleted.
  And a heap that was written to hands rows back in another order: two rows inserted
  "first", "second" came back "second", "first" from a `SELECT` with no `ORDER BY`.
  Leaving `chunks` and `occupations` on `TRUNCATE` (25–44 ms) closes the first two; the
  third reaches every table, and only the physical state `TRUNCATE` leaves closes it.
- **Re-clone the template for every case** — rejected: 220–454 ms, slower than the reset.
- **Schema-per-worker** — rejected: pgvector / pg_search index and `search_path` fidelity
  is worse than separate databases.
- **One shared, serialized test DB** — rejected: slow and flaky under parallelism.
- **Raise `max_connections` of `db-test`** — rejected: a new `command` in
  `compose.yaml` makes checkouts with the old file and with the new one
  recreate the shared container in turn, under each other's running lanes,
  and `ALTER SYSTEM` needs a restart of a container that other runs are
  using. Fewer forks need no change to the server.
- **Make the test commands of every checkout wait in one queue for the machine**
  — rejected after a trial. The backend lane failed in both full runs even
  though each had the queue to itself. The tests still spent their time
  limits on set-up. One command waited 73 minutes to run for 148 s.
- **Make a second run in the same checkout wait for the first** — rejected
  after a trial. This queue made unrelated runs wait for each other.
  Adding one token to the name gives each run its own namespace.
- **Keep every replay behind the replay lock and give the tests longer
  limits** — rejected: the wait grows with the number of runs on the machine,
  so no limit holds, and the replays of the same 85 migrations are work that
  one clone replaces.
- **Hold a lane back while the machine is loaded** — rejected: it is the
  queue again, and the runs of the other sessions do not slow down for it.
  The limit is what read the load as a failure, so the limit follows the
  load.
- **Narrow the backend lane in `just test-int` only** — rejected: a bare
  `pnpm --filter @matchwire/backend test:int` would keep vitest's width and the
  same red, and the width would be decided in two places.
- **Give the backend lane's heavy files a lane or a sequential group of their
  own** — rejected: it changes the shape of CI's jobs and the required checks,
  and 24 of the lane's 31 files are quality files, so the group is most of the
  lane. One file at a time also leaves each test its repeated set-up: without
  the rest of the lane `quality-actor-owner` still ran out of its limit.
- **Build the second checkout of `quality-revisions` one package at a time** —
  rejected: packages build side by side only in the first half minute, then
  their order leaves one at a time, so the option takes little from the other
  files.
- **Bundle the backend child once per lane** — rejected: Node's own type
  stripping takes the cost of `tsx` out without a build step in the global
  set-up and without a second form of the code under test.
- **Neon branch-per-file for search** — rejected: Neon's pg_search (ADR-0029) lags
  upstream ParadeDB and is missing BM25 fixes that hybrid search relies on
  (`paradedb.score()` NULL under `WHERE`, planner crash on `UNNEST`/`JOIN` over a BM25
  index, wrong scores under filters). Pin the paradedb image instead.

## Consequences

- A template-clone helper goes into `packages/db`, plus the per-package Vitest config
  pairs and the `just` recipes above. The absence of a root `vitest.config` is
  intentional, not an unfinished migration.
- Depends on the **paradedb/paradedb** image being in place (ADR-0055).
- Real-DB tests require Docker running locally.
- **A lane with more than three files can take longer on an idle machine than
  at vitest's width.** That was not measured for the five lanes, and the
  width is not bought for speed. Beside the other work of a busy 10-core
  machine the `db` lane, 206 files, took 23 to 25 minutes at three files.
- **A run that is stopped (not killed) keeps its checkout's lock**, and the
  next run in that checkout waits for it and names its process. End that
  process to let the next run start.
- **The queue's schema is outside the reset.** A test that counts queue rows deletes them
  itself, and a job left by one case is still queued in the next.
