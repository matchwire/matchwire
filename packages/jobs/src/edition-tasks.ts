import { getExtensionBundle, workerTaskBundleSlot } from "@matchwire/edition";
import { parseCrontab, type Task } from "graphile-worker";
import { taskList } from "./tasks";

/** A bundle task that runs only when a job is enqueued for it. */
export interface EnqueuedEditionWorkerTask {
  readonly name: string;
  readonly task: Task;
  readonly cron?: undefined;
  readonly monitor?: undefined;
}

/** A bundle task the worker also fires on a schedule, with its check-in monitor. */
export interface ScheduledEditionWorkerTask {
  readonly name: string;
  readonly task: Task;
  /** One whole crontab line: five time fields, the task's name, any options. */
  readonly cron: string;
  /** Both in minutes. */
  readonly monitor: { readonly checkinMargin: number; readonly maxRuntime: number };
}

/** One worker task from an EE module's bundle, as this package reads it. */
export type EditionWorkerTask = EnqueuedEditionWorkerTask | ScheduledEditionWorkerTask;

/**
 * Every task name the core list defines, the ones `buildTaskList` wires from
 * host deps included: a bundle may not take any of them. The core list is a
 * module constant, so the set is built once.
 */
const CORE_TASK_NAMES: ReadonlySet<string> = new Set(Object.keys(taskList));

/**
 * The longest task identifier the queue stores (graphile-worker's own check on
 * its task table). Counted here in UTF-16 units, which is never fewer than the
 * queue's own count, so no name the queue's length check refuses passes.
 */
const TASK_NAME_MAX_LENGTH = 128;

/**
 * Refuse the worker task bundle with a sentence that names the slot. Shared
 * with `./runner`, which holds the checks that need the core schedule.
 */
export function refuseWorkerTaskBundle(detail: string): never {
  throw new Error(
    `Worker task slot "${workerTaskBundleSlot.id}" ${detail} The bundle is refused whole: fix ` +
      "the EE module's registration.",
  );
}

/**
 * Check the whole bundle before any of it is used: an entry that is not a
 * named task, a name longer than the queue's limit, a name the bundle carries
 * twice, or a name the core list already defines. These four and nothing else:
 * the name's characters are not looked at. Composing without this would let a
 * module's task silently replace the core task of the same name (the later key
 * wins); Graphile Worker takes the list as given, so an entry whose task is
 * not a function is a job that fails every time it is picked up; and a name
 * past the queue's length limit makes every fetch fail, the core tasks'
 * included — each a worker that started and does not run what was registered.
 */
function assertTaskEntries(bundle: readonly unknown[]): void {
  const seen = new Set<string>();
  // `entries()` visits holes too; `forEach` would skip a sparse slot unchecked.
  for (const [index, item] of bundle.entries()) {
    const entry =
      typeof item === "object" && item !== null && !Array.isArray(item)
        ? (item as { name?: unknown; task?: unknown })
        : {};
    const name = entry.name;
    if (typeof name !== "string" || name === "") {
      refuseWorkerTaskBundle(
        `carries a malformed entry (item ${index}) — each entry is an object with a non-empty ` +
          "string name.",
      );
    }
    if (name.length > TASK_NAME_MAX_LENGTH) {
      refuseWorkerTaskBundle(
        `carries a name of ${name.length} characters (item ${index}) — the queue stores a task ` +
          `name of at most ${TASK_NAME_MAX_LENGTH}.`,
      );
    }
    if (typeof entry.task !== "function") {
      refuseWorkerTaskBundle(
        `carries "${name}" (item ${index}) without a task function — \`task\` is a Graphile ` +
          "Worker task.",
      );
    }
    if (CORE_TASK_NAMES.has(name)) {
      refuseWorkerTaskBundle(
        `registers "${name}" (item ${index}), a name the core task list already defines — a ` +
          "task name belongs to exactly one task.",
      );
    }
    if (seen.has(name)) {
      refuseWorkerTaskBundle(
        `registers "${name}" twice (item ${index}) — a task name belongs to exactly one task.`,
      );
    }
    seen.add(name);
  }
}

/** The reason a thrown value carries, without a trailing period. */
export function thrownReason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\.$/, "");
}

type CrontabRowOptions = ReturnType<typeof parseCrontab>[number]["options"];

/** The range of `smallint`, the type the queue stores a priority and an attempt budget in. */
const SMALLINT_MIN = -32768;
const SMALLINT_MAX = 32767;
/** The queue's own length checks on a queue name and on a job key. */
const QUEUE_NAME_MAX_LENGTH = 128;
const JOB_KEY_MAX_LENGTH = 512;

/**
 * Which of a row's options is outside the range or the length the queue
 * stores, or `undefined` — these four limits and nothing else about the
 * values. The parser reads each option's spelling, not its range, and the
 * value first meets the database when the row fires — in one statement with
 * every other row due that minute, so one value out of range loses the minute
 * for all of them, the core rows included, each time it comes round.
 */
function rowOptionsProblem(options: CrontabRowOptions): string | undefined {
  const { priority, maxAttempts, queueName, jobKey } = options;
  if (priority !== undefined && (priority < SMALLINT_MIN || priority > SMALLINT_MAX)) {
    return `\`?priority=\` is from ${SMALLINT_MIN} to ${SMALLINT_MAX}, the range the queue stores`;
  }
  if (maxAttempts !== undefined && (maxAttempts < 1 || maxAttempts > SMALLINT_MAX)) {
    return `\`?max=\` is from 1 to ${SMALLINT_MAX}, the range the queue stores`;
  }
  if (queueName !== undefined && queueName.length > QUEUE_NAME_MAX_LENGTH) {
    return (
      `\`?queue=\` is at most ${QUEUE_NAME_MAX_LENGTH} characters, the longest queue name the ` +
      "queue stores"
    );
  }
  if (jobKey !== undefined && (jobKey.length === 0 || jobKey.length > JOB_KEY_MAX_LENGTH)) {
    return `\`?jobKey=\` is from 1 to ${JOB_KEY_MAX_LENGTH} characters, the job keys the queue stores`;
  }
  return undefined;
}

