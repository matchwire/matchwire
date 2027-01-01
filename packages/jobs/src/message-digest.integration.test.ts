import {
  candidateAuthUsers,
  emailDeliveries,
  inAppChannel,
  notificationDeliveries,
  organizations,
  persons,
  publishNotification,
  pushDeliveries,
  registerPushSubscription,
  setNotificationPreference,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { NOTIFICATION_EVENT_VERSION, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { desc, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publishMessageDigests } from "./message-digest";

/**
 * A real database verifies the message digest cron: one
 * roll-up per recipient anchored on the group's LATEST in_app
 * `message_received` delivery; the UNIQUE anchor absorbs same-window
 * re-scans (no second mail until a NEW message moves the anchor); SMTP
 * unset / preference OFF / unverified recipient groups write nothing.
 */

const SMTP_ENV = {
  MW_SMTP_URL: "smtp://localhost:2525",
  MW_SMTP_FROM: "matchwire <noreply@example.com>",
};

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let olderOrganizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  olderOrganizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "older organization", createdAt: new Date("2020-01-01T00:00:00Z") })
      .returning(),
  ).id;
  organizationId = first(
    await t.db.insert(organizations).values({ name: "digest organization" }).returning(),
  ).id;
});

async function seedCandidate(input: { verified?: boolean } = {}) {
  const email = `cand-${crypto.randomUUID()}@example.com`;
  const person = first(
    await t.db.insert(persons).values({ name: "Taro Candidate", resume }).returning(),
  );
  await t.db.insert(candidateAuthUsers).values({
    name: "Taro Candidate",
    email,
    emailVerified: input.verified !== false,
    personId: person.id,
  });
  return person;
}

/** Publish one in_app message_received delivery (the digest's raw material). */
async function seedMessageDelivery(
  recipientToken: string,
  occurredAt: Date,
  sender = organizationId,
  addressedTo: "candidate" | "staff" = "candidate",
) {
  await publishNotification(
    t.db,
    {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo,
      kind: "message_received",
      organizationId: sender,
      recipientToken,
      subject: { kind: "thread", ref: crypto.randomUUID() },
      dedupeKey: `msg:${crypto.randomUUID()}`,
      occurredAt,
    },
    [inAppChannel],
  );
}

async function latestMessageDeliveryId(): Promise<string> {
  return first(
    await t.db
      .select({ id: notificationDeliveries.id })
      .from(notificationDeliveries)
      .orderBy(desc(notificationDeliveries.occurredAt), desc(notificationDeliveries.id))
      .limit(1),
  ).id;
}

async function countQueuedEmailJobs(): Promise<number> {
  const result = await t.db.execute(
    sql`SELECT count(*)::int AS count FROM graphile_worker.jobs
        WHERE task_identifier = 'notifications:deliver_email'`,
  );
  return Number((result.rows[0] as { count: number }).count);
}

