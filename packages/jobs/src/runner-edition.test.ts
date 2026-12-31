import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  workerTaskBundleSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneWorkerTask, resetEditionState } from "@matchwire/edition/testing";
import { DELIVER_EMAIL_TASK } from "@matchwire/schema";
import { type JobHelpers, parseCrontab, type Task, type TaskList } from "graphile-worker";
import { afterEach, describe, expect, it } from "vitest";
import { editionWorkerTasks } from "./edition-tasks";
import {
  buildWorkerCronMonitors,
  buildWorkerCrontab,
  WORKER_CRON_MONITORS,
  WORKER_CRONTAB,
  workerCronMonitorSlug,
  workerRunnerOptions,
} from "./runner";
import { buildTaskList, taskList } from "./tasks";

/**
 * What the worker runs is the core task list, crontab and monitors, each
 * followed by what the loaded EE module's task bundle added. With no bundle,
 * or an empty one, the crontab and monitors are the core values themselves and
 * the task list carries the core names alone; every task of it is the
 * module's or the core's own function inside the worker's fold (ADR-0247),
 * which `runner-around-job.test.ts` runs task by task. The core values (`taskList`,
 * `buildTaskList`, `WORKER_CRONTAB`, `WORKER_CRON_MONITORS`) never carry a
 * bundle task and are readable before the edition is decided; the composed
 * ones are not.
 */

const METADATA = { name: "@matchwire/runner-edition-test", version: "0.0.1" };
const CONNECTION = "postgres://example.invalid/mw";
/** How many rows the core schedules, read off the core tables so a row that moves out takes no edit here. */
const CORE_ROW_COUNT = Object.keys(WORKER_CRON_MONITORS).length;

/** Boot as a fake EE that registers `bundle` for the worker task slot (or no bundle at all). */
async function bootWithBundle(bundle?: readonly unknown[]): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    if (bundle !== undefined) {
      registry.register(workerTaskBundleSlot, bundle as readonly { name: string; task: unknown }[]);
    }
  });
}

/** The task name and the five time fields of every row, as graphile-worker's own parser reads the crontab. */
function rows(crontab: string): Array<{ task: string; schedule: string }> {
  const lines = crontab.split("\n");
  const parsed = parseCrontab(crontab);
  // One row per line, so the parser's items and the lines pair up by position.
  expect(parsed).toHaveLength(lines.length);
  return parsed.map((item, index) => ({
    task: item.task,
    schedule: (lines[index] ?? "").trim().split(/\s+/).slice(0, 5).join(" "),
  }));
}

/** Run the composed list's `name` once and see that it ran the module's own function, with what it was handed. */
async function expectRunsTask(
  composed: TaskList,
  name: string,
  own: { calls: ReadonlyArray<{ payload: unknown; helpers: unknown }> },
): Promise<void> {
  const payload = { marker: name };
  const helpers = { job: { id: "1" } } as unknown as JobHelpers;
  await composed[name]?.(payload, helpers);
  expect(own.calls).toEqual([{ payload, helpers }]);
  expect(own.calls[0]?.payload).toBe(payload);
}

function composedTaskList(deps?: Parameters<typeof workerRunnerOptions>[2]) {
  const composed = workerRunnerOptions(CONNECTION, {}, deps).taskList;
  if (composed === undefined) throw new Error("workerRunnerOptions returned no task list");
  return composed;
}

afterEach(() => {
  resetEditionState();
});

