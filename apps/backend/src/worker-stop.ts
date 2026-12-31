import { closeDb } from "@matchwire/db";
import { shutdownObservability } from "@matchwire/observability";
import type { Runner, WorkerPool } from "graphile-worker";

/**
 * How the worker process stops (ADR-0048, ADR-0020). The process takes its
 * own stop signals: Graphile Worker's handlers are off (`noHandleSignals`,
 * `@matchwire/jobs`'s runner options), because after stopping the runner they
 * send the same signal to the process again and nothing is left to catch it —
 * the process died before a statement after the runner's promise could run.
 *
 * What runs once the runner has stopped: the buffered spans' flush, then the
 * process's own database pool. That pool keeps the event loop alive until its
 * idle connections time out, so the process ends on its own the moment it is
 * closed.
 */

/** The part of Graphile Worker's `Runner` the stop uses. */
export type StoppingRunner = Pick<Runner, "stop" | "promise" | "events">;

/**
 * The signals the worker stops on: the ones Graphile Worker's own handlers
 * took. Railway's stop sends SIGTERM; Ctrl-C in `just dev` sends SIGINT.
 */
export const WORKER_STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP", "SIGUSR2", "SIGABRT"] as const;

/**
 * How long the graceful stop may wait for the running jobs before it fails
 * them — Graphile Worker's own window, the same length as its
 * `gracefulShutdownAbortTimeout`. Railway's stop sends SIGTERM once and kills
 * the process after the service's `drainingSeconds` (`railway/worker.json`),
 * which leaves room for this wait, the pool's forced shutdown and the flush.
 * One Ctrl-C under `just dev` reaches the worker twice in the same
 * millisecond, from the terminal and relayed by `tsx watch`: every signal
 * after the first is that same stop.
 */
export const STOP_FORCE_AFTER_MS = 5_000;

/** What the stop has done so far. */
export interface WorkerStop {
  /** The wait ran out and forced the stop: the running jobs were failed. */
  forced: boolean;
}

/**
 * Stop `runner` on the process's stop signals. The first asks for a graceful
 * stop: the runner takes no new job and waits for the running ones. If the
 * runner has not stopped {@link STOP_FORCE_AFTER_MS} later, the stop is
 * forced: the running jobs are failed and their locks released, so the next
 * worker runs them again seconds later instead of after Graphile Worker's
 * four-hour lock expiry. Every signal after the first does nothing.
 *
 * The force is the worker pool's own forced shutdown, the one Graphile
 * Worker's handler calls. `runner.kill()` would be a no-op here: it forces only
 * a pool that is still active, and the graceful stop has already deactivated
 * it. The runner names its pool only in the event its graceful shutdown emits,
 * so the pool is taken from there.
 */
export function stopOnSignals(runner: StoppingRunner): WorkerStop {
  const stop: WorkerStop = { forced: false };
  let pool: WorkerPool | undefined;
  let stopped = false;
  runner.events.once("pool:gracefulShutdown", ({ workerPool }) => {
    pool = workerPool;
  });
  let signalled = false;
  const force = (): void => {
    // No pool: the runner stopped by itself and has nothing left to force.
    if (stopped || pool === undefined) return;
    stop.forced = true;
    Promise.resolve(
      pool.forcefulShutdown(
        `The worker's stop was forced: the job did not finish within ${STOP_FORCE_AFTER_MS / 1000} seconds of the stop signal`,
      ),
    ).catch((error: unknown) => {
      console.error("The worker's forced stop failed", error);
    });
  };
  const onSignal = (): void => {
    if (signalled) return;
    signalled = true;
    // The graceful stop rejects only when the runner has already stopped by
    // itself, and then the end below is already running; it logs its own
    // release failures.
    runner.stop().catch(() => {});
    // Kept referenced, so the wait holds the process even when nothing else
    // does, and cleared once the runner stops, so a stop that finishes in time
    // ends the process without waiting out the timer.
    const timer = setTimeout(force, STOP_FORCE_AFTER_MS);
    const settled = (): void => {
      stopped = true;
      clearTimeout(timer);
    };
    runner.promise.then(settled, settled);
  };
  for (const signal of WORKER_STOP_SIGNALS) process.on(signal, onSignal);
  return stop;
}

/**
 * Wait for `runner` to stop, then flush the buffered spans and close the
 * database pool, in that order — a span of the last job is flushed after that
 * job finished, and nothing queries the pool once the runner has stopped. The
 * flush never rejects and gives up after two seconds; an export it gave up on
 * keeps the event loop for as long as the exporter retries, so only then does
 * this end the process itself, with code 0 because the stop was a normal one.
 * Otherwise the process ends on its own once this returns.
 *
 * After a forced stop the process ends itself after the flush, with code 1:
 * failing a job does not stop its code, which can go on holding a pool client
 * — closing the pool would wait for it — and the event loop.
 */
export async function endWhenStopped(runner: StoppingRunner, stop: WorkerStop): Promise<void> {
  await runner.promise;
  // Read when the runner stopped: the force's timer is cleared at the same
  // moment, so nothing is forced during the flush.
  const { forced } = stop;
  const flush = await shutdownObservability();
  if (forced) process.exit(1);
  await closeDb();
  if (flush === "abandoned") process.exit(0);
}
