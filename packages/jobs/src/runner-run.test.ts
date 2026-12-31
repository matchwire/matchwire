import {
  type EditionRegistry,
  editionMetadataSlot,
  workerTaskBundleSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneWorkerTask, resetEditionState } from "@matchwire/edition/testing";
import { type JobHelpers, run } from "graphile-worker";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWorker, WORKER_CRONTAB } from "./runner";

/**
 * `runWorker` hands graphile-worker's `run()` the composed options, and a
 * bundle it refuses stops it before `run()` is reached — the worker process
 * ends with no runner rather than with one that polls a schedule the module
 * did not register.
 */

vi.mock("graphile-worker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("graphile-worker")>()),
  run: vi.fn(async () => ({ stub: "runner" })),
}));

const METADATA = { name: "@matchwire/runner-run-test", version: "0.0.1" };

async function bootWithBundle(bundle: readonly unknown[]): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(workerTaskBundleSlot, bundle as readonly { name: string; task: unknown }[]);
  });
}

beforeEach(() => {
  vi.stubEnv("DATABASE_URL", "postgres://example.invalid/mw");
  vi.mocked(run).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetEditionState();
});

describe("runWorker", () => {
  it("starts the runner on the composed task list and crontab", async () => {
    const fake = oneWorkerTask();
    await bootWithBundle([fake]);
    await expect(runWorker()).resolves.toEqual({ stub: "runner" });
    expect(run).toHaveBeenCalledOnce();
    const options = vi.mocked(run).mock.calls[0]?.[0];
    const payload = { marker: "runner-run" };
    const helpers = { job: { id: "1" } } as unknown as JobHelpers;
    await options?.taskList?.["test-ee-task"]?.(payload, helpers);
    expect(fake.calls).toEqual([{ payload, helpers }]);
    expect(options?.crontab).toBe(`${WORKER_CRONTAB}\n0 0 * * * test-ee-task`);
  });

  it.each([
    ["an entry with no task function", [{ name: "test-ee-broken" }]],
    ["a schedule with no monitor", [{ ...oneWorkerTask(), monitor: undefined }]],
    [
      "two rows under one identifier",
      [
        { ...oneWorkerTask(), name: "test-ee-a", cron: "0 0 * * * test-ee-a" },
        { ...oneWorkerTask(), name: "test-ee-b", cron: "5 0 * * * test-ee-b ?id=test-ee-a" },
      ],
    ],
  ])("never reaches run() under a refused bundle: %s", async (_label, bundle) => {
    await bootWithBundle(bundle);
    await expect(runWorker()).rejects.toThrow('Worker task slot "worker-tasks"');
    expect(run).not.toHaveBeenCalled();
  });
});
