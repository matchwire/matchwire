import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  type WorkerTaskContribution,
  workerTaskBundleSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneWorkerTask, resetEditionState } from "@matchwire/edition/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKER_CRONTAB } from "../runner";
import { CRON_GROUPS, formatJst, parseCrontab, rowsForGroup, scheduleRows } from "./queue-shared";
import {
  classifyTask,
  collectSteps,
  main as runTaskMain,
  OPERATOR_TASKS,
  parseRunTaskArgs,
} from "./run-task";
import { parsePruneArgs } from "./queue-prune";

const { getDb } = vi.hoisted(() => ({
  getDb: vi.fn(() => {
    throw new Error("the database must not be opened by these tests");
  }),
}));
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb,
}));

describe("parseCrontab", () => {
  const rows = parseCrontab(WORKER_CRONTAB);

  it("reads every row of the worker crontab exactly once", () => {
    const lines = WORKER_CRONTAB.split("\n").filter((line) => line.trim() !== "");
    expect(rows).toHaveLength(lines.length);
    expect(new Set(rows.map((row) => row.identifier)).size).toBe(rows.length);
  });

  it("carries the row's priority and groups by the expression's shape", () => {
    const scan = rows.find((row) => row.identifier === "agent:candidate_scan");
    expect(scan).toMatchObject({
      group: "daily",
      options: { priority: 10 },
      expression: "0 16 * * *",
    });
    expect(formatJst(scan?.jstMinute ?? -1)).toBe("01:00 JST");
    expect(rows.find((row) => row.identifier === "consent:sharing_end_sweep")?.group).toBe(
      "sweeps",
    );
  });

  it("replays the daily group in the night's JST order", () => {
    const daily = rowsForGroup("daily", rows).map((row) => row.identifier);
    expect(daily.indexOf("agent:candidate_scan")).toBeLessThan(
      daily.indexOf("match:recompute_all"),
    );
    expect(daily.indexOf("match:recompute_all")).toBeLessThan(daily.indexOf("agent:job_fit_scan"));
    expect(daily.indexOf("agent:job_fit_scan")).toBeLessThan(
      daily.indexOf("agent:candidate_execute"),
    );
  });

  it("the core rows fill daily and sweeps and leave weekly empty — the one weekly row is the EE bundle's", () => {
    expect(rowsForGroup("daily", rows).length).toBeGreaterThan(0);
    expect(rowsForGroup("sweeps", rows).length).toBeGreaterThan(0);
    expect(rowsForGroup("weekly", rows)).toEqual([]);
    expect(CRON_GROUPS).toEqual(["daily", "weekly", "sweeps"]);
  });
});

describe("run-task arguments", () => {
  it("accepts tasks, groups, --all and a single-task payload", () => {
    expect(parseRunTaskArgs(["agent:candidate_scan"])).toMatchObject({
      tasks: ["agent:candidate_scan"],
      groups: [],
      wait: true,
      timeoutMinutes: 30,
    });
    expect(parseRunTaskArgs(["--all", "--timeout-min", "5"])).toMatchObject({
      groups: ["daily", "weekly", "sweeps"],
      timeoutMinutes: 5,
    });
    expect(parseRunTaskArgs(["--group", "sweeps", "--group", "daily", "--no-wait"])).toMatchObject({
      groups: ["sweeps", "daily"],
      wait: false,
    });
    expect(
      parseRunTaskArgs(["agent:person_cycle", "--payload", '{"personId":"p"}']).payload,
    ).toEqual({
      personId: "p",
    });
  });

  it("refuses the shapes that would run something other than intended", () => {
    expect(() => parseRunTaskArgs([])).toThrow(/usage/);
    expect(() => parseRunTaskArgs(["--group", "nightly"])).toThrow(/unknown group/);
    expect(() => parseRunTaskArgs(["a", "b", "--payload", "{}"])).toThrow(/exactly one task/);
    expect(() => parseRunTaskArgs(["a", "--timeout-min", "0"])).toThrow(/positive/);
  });

  const coreRows = parseCrontab(WORKER_CRONTAB);

  it("classifies crontab rows, envelope tasks, and typos", () => {
    expect(classifyTask("agent:candidate_scan", coreRows)?.kind).toBe("cron");
    expect(classifyTask("agent:person_cycle", coreRows)?.kind).toBe("envelope");
    expect(classifyTask("agent:candidate_scam", coreRows)).toBeUndefined();
  });

  it("classifies the one-off rag:reembed_all as an operator task with its band, retry budget and dedupe key", () => {
    const target = classifyTask("rag:reembed_all", coreRows);
    expect(target?.kind).toBe("operator");
    if (target?.kind !== "operator") throw new Error("not an operator task");
    expect(target.entry).toMatchObject({ priority: 20, maxAttempts: 3, jobKey: "rag:reembed_all" });
    expect(target.entry.envelope.parse({ scope: "stale" })).toEqual({ scope: "stale" });
    expect(() => target.entry.envelope.parse({ scope: "x" })).toThrow();
    expect(() => target.entry.envelope.parse({})).toThrow();
    // It is neither a crontab row nor a db-enqueued envelope task.
    expect(OPERATOR_TASKS["rag:reembed_all"]).toBeDefined();
    expect(coreRows.some((row) => row.identifier === "rag:reembed_all")).toBe(false);
  });

  it("run-task refuses an operator task without --payload, a wrong scope, and a typo before any step runs (no DB is opened)", async () => {
    const log = () => {};
    await expect(runTaskMain({ argv: ["rag:reembed_all"], log })).rejects.toThrow(
      /rag:reembed_all needs --payload/,
    );
    await expect(
      runTaskMain({ argv: ["rag:reembed_all", "--payload", '{"scope":"x"}'], log }),
    ).rejects.toThrow(/scope/);
    await expect(runTaskMain({ argv: ["rag:reembed_nothing"], log })).rejects.toThrow(
      /unknown task rag:reembed_nothing; known: .*rag:reembed_all/,
    );
  });
});

