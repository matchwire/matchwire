import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/node", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

import * as Sentry from "@sentry/node";
import {
  captureCronMinuteLost,
  captureExhaustedJobs,
  captureJobFetchStall,
  logJobFetchRecovery,
} from "./worker-runner-failures";

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("the worker's binding for runner failures", () => {
  it("a stalled worker is one log line and one Sentry exception carrying the fetch's own error", () => {
    const error = new Error("value too long for type character varying(128)");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    captureJobFetchStall({ workerId: "worker-1a2b", error, failingForMs: 61_400 });
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      "Worker worker-1a2b has failed every job fetch for 61s: Error: value too long for type character varying(128)",
    );
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(error, {
      tags: { worker_failure: "job_fetch" },
      contexts: { worker: { id: "worker-1a2b", failingForMs: 61_400 } },
    });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it("a recovery is a log line only", () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    logJobFetchRecovery({ workerId: "worker-1a2b", failedForMs: 75_600 });
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      "Worker worker-1a2b fetches jobs again after 76s of failures",
    );
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it("a lost minute is one log line and one Sentry message whose text is fixed, the minute and its tasks in the context", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const at = new Date(Date.UTC(2026, 9, 3, 0, 15));
    captureCronMinuteLost({ at, tasks: ["notifications:message_digest", "test-ee-task"] });
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      "The recurring jobs for 2026-10-03T00:15:00.000Z were not added to the queue: notifications:message_digest, test-ee-task",
    );
    expect(Sentry.captureMessage).toHaveBeenCalledExactlyOnceWith(
      "The recurring jobs of one minute were not added to the queue",
      {
        level: "error",
        tags: { worker_failure: "cron_minute" },
        contexts: {
          cron_minute: {
            at: "2026-10-03T00:15:00.000Z",
            tasks: ["notifications:message_digest", "test-ee-task"],
          },
        },
      },
    );
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("a task's exhausted jobs are one Sentry message per task — its name and count in the text, grouped by the task alone", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    captureExhaustedJobs({
      task: "test-ee-task",
      count: 5647,
      oldestCreatedAt: new Date(Date.UTC(2026, 7, 10, 15, 0, 0, 13)),
      lastFailedAt: new Date(Date.UTC(2026, 8, 18, 20, 0, 0, 3)),
    });
    expect(Sentry.captureMessage).toHaveBeenCalledExactlyOnceWith(
      "5647 queue job(s) of test-ee-task used up their attempts",
      {
        level: "error",
        fingerprint: ["exhausted-jobs", "test-ee-task"],
        tags: { worker_failure: "exhausted_jobs", task: "test-ee-task" },
        contexts: {
          exhausted_jobs: {
            task: "test-ee-task",
            count: 5647,
            oldestCreatedAt: "2026-08-10T15:00:00.013Z",
            lastFailedAt: "2026-09-18T20:00:00.003Z",
          },
        },
      },
    );
    // The count's line is the task's own (the worker log); the binding adds none.
    expect(logged).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});
