# @matchwire/db

[Package map](../README.md) · [Development](../../docs/development/README.md)

The matchwire data and domain layer: PostgreSQL + pgvector via Drizzle ORM.
Shared operations enforce identity, disclosure, and state transitions for both
the web app and MCP tools. The local stack uses ParadeDB for pg_search/BM25.

## Local setup

```sh
docker compose up -d db                 # local ParadeDB on :5432
export DATABASE_URL=postgresql://matchwire:matchwire@localhost:5432/matchwire
pnpm turbo run build --filter=@matchwire/db^...
pnpm --filter @matchwire/db db:migrate  # apply migrations
```

`just migrate` runs this migrate step for you (and `just dev` runs it before
starting the app), so a manual run is only needed off the `just` path.
Before migrating, `just migrate` also writes the shared compose db's server
settings into its volume with `ALTER SYSTEM` on every run and reloads its
configuration (ADR-0055): `recovery_init_sync_method = syncfs`, so a crash's
recovery does not first fsync every file, and `shared_buffers = 256MB`, which
waits for the db's next start. It prints nothing when the write succeeds;
when Docker or psql fails, its own error is printed and the migrations go
on.

The core command does not apply a loaded edition module's journal. Root
`pnpm db:migrate` (`scripts/db-migrate.mjs`, the line every deploy path and
`just migrate` run) applies the core journal first and then, when
`@matchwire/ee/migrate` resolves from `apps/backend` (a `just ee-dev`
checkout, the production backend image), the installed module's journal. That
arm imports this package's dist, so it names
`pnpm exec turbo run build --filter=@matchwire/db` and stops when the dist is
missing; `node scripts/db-migrate.mjs --plan` prints the arms a tree would run.

A process that does NOT migrate but reads application tables — the Railway
`worker` service is the one that has no pre-deploy command — waits on
`waitForCoreMigrations` before its first query, so a freshly created
environment is a quiet wait rather than a crash loop against tables the
migrating service has not created yet. For ordinary journals the predicate is drizzle's own
bookkeeping (`drizzle.__drizzle_migrations`) compared against the last entry of
this build's journal, and it throws once the deadline passes so a deployment
that never migrates stays visible.

`waitForMigrations` is the same wait over any journal's bookkeeping table. A
loaded edition module's journal is applied by the installed module's arm of
root `pnpm db:migrate`, and its table and target reach the gate as data
through the edition seam — this package must not import `@matchwire/ee` — so
the worker can wait for that chain too instead of letting an edition-gated job
report a missing table on its own clock.
First-admin creation and disposable sample data are covered in the
[development guide](../../docs/development/README.md).

### Upgrading through the initial migration

A fresh installation starts with [one initial migration](drizzle/0000_initial_schema.sql)
and then runs the migrations that follow it.
An existing installation must first finish the old journal through
`0293_delete_assessment_leftovers` on `v71.2.2`, the last release that
carries it. The command checks every receipt in ID order. It accepts the
294 entries of that release or one of the two reviewed sequences of 296
entries that include two temporary backfills. One of the two comes from a
database that applied some files before their comments and messages changed.
Never infer compatibility from a count or the final timestamp alone.
The package declares `matchwireMigrationCompatibility: 1` so a host can
identify this support even when the workspace version is `0.0.0`.

Keep both the reserved first tag `0000_initial_schema` and
`drizzle/meta/_compatibility.json` together. A journal with neither
continues to support ordinary upgrades. With either marker, both the
command and the worker require a matching pair. The command locks the
session before inspecting the database. A worker checks a consistent
snapshot on each attempt and waits for commit.

After an ordinary journal succeeds, even when nothing was pending,
`db:migrate` reports `migration history: count=<count> sha256=<digest>`.
It reads the committed receipts in ID order. Keep this summary with
the release record. An unavailable summary cannot establish compatibility.
The summary alone never approves an upgrade.

The [metadata format](src/migration-compatibility.ts) uses version 1.
Set `previousRelease` to the last tag with the complete old chain. Set
`count` to its length. For a sequence of this length, put the lowercase
SHA-256 of the UTF-8 bytes of `JSON.stringify(pairs)` in `digests`.
For each approved sequence of another length, add its `count` and `digest` as
one pair in `additionalHistories`. Use the initial timestamp to identify
the end of the old history before checking later receipts.
Each receipt pair contains the decimal timestamp string and the lowercase SHA-256
of the whole SQL file, in application order. Compare release artifacts
and replay each upgrade on a disposable database. Verify data conversions
and the final schema before accepting even a comment change or a mix of
releases. Keep the approval evidence separately.

Use the old final timestamp for the initial entry. For every entry record
`when`, the SQL `hash`, the required qualified relations, their PostgreSQL
kinds and columns, and any retired relations and columns. For a capture
parent, set `defaultPartition` to its qualified permanent child. Both
the command and the worker require that child to be attached as the
default. Monthly children change with time and stay outside the proof.
List only schemas
created exclusively by this journal in `ownedSchemas`. Include objects that
would prevent a clean installation. Leave out unrelated packages and
extensions. A fresh install must have no managed objects or receipts.
A complete old installation keeps all receipts. Each subsequent migration
starts at `0001` or later and needs a strictly later timestamp and a new
entry in the metadata. Older workers can accept a longer
history only while their required objects and verified prefix still exist.

If the command refuses a database, stop and ask the release maintainer
to compare its history and catalog with the release artifacts. Never
edit receipts or run an old migrator against an unknown history. Only
after confirming an exact incomplete prefix, verify the target, backup
and restore procedure. Run the normal `pnpm db:migrate` from the
`previousRelease` tag with all conversion and deletion safeguards.
Confirm the full sequence, data and schema before retrying the upgrade.
Resolve any unexplained differences separately.

## Find the owning code

- [src/index.ts](src/index.ts): public domain operations and types.
- [src/schema.ts](src/schema.ts): table definitions and generated-reference prose.
- [drizzle/](drizzle/): committed core migration journal.
- [src/scripts/](src/scripts/): migrations, bootstrap, imports, and sample data.

Use domain operations for product reads and writes rather than raw table access
from routes or tools. Viewer identity and disclosure are required even when a
database query itself is valid; see [domain conventions](../../docs/domain-conventions.md).

## Schema documentation

[`docs/db`](../../docs/db/README.md) holds the rendered schema — an overview,
an ER diagram per subject and one page per table — generated by tbls from the
migration chain (ADR-0166). It is generated output: never hand-edit it, and regenerate it
in the same PR as any schema change.

