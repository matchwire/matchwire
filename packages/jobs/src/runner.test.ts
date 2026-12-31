import { JOB_FAN_TASK, JOB_FIT_PERSON_REJUDGE_TASK, PERSON_CYCLE_TASK } from "@matchwire/schema";
import { parseCrontab } from "graphile-worker";
import { describe, expect, it } from "vitest";
import { WORKER_CRON_MONITORS, WORKER_CRONTAB, workerRunnerOptions } from "./runner";
import { taskList } from "./tasks";

describe("workerRunnerOptions", () => {
  it("carries the resolved concurrency (default 5) alongside taskList and crontab, and leaves the stop signals to the host", () => {
    const { taskList: composed, ...options } = workerRunnerOptions(
      "postgres://example.invalid/mw",
      {},
    );
    expect(options).toEqual({
      connectionString: "postgres://example.invalid/mw",
      crontab: WORKER_CRONTAB,
      concurrency: 5,
      noHandleSignals: true,
    });
    // The core names, each task inside the worker's fold (`runner-around-job.test.ts`).
    expect(Object.keys(composed ?? {})).toEqual(Object.keys(taskList));
  });

  it("carries an env-overridden concurrency", () => {
    const options = workerRunnerOptions("postgres://example.invalid/mw", {
      MW_WORKER_CONCURRENCY: "8",
    });
    expect(options.concurrency).toBe(8);
  });

  it("propagates the hard error for an invalid MW_WORKER_CONCURRENCY", () => {
    expect(() =>
      workerRunnerOptions("postgres://example.invalid/mw", { MW_WORKER_CONCURRENCY: "0" }),
    ).toThrow(/MW_WORKER_CONCURRENCY/);
  });

  it("agent:person_cycle is registered but event-driven only — never in the crontab", () => {
    // The core crontab is every row the core schedules, so absence HERE is
    // absence from the core schedule.
    expect(WORKER_CRONTAB).not.toContain(PERSON_CYCLE_TASK);
    expect(taskList[PERSON_CYCLE_TASK]).toBeTypeOf("function");
  });

  it("agent:job_fit_person_rejudge is registered but event-driven only — never in the crontab", () => {
    // Same surface argument as the person-cycle pin above: a profile save asks
    // for the run, and the daily agent:job_fit_scan stays the only scheduled fit walk.
    expect(WORKER_CRONTAB).not.toContain(JOB_FIT_PERSON_REJUDGE_TASK);
    expect(taskList[JOB_FIT_PERSON_REJUDGE_TASK]).toBeTypeOf("function");
  });

  it("agent:job_fan is registered but event-driven only — never in the crontab", () => {
    // Same surface argument as the person-cycle pin above.
    expect(WORKER_CRONTAB).not.toContain(JOB_FAN_TASK);
    expect(taskList[JOB_FAN_TASK]).toBeTypeOf("function");
  });
});

