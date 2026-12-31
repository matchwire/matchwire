import { startObservability } from "@matchwire/observability";
import { getDb, waitForCoreMigrations } from "@matchwire/db";
import {
  bootstrapMatchRecompute,
  buildWorkerCronMonitors,
  runWorker,
  watchRunnerFailures,
  workerCronMonitorSlug,
} from "@matchwire/jobs";
import * as Sentry from "@sentry/node";
import { bootEdition } from "./edition-boot";
import { waitForEditionMigrations } from "./edition-migrations";
import { captureEmailSendFailure } from "./email-send-failure";
import { captureJobError, runJobOnItsOwnScope } from "./worker-job-scope";
import {
  captureCronMinuteLost,
  captureExhaustedJobs,
  captureJobFetchStall,
  logJobFetchRecovery,
} from "./worker-runner-failures";
import { endWhenStopped, stopOnSignals } from "./worker-stop";

// LLM tracing (ADR-0020): register the OTel span processor before any
// LLM call site can run. No-op without Langfuse/OTLP env, so dev and CI are
// untouched.
startObservability();

// Edition resolution precedes the runner (ADR-0131): edition-gated task
// bodies read `hasExtension`, which hard-errors on an undecided state —
// never a silent community fallback.
await bootEdition();

// The recurring tasks' monitors under the edition that just booted: the core
// rows, then the rows the loaded EE module's task bundle scheduled. Read once,
// here — the check-in handler below looks tasks up in it, and a bundle whose
// read throws stops the process before it waits on anything.
const cronMonitors = buildWorkerCronMonitors();

// Migrations are the backend service's preDeployCommand, not this process's
// (`railway/backend.json` has one, `railway/worker.json` has none) and both
// services deploy at once — so in a freshly created environment (a per-PR
// preview) this process would otherwise reach its first application query
// against an empty database, throw "relation does not exist", exit, and be
// restarted into the same wall by `restartPolicyType: ON_FAILURE`. Waiting
// here is the same wait the crash loop performed, minus a production error
// per turn; a database still unmigrated at the deadline throws, so a
// deployment that never migrates stays loud.
await waitForCoreMigrations(getDb(), { logger: console });

// …and the loaded edition's own chain, which `pnpm db:migrate` applies AFTER
// the core's. The core gate cannot see it — its journal belongs to the module
// loaded through `MW_EE_MODULE`, which the AGPL core never imports (ADR-0037)
// — so the module states it through the edition seam and this waits on that.
// Without it the runner starts against half a schema and the edition-gated
// crontab bodies report `relation does not exist` on their own clock
// (MATCHWIRE-WORKER-4C). Community registers no journal and waits for nothing.
await waitForEditionMigrations(getDb());

// The worker process (ADR-0048): Graphile Worker against DATABASE_URL. The
// runner's promise stays pending while it polls, keeping the process alive.
// The seam surfaces conditions that complete their job without throwing
// and would otherwise bypass `job:error` below: a permanent notification
// mail send failure, and the queue jobs the daily count finds with their
// attempts used up — one Sentry issue per task, every morning until they
// are removed. What a loaded EE module's own tasks observe reaches
// Sentry through the host services `bootEdition()` handed it. `aroundJob` puts
// every job — the core's and a module's — on a Sentry scope of its own
// (ADR-0020), which the `job:error` report below is raised on.
const runner = await runWorker({
  onEmailSendFailure: captureEmailSendFailure,
  onExhaustedJobs: captureExhaustedJobs,
  aroundJob: runJobOnItsOwnScope,
});

// The stop signals are this process's from here on (ADR-0048): the runner
// starts without Graphile Worker's own handlers, which stop it and then send
// the signal again with nothing left to catch it — the process would die before
// the end below runs. A signal before this line ends the process as Node's
// default does: nothing runs a job yet, and no span is open.
const stop = stopOnSignals(runner);

// Match precompute bootstrap (ADR-0072): while `match_rankings` is empty and
// something is indexed, enqueue one nightly walk now instead of waiting for
// 18:00 UTC — through the runner's own `addJob` (no second pool), deduped so
// a restart storm stacks nothing. Host-layer wiring like the Sentry seams
// below; a failure here propagates and fails the boot (the migration gate
// above has already established that this database carries the schema, so it
// is a real defect).
await bootstrapMatchRecompute({ db: getDb(), addJob: runner.addJob });

// Job errors → Sentry (ADR-0032): capture every failing attempt (`job:error`),
// not just the terminal one — transient failures that pass on retry are still
// defects. Each report is raised on the scope its job ran on (ADR-0020), so the
// event carries that job's tags and log lines and no other job's. Graphile
// Worker emits `job:error` outside the task, in the runner's loop, where the
// scope forked around the task is no longer current — so `aroundJob` above
// ties the scope to the job object and this handler reads it back from there.
// Inert without SENTRY_DSN (no client ⇒ nothing forks, captureException no-ops).
runner.events.on("job:error", captureJobError);

// Recurring-job check-ins → Sentry Crons: errors alone cannot tell
// "the job stopped firing" — a missed check-in can. Monitor config comes from
// the same source as the crontab the runner was given (schedules cannot drift
// apart), and the upsert creates the monitors on first check-in. Inert without
// SENTRY_DSN. The 15-minute message-digest check-in doubles as a worker
// liveness heartbeat.
runner.events.on("job:complete", ({ job, error }) => {
  // Own keys only: a task that is not scheduled has no monitor, whatever its name.
  const monitorConfig = Object.hasOwn(cronMonitors, job.task_identifier)
    ? cronMonitors[job.task_identifier]
    : undefined;
  if (monitorConfig === undefined) return;
  Sentry.captureCheckIn(
    { monitorSlug: workerCronMonitorSlug(job.task_identifier), status: error ? "error" : "ok" },
    monitorConfig,
  );
});

// Runner failures Graphile Worker neither throws nor reports above debug level
// → log + Sentry: a worker that has failed every job fetch for a minute, and a
// recurring minute whose jobs never reached the queue. The check-ins above
// would only go quiet; these say why.
watchRunnerFailures(runner.events, {
  onJobFetchStalled: captureJobFetchStall,
  onJobFetchRecovered: logJobFetchRecovery,
  onCronMinuteLost: captureCronMinuteLost,
});

// Once the runner has stopped — on a signal above, after the running jobs
// finished or were failed — flush the buffered spans, then close the database pool, whose idle
// connections would otherwise keep the process alive for their timeout. A
// stop forced five seconds after the signal ends the process after the flush
// instead.
await endWhenStopped(runner, stop);
