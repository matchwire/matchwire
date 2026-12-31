import {
  installNotificationKinds,
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publishNotification } from "./notifications";
import { createPersonWebhookChannel } from "./person-webhook-channel";
import { notificationDeliveries, organizations } from "./schema";
import { createTestDb, first, seedJob, type TestDb, truncateAll } from "./testing/harness";

/**
 * The publish seam with notification kinds added beside the core ones. The
 * additions are fixed from the first read on, so this state has a file of its
 * own; the seam with nothing added is ./notifications.integration.test.ts,
 * where an added kind's name is refused like any unknown one.
 */

const displayName = { en: "Test", ja: "テスト", "zh-Hans": "测试", "zh-Hant": "測試" };

installNotificationKinds([
  {
    kind: "test_added_kind",
    workClass: "announcement",
    subjectKind: "job",
    description: "a kind a test added, about one job.",
    displayName,
  },
  {
    kind: "test_added_record_kind",
    workClass: "deadline",
    subjectKind: "test_added_record",
    description: "a kind a test added, about a record of its own.",
    subjectDescription: "a record a test added — never person data.",
    displayName,
  },
]);

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  // truncateAll covers app tables only — drain the queue the webhook fan-out enqueues into.
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "an organization" }).returning(),
  ).id;
});

/** An event of an added kind; the core program's types do not know the words, hence the cast. */
function addedEvent(kind: string, subject: { kind: string; ref: string }): NotificationEvent {
  return {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    addressedTo: "staff",
    kind,
    organizationId,
    recipientToken: crypto.randomUUID(),
    subject,
    occurredAt: new Date(),
  } as unknown as NotificationEvent;
}

describe("publishNotification with added kinds", () => {
  it("writes the delivery row of an added kind about a job, on that job's axis", async () => {
    const jobId = await seedJob(t.db, organizationId);
    const result = await publishNotification(
      t.db,
      addedEvent("test_added_kind", { kind: "job", ref: jobId }),
    );
    expect(result.status).toBe("published");
    const row = first(await t.db.select().from(notificationDeliveries));
    expect(row).toMatchObject({
      kind: "test_added_kind",
      channel: "in_app",
      subjectKind: "job",
      subjectRef: jobId,
      jobId,
      organizationId,
    });
  });

  it("writes the row of a kind about a subject of the module's own, which belongs to no job", async () => {
    const ref = crypto.randomUUID();
    const result = await publishNotification(
      t.db,
      addedEvent("test_added_record_kind", { kind: "test_added_record", ref }),
    );
    expect(result.status).toBe("published");
    const row = first(await t.db.select().from(notificationDeliveries));
    expect(row).toMatchObject({
      kind: "test_added_record_kind",
      subjectKind: "test_added_record",
      subjectRef: ref,
      jobId: null,
    });
  });

  it("holds an added kind to the subject it was added with", async () => {
    await expect(
      publishNotification(
        t.db,
        addedEvent("test_added_kind", { kind: "organization", ref: organizationId }),
      ),
    ).rejects.toThrow(/kind "test_added_kind" requires a job subject, got organization/);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("the person-webhook channel takes no part in an added kind's event, before any database read", async () => {
    const channel = createPersonWebhookChannel(() => {
      throw new Error("the channel reached for the database");
    });
    const jobId = await seedJob(t.db, organizationId);
    const event = addedEvent("test_added_kind", { kind: "job", ref: jobId });
    // `null` is "no handle threaded": a database read would go to the throwing getter.
    expect(await channel.participates?.(event, null)).toBe(false);
    const result = await publishNotification(t.db, event, [channel]);
    expect(result).toEqual({ status: "published", deliveries: [] });
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });
});
