import { afterEach, describe, expect, it, vi } from "vitest";

const fakeDb = { fake: "db" };
const runnerAddJob = vi.fn();

vi.mock("@matchwire/jobs", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    runWorker: vi.fn(async () => ({
      events: new EventEmitter(),
      promise: Promise.resolve(),
      addJob: runnerAddJob,
      stop: vi.fn(async () => {}),
    })),
    watchRunnerFailures: vi.fn(),
    bootstrapMatchRecompute: vi.fn(async () => ({ enqueued: false })),
    buildWorkerCronMonitors: vi.fn(() => ({})),
    workerCronMonitorSlug: vi.fn(),
  };
});
vi.mock("@matchwire/db", () => ({
  getDb: vi.fn(() => fakeDb),
  waitForCoreMigrations: vi.fn(async () => {}),
  closeDb: vi.fn(async () => {}),
}));
vi.mock("@matchwire/observability", () => ({
  startObservability: vi.fn(),
  shutdownObservability: vi.fn(),
}));
vi.mock("@sentry/node", () => ({
  captureException: vi.fn(),
  captureCheckIn: vi.fn(),
}));
vi.mock("./worker-job-scope", () => ({
  captureJobError: vi.fn(),
  runJobOnItsOwnScope: vi.fn(),
}));
vi.mock("./edition-boot", () => ({ bootEdition: vi.fn(async () => {}) }));
vi.mock("./edition-migrations", () => ({ waitForEditionMigrations: vi.fn(async () => {}) }));

import { closeDb, waitForCoreMigrations } from "@matchwire/db";
import { bootstrapMatchRecompute, runWorker, watchRunnerFailures } from "@matchwire/jobs";
import { shutdownObservability } from "@matchwire/observability";
import { bootEdition } from "./edition-boot";
import { waitForEditionMigrations } from "./edition-migrations";
import { captureEmailSendFailure } from "./email-send-failure";
import { STOP_FORCE_AFTER_MS, WORKER_STOP_SIGNALS } from "./worker-stop";
import { captureJobError, runJobOnItsOwnScope } from "./worker-job-scope";
import {
  captureCronMinuteLost,
  captureExhaustedJobs,
  captureJobFetchStall,
  logJobFetchRecovery,
} from "./worker-runner-failures";

// Each import of the entrypoint adds its stop-signal listeners to this
// process; the ones a test added are removed after it.
const signalListenersBefore = new Map(
  WORKER_STOP_SIGNALS.map((signal) => [signal, new Set(process.listeners(signal))]),
);
afterEach(() => {
  for (const signal of WORKER_STOP_SIGNALS) {
    for (const listener of process.listeners(signal)) {
      if (!signalListenersBefore.get(signal)?.has(listener)) process.off(signal, listener);
    }
  }
});

/** A promise and the function that resolves it. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A runner whose promise the test resolves, as the real one resolves once it has stopped. */
async function importWithHeldRunner() {
  const { EventEmitter } = await import("node:events");
  const stopped = deferred<void>();
  // The pool the runner names in its graceful shutdown's event, as the real
  // one does once `stop()` is called.
  const workerPool = { forcefulShutdown: vi.fn(async () => ({ forceFailedJobs: [] })) };
  const events = new EventEmitter();
  const runner = {
    events,
    promise: stopped.promise,
    addJob: runnerAddJob,
    stop: vi.fn(async () => {
      events.emit("pool:gracefulShutdown", { workerPool });
    }),
  };
  vi.resetModules();
  vi.mocked(runWorker).mockImplementationOnce((async () => runner) as never);
  vi.mocked(shutdownObservability).mockReset().mockResolvedValue("flushed");
  vi.mocked(closeDb).mockClear();
  // The entrypoint's top-level await waits on the held promise, so the import
  // is left running while the test sends its signals.
  const imported = import("./worker");
  await vi.waitFor(() => {
    expect(process.listenerCount("SIGTERM")).toBeGreaterThan(
      signalListenersBefore.get("SIGTERM")?.size ?? 0,
    );
  });
  return { runner, workerPool, imported, resolveStopped: () => stopped.resolve() };
}

/** Let every pending promise callback run. */
const settle = () => new Promise((done) => setImmediate(done));

