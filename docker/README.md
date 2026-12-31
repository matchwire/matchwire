# Self-host matchwire

[Project](../README.md) · [Local development](../docs/development/README.md) · [Configuration template](.env.example)

This directory builds and runs Community. For internal job postings
or a members-only community, restrict access to the web and backend services
before opening registration. Test both from outside the group. Candidates
can sign up independently of staff invitations. All organizations on this
installation share one market. Keep internet listing off for internal jobs.

The root `compose.yaml`
is a different stack for development infrastructure. Commands below run from
`docker/` unless stated otherwise. For an existing market, go to
[Operate and upgrade](#operate-and-upgrade) before running any command.

## Start an instance

Run the [source check](https://matchwire.dev/docs/self-hosting#quickstart)
first, in the shell that you use below. It sets `release_tag` to the newest
release tag, and the clone below reads it. If Git finds
no tag, stop and see [the releases](https://github.com/matchwire/matchwire/releases).
Use the workspace for Community. The published libraries are in a private
registry and cannot install the stack.

Start in a clean shell with Git, Docker Compose, OpenSSL and jq. Reserve ports
3000 and 8080 for the TLS proxy, restricting direct access to it. Stop
development servers using those ports. Use a separate checkout and a fresh
project for real participants. Both Compose files default to `matchwire` and
can share the same database volume. Keep your project name for every command
in this directory. If the volume exists, stop and pick another name.
Never seed this database.

```bash
unset DATABASE_URL MW_IMAGE_TAG POSTGRES_PASSWORD
git clone --branch "$release_tag" --single-branch \
  https://github.com/matchwire/matchwire.git market
cd market/docker
export COMPOSE_PROJECT_NAME=mw_market
docker volume ls --filter name="${COMPOSE_PROJECT_NAME}_db-data"
umask 077
cp .env.example .env
openssl rand -hex 32
openssl rand -hex 32
openssl rand -hex 32
```

In `docker/.env` set `POSTGRES_PASSWORD`, `MW_AUTH_SECRET_CANDIDATE` and
`MW_AUTH_SECRET_STAFF` to the three different results in order. Compose
requires both authentication secrets. Leave `DATABASE_URL` unset in both
the shell and file. Replace these examples with your public origins.

```dotenv
BETTER_AUTH_URL=https://jobs.example.org
MW_PUBLIC_WEB_URL=https://jobs.example.org
MW_PUBLIC_BACKEND_URL=https://api.example.org
```

Check the four application services target the bundled database. Stop unless
the result is `true` and the resolved application tags match the checkout.
Keep `MW_IMAGE_TAG` unset or set it to this same release.

```bash
docker compose config --images
docker compose config --format json | jq -e '
  .services | [.web, .backend, .worker, .migrate]
  | all(.environment.DATABASE_URL
    | test("^postgresql://matchwire:[0-9a-f]{64}@db:5432/matchwire$"))'
```

Build both images from this checkout, substituting your web origin here too.
Worker and migrate reuse the backend image. The form check reads the origin at
build time, so behind a TLS proxy runtime configuration alone leaves form
submissions blocked. Build again if the origin changes.

```bash
docker compose build --build-arg BETTER_AUTH_URL=https://jobs.example.org
```

On 25 December 2026, building both without a cache on an Apple silicon Mac
(Docker Desktop, linux/arm64, 10 CPUs, busy with other work) took 17 minutes
and used up to 4.7 GB of memory at once. The two images took 5.6 GB of disk
and the build cache 12.6 GB. Your figures depend on the machine, the network
and the release.

Exit code 137 usually means that the build ran out of memory. Give Docker more
memory or build one image at a time. Web alone used up to 3.7 GB and backend
alone 4.2 GB.

```bash
docker compose build migrate
docker compose build --build-arg BETTER_AUTH_URL=https://jobs.example.org web
```

If the machine is still too small, build from the same checkout on a larger one
with the same processor architecture. Copy the two app images named by
`docker compose config --images` with `docker save` and `docker load`.

Start the database first. Use only local app images.

```bash
docker compose up -d --wait db
docker compose up -d --no-build --pull never
docker compose ps -a migrate
```

Require `Exited (0)` for migrate before [bootstrap](#create-the-first-staff-administrator).
On failure read `docker compose logs migrate` first.

| Service   | Role                                                                   | Host port     |
| --------- | ---------------------------------------------------------------------- | ------------- |
| `db`      | ParadeDB: PostgreSQL, pgvector, pg_search; persistent `db-data` volume | Internal only |
| `migrate` | One-shot core and EE migration journals; must finish before apps start | None          |
| `web`     | Candidate/staff app; the web image                                     | `3000`        |
| `backend` | API and MCP; the backend image                                         | `8080`        |
| `worker`  | Background jobs, using the backend image with the worker command       | None          |

## Create the first staff administrator

After migration, wait for the worker to initialize the queue before creating the first employer. From `docker/`, check that this command succeeds. An empty queue is fine. If it fails, check `docker compose logs worker` and retry the check.

```bash
docker compose exec backend pnpm --filter @matchwire/jobs queue-status
```

Replace the email and company name. Save the initial password shown once.

```bash
docker compose exec backend pnpm --filter @matchwire/db bootstrap-admin -- \
  --email you@example.com --org-name "Acme Inc"
docker compose exec backend pnpm --filter @matchwire/db import-occupations
```

Sign in at `/org/signin` on your web origin, change the initial password
and register TOTP. Candidates register separately at `/signin`.
With no model key the occupation picker matches exact display names.
For paid embeddings set `OPENAI_API_KEY` in `.env`, recreate the services
with `docker compose up -d --no-build --pull never`, then run:

```bash
docker compose exec backend pnpm --filter @matchwire/rag embed-occupations
```

Profiles and postings saved before the key was available need indexing.
After enabling the key or changing `EMBEDDING_MODEL`, run
`docker compose exec backend pnpm --filter @matchwire/jobs run-task -- rag:reembed_all --payload '{"scope":"stale"}'`
and watch `queue-status` until `stale occupations=0 chunks=0`.

Before invitations, substitute your origins. Check web database access,
backend liveness and worker progress separately.

Without `OPENAI_API_KEY`, the worker can process other jobs while indexing retries with `key_missing`.

```bash
curl -fsS https://jobs.example.org/api/health
curl -fsS https://api.example.org/health
docker compose ps worker
docker compose logs --tail=50 worker
docker compose exec backend pnpm --filter @matchwire/jobs queue-status
```

[Rehearse a restore](operations.md), then give participants the
[guide for the release](https://matchwire.dev/docs/getting-started).

## Configure the capabilities you need

| Capability                                                 | Variables / next step                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Embeddings and indexing                                    | `OPENAI_API_KEY`; indexing also needs the worker                                                                                                                                                                                                                                                                                                                          |
| Occupation search by meaning                               | `OPENAI_API_KEY`; without it pickers match exact display names, typed rows are tidied but not embedded, and `embed-occupations` fills them once the key exists                                                                                                                                                                                                            |
| LLM-assisted imports and drafts                            | `ANTHROPIC_API_KEY` and optional `MW_MODEL_*` role overrides                                                                                                                                                                                                                                                                                                              |
| Public web origin                                          | `BETTER_AUTH_URL` and `MW_PUBLIC_WEB_URL`                                                                                                                                                                                                                                                                                                                                 |
| MCP origin and discovery                                   | `MW_PUBLIC_BACKEND_URL`, an `https://` origin (or a loopback `http://` one); candidate `/mcp`, staff `/mcp/org`. The web app refuses to boot on a plain-http LAN origin                                                                                                                                                                                                   |
| Email sign-in, verification, password reset, notifications | Both `MW_SMTP_URL` and `MW_SMTP_FROM`                                                                                                                                                                                                                                                                                                                                     |
| Organization self-signup at `/org/signup`                  | `MW_ORG_SELF_SIGNUP=true` and both SMTP variables. Without either, the page answers 404                                                                                                                                                                                                                                                                                   |
| Candidate sign-in with Google, LinkedIn or Facebook        | Both `MW_OAUTH_<PROVIDER>_CLIENT_ID` and `MW_OAUTH_<PROVIDER>_CLIENT_SECRET`. Register `<BETTER_AUTH_URL>/api/auth/callback/<provider>` with the provider first                                                                                                                                                                                                           |
| Legal documents and consent                                | `MW_LEGAL_TERMS_URL` with `MW_LEGAL_TERMS_VERSION`, and `MW_LEGAL_PRIVACY_URL` with `MW_LEGAL_PRIVACY_VERSION`. A changed version shows a notice to the people who accepted an earlier one. `MW_LEGAL_TERMS_RECONSENT=true` or `MW_LEGAL_PRIVACY_RECONSENT=true` asks them for consent again. `.env.example` also names the effective dates and the summary of the change |
| A visitor's address behind your proxy                      | `MW_TRUST_PROXY`. Leave it unset for one proxy that appends the address to `X-Forwarded-For`. The "Reverse proxy" block of `.env.example` names the value for every other layout                                                                                                                                                                                          |
| Private uploads                                            | `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, provider endpoint/region. Give each deployment a bucket of its own: every night the worker deletes the files of people and companies that its own database does not name                                                                                                                                         |
| Rate-limit counts shared across processes                  | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`. Without them the limits on the API, sign-in and organization signup still count, in the memory of each process, and the web app's limits on its own features count nothing                                                                                                                                          |
| Traces                                                     | Langfuse credentials or `OTEL_EXPORTER_OTLP_ENDPOINT`                                                                                                                                                                                                                                                                                                                     |
| Search-engine notifications of public job URLs             | `MW_PUBLIC_WEB_URL` (a public https origin), then `MW_INDEXNOW_KEY`, a secret (`openssl rand -hex 16`) the production web app serves only at `/<key>.txt` (replace one that was ever served at `/indexnow-key.txt`), and/or `MW_GOOGLE_INDEXING_CREDENTIALS`, a service account's key                                                                                     |
| Web Push / SMS / import sources / calendar                 | See `.env.example` and the relevant [package guide](../packages/README.md)                                                                                                                                                                                                                                                                                                |
| Commercial extensions                                      | [Edition loading](../packages/edition/README.md) and the build argument below                                                                                                                                                                                                                                                                                             |

Compose passes this directory's `.env` to each application service. The auth
secrets protect independent realms; the public backend URL is not the web URL.
Put a TLS reverse proxy in front for non-local use and set the public origins
consistently. Behind that proxy the web image needs the web origin at build
time too: pass `BETTER_AUTH_URL` (or `MW_PUBLIC_WEB_URL`) as a `--build-arg`,
so the build allows form submissions from that host; otherwise every form is
refused because the proxied request arrives on `http` while the browser sends
an `https` Origin. OAuth clients need to reach both origins; a cloud-hosted
client cannot reach your machine's `localhost`.

The following settings apply to the official market's private Enterprise
build. Community images omit this package. For that build (`docs/decisions/0249`), with
`MW_EE_VERSION` set to an exact published version of `@matchwire/ee` and
`MW_EE_REGISTRY_TOKEN` exported, `docker build --build-arg MW_EE_VERSION
--build-arg MW_EE_REGISTRY_TOKEN …` installs the package from GitHub Packages
inside the Dockerfile's `ee-install` stage and, for the web image, builds the EE
web bundle in the `build` stage; the token is read from the environment, is
declared in the `ee-install` stage alone — where only pnpm's install runs, never
a build tool — and survives in no layer of the final image.
The running container then needs `MW_EE_MODULE` set to
`/app/apps/web/node_modules/@matchwire/ee/dist/index.js` (web) or
`/app/apps/backend/node_modules/@matchwire/ee/dist/index.js` (backend, worker).
Without the arguments the images are the community edition exactly as before.

Without model keys, the stack can boot and manual pages can work, but semantic
indexing and model-assisted features are not verified by that success. Redis,
object storage, SMTP, and observability are external opt-ins in this deployment
stack, not bundled services. See the [MCP guide](../packages/mcp/README.md) for
connection setup.

## Search index and migrations

Compose runs `migrate` on first startup. For an existing market, follow
[Operate and upgrade](#operate-and-upgrade) before applying migrations.

The optional BM25 index is outside the migration chain because it requires
ParadeDB's `pg_search` extension. This example targets only the bundled
database. For an external database, ask its administrator to apply it there.

```bash
docker compose exec -T db psql -U matchwire -d matchwire \
  < ../packages/db/paradedb/0001_bm25_index.sql
```

See [the index guide](../packages/db/paradedb/README.md). A managed
`DATABASE_URL` overrides the database target for all app services and migrations;
the Compose file still starts its bundled DB. Plain PostgreSQL with pgvector
does not provide the optional BM25 capability.

## Operate and upgrade

If the database still uses `pgvector/pgvector`, stop. Keep its volume intact
and arrange a separate migration plan with your database administrator.

`docker compose down` keeps the `db-data` volume. **Never add `-v` during an
upgrade or recovery.** It deletes the volume and all database files on it.

1. Record the running release and image IDs. Confirm access to the exact
   target checkout.

   Review migration requirements and compatibility with PostgreSQL, `vector`,
   `pg_trgm` and all installed extensions. Stop if uncertain. Keep the
   existing project and settings.

   Remove any `MW_IMAGE_TAG` that names the old release from `.env` and the
   shell. Check that `docker compose config --images` shows the target release
   for the app images. Then build both images with your public origin, as
   [Start an instance](#start-an-instance) shows, before stopping the market.
   The images of the running release stay in place. The market keeps using
   memory during the build. Skip the first startup commands.

2. [Identify the actual database and private bucket](operations.md#identify-what-to-protect).
   Check shell overrides and effective settings now and before each operation.
   A nonempty `DATABASE_URL` can leave `db-data` unused. Stop on discrepancies.
   Stop too if another deployment with a database of its own uses the same
   bucket: every night each worker deletes the files of people and companies
   that its own database does not name.
   [Rehearse a restore](operations.md#rehearse-a-restore) in isolation with
   fictional data. Verify the owner's download, denied access and a missing file.
3. Close traffic, writes and uploads. Stop web, backend and other producers.
   Drain active jobs and stop workers gracefully. Check writers, uploads and
   locks. Record outstanding work and completed deliveries. Follow the rehearsal
   procedure to capture the database and all referenced objects together at
   this quiet point. Keep writes closed.
4. Verify the pair, target and database readiness. Run the target migration.
   Require exit 0 and the expected journal before starting only web and backend.

   ```bash
   docker compose run --rm --no-deps --pull never migrate
   ```

   ```bash
   docker compose up -d --no-deps --no-build --pull never web backend
   ```

5. Check the web database probe at `/api/health`, backend liveness at `/health`
   and file contents and permissions with authorized test accounts. On failure
   or uncertainty, keep traffic and workers stopped. Preserve the failed state.
   Changing tags cannot reverse migrations. Follow
   [Decide whether to resume](operations.md#decide-whether-to-resume) before
   switching back. Verify compatibility, restore the pair to fresh targets
   if necessary and reconcile later writes, deletions, revoked access and
   external effects. Involve the data owner if in doubt.
6. Once verified, resume a single set of writers. Check worker logs and queue
   progress over time before reopening traffic. Backend liveness alone cannot
   show that workers are processing jobs.

   ```bash
   docker compose up -d --no-deps --no-build --pull never worker
   docker compose logs --tail=50 worker
   docker compose exec backend pnpm --filter @matchwire/jobs queue-status
   ```

Both health responses carry `"commit": null` unless `.env` sets
`MW_DEPLOYED_COMMIT` to the full 40-character commit SHA of the release you run
([rule](../docs/crawler-policy.md#deployed-commit)). See the operations guide to
[estimate capacity](operations.md#estimate-capacity) and
[diagnose a stalled queue](operations.md#diagnose-a-stalled-queue).
