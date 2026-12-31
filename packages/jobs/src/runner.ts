import { foldQueryError, requireDatabaseUrl } from "@matchwire/db";
import {
  type Job,
  parseCrontab,
  run,
  type Runner,
  type RunnerOptions,
  type Task,
  type TaskList,
} from "graphile-worker";
import {
  CANDIDATE_AGENT_SCAN_CRON,
  CANDIDATE_AGENT_SCAN_SCHEDULE,
  CANDIDATE_AGENT_SCAN_TASK,
} from "./candidate-agent-scan";
import {
  CANDIDATE_AGENT_ASSESS_CRON,
  CANDIDATE_AGENT_ASSESS_SCHEDULE,
  CANDIDATE_AGENT_ASSESS_TASK,
} from "./candidate-agent-assess";
import {
  BRIEF_REVISION_SCAN_CRON,
  BRIEF_REVISION_SCAN_SCHEDULE,
  BRIEF_REVISION_SCAN_TASK,
} from "./brief-revision-scan";
import { JOB_FIT_SCAN_CRON, JOB_FIT_SCAN_SCHEDULE, JOB_FIT_SCAN_TASK } from "./job-fit-scan";
import {
  CANDIDATE_AGENT_EXECUTE_CRON,
  CANDIDATE_AGENT_EXECUTE_SCHEDULE,
  CANDIDATE_AGENT_EXECUTE_TASK,
} from "./candidate-agent-execute";
import {
  CONVERSION_NUDGE_CRON_MINUTES,
  CONVERSION_NUDGE_TASK,
} from "./conversion-nudge-notifications";
import {
  EVALUATION_REMINDER_CRON_MINUTES,
  EVALUATION_REMINDER_TASK,
} from "./evaluation-reminder-notifications";
import {
  INTERVIEW_DEBRIEF_REMINDER_CRON_MINUTES,
  INTERVIEW_DEBRIEF_REMINDER_TASK,
} from "./interview-debrief-reminder-notifications";
import {
  INTERVIEW_REMINDER_CRON_MINUTES,
  INTERVIEW_REMINDER_TASK,
} from "./interview-reminder-notifications";
import {
  INTERVIEW_RESULT_CRON_MINUTES,
  INTERVIEW_RESULT_TASK,
} from "./interview-result-notifications";
import {
  INTERVIEW_SLOT_NUDGE_CRON_MINUTES,
  INTERVIEW_SLOT_NUDGE_TASK,
} from "./interview-slot-nudge-notifications";
import {
  INTERVIEW_SLOT_SWEEP_CRON_MINUTES,
  INTERVIEW_SLOT_SWEEP_TASK,
} from "./interview-slot-sweep";
import {
  MATCH_RECOMPUTE_ALL_CRON,
  MATCH_RECOMPUTE_ALL_SCHEDULE,
  MATCH_RECOMPUTE_ALL_TASK,
} from "./match-recompute";
import { MESSAGE_DIGEST_CRON_MINUTES, MESSAGE_DIGEST_TASK } from "./message-digest";
import {
  OAUTH_TOKEN_PURGE_CRON,
  OAUTH_TOKEN_PURGE_SCHEDULE,
  OAUTH_TOKEN_PURGE_TASK,
} from "./oauth-token-purge";
import {
  ORG_SIGNUP_PURGE_CRON,
  ORG_SIGNUP_PURGE_SCHEDULE,
  ORG_SIGNUP_PURGE_TASK,
} from "./org-signup-purge";
import {
  PUBLICATION_EXPIRY_SWEEP_CRON,
  PUBLICATION_EXPIRY_SWEEP_CRON_MINUTES,
  PUBLICATION_EXPIRY_SWEEP_TASK,
} from "./job-publication-expiry-sweep";
import {
  SHARING_END_SWEEP_CRON,
  SHARING_END_SWEEP_SCHEDULE,
  SHARING_END_SWEEP_TASK,
} from "./sharing-end-sweep";
import {
  PHONE_VERIFICATION_PURGE_CRON,
  PHONE_VERIFICATION_PURGE_SCHEDULE,
  PHONE_VERIFICATION_PURGE_TASK,
} from "./phone-verification-purge";
import {
  PARTITION_MAINTENANCE_CRON,
  PARTITION_MAINTENANCE_SCHEDULE,
  PARTITION_MAINTENANCE_TASK,
} from "./partition-maintenance";
import {
  MATCH_CARD_SWEEP_CRON,
  MATCH_CARD_SWEEP_SCHEDULE,
  MATCH_CARD_SWEEP_TASK,
} from "./match-card-sweep";
import {
  OCCUPATION_NORMALIZE_CRON,
  OCCUPATION_NORMALIZE_SCHEDULE,
  OCCUPATION_NORMALIZE_TASK,
} from "./occupation-normalize";
import {
  PUBLICATION_DELIVER_CRON,
  PUBLICATION_DELIVER_CRON_MINUTES,
  PUBLICATION_DELIVER_TASK,
} from "./publication-deliver";
import {
  OCCUPATION_SWEEP_CRON,
  OCCUPATION_SWEEP_SCHEDULE,
  OCCUPATION_SWEEP_TASK,
} from "./occupation-sweep";
import {
  STORED_FILE_SWEEP_CRON,
  STORED_FILE_SWEEP_SCHEDULE,
  STORED_FILE_SWEEP_TASK,
} from "./stored-file-sweep";
import {
  RECHECK_REVOCATION_CRON,
  RECHECK_REVOCATION_SCHEDULE,
  RECHECK_REVOCATION_TASK,
} from "./recheck-revocation";
import {
  EXHAUSTED_JOBS_CRON,
  EXHAUSTED_JOBS_SCHEDULE,
  EXHAUSTED_JOBS_TASK,
} from "./exhausted-jobs";
import {
  type EditionWorkerTask,
  editionWorkerTasks,
  refuseWorkerTaskBundle,
  type ScheduledEditionWorkerTask,
  thrownReason,
} from "./edition-tasks";
import { buildTaskList, taskList, type TaskListDeps } from "./tasks";
import { resolveWorkerConcurrency } from "./worker-concurrency";

