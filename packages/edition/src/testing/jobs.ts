/** One call of the fake's `task`: the two arguments the worker handed over. */
export interface OneWorkerTaskCall {
  readonly payload: unknown;
  readonly helpers: unknown;
}

/**
 * The fake's shape, spelled without `graphile-worker`'s types — this package
 * does not depend on it. `@matchwire/jobs` checks from its side that `task`
 * still is a Graphile Worker task: its typecheck assigns it to `Task`, and its
 * integration lane runs it from a real queue.
 */
export interface OneWorkerTask {
  readonly name: "test-ee-task";
  readonly cron: "0 0 * * * test-ee-task";
  readonly monitor: { readonly checkinMargin: 60; readonly maxRuntime: 30 };
  readonly task: (payload: unknown, helpers: unknown) => Promise<void>;
  readonly calls: readonly OneWorkerTaskCall[];
}

/**
 * One worker task to put in a bundle: `[oneWorkerTask()]`. Its name is always
 * `test-ee-task`, scheduled daily at 00:00 UTC with a monitor of 60 minutes'
 * margin and 30 minutes' runtime. `task` records `{ payload, helpers }` in
 * `calls`, in call order, and resolves to nothing. Each call of this function
 * returns a new plain object with its own `calls`, so a test takes the
 * schedule off with a destructuring — `const { cron, monitor, ...enqueuedOnly } =
 * oneWorkerTask()` leaves a task that runs only when a job is enqueued, still
 * recording into the same `calls`.
 */
export function oneWorkerTask(): OneWorkerTask {
  const calls: OneWorkerTaskCall[] = [];
  return {
    name: "test-ee-task",
    cron: "0 0 * * * test-ee-task",
    monitor: { checkinMargin: 60, maxRuntime: 30 },
    task: async (payload, helpers) => {
      calls.push({ payload, helpers });
    },
    calls,
  };
}
