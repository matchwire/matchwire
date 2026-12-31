import {
  type EditionRegistry,
  editionMetadataSlot,
  workerTaskBundleSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneWorkerTask, resetEditionState } from "@matchwire/edition/testing";
import { DELIVER_EMAIL_TASK } from "@matchwire/schema";
import { DrizzleQueryError } from "drizzle-orm";
import type { JobHelpers, Task, TaskList } from "graphile-worker";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What a host puts around every job (`aroundJob`) goes around every task of
 * the list the worker runs — the core tasks and the ones a module's bundle
 * added — and around none when the host passes nothing.
 *
 * The core list is replaced by one spy per real core task name: calling a real
 * task body would reach the database, and what is under test is what stands
 * between the runner and that body.
 */
vi.mock("./tasks", async (importOriginal) => {
  const original = await importOriginal<typeof import("./tasks")>();
  const spies = (): TaskList =>
    Object.fromEntries(Object.keys(original.taskList).map((name) => [name, vi.fn()]));
  return { ...original, taskList: spies(), buildTaskList: vi.fn(spies) };
});

import { EXHAUSTED_JOBS_TASK } from "./exhausted-jobs";
import { type AroundJob, aroundEveryJob, workerRunnerOptions } from "./runner";
import { buildTaskList, taskList } from "./tasks";

const METADATA = { name: "@matchwire/runner-around-job-test", version: "0.0.1" };
const CONNECTION = "postgres://example.invalid/mw";

/** What one call hands a task: the payload, and helpers carrying the attempt's job. */
function oneCall() {
  const payload = { marker: "runner-around-job" };
  const helpers = { job: { id: "1" } } as unknown as JobHelpers;
  return { payload, helpers };
}

/** An `aroundJob` that runs the task and returns a value of its own. */
function runningAround() {
  const returned = Promise.resolve();
  const ran: unknown[] = [];
  const aroundJob = vi.fn<AroundJob>((_job, run) => {
    ran.push(run());
    return returned;
  });
  return { aroundJob, returned, ran };
}

async function composedWith(deps: Parameters<typeof workerRunnerOptions>[2]) {
  const fake = oneWorkerTask();
  const inner = vi.fn(fake.task as Task);
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(workerTaskBundleSlot, [{ ...fake, task: inner }]);
  });
  const composed = workerRunnerOptions(CONNECTION, {}, deps).taskList;
  if (composed === undefined) throw new Error("workerRunnerOptions returned no task list");
  return { composed, bundleTask: inner };
}

afterEach(() => {
  resetEditionState();
  vi.clearAllMocks();
});

describe("aroundJob goes around every task of the worker's list", () => {
  it("calls it once with the attempt's job for each core task and the bundle's, runs the task inside it, and returns what it returned", async () => {
    const { aroundJob, returned, ran } = runningAround();
    const { composed, bundleTask } = await composedWith({ aroundJob });
    const inner: Record<string, unknown> = { ...taskList, "test-ee-task": bundleTask };
    const names = Object.keys(composed);
    // Not vacuous: the names are the real core list's, then the bundle's.
    expect(names.length).toBeGreaterThan(40);
    expect(names).toEqual(Object.keys(inner));

    for (const name of names) {
      const task = vi.mocked(inner[name] as Task);
      const result = { of: name };
      task.mockReturnValueOnce(result as never);
      aroundJob.mockClear();
      const { payload, helpers } = oneCall();

      expect(composed[name]?.(payload, helpers), name).toBe(returned);

      expect(aroundJob, name).toHaveBeenCalledOnce();
      expect(aroundJob.mock.calls[0]?.[0], name).toBe(helpers.job);
      expect(task, name).toHaveBeenCalledOnce();
      expect(task.mock.calls[0]?.[0], name).toBe(payload);
      expect(task.mock.calls[0]?.[1], name).toBe(helpers);
      // `run` hands back the task's own result.
      expect(ran.at(-1), name).toBe(result);
    }
  });

  it("leaves the task unrun when it does not call run", async () => {
    const aroundJob = vi.fn<AroundJob>(() => undefined);
    const { composed, bundleTask } = await composedWith({ aroundJob });
    const { payload, helpers } = oneCall();
    for (const name of Object.keys(composed)) composed[name]?.(payload, helpers);
    expect(aroundJob).toHaveBeenCalledTimes(Object.keys(composed).length);
    for (const task of Object.values(taskList)) expect(task).not.toHaveBeenCalled();
    expect(bundleTask).not.toHaveBeenCalled();
  });

  it("goes around the list built from the mail seam too", async () => {
    const { aroundJob } = runningAround();
    const onEmailSendFailure = (): void => {};
    const { composed } = await composedWith({ aroundJob, onEmailSendFailure });
    expect(buildTaskList).toHaveBeenCalledExactlyOnceWith({ onEmailSendFailure });
    const built = vi.mocked(buildTaskList).mock.results[0]?.value as TaskList;
    expect(Object.keys(composed)).toEqual([...Object.keys(built), "test-ee-task"]);

    const { payload, helpers } = oneCall();
    composed[DELIVER_EMAIL_TASK]?.(payload, helpers);

    expect(aroundJob).toHaveBeenCalledOnce();
    expect(built[DELIVER_EMAIL_TASK]).toHaveBeenCalledExactlyOnceWith(payload, helpers);
    expect(taskList[DELIVER_EMAIL_TASK]).not.toHaveBeenCalled();
  });

  it("hands the exhausted-jobs observer to the core list it builds", async () => {
    const onExhaustedJobs = (): void => {};
    const { composed } = await composedWith({ onExhaustedJobs });
    expect(buildTaskList).toHaveBeenCalledExactlyOnceWith({
      onEmailSendFailure: undefined,
      onExhaustedJobs,
    });
    const built = vi.mocked(buildTaskList).mock.results[0]?.value as TaskList;
    const { payload, helpers } = oneCall();
    composed[EXHAUSTED_JOBS_TASK]?.(payload, helpers);
    expect(built[EXHAUSTED_JOBS_TASK]).toHaveBeenCalledExactlyOnceWith(payload, helpers);
    expect(taskList[EXHAUSTED_JOBS_TASK]).not.toHaveBeenCalled();
  });

  it("runs each task itself and returns what it returned when the host passes none", async () => {
    const { composed, bundleTask } = await composedWith({});
    const inner: Record<string, unknown> = { ...taskList, "test-ee-task": bundleTask };
    expect(Object.keys(composed)).toEqual(Object.keys(inner));
    for (const name of Object.keys(composed)) {
      const task = vi.mocked(inner[name] as Task);
      const result = { of: name };
      task.mockReturnValueOnce(result as never);
      const { payload, helpers } = oneCall();
      expect(composed[name]?.(payload, helpers), name).toBe(result);
      expect(task, name).toHaveBeenCalledExactlyOnceWith(payload, helpers);
    }
  });
});

