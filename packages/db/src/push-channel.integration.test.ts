import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setNotificationPreference } from "./notification-preferences";
import { publishNotification } from "./notifications";
import { createPushChannel } from "./push-channel";
import {
  listPushSubscriptionsForPerson,
  registerPushSubscription,
  removePushSubscription,
} from "./push-subscriptions";
import {
  notificationDeliveries,
  organizations,
  persons,
  pushDeliveries,
  pushSubscriptions,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

/**
 * Real-database coverage of the push subscription choke
 * points (endpoint-UNIQUE upsert, idempotent removal) and the push channel
 * — per-person participation (VAPID unset / no subscription / preference
 * OFF answer false before any row), and the per-subscription attempt-row +
 * job fan-out with its UNIQUE idempotency anchor.
 */

const VAPID_ENV = {
  MW_VAPID_PUBLIC_KEY: "test-public",
  MW_VAPID_PRIVATE_KEY: "test-private",
  MW_VAPID_SUBJECT: "mailto:ops@example.com",
};

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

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
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  // An older organization stands beside the one every event belongs to, so an id taken from
  // "the oldest organization" instead of the event's own shows.
  await t.db
    .insert(organizations)
    .values({ name: "older organization", createdAt: new Date("2020-01-01T00:00:00Z") });
  organizationId = first(
    await t.db.insert(organizations).values({ name: "push organization" }).returning(),
  ).id;
});

const channel = (env: Record<string, string | undefined> = VAPID_ENV) =>
  createPushChannel(() => t.db, env);

async function seedPerson() {
  return first(await t.db.insert(persons).values({ name: "Taro Candidate", resume }).returning());
}

async function subscribe(
  personId: string,
  endpoint = `https://push.example.com/${crypto.randomUUID()}`,
) {
  await registerPushSubscription(t.db, {
    personId,
    endpoint,
    p256dh: "key-p256dh",
    auth: "key-auth",
  });
  return endpoint;
}

function conversationEvent(recipientToken: string, overrides: Partial<NotificationEvent> = {}) {
  return {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    addressedTo: "candidate",
    kind: "interview_schedule_updated",
    organizationId: organizationId,
    recipientToken,
    subject: { kind: "candidacy", ref: crypto.randomUUID() },
    occurredAt: new Date(),
    ...overrides,
  } satisfies NotificationEvent;
}

function sharingRequest(recipientToken: string, jobId = crypto.randomUUID()) {
  return conversationEvent(recipientToken, {
    kind: "material_request_received",
    subject: { kind: "job", ref: jobId },
    dedupeKey: `material_request:${crypto.randomUUID()}`,
  });
}

async function queuedPushJobs(): Promise<Array<Record<string, unknown>>> {
  const result = await t.db.execute(
    sql`SELECT p.payload FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'notifications:deliver_push'
        ORDER BY p.id`,
  );
  return (result.rows as Array<{ payload: Record<string, unknown> }>).map((row) => row.payload);
}

async function queuedPushJobCount(): Promise<number> {
  return (await queuedPushJobs()).length;
}

describe("push subscription choke points", () => {
  it("re-registering the same endpoint upserts (re-enables) — never a second row", async () => {
    const person = await seedPerson();
    const endpoint = await subscribe(person.id);
    // Simulate expiry, then re-register from the same browser.
    await t.db.execute(
      sql`UPDATE push_subscriptions SET disabled_at = now() WHERE endpoint = ${endpoint}`,
    );
    await subscribe(person.id, endpoint);
    const rows = await listPushSubscriptionsForPerson(t.db, person.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.disabledAt).toBeNull();
  });

  it("a private/loopback endpoint is refused by the SSRF guard BEFORE any write", async () => {
    const person = await seedPerson();
    for (const endpoint of [
      "https://10.0.0.5/push",
      "https://localhost/push",
      "https://169.254.169.254/push",
      "http://push.example.com/plaintext",
    ]) {
      await expect(
        registerPushSubscription(t.db, {
          personId: person.id,
          endpoint,
          p256dh: "key-p256dh",
          auth: "key-auth",
        }),
      ).rejects.toThrow();
    }
    expect(await t.db.select().from(pushSubscriptions)).toHaveLength(0);
  });

  it("removal is person-scoped and idempotent (no existence oracle)", async () => {
    const person = await seedPerson();
    const other = await seedPerson();
    const endpoint = await subscribe(person.id);
    // A different person cannot remove it.
    await removePushSubscription(t.db, { personId: other.id, endpoint });
    expect(await t.db.select().from(pushSubscriptions)).toHaveLength(1);
    await removePushSubscription(t.db, { personId: person.id, endpoint });
    expect(await t.db.select().from(pushSubscriptions)).toHaveLength(0);
    // Second removal: silent no-op.
    await removePushSubscription(t.db, { personId: person.id, endpoint });
  });
});

