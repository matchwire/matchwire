# @matchwire/jobs

[Packages](../README.md) · [Worker host](../../apps/backend/README.md) · [DB](../db/README.md)

Durable task bodies and scheduling on Graphile Worker. Task identifiers and
payload contracts live in `@matchwire/schema`; domain writes enqueue through
`@matchwire/db` in the same transaction as the state change.

This package includes indexing/recomputation, source imports and thumbnails,
notification delivery (the person-axis webhook included; the job webhook's
delivery is the EE module's task), and recurring maintenance. It does
not run merely because the web server is running.

## Run the worker

`just dev` starts it with the other development processes. To run only the
worker, after database preparation:

```bash
pnpm turbo run build --filter=@matchwire/backend^...
pnpm --filter @matchwire/backend dev:worker
```

The host is [apps/backend/src/worker.ts](../../apps/backend/src/worker.ts).
It boots the edition, installs the runner, and connects failures and recurring
task check-ins to observability. Self-hosting uses a dedicated `worker` service.
The runner installs no signal handlers (`noHandleSignals`): the host takes its
own stop signals and stops the runner, because Graphile Worker's handlers end
the process by sending the signal again, before the host's closing statements
run.

A host puts something around every job by passing `aroundJob` to `runWorker`:
a function handed the job and `run`, which runs that job's task, and returning
what `run` returned. The runner calls it once per attempt, for every task of
the list it runs, the core's and an EE module's alike, and with the job object
its `job:error` and `job:complete` events carry. The worker host uses it to
run each job on an error-monitoring scope of its own; this package does not
know what the function does. `aroundEveryJob(tasks, aroundJob)` is the same
composition over a task list of the caller's. Every task of the list the
runner runs, whether or not the host passed `aroundJob` and inside it, folds a
failed statement's parameters out of what it throws (`foldQueryError` from
`@matchwire/db`), because Graphile Worker writes that error to the queue row's
`last_error` and to stdout (`docs/decisions/0247`). `taskList` and
`buildTaskList` have nothing around their tasks.

