import {
  listNotificationDeliveriesPage,
  notificationDeliveries,
  organizations,
  publishNotification,
} from "@matchwire/db";
import { createTestDb, first, seedJob, type TestDb, truncateAll } from "@matchwire/db/testing";
import { resetEditionState } from "@matchwire/edition/testing";
import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
  notificationDeliveryEntrySchema,
  notificationKindMeaning,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootEdition } from "./edition-boot";

/**
 * The publish seam of a process booted with an EE module that adds a
 * notification kind, against a real database: `bootEdition()` is the only
 * thing this file does to make the kind known. The same event in a process
 * that added nothing is refused by the seam's input contract
 * (`@matchwire/db`'s notifications.integration.test.ts).
 */

const FIXTURE_URL = new URL("./testing/edition-notification-kinds-fixture.mjs", import.meta.url)
  .href;

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  resetEditionState();
  vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
  vi.spyOn(console, "info").mockImplementation(() => {});
  await bootEdition();
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
  resetEditionState();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "an organization" }).returning(),
  ).id;
});

describe("publishNotification after a boot that added test_ee_kind", () => {
  it("writes the delivery row, on the job's axis, and the delivery log reads it back as a valid entry", async () => {
    const jobId = await seedJob(t.db, organizationId);
    // The core program's types do not know the added kind, hence the cast.
    const event = {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "staff",
      kind: "test_ee_kind",
      organizationId,
      recipientToken: crypto.randomUUID(),
      subject: { kind: "job", ref: jobId },
      occurredAt: new Date(),
    } as unknown as NotificationEvent;

    const result = await publishNotification(t.db, event);
    expect(result.status).toBe("published");
    expect(first(await t.db.select().from(notificationDeliveries))).toMatchObject({
      kind: "test_ee_kind",
      channel: "in_app",
      subjectKind: "job",
      subjectRef: jobId,
      jobId,
      organizationId,
    });

    const page = await listNotificationDeliveriesPage(t.db, {
      limit: 10,
      organizationId,
      reader: { personId: null },
    });
    expect(page.entries).toHaveLength(1);
    const entry = first(page.entries);
    expect(entry.kind).toBe("test_ee_kind");
    expect(entry.addressedTo).toBe("staff");
    const kindMeaning = notificationKindMeaning(entry.kind);
    expect(kindMeaning).toBe("The notice reported ‘test-ee kind (en)’.");
    expect(
      notificationDeliveryEntrySchema.safeParse({
        ...entry,
        kindMeaning,
        occurredAt: entry.occurredAt.toISOString(),
      }).success,
    ).toBe(true);
    const candidate = await listNotificationDeliveriesPage(t.db, {
      limit: 10,
      candidateRecipientToken: event.recipientToken,
    });
    expect(candidate.entries).toEqual([]);
  });
});
