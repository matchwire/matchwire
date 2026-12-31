import type {
  CronMinuteLost,
  ExhaustedJobs,
  JobFetchRecovery,
  JobFetchStall,
} from "@matchwire/jobs";
import * as Sentry from "@sentry/node";

/**
 * The worker's binding for the failures Graphile Worker does not report: the
 * runner failures `watchRunnerFailures` sees — each one is a log line, and the
 * two that cost work reach Sentry — and the jobs the daily count finds with
 * their attempts used up. Inert without SENTRY_DSN.
 */

/** A worker has failed every job fetch for the whole stall window: the queue is not being worked. */
export function captureJobFetchStall({ workerId, error, failingForMs }: JobFetchStall): void {
  console.error(
    `Worker ${workerId} has failed every job fetch for ${Math.round(failingForMs / 1000)}s: ${String(error)}`,
  );
  Sentry.captureException(error, {
    tags: { worker_failure: "job_fetch" },
    contexts: { worker: { id: workerId, failingForMs } },
  });
}

/** The end of a reported stall — a log line only, so the Sentry issue is closed by a person. */
export function logJobFetchRecovery({ workerId, failedForMs }: JobFetchRecovery): void {
  console.log(
    `Worker ${workerId} fetches jobs again after ${Math.round(failedForMs / 1000)}s of failures`,
  );
}

/**
 * A recurring minute whose jobs never reached the queue: every row of that
 * minute missed its run, and none will run it later. One Sentry issue for
 * every such minute (the message is fixed); the minute and its tasks are the
 * context.
 */
export function captureCronMinuteLost({ at, tasks }: CronMinuteLost): void {
  console.error(
    `The recurring jobs for ${at.toISOString()} were not added to the queue: ${tasks.join(", ")}`,
  );
  Sentry.captureMessage("The recurring jobs of one minute were not added to the queue", {
    level: "error",
    tags: { worker_failure: "cron_minute" },
    contexts: { cron_minute: { at: at.toISOString(), tasks } },
  });
}

/**
 * One task's jobs that used up their attempts and are still in the queue —
 * the daily count's observer (`runWorker`'s `onExhaustedJobs`). One Sentry
 * issue per task (the fingerprint), whose event recurs every morning until
 * the jobs are removed, so its last-seen date is the count's and never the
 * last failure the tracker happened to keep. The task's name and the count
 * are the message; nothing a job carries is — its payload, its id, or the
 * error it last failed with. The count's own log line is the task's.
 */
export function captureExhaustedJobs({
  task,
  count,
  oldestCreatedAt,
  lastFailedAt,
}: ExhaustedJobs): void {
  Sentry.captureMessage(`${count} queue job(s) of ${task} used up their attempts`, {
    level: "error",
    fingerprint: ["exhausted-jobs", task],
    tags: { worker_failure: "exhausted_jobs", task },
    contexts: {
      exhausted_jobs: {
        task,
        count,
        oldestCreatedAt: oldestCreatedAt.toISOString(),
        lastFailedAt: lastFailedAt.toISOString(),
      },
    },
  });
}