/**
 * The core of the worker's recurring schedule (graphile-worker crontab syntax):
 *
 * - the message digest every {@link MESSAGE_DIGEST_CRON_MINUTES}
 *   minutes — idempotent by the attempt table's UNIQUE anchor;
 * - the interview-completion scan every
 *   {@link INTERVIEW_RESULT_CRON_MINUTES} minutes — idempotent
 *   by the notification dedupe ledger;
 * - the pre-interview reminder scan every
 *   {@link INTERVIEW_REMINDER_CRON_MINUTES} minutes — idempotent by the
 *   same dedupe ledger;
 * - the slot-nudge scan every
 *   {@link INTERVIEW_SLOT_NUDGE_CRON_MINUTES} minutes — idempotent
 *   by the same dedupe ledger;
 * - the expired-proposal sweep every
 *   {@link INTERVIEW_SLOT_SWEEP_CRON_MINUTES} minutes —
 *   idempotent by row state (a re-run sweeps nothing);
 * - the sharing-end sweep hourly ({@link SHARING_END_SWEEP_SCHEDULE}) — idempotent by row state (a closed pair writes nothing);
 * - the publication expiry sweep every
 *   {@link PUBLICATION_EXPIRY_SWEEP_CRON_MINUTES} minutes (ADR-0234) —
 *   idempotent by row state (a series ending on `removed` writes nothing);
 * - the publication delivery every
 *   {@link PUBLICATION_DELIVER_CRON_MINUTES} minutes (ADR-0251) — idempotent
 *   by the delivery receipts (a settled version is never a candidate again);
 *   one attempt per fire and a queue of its own, so fires neither retry nor
 *   overlap;
 * - the conversion-nudge scan every
 *   {@link CONVERSION_NUDGE_CRON_MINUTES} minutes — idempotent by
 *   the same dedupe ledger;
 * - the evaluation-collection reminder scan every
 *   {@link EVALUATION_REMINDER_CRON_MINUTES} minutes — idempotent
 *   by the same dedupe ledger (ordinal keys);
 * - the debrief re-ask scan every
 *   {@link INTERVIEW_DEBRIEF_REMINDER_CRON_MINUTES} minutes —
 *   idempotent by the same dedupe ledger (ordinal keys);
 * The daily rows implement ADR-0198's class shapes — the agent
 * works at night, the results reach people in the morning. Graphile's crontab
 * fires in UTC, so every value below is UTC while the INTENT is JST (Japan
 * has no DST; each task's schedule constant carries its own JST docblock):
 *
 * - the removal of the stored files that no row names (00:45 JST =
 *   15:45 UTC): what a failed delete, a dead process or a deleted job draft
 *   left in object storage — idempotent by the store and the rows;
 * - the deep-night maintenance window, 01:00–02:30 JST =
 *   16:00–17:30 UTC: the candidate-agent supply scan opens it (01:00 JST,
 *   chaining assess on completion — idempotent by the agent-activity
 *   ledger's UNIQUE dedupe anchor), then the revocation recheck (01:30 JST —
 *   idempotent by the fold), the match cards' release (02:00 JST — the
 *   cards left standing past their window return the company's place; idempotent by the window), capture-partition maintenance (02:00 JST —
 *   idempotent by the catalog), and the org-signup ledger purge (02:30 JST —
 *   idempotent by row timestamps);
 * - the nightly match recompute at 03:00 JST = 18:00 UTC, a time that no
 *   other daily row holds: every owner with chunks through the precompute
 *   engine (ADR-0072) — idempotent by the whole-table replace. A pure
 *   repair floor: freshness is the event-driven lane's job (full-depth
 *   fan-out), so this cadence is independent of any experience requirement;
 * - the pair-walk safety nets, offset so no two start together: assess
 *   (04:00 JST — the chain from the scan is the main path), the job-fit walk
 *   (04:30 JST, chaining the brief-revision walk on completion), and the
 *   brief-revision safety net (06:00 JST);
 * - the nightly occupation tidy (05:00 JST = 20:00 UTC — the
 *   third LLM cron, maintenance class): the words people typed as occupations are
 *   tidied, translated and re-embedded in batches of 20, at most 400 a
 *   night — idempotent by the tidied mark (a marked row is never picked
 *   again; `?max=9` folds the all-failed night's retries into 06:19 JST);
 * - the unreferenced-occupation sweep (05:30 JST = 20:30 UTC —
 *   maintenance class): user-added occupation rows nothing references past the
 *   24-hour grace are deleted — idempotent by the predicate;
 * - the delegated-execution run at 07:30 JST = 22:30 UTC — ADR-0198's
 *   morning floor as the stage's own anchor: the notifications of this walk's
 *   moves are born here, so the schedule brings them to people in the morning;
 * - the count of queue jobs that used up their attempts at 09:00 JST =
 *   00:00 UTC (ADR-0198 rhythm class — a person reads it at the start of the
 *   workday): each task's count goes to the host, every morning until the
 *   jobs are removed — idempotent, it only reads.
 *
 * These are the core rows: the same under every edition, and the only rows a
 * community worker runs. The rows a loaded EE module schedules are not in this
 * string — its task bundle adds them when the worker starts
 * ({@link buildWorkerCrontab}); the billing engine's recurring rows and the
 * weekly market-benchmark scan arrive that way.
 */
