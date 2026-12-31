import { EventEmitter } from "node:events";
import type { Runner } from "graphile-worker";
import { describe, expect, it, vi } from "vitest";
import { JOB_FETCH_STALL_MS, watchRunnerFailures } from "./runner-failures";

/**
 * The watcher against the events a Graphile Worker runner emits, on a clock the
 * test moves. The payloads carry only the fields the watcher reads; the real
 * runner's are checked in `runner-failures.integration.test.ts`.
 */

function setup(stallMs?: number) {
  const emitter = new EventEmitter();
  let clock = 1_000_000;
  const observers = {
    onJobFetchStalled: vi.fn(),
    onJobFetchRecovered: vi.fn(),
    onCronMinuteLost: vi.fn(),
  };
  watchRunnerFailures(emitter as unknown as Runner["events"], observers, {
    ...(stallMs !== undefined && { stallMs }),
    now: () => clock,
  });
  const worker = (workerId: string) => ({ worker: { workerId } });
  return {
    observers,
    advance: (ms: number) => {
      clock += ms;
    },
    fetchFailed: (workerId: string, error: unknown) =>
      emitter.emit("worker:getJob:error", { ...worker(workerId), error }),
    fetchedJob: (workerId: string) => emitter.emit("job:start", worker(workerId)),
    fetchedNothing: (workerId: string) => emitter.emit("worker:getJob:empty", worker(workerId)),
    stopped: (workerId: string) => emitter.emit("worker:stop", worker(workerId)),
    cronStarting: () => emitter.emit("cron:starting", {}),
    cronSchedule: (timestamp: number, tasks: string[]) =>
      emitter.emit("cron:schedule", {
        timestamp,
        jobsAndIdentifiers: tasks.map((task) => ({ identifier: task, job: { task } })),
      }),
    cronScheduled: (timestamp: number) => emitter.emit("cron:scheduled", { timestamp }),
  };
}

describe("a worker that cannot fetch a job", () => {
  it("the stall window is one minute", () => {
    expect(JOB_FETCH_STALL_MS).toBe(60_000);
  });

  it("a streak shorter than the window reaches no observer, and its end does not either", () => {
    const s = setup();
    s.fetchFailed("w1", new Error("connection terminated"));
    s.advance(JOB_FETCH_STALL_MS - 1);
    s.fetchFailed("w1", new Error("connection terminated"));
    s.fetchedNothing("w1");
    s.advance(JOB_FETCH_STALL_MS);
    s.fetchFailed("w1", new Error("connection terminated"));
    expect(s.observers.onJobFetchStalled).not.toHaveBeenCalled();
    expect(s.observers.onJobFetchRecovered).not.toHaveBeenCalled();
  });

  it("a streak that reaches the window is reported once, with the latest error and its length", () => {
    const s = setup();
    const latest = new Error("value too long");
    s.fetchFailed("w1", new Error("first"));
    s.advance(JOB_FETCH_STALL_MS);
    s.fetchFailed("w1", latest);
    expect(s.observers.onJobFetchStalled).toHaveBeenCalledExactlyOnceWith({
      workerId: "w1",
      error: latest,
      failingForMs: JOB_FETCH_STALL_MS,
    });
    s.advance(JOB_FETCH_STALL_MS);
    s.fetchFailed("w1", latest);
    expect(s.observers.onJobFetchStalled).toHaveBeenCalledOnce();
  });

  it.each([
    ["a job", "fetchedJob"],
    ["an empty queue", "fetchedNothing"],
  ] as const)(
    "a reported streak ends at %s, is reported as over, and a new streak counts from zero",
    (_, ended) => {
      const s = setup();
      s.fetchFailed("w1", new Error("down"));
      s.advance(JOB_FETCH_STALL_MS);
      s.fetchFailed("w1", new Error("down"));
      s.advance(5_000);
      s[ended]("w1");
      expect(s.observers.onJobFetchRecovered).toHaveBeenCalledExactlyOnceWith({
        workerId: "w1",
        failedForMs: JOB_FETCH_STALL_MS + 5_000,
      });
      s[ended]("w1");
      expect(s.observers.onJobFetchRecovered).toHaveBeenCalledOnce();

      s.fetchFailed("w1", new Error("down again"));
      s.advance(JOB_FETCH_STALL_MS - 1);
      s.fetchFailed("w1", new Error("down again"));
      expect(s.observers.onJobFetchStalled).toHaveBeenCalledOnce();
      s.advance(1);
      s.fetchFailed("w1", new Error("down again"));
      expect(s.observers.onJobFetchStalled).toHaveBeenCalledTimes(2);
    },
  );

  it("each worker keeps its own streak", () => {
    const s = setup();
    s.fetchFailed("w1", new Error("w1 down"));
    s.advance(30_000);
    s.fetchFailed("w2", new Error("w2 down"));
    s.fetchedNothing("w2");
    s.advance(30_000);
    s.fetchFailed("w1", new Error("w1 down"));
    expect(s.observers.onJobFetchStalled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ workerId: "w1", failingForMs: 60_000 }),
    );
  });

  it("a stopped worker's streak is dropped without a recovery", () => {
    const s = setup();
    s.fetchFailed("w1", new Error("down"));
    s.advance(JOB_FETCH_STALL_MS);
    s.fetchFailed("w1", new Error("down"));
    s.stopped("w1");
    s.fetchedNothing("w1");
    expect(s.observers.onJobFetchRecovered).not.toHaveBeenCalled();
  });

  it("the window can be given", () => {
    const s = setup(500);
    s.fetchFailed("w1", new Error("down"));
    s.advance(500);
    s.fetchFailed("w1", new Error("down"));
    expect(s.observers.onJobFetchStalled).toHaveBeenCalledOnce();
  });
});

describe("a recurring minute whose jobs never reached the queue", () => {
  const MINUTE = Date.UTC(2026, 9, 3, 0, 15);

  it("a minute scheduled in full reaches no observer, before or after a restart", () => {
    const s = setup();
    s.cronStarting();
    s.cronSchedule(MINUTE, ["a", "b"]);
    s.cronScheduled(MINUTE);
    s.cronStarting();
    expect(s.observers.onCronMinuteLost).not.toHaveBeenCalled();
  });

  it("a minute the restart found unanswered is reported once, with its time and every row's task", () => {
    const s = setup();
    s.cronStarting();
    s.cronSchedule(MINUTE, ["notifications:message_digest", "test-ee-task"]);
    s.cronStarting();
    expect(s.observers.onCronMinuteLost).toHaveBeenCalledExactlyOnceWith({
      at: new Date(MINUTE),
      tasks: ["notifications:message_digest", "test-ee-task"],
    });
    s.cronStarting();
    expect(s.observers.onCronMinuteLost).toHaveBeenCalledOnce();
  });

  it("a minute lost after a scheduled one is reported as itself", () => {
    const s = setup();
    s.cronStarting();
    s.cronSchedule(MINUTE, ["a"]);
    s.cronScheduled(MINUTE);
    s.cronSchedule(MINUTE + 60_000, ["a", "b"]);
    s.cronStarting();
    expect(s.observers.onCronMinuteLost).toHaveBeenCalledExactlyOnceWith({
      at: new Date(MINUTE + 60_000),
      tasks: ["a", "b"],
    });
  });

  it("a restart that itself fails before scheduling anything reports nothing more", () => {
    const s = setup();
    s.cronStarting();
    s.cronSchedule(MINUTE, ["a"]);
    s.cronStarting();
    s.cronStarting();
    expect(s.observers.onCronMinuteLost).toHaveBeenCalledOnce();
  });
});
