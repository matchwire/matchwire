import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The worker host's check-ins under a module that scheduled a task: the
 * monitors are composed by the real `@matchwire/jobs` from the booted edition,
 * and a completed job is looked up in that composed table — the core rows and
 * the bundle's alike. Only the runner (no database here) and the Sentry SDK
 * are stand-ins.
 */

const { events, fake, bootFakeEdition } = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  const { editionMetadataSlot, workerTaskBundleSlot } = await import("@matchwire/edition");
  const { loadInlineEdition, oneWorkerTask } = await import("@matchwire/edition/testing");
  const fake = oneWorkerTask();
  return {
    events: new EventEmitter(),
    fake,
    bootFakeEdition: async (): Promise<void> => {
      await loadInlineEdition((registry) => {
        registry.register(editionMetadataSlot, {
          name: "@matchwire/worker-edition-tasks-test",
          version: "0.0.1",
        });
        registry.register(workerTaskBundleSlot, [fake]);
      });
    },
  };
});

vi.mock("@matchwire/jobs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/jobs")>();
  return {
    ...actual,
    buildWorkerCronMonitors: vi.fn(actual.buildWorkerCronMonitors),
    runWorker: vi.fn(async () => ({ events, promise: Promise.resolve(), addJob: vi.fn() })),
    bootstrapMatchRecompute: vi.fn(async () => ({ enqueued: false })),
  };
});
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
  waitForCoreMigrations: vi.fn(async () => {}),
}));
vi.mock("@matchwire/observability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/observability")>()),
  startObservability: vi.fn(),
  shutdownObservability: vi.fn(),
}));
vi.mock("@sentry/node", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  captureCheckIn: vi.fn(),
}));
vi.mock("./edition-boot", () => ({ bootEdition: vi.fn(bootFakeEdition) }));
vi.mock("./edition-migrations", () => ({ waitForEditionMigrations: vi.fn(async () => {}) }));

import { resetEditionState } from "@matchwire/edition/testing";
import { buildWorkerCronMonitors, runWorker, workerCronMonitorSlug } from "@matchwire/jobs";
import * as Sentry from "@sentry/node";
import { bootEdition } from "./edition-boot";

const FAKE_MONITOR = {
  schedule: { type: "crontab", value: "0 0 * * *" },
  checkinMargin: 60,
  maxRuntime: 30,
  timezone: "Etc/UTC",
};

function complete(taskIdentifier: string, error?: unknown): void {
  vi.mocked(Sentry.captureCheckIn).mockClear();
  events.emit("job:complete", { job: { task_identifier: taskIdentifier }, error });
}

beforeAll(async () => {
  await import("./worker");
});

afterAll(() => {
  resetEditionState();
});

describe("worker check-ins under a bundle that scheduled a task", () => {
  it("composes the monitors once, after the edition boot and before the runner", () => {
    expect(buildWorkerCronMonitors).toHaveBeenCalledExactlyOnceWith();
    const bootOrder = vi.mocked(bootEdition).mock.invocationCallOrder[0];
    const monitorsOrder = vi.mocked(buildWorkerCronMonitors).mock.invocationCallOrder[0];
    const runOrder = vi.mocked(runWorker).mock.invocationCallOrder[0];
    expect(bootOrder ?? Number.NaN).toBeLessThan(monitorsOrder ?? Number.NaN);
    expect(monitorsOrder ?? Number.NaN).toBeLessThan(runOrder ?? Number.NaN);
    // Not vacuous: the composed table is the real one, bundle row included.
    const composed = vi.mocked(buildWorkerCronMonitors).mock.results[0]?.value;
    expect(Object.keys(composed).length).toBeGreaterThan(20);
    expect(composed[fake.name]).toEqual(FAKE_MONITOR);
  });

  it("a completed bundle task checks in under its own slug with the composed monitor", () => {
    complete(fake.name);
    expect(Sentry.captureCheckIn).toHaveBeenCalledExactlyOnceWith(
      { monitorSlug: "test-ee-task", status: "ok" },
      FAKE_MONITOR,
    );
  });

  it("a bundle task that completed with an error checks in as an error", () => {
    complete(fake.name, new Error("the task threw"));
    expect(Sentry.captureCheckIn).toHaveBeenCalledExactlyOnceWith(
      { monitorSlug: "test-ee-task", status: "error" },
      FAKE_MONITOR,
    );
  });

  it("a completed core task still checks in, its slug made by the same function", () => {
    const composed = vi.mocked(buildWorkerCronMonitors).mock.results[0]?.value;
    const coreName = Object.keys(composed).find((name) => name.includes(":"));
    if (coreName === undefined) throw new Error("no core monitor carries a ':' in its name");
    complete(coreName);
    expect(Sentry.captureCheckIn).toHaveBeenCalledExactlyOnceWith(
      { monitorSlug: workerCronMonitorSlug(coreName), status: "ok" },
      composed[coreName],
    );
    expect(workerCronMonitorSlug(coreName)).not.toContain(":");
  });

  it.each(["test-ee-never-scheduled", "toString", "constructor", "__proto__"])(
    "a completed task with no monitor sends nothing: %s",
    (name) => {
      complete(name);
      expect(Sentry.captureCheckIn).not.toHaveBeenCalled();
    },
  );

  it("every completion above was looked up in the table composed at boot — it was never composed again", () => {
    expect(buildWorkerCronMonitors).toHaveBeenCalledOnce();
  });
});