export const WORKER_CRONTAB = `*/${MESSAGE_DIGEST_CRON_MINUTES} * * * * ${MESSAGE_DIGEST_TASK}
*/${INTERVIEW_RESULT_CRON_MINUTES} * * * * ${INTERVIEW_RESULT_TASK}
*/${INTERVIEW_REMINDER_CRON_MINUTES} * * * * ${INTERVIEW_REMINDER_TASK}
*/${INTERVIEW_SLOT_NUDGE_CRON_MINUTES} * * * * ${INTERVIEW_SLOT_NUDGE_TASK}
*/${INTERVIEW_SLOT_SWEEP_CRON_MINUTES} * * * * ${INTERVIEW_SLOT_SWEEP_TASK}
*/${CONVERSION_NUDGE_CRON_MINUTES} * * * * ${CONVERSION_NUDGE_TASK}
*/${EVALUATION_REMINDER_CRON_MINUTES} * * * * ${EVALUATION_REMINDER_TASK}
*/${INTERVIEW_DEBRIEF_REMINDER_CRON_MINUTES} * * * * ${INTERVIEW_DEBRIEF_REMINDER_TASK}
${SHARING_END_SWEEP_CRON}
${PUBLICATION_EXPIRY_SWEEP_CRON}
${PUBLICATION_DELIVER_CRON}
${RECHECK_REVOCATION_CRON}
${PARTITION_MAINTENANCE_CRON}
${MATCH_CARD_SWEEP_CRON}
${OCCUPATION_NORMALIZE_CRON}
${OCCUPATION_SWEEP_CRON}
${ORG_SIGNUP_PURGE_CRON}
${PHONE_VERIFICATION_PURGE_CRON}
${OAUTH_TOKEN_PURGE_CRON}
${STORED_FILE_SWEEP_CRON}
${CANDIDATE_AGENT_SCAN_CRON}
${CANDIDATE_AGENT_ASSESS_CRON}
${CANDIDATE_AGENT_EXECUTE_CRON}
${JOB_FIT_SCAN_CRON}
${BRIEF_REVISION_SCAN_CRON}
${MATCH_RECOMPUTE_ALL_CRON}
${EXHAUSTED_JOBS_CRON}`;

