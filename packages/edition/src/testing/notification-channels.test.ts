import { afterEach, describe, expect, it } from "vitest";
import { getExtensionBundle, hasExtension } from "../registry";
import { editionMetadataSlot } from "../slots/metadata";
import { notificationChannelBundleSlot } from "../slots/notification-channels";
import { loadInlineEdition, oneNotificationChannel, resetEditionState } from "../testing";

const METADATA = { name: "@matchwire/testing-notification-channels-test", version: "0.0.1" };

afterEach(() => {
  resetEditionState();
});

describe("oneNotificationChannel", () => {
  it("carries the caller's name, two methods and an empty call record", () => {
    const { participates, deliver, calls, ...declared } = oneNotificationChannel({
      name: "webhook",
    });
    expect(declared).toEqual({ name: "webhook" });
    expect(typeof participates).toBe("function");
    expect(typeof deliver).toBe("function");
    expect(calls).toEqual([]);
  });

  it("is a plain object", () => {
    const fake = oneNotificationChannel({ name: "webhook" });
    expect(Object.getPrototypeOf(fake)).toBe(Object.prototype);
    expect(Object.keys(fake).sort()).toEqual(["calls", "deliver", "name", "participates"]);
  });

  it("left to its defaults, participates answers true and deliver resolves to nothing, both recorded in call order", async () => {
    const fake = oneNotificationChannel({ name: "webhook" });
    const event = { kind: "job_published" };
    const delivery = { id: "d1" };
    const db = { handle: true };
    expect(await fake.participates(event, db)).toBe(true);
    expect(await fake.deliver(delivery, db)).toBeUndefined();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]).toEqual({ method: "participates", argument: event, db });
    expect(fake.calls[0]?.argument).toBe(event);
    expect(fake.calls[1]).toEqual({ method: "deliver", argument: delivery, db });
    expect(fake.calls[1]?.db).toBe(db);
  });

  it("answers what the caller handed in, still recording", async () => {
    const seen: unknown[] = [];
    const fake = oneNotificationChannel({
      name: "webhook",
      participates: async (event) => event === "yes",
      deliver: async (delivery) => {
        seen.push(delivery);
      },
    });
    expect(await fake.participates("yes", null)).toBe(true);
    expect(await fake.participates("no", null)).toBe(false);
    await fake.deliver("row", null);
    expect(seen).toEqual(["row"]);
    expect(fake.calls.map((call) => call.method)).toEqual([
      "participates",
      "participates",
      "deliver",
    ]);
  });

  it("each call returns a different object with its own call record", async () => {
    const one = oneNotificationChannel({ name: "webhook" });
    const other = oneNotificationChannel({ name: "webhook" });
    expect(one).not.toBe(other);
    expect(one.calls).not.toBe(other.calls);
    await one.deliver({}, {});
    expect(one.calls).toHaveLength(1);
    expect(other.calls).toHaveLength(0);
  });

  it("plugged in: the notification channel slot holds that very item", async () => {
    const fake = oneNotificationChannel({ name: "webhook" });
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(notificationChannelBundleSlot, [fake]);
    });
    expect(hasExtension(notificationChannelBundleSlot)).toBe(true);
    expect(getExtensionBundle(notificationChannelBundleSlot)).toHaveLength(1);
    expect(getExtensionBundle(notificationChannelBundleSlot)[0]).toBe(fake);
  });
});
