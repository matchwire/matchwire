import { describe, expect, it, vi } from "vitest";

/**
 * A worker task bundle `@matchwire/jobs` refuses stops the worker
 * process: the entrypoint's first read of the bundle throws the bundle's own
 * sentence, before the process waits on migrations and before any runner
 * exists. The refusal is the real `@matchwire/jobs`'; only the runner (no
 * database here) is a stand-in.
 */

const { bootBrokenEdition } = await vi.hoisted(async () => {
  const { editionMetadataSlot, workerTaskBundleSlot } = await import("@matchwire/edition");
  const { loadInlineEdition, oneWorkerTask } = await import("@matchwire/edition/testing");
  return {
    bootBrokenEdition: async (): Promise<void> => {
      await loadInlineEdition((registry) => {
        registry.register(editionMetadataSlot, {
          name: "@matchwire/worker-edition-tasks-refused-test",
          version: "0.0.1",
        });
        // A schedule with no monitor: a recurring task nobody would be told has stopped.
        registry.register(workerTaskBundleSlot, [{ ...oneWorkerTask(), monitor: undefined }]);
      });
    },
  };
});

vi.mock("@matchwire/jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/jobs")>()),
  runWorker: vi.fn(),
  bootstrapMatchRecompute: vi.fn(),
}));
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
vi.mock("./edition-boot", () => ({ bootEdition: vi.fn(bootBrokenEdition) }));
vi.mock("./edition-migrations", () => ({ waitForEditionMigrations: vi.fn(async () => {}) }));

import { waitForCoreMigrations } from "@matchwire/db";
import { resetEditionState } from "@matchwire/edition/testing";
import { runWorker, workerRunnerOptions } from "@matchwire/jobs";
import { bootEdition } from "./edition-boot";

describe("worker entrypoint under a refused task bundle", () => {
  it("throws the bundle's refusal after the edition boot, with no migration wait and no runner", async () => {
    const boot = await import("./worker").then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      expect(bootEdition).toHaveBeenCalledOnce();
      expect(boot).toBeInstanceOf(Error);
      const message = (boot as Error).message;
      expect(message).toContain('Worker task slot "worker-tasks"');
      expect(message).toContain("`cron` comes with `monitor`");
      // The same sentence the runner options would have thrown.
      expect(() => workerRunnerOptions("postgres://example.invalid/mw", {})).toThrow(message);
      expect(waitForCoreMigrations).not.toHaveBeenCalled();
      expect(runWorker).not.toHaveBeenCalled();
    } finally {
      resetEditionState();
    }
  });
});