describe("plugged in: the worker's task list carries the bundle after the core", () => {
  it("lists every core task first, then test-ee-task, and runs the module's own function", async () => {
    const fake = oneWorkerTask();
    await bootWithBundle([fake]);
    const composed = composedTaskList();
    const coreNames = Object.keys(taskList);
    // Not vacuous: the core list is the real one.
    expect(coreNames.length).toBeGreaterThan(40);
    expect(Object.keys(composed)).toEqual([...coreNames, "test-ee-task"]);
    for (const name of coreNames) expect(composed[name], name).toBeTypeOf("function");
    await expectRunsTask(composed, "test-ee-task", fake);
  });

  it("keeps the host wiring: the core part is the list built from the same deps", async () => {
    const fake = oneWorkerTask();
    await bootWithBundle([fake]);
    const onEmailSendFailure = (): void => {};
    const composed = composedTaskList({ onEmailSendFailure });
    expect(Object.keys(composed)).toEqual([...Object.keys(taskList), "test-ee-task"]);
    await expectRunsTask(composed, "test-ee-task", fake);
    // Which list the core part was built from is `runner-around-job.test.ts`'s
    // "goes around the list built from the mail seam too".
    expect(composed[DELIVER_EMAIL_TASK]).toBeTypeOf("function");
  });

  it("keeps registration order for a bundle of several tasks", async () => {
    const { cron: _cron, monitor: _monitor, ...enqueuedOnly } = oneWorkerTask();
    const first = { ...enqueuedOnly, name: "test-ee-task-b" };
    const second = { ...enqueuedOnly, name: "test-ee-task-a" };
    await bootWithBundle([first, second]);
    expect(Object.keys(composedTaskList()).slice(-2)).toEqual(["test-ee-task-b", "test-ee-task-a"]);
  });

  it("editionWorkerTasks() hands back the module's own array", async () => {
    const bundle = [oneWorkerTask()];
    await bootWithBundle(bundle);
    expect(editionWorkerTasks()).toBe(bundle);
  });

  it("the fake's task is a Graphile Worker task as this package types one", () => {
    // The assignment is the assertion: `@matchwire/edition` writes the fake
    // without graphile-worker's types, so a drift between the two fails this
    // package's typecheck here.
    const task: Task = oneWorkerTask().task;
    expect(task).toBeTypeOf("function");
  });
});

describe("plugged in: the crontab and the monitors carry the bundle's schedule after the core", () => {
  const FAKE_MONITOR = {
    schedule: { type: "crontab", value: "0 0 * * *" },
    checkinMargin: 60,
    maxRuntime: 30,
    timezone: "Etc/UTC",
  };

  it("adds one row for test-ee-task after the core rows", async () => {
    await bootWithBundle([oneWorkerTask()]);
    const coreTasks = parseCrontab(WORKER_CRONTAB).map((item) => item.task);
    // Not vacuous: the core crontab is the real one.
    expect(coreTasks.length).toBeGreaterThan(20);
    const crontab = workerRunnerOptions(CONNECTION, {}).crontab ?? "";
    expect(parseCrontab(crontab).map((item) => item.task)).toEqual([...coreTasks, "test-ee-task"]);
    expect(crontab).toBe(`${WORKER_CRONTAB}\n0 0 * * * test-ee-task`);
    expect(buildWorkerCrontab()).toBe(crontab);
  });

  it("adds one monitor for test-ee-task after the core monitors, the core ones untouched", async () => {
    await bootWithBundle([oneWorkerTask()]);
    const coreNames = Object.keys(WORKER_CRON_MONITORS);
    expect(coreNames.length).toBeGreaterThan(20);
    const monitors = buildWorkerCronMonitors();
    expect(Object.keys(monitors)).toEqual([...coreNames, "test-ee-task"]);
    expect(monitors["test-ee-task"]).toEqual(FAKE_MONITOR);
    for (const name of coreNames) expect(monitors[name], name).toBe(WORKER_CRON_MONITORS[name]);
    // The core table itself gained nothing.
    expect(Object.keys(WORKER_CRON_MONITORS)).not.toContain("test-ee-task");
  });

  it("a row with options keeps them in the crontab and out of the monitor's schedule", async () => {
    await bootWithBundle([{ ...oneWorkerTask(), cron: "0 0 * * * test-ee-task ?priority=10" }]);
    const row = parseCrontab(buildWorkerCrontab()).find((item) => item.task === "test-ee-task");
    expect(row?.options.priority).toBe(10);
    expect(buildWorkerCronMonitors()["test-ee-task"]).toEqual(FAKE_MONITOR);
  });

  it("every composed row has a monitor on the same schedule, and no monitor is left without a row", async () => {
    await bootWithBundle([
      oneWorkerTask(),
      {
        ...oneWorkerTask(),
        name: "test-ee:weekly",
        cron: "30 5 * * 1 test-ee:weekly ?priority=20",
        monitor: { checkinMargin: 15, maxRuntime: 45 },
      },
    ]);
    const composed = rows(buildWorkerCrontab());
    const monitors = buildWorkerCronMonitors();
    expect(composed).toHaveLength(CORE_ROW_COUNT + 2);
    // As sets: the core crontab and the core monitor table list their rows in different orders.
    expect(composed.map((row) => row.task).sort()).toEqual(Object.keys(monitors).sort());
    for (const row of composed) {
      expect(monitors[row.task]?.schedule, row.task).toEqual({
        type: "crontab",
        value: row.schedule,
      });
      expect(monitors[row.task]?.timezone, row.task).toBe("Etc/UTC");
    }
    expect(monitors["test-ee:weekly"]).toEqual({
      schedule: { type: "crontab", value: "30 5 * * 1" },
      checkinMargin: 15,
      maxRuntime: 45,
      timezone: "Etc/UTC",
    });
  });

  it("a task that declares no schedule joins the task list and adds neither a row nor a monitor", async () => {
    const { cron, monitor, ...enqueuedOnly } = oneWorkerTask();
    expect(cron).toBeDefined();
    expect(monitor).toBeDefined();
    await bootWithBundle([enqueuedOnly]);
    const options = workerRunnerOptions(CONNECTION, {});
    await expectRunsTask(options.taskList ?? {}, "test-ee-task", enqueuedOnly);
    expect(options.crontab).toBe(WORKER_CRONTAB);
    expect(buildWorkerCrontab()).toBe(WORKER_CRONTAB);
    expect(buildWorkerCronMonitors()).toBe(WORKER_CRON_MONITORS);
  });

  it("only the scheduled tasks of a mixed bundle are scheduled, in registration order", async () => {
    const { cron: _cron, monitor: _monitor, ...enqueuedOnly } = oneWorkerTask();
    await bootWithBundle([
      { ...enqueuedOnly, name: "test-ee-enqueued" },
      { ...oneWorkerTask(), name: "test-ee-b", cron: "5 0 * * * test-ee-b" },
      { ...oneWorkerTask(), name: "test-ee-a", cron: "10 0 * * * test-ee-a" },
    ]);
    expect(Object.keys(composedTaskList()).slice(-3)).toEqual([
      "test-ee-enqueued",
      "test-ee-b",
      "test-ee-a",
    ]);
    expect(
      rows(buildWorkerCrontab())
        .slice(CORE_ROW_COUNT)
        .map((row) => row.task),
    ).toEqual(["test-ee-b", "test-ee-a"]);
    expect(Object.keys(buildWorkerCronMonitors()).slice(CORE_ROW_COUNT)).toEqual([
      "test-ee-b",
      "test-ee-a",
    ]);
  });
});