/** One Sentry Crons monitor configuration; the tables below key it by task name. */
export interface WorkerCronMonitor {
  schedule: { type: "crontab"; value: string };
  checkinMargin: number;
  maxRuntime: number;
  timezone: string;
}

/**
 * The Sentry Crons monitor configuration of the core rows, built from the same source as
 * {@link WORKER_CRONTAB}, so schedules cannot diverge in two places. `worker.ts` sends a check-in on
 * `job:complete` from the composed table ({@link buildWorkerCronMonitors}), allowing Sentry to detect jobs
 * that stop running without emitting an error. Graphile Worker's crontab fires in UTC, so the time zone is
 * fixed to `Etc/UTC`.
 */
export const WORKER_CRON_MONITORS: Record<string, WorkerCronMonitor> = {
  [MESSAGE_DIGEST_TASK]: {
    schedule: { type: "crontab", value: `*/${MESSAGE_DIGEST_CRON_MINUTES} * * * *` },
    checkinMargin: MESSAGE_DIGEST_CRON_MINUTES,
    maxRuntime: MESSAGE_DIGEST_CRON_MINUTES,
    timezone: "Etc/UTC",
  },
  [INTERVIEW_RESULT_TASK]: {
    schedule: { type: "crontab", value: `*/${INTERVIEW_RESULT_CRON_MINUTES} * * * *` },
    checkinMargin: INTERVIEW_RESULT_CRON_MINUTES,
    maxRuntime: INTERVIEW_RESULT_CRON_MINUTES,
    timezone: "Etc/UTC",
  },
  [INTERVIEW_REMINDER_TASK]: {
    schedule: { type: "crontab", value: `*/${INTERVIEW_REMINDER_CRON_MINUTES} * * * *` },
    checkinMargin: INTERVIEW_REMINDER_CRON_MINUTES,
    maxRuntime: INTERVIEW_REMINDER_CRON_MINUTES,
    timezone: "Etc/UTC",
  },
  [INTERVIEW_SLOT_NUDGE_TASK]: {
    schedule: { type: "crontab", value: `*/${INTERVIEW_SLOT_NUDGE_CRON_MINUTES} * * * *` },
    checkinMargin: INTERVIEW_SLOT_NUDGE_CRON_MINUTES,
    maxRuntime: INTERVIEW_SLOT_NUDGE_CRON_MINUTES,
    timezone: "Etc/UTC",
  },
  [INTERVIEW_SLOT_SWEEP_TASK]: {
    schedule: { type: "crontab", value: `*/${INTERVIEW_SLOT_SWEEP_CRON_MINUTES} * * * *` },
    checkinMargin: INTERVIEW_SLOT_SWEEP_CRON_MINUTES,
    maxRuntime: INTERVIEW_SLOT_SWEEP_CRON_MINUTES,
    timezone: "Etc/UTC",
  },
  [CONVERSION_NUDGE_TASK]: {
    schedule: { type: "crontab", value: `*/${CONVERSION_NUDGE_CRON_MINUTES} * * * *` },
    checkinMargin: CONVERSION_NUDGE_CRON_MINUTES,
    maxRuntime: CONVERSION_NUDGE_CRON_MINUTES,
    timezone: "Etc/UTC",
  },
  [EVALUATION_REMINDER_TASK]: {
    schedule: { type: "crontab", value: `*/${EVALUATION_REMINDER_CRON_MINUTES} * * * *` },
    checkinMargin: EVALUATION_REMINDER_CRON_MINUTES,
    maxRuntime: EVALUATION_REMINDER_CRON_MINUTES,
    timezone: "Etc/UTC",
  },
  [INTERVIEW_DEBRIEF_REMINDER_TASK]: {
    schedule: { type: "crontab", value: `*/${INTERVIEW_DEBRIEF_REMINDER_CRON_MINUTES} * * * *` },
    checkinMargin: INTERVIEW_DEBRIEF_REMINDER_CRON_MINUTES,
    maxRuntime: INTERVIEW_DEBRIEF_REMINDER_CRON_MINUTES,
    timezone: "Etc/UTC",
  },
  [RECHECK_REVOCATION_TASK]: {
    schedule: { type: "crontab", value: RECHECK_REVOCATION_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 30,
    timezone: "Etc/UTC",
  },
  [PARTITION_MAINTENANCE_TASK]: {
    schedule: { type: "crontab", value: PARTITION_MAINTENANCE_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 30,
    timezone: "Etc/UTC",
  },
  [MATCH_CARD_SWEEP_TASK]: {
    schedule: { type: "crontab", value: MATCH_CARD_SWEEP_SCHEDULE },
    checkinMargin: 60,
    // One UPDATE over the open rows past the window — the partition
    // maintenance's single-statement posture.
    maxRuntime: 30,
    timezone: "Etc/UTC",
  },
  // The nightly occupation tidy: at most 20 model calls of ≤16 s
  // each plus one embedding call — about 6 minutes at the run ceiling, so
  // the maintenance runtime holds. The body throws only on the night nothing
  // was marked, so an `error` check-in means "the provider failed every
  // batch", never "some words waited for tomorrow".
  [OCCUPATION_NORMALIZE_TASK]: {
    schedule: { type: "crontab", value: OCCUPATION_NORMALIZE_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 30,
    timezone: "Etc/UTC",
  },
  // The unreferenced-occupation sweep: one transaction over the
  // handful of user-added rows nothing references — the match-card sweep's
  // single-statement posture.
  [OCCUPATION_SWEEP_TASK]: {
    schedule: { type: "crontab", value: OCCUPATION_SWEEP_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 30,
    timezone: "Etc/UTC",
  },
  [ORG_SIGNUP_PURGE_TASK]: {
    schedule: { type: "crontab", value: ORG_SIGNUP_PURGE_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 30,
    timezone: "Etc/UTC",
  },
  [OAUTH_TOKEN_PURGE_TASK]: {
    schedule: { type: "crontab", value: OAUTH_TOKEN_PURGE_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 30,
    timezone: "Etc/UTC",
  },
  // One listing, a few reads and one delete per leftover file.
  [STORED_FILE_SWEEP_TASK]: {
    schedule: { type: "crontab", value: STORED_FILE_SWEEP_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 30,
    timezone: "Etc/UTC",
  },
  [PUBLICATION_EXPIRY_SWEEP_TASK]: {
    schedule: { type: "crontab", value: `*/${PUBLICATION_EXPIRY_SWEEP_CRON_MINUTES} * * * *` },
    checkinMargin: PUBLICATION_EXPIRY_SWEEP_CRON_MINUTES,
    maxRuntime: PUBLICATION_EXPIRY_SWEEP_CRON_MINUTES,
    timezone: "Etc/UTC",
  },
  // One fire stops taking work after four minutes; the cadence is the bound.
  [PUBLICATION_DELIVER_TASK]: {
    schedule: { type: "crontab", value: `*/${PUBLICATION_DELIVER_CRON_MINUTES} * * * *` },
    checkinMargin: PUBLICATION_DELIVER_CRON_MINUTES,
    maxRuntime: PUBLICATION_DELIVER_CRON_MINUTES,
    timezone: "Etc/UTC",
  },
  [SHARING_END_SWEEP_TASK]: {
    schedule: { type: "crontab", value: SHARING_END_SWEEP_SCHEDULE },
    checkinMargin: 60,
    // One run opens a transaction PER PAIR over a bounded set
    // (SHARING_END_SWEEP_MAX_PAIRS), unlike the daily purges' single
    // statement — the ceiling is what makes a runtime bound honest at all,
    // and this one leaves room for a full ceiling of pairs.
    maxRuntime: 55,
    timezone: "Etc/UTC",
  },
  [PHONE_VERIFICATION_PURGE_TASK]: {
    schedule: { type: "crontab", value: PHONE_VERIFICATION_PURGE_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 30,
    timezone: "Etc/UTC",
  },
  [CANDIDATE_AGENT_SCAN_TASK]: {
    schedule: { type: "crontab", value: CANDIDATE_AGENT_SCAN_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 30,
    timezone: "Etc/UTC",
  },
  // The safety-net row; the main path is the chain the scan shell enqueues, so
  // a check-in usually arrives hours before this schedule's window (the "ok"
  // is early, "stopped" still reads as missed). Longer maxRuntime than its
  // siblings: the run is bounded by the per-person stride times the number of
  // running people rather than by wall clock.
  [CANDIDATE_AGENT_ASSESS_TASK]: {
    schedule: { type: "crontab", value: CANDIDATE_AGENT_ASSESS_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 60,
    timezone: "Etc/UTC",
  },
  // The morning-floor anchor (07:30 JST) of the delegated execution arm. No LLM
  // in this task — the runtime is DB-bound and structurally capped by
  // MAX_MOVES_PER_RUN.
  [CANDIDATE_AGENT_EXECUTE_TASK]: {
    schedule: { type: "crontab", value: CANDIDATE_AGENT_EXECUTE_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 60,
    timezone: "Etc/UTC",
  },
  // The employer-side criteria derivation + fit judgment walk, offset from
  // the assess safety net so the two walks never start together. Same long
  // maxRuntime rationale as the assessment: the run is bounded by the
  // per-organization pair windows, not by wall clock.
  [JOB_FIT_SCAN_TASK]: {
    schedule: { type: "crontab", value: JOB_FIT_SCAN_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 60,
    timezone: "Etc/UTC",
  },
  // The brief-revision proposal walk's safety net (the main path is the chain
  // the fit shell enqueues) — the second LLM cron, an order of magnitude
  // smaller spend (≤20 attempts).
  [BRIEF_REVISION_SCAN_TASK]: {
    schedule: { type: "crontab", value: BRIEF_REVISION_SCAN_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 60,
    timezone: "Etc/UTC",
  },
  // The heaviest DB-bound cron: owners × (chunks × retrievers) retrieves, no
  // LLM, one owner at a time. Per-owner failures are counted, never thrown,
  // so a green check-in means "the walk ran".
  // A repair floor (ADR-0198), not an experience requirement — the check-in
  // guards "the repair happened", never a freshness promise.
  [MATCH_RECOMPUTE_ALL_TASK]: {
    schedule: { type: "crontab", value: MATCH_RECOMPUTE_ALL_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 120,
    timezone: "Etc/UTC",
  },
  // One grouped read of the queue — the daily purges' single-statement posture.
  [EXHAUSTED_JOBS_TASK]: {
    schedule: { type: "crontab", value: EXHAUSTED_JOBS_SCHEDULE },
    checkinMargin: 60,
    maxRuntime: 30,
    timezone: "Etc/UTC",
  },
};

/**
 * What a host puts around every job: it is handed the job and `run`, which runs
 * that job's task, and returns what `run` returned. The runner calls it once
 * per attempt, with the job object Graphile Worker made for that attempt — the
 * same object its `job:error` and `job:complete` events carry, so a host can
 * tie what it set up here to what it reports there.
 */
export type AroundJob = (job: Job, run: () => ReturnType<Task>) => ReturnType<Task>;

/** The host process's wiring for the worker: the task bodies' seams, and what goes around every job. */
export interface WorkerDeps extends TaskListDeps {
  /** Put around every task of the composed list ({@link aroundEveryJob}). */
  aroundJob?: AroundJob;
}

/**
 * `tasks` with `aroundJob` around each one, under the same names in the same
 * order. It walks the list it is given and names no task, so a task added to
 * the core list or by a module's bundle is covered without an edit here.
 */
export function aroundEveryJob(tasks: TaskList, aroundJob: AroundJob): TaskList {
  return Object.fromEntries(
    Object.entries(tasks).flatMap(([name, task]): Array<[string, Task]> => {
      if (task === undefined) return [];
      return [[name, (payload, helpers) => aroundJob(helpers.job, () => task(payload, helpers))]];
    }),
  );
}

/**
 * `task`, with what it throws or rejects with passed through `foldQueryError`
 * on the way out: Graphile Worker writes a failed attempt's `message` to the
 * queue row's `last_error` and its message and stack to stdout, and a failed
 * statement's message carries the statement's parameters (ADR-0247). The
 * task's own code still reads the error as it was thrown; only what leaves
 * the task is folded. A task that returns without a promise is handed back
 * as it returned.
 */
function foldingFailures(task: Task): Task {
  return (payload, helpers) => {
    let result: ReturnType<Task>;
    try {
      result = task(payload, helpers);
    } catch (error) {
      throw foldQueryError(error);
    }
    if (!(result instanceof Promise)) return result;
    return result.catch((error: unknown) => {
      throw foldQueryError(error);
    });
  };
}

/**
 * The task list the worker runs: the core list, then the tasks the loaded EE
 * module's bundle added, in the order it registered them. Every one of them
 * folds a failed statement's parameters out of what it throws
 * ({@link foldingFailures}), whatever the host passed, and sits inside the
 * host's `aroundJob` when it passed one — the fold inside it, so the error the
 * host reports from `job:error` is the folded one. Nothing names a task here,
 * so a task added to the core list or by a module's bundle is covered without
 * an edit.
 *
 * The bundle is read here and not in `buildTaskList`: `taskList` is built when
 * `./tasks` is imported, the worker and the HTTP server both import this
 * package before they boot the edition, and a bundle read before that boot is
 * a hard error. `taskList` and `buildTaskList` therefore stay the core list
 * under every edition, and nothing is put around their tasks: what goes
 * around a job belongs to the list the worker runs, and to the host that
 * calls `runWorker`.
 */
function buildWorkerTaskList(deps: WorkerDeps, added: readonly EditionWorkerTask[]): TaskList {
  const { aroundJob, onEmailSendFailure, onExhaustedJobs } = deps;
  const core =
    onEmailSendFailure === undefined && onExhaustedJobs === undefined
      ? taskList
      : buildTaskList({ onEmailSendFailure, onExhaustedJobs });
  const composed: TaskList = {
    ...core,
    ...Object.fromEntries(added.map(({ name, task }): [string, Task] => [name, task])),
  };
  const folded = Object.fromEntries(
    Object.entries(composed).flatMap(
      ([name, task]): Array<[string, Task]> =>
        task === undefined ? [] : [[name, foldingFailures(task)]],
    ),
  );
  return aroundJob === undefined ? folded : aroundEveryJob(folded, aroundJob);
}

/**
 * The Sentry monitor slug of a recurring task: slugs allow only
 * `[a-zA-Z0-9_-]`, and task names carry a ":".
 */
export function workerCronMonitorSlug(taskName: string): string {
  return taskName.replaceAll(":", "-");
}

function isScheduled(task: EditionWorkerTask): task is ScheduledEditionWorkerTask {
  return task.cron !== undefined;
}

interface WorkerSchedule {
  readonly crontab: string;
  readonly monitors: Record<string, WorkerCronMonitor>;
}

/**
 * The schedule the worker runs: the core rows and their monitors, then one
 * row and one monitor per bundle task that declares `cron`, in registration
 * order. With no such task this is the core pair itself — the same string and
 * the same object. A bundle row is the module's whole crontab line; its
 * monitor's schedule is that line's five time fields, so the two cannot
 * disagree, and it fires in UTC like every row.
 *
 * Two things only the composed schedule shows are refused here, with the
 * bundle's own sentence. Two scheduled tasks whose names give one monitor slug
 * would check in to one monitor. And the composed crontab is read whole by
 * Graphile Worker's `parseCrontab`, the call `run()` makes when it starts:
 * reading the bundle's rows one at a time cannot see an `?id=` that repeats
 * another row's identifier.
 */
function composeWorkerSchedule(added: readonly EditionWorkerTask[]): WorkerSchedule {
  const scheduled = added.filter(isScheduled);
  if (scheduled.length === 0) return { crontab: WORKER_CRONTAB, monitors: WORKER_CRON_MONITORS };
  const slugOwners = new Map(
    Object.keys(WORKER_CRON_MONITORS).map((name) => [workerCronMonitorSlug(name), name]),
  );
  for (const { name } of scheduled) {
    const slug = workerCronMonitorSlug(name);
    const owner = slugOwners.get(slug);
    if (owner !== undefined) {
      refuseWorkerTaskBundle(
        `schedules "${name}", whose monitor slug "${slug}" is also the slug of "${owner}" — ` +
          "two scheduled tasks would check in to one monitor.",
      );
    }
    slugOwners.set(slug, name);
  }
  const crontab = [WORKER_CRONTAB, ...scheduled.map(({ cron }) => cron.trim())].join("\n");
  try {
    parseCrontab(crontab);
  } catch (error) {
    refuseWorkerTaskBundle(
      "schedules rows Graphile Worker does not accept beside the core crontab: " +
        `${thrownReason(error)}.`,
    );
  }
  return {
    crontab,
    // `fromEntries` defines own properties whatever the name is.
    monitors: Object.fromEntries([
      ...Object.entries(WORKER_CRON_MONITORS),
      ...scheduled.map(({ name, cron, monitor }): [string, WorkerCronMonitor] => [
        name,
        {
          schedule: { type: "crontab", value: cron.trim().split(/\s+/).slice(0, 5).join(" ") },
          checkinMargin: monitor.checkinMargin,
          maxRuntime: monitor.maxRuntime,
          timezone: "Etc/UTC",
        },
      ]),
    ]),
  };
}

/**
 * The crontab the worker runs under the decided edition: {@link WORKER_CRONTAB},
 * then the rows the loaded EE module's task bundle scheduled. Hard-errors
 * before `loadEdition()` completed.
 */
export function buildWorkerCrontab(): string {
  return composeWorkerSchedule(editionWorkerTasks()).crontab;
}

/**
 * The monitor of every row in {@link buildWorkerCrontab}, keyed by task name:
 * {@link WORKER_CRON_MONITORS}, then the bundle's. The worker host reads this
 * once after the edition boot and sends its check-ins from it. Hard-errors
 * before `loadEdition()` completed.
 */
export function buildWorkerCronMonitors(): Record<string, WorkerCronMonitor> {
  return composeWorkerSchedule(editionWorkerTasks()).monitors;
}

/**
 * Resolve the edition before reading its jobs and schedule. Let the host handle signals
 * because Graphile's handlers resend the signal before the host can finish cleanup.
 */
export function workerRunnerOptions(
  connectionString: string,
  env: Record<string, string | undefined>,
  deps: WorkerDeps = {},
): RunnerOptions {
  const added = editionWorkerTasks();
  return {
    connectionString,
    taskList: buildWorkerTaskList(deps, added),
    crontab: composeWorkerSchedule(added).crontab,
    concurrency: resolveWorkerConcurrency(env),
    noHandleSignals: true,
  };
}

/**
 * Start a Graphile Worker against `DATABASE_URL` with matchwire's task list
 * and recurring schedule ({@link workerRunnerOptions}). Throws if `DATABASE_URL`
 * is unset or `MW_WORKER_CONCURRENCY` is invalid. `deps` carries the host
 * process's cross-package wiring: the email permanent-failure observer, the
 * observer of the daily count of jobs that used up their attempts, and what
 * the host puts around every job ({@link AroundJob}).
 */
export async function runWorker(deps: WorkerDeps = {}): Promise<Runner> {
  return run(workerRunnerOptions(requireDatabaseUrl(), process.env, deps));
}