```sh
just db-docs           # re-render docs/db (needs `just up` and `mise install`)
just db-docs --check   # compare instead of write — the gate CI's db-int job runs
```

The render replays the migration journal into a throwaway `mw_docs_<port>`
database and drops it again, so it never reads — or disturbs — your dev data.

The descriptions on those pages are this module's own prose: the comment block
directly above a table or column in `src/schema.ts` is applied to the throwaway
database as `COMMENT ON` before tbls reads it. Write documentation there and it
appears in `docs/db` on the next render; a real database keeps no comments.

The templates in [`tbls/`](tbls/) decide what the diagrams show. They read a
reference without a foreign key from the column's name, such as `job_id` or
`person_token`. If you add a UUID column with a new name of this kind, add the
name to both `.mermaid.tmpl` files.

## Table registries

A new table takes a seat in every registry and standing sweep that enumerates
tables, and each seat is counted BEFORE the first gate run — the rule and its
reasoning live in the "A NEW TABLE's census" paragraph of
[`docs/domain-conventions.md`](../../docs/domain-conventions.md); this list
only says where the seats are.

| Seat                              | Where                                                               |
| --------------------------------- | ------------------------------------------------------------------- |
| Erasure classification (ADR-0092) | `PERSON_ERASURE_CLASSIFICATION` in `src/erasure-coverage.ts`        |
| Choke-write owners (ADR-0101)     | `CHOKE_WRITE_PROTECTION` in `src/choke-write-coverage.ts`           |
| Erasure door callers (ADR-0092)   | `ERASURE_DOOR_CALLERS` in `src/erasure-door-callers.ts`             |
| Capture partition tier (ADR-0114) | `CAPTURE_PARTITION_REGISTRY` in `src/capture-partition-registry.ts` |
| Integration-test truncation list  | `APP_TABLES` in `src/testing/harness.ts`                            |
| Tenancy walk's person-owned list  | `PERSON_OWNED_TABLES` in `src/testing/person-owned-tables.ts`       |
| Schema documentation viewpoint    | one of the `viewpoints` in the repo-root `.tbls.yml`                |

The truncation list's seat is held against a clone's catalogue. `truncateAll`
empties `APP_TABLES` and every table that references a listed table through a
foreign key, transitively, and `src/testing/harness.integration.test.ts` walks
the catalogue and is red when a table is neither reached nor named there as
left out (ADR-0056). A table with no foreign key to a reached one
needs its own entry; one that references `organizations` or `persons` is
reached without it.

## Integration-test preconditions

Integration lanes (ADR-0056) have three local preconditions. Each one fails
_silently_ when broken — the symptom always shows up somewhere else — so each is
now checked automatically.

| Symptom                                                                                                                                                                                                                                                                                   | Cause                                                                                                                                                                                                                                                                                                                                      | Recovery                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `integration-test precondition failed: … stale build output`                                                                                                                                                                                                                              | A workspace dependency's `dist` is missing or older than its `src`; lanes load them as `dist` subpaths.                                                                                                                                                                                                                                    | `pnpm turbo run build --filter=<pkg>^...` (or just use `just test-int`). When turbo answers `cache hit` and the gate still fails, a rebase or checkout moved only the timestamps of `src`: add `--force` (`just test-int` does that itself).                     |
| `relation "…" does not exist` in `truncateAll`, or vocabulary from a previous rename                                                                                                                                                                                                      | Same stale `dist`, before the gate existed: the template DB is migrated from current `drizzle/` while the harness runs old compiled code.                                                                                                                                                                                                  | Rebuild as above. Never "fix" the schema to match — `src` is right, the build output is not.                                                                                                                                                                     |
| `template database "mw_test_<key>_template" does not exist`, `database "mw_test_<key>_…" does not exist` or `Connection terminated unexpectedly` while another integration run is going in the same checkout. The `relation "…" does not exist` of the row above can have this cause too. | One of the two runs started from a commit in which every run of a checkout shared the names `mw_test_<key>_…`: there each run's setup drops and rebuilds the template, and the first run to finish drops every database under the key. Since then a run names its databases `mw_test_<key>_<run>_…` and touches no other run's (ADR-0056). | Take `main` into the checkout, then run again.                                                                                                                                                                                                                   |
| `28P01` / password authentication failed at startup                                                                                                                                                                                                                                       | `DATABASE_URL`'s port belongs to a **different** Postgres (another project's container squatting on 5432).                                                                                                                                                                                                                                 | `docker ps --filter publish=5432` to identify it; point `DATABASE_URL` (and `MW_DB_PORT`) at matchwire's — the `check-db-port` gate below names the running port.                                                                                                |
| `check-db-port: refusing to run \`docker compose up\``                                                                                                                                                                                                                                    | This checkout's `MW_DB_PORT` resolves to a host port the **running** shared db does not publish — it publishes another one, or none at all; compose would recreate it.                                                                                                                                                                     | Another port: set `MW_DB_PORT` and `DATABASE_URL`'s port to the observed one. None: `docker ps --filter publish=<port>` shows what holds the intended port; free it or pick a free one. `MW_SKIP_DB_PORT_CHECK=1` only to recreate the shared db on purpose.     |
| `ECONNREFUSED`                                                                                                                                                                                                                                                                            | Local infra is not running.                                                                                                                                                                                                                                                                                                                | `just up`, then `just migrate`.                                                                                                                                                                                                                                  |
| `test-int: could not start db-test`                                                                                                                                                                                                                                                       | `just test-int` could not start the test database: Docker is down, `MW_TEST_DB_PORT` (default 5433) is held by something else, or the container never turns healthy.                                                                                                                                                                       | Docker down: start it, then `just up`. Port held: set `MW_TEST_DB_PORT` to a free port in every checkout's `.env`, then `just up`. Never healthy (an abrupt stop broke its data): `docker compose rm -sfv db-test`; the next `just test-int` starts a fresh one. |
| `warning: … has no pg_search available`                                                                                                                                                                                                                                                   | The cluster is not ParadeDB (ADR-0021) — likely the wrong target. Search/BM25 tests will fail.                                                                                                                                                                                                                                             | `just up` for the compose ParadeDB, or accept it if you deliberately run plain Postgres + pgvector.                                                                                                                                                              |
| The occupation picker always shows the empty state                                                                                                                                                                                                                                        | Migrations leave `occupations` empty. An operator must import the vocabulary separately.                                                                                                                                                                                                                                                   | `pnpm --filter @matchwire/db import-occupations`                                                                                                                                                                                                                 |

