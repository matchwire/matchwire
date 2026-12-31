import type { Runner } from "graphile-worker";

/**
 * How long one worker may fail every attempt to fetch a job before the host
 * hears about it. A database blip of a few seconds ends well inside it; a
 * fetch that can never succeed (a task name the queue cannot store) does not.
 */
export const JOB_FETCH_STALL_MS = 60_000;

/** A worker that has failed every attempt to fetch a job for at least the stall window. */
export interface JobFetchStall {
  readonly workerId: string;
  /** The latest attempt's error. */
  readonly error: unknown;
  /** Time since the first failed attempt of this streak. */
  readonly failingForMs: number;
}

/** The end of a reported streak: the worker fetched again. */
export interface JobFetchRecovery {
  readonly workerId: string;
  /** Time from the first failed attempt to the fetch that succeeded. */
  readonly failedForMs: number;
}

/** A minute of the recurring schedule whose jobs never reached the queue. */
export interface CronMinuteLost {
  /** The minute the jobs were for. */
  readonly at: Date;
  /** The task of every row that fired in that minute, in crontab order. */
  readonly tasks: readonly string[];
}

/** What the host does with the two failures; the package itself reports nowhere. */
export interface RunnerFailureObservers {
  /** Called once per streak, when the streak first reaches the stall window. */
  readonly onJobFetchStalled: (stall: JobFetchStall) => void;
  /** Called when a worker whose streak was reported fetches again. */
  readonly onJobFetchRecovered: (recovery: JobFetchRecovery) => void;
  /** Called once for each minute whose jobs the runner tried and failed to add. */
  readonly onCronMinuteLost: (lost: CronMinuteLost) => void;
}

export interface RunnerFailureOptions {
  readonly stallMs?: number;
  readonly now?: () => number;
}

/**
 * Watch a runner for two failures Graphile Worker neither throws nor reports
 * above debug level, and hand each to the host's observer.
 *
 * A failed job fetch is retried every poll interval and logged at debug only,
 * so a worker that can never fetch keeps running in silence. Each worker's
 * streak runs from its first failed fetch to its next successful one (a job,
 * or an empty queue); a streak that reaches `stallMs` is reported once, and
 * its end is reported only if its start was.
 *
 * A recurring minute whose jobs cannot be added is lost whole — the rows of
 * that minute go in one statement — and has no event of its own: the runner
 * emits `cron:schedule`, never `cron:scheduled`, and restarts its cron loop,
 * which emits `cron:starting`. A restart is the only way back to
 * `cron:starting` after the first one, so a schedule still unanswered there is
 * a lost minute. Rows with `?fill=` may get that minute back from the
 * restart's backfill; the report does not know, and the core rows have none.
 * Only a minute the runner tried to add is reported: while a restart keeps
 * failing before its loop (its registration or backfill), the minutes it
 * skips raise no `cron:schedule` and are not counted. A database outage that
 * long usually shows as a job-fetch stall as well.
 */
export function watchRunnerFailures(
  events: Runner["events"],
  observers: RunnerFailureObservers,
  { stallMs = JOB_FETCH_STALL_MS, now = Date.now }: RunnerFailureOptions = {},
): void {
  const streaks = new Map<string, { readonly since: number; reported: boolean }>();

  events.on("worker:getJob:error", ({ worker, error }) => {
    const at = now();
    const streak = streaks.get(worker.workerId) ?? { since: at, reported: false };
    streaks.set(worker.workerId, streak);
    if (streak.reported || at - streak.since < stallMs) return;
    streak.reported = true;
    observers.onJobFetchStalled({
      workerId: worker.workerId,
      error,
      failingForMs: at - streak.since,
    });
  });

  const fetched = ({ worker }: { worker: { workerId: string } }): void => {
    const streak = streaks.get(worker.workerId);
    if (streak === undefined) return;
    streaks.delete(worker.workerId);
    if (!streak.reported) return;
    observers.onJobFetchRecovered({ workerId: worker.workerId, failedForMs: now() - streak.since });
  };
  events.on("job:start", fetched);
  events.on("worker:getJob:empty", fetched);
  events.on("worker:stop", ({ worker }) => {
    streaks.delete(worker.workerId);
  });

  let unscheduled: CronMinuteLost | undefined;
  events.on("cron:schedule", ({ timestamp, jobsAndIdentifiers }) => {
    unscheduled = { at: new Date(timestamp), tasks: jobsAndIdentifiers.map(({ job }) => job.task) };
  });
  events.on("cron:scheduled", () => {
    unscheduled = undefined;
  });
  events.on("cron:starting", () => {
    if (unscheduled === undefined) return;
    const lost = unscheduled;
    unscheduled = undefined;
    observers.onCronMinuteLost(lost);
  });
}
