import * as Sentry from "@sentry/node";

/**
 * The worker's binding for the scope a job's failure is reported on
 * (ADR-0020): each job runs on a scope of its own, and its failure is reported
 * on that scope, so the event carries the tags that job set and the lines that
 * job logged — not those of a job that ran beside it or before it.
 *
 * Two halves, because Graphile Worker raises `job:error` outside the task, in
 * the runner's loop: a scope forked around the task is no longer the current
 * one there. The job object is the same in both places — the one the runner
 * made for that attempt — so it carries the scope from one to the other. The
 * map holds each scope weakly, by its job: it keeps none alive once the
 * attempt's job object is gone.
 *
 * Inert without SENTRY_DSN: with no client nothing forks, `run` is called as
 * it is, and the process scope is left as it was.
 */
const jobScopes = new WeakMap<object, Sentry.Scope>();

/**
 * Run one job on its own scope — `runWorker`'s `aroundJob`. The scope is a
 * copy of the process scope with its breadcrumbs emptied: the runner logs
 * every other job's completion and failure on the process scope, the failure
 * lines with that job's error and stack, and a copy that kept them would put
 * them on this job's event. The copy is made first and emptied second, so the
 * process scope is never the one emptied — also where nothing forks (no
 * client, or an init with no context manager seated).
 */
export function runJobOnItsOwnScope<T>(job: object, run: () => T): T {
  const scope = Sentry.getIsolationScope().clone();
  scope.clearBreadcrumbs();
  jobScopes.set(job, scope);
  return Sentry.withIsolationScope(scope, () => run());
}

/** What a failed attempt's report reads off the job. */
interface FailedJob {
  id: string;
  task_identifier: string;
  attempts: number;
  max_attempts: number;
}

/**
 * Report one failed attempt — the `job:error` handler, and the only place a
 * job's failure is reported from. On the job's own scope when it ran inside
 * {@link runJobOnItsOwnScope}; on whatever scope is current when it did not,
 * so a failure is reported whether or not a scope was made for its job.
 */
export function captureJobError({ job, error }: { job: FailedJob; error: unknown }): void {
  const report = (): void => {
    Sentry.captureException(error, {
      tags: { task: job.task_identifier },
      contexts: {
        job: { id: job.id, attempts: job.attempts, maxAttempts: job.max_attempts },
      },
    });
  };
  const scope = jobScopes.get(job);
  if (scope === undefined) report();
  else Sentry.withIsolationScope(scope, report);
}