The connection target resolves in this order: `DATABASE_URL` → the repo-root
`.env` → the built-in `localhost:5432` default. `just test-int [lane…]` fixes
the head of that order: it hands every lane `DATABASE_URL` set to `db-test`,
the compose database kept for these tests (durability off, no named volume),
on `127.0.0.1:${MW_TEST_DB_PORT:-5433}`, and
starts it when it is down — or to `MW_TEST_DATABASE_URL` when that is set, in
the shell or `.env`, leaving `db-test` alone. A bare
`pnpm --filter <pkg> test:int` reaches the development `db` through `.env`;
`DATABASE_URL=postgresql://matchwire:matchwire@127.0.0.1:5433/matchwire` in
front of it reaches `db-test`, with the `ECONNREFUSED` row above when that is
down. `MW_DB_PORT` only moves the **compose host port** of `db`; keep
`DATABASE_URL`'s port equal to it. A `test:int`
test that passes the cluster on to another process takes the resolved URL from
`baseDatabaseUrl()` (`@matchwire/db/testing`), not from `process.env`: the
variable is absent in a shell that exported nothing. When that process builds a
namespace of its own with `buildTemplateDatabase()`, hand it
`templateDatabaseName()` as `MW_TEST_DB_TEMPLATE`: it then clones the lane's
template and waits for no migration replay inside the test's time limit
(ADR-0056).

A lane does not read the rest of the environment as it finds it. `just test-int`
reads the `.env` that `just` loaded (the first one walking up from the repo
root) and leaves every name it assigns out of each lane's process, also when
the shell set the same name; it prints how many names and which, never a value,
and stops before any lane starts when the file is there but cannot be read. A
lane so runs with what CI has, whatever the `.env` says. To hand a lane a
variable on purpose, run `pnpm --filter <pkg> test:int` directly. Behind that,
the variables in `src/testing/lane-env.ts` (`@matchwire/db/testing/lane-env`) —
today the mail transport pair, `MW_SMTP_URL` and `MW_SMTP_FROM` — are held
empty in every integration lane's workers through the lane config's `test.env`,
so a shell that exports mail, or CI's decoys, give the same results. A suite
that needs one configured sets it inside the file. The same definition holds
one switch on, `MW_POOL_REENTRY_GUARD`: with it, a connection asked of a pool from inside
a transaction its handle opened is rejected with `PoolReentryError` (see the
client section below). A new lane takes the same line in its config;
`scripts/integration-lane-pins.test.mjs` is red until it does (ADR-0125).

## Scripts

- `db:generate` — generate a SQL migration from `src/schema.ts`. A column rename
  asks create-or-rename interactively and needs a TTY (wrap it in `expect`
  under a non-TTY runner); format the generated `drizzle/meta/*.json` before
  committing.
- `db:migrate` — apply migrations to `DATABASE_URL` through
  `src/scripts/migrate.ts`: drizzle-orm's migrator (one transaction over every
  pending entry, drizzle's own bookkeeping) between a report of the state —
  the latest applied tag and the pending tags — and, on failure, the tag, the
  statement's position, the Postgres error fields, the statement text and the
  state after rollback. Ordinary journals also forward Postgres NOTICEs.
  Consolidated journals limit database diagnostics to SQLSTATE to avoid
  logging row values. The command needs no workspace build.
  `MW_DB_MIGRATIONS_DIR` points the command and worker at a fixture journal.
- `db:push` — push the schema directly (dev only).
- `db:studio` — open Drizzle Studio.
- `fetch-esco-descriptions` — append ESCO's English description to the vendored
  `data/esco/occupations_en.csv` from the public ESCO API (maintainer workflow,
  see `data/esco/README.md`; the importer requires the column).
- `import-occupations` — load the occupation vocabulary (see below).
- `seed-dev-dataset` — load a bulk verification dataset (employers, postings,
  candidates, all sign-in capable) from a JSON file kept OUTSIDE the repository
  (`--dataset <path>`, optional `--reset`, `--suppress-mail`); every write goes
  through the same choke points the product uses. The repository holds no such
  file, and the head of the [script](src/scripts/seed-dev-dataset.ts) describes
  its use. Run it on a disposable database, because `--reset` empties the app
  tables. `--suppress-mail` puts the addresses on the suppression ledger, so
  no mail leaves for them. For a small example, use the
  [sample data](../../docs/development/README.md#explore-with-sample-data).
- `generate-occupations` — offline LLM batch that fills translation gaps in
  `data/occupations-<locale>.json` for `--locale <ja|zh-Hans|zh-Hant>`
  (maintainer workflow; the output is committed and reviewed — the runtime
  never calls an LLM).

## API keys

The Bearer key store (`api_credentials`), its `resolve_api_credential`
function, the mint script and the issuing screens are the EE module's; this
package keeps only the resolved-credential
identity shapes (`credential-identity.ts`), and the core resolves a Bearer
secret through the edition's one slot (`bearerKeyExtensionSlot` in
`@matchwire/edition`, community answering null) and its OAuth stores.

## Notification channels

`pollNotificationEvents` reads one in-app row per notice with the same
visibility rules as `listNotificationDeliveriesPage`. Its first call returns
a position. Later calls read forward by recording time and ID. A publisher
takes shared locks on the organization and, for candidate mail, the recipient
before stamping the row. Each poll briefly takes the corresponding exclusive
lock to sample the database clock after those writers commit. This keeps a
delayed commit in the next page even when its occurrence predates the poll.

Every notification fire point (`publishNotification` and the seams that call
it with their default `channels`) delivers to `defaultChannels()`
(`notification-channels.ts`): the core channels — `in_app`, `email`, `push`,
`person_webhook`, `sms`, in that order — followed by the channels a loaded EE
module registered for `notificationChannelBundleSlot` (`@matchwire/edition`),
in the module's order. The job's `webhook` channel — the one name of the
vocabulary no core channel takes — is the EE module's, so a
community process writes no `channel = 'webhook'` row. The list is read at each
publish, after the edition booted; `coreChannels()` is the core list alone,
built on its first call so that no import cycle through `notifications.ts`
can blank an entry, and `composeChannels(core, bundle)` is the pure
composition the unit test drives. With no bundle, or an empty one,
`defaultChannels()` is `coreChannels()` itself.