/**
 * A failed statement's parameters never leave a task of the worker's list:
 * Graphile Worker writes what a task threw to the queue row's `last_error`
 * and to stdout (ADR-0247). The fold goes on every task whether or not the
 * host passes `aroundJob`, and inside it.
 */
describe("a failed statement leaves every task of the worker's list without its parameters", () => {
  const MARK = "probe-worker-param-mark-5d0a17";
  const STATEMENT = 'select "id" from "import_sources" where "ref" = $1';

  function markedQueryError(): DrizzleQueryError {
    return new DrizzleQueryError(STATEMENT, [MARK], new Error("canceling statement"));
  }

  const hosts: ReadonlyArray<readonly [string, () => { aroundJob?: AroundJob }]> = [
    ["no aroundJob", () => ({})],
    ["an aroundJob that runs the task", () => ({ aroundJob: (_job, run) => run() })],
  ];

  it.each(hosts)("%s: a core task and the bundle's task", async (_label, host) => {
    const { composed, bundleTask } = await composedWith(host());
    const coreTask = vi.mocked(taskList[DELIVER_EMAIL_TASK] as Task);
    // One task throws as it is called, the other rejects its promise.
    coreTask.mockImplementationOnce(() => {
      throw markedQueryError();
    });
    bundleTask.mockImplementationOnce(async () => {
      throw markedQueryError();
    });

    for (const name of [DELIVER_EMAIL_TASK, "test-ee-task"]) {
      const { payload, helpers } = oneCall();
      // A synchronous throw is caught the same way Graphile Worker's own await catches it.
      const error = await (async () => composed[name]?.(payload, helpers))().then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error, name).toBeInstanceOf(DrizzleQueryError);
      const { message, stack, cause } = error as DrizzleQueryError;
      expect(message, name).toBe(`Failed query: ${STATEMENT}`);
      expect(stack, name).toMatch(/\n\s+at /);
      expect(`${message}\n${stack}`, name).not.toContain(MARK);
      expect((cause as Error).message, name).toBe("canceling statement");
    }
  });

  it("is folded before the host's aroundJob sees it", async () => {
    const seen: string[] = [];
    const aroundJob: AroundJob = async (_job, run) => {
      try {
        return await run();
      } catch (error) {
        // What a host that reports from inside aroundJob would read.
        seen.push(`${(error as Error).message}\n${(error as Error).stack}`);
        throw error;
      }
    };
    const { composed, bundleTask } = await composedWith({ aroundJob });
    bundleTask.mockRejectedValueOnce(markedQueryError());
    const { payload, helpers } = oneCall();
    await expect(composed["test-ee-task"]?.(payload, helpers)).rejects.toBeInstanceOf(
      DrizzleQueryError,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^Failed query: /);
    expect(seen[0]).not.toContain(MARK);
  });

  it("leaves what is not a failed statement as it was thrown", async () => {
    const { composed, bundleTask } = await composedWith({});
    const plain = new Error(`lookup failed for ${MARK}`);
    const { message, stack } = plain;
    bundleTask.mockRejectedValueOnce(plain);
    const { payload, helpers } = oneCall();
    await expect(composed["test-ee-task"]?.(payload, helpers)).rejects.toBe(plain);
    expect(plain.message).toBe(message);
    expect(plain.stack).toBe(stack);
  });
});

describe("aroundEveryJob", () => {
  it("keeps the names and their order, and skips a name with no task", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { aroundJob } = runningAround();
    const wrapped = aroundEveryJob({ b: first, missing: undefined, a: second }, aroundJob);
    expect(Object.keys(wrapped)).toEqual(["b", "a"]);
    const { payload, helpers } = oneCall();
    wrapped.a?.(payload, helpers);
    expect(second).toHaveBeenCalledExactlyOnceWith(payload, helpers);
    expect(first).not.toHaveBeenCalled();
  });
});
