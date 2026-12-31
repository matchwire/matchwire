import {
  type EditionRegistry,
  editionMetadataSlot,
  workerTaskBundleSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneWorkerTask, resetEditionState } from "@matchwire/edition/testing";
import { DELIVER_EMAIL_TASK, REINDEX_PERSON_TASK } from "@matchwire/schema";
import { type JobHelpers, parseCrontab } from "graphile-worker";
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
import { taskList } from "./tasks";

/**
 * A worker task bundle that fails one of the checks is refused whole, with a
 * sentence naming the slot and the entry, before the runner is handed
 * anything. Every case is read through each door a host has — the options
 * the worker passes to `run()`, the composed crontab and the composed monitors
 * — and has to be the same sentence at all three.
 */

const METADATA = { name: "@matchwire/edition-tasks-test", version: "0.0.1" };
const CONNECTION = "postgres://example.invalid/mw";
const SLOT = 'Worker task slot "worker-tasks"';

async function bootWithBundle(bundle: readonly unknown[]): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(workerTaskBundleSlot, bundle as readonly { name: string; task: unknown }[]);
  });
}

/** What `read` threw, as its message; fails the test when it returned. */
function refusalOf(read: () => unknown): string {
  try {
    read();
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error("expected the bundle to be refused, and it was accepted");
}

/** The refusal, required to be the same sentence at every door a host reads the bundle through. */
function refusal(): string {
  const atOptions = refusalOf(() => workerRunnerOptions(CONNECTION, {}));
  expect(refusalOf(() => buildWorkerCrontab())).toBe(atOptions);
  expect(refusalOf(() => buildWorkerCronMonitors())).toBe(atOptions);
  expect(atOptions).toContain(SLOT);
  expect(atOptions).toContain("The bundle is refused whole");
  return atOptions;
}

/** A refusal the reader itself makes, before the schedule is composed. */
function readerRefusal(): string {
  const message = refusal();
  expect(refusalOf(() => editionWorkerTasks())).toBe(message);
  return message;
}

/** An entry that is only enqueued: the fake with its schedule taken off. */
function enqueuedOnly(name: string): Record<string, unknown> {
  const { cron: _cron, monitor: _monitor, ...rest } = oneWorkerTask();
  return { ...rest, name };
}

/** A scheduled entry under `name`, daily at 00:00 UTC, with `changes` laid over it. */
function scheduled(name: string, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...oneWorkerTask(), name, cron: `0 0 * * * ${name}`, ...changes };
}

/** What graphile-worker's own parser says about `crontab`, without the trailing period. */
function parserReason(crontab: string): string {
  return refusalOf(() => parseCrontab(crontab)).replace(/\.$/, "");
}

afterEach(() => {
  resetEditionState();
});

describe("a well-formed bundle is accepted", () => {
  it("one named task function passes both reads — the refusals below are about what they break", async () => {
    const fake = oneWorkerTask();
    await bootWithBundle([fake]);
    expect(editionWorkerTasks()).toHaveLength(1);
    const payload = { marker: "edition-tasks" };
    const helpers = { job: { id: "1" } } as unknown as JobHelpers;
    await workerRunnerOptions(CONNECTION, {}).taskList?.["test-ee-task"]?.(payload, helpers);
    expect(fake.calls).toEqual([{ payload, helpers }]);
  });
});