A module writes each entry as a `NotificationChannel` of `@matchwire/schema`
under a name the vocabulary (`notificationChannelSchema`) already lists and no
core channel takes — the column `notification_deliveries.channel` carries the
name, so a channel adds no name of its own. The bundle is refused whole, and
the error names the entry, when an entry is not an object with such a name,
when its name a core channel or another entry takes, when its `deliver` is
not a function, or when its `participates` is neither a function nor left
out. The backend's `bootEdition()` reads the list once after the vocabulary
installs, so a refused bundle stops the server and the worker at boot.

## Occupation vocabulary (ADR-0102)

One table, one row per occupation (`occupations`): a number, four display
names, the embedding material (ESCO's description and alternate labels), one
embedding with the embedder recorded, and the tidied mark. ESCO's 3,039
occupations (`data/esco/occupations_en.csv`, six columns — see
`data/esco/README.md`) merged with the self-built ja / zh vocabularies
(`data/occupations-<locale>.json`) are the default dictionary, seeded already
tidied — every ja / zh preferred label in the seed is a fixed point of the
nightly tidy's CJK rule (`tidyOccupationNameCjk` from `@matchwire/schema`),
and a DB-free data test in `src/occupations.test.ts` keeps it that way. The
vocabulary is this one table: the meaning-based `searchOccupationsSemantic`
is its one search, ESCO's English alternate labels are the row's embedding
material, and the vocabulary files' synonyms never become rows — the ja
file's serve only the dev-dataset seed's word resolution and the Wikidata
merge (the alias table `occupation_labels` is retired, ADR-0237 Decision 2).
Load the
dictionary after migrating, then embed it (the import prints the second
line):

```sh
pnpm --filter @matchwire/db import-occupations
pnpm --filter @matchwire/rag embed-occupations
```

Run the import on an operator/owner `DATABASE_URL` (the default), never an
application DSN. Re-runs converge — the number never changes, the names
converge, and an embedding survives unless the row's material changed (then it
is cleared and the embed step fills it again); the CLI logs the dataset
revision it imported and how many rows await an embedding. The import never
calls an embedding API; `embed-occupations` (in `@matchwire/rag`, because this
package cannot import the embedder) needs `OPENAI_API_KEY` and refuses in one
line without it — a keyless deployment keeps the rows and catches up later.

A word the vocabulary does not know becomes a row the moment somebody adds
it: `createOccupationFromText(db, { text })` (ADR-0237 Decision 3)
returns the row's number at once — the web `POST /api/occupations` action
behind the combobox's "add as typed" row and the MCP write tools'
`{ name }`-only occupation elements (through `resolveOrCreateOccupationRefs`) are its
callers. Two SQL statements under a per-key advisory lock, no LLM and no
embedding: the word's key (`mw_normalize_occupation`) is looked up against
every row's four display names, so a second spelling of one key folds onto
the row that exists, and only a key nobody carries inserts one —
`esco_uri NULL`, the four names = the typed word, no embedding,
`normalized_at NULL`. Such a row is in NOBODY else's suggestions until the
nightly tidy marks it (`markOccupationNormalized`, then the embed step), and
one nothing references is the unreferenced-row sweep's to remove:
`sweepUnreferencedOccupations(db, { now? })` (the worker's
`occupation:sweep_unreferenced` at 05:30 JST) deletes a user-added row no
candidate's desired occupations and no posting reference once
`OCCUPATION_SWEEP_GRACE_HOURS` (24) have passed since it was created — never
an ESCO row, and the version-history tables do not count as references. The
number side is checked at the save: every choke that stores occupation
references (`createCandidateProfile` / `saveCandidateProfile`,
`createJobPosting` / `saveJobPosting`) runs `requireOccupationRows` inside
its transaction, and a number that names no row refuses the whole save with
`OccupationUnknownError` (the numbers listed) — a stored reference always
points at a row. That check holds the rows `FOR KEY SHARE`, and the sweep
locks its candidates `FOR UPDATE` and recounts in a second statement, so a
save that read a row first keeps it and a save that arrives after the sweep
is refused rather than left pointing at nothing; tests that save hard-coded
numbers seed them with `seedOccupationRows` from `@matchwire/db/testing`.
The third party to that lock agreement is the near-duplicate merge's repoint,
`repointOccupationReferences(db, { from, into })` handles the pair chosen by
the nightly merge. In one transaction it locks `from` and
`into` `FOR UPDATE` in id order, rewrites every person's
`desiredOccupations` and every posting's `occupations` that name `from` to
`{ id: into }` (order kept, a duplicate folded) in one raw-SQL UPDATE per
table, and deletes the `from` row — never an ESCO row, and `into`'s columns
are never written. It bypasses the save chokes on purpose (no version, no
reindex, no lapse, no `updated_at`), and yields to a foreground save through
`SET LOCAL lock_timeout` (`OCCUPATION_REPOINT_LOCK_TIMEOUT_MS`, 500 ms):
a lock wait past it or a detected deadlock rolls the whole thing back as
`OccupationRepointContendedError`, a guard violation is
`OccupationRepointRefusedError` (`same_row` / `from_is_esco` /
`into_missing`), and a `from` that no longer exists returns
`{ persons: 0, jobs: 0, deletedFrom: false }`.
The judgement that picks the pair sits beside it (ADR-0237
Decision 5): `findOccupationMergeCandidates(db, { model })` reads, in one
statement, every tidied user-added row embedded by the running embedder whose
nearest OLDER such row (`created_at, id`) lies at cosine
`OCCUPATION_MERGE_THRESHOLD` (0.975 — one constant, no caller override) or
above — an exact computation over the `esco_uri IS NULL` rows, never the
partial HNSW index — newest `from` first; `mergeOccupationPair(db, { from,
into, similarity, model })` runs the repoint as a savepoint and writes one
`occupation_merges` row (the pair, the similarity, the embedder, the
repoint's counts, and the folded row's four names — the minimum a manual undo
needs) in the same transaction, so a refused or contended repoint leaves no
ledger row and an absent `from` returns `{ …, recorded: false }` without
calling the repoint. The nightly walk over the pairs (one fold per row per
night) is the worker's `runOccupationMerge`, the tidy task's second stage.

