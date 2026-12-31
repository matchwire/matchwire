import { afterEach, describe, expect, it, vi } from "vitest";

// The SDK itself, with the two calls this module makes through it observed.
// No client exists in this process, so nothing forks here: what a job's event
// carries off the wire is `worker-job-scope.integration.test.ts`'s to show,
// and this file holds the module to which scope it hands the SDK, and when.
vi.mock("@sentry/node", async (importOriginal) => {
  const original = await importOriginal<typeof import("@sentry/node")>();
  return {
    ...original,
    captureException: vi.fn(),
    withIsolationScope: vi.fn(original.withIsolationScope),
  };
});

import * as Sentry from "@sentry/node";
import { captureJobError, runJobOnItsOwnScope } from "./worker-job-scope";

const withIsolationScope = vi.mocked(
  Sentry.withIsolationScope as (scope: Sentry.Scope, callback: () => unknown) => unknown,
);

/** A job as Graphile Worker hands it to a task and to `job:error`: one object per attempt. */
const oneJob = (id: string) => ({
  id,
  task_identifier: "probe_task",
  attempts: 2,
  max_attempts: 25,
});
const REPORT = {
  tags: { task: "probe_task" },
  contexts: { job: { id: "7", attempts: 2, maxAttempts: 25 } },
};
/** The scope the module handed the SDK on its n-th call. */
const scopeOfCall = (n: number) => withIsolationScope.mock.calls[n]?.[0];
const lines = (scope: Sentry.Scope | undefined) =>
  scope?.getScopeData().breadcrumbs.map(({ message }) => message);

afterEach(() => {
  Sentry.getIsolationScope().clear();
  vi.clearAllMocks();
});

describe("runJobOnItsOwnScope", () => {
  it("runs the job on a copy of the process scope with no breadcrumbs, and leaves the process scope's own in place", () => {
    const processScope = Sentry.getIsolationScope();
    processScope.setTag("set_at_boot", "yes");
    processScope.addBreadcrumb({ message: "logged before the job" });
    const run = vi.fn(() => "ran");

    expect(runJobOnItsOwnScope(oneJob("7"), run)).toBe("ran");

    expect(run).toHaveBeenCalledExactlyOnceWith();
    expect(withIsolationScope).toHaveBeenCalledOnce();
    const jobScope = scopeOfCall(0);
    expect(jobScope).not.toBe(processScope);
    expect(jobScope?.getScopeData().tags).toEqual({ set_at_boot: "yes" });
    expect(lines(jobScope)).toEqual([]);
    // With no client nothing forked, and the process scope was not the one emptied.
    expect(Sentry.getIsolationScope()).toBe(processScope);
    expect(lines(processScope)).toEqual(["logged before the job"]);
  });

  it("settles as run's promise settled: resolved with its value, rejected with its error", async () => {
    const value = { of: "the task" };
    const failure = new Error("the task failed");

    await expect(runJobOnItsOwnScope(oneJob("7"), async () => value)).resolves.toBe(value);
    await expect(
      runJobOnItsOwnScope(oneJob("7"), async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });

  it("lets a task that throws before its first await throw", () => {
    const failure = new Error("the task threw");
    expect(() =>
      runJobOnItsOwnScope(oneJob("7"), () => {
        throw failure;
      }),
    ).toThrow(failure);
  });

  it("gives each attempt a scope of its own", () => {
    runJobOnItsOwnScope(oneJob("7"), () => {});
    runJobOnItsOwnScope(oneJob("7"), () => {});
    expect(scopeOfCall(0)).toBeInstanceOf(Sentry.Scope);
    expect(scopeOfCall(1)).toBeInstanceOf(Sentry.Scope);
    expect(scopeOfCall(1)).not.toBe(scopeOfCall(0));
  });
});

describe("captureJobError", () => {
  it("reports a job that ran on its own scope on that scope, with the task tag and the job context", () => {
    const job = oneJob("7");
    const other = oneJob("8");
    runJobOnItsOwnScope(job, () => {});
    runJobOnItsOwnScope(other, () => {});
    const jobScope = scopeOfCall(0);
    const failure = new Error("the task failed");
    // Which scope the SDK was handed at the moment of the report.
    let handed: Sentry.Scope | undefined;
    let reportedOn: Sentry.Scope | undefined;
    withIsolationScope.mockImplementationOnce((scope, callback) => {
      handed = scope;
      try {
        return callback();
      } finally {
        handed = undefined;
      }
    });
    vi.mocked(Sentry.captureException).mockImplementationOnce(() => {
      reportedOn = handed;
      return "event-id";
    });

    captureJobError({ job, error: failure });

    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(failure, REPORT);
    expect(reportedOn).toBeInstanceOf(Sentry.Scope);
    expect(reportedOn).toBe(jobScope);
    expect(reportedOn).not.toBe(scopeOfCall(1));
  });

  it("reports a job no scope was made for as it is, with the same tag and context", () => {
    const failure = new Error("the task failed");

    captureJobError({ job: oneJob("7"), error: failure });

    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(failure, REPORT);
    expect(withIsolationScope).not.toHaveBeenCalled();
  });
});
