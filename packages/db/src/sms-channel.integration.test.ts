import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setNotificationPreference } from "./notification-preferences";
import { publishNotification } from "./notifications";
import {
  candidateAuthUsers,
  notificationDeliveries,
  organizations,
  persons,
  smsDeliveries,
} from "./schema";
import { createSmsChannel, enqueueSmsDeliveryForNotification } from "./sms-channel";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

/**
 * Real-database coverage of the SMS channel's per-recipient participation
 * (tap unset / kind outside the SMS canon / 24h window / no number /
 * auth-only number / preference OFF all answer false BEFORE any row is
 * written: the silent skip), the same-transaction attempt-row + enqueue
 * pair, and the UNIQUE notification_delivery_id anchor absorbing
 * re-publishes.
 */

/** The log driver: configured without any provider credential (ADR-0213). */
const SMS_ENV = { MW_SMS_PROVIDER: "log" };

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
    await t.db.insert(organizations).values({ name: "sms organization" }).returning(),
  ).id;
});

const channel = (env: Record<string, string | undefined> = SMS_ENV) =>
  createSmsChannel(() => t.db, env);

/** One candidate person, optionally with a verified number and its use declaration. */
async function seedCandidate(
  input: { phone?: string | null; contactUse?: boolean; candidateRealm?: boolean } = {},
): Promise<{ personId: string; subjectToken: string }> {
  const phone = input.phone === undefined ? "+818012345678" : input.phone;
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name: "Taro Candidate",
        resume,
        ...(phone === null
          ? {}
          : {
              phone,
              phoneContactUse: input.contactUse !== false,
            }),
      })
      .returning(),
  );
  if (input.candidateRealm !== false) {
    await t.db.insert(candidateAuthUsers).values({
      name: "Taro Candidate",
      email: `cand-${crypto.randomUUID()}@example.com`,
      emailVerified: true,
      personId: person.id,
    });
  }
  return { personId: person.id, subjectToken: person.subjectToken };
}

/** One reminder event on the given window label (the scan's wire shape). */
function reminderEvent(
  recipientToken: string,
  windowLabel: string,
  overrides: Partial<NotificationEvent> = {},
) {
  return {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    addressedTo: "candidate",
    kind: "interview_reminder",
    organizationId,
    recipientToken,
    subject: { kind: "candidacy", ref: crypto.randomUUID() },
    dedupeKey: `interview_reminder:${crypto.randomUUID()}:${windowLabel}`,
    occurredAt: new Date(),
    ...overrides,
  } satisfies NotificationEvent;
}

async function queuedSmsJobs(): Promise<Array<Record<string, unknown>>> {
  const result = await t.db.execute(
    sql`SELECT p.payload FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'notifications:deliver_sms'
        ORDER BY p.id`,
  );
  return (result.rows as Array<{ payload: Record<string, unknown> }>).map((row) => row.payload);
}

describe("sms channel participation", () => {
  it("delivers the 1h reminder to a contact-use number: delivery row + attempt row + job in one publish", async () => {
    const candidate = await seedCandidate();
    const result = await publishNotification(t.db, reminderEvent(candidate.subjectToken, "1h"), [
      channel(),
    ]);
    expect(result.status).toBe("published");
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.channel).toBe("sms");
    const attempts = await t.db.select().from(smsDeliveries);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.notificationDeliveryId).toBe(deliveries[0]?.id);
    expect(attempts[0]?.deliveredAt).toBeNull();
    const jobs = await queuedSmsJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toEqual({ organizationId, smsDeliveryId: attempts[0]?.id });
  });

  it("answers false on the 24h (day-before) window — same-day only", async () => {
    const candidate = await seedCandidate();
    await publishNotification(t.db, reminderEvent(candidate.subjectToken, "24h"), [channel()]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(smsDeliveries)).toHaveLength(0);
  });

  it("answers false with the tap unconfigured (no delivery row is ever written)", async () => {
    const candidate = await seedCandidate();
    await publishNotification(t.db, reminderEvent(candidate.subjectToken, "1h"), [channel({})]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("answers false for a kind outside the SMS canon even when everything else passes", async () => {
    const candidate = await seedCandidate();
    await publishNotification(
      t.db,
      reminderEvent(candidate.subjectToken, "1h", { kind: "interview_schedule_updated" }),
      [channel()],
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("answers false without a registered number", async () => {
    const candidate = await seedCandidate({ phone: null });
    await publishNotification(t.db, reminderEvent(candidate.subjectToken, "1h"), [channel()]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("answers false for an auth-only number — the contact-use declaration gates delivery (D-012)", async () => {
    const candidate = await seedCandidate({ contactUse: false });
    await publishNotification(t.db, reminderEvent(candidate.subjectToken, "1h"), [channel()]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("answers false outside the candidate realm — staff attendees keep riding email/push", async () => {
    const candidate = await seedCandidate({ candidateRealm: false });
    await publishNotification(t.db, reminderEvent(candidate.subjectToken, "1h"), [channel()]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("answers false when the (interview_reminder, sms) preference is OFF", async () => {
    const candidate = await seedCandidate();
    await setNotificationPreference(t.db, {
      personId: candidate.personId,
      kind: "interview_reminder",
      channel: "sms",
      enabled: false,
    });
    await publishNotification(t.db, reminderEvent(candidate.subjectToken, "1h"), [channel()]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("collapses a second enqueue onto the UNIQUE anchor: one attempt row, one job", async () => {
    const candidate = await seedCandidate();
    await publishNotification(t.db, reminderEvent(candidate.subjectToken, "1h"), [channel()]);
    const delivery = first(await t.db.select().from(notificationDeliveries));
    const again = await enqueueSmsDeliveryForNotification(t.db, { organizationId }, delivery.id);
    expect(again).toEqual({ enqueued: false });
    expect(await t.db.select().from(smsDeliveries)).toHaveLength(1);
    expect(await queuedSmsJobs()).toHaveLength(1);
  });
});