The meaning-based read is `searchOccupationsSemantic(db, { query, locale,
limit?, embed, model })` (ADR-0237 Decision 2): the typed text is
embedded once through the required `embed` seam (`embedTexts` from
`@matchwire/rag` — this package cannot import the embedder; tests pass a
deterministic fake), the `limit` (1..40, default 10) nearest tidied rows made
by the running embedder (`model`, the rag `EMBEDDING_MODEL` — rows another
embedder made wait for the rebuild) are read through the partial
HNSW index `occupations_embedding_idx`, every tidied row whose display name
folds onto the typed word (`mw_normalize_occupation`, any of the four columns)
is pinned first at any distance, only neighbours within cosine distance
`OCCUPATION_SEMANTIC_MAX_DISTANCE` (0.75) are shown, and each hit carries the
viewer's display name (`occupationNameFor`), `exact`, and `distance`.
Only rows `suggestibleOccupations()` admits are ever read — an untidied
user-added row or one the tidy rejected appears nowhere. The read hands
`embed` a signal that fires after `QUERY_EMBEDDING_TIMEOUT_MS` (eight
seconds; `queryEmbeddingTimeoutMs` shortens it in a test). When `embed` throws,
does not answer within that limit or returns no usable vector the read answers `mode: "exact_only"` with the
pinned rows alone (`distance: null`) and never throws for it. The four
callers — the `/api/occupations` loader, MCP `search_occupations`, the search
box's query interpretation (`resolveOccupations`) and the posting's title
suggestions (`/api/occupation-suggestions`, the whole title as one query) —
inherit the exclusion; the first three answer the one wire shape
`{ mode, hits: [{ id, name, exact }] }` (`occupationSearchResultSchema` in
`@matchwire/schema`), the fourth echoes the title with the same hits, and none
of them says `exact_only` to a person.

### ESCO attribution