describe("push channel participation and fan-out", () => {
  it("fans out one attempt row + job PER active subscription in one publish", async () => {
    const person = await seedPerson();
    await subscribe(person.id);
    await subscribe(person.id);
    const result = await publishNotification(t.db, conversationEvent(person.subjectToken), [
      channel(),
    ]);
    expect(result.status).toBe("published");
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.channel).toBe("push");
    const attempts = await t.db.select().from(pushDeliveries);
    expect(attempts).toHaveLength(2);
    const jobs = await queuedPushJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs).toEqual(
      expect.arrayContaining(attempts.map(({ id }) => ({ organizationId, pushDeliveryId: id }))),
    );
  });

  it("VAPID unset ⇒ silent skip: no delivery row, no attempt rows, no jobs", async () => {
    const person = await seedPerson();
    await subscribe(person.id);
    const result = await publishNotification(t.db, conversationEvent(person.subjectToken), [
      channel({}),
    ]);
    expect(result).toEqual({ status: "published", deliveries: [] });
    await publishNotification(t.db, sharingRequest(person.subjectToken), [channel({})]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(pushDeliveries)).toHaveLength(0);
    expect(await queuedPushJobCount()).toBe(0);
  });

  it("no subscription / disabled-only subscriptions / preference OFF ⇒ zero rows", async () => {
    const bare = await seedPerson();
    await publishNotification(t.db, conversationEvent(bare.subjectToken), [channel()]);
    await publishNotification(t.db, sharingRequest(bare.subjectToken), [channel()]);

    const expired = await seedPerson();
    const endpoint = await subscribe(expired.id);
    await t.db.execute(
      sql`UPDATE push_subscriptions SET disabled_at = now() WHERE endpoint = ${endpoint}`,
    );
    await publishNotification(t.db, conversationEvent(expired.subjectToken), [channel()]);

    const optedOut = await seedPerson();
    await subscribe(optedOut.id);
    await setNotificationPreference(t.db, {
      personId: optedOut.id,
      kind: "interview_schedule_updated",
      channel: "push",
      enabled: false,
    });
    await publishNotification(t.db, conversationEvent(optedOut.subjectToken), [channel()]);

    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(pushDeliveries)).toHaveLength(0);
    expect(await queuedPushJobCount()).toBe(0);
  });

  it("a folded kind obeys the interview_schedule_updated ROW's push switch", async () => {
    const person = await seedPerson();
    await subscribe(person.id);
    await setNotificationPreference(t.db, {
      personId: person.id,
      kind: "interview_schedule_updated",
      channel: "push",
      enabled: false,
    });
    await publishNotification(
      t.db,
      conversationEvent(person.subjectToken, { kind: "interview_slot_responded" }),
      [channel()],
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await queuedPushJobCount()).toBe(0);

    await setNotificationPreference(t.db, {
      personId: person.id,
      kind: "interview_schedule_updated",
      channel: "push",
      enabled: true,
    });
    await publishNotification(
      t.db,
      conversationEvent(person.subjectToken, { kind: "interview_slot_confirmation_nudge" }),
      [channel()],
    );
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.kind).toBe("interview_slot_confirmation_nudge");
    expect(await queuedPushJobCount()).toBe(1);
  });

  it("message_received never participates immediately because the digest owns it", async () => {
    const person = await seedPerson();
    await subscribe(person.id);
    await publishNotification(
      t.db,
      conversationEvent(person.subjectToken, {
        kind: "message_received",
        subject: { kind: "thread", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(pushDeliveries)).toHaveLength(0);
  });

  it("queues each sharing request for one job once and respects the push switch", async () => {
    const { id: personId, subjectToken } = await seedPerson();
    await subscribe(personId);
    const jobId = crypto.randomUUID();
    const event = sharingRequest(subjectToken, jobId);
    const publish = (request: NotificationEvent) => publishNotification(t.db, request, [channel()]);
    await publish(event);
    expect((await publish(event)).status).toBe("deduplicated");
    await publish(sharingRequest(subjectToken, jobId));
    await setNotificationPreference(t.db, {
      personId,
      kind: "material_request_received",
      channel: "push",
      enabled: false,
    });
    expect(await publish(sharingRequest(subjectToken, jobId))).toEqual({
      status: "published",
      deliveries: [],
    });
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(2);
    expect(await t.db.select().from(pushDeliveries)).toHaveLength(2);
    expect(await queuedPushJobs()).toHaveLength(2);
  });

  it("re-publishing the same dedupeKey adds no second attempt row / job (anchor UNIQUE)", async () => {
    const person = await seedPerson();
    await subscribe(person.id);
    const event = conversationEvent(person.subjectToken, { dedupeKey: "scout:push:1" });
    await publishNotification(t.db, event, [channel()]);
    const again = await publishNotification(t.db, event, [channel()]);
    expect(again.status).toBe("deduplicated");
    expect(await t.db.select().from(pushDeliveries)).toHaveLength(1);
    expect(await queuedPushJobCount()).toBe(1);
  });
});