describe("message digest roll-up", () => {
  it("queues the organization of the newest message on both channels, not the oldest organization", async () => {
    const person = await seedCandidate();
    await registerPushSubscription(t.db, {
      personId: person.id,
      endpoint: `https://push.example.com/${crypto.randomUUID()}`,
      p256dh: "key-p256dh",
      auth: "key-auth",
    });
    await seedMessageDelivery(
      person.subjectToken,
      new Date("2026-07-17T00:00:00Z"),
      olderOrganizationId,
    );
    await seedMessageDelivery(person.subjectToken, new Date("2026-07-17T00:05:00Z"));
    await publishMessageDigests(t.db, {
      env: {
        ...SMTP_ENV,
        MW_VAPID_PUBLIC_KEY: "pk",
        MW_VAPID_PRIVATE_KEY: "sk",
        MW_VAPID_SUBJECT: "mailto:ops@example.com",
      },
      now: () => new Date("2026-07-17T00:10:00Z"),
    });
    const [email] = await t.db.select().from(emailDeliveries);
    const [push] = await t.db.select().from(pushDeliveries);
    const queued = await t.db.execute(
      sql`SELECT payload FROM graphile_worker._private_jobs ORDER BY id`,
    );
    expect(queued.rows.map((row) => row.payload)).toEqual([
      { organizationId, emailDeliveryId: email?.id },
      { organizationId, pushDeliveryId: push?.id },
    ]);
  });

  it("writes ONE attempt row anchored on the group's latest delivery, and a re-scan adds nothing", async () => {
    const person = await seedCandidate();
    await seedMessageDelivery(person.subjectToken, new Date("2026-07-17T00:00:00Z"));
    await seedMessageDelivery(person.subjectToken, new Date("2026-07-17T00:05:00Z"));
    const now = () => new Date("2026-07-17T00:10:00Z");

    await publishMessageDigests(t.db, { env: SMTP_ENV, now });
    const rows = await t.db.select().from(emailDeliveries);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.notificationDeliveryId).toBe(await latestMessageDeliveryId());
    expect(await countQueuedEmailJobs()).toBe(1);

    // Same window, no new message: the anchor is unchanged — nothing new
    // (the UNIQUE anchor is the machine check for "no second digest").
    await publishMessageDigests(t.db, { env: SMTP_ENV, now });
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(1);
    expect(await countQueuedEmailJobs()).toBe(1);
  });

  it("a NEW message moves the anchor: the next scan writes exactly one more digest", async () => {
    const person = await seedCandidate();
    await seedMessageDelivery(person.subjectToken, new Date("2026-07-17T00:00:00Z"));
    await publishMessageDigests(t.db, {
      env: SMTP_ENV,
      now: () => new Date("2026-07-17T00:10:00Z"),
    });
    await seedMessageDelivery(person.subjectToken, new Date("2026-07-17T00:20:00Z"));
    await publishMessageDigests(t.db, {
      env: SMTP_ENV,
      now: () => new Date("2026-07-17T00:25:00Z"),
    });
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(2);
    expect(await countQueuedEmailJobs()).toBe(2);
  });

  it("neither channel configured ⇒ the whole scan is a silent no-op", async () => {
    const person = await seedCandidate();
    await seedMessageDelivery(person.subjectToken, new Date());
    await publishMessageDigests(t.db, { env: {} });
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(pushDeliveries)).toHaveLength(0);
    expect(await countQueuedEmailJobs()).toBe(0);
  });

  it("the push arm anchors per-subscription attempt rows on the same latest delivery", async () => {
    const person = await seedCandidate();
    await registerPushSubscription(t.db, {
      personId: person.id,
      endpoint: `https://push.example.com/${crypto.randomUUID()}`,
      p256dh: "key-p256dh",
      auth: "key-auth",
    });
    await seedMessageDelivery(person.subjectToken, new Date("2026-07-17T00:00:00Z"));
    const env = {
      MW_VAPID_PUBLIC_KEY: "pk",
      MW_VAPID_PRIVATE_KEY: "sk",
      MW_VAPID_SUBJECT: "mailto:ops@example.com",
    };
    const now = () => new Date("2026-07-17T00:10:00Z");
    await publishMessageDigests(t.db, { env, now });
    // SMTP unset: the email arm writes nothing; the push arm fans out.
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
    const pushRows = await t.db.select().from(pushDeliveries);
    expect(pushRows).toHaveLength(1);
    expect(pushRows[0]?.notificationDeliveryId).toBe(await latestMessageDeliveryId());
    // Re-scan of the same window: the UNIQUE anchor absorbs it.
    await publishMessageDigests(t.db, { env, now });
    expect(await t.db.select().from(pushDeliveries)).toHaveLength(1);
  });

  it("preference OFF and unverified recipients write nothing", async () => {
    const optedOut = await seedCandidate();
    await setNotificationPreference(t.db, {
      personId: optedOut.id,
      kind: "message_received",
      channel: "email",
      enabled: false,
    });
    const unverified = await seedCandidate({ verified: false });
    await seedMessageDelivery(optedOut.subjectToken, new Date());
    await seedMessageDelivery(unverified.subjectToken, new Date());
    await publishMessageDigests(t.db, { env: SMTP_ENV });
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
    expect(await countQueuedEmailJobs()).toBe(0);
  });

  it("a STAFF recipient's group digests through the same mechanism — verified seat rolls up, unverified writes nothing", async () => {
    const seedStaff = async (verified: boolean) => {
      const person = first(
        await t.db.insert(persons).values({ name: "Hana Recruiter", resume }).returning(),
      );
      await t.db.insert(staffAuthUsers).values({
        name: "Hana Recruiter",
        email: `staff-${crypto.randomUUID()}@example.com`,
        emailVerified: verified,
        personId: person.id,
        organizationId,
      });
      return person;
    };
    const verifiedStaff = await seedStaff(true);
    const unverified = await seedStaff(false);
    const toStaff = (token: string, at: string) =>
      seedMessageDelivery(token, new Date(at), organizationId, "staff");
    await toStaff(verifiedStaff.subjectToken, "2026-07-17T00:00:00Z");
    await toStaff(unverified.subjectToken, "2026-07-17T00:03:00Z");
    await toStaff(verifiedStaff.subjectToken, "2026-07-17T00:05:00Z");
    const now = () => new Date("2026-07-17T00:10:00Z");

    await publishMessageDigests(t.db, { env: SMTP_ENV, now });
    const rows = await t.db.select().from(emailDeliveries);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.notificationDeliveryId).toBe(await latestMessageDeliveryId());
    expect(await countQueuedEmailJobs()).toBe(1);

    // Re-scan absorbs on the same anchor for staff exactly as for candidates.
    await publishMessageDigests(t.db, { env: SMTP_ENV, now });
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(1);
  });

  it("staff get one digest per organization they sign in to, beside the one they get as a candidate, on both channels", async () => {
    const person = await seedCandidate();
    const unopened = first(
      await t.db.insert(organizations).values({ name: "no sign-in here" }).returning(),
    ).id;
    await t.db.insert(staffAuthUsers).values(
      [organizationId, olderOrganizationId].map((seat) => ({
        name: "Taro Candidate",
        email: `staff-${crypto.randomUUID()}@example.com`,
        emailVerified: true,
        personId: person.id,
        organizationId: seat,
      })),
    );
    await registerPushSubscription(t.db, {
      personId: person.id,
      endpoint: `https://push.example.com/${crypto.randomUUID()}`,
      p256dh: "key-p256dh",
      auth: "key-auth",
    });
    const seed = async (minute: number, sender: string, side: "candidate" | "staff") => {
      await seedMessageDelivery(
        person.subjectToken,
        new Date(Date.UTC(2026, 6, 17, 0, minute)),
        sender,
        side,
      );
      return await latestMessageDeliveryId();
    };
    await seed(0, olderOrganizationId, "staff");
    await seed(1, olderOrganizationId, "candidate");
    const olderStaff = await seed(2, olderOrganizationId, "staff");
    const staff = await seed(3, organizationId, "staff");
    const candidate = await seed(4, organizationId, "candidate");
    await seed(5, unopened, "staff");
    await publishMessageDigests(t.db, {
      env: {
        ...SMTP_ENV,
        MW_VAPID_PUBLIC_KEY: "pk",
        MW_VAPID_PRIVATE_KEY: "sk",
        MW_VAPID_SUBJECT: "mailto:ops@example.com",
      },
      now: () => new Date("2026-07-17T00:10:00Z"),
    });
    const expected = [olderStaff, staff, candidate].sort();
    for (const table of [emailDeliveries, pushDeliveries]) {
      const rows = await t.db.select({ anchor: table.notificationDeliveryId }).from(table);
      expect(rows.map((row) => row.anchor).sort()).toEqual(expected);
    }
  });
});