describe("a bundle entry that is not a named task is refused", () => {
  const task = (): void => {};
  function namedFunction(): void {}
  const notNamedTasks: ReadonlyArray<readonly [string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["a string", "test-ee-task"],
    ["a number", 42],
    ["a function, which has a name of its own", namedFunction],
    ["an empty array", []],
    ["an array carrying a name and a task", Object.assign([], { name: "test-ee-array", task })],
    ["an object with no name", { task }],
    ["an object with an empty name", { name: "", task }],
    ["an object whose name is not a string", { name: 7, task }],
  ];

  it.each(notNamedTasks)("%s", async (_label, item) => {
    // Second place, after a good entry: the position in the sentence is the item's own.
    await bootWithBundle([oneWorkerTask(), item]);
    const message = readerRefusal();
    expect(message).toContain("malformed entry (item 1)");
  });

  it("a hole in a sparse bundle", async () => {
    const bundle: unknown[] = [oneWorkerTask()];
    bundle[2] = { ...oneWorkerTask(), name: "test-ee-after-the-hole" };
    await bootWithBundle(bundle);
    expect(readerRefusal()).toContain("malformed entry (item 1)");
  });
});

describe("a name longer than the queue's limit is refused", () => {
  // A task with no schedule: the limit is on every name, not only on a scheduled one.
  it("129 characters", async () => {
    await bootWithBundle([oneWorkerTask(), enqueuedOnly("n".repeat(129))]);
    expect(refusal()).toContain("carries a name of 129 characters (item 1)");
  });

  it("128 characters is the longest name taken", async () => {
    const name = "n".repeat(128);
    await bootWithBundle([enqueuedOnly(name)]);
    expect(Object.keys(workerRunnerOptions(CONNECTION, {}).taskList ?? {})).toContain(name);
  });
});

describe("a bundle entry whose task is not a function is refused", () => {
  const notFunctions: ReadonlyArray<readonly [string, unknown]> = [
    ["no task", { name: "test-ee-broken" }],
    ["a string", { name: "test-ee-broken", task: "run" }],
    ["an object", { name: "test-ee-broken", task: { run: () => {} } }],
  ];

  it.each(notFunctions)("%s", async (_label, item) => {
    await bootWithBundle([oneWorkerTask(), item]);
    const message = readerRefusal();
    expect(message).toContain('"test-ee-broken" (item 1)');
    expect(message).toContain("without a task function");
  });
});

describe("a task name belongs to exactly one task", () => {
  it("a name the bundle carries twice", async () => {
    await bootWithBundle([oneWorkerTask(), oneWorkerTask()]);
    expect(readerRefusal()).toContain('registers "test-ee-task" twice (item 1)');
  });

  it("a name in the core list", async () => {
    // Not vacuous: the name is one the shared core list carries.
    expect(Object.keys(taskList)).toContain(REINDEX_PERSON_TASK);
    await bootWithBundle([{ ...oneWorkerTask(), name: REINDEX_PERSON_TASK }]);
    const message = readerRefusal();
    expect(message).toContain(`registers "${REINDEX_PERSON_TASK}" (item 0)`);
    expect(message).toContain("the core task list already defines");
  });

  it("a name the core list wires from host deps", async () => {
    await bootWithBundle([{ ...oneWorkerTask(), name: DELIVER_EMAIL_TASK }]);
    const message = readerRefusal();
    expect(message).toContain(`registers "${DELIVER_EMAIL_TASK}" (item 0)`);
    // The same refusal when the host passes the wiring that rebuilds that entry.
    expect(
      refusalOf(() => workerRunnerOptions(CONNECTION, {}, { onEmailSendFailure: () => {} })),
    ).toBe(message);
  });
});

describe("a scheduled entry declares cron and monitor together", () => {
  it("cron with no monitor", async () => {
    await bootWithBundle([
      enqueuedOnly("test-ee-good"),
      scheduled("test-ee-task", { monitor: undefined }),
    ]);
    const message = readerRefusal();
    expect(message).toContain('(item 1, "test-ee-task")');
    expect(message).toContain("`cron` comes with `monitor`");
  });

  it("monitor with no cron", async () => {
    await bootWithBundle([
      enqueuedOnly("test-ee-good"),
      scheduled("test-ee-task", { cron: undefined }),
    ]);
    const message = readerRefusal();
    expect(message).toContain('(item 1, "test-ee-task")');
    expect(message).toContain("`monitor` comes with `cron`");
  });

  it("neither is a task that is only enqueued, and both is a scheduled one", async () => {
    await bootWithBundle([enqueuedOnly("test-ee-good"), scheduled("test-ee-task")]);
    expect(editionWorkerTasks()).toHaveLength(2);
    expect(buildWorkerCrontab()).toBe(`${WORKER_CRONTAB}\n0 0 * * * test-ee-task`);
  });
});

