# Restore and diagnose a self-hosted instance

[Docker setup and upgrades](README.md) · [Estimate capacity](#estimate-capacity) · [Diagnose a stalled queue](#diagnose-a-stalled-queue)

Verify that the owner can download the original bytes and an unauthorized
reader cannot. Rehearse with synthetic data before an upgrade. Keep
the exercise separate from the instance you serve.

## Identify what to protect

Read the [Compose file](compose.yaml) with the [configuration template](.env.example).
Check the effective settings of the running services as well as the settings
for the next start. A shell variable can override the value in `.env`.

- With `DATABASE_URL` absent or empty, `web`, `backend`, `worker` and `migrate`
  target the `matchwire` database on `db:5432`. Its volume is `db-data`.
- With a nonempty `DATABASE_URL`, all four use that URL. Compose still starts
  `db`. Backing up that volume can miss every application write.
- In a trusted console, compare the server, port, database and role for
  all four services with the expected values. Check the storage endpoint
  and bucket on `web`, `backend` and `worker` when using object storage.
  `migrate` receives only the database URL. Inspect only those fields.
  Keep raw Compose output, connection strings and signed URLs out of logs.
  Confirm the server or cluster identity with your database operator.
  On that connection, check `SELECT current_database(), current_user;` and
  `SELECT extname, extversion FROM pg_extension;`. Stop on any discrepancy.

Both [realm secrets](README.md#start-an-instance) are required. PostgreSQL
must support [vector](../packages/db/drizzle/0000_initial_schema.sql)
and [pg_trgm](../packages/db/drizzle/0000_initial_schema.sql).
Arrange permission to install them or have an administrator provision them.
Only the optional [BM25 index](../packages/db/paradedb/README.md) needs
`pg_search`. Preserve all extensions actually present in a backup.

[Private uploads](../packages/storage/README.md) require a separate S3-compatible
store. Include it whenever records reference files. The [manual](../apps/docs/content/docs/en/self-hosting.mdx)
and [capability table](README.md#configure-the-capabilities-you-need) list
the other dependencies. For example, embeddings need OpenAI, assisted drafts
need Anthropic and email needs SMTP. A basic start tests none of those
services, the optional cache or telemetry.

## Rehearse a restore

1. **Isolate two disposable environments.** Stage the same release in both.
   Before starting any service, deny outbound traffic, including access to
   the host, live systems and external providers. Allow only local drill
   traffic. For example, use separate internal Docker networks with isolated
   bridges, no other network and no published ports. Check the routes from
   inside each network. Use distinct project names (Compose defaults to
   `matchwire`), new volumes, empty private buckets, local endpoints and fresh
   credentials for each side. Start from the template with a clean shell.
   Set an explicit local `S3_ENDPOINT` on each side so the client cannot default to AWS.
   Omit provider keys and delivery settings. Check the targets above before
   each operation. Stop if isolation or ownership is uncertain.
2. **Create a known source.** Run the release's migrations on the source.
   Use two fictional candidates and one small private document. Record the
   owner, the document ID, its object key, byte length and SHA-256. For a
   database fixture, the [source row](../packages/db/src/schema.ts) in
   `profile_import_sources` has `kind = 'file_document'`, `person_id` for the
   owner and `ref` equal to the [stored key](../packages/schema/src/import-source.ts)
   under `imports/`. Confirm the access checks in step 5 on the source first.
3. **Freeze writes and capture a pair.** Block inbound writes and uploads.
   Stop web, backend and other producers, then let active jobs finish and
   stop all workers gracefully. Check for active writers, in-flight uploads
   and outstanding locks. Record queued, delayed and failed work and any
   deliveries already made. If you cannot establish a quiet point, stop.
   Keep writes paused until you have both a consistent database snapshot
   and the corresponding object versions, keys and metadata. Record the
   timestamp, release and image digests, extension versions, database roles,
   grants, bucket policy and [migration history](../packages/db/src/scripts/migrate.ts)
   with the pair. For the core journal, compare the following query on both
   sides. Protect backups and decryption keys separately. A database dump
   alone omits files and cluster roles.

   ```sql
   SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY id;
   ```

4. **Restore to empty targets.** Keep the destination apps and workers
   stopped. Provision compatible roles and extension support. For a logical
   PostgreSQL backup made with `pg_dump -Fc`, use
   `pg_restore --exit-on-error` with a fresh database created from `template0`. Check
   the exit status and compare owners, grants and extensions. Restore the
   files under the same keys in the new private bucket. Check its access
   policy. Run only the [matching migration command](../scripts/db-migrate.mjs)
   against the restored database. In an isolated Compose project with its
   dependencies ready, use `docker compose run --rm --no-deps migrate`.
   Expect exit 0 and the recorded journal state. Stop on errors, unexpected
   pending entries or a different history.
5. **Prove access.** Trace the restored row back to its owner and key.
   Use the [owner lookup](../apps/web/app/import-tray.server.ts) with each
   candidate's ID or exercise the [file route](../apps/web/app/routes/profile-material-file.tsx)
   in separate signed-in sessions on an isolated web service. The owner
   should get a signed URL. Follow it and compare the length and SHA-256.
   The other candidate should get no URL (404 at the route). An unsigned
   request to the object must also fail. Never give the second reader the
   owner's signed URL. Repeat with a separate copy that omits the object.
   Signing can still succeed, but the download must fail. **Stop** on missing
   or changed bytes, unexpected access or an inconclusive check. Keep the
   workers off throughout. Discard only resources you created for the drill.

### Decide whether to resume

For an actual upgrade, capture the same pair before migrating. Keep writes
closed through verification. If the upgrade fails, changing `MW_IMAGE_TAG`
does not reverse migrations. Resume the previous release only against a
verified compatible database and matching objects, restoring the pre-upgrade
pair to fresh targets when necessary. Preserve the failed state for analysis.
If writes resumed, reconcile later changes, including deletions and revoked
access, before switching traffic. Account for jobs and external effects to
avoid duplicate deliveries. If you cannot reconcile them, keep traffic and
workers stopped and involve the data owner. Resume only one set of writers.

## Estimate capacity

Measure a representative interval at idle and under expected load. Record
duration, sample interval, running services, worker count, concurrent users,
uploads and bytes, and jobs submitted and completed. Sample CPU and memory
with `docker stats --no-stream` for the selected containers. Track volume
usage, logs and free disk separately. Repeat `SELECT pg_database_size(current_database());`
and record bucket bytes at both ends. Divide the change by elapsed time and
repeat across busy periods. Count remote database and object growth against
their own quotas. Leave space for logs, temporary work, retained backups and
a second complete copy during recovery.

One four-second rehearsal restored two synthetic people and one 26-byte
file with zero workers. Both stores were already running. Three samples
about two seconds apart on the destination showed 0.03–0.15% CPU and
154.5–155.4 MiB for ParadeDB, and
0–0.04% CPU and 66.83–66.86 MiB for MinIO. The target database grew from
7,699,479 to 28,171,287 bytes. The dump occupied 495,959 bytes. These
samples cover the two local stores only and can miss peaks. The drill
checked the owner lookup and a signed download with synthetic IDs. It did
not exercise browser sessions, staff access or a managed provider. Application
processes, sustained traffic, model jobs and remote storage costs were
unmeasured. Do not size a host or promise a recovery time from this drill.

[Each worker](../packages/jobs/src/worker-concurrency.ts) runs up to five
jobs concurrently by default. `MW_WORKER_CONCURRENCY` accepts integers
from 1 through 10. An invalid value, including an empty string, prevents
startup. Measure queue growth and database pressure before changing it.

## Diagnose a stalled queue

From the deployment's `docker/` directory, check service state and recent
logs. Keep logs private and redact sensitive fields before sharing. With a
running backend pointed at the same database and using the same release
and configuration as the worker, take two timestamped samples far enough
apart for a typical job to finish.

```bash
docker compose ps -a
docker compose logs --tail=100 migrate web backend worker
docker compose exec -T backend pnpm --filter @matchwire/jobs queue-status
```

| Observation                                                                                             | Next check                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Web](../apps/web/app/routes/api-health.tsx) `/api/health` returns 503                                  | Its `select 1` probe failed. Check database reachability, credentials and migration logs. A 200 checks only that query.                                                                                                                                     |
| [Backend](../apps/backend/src/app.ts) `/health` returns 200                                             | The process answers. Check web and worker independently, even when backend is green.                                                                                                                                                                        |
| The [status command](../packages/jobs/src/scripts/queue-status.ts) fails to read `graphile_worker.jobs` | Check the target, permissions and [queue initialization](../packages/jobs/src/worker-utils.ts). A fresh database can lack the view. Web or backend can initialize it before a worker runs. Missing crontab state alone cannot prove a worker never started. |
| Worker exited or restarts                                                                               | Look for migration, configuration or connection failures in its logs. A queue can grow while no worker runs.                                                                                                                                                |
| Worker running, `runnable` rising                                                                       | Compare completion and failure logs, task names, worker replicas and database pressure. Arrivals may outpace completions.                                                                                                                                   |
| Only `scheduled` remains                                                                                | Compare due times with the database clock. Future work can include delayed retries.                                                                                                                                                                         |
| `locked` persists or `dead` grows                                                                       | Compare progress and errors across workers. A lock alone does not prove progress. Exhausted jobs need investigation.                                                                                                                                        |

The [query](../packages/jobs/src/scripts/queue-shared.ts) counts unlocked jobs
with attempts left as `runnable` when due and `scheduled` otherwise. Any
lock counts as `locked`, on every attempt. Attempts at or above the limit
count as `dead` only without a lock. Keep diagnosis read-only. Avoid
replaying, unlocking or deleting jobs while investigating.
