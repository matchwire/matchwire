import { afterEach, describe, expect, it } from "vitest";
import { getExtensionBundle, hasExtension } from "../registry";
import { workerTaskBundleSlot } from "../slots/jobs";
import { editionMetadataSlot } from "../slots/metadata";
import { loadInlineEdition, oneWorkerTask, resetEditionState } from "../testing";

const METADATA = { name: "@matchwire/testing-jobs-test", version: "0.0.1" };

afterEach(() => {
  resetEditionState();
});

describe("oneWorkerTask", () => {
  it("is named test-ee-task: daily at 00:00 UTC, with a 60-minute margin and a 30-minute runtime", () => {
    const { task, calls, ...declared } = oneWorkerTask();
    expect(declared).toEqual({
      name: "test-ee-task",
      cron: "0 0 * * * test-ee-task",
      monitor: { checkinMargin: 60, maxRuntime: 30 },
    });
    expect(typeof task).toBe("function");
    expect(calls).toEqual([]);
  });

  it("is a plain object, so a destructuring takes the schedule off", () => {
    const fake = oneWorkerTask();
    expect(Object.getPrototypeOf(fake)).toBe(Object.prototype);
    const { cron, monitor, ...enqueuedOnly } = fake;
    expect(cron).toBe("0 0 * * * test-ee-task");
    expect(monitor).toEqual({ checkinMargin: 60, maxRuntime: 30 });
    expect(Object.keys(enqueuedOnly).sort()).toEqual(["calls", "name", "task"]);
    expect(enqueuedOnly.task).toBe(fake.task);
    expect(enqueuedOnly.calls).toBe(fake.calls);
  });

  it("task resolves to nothing and records { payload, helpers } in call order", async () => {
    const fake = oneWorkerTask();
    const firstPayload = { n: 1 };
    const firstHelpers = { job: "first" };
    const secondPayload = { n: 2 };
    const secondHelpers = { job: "second" };
    expect(await fake.task(firstPayload, firstHelpers)).toBeUndefined();
    expect(await fake.task(secondPayload, secondHelpers)).toBeUndefined();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]?.payload).toBe(firstPayload);
    expect(fake.calls[0]?.helpers).toBe(firstHelpers);
    expect(fake.calls[1]?.payload).toBe(secondPayload);
    expect(fake.calls[1]?.helpers).toBe(secondHelpers);
  });

  it("each call returns a different object with its own call record", async () => {
    const one = oneWorkerTask();
    const other = oneWorkerTask();
    expect(one).not.toBe(other);
    expect(one.calls).not.toBe(other.calls);
    await one.task({}, {});
    expect(one.calls).toHaveLength(1);
    expect(other.calls).toHaveLength(0);
  });

  it("plugged in: the worker task slot holds that very item", async () => {
    const fake = oneWorkerTask();
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(workerTaskBundleSlot, [fake]);
    });
    expect(hasExtension(workerTaskBundleSlot)).toBe(true);
    expect(getExtensionBundle(workerTaskBundleSlot)).toHaveLength(1);
    expect(getExtensionBundle(workerTaskBundleSlot)[0]).toBe(fake);
  });
});