describe("a cron that is not one crontab line for the entry's own task is refused", () => {
  const ownRules: ReadonlyArray<readonly [string, unknown, string]> = [
    ["a number", 42, "`cron` is a string"],
    ["null", null, "`cron` is a string"],
    ["the empty string", "", "this one is empty or a comment"],
    ["blanks only", "  \t ", "this one is empty or a comment"],
    ["a comment only", "# 0 0 * * * test-ee-task", "this one is empty or a comment"],
    [
      "two rows",
      "0 0 * * * test-ee-task\n5 0 * * * test-ee-task ?id=second",
      "this one spans several",
    ],
    ["a comment line above the row", "# nightly\n0 0 * * * test-ee-task", "this one spans several"],
    ["a row for another task", "0 0 * * * test-ee-other", 'this line schedules "test-ee-other"'],
  ];

  it.each(ownRules)("%s", async (_label, cron, expected) => {
    await bootWithBundle([enqueuedOnly("test-ee-good"), scheduled("test-ee-task", { cron })]);
    const message = readerRefusal();
    expect(message).toContain('(item 1, "test-ee-task")');
    expect(message).toContain(expected);
  });

  const parserRules: ReadonlyArray<readonly [string, string, string]> = [
    ["four time fields", "test-ee-task", "0 0 * * test-ee-task"],
    ["an hour that does not exist", "test-ee-task", "0 25 * * * test-ee-task"],
    ["an option the parser does not know", "test-ee-task", "0 0 * * * test-ee-task ?nope=1"],
    ["a priority that is not a number", "test-ee-task", "0 0 * * * test-ee-task ?priority=high"],
  ];

  it.each(parserRules)("%s — with the parser's own reason", async (_label, name, cron) => {
    await bootWithBundle([enqueuedOnly("test-ee-good"), scheduled(name, { cron })]);
    const message = readerRefusal();
    expect(message).toContain(`(item 1, "${name}")`);
    // The reason is the parser's, as it gave it for this very line.
    const reason = parserReason(cron);
    expect(reason.length).toBeGreaterThan(10);
    expect(message).toContain(`its parser answered: ${reason}.`);
    // The parser's own period is not doubled by the sentence's.
    expect(message).not.toContain("..");
  });

  it("a name the crontab grammar reads and a monitor slug cannot carry", async () => {
    // The parser has nothing against the line: only the slug's alphabet does.
    expect(parseCrontab("0 0 * * * test-ee/task")[0]?.task).toBe("test-ee/task");
    await bootWithBundle([enqueuedOnly("test-ee-good"), scheduled("test-ee/task")]);
    const message = readerRefusal();
    expect(message).toContain('(item 1, "test-ee/task")');
    expect(message).toContain(
      "a scheduled task's name is made of letters, digits, `_`, `:` and `-`",
    );
  });

  it("upper case, digits, '_', ':' and '-' are all a scheduled name may carry, and it may carry them all", async () => {
    await bootWithBundle([scheduled("Test_EE:Task-9")]);
    expect(Object.keys(buildWorkerCronMonitors())).toContain("Test_EE:Task-9");
  });

  it("the same name with no schedule is not held to the slug's alphabet", async () => {
    await bootWithBundle([enqueuedOnly("test-ee/task")]);
    expect(Object.keys(workerRunnerOptions(CONNECTION, {}).taskList ?? {})).toContain(
      "test-ee/task",
    );
  });

  it("a line the parser reads is taken as written: blanks around it, tabs inside, options and an id", async () => {
    await bootWithBundle([
      scheduled("test-ee-task", { cron: "  0\t0 * * *   test-ee-task ?priority=10&id=nightly \n" }),
    ]);
    const crontab = buildWorkerCrontab();
    expect(crontab).toBe(`${WORKER_CRONTAB}\n0\t0 * * *   test-ee-task ?priority=10&id=nightly`);
    const row = parseCrontab(crontab).at(-1);
    expect(row?.task).toBe("test-ee-task");
    expect(row?.identifier).toBe("nightly");
    expect(row?.options.priority).toBe(10);
    expect(buildWorkerCronMonitors()["test-ee-task"]?.schedule).toEqual({
      type: "crontab",
      value: "0 0 * * *",
    });
  });
});