describe("worker entrypoint", () => {
  it("boots the edition before the runner, threads the mail seam and the per-job scope, then bootstraps the match recompute through the runner's addJob", async () => {
    await import("./worker");
    expect(bootEdition).toHaveBeenCalledOnce();
    expect(runWorker).toHaveBeenCalledExactlyOnceWith({
      onEmailSendFailure: captureEmailSendFailure,
      onExhaustedJobs: captureExhaustedJobs,
      aroundJob: runJobOnItsOwnScope,
    });
    // Order matters: task bodies' edition reads hard-error before boot.
    const bootOrder = vi.mocked(bootEdition).mock.invocationCallOrder[0];
    const runOrder = vi.mocked(runWorker).mock.invocationCallOrder[0];
    expect(bootOrder).toBeDefined();
    expect(runOrder).toBeDefined();
    expect(bootOrder ?? Number.NaN).toBeLessThan(runOrder ?? Number.NaN);
    // The migration gate precedes the runner (MATCHWIRE-WORKER-4F): the
    // runner starts polling the moment it resolves and every task body
    // queries application tables, so a gate seated after it would leave the
    // same "relation does not exist" storm with only the boot surviving.
    expect(waitForCoreMigrations).toHaveBeenCalledOnce();
    expect(vi.mocked(waitForCoreMigrations).mock.calls[0]?.[0]).toBe(fakeDb);
    const coreGateOrder = vi.mocked(waitForCoreMigrations).mock.invocationCallOrder[0];
    expect(coreGateOrder).toBeDefined();
    expect(coreGateOrder ?? Number.NaN).toBeLessThan(runOrder ?? Number.NaN);
    // The edition's own chain is waited for too, after the core gate and still
    // before the runner (MATCHWIRE-WORKER-4C): `pnpm db:migrate` applies it
    // after the core's, so the core gate alone releases the runner while the
    // EE tables an edition-gated crontab body reads may still be missing.
    expect(waitForEditionMigrations).toHaveBeenCalledExactlyOnceWith(fakeDb);
    const editionGateOrder = vi.mocked(waitForEditionMigrations).mock.invocationCallOrder[0];
    expect(editionGateOrder).toBeDefined();
    expect(coreGateOrder ?? Number.NaN).toBeLessThan(editionGateOrder ?? Number.NaN);
    expect(editionGateOrder ?? Number.NaN).toBeLessThan(runOrder ?? Number.NaN);
    // The bootstrap runs AFTER the runner exists (it enqueues through the
    // runner's own addJob — no second pool) and exactly once.
    expect(bootstrapMatchRecompute).toHaveBeenCalledExactlyOnceWith({
      db: fakeDb,
      addJob: runnerAddJob,
    });
    const bootstrapOrder = vi.mocked(bootstrapMatchRecompute).mock.invocationCallOrder[0];
    expect(bootstrapOrder).toBeDefined();
    expect(runOrder ?? Number.NaN).toBeLessThan(bootstrapOrder ?? Number.NaN);
  });

  it("reports every failed attempt through the per-job scope's own report, handed the job and the error as the runner emitted them", async () => {
    await import("./worker");
    const runner = await vi.mocked(runWorker).mock.results[0]?.value;
    // The one listener, and the function itself: the report reads the scope
    // off the job object the runner emitted.
    expect(runner.events.listeners("job:error")).toEqual([captureJobError]);
    const emitted = { job: { id: "7" }, error: new Error("the task failed") };
    runner.events.emit("job:error", emitted);
    expect(captureJobError).toHaveBeenCalledExactlyOnceWith(emitted);
  });

  it("watches the runner it started for the failures Graphile Worker does not report, bound to the Sentry seams", async () => {
    await import("./worker");
    const runner = await vi.mocked(runWorker).mock.results[0]?.value;
    expect(watchRunnerFailures).toHaveBeenCalledExactlyOnceWith(runner.events, {
      onJobFetchStalled: captureJobFetchStall,
      onJobFetchRecovered: logJobFetchRecovery,
      onCronMinuteLost: captureCronMinuteLost,
    });
  });

  it.each(WORKER_STOP_SIGNALS)(
    "stops the runner gracefully on %s, then flushes the spans and only then closes the database pool",
    async (signal) => {
      const { runner, workerPool, imported, resolveStopped } = await importWithHeldRunner();
      process.emit(signal);
      expect(runner.stop).toHaveBeenCalledExactlyOnceWith();
      expect(workerPool.forcefulShutdown).not.toHaveBeenCalled();
      // The running jobs have not finished yet: nothing of the end has run.
      await settle();
      expect(shutdownObservability).not.toHaveBeenCalled();
      expect(closeDb).not.toHaveBeenCalled();

      resolveStopped();
      await imported;
      expect(shutdownObservability).toHaveBeenCalledExactlyOnceWith();
      expect(closeDb).toHaveBeenCalledExactlyOnceWith();
      const flushOrder = vi.mocked(shutdownObservability).mock.invocationCallOrder[0];
      const closeOrder = vi.mocked(closeDb).mock.invocationCallOrder[0];
      expect(flushOrder).toBeDefined();
      expect(flushOrder ?? Number.NaN).toBeLessThan(closeOrder ?? Number.NaN);
    },
  );

  it("closes the pool only once the flush has resolved, not when it started", async () => {
    const { imported, resolveStopped } = await importWithHeldRunner();
    const flushed = deferred<"flushed">();
    vi.mocked(shutdownObservability).mockReset().mockReturnValue(flushed.promise);
    resolveStopped();
    await vi.waitFor(() => {
      expect(shutdownObservability).toHaveBeenCalledOnce();
    });
    await settle();
    expect(closeDb).not.toHaveBeenCalled();
    flushed.resolve("flushed");
    await imported;
    expect(closeDb).toHaveBeenCalledExactlyOnceWith();
  });

  it("treats every signal after the first as the same stop — one Ctrl-C reaches it twice at once", async () => {
    const { runner, workerPool, imported, resolveStopped } = await importWithHeldRunner();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      process.emit("SIGINT");
      process.emit("SIGINT");
      vi.advanceTimersByTime(STOP_FORCE_AFTER_MS - 1);
      process.emit("SIGTERM");
      expect(runner.stop).toHaveBeenCalledExactlyOnceWith();
      expect(workerPool.forcefulShutdown).not.toHaveBeenCalled();
      resolveStopped();
      await imported;
      expect(closeDb).toHaveBeenCalledOnce();
      // The stop finished in time: nothing is forced once the runner has stopped.
      vi.advanceTimersByTime(10 * STOP_FORCE_AFTER_MS);
      expect(workerPool.forcefulShutdown).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forces the stop once, five seconds after the first signal with no other signal, ignores every later one, and ends itself with code 1 after the flush", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const { runner, workerPool, imported, resolveStopped } = await importWithHeldRunner();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      process.emit("SIGTERM");
      vi.advanceTimersByTime(STOP_FORCE_AFTER_MS - 1);
      expect(workerPool.forcefulShutdown).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(runner.stop).toHaveBeenCalledOnce();
      // The pool's own forced shutdown: `runner.kill()` forces only a pool the
      // graceful stop has not already deactivated.
      expect(workerPool.forcefulShutdown).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(`within ${STOP_FORCE_AFTER_MS / 1000} seconds of the stop signal`),
      );
      process.emit("SIGTERM");
      process.emit("SIGINT");
      vi.advanceTimersByTime(10 * STOP_FORCE_AFTER_MS);
      expect(runner.stop).toHaveBeenCalledOnce();
      expect(workerPool.forcefulShutdown).toHaveBeenCalledOnce();
      resolveStopped();
      await imported;
      expect(shutdownObservability).toHaveBeenCalledOnce();
      expect(exit.mock.calls[0]).toEqual([1]);
      // A failed job's code can still hold a pool client: the process ends
      // without waiting on the pool's close, after the flush.
      const flushOrder = vi.mocked(shutdownObservability).mock.invocationCallOrder[0];
      expect(flushOrder ?? Number.NaN).toBeLessThan(exit.mock.invocationCallOrder[0] ?? Number.NaN);
      const closeOrder = vi.mocked(closeDb).mock.invocationCallOrder[0];
      if (closeOrder !== undefined) {
        expect(exit.mock.invocationCallOrder[0] ?? Number.NaN).toBeLessThan(closeOrder);
      }
    } finally {
      vi.useRealTimers();
      exit.mockRestore();
    }
  });

  it("ends normally when a signal arrives after the runner stopped by itself", async () => {
    const { runner, imported, resolveStopped } = await importWithHeldRunner();
    // The real runner refuses a second stop; the end is already on its way.
    runner.stop.mockRejectedValueOnce(new Error("Runner is already stopped"));
    resolveStopped();
    process.emit("SIGTERM");
    await imported;
    await settle();
    expect(runner.stop).toHaveBeenCalledOnce();
    expect(closeDb).toHaveBeenCalledOnce();
  });

  it.each([
    ["abandoned", [[0]]],
    ["flushed", []],
    ["dropped", []],
  ] as const)(
    "ends itself with code 0 only after a flush it gave up on, and closes the pool before it does: shutdown resolving %j leaves process.exit calls %j",
    async (outcome, exits) => {
      // The entrypoint runs once per import, so each outcome gets a fresh
      // module graph; the mocked modules stay the ones declared above.
      vi.resetModules();
      vi.mocked(shutdownObservability).mockReset().mockResolvedValue(outcome);
      vi.mocked(closeDb).mockClear();
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      try {
        await import("./worker");
        expect(shutdownObservability).toHaveBeenCalledExactlyOnceWith();
        expect(closeDb).toHaveBeenCalledExactlyOnceWith();
        expect(exit.mock.calls).toEqual(exits);
        for (const exitOrder of exit.mock.invocationCallOrder) {
          expect(vi.mocked(closeDb).mock.invocationCallOrder[0] ?? Number.NaN).toBeLessThan(
            exitOrder,
          );
        }
      } finally {
        exit.mockRestore();
      }
    },
  );
});