/**
 * The schedule the scripts replay and list is the one the worker runs under
 * the decided edition: the core rows, then the rows the loaded EE module's
 * task bundle schedules. The lane boots community in its setup file; these
 * tests reset and reload, then put community back for the file's neighbours.
 */
describe("scheduleRows reads the composed schedule after the edition boots", () => {
  const METADATA = { name: "@matchwire/queue-shared-test", version: "0.0.1" };
  const coreRows = parseCrontab(WORKER_CRONTAB);

  async function bootWithBundle(bundle: readonly WorkerTaskContribution[]): Promise<void> {
    resetEditionState();
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(workerTaskBundleSlot, bundle);
    });
  }

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetEditionState();
    await loadEdition({ env: {} });
  });

  it("community: the rows are exactly the core crontab's", async () => {
    expect(await scheduleRows()).toEqual(coreRows);
  });

  it("with a bundle: the core rows first, then the bundle's row grouped by its expression's shape", async () => {
    await bootWithBundle([oneWorkerTask()]);
    const rows = await scheduleRows();
    expect(rows.slice(0, -1)).toEqual(coreRows);
    const added = rows.at(-1);
    expect(added).toMatchObject({ identifier: "test-ee-task", group: "daily" });
    expect(formatJst(added?.jstMinute ?? -1)).toBe("09:00 JST");
    expect(classifyTask("test-ee-task", rows)?.kind).toBe("cron");
    // 00:00 UTC is the last daily row on the JST clock.
    expect(rowsForGroup("daily", rows).at(-1)?.identifier).toBe("test-ee-task");
  });

  it("with a bundle: a row with a day-of-week reads as the weekly group and replays under --group weekly", async () => {
    const { cron: _cron, ...rest } = oneWorkerTask();
    await bootWithBundle([{ ...rest, name: "test-ee-weekly", cron: "0 23 * * 0 test-ee-weekly" }]);
    const rows = await scheduleRows();
    expect(rows.slice(0, -1)).toEqual(coreRows);
    expect(rows.at(-1)).toMatchObject({
      identifier: "test-ee-weekly",
      group: "weekly",
      expression: "0 23 * * 0",
    });
    expect(formatJst(rows.at(-1)?.jstMinute ?? -1)).toBe("08:00 JST");
    expect(rowsForGroup("weekly", rows).map((row) => row.identifier)).toEqual(["test-ee-weekly"]);
    const weekly = (await collectSteps(["--group", "weekly"])).steps.map((step) => step.label);
    // A weekly row's label carries its expression: the JST clock alone would hide the day.
    expect(weekly).toEqual(["test-ee-weekly (0 23 * * 0)"]);
  });

  it("with a bundle: run-task replays the bundle's row in the group and by name, before any database opens", async () => {
    await bootWithBundle([oneWorkerTask()]);
    // --group daily puts the bundle row last on the JST clock; --all keeps it inside daily, before weekly.
    const daily = (await collectSteps(["--group", "daily"])).steps.map((step) => step.label);
    expect(daily.at(-1)).toBe("test-ee-task (09:00 JST)");
    const all = (await collectSteps(["--all"])).steps.map((step) => step.label);
    expect(all.indexOf("test-ee-task (09:00 JST)")).toBe(daily.length - 1);
    expect(all.slice(daily.length).some((label) => label.startsWith("test-ee-task"))).toBe(false);
    const log = () => {};
    // The step list is built, then getDb refuses: the bundle row was accepted as a known task.
    await expect(runTaskMain({ argv: ["test-ee-task"], log })).rejects.toThrow(
      /must not be opened/,
    );
    await expect(runTaskMain({ argv: ["--group", "daily"], log })).rejects.toThrow(
      /must not be opened/,
    );
    await expect(runTaskMain({ argv: ["test-ee-task-typo"], log })).rejects.toThrow(
      /unknown task test-ee-task-typo; known: .*test-ee-task/,
    );
    expect(getDb).toHaveBeenCalledTimes(2);
    getDb.mockClear();
  });

  it("MW_EE_MODULE naming a module that cannot be imported fails the scripts with the loader's own message, before the database opens", async () => {
    resetEditionState();
    const env = { MW_EE_MODULE: "/nonexistent/path/to/an/unbuilt/module.js" };
    await expect(scheduleRows({ env })).rejects.toThrow(
      /MW_EE_MODULE is set but its module could not be imported/,
    );
    resetEditionState();
    vi.stubEnv("MW_EE_MODULE", env.MW_EE_MODULE);
    await expect(runTaskMain({ argv: ["agent:candidate_scan"], log: () => {} })).rejects.toThrow(
      /MW_EE_MODULE is set but its module could not be imported/,
    );
    expect(getDb).not.toHaveBeenCalled();
  });
});

describe("queue-prune arguments", () => {
  it("defaults to a dry run over seven days", () => {
    expect(parsePruneArgs([])).toEqual({ olderThanDays: 7, execute: false });
    expect(parsePruneArgs(["--older-than-days", "0", "--execute"])).toEqual({
      olderThanDays: 0,
      execute: true,
    });
    expect(() => parsePruneArgs(["--older-than-days=-1"])).toThrow(/usage/);
  });
});