describe("a row option the queue cannot store is refused", () => {
  const outOfRange: ReadonlyArray<readonly [string, string, string]> = [
    ["a priority above smallint", "?priority=32768", "`?priority=` is from -32768 to 32767"],
    ["a priority below smallint", "?priority=-32769", "`?priority=` is from -32768 to 32767"],
    ["an attempt budget of zero", "?max=0", "`?max=` is from 1 to 32767"],
    ["an attempt budget above smallint", "?max=32768", "`?max=` is from 1 to 32767"],
    ["a queue name of 129 characters", `?queue=${"q".repeat(129)}`, "`?queue=` is at most 128"],
    ["an empty job key", "?jobKey=", "`?jobKey=` is from 1 to 512 characters"],
    [
      "a job key of 513 characters",
      `?jobKey=${"k".repeat(513)}`,
      "`?jobKey=` is from 1 to 512 characters",
    ],
  ];

  it.each(outOfRange)("%s", async (_label, options, expected) => {
    const cron = `0 0 * * * test-ee-task ${options}`;
    // The parser has nothing against the line: the range is the queue's, not the grammar's.
    expect(parseCrontab(cron)).toHaveLength(1);
    await bootWithBundle([enqueuedOnly("test-ee-good"), scheduled("test-ee-task", { cron })]);
    const message = readerRefusal();
    expect(message).toContain('(item 1, "test-ee-task")');
    expect(message).toContain(expected);
  });

  const atTheEdge: ReadonlyArray<readonly [string, string]> = [
    ["the largest priority", "?priority=32767"],
    ["the smallest priority", "?priority=-32768"],
    ["an attempt budget of one", "?max=1"],
    ["the largest attempt budget", "?max=32767"],
    ["a queue name of 128 characters", `?queue=${"q".repeat(128)}`],
    ["a job key of one character", "?jobKey=k"],
    ["a job key of 512 characters", `?jobKey=${"k".repeat(512)}`],
  ];

  it.each(atTheEdge)("%s is taken", async (_label, options) => {
    const cron = `0 0 * * * test-ee-task ${options}`;
    await bootWithBundle([scheduled("test-ee-task", { cron })]);
    expect(buildWorkerCrontab()).toBe(`${WORKER_CRONTAB}\n${cron}`);
  });
});

describe("a monitor that is not two positive whole numbers of minutes is refused", () => {
  const notObjects: ReadonlyArray<readonly [string, unknown]> = [
    ["a number", 60],
    ["a string", "60"],
    ["an array", [60, 30]],
    ["null", null],
  ];

  it.each(notObjects)("monitor is %s", async (_label, monitor) => {
    await bootWithBundle([enqueuedOnly("test-ee-good"), scheduled("test-ee-task", { monitor })]);
    const message = readerRefusal();
    expect(message).toContain('(item 1, "test-ee-task")');
    expect(message).toContain("`monitor` is an object of `checkinMargin` and `maxRuntime`");
  });

  const notMinutes: ReadonlyArray<readonly [string, unknown]> = [
    ["missing", undefined],
    ["zero", 0],
    ["negative", -5],
    ["a fraction", 1.5],
    ["a string", "60"],
    ["NaN", Number.NaN],
    ["infinite", Number.POSITIVE_INFINITY],
  ];
  const fields = ["checkinMargin", "maxRuntime"] as const;
  const cases = fields.flatMap((field) =>
    notMinutes.map(([label, value]) => [field, label, value] as const),
  );

  it.each(cases)("%s is %s", async (field, _label, value) => {
    const monitor = { checkinMargin: 60, maxRuntime: 30, [field]: value };
    await bootWithBundle([enqueuedOnly("test-ee-good"), scheduled("test-ee-task", { monitor })]);
    const message = readerRefusal();
    expect(message).toContain('(item 1, "test-ee-task")');
    expect(message).toContain(`\`monitor.${field}\` is a positive whole number of minutes`);
  });
});

