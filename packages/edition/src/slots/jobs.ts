import { declareExtensionSlot, type ExtensionBundleSlot } from "./slot";

/**
 * One worker task an EE module adds to the worker's task list. A task that
 * only runs when something enqueues it declares `name` and `task`; a task the
 * worker also fires on a schedule declares `cron` and `monitor` as well, both
 * or neither.
 */
export interface WorkerTaskContribution {
  /** The task identifier jobs are enqueued under. */
  readonly name: string;
  /**
   * The Graphile Worker task function. `unknown` on purpose: its type is
   * `Task` from `graphile-worker`, which this package does not depend on. The
   * module writes it as a `Task`, and `@matchwire/jobs` reads it back as one
   * when it composes the list.
   */
  readonly task: unknown;
  /**
   * One whole line of Graphile Worker crontab: the five time fields (UTC),
   * this task's `name`, and any options after it (`?priority=10`).
   */
  readonly cron?: string;
  /**
   * The check-in monitor for the scheduled runs, both numbers in minutes: how
   * late a check-in may arrive, and how long one run may take.
   */
  readonly monitor?: { readonly checkinMargin: number; readonly maxRuntime: number };
}

/**
 * The worker tasks a loaded EE module adds. Unregistered or empty (community,
 * or a module that adds none): the worker runs the core tasks on the core
 * schedule only. The reader
 * is in `@matchwire/jobs`, not a function here, for the same dependency reason
 * as the `task` type.
 */
export const workerTaskBundleSlot: ExtensionBundleSlot<WorkerTaskContribution> =
  declareExtensionSlot("worker-tasks");