- [src/tasks.ts](src/tasks.ts): task composition and injected dependencies.
- [src/runner.ts](src/runner.ts): runner options, crontab, and monitor definitions.
- [src/runner-failures.ts](src/runner-failures.ts): `watchRunnerFailures`, which hands a host the two runner failures Graphile Worker neither throws nor reports above debug level — a worker that has failed every job fetch for a minute, and a recurring minute whose jobs never reached the queue (one failing row loses the whole minute, and the core rows have no `?fill=` to get it back).
- [src/exhausted-jobs.ts](src/exhausted-jobs.ts): `queue:exhausted_jobs`, the count of queue jobs that used up their attempts (09:00 JST daily). Graphile Worker keeps such a job and runs it no more; the count reads the whole queue, per task, and hands each task's count, its oldest job's creation time and its last failure to the host's `onExhaustedJobs` observer (`runWorker`'s deps; the worker host reports each to Sentry) and one worker log line, every morning until the jobs are removed. It reads nothing a job carries — no payload, no last error — and a count of zero says nothing.
- [src/worker-utils.ts](src/worker-utils.ts): queue-schema/bootstrap helpers.
- [src/worker-concurrency.ts](src/worker-concurrency.ts): bounded concurrency.
- [src/llm-spend.ts](src/llm-spend.ts): the worker's import path for the daily spend ledger's one seam, `spendLlmAttempt`, which lives in `@matchwire/db` so that the screens and the MCP tools can take the same ledger without the worker's modules. Every worker module that calls a language model passes each LLM attempt through it. [src/llm-spend-coverage.test.ts](src/llm-spend-coverage.test.ts) holds the list of those modules; it fails when a module outside the list imports a package that can call a language model, and when a listed module never calls the seam. The list also holds `import-source-shared.ts`, which calls no model: it uses those packages only to classify the errors of a model call, and the test excuses it by name.
- [src/occupation-normalize.ts](src/occupation-normalize.ts): the nightly occupation tidy (05:00 JST) — the words people typed as occupations are tidied, translated and re-embedded in batches of 20, at most 400 a night, once per row; a failed word waits for the next night, and the run throws only when nothing was tidied; on a deployment without an embedding key the rows are tidied but left unembedded, counted as `unembedded`, and the nightly task still succeeds. The task body then runs the near-duplicate merge below as its second stage, under the same crontab row and monitor.
- [src/occupation-merge.ts](src/occupation-merge.ts): the nightly near-duplicate merge — among the tidied user-added occupation rows, every pair whose embeddings agree at cosine 0.975 or above folds the newer row into the older one through `mergeOccupationPair` in `@matchwire/db` (references repointed, one `occupation_merges` ledger row), one fold per row per night; a pair that yielded to a foreground save is judged again the next night, and the counts alone reach the log.
- [src/occupation-sweep.ts](src/occupation-sweep.ts): the nightly unreferenced-occupation sweep (05:30 JST) — a row a typed word became that no candidate's desired occupations and no posting reference, once 24 hours old, is deleted; ESCO rows never are, and a save that read the row first keeps it.
- [src/stored-file-sweep.ts](src/stored-file-sweep.ts): `storage:sweep_unnamed_files`, the nightly removal of the stored files that nothing names any more (00:45 JST) — a photo or a document of a person or a company whose delete failed, or whose save never reached a row, and the documents of a deleted job draft. It lists `imports/` and `avatars/`, then deletes each file that was stored more than 24 hours ago and that no column of `STORED_FILE_COLUMNS` ([storage](../storage/README.md)) names. A new column that names a stored file must join that list; [src/stored-file-columns.test.ts](src/stored-file-columns.test.ts) fails on a new column whose name suggests a file until it is declared there or explained in the test. A key of any other shape stays. It deletes nothing when a read fails, when `persons` is empty, without object storage, or when `NODE_ENV` is not `production` (checkouts share the development bucket). A failed delete waits for the next night, the run fails only when every delete failed, and its log carries counts, never a key.
- [src/publication-deliver.ts](src/publication-deliver.ts): `publication:deliver`, the one consumer of the publication outbox (every five minutes, one attempt per fire, on a queue of its own so fires never overlap; ADR-0251). For each destination it takes what the delivery receipts say is still owed — each job's newest outbox version, removals first, at most 100 a fire — re-reads the job's public face, and sends a notice only after one anonymous GET of the public page showed that state. It notifies nobody unless the deployment is production (the web app's `noindex` rule, copied in [src/deployment-indexing.ts](src/deployment-indexing.ts)) and `MW_PUBLIC_WEB_URL` is a public https origin; a destination is whatever [src/publication-destination.ts](src/publication-destination.ts) describes, and one is registered: IndexNow ([src/publication-destination-indexnow.ts](src/publication-destination-indexnow.ts)), dark until `MW_INDEXNOW_KEY` is set and misconfigured when the value is one no host may serve (not a key's shape, or `indexnow-key`); a fire's confirmed URLs leave in one POST to `https://api.indexnow.org/indexnow` naming this host, the key and the key's own file `<origin>/<key>.txt` — the key is a secret and that body is the only place it is written — and the answer (200, 202 while the key is being verified, 400, 403/422, 429, 5xx) is recorded on every notice of that request. Google's Indexing API ([src/publication-destination-google.ts](src/publication-destination-google.ts)) is the second: dark until `MW_GOOGLE_INDEXING_CREDENTIALS` holds a service account's key file as JSON, misconfigured when that value cannot be used or names a token address other than Google's. It is told `URL_UPDATED` only for a public job whose page carries JobPosting markup (`toGoogleJobPosting` is non-null) and `URL_DELETED` for a job that stopped being public, one request per URL, with a token it signs for itself and keeps in memory until it expires. `MW_GOOGLE_INDEXING_DAILY_QUOTA` (default 200) is the day's allowance on Pacific time: updates stop at four fifths of it, removals at all of it, and what does not fit waits for the next day with nothing written. The two destinations share the outbox and the served-page check and nothing else. The rules it applies are pure functions in [src/publication-delivery-rules.ts](src/publication-delivery-rules.ts). A fire in which a destination was unauthorized or misconfigured, gave up on a notice or threw fails after its receipts are written; its error and its log lines carry destination names, vocabulary words and counts only.

Use `DATABASE_URL` for the same database as the apps. `MW_WORKER_CONCURRENCY`
defaults to 5 and accepts 1–10. Provider keys and optional delivery settings are
read by the tasks that need them. A successful HTTP health probe says nothing
about these tasks' completion.