describe("two scheduled tasks never share a monitor slug", () => {
  it("two bundle names that differ only by ':' and '-'", async () => {
    expect(workerCronMonitorSlug("test-ee:nightly")).toBe(workerCronMonitorSlug("test-ee-nightly"));
    await bootWithBundle([scheduled("test-ee:nightly"), scheduled("test-ee-nightly")]);
    const message = refusal();
    expect(message).toContain('schedules "test-ee-nightly"');
    expect(message).toContain(
      'monitor slug "test-ee-nightly" is also the slug of "test-ee:nightly"',
    );
    // The reader has nothing against either entry: only the composed schedule shows it.
    expect(editionWorkerTasks()).toHaveLength(2);
  });

  it("a bundle name whose slug is a core monitor's", async () => {
    const coreName = Object.keys(WORKER_CRON_MONITORS).find((name) => name.includes(":"));
    if (coreName === undefined) throw new Error("no core monitor carries a ':' in its name");
    const name = workerCronMonitorSlug(coreName);
    // Not vacuous: the name itself is free, so only the slug collides.
    expect(Object.keys(taskList)).not.toContain(name);
    await bootWithBundle([scheduled(name)]);
    expect(refusal()).toContain(`monitor slug "${name}" is also the slug of "${coreName}"`);
  });

  it("a task that is only enqueued has no monitor, so its name takes no slug", async () => {
    await bootWithBundle([
      scheduled("test-ee:nightly"),
      enqueuedOnly("test-ee-nightly"),
      enqueuedOnly("test-ee:other"),
      enqueuedOnly("test-ee-other"),
    ]);
    expect(
      Object.keys(buildWorkerCronMonitors()).slice(Object.keys(WORKER_CRON_MONITORS).length),
    ).toEqual(["test-ee:nightly"]);
  });
});

describe("the composed crontab is one graphile-worker reads whole", () => {
  it("a bundle row whose ?id= repeats another bundle row's identifier", async () => {
    const bundle = [
      scheduled("test-ee-a"),
      scheduled("test-ee-b", { cron: "5 0 * * * test-ee-b ?id=test-ee-a" }),
    ];
    // Each row alone is a line the parser reads.
    for (const entry of bundle) expect(parseCrontab(String(entry.cron))).toHaveLength(1);
    await bootWithBundle(bundle);
    const message = refusal();
    expect(message).toContain(
      "schedules rows Graphile Worker does not accept beside the core crontab",
    );
    expect(message).toContain(
      parserReason(`${WORKER_CRONTAB}\n0 0 * * * test-ee-a\n5 0 * * * test-ee-b ?id=test-ee-a`),
    );
    expect(message).toContain("duplicate identifiers found: 'test-ee-a'");
    expect(editionWorkerTasks()).toHaveLength(2);
  });

  it("two bundle rows that give the same ?id=", async () => {
    await bootWithBundle([
      scheduled("test-ee-a", { cron: "0 0 * * * test-ee-a ?id=shared" }),
      scheduled("test-ee-b", { cron: "5 0 * * * test-ee-b ?id=shared" }),
    ]);
    expect(refusal()).toContain("duplicate identifiers found: 'shared'");
  });
});
