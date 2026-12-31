import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { run, type Runner, type RunnerOptions } from "graphile-worker";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type CronMinuteLost, type JobFetchStall, watchRunnerFailures } from "./runner-failures";

/**
 * The watcher on a real Graphile Worker runner against a real queue. Each
 * failure is produced the way it happens in production — a value the queue's
 * own check constraints refuse — and the runner keeps running through it, which
 * is why the watcher is the only thing that tells.
 */

const TOO_LONG = "x".repeat(129);

let t: TestDb;
let runner: Runner | undefined;

beforeAll(async () => {
  t = await createTestDb();
});

afterEach(async () => {
  vi.useRealTimers();
  await runner?.stop();
  runner = undefined;
});

afterAll(async () => {
  await t.drop();
});

async function start(options: Omit<RunnerOptions, "connectionString">, stallMs = 300) {
  const stalls: JobFetchStall[] = [];
  const lost: CronMinuteLost[] = [];
  runner = await run({
    connectionString: t.url,
    concurrency: 1,
    pollInterval: 100,
    noHandleSignals: true,
    ...options,
  });
  watchRunnerFailures(
    runner.events,
    {
      onJobFetchStalled: (stall) => stalls.push(stall),
      onJobFetchRecovered: () => {},
      onCronMinuteLost: (minute) => lost.push(minute),
    },
    { stallMs },
  );
  return { stalls, lost };
}

/**
 * Pretend the wall clock is just short of a minute, so the cron loop fires
 * within a second. The minute is one to two minutes ahead of the database's
 * clock on purpose: a job added for it has a `run_at` the database still sees
 * as the future, so the running worker leaves it in the queue and the queue
 * assertions below read what the cron added.
 */
function justBeforeAMinute(): Date {
  const next = new Date(Math.ceil((Date.now() + 1_000) / 60_000) * 60_000 + 60_000);
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true, now: next.getTime() - 800 });
  return next;
}

async function queuedTasks(): Promise<string[]> {
  const result = await t.db.execute(
    sql`SELECT task_identifier AS task FROM graphile_worker.jobs ORDER BY task_identifier`,
  );
  return (result.rows as Array<{ task: string }>).map(({ task }) => task);
}

describe("a worker that can never fetch a job", () => {
  it("a task name longer than the queue stores keeps every fetch failing, and the streak is reported", async () => {
    const { stalls } = await start({ taskList: { [TOO_LONG]: async () => {} } });
    await vi.waitFor(() => expect(stalls).toHaveLength(1), { timeout: 10_000, interval: 50 });
    expect(stalls[0]?.workerId).toEqual(expect.any(String));
    expect(String(stalls[0]?.error)).toContain("check constraint");
    expect(stalls[0]?.failingForMs).toBeGreaterThanOrEqual(300);
  });
});

describe("a recurring minute the queue refuses", () => {
  it("a row whose queue name is too long loses the minute for every row in it, and the minute is reported", async () => {
    const minute = justBeforeAMinute();
    const { lost } = await start({
      taskList: { core_row: async () => {}, bundle_row: async () => {} },
      crontab: `* * * * * core_row\n* * * * * bundle_row ?queue=${TOO_LONG}`,
    });
    await vi.waitFor(() => expect(lost).toHaveLength(1), { timeout: 10_000, interval: 50 });
    expect(lost[0]).toEqual({ at: minute, tasks: ["core_row", "bundle_row"] });
    expect(await queuedTasks()).toEqual([]);
  });

  // The control for the queue assertion above, and a smoke check; the unit
  // tests own the pairing of `cron:schedule` with `cron:scheduled`.
  it("a minute the queue takes reports nothing", async () => {
    const minute = justBeforeAMinute();
    const scheduled: number[] = [];
    const { lost } = await start({
      taskList: { core_row: async () => {} },
      crontab: "* * * * * core_row",
    });
    runner?.events.on("cron:scheduled", ({ timestamp }) => scheduled.push(timestamp));
    await vi.waitFor(() => expect(scheduled).toEqual([minute.getTime()]), {
      timeout: 10_000,
      interval: 50,
    });
    expect(lost).toEqual([]);
    expect(await queuedTasks()).toEqual(["core_row"]);
  });
});
