import {
  editionMetadataSlot,
  loadEdition,
  notificationChannelBundleSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneNotificationChannel,
  resetEditionState,
} from "@matchwire/edition/testing";
import type { NotificationChannel } from "@matchwire/schema";
import { afterEach, describe, expect, it } from "vitest";
import { composeChannels, coreChannels, defaultChannels } from "./notification-channels";
import { inAppChannel } from "./notifications";

const METADATA = { name: "@matchwire/db-notification-channels-test", version: "0.0.1" };

/** A core list for the pure function: two channels under names a module may not take. */
const CORE: readonly NotificationChannel[] = [
  { name: "in_app", deliver: async () => {} },
  { name: "email", deliver: async () => {} },
];

/** A well-formed entry under `webhook`, a name the vocabulary lists and `CORE` does not take. */
function entry(fields: Partial<Record<"name" | "participates" | "deliver", unknown>> = {}) {
  return { name: "webhook", deliver: async () => {}, ...fields };
}

afterEach(() => {
  resetEditionState();
});

describe("coreChannels", () => {
  it("is the five core channels in delivery order, in_app first, one frozen array per process; the job's webhook channel is the EE module's", () => {
    const channels = coreChannels();
    expect(channels.map((channel) => channel.name)).toEqual([
      "in_app",
      "email",
      "push",
      "person_webhook",
      "sms",
    ]);
    // The cycle guard: built on the first call, the list holds the channel
    // itself, never the `undefined` a half-initialized module would hand it.
    expect(channels[0]).toBe(inAppChannel);
    expect(channels.every((channel) => typeof channel?.deliver === "function")).toBe(true);
    expect(Object.isFrozen(channels)).toBe(true);
    expect(coreChannels()).toBe(channels);
  });
});

describe("composeChannels", () => {
  it("an empty bundle answers the core list itself", () => {
    expect(composeChannels(CORE, [])).toBe(CORE);
  });

  it("the bundle's entries go after the core, in the bundle's order, in a new frozen array", () => {
    const first = entry();
    const second = { name: "push", deliver: async () => {} };
    const composed = composeChannels(CORE, [first, second]);
    expect(composed).not.toBe(CORE);
    expect(composed).toHaveLength(4);
    expect(composed[0]).toBe(CORE[0]);
    expect(composed[1]).toBe(CORE[1]);
    expect(composed[2]).toBe(first);
    expect(composed[3]).toBe(second);
    expect(Object.isFrozen(composed)).toBe(true);
    expect(CORE).toHaveLength(2);
  });

  it("an entry whose participates is left out passes: the channel takes every event", () => {
    expect(composeChannels(CORE, [entry()])).toHaveLength(3);
  });

  describe("refuses the bundle whole, naming the entry", () => {
    it("an entry that is not an object with a name the vocabulary lists", () => {
      expect(() => composeChannels(CORE, [entry(), "webhook"])).toThrow(
        /Notification channel slot "notification-channels" carries an entry \(item 1\) whose name is not one the vocabulary lists — `name` is one of "in_app", "webhook", "email", "push", "person_webhook", "sms"\./,
      );
      expect(() => composeChannels(CORE, [entry({ name: "slack" })])).toThrow(
        /\(item 0\) whose name is not one the vocabulary lists/,
      );
      expect(() => composeChannels(CORE, [entry({ name: undefined })])).toThrow(
        /\(item 0\) whose name is not one the vocabulary lists/,
      );
      expect(() => composeChannels(CORE, [null])).toThrow(
        /\(item 0\) whose name is not one the vocabulary lists/,
      );
    });

    it("a name a core channel takes", () => {
      expect(() => composeChannels(CORE, [entry(), entry({ name: "email" })])).toThrow(
        /registers "email" \(item 1\), a name a core channel takes — a channel name belongs to exactly one channel\./,
      );
    });

    it("a name the bundle carries twice", () => {
      expect(() => composeChannels(CORE, [entry(), entry()])).toThrow(
        /registers "webhook" twice \(item 1\) — a channel name belongs to exactly one channel\./,
      );
    });

    it("a deliver that is not a function", () => {
      expect(() => composeChannels(CORE, [entry({ deliver: "later" })])).toThrow(
        /carries "webhook" \(item 0\) without a deliver function — `deliver` dispatches one committed delivery row\./,
      );
      expect(() => composeChannels(CORE, [{ name: "webhook" }])).toThrow(
        /carries "webhook" \(item 0\) without a deliver function/,
      );
    });

    it("a participates that is neither a function nor left out", () => {
      expect(() => composeChannels(CORE, [entry({ participates: true })])).toThrow(
        /carries "webhook" \(item 0\) whose participates is neither a function nor left out — `participates` answers whether the channel takes an event\./,
      );
      expect(() => composeChannels(CORE, [entry({ participates: null })])).toThrow(
        /\(item 0\) whose participates is neither a function nor left out/,
      );
    });

    it("a sparse slot is an entry too", () => {
      const bundle: unknown[] = [];
      bundle[1] = entry();
      expect(() => composeChannels(CORE, bundle)).toThrow(/\(item 0\) whose name is not one/);
    });

    it("every refusal says the bundle is refused whole", () => {
      expect(() => composeChannels(CORE, [entry({ name: "email" })])).toThrow(
        /The bundle is refused whole: fix the EE module's registration\.$/,
      );
    });
  });
});

describe("defaultChannels", () => {
  it("community: the core list itself", async () => {
    // The lane's setup file booted community too; the reset after each case
    // means this case boots its own, pinned with an empty env.
    await loadEdition({ env: {} });
    expect(defaultChannels()).toBe(coreChannels());
  });

  it("a fake EE that registers the empty bundle: the core list itself", async () => {
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(notificationChannelBundleSlot, []);
    });
    expect(defaultChannels()).toBe(coreChannels());
  });

  it("a fake EE whose entry takes a core channel's name: refused at the read, naming the entry", async () => {
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(notificationChannelBundleSlot, [oneNotificationChannel({ name: "sms" })]);
    });
    expect(() => defaultChannels()).toThrow(
      /registers "sms" \(item 0\), a name a core channel takes/,
    );
  });

  it("a fake EE under the free name, webhook, comes after the core channels (end to end in the integration lane)", async () => {
    const fake = oneNotificationChannel({ name: "webhook" });
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(notificationChannelBundleSlot, [fake]);
    });
    const channels = defaultChannels();
    expect(channels).toHaveLength(6);
    expect(channels.slice(0, 5)).toEqual([...coreChannels()]);
    expect(channels[5]).toBe(fake);
    expect(defaultChannels()).toEqual(channels);
  });
});