/**
 * What is wrong with a `cron` line, or `undefined`. The line's grammar is not
 * judged here: Graphile Worker's own `parseCrontab` reads it — the reader
 * `run()` uses — and this asks that it found exactly one row, that the row
 * schedules the entry's own task, and that the row's options are within the
 * queue's ranges and lengths ({@link rowOptionsProblem}).
 */
function cronProblem(name: string, cron: string): string | undefined {
  // The parser reads a multi-line string as several rows and skips blank and
  // comment lines, so "exactly one row" alone would let a comment ride along.
  if (cron.trim().includes("\n")) return "`cron` is one crontab line, and this one spans several";
  let rows: ReturnType<typeof parseCrontab>;
  try {
    rows = parseCrontab(cron);
  } catch (error) {
    return (
      "`cron` is a crontab line Graphile Worker reads, and its parser answered: " +
      thrownReason(error)
    );
  }
  const row = rows[0];
  if (row === undefined) return "`cron` is one crontab line, and this one is empty or a comment";
  if (row.task !== name) {
    return `\`cron\` schedules the entry's own task, and this line schedules "${row.task}"`;
  }
  return rowOptionsProblem(row.options);
}

/**
 * What a scheduled task's name may be made of: the characters a monitor slug
 * carries, and the ":" the slug replaces. The crontab grammar is wider — it
 * also reads a "/" in a task name — so a line the parser accepts can still
 * name a task no monitor could be opened for.
 */
const SCHEDULED_TASK_NAME = /^[A-Za-z0-9_:-]+$/;

function monitorProblem(monitor: unknown): string | undefined {
  if (typeof monitor !== "object" || monitor === null || Array.isArray(monitor)) {
    return "`monitor` is an object of `checkinMargin` and `maxRuntime`";
  }
  for (const field of ["checkinMargin", "maxRuntime"] as const) {
    const minutes = (monitor as Record<string, unknown>)[field];
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes <= 0) {
      return `\`monitor.${field}\` is a positive whole number of minutes`;
    }
  }
  return undefined;
}

/**
 * What is wrong with an entry's schedule, or `undefined`. A scheduled entry
 * declares `cron` and `monitor` together — a row with no monitor is a
 * recurring task nobody is told has stopped, and a monitor with no row waits
 * for check-ins that never come — and both have to be what the composition in
 * `./runner` puts into the crontab and the monitor table as they are.
 */
function scheduleProblem(name: string, cron: unknown, monitor: unknown): string | undefined {
  if (cron === undefined) return "`monitor` comes with `cron`, and this entry declares no `cron`";
  if (monitor === undefined) {
    return "`cron` comes with `monitor`, and this entry declares no `monitor`";
  }
  if (typeof cron !== "string") return "`cron` is a string";
  const line = cronProblem(name, cron);
  if (line !== undefined) return line;
  if (!SCHEDULED_TASK_NAME.test(name)) {
    return (
      "a scheduled task's name is made of letters, digits, `_`, `:` and `-`, which is all " +
      "its monitor's slug can carry"
    );
  }
  return monitorProblem(monitor);
}

/** Run after {@link assertTaskEntries}: every entry is an object with a usable name. */
function assertSchedules(bundle: readonly unknown[]): void {
  for (const [index, item] of bundle.entries()) {
    const { name, cron, monitor } = item as { name: string; cron?: unknown; monitor?: unknown };
    if (cron === undefined && monitor === undefined) continue;
    const problem = scheduleProblem(name, cron, monitor);
    if (problem !== undefined) {
      refuseWorkerTaskBundle(
        `declares a schedule that fails a check (item ${index}, "${name}"): ${problem}.`,
      );
    }
  }
}

/**
 * The worker tasks a loaded EE module added, in the order it registered them —
 * the empty list in community and under a module that adds none, so the caller
 * carries no edition branch. The slot types `task` as `unknown`
 * (`@matchwire/edition` cannot depend on `graphile-worker`); here it is read
 * back as what the module wrote it as, a Graphile Worker `Task`. An entry is
 * read as scheduled when it declares `cron`, and a scheduled entry declares
 * `monitor` too.
 *
 * The bundle is the module's own array, never copied, and it is checked whole
 * on every read ({@link assertTaskEntries}, {@link assertSchedules}); a bundle
 * that fails throws before anything is returned. The two checks that need the
 * core schedule — monitor slugs and the composed crontab — run in `./runner`,
 * on the same path. The worker reads the bundle twice while it starts (the
 * host's monitors, then the runner's options); what is checked holds for both
 * as long as the bundle reads the same each time — plain data, not an array
 * that grows or a getter that changes its answer between the two. Hard-errors before `loadEdition()` completed, like
 * every other edition read — which is why the worker calls this when it starts
 * the runner, not when this package is imported.
 */
export function editionWorkerTasks(): readonly EditionWorkerTask[] {
  const bundle: readonly unknown[] = getExtensionBundle(workerTaskBundleSlot);
  assertTaskEntries(bundle);
  assertSchedules(bundle);
  return bundle as readonly EditionWorkerTask[];
}