Classify new recurring work using the freshness classes in
[domain conventions](../../docs/domain-conventions.md), and derive its schedule
from that class. Apply the [subject rule](../../docs/product-canon.md#7-vocabulary)
to all AI coordinator tasks. Neither a rule nor a language model may
make a decision for a person about another party.

## Tasks an EE module adds

An EE module adds worker tasks by registering one array for
`workerTaskBundleSlot` (`@matchwire/edition`) inside `register(registry, host)`.
Each item is `{ name, task }`, with `task` a Graphile Worker `Task`. A task
the worker also fires on a schedule adds two more fields, both or neither:

- `cron`: one whole crontab line in Graphile Worker's syntax, the same shape
  as the core rows — five time fields in UTC, the task's `name`, then any
  options, for example `0 0 * * * my-task ?priority=10`.
- `monitor`: `{ checkinMargin, maxRuntime }`, both in minutes, for the
  check-in the worker host sends when a scheduled run completes.

`workerRunnerOptions`, which `runWorker` calls once when the worker starts,
puts the bundle after the core in registration order: the tasks after the core
task list, and each `cron` line after the core crontab. With no bundle, or an
empty one, the worker gets the core list and the core crontab themselves.
`taskList`, `buildTaskList` and `WORKER_CRONTAB` are the core values under
every edition: they are built when this package is imported, which is before
a host boots the edition, so they never read the bundle.

A host reads the composed schedule through three exports.
`buildWorkerCrontab()` is the crontab the runner is given.
`buildWorkerCronMonitors()` is one monitor per row of it, keyed by task name:
the core monitors, then one per scheduled bundle task, whose schedule is the
five time fields of its `cron` line and whose time zone is UTC.
`workerCronMonitorSlug(name)` is the monitor slug of a task name. The core
tables are not exported from the package, so a host cannot read a schedule
that misses a module's rows.

`workerRunnerOptions`, `runWorker`, `buildWorkerCrontab` and
`buildWorkerCronMonitors` read the bundle, so they throw when called before
`loadEdition()` has completed.

The bundle is checked whole on every read, and a bundle that fails is refused
whole: `workerRunnerOptions`, `buildWorkerCrontab` and
`buildWorkerCronMonitors` throw the same sentence, naming the slot and the
entry, so the worker stops before its runner starts. Refused are:

- an entry that is not an object with a non-empty string `name`, whose name
  is longer than the 128 characters the queue stores, or whose `task` is not
  a function;
- a name the bundle carries twice, or one the core list already defines;
- `cron` without `monitor`, or `monitor` without `cron`;
- a `cron` that is not exactly one crontab line. Graphile Worker's own parser
  (`parseCrontab`, the one the runner uses) reads the line, and its reason is
  carried in the sentence. The row has to schedule the entry's own `name`;
- a row option the queue cannot store: a `?priority=` outside -32768 to
  32767, a `?max=` outside 1 to 32767, a `?queue=` longer than 128
  characters, or a `?jobKey=` that is empty or longer than 512;
- a scheduled task whose name has a character other than letters, digits,
  `_`, `:` and `-`, or whose monitor slug is also the slug of another
  scheduled task, core or bundle;
- a `monitor` whose `checkinMargin` or `maxRuntime` is not a positive whole
  number;
- a composed crontab the parser does not read whole, such as two rows under
  one `?id=`.

The name of a task with no schedule is checked for nothing beyond the first
two points. The list above is everything that is checked: the worker reads the
bundle twice while it starts, once for the monitors and once for the runner,
and takes it to read the same both times.

[src/edition-tasks.ts](src/edition-tasks.ts) is the reader. It is not exported
from the package: a host starts the worker through `runWorker`.

## Run the schedule by hand

Point these three operator scripts at the same `DATABASE_URL` as the worker.
You can inspect an initialized queue while the worker is stopped. New jobs
wait until a worker runs against that database.

- `run-task -- <task…>` enqueues a crontab row exactly as the schedule would,
  or a reaction task with `--payload` validated through the db envelope, or an
  operator task — a one-off job with no crontab row, today the embedding
  rebuild `rag:reembed_all --payload '{"scope":"stale"}'` (`"all"` remakes
  every row; both index the owners with no row, e.g. after an embedding
  outage) — with its own envelope, band, retry budget and dedupe key;
  `--group daily|weekly|sweeps` and `--all` replay the schedule one row at a
  time in JST order, waiting for the queue to go quiescent between rows and
  printing the LLM ledger's movement per step.
- `queue-status` prints the queue per task (runnable, scheduled, locked, dead),
  each crontab row's last fire, the day's LLM attempts per lane, and how many
  embedding rows another embedder made (`stale occupations=… chunks=…` — the
  rebuild's before and after). Read-only.
- `queue-prune -- [--older-than-days N] [--execute]` removes permanently
  failed jobs through `graphile_worker.complete_jobs`; dry-run by default.
  The worker reports such jobs on its own every morning
  (`queue:exhausted_jobs`); the ones this removes are not counted the next
  morning, and the ones it leaves (newer than the cut) still are. It removes
  `sms:delete_provider_record` jobs like any other, and with them the only
  copy of the ids: read the next section before `--execute`.

`publication-deliveries` is the operator's view of the publication delivery
([src/scripts/publication-deliveries.ts](src/scripts/publication-deliveries.ts)).
`publication-deliveries status` prints, per destination, whether it would
send from the environment the script runs in — `ready`, `misconfigured`, or
`dark` with the one thing that is missing, by name — then the receipts by
status, how many jobs it is owed now, how long the oldest waiting receipt has
waited, and each receipt it gave up on (job id, version, outcome, attempts).
`publication-deliveries requeue --destination <indexnow|google_indexing>
[--job <id>]` returns given-up receipts to waiting; the worker's next fire
retries them. Run either with the worker's environment to read the worker's
gate: the backend image carries its own pnpm, so from `/app`, where a shell
in the worker's container opens, the same
`pnpm --filter @matchwire/jobs publication-deliveries …` line runs as
written, with nothing downloaded and nothing asked (ADR-0048). Neither prints a key, a credential, a token or a URL.

Changing the embedding model: deploy the new `EMBEDDING_MODEL`, read
`queue-status`, enqueue `rag:reembed_all` with `{"scope":"stale"}`, and read
`queue-status` again until both stale counts are 0
([rag README](../rag/README.md)).

[src/scripts/queue-shared.ts](src/scripts/queue-shared.ts) derives the groups
from the composed crontab (`buildWorkerCrontab()`), so the replay and the
worker's schedule cannot disagree. `run-task` and `queue-status` boot the
edition (`MW_EE_MODULE`, as the worker does, taking the module's notification
kinds and API scopes in right after the load) before they open the database, so
a row an EE module's task bundle schedules replays and lists like a core row;
`queue-status` also lists, apart, an identifier the worker's state carries but
this edition's schedule lacks. With `MW_EE_MODULE` set to a module that cannot
be imported (an unbuilt checkout), both scripts fail with the loader's message
before touching the database — the same as the worker. Usage:
[Local development](../../docs/development/README.md#run-the-schedule-by-hand).

## SMS records that were not deleted

When a person is erased or closes their candidate account, one
`sms:delete_provider_record` job per message deletes the SMS provider's record
of it ([src/delete-sms-record.ts](src/delete-sms-record.ts)). A job tries 25
times over about four days. When the morning count names this task, fix the
cause first: the job's `last_error` in `graphile_worker.jobs` has the
provider's status and error code (401 or 403: the credential may not delete
messages), or says that `MW_SMS_PROVIDER` is unset or `log`. Then give the jobs
their attempts back:

```sql
SELECT count(*) FROM graphile_worker.reschedule_jobs(
  ARRAY(
    SELECT id FROM graphile_worker.jobs
    WHERE task_identifier = 'sms:delete_provider_record'
      AND attempts >= max_attempts AND locked_at IS NULL
  ),
  run_at := now(),
  attempts := 0
);
```

Do not remove them with `queue-prune` instead. The job holds the only copy of
the message's id, so removing it leaves the number and the body at the
provider with nothing here that can find them again.

## Validate

```bash
pnpm turbo run build --filter=@matchwire/jobs
pnpm --filter @matchwire/jobs test
pnpm --filter @matchwire/jobs typecheck
```

Use the [integration prerequisites](../db/README.md#integration-test-preconditions)
for real queue/database tests, and the [LLM runbook](../../docs/llm-ops-runbook.md)
for provider failures.