describe("crontab priority bands (ADR-0199)", () => {
  // graphile-worker's OWN parser judges the syntax: a typo in `?priority=`
  // would crash the worker at startup, so the same reader vets it here.
  const parsed = parseCrontab(WORKER_CRONTAB);
  const priorityOf = new Map(parsed.map((item) => [item.task, item.options.priority]));

  it("the eight sweep rows parse at 10", () => {
    const sweepTasks = [
      "agent:candidate_scan",
      "agent:candidate_assess",
      "agent:candidate_execute",
      "agent:job_fit_scan",
      "agent:brief_revision_scan",
      "match:recompute_all",
      "publication:expiry_sweep",
      "publication:deliver",
    ];
    for (const task of sweepTasks) {
      expect(priorityOf.get(task), task).toBe(10);
    }
    // Anti-vacuity: every named row exists in the parsed crontab.
    for (const task of sweepTasks) expect(priorityOf.has(task), task).toBe(true);
  });

  it("the eleven maintenance rows parse at 20", () => {
    const maintenanceTasks = [
      "verification:recheck_revocation",
      "capture:partition_maintenance",
      "match:card_sweep",
      "occupation:normalize",
      "occupation:sweep_unreferenced",
      "org:signup_purge",
      "phone:verification_purge",
      "oauth:token_purge",
      "consent:sharing_end_sweep",
      "queue:exhausted_jobs",
      "storage:sweep_unnamed_files",
    ];
    for (const task of maintenanceTasks) {
      expect(priorityOf.get(task), task).toBe(20);
    }
    for (const task of maintenanceTasks) expect(priorityOf.has(task), task).toBe(true);
  });

  it("every other row carries NO priority — unclassified means graphile's default 0", () => {
    const banded = parsed.filter((item) => item.options.priority !== undefined);
    expect(banded).toHaveLength(19);
    const unbanded = parsed.filter((item) => item.options.priority === undefined);
    // The whole core crontab is 27 rows: 19 banded (8 sweep + 11 maintenance)
    // + 8 default (the minutely followers). The billing engine's rows and the
    // weekly market-benchmark scan are the EE bundle's, composed after these
    // when an EE worker starts.
    expect(parsed).toHaveLength(27);
    expect(unbanded).toHaveLength(8);
  });

  it("publication:deliver fires every five minutes, once per fire, on a queue of its own (ADR-0251)", () => {
    const row = parsed.find((item) => item.task === "publication:deliver");
    if (row === undefined) throw new Error("publication:deliver row not registered");
    expect(row.options).toMatchObject({
      priority: 10,
      maxAttempts: 1,
      queueName: "publication_deliver",
    });
    // No other row names a queue: only these fires are serialized.
    expect(parsed.filter((item) => item.options.queueName !== undefined)).toHaveLength(1);
    const at = { hour: 13, date: 4, month: 7, dow: 5 };
    for (let min = 0; min < 60; min += 1) {
      expect(row.match({ ...at, min }), `min=${min}`).toBe(min % 5 === 0);
    }
    expect(taskList["publication:deliver"]).toBeTypeOf("function");
    expect(WORKER_CRON_MONITORS["publication:deliver"]).toEqual({
      schedule: { type: "crontab", value: "*/5 * * * *" },
      checkinMargin: 5,
      maxRuntime: 5,
      timezone: "Etc/UTC",
    });
  });

  it("occupation:normalize is the one row with a retry budget — ?max=9 folds the all-failed night into 06:19 JST", () => {
    const row = parsed.find((item) => item.task === "occupation:normalize");
    if (row === undefined) throw new Error("occupation:normalize row not registered");
    expect(row.options.priority).toBe(20);
    expect(row.options.maxAttempts).toBe(9);
    // Two rows state an attempt count: this one's budget, and the publication
    // delivery's single attempt (its next fire is the retry).
    expect(
      parsed
        .filter((item) => item.options.maxAttempts !== undefined)
        .map((item) => [item.task, item.options.maxAttempts]),
    ).toEqual([
      ["publication:deliver", 1],
      ["occupation:normalize", 9],
    ]);
    // 20:00 UTC = 05:00 JST, once a day.
    const day = { date: 4, month: 7, dow: 5 };
    for (let hour = 0; hour < 24; hour += 1) {
      for (const min of [0, 30]) {
        expect(row.match({ ...day, hour, min }), `hour=${hour} min=${min}`).toBe(
          hour === 20 && min === 0,
        );
      }
    }
  });

  it("occupation:sweep_unreferenced fires at 20:30 UTC = 05:30 JST only — after the tidy, before the brief-revision net", () => {
    const row = parsed.find((item) => item.task === "occupation:sweep_unreferenced");
    if (row === undefined) throw new Error("occupation:sweep_unreferenced row not registered");
    const day = { date: 4, month: 7, dow: 5 };
    for (let hour = 0; hour < 24; hour += 1) {
      for (let min = 0; min < 60; min += 1) {
        expect(row.match({ ...day, hour, min }), `hour=${hour} min=${min}`).toBe(
          hour === 20 && min === 30,
        );
      }
    }
  });
});

describe("cron monitors", () => {
  // The margins are how long Sentry waits before it calls a night missed or
  // overrun; a margin that drifts silently hides a failed night.
  it("the morning execution run and the two occupation nights keep their check-in margins", () => {
    expect(WORKER_CRON_MONITORS["agent:candidate_execute"]).toEqual({
      schedule: { type: "crontab", value: "30 22 * * *" },
      checkinMargin: 60,
      maxRuntime: 60,
      timezone: "Etc/UTC",
    });
    expect(WORKER_CRON_MONITORS["occupation:normalize"]).toEqual({
      schedule: { type: "crontab", value: "0 20 * * *" },
      checkinMargin: 60,
      maxRuntime: 30,
      timezone: "Etc/UTC",
    });
    expect(WORKER_CRON_MONITORS["occupation:sweep_unreferenced"]).toEqual({
      schedule: { type: "crontab", value: "30 20 * * *" },
      checkinMargin: 60,
      maxRuntime: 30,
      timezone: "Etc/UTC",
    });
  });
});
