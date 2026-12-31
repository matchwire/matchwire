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
import { NOTIFICATION_EVENT_VERSION, type NotificationEvent } from "@matchwire/schema";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { coreChannels, defaultChannels } from "./notification-channels";
import { publishNotification } from "./notifications";
import { notificationDeliveries, organizations } from "./schema";
import { createTestDb, first, seedJob, type TestDb, truncateAll } from "./testing/harness";

const METADATA = { name: "@matchwire/db-notification-channels-fixture", version: "0.0.1" };

let t: TestDb;
let organizationId: string;
let jobId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "channel organization" }).returning(),
  ).id;
  jobId = await seedJob(t.db, organizationId);
});
afterEach(() => {
  resetEditionState();
});

function jobEvent(): NotificationEvent {
  return {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    addressedTo: "staff",
    kind: "job_published",
    organizationId,
    recipientToken: crypto.randomUUID(),
    subject: { kind: "job", ref: jobId },
    occurredAt: new Date(),
  };
}

describe("a fake EE module's channel under the free name", () => {
  it("is consulted and delivered to with the publish's own handle, and writes one channel = 'webhook' row beside in_app", async () => {
    const fake = oneNotificationChannel({ name: "webhook" });
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(notificationChannelBundleSlot, [fake]);
    });
    const channels = defaultChannels();
    expect(channels).not.toBe(coreChannels());
    expect(channels.map((channel) => channel.name)).toEqual([
      ...coreChannels().map((channel) => channel.name),
      "webhook",
    ]);
    expect(channels.at(-1)).toBe(fake);

    const result = await publishNotification(t.db, jobEvent(), defaultChannels());
    expect(result.status).toBe("published");
    const rows = await t.db.select().from(notificationDeliveries);
    expect(rows.map((row) => row.channel).sort()).toEqual(["in_app", "webhook"]);
    const webhookRow = rows.find((row) => row.channel === "webhook");
    expect(webhookRow?.jobId).toBe(jobId);

    expect(fake.calls.map((call) => call.method)).toEqual(["participates", "deliver"]);
    const [participates, deliver] = fake.calls;
    if (participates === undefined || deliver === undefined) throw new Error("two calls");
    expect((participates.argument as NotificationEvent).kind).toBe("job_published");
    expect((deliver.argument as { id: string }).id).toBe(webhookRow?.id);
    // The same handle the publish rode: a channel that writes its own rows
    // commits with the delivery row, as the EE module's channel does.
    expect(participates.db).toBe(t.db);
    expect(deliver.db).toBe(t.db);
  });

  it("answering false from participates writes no row for the channel", async () => {
    const fake = oneNotificationChannel({ name: "webhook", participates: async () => false });
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(notificationChannelBundleSlot, [fake]);
    });
    const result = await publishNotification(t.db, jobEvent(), defaultChannels());
    expect(result.status).toBe("published");
    const rows = await t.db.select().from(notificationDeliveries);
    expect(rows.map((row) => row.channel)).toEqual(["in_app"]);
    expect(fake.calls.map((call) => call.method)).toEqual(["participates"]);
  });
});

describe("nothing registered", () => {
  it("defaultChannels() is the core list itself, and a publish writes no channel = 'webhook' row", async () => {
    await loadEdition({ env: {} });
    expect(defaultChannels()).toBe(coreChannels());
    expect(coreChannels().map((channel) => channel.name)).not.toContain("webhook");
    const result = await publishNotification(t.db, jobEvent(), defaultChannels());
    expect(result.status).toBe("published");
    const rows = await t.db.select().from(notificationDeliveries);
    expect(rows.map((row) => row.channel)).toEqual(["in_app"]);
  });
});