describe("workerCronMonitorSlug", () => {
  it("replaces every ':' of a task name with '-' and leaves the rest", () => {
    expect(workerCronMonitorSlug("a:b:c_d-e")).toBe("a-b-c_d-e");
    expect(workerCronMonitorSlug("test-ee-task")).toBe("test-ee-task");
  });
});

describe("not plugged in: the worker's task list holds the core names, and its crontab and monitors are the core ones themselves", () => {
  const empties: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
    ["community", () => loadEdition({ env: {} })],
    ["a fake EE that registers no bundle", () => bootWithBundle()],
    ["a fake EE that registers the empty bundle", () => bootWithBundle([])],
  ];

  it.each(empties)("%s", async (_label, boot) => {
    await boot();
    const composed = composedTaskList();
    expect(Object.keys(composed)).toEqual(Object.keys(taskList));
    expect(Object.keys(composed)).not.toContain("test-ee-task");
    expect(editionWorkerTasks()).toHaveLength(0);
    expect(workerRunnerOptions(CONNECTION, {}).crontab).toBe(WORKER_CRONTAB);
    expect(buildWorkerCrontab()).toBe(WORKER_CRONTAB);
    expect(buildWorkerCronMonitors()).toBe(WORKER_CRON_MONITORS);
  });
});

describe("the core list does not read the bundle", () => {
  it("is readable before the edition is decided, while the composed values are not", () => {
    resetEditionState();
    expect(Object.keys(buildTaskList())).toEqual(Object.keys(taskList));
    for (const read of [
      () => workerRunnerOptions(CONNECTION, {}),
      () => buildWorkerCrontab(),
      () => buildWorkerCronMonitors(),
    ]) {
      expect(read).toThrow(/Edition state has not been initialized/);
    }
  });

  it("stays the core list under a module that registered a bundle", async () => {
    await bootWithBundle([oneWorkerTask()]);
    // Not vacuous: the composed list does carry the bundle here.
    expect(Object.keys(composedTaskList())).toContain("test-ee-task");
    expect(Object.keys(taskList)).not.toContain("test-ee-task");
    expect(Object.keys(buildTaskList())).not.toContain("test-ee-task");
    expect(Object.keys(buildTaskList())).toEqual(Object.keys(taskList));
  });
});