This service uses the ESCO classification of the European Commission
(ESCO v1.2.1, <https://esco.ec.europa.eu>), used under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The Japanese,
Simplified Chinese and Traditional Chinese labels and the house synonyms are
matchwire's own additions; the European Commission is not responsible for these translations or changes, nor for any
results derived from them. See `data/esco/README.md` for provenance.

## Account changes

`proposeJobs` and `proposeFromMatchedCandidate` announce a proposal of terms
once per committed batch through `selectionAfterCommitSlot`.
`recordCandidateInterviewVerdict` announces each committed decision to
continue. The writers use the rows returned by the transaction and wait
for existing notifications and mutual openings before starting the hooks.
They never wait for these hooks. A released savepoint announces neither event.

`completeOrgSignup` and `markStaffOnboarded` announce the committed
organization and the first completion for each membership through
`accountAfterCommitSlot`. A retry or a released savepoint announces neither.
The separate issuance hook still receives only the organization ID.
The pending application and its confirmation expose the same row ID and
exact revision time so an extension can distinguish resubmissions.
After `acceptStaffInvitation` commits a new staff login on an outer database
handle, it announces `staff_invited` even when the membership already existed.
The caller's later sign-in has no bearing on that announcement.

With an MCP activity subscriber, OAuth resolution can also project the
account and the staff member's current membership. A missing membership
leaves the activity unattributed. Tool permissions are unchanged.

## Candidate profile transitions

A candidate action passes its origin to `saveCandidateProfile`,
`saveCandidateProfileSections`, `saveIntent` or `markPersonOnboarded`.
Only the outer writer announces changes to the edition after commit. Calls
inside another transaction and writes without an origin announce nothing.
The person row serializes saves with onboarding. For the same person, order
by profile version and place onboarding just after the save of that version.
Check the version row ID before using history because closing a candidate
account can restart the sequence. A transition to running can be a restart.

## Job creation and market publication

Call `createJobPosting` and `publishJobPosting` with an outer database handle.
Once the transaction commits, a registered hook can distinguish a creation by
job id and a publication by job id and transaction id. A retry on a live job
sends nothing. The database stamps each write in UTC at microsecond resolution,
after the lock for a publication. Sort equal timestamps by numeric transaction
id for a deterministic order. Physical commit order may differ. The hook is
best effort and has no replay log. Community registers no hook.

A trigger on `jobs` records the first publication of each job and each
organization, whichever process or release publishes. A table of surviving
jobs cannot prove an organization's first publication, because a job can be
withdrawn and deleted. The organization's own row can.

| Column                                                              | Meaning                                                                     |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `jobs.first_published_at`                                           | When the job first went on the market.                                      |
| `organizations.first_publication_at` and `first_publication_job_id` | When the organization first published, and which job. The ID survives.      |
| `publication_history_known` on both tables                          | False for a row older than the record. Its first publication stays unknown. |

A published event says whether it was the first for its job and for its
organization. To check later, read the rows. If `publication_history_known`
is true, the current publication is the job's first when `published_at` equals
`first_published_at`. It is the organization's first when, in addition,
`first_publication_job_id` names the job. Compare the timestamps in SQL,
because a JavaScript `Date` drops the microseconds.

An external listing starts at version one of the publication outbox. Its
hook receives the staff action that committed that version after the
transaction completes. See the [edition hooks](../edition/README.md#generic-bundle-kinds).

## External-publication storage

`jobExternalPublications` stores explicit permission independently of market
publication. Absence means market-only/version0; new rows default off and the
migration does no backfill. Composite job/organization ownership and an organization
FK are enforced in SQL. The four nullable dates record original publication,
first delivery, content delivery and expiry separately, with no inferred defaults.
Indexable rows require the original date, expiry and known policy; stopReason is
withdrawn or null. Permission survives person erasure and candidate-only closure,
and is deleted with its job.

Both permission/history CHOKE_WRITE_PROTECTION entries name
`packages/db/src/job-external-publication.ts` as their only owner (see
"External-publication writing" below). The guard covers canonical Drizzle
writes, not arbitrary aliases or raw SQL. See ADR-0082 and the publication
migration/storage integration suites for the before/after and constraint proofs.

`jobExternalPublicationChanges` stores deletable history, unique by job and
positive permission version. It retains the posting version, known policy,
grant/withdraw operation and DB time, together with only the authority callback's
subject token and UI/API/OAuth attribution. Credential UUID and bounded client
references obey the SQL kind matrix and have no live identity/credential/client
FK. Person erasure removes identity linkage while this pseudonymous history
survives; candidate-only closure and credential/client deletion preserve it too.
Job deletion cascades. This is not a claim that all credential metadata is erased.

The history migration starts empty and preserves existing permission/job/version
rows. Only the grant/withdraw choke appends to it, one row per permission version,
in the transaction that bumps the version.

## External-publication reading

`getJobExternalPublication(db, context, staffViewer, jobId)` returns exactly
jobId, organizationId, mode, version, policyVersion, originalPublishedAt,
firstPublishedAt, contentUpdatedAt, validThrough, stopReason, permissionStatus
and evaluatedAt. The context and viewer come from authenticated server read
wiring; they do not authenticate credentials or require posting:write. Missing,
malformed, cross-org and staff-invisible jobs return null. Ordinary jobs keep
existing staff visibility, including unbound callers; confidential jobs use
existing assignee/escheat rules with no admin bypass.

One jobs-anchored SELECT joins permission and applies organization and staff
visibility. No row means market-only/version0 with null dates/policy/reason.
Stored mode/version/dates remain unchanged; market-only or withdrawn means
not-permitted, otherwise validThrough <= statement_timestamp() means expired.
This is permission status, not anonymous readiness or market publication.
The five output instants are UTC ISO text with six fractional digits, projected
in SQL before Date decoding to preserve PostgreSQL microseconds. Market dates
never supply missing external facts.

A new READ COMMITTED call sees previously committed changes without a worker.
A supplied REPEATABLE READ transaction can retain old facts; statement time
still advances past expiry. evaluatedAt is neither transaction-start nor
physical commit/response time. The reader has no writes, locks or queue effects;
its full read-only matrix and timestamp boundaries run in the reader integration
suite. Transport wiring belongs to the caller.

## Employer names on job postings

When an organization changes its name, candidates and their representative
AI see the new name the next time they read its jobs. Anonymous readers see
it too. The organization that owns the job supplies the display name, even
if staff saved a different name through MCP. The address, website and
contact details still come from the posting.

Pass `"current"` as the last argument to `getJobPosting` or
`getJobPostingsByIds` when displaying jobs to candidates. By default these
functions return the saved document for editing and for comparisons with
past versions. The staff preview needs both values. After checking staff
access, it reads the current name for the preview and checks publication
readiness against the saved posting, even before staff grant permission
to publish it externally.

A rename leaves job versions, publication dates, search indexes and
stored match evidence alone. See [ADR-0216](../../docs/decisions/0216-employer-contact-is-posting-content-published-as-is-by-the-publishing-party-mirrored-into-the-interview-room-by-reading-the-posting-with-no-disclosure-ledger.md)
for why the display name follows the owner.

## Public-publication reading (anonymous)

`getPublicJobFace(db, jobId)` is the ONE anonymous judgement of a job's public
face — no viewer, no context, no session — and the read the public job page,
the publication outbox writer and the jobs sitemap call instead of touching
`jobs`, `job_external_publications` or `requisitions`. It returns the schema's
`PublicJobFace`, four arms decided top-down, the first that applies winning:

- `absent` — a malformed or unknown id, no permission row, a permission that
  is not `indexable` or carries a stop reason (withdrawn), a version-less job,
  or content short of the readiness items (`jobExternalPublicationReadiness`,
  judged in TypeScript because the schema function is the one judgement). Every
  one is the same bare arm — one 404, no oracle. `assignee_only` never enters:
  it is the staff-side confidentiality axis, not a market fact.
- `closed` — the requisition seat is `filled` or `closed`, or the deadline is
  reached (`valid_through <= statement_timestamp()` — at the instant is
  expired, the staff reader's boundary) — the page's 410.
- `paused` — a permitted job taken off the market (`published_at` null; the
  grant choke requires market publication, so such a job was public once) or
  the seat `on_hold` — the page's 200 `noindex`.
- `public` — the eligible `PublicJobPublication` (`jobId`, the allowlisted
  `view`, `originalPublishedAt`, `validThrough`, `postingUpdatedAt` —
  millisecond UTC ISO text).

A missing seat row is `open`. The two stated arms carry EXACTLY the posting's
title and the recruiting entity's name (`PUBLIC_JOB_FACE_STATE_FIELDS`,
projected by the schema's `publicJobFaceState`) — no body, wage, contact,
address, deadline, organization id or version. READ COMMITTED sees prior
commits, so a close, a withdrawal or a reached deadline is the new arm on the
next call with no worker between.

`getPublicJobPublication(db, jobId)` is the `public` arm and nothing else: the
model, or `null` for every other arm.

The judgement is ONE pure function over ONE row shape, `faceOfRow`, and the
jobs sitemap's set reads select that same row shape and hand every row to it.
`listPublicJobSitemapBoundaries(db, { pageSize })` returns the first
`jobs.id` of every `pageSize`-sized window over the eligible set in id order
(one statement, `[]` for an empty set — an empty index, never a fabricated
count), and `listPublicJobSitemapPage(db, { fromJobId, limit })` returns at most
`limit` `public` rows at or after that keyset key as `{ jobId, publicPath,
lastmod }`. Both narrow the scan with a SQL prelude built from the judgement's
own column expressions (permitted ∧ published ∧ ¬expired ∧ seat open); the
prelude is an optimisation, never the truth — a row it lets through is still
judged by `faceOfRow`, so the sitemap cannot list a job the page would not
serve. `lastmod` is `job_external_publications.content_updated_at` (millisecond
UTC ISO text, `null` for a grant that predates the ledger), written by the
outbox writer alone — a read, a deploy, a confidentiality flip or a brief edit
never moves it. A malformed key is a `RangeError`; the page size ceiling and
the 50,000-URL / 50 MB arithmetic belong to the web route.

The anonymous job index reads the same set through the same judgement:
`listPublicJobIndexPage(db, { offset, limit })` returns `{ items, total }` —
the `public` models (the same `PublicJobPublication` the by-id read serves) in
listing order, `original_published_at DESC, jobs.id DESC` (the publication date the
public page states, newest first). Only a person turns these pages, so the
read is offset-shaped (ADR-0100). One statement reads the whole prelude set
and every row is judged: `total` is the number of rows the judgement calls
`public` — never the SQL's count, which a row short of the readiness items
would inflate — and `items` is `limit` of those from `offset`, so every page
but the last holds exactly `limit` items and the count cannot disagree with
the list. The cost follows the size of the set, not the depth of the page. An
`offset` at or past `total` is an empty page with the true `total`; a negative
or non-integer `offset` and a non-positive `limit` are `RangeError`s. The page
size is the web route's.

## Publication outbox (versioned, anonymous side)

`job_publication_outbox` is the job URL's lifecycle as a per-job monotone event
series for the delivery adapters (ADR-0234). `appendJobPublicationEvent(tx, {
jobId, organizationId })` is its ONE writer, called inside a choke's own
transaction after the choke's writes: it first locks the job's
`job_external_publications` row `FOR UPDATE` (the row the grant/withdraw choke
already holds when it calls in, so every producer serializes in one order and
none can deadlock against another), then re-reads `getPublicJobFace` — the same
judgement the public page serves — and records
`updated` (the face is `public`) or `removed` (any other arm) at
`public_version = max + 1`, with a DB-clock `occurred_at`. A job never granted (no permission row,
or version 0) writes nothing; a `removed` is written only over a standing
`updated` (a series starts with the `updated` that announced the URL, and a
`removed` after a `removed` is no change); an `updated` is written every time and is the only writer of the
delivery instants `first_published_at` / `content_updated_at` on
`job_external_publications` (this module is registered as their co-owner). A
`jobs` row's deletion appends `removed` through the tombstone
trigger in the initial migration when, and only when, the series exists; the table has
no FK to `jobs` so that row survives (its organization FK cascades like every
org-attributed table's — an organization's deletion is its own erasure). The producers — market publish / unpublish / save,
external grant / withdraw, the requisition transition, the expiry sweep — are
the callers; transport layers never append.

`listJobPublicationEvents(db, { afterId, limit })` reads the ledger in global
`id` order (limit 1..500) and `latestJobPublicationEvent(db, jobId)` is the
job's highest version; both serve inspection and the ledger's tests. The
delivery side does not page with the keyset read — a row whose transaction
commits after a larger id was read lands behind `afterId` — and reconciles
each job's newest version with its receipts instead (the next section).
Events are hints: whoever acts on one re-reads `getPublicJobFace` first. Every
event carries `publicPath` (the app-relative public URL).
`sweepExpiredJobPublications(db)` is the deadline's producer — the
`publication:expiry_sweep` cron body in `@matchwire/jobs` — writing one
`removed` per reached deadline whose series still ends on
`updated`, each through the same writer in its own transaction; a re-run
writes nothing.

## Delivery receipts (what each destination was told)

`job_publication_deliveries` holds what one destination (`google_indexing`,
`indexnow`) was told about one `public_version` of one job URL — one row per
(destination, job, version), written only by `job-publication-delivery.ts`
(ADR-0251). A receipt records that a destination ACCEPTED a notification; no
status, outcome or column says anything was indexed or removed from an index.
The table holds no URL, body, person, key, token or response body, has no FK
to `jobs` (a deleted job's tombstone still gets its receipt) and cascades with
its organization. Nothing in the product reads it.

- `listDueJobPublicationDeliveries(db, { destination, limit })` is what the
  destination is still owed: every job whose NEWEST outbox version has no
  receipt there, or a `pending` one whose `next_attempt_at` has come. An older
  version is never returned. Rows whose event is `removed` come first, then
  the oldest event; each row carries the attempts that version already used
  and `lastAccepted`, the notification the destination last accepted for the
  job at any version. The event's kind is the order only — what to announce
  is the caller's own read of `getPublicJobFace`. `limit` is 1..500 (default
  100). The read walks the outbox's `job_publication_outbox_newest_idx`, whose
  keys are every column it selects — an index-only scan once the outbox's
  pages are all-visible, which an append-only table's are after a vacuum — and
  reads the destination's receipts whole beside it, so its cost follows both
  tables' sizes.
- `recordJobPublicationDelivery(db, record)` writes one attempt's result and
  returns the status the receipt then holds. An `accepted` receipt is never
  rewritten. The destination's older `pending` and `failed` receipts of the
  same job become `superseded` in the same transaction, and a result for a
  version older than one already recorded lands `superseded` itself unless
  the destination accepted it. `retryAfterMs` sets a `pending` receipt's
  `next_attempt_at` from the DB clock.
- `countAcceptedJobPublicationDeliveries(db, { destination, since })` counts
  the acceptances at or after an instant, by `updated` / `removed`.
- `isJobPublicationDestinationRateLimited(db, destination)` is true while a
  `pending` receipt whose last outcome is `rate_limited` still waits.
- `summarizeJobPublicationDeliveries(db, destination)` returns the count per
  status, the age of the oldest `pending` receipt and the `failed` receipts
  (job id, version, last outcome, attempts).
- `requeueFailedJobPublicationDeliveries(db, { destination, jobId? })` returns
  `failed` receipts to `pending` with their attempts cleared and moves nothing
  else.

## External-publication writing

`grantJobExternalPublication(db, reference, input)` and
`withdrawJobExternalPublication(db, reference, input)` are the only writers of
both tables. `reference` is the trusted server-side authority reference
(`ui` / `api` / `oauth`, resolved by session or credential authentication —
possession of the IDs is not authentication); `input` is the whole request,
parsed by the `@matchwire/schema` grant/withdraw schemas before anything runs.
Both verbs run inside `withJobExternalPublicationAuthority`, then lock the
organization's visible `jobs` row FOR UPDATE, re-read the same staff visibility
on a fresh statement, lock the permission row, and call `assertFresh()` before
judging or writing. Every date is judged against `clock_timestamp()` after the
waits; instants compare at timestamptz precision, so the same instant in
another offset spelling is the same value.

Grant needs `expectedPermissionVersion` and `expectedPostingVersion` to match,
a market-published job, an original employer date not in the future (and, on
a re-grant, equal to the retained one), and an expiry in the future. An
identical request is `changed: false` with no version or history row; a
re-grant after the posting changed is a new version even with the same dates.
Withdraw compares the permission version only — a changed posting, an
unpublished job or a reached expiry never blocks it — and is a row-less no-op
on an unpermitted or withdrawn job. Refusals are the typed
`JobExternalPublicationRefusedError` (`job_not_found` for missing,
cross-organization and staff-invisible jobs alike; `job_not_published`;
`invalid_instant`; `original_date_changed`; `version_ceiling`), stale versions
the typed `JobExternalPublicationConflictError` (`axis`, expected, latest);
none writes anything. A change bumps the version and appends the history row of
the same version with the callback's attribution and `changed_at =
clock_timestamp()` in the same transaction; a failed history row or an outer
rollback returns the permission too. The result carries `changed` and the staff
reader's projection, never attribution or credential references. Withdrawal
keeps the original date, expiry, policy and delivery instants; the delivery
instants are never written here.

## External-publication authority

`withJobExternalPublicationAuthority` is the internal composition seam the
publication writer runs inside. Supply only IDs obtained by trusted server session
or credential authentication; knowing an ID does not authenticate a caller.
It rechecks full-staff membership and stored credential scope/binding while
holding person, membership, user and credential row locks in that order.

Run the writer on the callback's `tx`, keep its `viewer` (including the
null-person viewer for unbound keys), and call `assertFresh()` after subsequent
locks and before writing. The helper also checks expiry at callback completion
against the DB clock and rolls back on refusal or callback failure. Freshness
is measured at that final check, not the physical commit instant. Await all
callback work; neither the transaction nor the freshness closure may escape.
Nested calls use a savepoint and retain successful locks until outer commit.
The allowlisted attribution contains stable subject and credential references,
never authentication material; the writer above appends the publication
history atomically with the permission change. This helper alone publishes nothing.

## Low-level database access

For internal maintenance or new domain operations, `getDb()` exposes the Drizzle
connection. This primitive does not apply viewer authorization by itself.

```ts
import { getDb } from "@matchwire/db";

const db = getDb();
```

`getDb()` is lazy and reads `DATABASE_URL`, so the host (local docker,
Supabase/Neon, or RDS) stays swappable.

Its pool outlives a connection Postgres cuts — a restart, a recovery, an
administrator's termination. The work that was on the cut connection is
rejected to its caller with the driver's error and is not retried; the process
keeps running, and the next query opens a fresh connection. A cut connection
that reports the loss itself writes one line to stderr,
`[db] connection lost (<code>)`, with the error's code — `unknown` when it
has none, as a socket that just ends does — and nothing else of it.

The pool lends ten connections, and a caller it cannot serve within ten
seconds (`POOL_ACQUIRE_TIMEOUT_MS`) is rejected with the driver's error —
`timeout exceeded when trying to connect` when it queued behind the ten,
`Connection terminated due to connection timeout` when a new connection did
not open in time. The pool does not retry it, and no environment variable
changes the number (ADR-0265). Work inside a transaction
reads through the transaction's handle — a second connection asked of the pool
from there is how a pool gets used up. Migrations, the job queue, the scripts
and the test harness build pools of their own, without this bound.

The integration lanes refuse that second connection outright. With the lanes'
switch set, this pool and `createTestDb`'s two pools reject a connection asked
from inside a transaction their handle opened with `PoolReentryError`, before
it queues
— a query on the outer handle, a second transaction on it, or a function
handed in that reaches the pool. Through Drizzle the error arrives as the
`cause` of its query error. The transaction's handle, a savepoint, a read after
the commit and a connection of another pool are not refused. Outside the lanes
the switch is not set and nothing is added to the pool or the handle.

## Writing an exception to stderr

`errorLogLines(error)` is the one way a server process turns an exception into
log lines (`docs/decisions/0247`): `<name>: <message>`, the stack frames, then
the `cause` chain and an `AggregateError`'s members indented under it. A failed
statement — Drizzle's query error, which carries the statement's parameters as
properties and in its message — is written as `Failed query: <statement>` with
its `$1` placeholders and never the values. `errorLogMessage(error)` is the
same rule for a line that writes a message and no stack. Neither writes
anything: the web server's error writer and the MCP failure record
(`docs/decisions/0266`) are the callers that do. `foldQueryError(error)` is
the same rule applied to the error itself, in place, for a record code that is
not ours writes: the worker's task list passes what every task throws through
it. Never pass a caught error to
`console.error` as itself — Node prints every property it carries.

## Checks

```bash
pnpm --filter @matchwire/db test
pnpm --filter @matchwire/db typecheck
just test-int db
```

Integration tests need the infrastructure and dependency build described above.
Use migrations for committed schema changes; `db:push` is a disposable-development
convenience, not the release migration path.

Standalone Node callers may import `@matchwire/db/testing` after the dependency
build. The harness keeps its declared `graphile-worker` migration dependency
external so CommonJS requires execute in that package rather than an ESM
bundle. A Vitest-only check does not exercise this native Node import path.

A test that plays a second party while a transaction it opened on `t.db` is
still open — a write that lands meanwhile, a read from outside, a count of
lock waiters — plays it on `t.other`, a handle on a second pool of the same
database that `createTestDb` opens on first use and `drop()` closes. On `t.db`
the lane's guard refuses it. `waitForLockWaiters` counts on the handle it is
given, so hand it `t.other` there too. A test that must produce the refused
shape itself empties `MW_POOL_REENTRY_GUARD` (`vi.stubEnv`) before it opens a
pool of its own with `openSharedDb`.

Use `createScratchDb(tag)` for a test that needs an empty database.
Use `createScratchDb(tag, { afterRoleMigrations: true })` to clone the
cached base instead. In either case, call the handle's `drop()` when
the test ends. The harness closes the pool and drops the database.
`src/testing/hand-written-drop.test.ts` rejects a `DROP DATABASE` in
other files under `src`.

The cached base includes the initial entry. Older journals that create
cluster-wide roles at 0006 and drop them at 0084 use a base through 0084.
Global setup builds a missing base under the replay lock (ADR-0056).

Use `replayMigrations` to apply the pending entries in a clipped journal.
On these older journals, known entries before 0006 or after 0084 run without the lock. A copy
must match the shipped entries at the same positions by tag, timestamp
and SQL bytes. A replay needs the lock for any pending entry from 0006
through 0084 or any unfamiliar entry. When the package journal lacks the
pair of markers, any pending SQL requires the lock. This includes a
second migration after a new initial entry.

If a replay needs the lock, acquire it before any time limit starts.
Use `withMigrationReplayLock` for a migration that runs another way.
The file can hold the lock for all its tests as follows.

```ts
let release: () => Promise<void>;
beforeAll(async () => {
  release = await acquireMigrationReplayLock();
}, 0);
afterAll(() => release());
```

The wait for the lock is a wait for other runs, so it counts against no test,
and the replays inside the file run under the lock that the file holds. Keep
such a file to the tests that need the lock. Every other replay that needs
the lock on this server waits while the file runs.

Postgres refuses a forced drop with 55006 when a backend it signalled has not
left within five seconds. The harness sends a refused drop again, up to three
sends in all, and each refusal writes one `console.warn` line with the sessions
`pg_stat_activity` still showed on that database; a third refusal is thrown as
Postgres reported it.

Deadline-owned quality worlds may pass `createTestDb({ timeoutMs })` (1–30000ms)
to bound clone acquisition and fixture-pool SQL using PostgreSQL statement and
connection timeouts. These opt-in worlds retain a separate 30-second cleanup SQL
grace; ordinary integration suites keep their existing defaults.
