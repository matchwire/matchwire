# 0055 — Local dev environment: Docker Compose profiles (infra vs app)

Status: Accepted (2026-07-01), amended 2026-09-07 — the one-shared-infra
promise is enforced by a start-up gate on the db host port, not by deriving
`.env` values

## Context

Local development and the execution harness (ADR-0054) need the full backing stack —
Postgres/pgvector, an object store on the S3 API, Valkey, the Langfuse observability
stack, and TEI (ADR-0024) — plus the web/backend application servers. These have **opposite lifecycles**. The
backing services are expensive to start and carry state that is costly to rebuild:
seeded rows, **pgvector embeddings**, Langfuse history, and DBOS system tables
(ADR-0049). The application code, by contrast, changes on every issue and every
worktree and must reload fast.

Treating everything as one undifferentiated `docker compose up` conflates the two: it
either dockerizes the app (killing HMR / fast reload) or forces a full stack restart per
issue (re-seed / re-embed cost). With one worktree per unit and several sessions at once (ADR-0054, ADR-0058), a naive
container-per-worktree model multiplies heavy infra and churns host ports. The stack's
database runs ParadeDB (ADR-0021 hybrid search needs `pg_search`) — one more heavy,
stateful service that should not be rebuilt per issue.

## Decision

Split the local stack by **lifecycle, not by service type**, within the single
`compose.yaml`:

- **Long-lived infra** — Postgres (on the `paradedb/paradedb` image: the dev
  `db`, and `db-test`, the throwaway database the integration lanes run in,
  ADR-0056), Valkey, the object store, the Langfuse stack, and TEI — is brought
  up **once** with `just up` and kept
  running **across issues and worktrees**. There is **no per-issue `down`** of the
  stack; re-seeding and re-embedding on every issue is unacceptable.
- **Short-lived app** — the web/backend servers are the code-under-test. They are
  started on demand by the developer via `just dev`, or by the harness's Playwright
  `webServer` with `reuseExistingServer: !CI` (reuse a running dev server, else start
  one). The app is **not dockerized** in dev, so native execution preserves **HMR / fast
  reload**.
- **Mechanism = Compose profiles**, not separate compose files. An **`infra`** profile
  (db, db-test, redis, the object store, langfuse) sits alongside the existing **`inference`** profile
  (TEI). `just up` brings up `infra`, plus `inference` when embeddings are needed. Add
  `just up` / `just dev` / `just down` recipes to the justfile as the shared human/agent
  command surface (ADR-0054).
- **Parallelism** — parallel worktrees **share the one long-lived infra**. Test
  isolation is at the **database level** (ADR-0056) — the integration lanes'
  databases inside the one shared `db-test`, e2e's inside the dev `db` — not
  the container level: no per-worktree Postgres, no port churn
  on infra. Only the app / preview servers vary per
  worktree; the harness reuses-or-starts them, consumed by the e2e suite (ADR-0057).
- **Server settings of the shared `db` live in its volume**, written by
  `ALTER SYSTEM` from `just migrate` (on every run, after the db is healthy
  and before the migrations, followed by a configuration reload), never in
  the service's `command` or `environment`. Those keys are part of
  compose's config hash, so checkouts branched before and after a change
  would each recreate the container everyone shares on their next `just dev`.
  The dev `db` syncs its data directory with `recovery_init_sync_method =
syncfs` after a crash — the default `fsync` opens every file, and the
  shared db's hundreds of thousands of files kept it down for two hours on a
  loaded VM — and runs `shared_buffers = 256MB` instead of the quarter of the
  VM the image picks at initdb (applied at its next start; nothing restarts
  it). `db-test` is recreated freely and keeps its settings in `command`.

## Alternatives considered

- **Fully-dockerized app in dev** — rejected: container rebuild / bind-mount overhead
  adds HMR and reload latency the native run avoids.
- **Separate `infra.yaml` / `app.yaml` compose files** — rejected: Compose **profiles**
  are the single-file idiom, so one source of truth with less drift between files.
- **Per-issue `up` / `down` of the whole stack** — rejected: slow, and it costs a
  re-seed / re-embed every issue; the maintainer explicitly requires no per-issue
  `down`.
- **A Postgres container per worktree** — rejected: heavy and redundant;
  database-level isolation (ADR-0056) already gives each test file a clean database.
- **Shared `db` settings as `-c` flags in its compose `command`** (how `db-test`
  sets its own) — rejected: every checkout still on the older `compose.yaml`
  and every one on the newer would recreate the shared container in turn,
  disconnecting everyone each time, until no older branch remained.

## Consequences

- One `compose.yaml` gains an `infra` profile; `just up` / `just dev` / `just down`
  become the entry points for humans and agents alike.
- Infra stays warm across the whole backlog: embeddings and seeds survive between issues
  and worktrees, so runs start fast.
- The infra database must provide `pg_search` for hybrid search (ADR-0021); the stack
  therefore runs a ParadeDB image (see ADR-0056).
- Long-lived state is a shared resource: a stuck migration or corrupted volume affects
  every worktree, so DB-level reset (ADR-0056) must account for DBOS system tables
  (ADR-0049).
- Native app execution means Node/toolchain versions are a host concern, not pinned by a
  container image.

**Amendment (2026-09-07).** Sharing one long-lived db across checkouts
has a failure mode this record did not name: compose recreates a container
whenever the checkout's resolved config hash differs from the running one, and
the host-port mapping (`MW_DB_PORT`) is part of that hash — so any checkout
resolving a host port the running shared db does not publish (it publishes
another one, or none at all) makes `just up` recreate it, stopping at `Created`
or moving the port under every other checkout. The promise's enforcement is
therefore a start-up gate, `scripts/check-db-port.mjs`, run before compose by
each recipe that starts a database, for the services it starts: `just up` for
`db` and `db-test`, `just migrate` / `just db-docs` for `db`, `just test-int`
for `db-test` (whose host port is `MW_TEST_DB_PORT`). It compares the port
compose intends with the port the running container publishes and refuses both
a different port and a running container that publishes none, naming the
container, the ports and the fix (`MW_SKIP_DB_PORT_CHECK=1` recreates the
shared container on purpose). Deriving `MW_DB_PORT` or
`DATABASE_URL` into each worktree's `.env` is deliberately NOT the mechanism:
ADR-0125 keeps automation to copying `.env`, and ADR-0071 already rejected
per-worktree `.env` writes for the drift they create.
