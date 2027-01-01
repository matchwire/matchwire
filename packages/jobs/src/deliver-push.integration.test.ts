import {
  agreements,
  staffRecordViewer,
  candidacies,
  candidateAuthUsers,
  createPushChannel,
  deleteCandidateAccount,
  enqueuePushDeliveriesForNotification,
  inAppChannel,
  interests,
  interviewSlots,
  jobs,
  notificationDeliveries,
  openThread,
  organizations,
  orgMemberships,
  persons,
  publishNotification,
  pushDeliveries,
  pushSubscriptions,
  registerPushSubscription,
  removeOrgMember,
  requisitions,
  setDisclosurePolicy,
  setNotificationPreference,
  setPersonLocale,
  staffAuthUsers,
  transitionCandidacy,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  DELIVER_PUSH_MAX_ATTEMPTS,
  NOTIFICATION_EVENT_VERSION,
  OPEN_THREAD_INPUT_VERSION,
  type SupportedLocale,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
  type NotificationKind,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deliverPush, type SendPushMessage } from "./deliver-push";
import {
  candidacyStageChangedMail,
  notificationMailFor,
  staffNotificationMailFor,
} from "./notification-mail-catalog";

/**
 * A real database and fake web-push seam verify the push delivery worker — send-time payload rendering ({title,
 * body, url, tag}), **410/404 ⇒ the subscription's disabled_at is stamped and the channel stops participating**
 * (machine-checked invalidation cleanup), 5xx throw-to-retry, and the idempotent already-delivered no-op.
 */

const VAPID_ENV = {
  MW_VAPID_PUBLIC_KEY: "test-public",
  MW_VAPID_PRIVATE_KEY: "test-private",
  MW_VAPID_SUBJECT: "mailto:ops@example.com",
};

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
/**
 * Another organization, older than the one every event here belongs to. A job queued by an
 * earlier release carries the oldest organization's id, and the message must still be right.
 */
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
    await t.db.insert(organizations).values({ name: "push worker organization" }).returning(),
  ).id;
});

/** A recording fake send seam that succeeds (or throws `failure`). */
function fakeSend(failure?: Error) {
  const calls: Array<{ endpoint: string; p256dh: string; auth: string; payload: string }> = [];
  const send: SendPushMessage = async (input) => {
    calls.push(input);
    if (failure !== undefined) throw failure;
  };
  return { send, calls };
}

function statusError(statusCode: number): Error {
  return Object.assign(new Error(`push service ${statusCode}`), { statusCode });
}

async function seedCandidateSubscriber(locale: SupportedLocale) {
  const person = first(
    await t.db.insert(persons).values({ name: "Taro Candidate", resume, locale }).returning(),
  );
  await t.db.insert(candidateAuthUsers).values({
    name: "Taro Candidate",
    email: `push-${crypto.randomUUID()}@example.com`,
    emailVerified: true,
    personId: person.id,
  });
  const endpoint = `https://push.example.com/${crypto.randomUUID()}`;
  await registerPushSubscription(t.db, {
    personId: person.id,
    endpoint,
    p256dh: "key-p256dh",
    auth: "key-auth",
  });
  return { person, endpoint };
}

async function seedAttempt(locale: SupportedLocale = "en") {
  const { person, endpoint } = await seedCandidateSubscriber(locale);
  const subjectRef = crypto.randomUUID();
  await publishNotification(
    t.db,
    {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "candidate",
      kind: "interview_completed",
      organizationId: organizationId,
      recipientToken: person.subjectToken,
      subject: { kind: "candidacy", ref: subjectRef },
      occurredAt: new Date(),
    },
    [createPushChannel(() => t.db, VAPID_ENV)],
  );
  const attempt = first(await t.db.select().from(pushDeliveries));
  return { person, endpoint, subjectRef, attempt };
}

const deps = (send: SendPushMessage, attempt = 1) => ({
  send,
  env: { ...VAPID_ENV, MW_PUBLIC_WEB_URL: "https://app.example.com" },
  attempt,
  maxAttempts: DELIVER_PUSH_MAX_ATTEMPTS,
});

describe("deliver-push worker", () => {
  it("speaks the STAFF voice with the staff landing for a staff-row kind", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: "Hana Recruiter", resume, locale: "ja" })
        .returning(),
    );
    await t.db.insert(staffAuthUsers).values({
      name: "Hana Recruiter",
      email: `staff-${crypto.randomUUID()}@example.com`,
      emailVerified: true,
      personId: person.id,
      organizationId,
    });
    await registerPushSubscription(t.db, {
      personId: person.id,
      endpoint: `https://push.example.com/${crypto.randomUUID()}`,
      p256dh: "key-p256dh",
      auth: "key-auth",
    });
    const candidacyRef = crypto.randomUUID();
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "staff",
        kind: "candidacy_advance_pending",
        organizationId: organizationId,
        recipientToken: person.subjectToken,
        subject: { kind: "candidacy", ref: candidacyRef },
        occurredAt: new Date(),
      },
      [createPushChannel(() => t.db, VAPID_ENV)],
    );
    const attempt = first(await t.db.select().from(pushDeliveries));
    const { send, calls } = fakeSend();
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(calls[0]?.payload ?? "{}");
    expect(payload.title).toBe(
      staffNotificationMailFor("candidacy_advance_pending", { locale: "ja" }).subject,
    );
    expect(payload.url).toBe(`https://app.example.com/org/decisions/advance/${candidacyRef}`);
    expect(payload.tag).toBe(`candidacy_advance_pending:${candidacyRef}`);
  });

  it("names the organization to staff with a seat at another one, and sends nothing once the sign-in there is gone", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: "Hana Recruiter", resume, locale: "ja" })
        .returning(),
    );
    const seats = [organizationId, olderOrganizationId];
    await t.db.insert(orgMemberships).values(
      seats.map((seat) => ({
        organizationId: seat,
        personId: person.id,
        role: "admin" as const,
      })),
    );
    await t.db.insert(staffAuthUsers).values(
      seats.map((seat) => ({
        name: "Hana Recruiter",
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
    const toStaff = {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "staff",
      organizationId,
      recipientToken: person.subjectToken,
    } as const;
    // Two threads here and one at the other organization: this digest counts two.
    for (const sender of [organizationId, organizationId, olderOrganizationId]) {
      await publishNotification(
        t.db,
        {
          ...toStaff,
          organizationId: sender,
          kind: "message_received",
          subject: { kind: "thread", ref: crypto.randomUUID() },
          occurredAt: new Date(),
        },
        [inAppChannel],
      );
    }
    const anchor = first(
      await t.db
        .select({ id: notificationDeliveries.id })
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.organizationId, organizationId)),
    );
    await enqueuePushDeliveriesForNotification(
      t.db,
      { organizationId },
      { notificationDeliveryId: anchor.id, personId: person.id },
    );
    await publishNotification(
      t.db,
      {
        ...toStaff,
        kind: "candidacy_advance_pending",
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
        occurredAt: new Date(),
      },
      [createPushChannel(() => t.db, VAPID_ENV)],
    );
    const attempts = await t.db.select().from(pushDeliveries);
    const digest = attempts.find((row) => row.notificationDeliveryId === anchor.id);
    const advance = attempts.find((row) => row.notificationDeliveryId !== anchor.id);
    if (digest === undefined || advance === undefined) throw new Error("no push delivery row");
    const { send, calls } = fakeSend();
    await deliverPush(t.db, { organizationId, pushDeliveryId: digest.id }, deps(send));
    expect(JSON.parse(calls[0]?.payload ?? "{}")).toMatchObject({
      title: "新しいメッセージが届いています",
      body: "会社: push worker organization\n新しいメッセージが2件届いています。内容の確認と返信はアプリからできます。",
      url: "https://app.example.com/messages",
    });

    await t.db.delete(staffAuthUsers).where(eq(staffAuthUsers.organizationId, organizationId));
    await deliverPush(t.db, { organizationId, pushDeliveryId: advance.id }, deps(send));
    expect(calls).toHaveLength(1);
    const [row] = await t.db.select().from(pushDeliveries).where(eq(pushDeliveries.id, advance.id));
    expect(row?.lastError).toBe(
      "recipient has no sign-in for candidacy_advance_pending at send time",
    );

    // The same person as a candidate reads no company name.
    await t.db.insert(candidateAuthUsers).values({
      name: "Hana Recruiter",
      email: `cand-${crypto.randomUUID()}@example.com`,
      emailVerified: true,
      personId: person.id,
    });
    await t.db.delete(pushDeliveries);
    await publishNotification(
      t.db,
      {
        ...toStaff,
        addressedTo: "candidate",
        kind: "interview_completed",
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
        occurredAt: new Date(),
      },
      [createPushChannel(() => t.db, VAPID_ENV)],
    );
    const toCandidate = first(await t.db.select().from(pushDeliveries));
    await deliverPush(t.db, { organizationId, pushDeliveryId: toCandidate.id }, deps(send));
    expect(JSON.parse(calls[1]?.payload ?? "{}").body).toBe(
      notificationMailFor("interview_completed", { locale: "ja" }).text.split("\n")[0],
    );
  });

  it("the advance-pending push on an agreed-terms seat opens the agreement's chat — the seat's stance home (D-069)", async () => {
    const staff = first(
      await t.db
        .insert(persons)
        .values({ name: "Hana Recruiter", resume, locale: "ja" })
        .returning(),
    );
    await t.db.insert(staffAuthUsers).values({
      name: "Hana Recruiter",
      email: `staff-${crypto.randomUUID()}@example.com`,
      emailVerified: true,
      personId: staff.id,
      organizationId,
    });
    await registerPushSubscription(t.db, {
      personId: staff.id,
      endpoint: `https://push.example.com/${crypto.randomUUID()}`,
      p256dh: "key-p256dh",
      auth: "key-auth",
    });
    // The agreed-terms seat (ADR-0229): the chat, the record answered proceed,
    // the requisition that names the agreement and no job, its candidacy.
    const candidate = first(
      await t.db.insert(persons).values({ name: "Taro Candidate", resume }).returning(),
    );
    const thread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: staff.id, role: "employer" },
      ],
    });
    const record = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId: candidate.id,
          threadId: thread.id,
          origin: "chat",
          recordedByPersonId: staff.id,
          recordedAt: new Date(),
          answer: "proceed",
          answeredAt: new Date(),
        })
        .returning(),
    );
    const seat = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId, agreementId: record.id })
        .returning(),
    );
    const candidacy = first(
      await t.db
        .insert(candidacies)
        .values({
          organizationId,
          requisitionId: seat.id,
          personId: candidate.id,
          state: "applied",
          appliedAt: new Date(),
          stateChangedAt: new Date(),
        })
        .returning(),
    );
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "staff",
        kind: "candidacy_advance_pending",
        organizationId: organizationId,
        recipientToken: staff.subjectToken,
        subject: { kind: "candidacy", ref: candidacy.id },
        occurredAt: new Date(),
      },
      [createPushChannel(() => t.db, VAPID_ENV)],
    );
    const attempt = first(await t.db.select().from(pushDeliveries));
    const { send, calls } = fakeSend();
    await deliverPush(
      t.db,
      { organizationId: olderOrganizationId, pushDeliveryId: attempt.id },
      deps(send),
    );
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(calls[0]?.payload ?? "{}");
    expect(payload.url).toBe(`https://app.example.com/messages/${thread.id}`);
  });

  it.each(["en"] as const)(
    "sends the latest %s {title, body, url, tag} payload",
    async (locale) => {
      const { endpoint, subjectRef, attempt } = await seedAttempt(locale);
      const { send, calls } = fakeSend();
      await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
      expect(calls).toHaveLength(1);
      expect(calls[0]?.endpoint).toBe(endpoint);
      expect(calls[0]?.p256dh).toBe("key-p256dh");
      expect(calls[0]?.auth).toBe("key-auth");
      const payload = JSON.parse(calls[0]?.payload ?? "{}");
      expect(payload.title).toBe(notificationMailFor("interview_completed", { locale }).subject);
      expect(payload.body.length).toBeGreaterThan(0);
      expect(payload.url).toBe(`https://app.example.com/decisions/continue/${subjectRef}`);
      expect(payload.tag).toBe(`interview_completed:${subjectRef}`);
      const [row] = await t.db.select().from(pushDeliveries);
      expect(row?.deliveredAt).not.toBeNull();
      const [subscription] = await t.db.select().from(pushSubscriptions);
      expect(subscription?.lastUsedAt).not.toBeNull();
    },
  );

  it("re-resolves locale after enqueue and again before a retry", async () => {
    const { person, attempt } = await seedAttempt("en");
    await setPersonLocale(t.db, { personId: person.id, locale: "ja" });
    const payloads: Array<{ title: string }> = [];
    const send: SendPushMessage = async (input) => {
      payloads.push(JSON.parse(input.payload));
      if (payloads.length === 1) throw statusError(503);
    };
    await expect(
      deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send)),
    ).rejects.toThrow(/transient/);
    await setPersonLocale(t.db, { personId: person.id, locale: "zh-Hant" });
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send, 2));
    expect(payloads.map((payload) => payload.title)).toEqual([
      notificationMailFor("interview_completed", { locale: "ja" }).subject,
      notificationMailFor("interview_completed", { locale: "zh-Hant" }).subject,
    ]);
  });

  it("a retry re-reads the setting: turned off between a failed attempt and the next, the second attempt sends nothing", async () => {
    const { person, attempt } = await seedAttempt();
    const { send, calls } = fakeSend(statusError(503));
    await expect(
      deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send)),
    ).rejects.toThrow(/transient/);
    expect(calls).toHaveLength(1);
    await setNotificationPreference(t.db, {
      personId: person.id,
      kind: "interview_completed",
      channel: "push",
      enabled: false,
    });
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send, 2));
    expect(calls).toHaveLength(1);
    const [row] = await t.db.select().from(pushDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toBe("interview_completed is off for push at send time");
  });

  it("a retry re-reads the owner of the browser: registered to another person after a failed attempt, the second attempt sends nothing", async () => {
    const { person, endpoint, subjectRef, attempt } = await seedAttempt();
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "candidate",
        kind: "interview_completed",
        organizationId,
        recipientToken: person.subjectToken,
        subject: { kind: "candidacy", ref: subjectRef },
        occurredAt: new Date(),
      },
      [inAppChannel],
    );
    const { send, calls } = fakeSend(statusError(503));
    await expect(
      deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send)),
    ).rejects.toThrow(/transient/);
    expect(calls).toHaveLength(1);
    const nextOwner = first(
      await t.db.insert(persons).values({ name: "Next Owner", resume }).returning(),
    );
    // Off for the new owner, so reading the wrong person's setting gives another reason.
    await setNotificationPreference(t.db, {
      personId: nextOwner.id,
      kind: "interview_completed",
      channel: "push",
      enabled: false,
    });
    await registerPushSubscription(t.db, {
      personId: nextOwner.id,
      endpoint,
      p256dh: "next-p256dh",
      auth: "next-auth",
    });
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send, 2));
    expect(calls).toHaveLength(1);
    const [row] = await t.db.select().from(pushDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toBe("browser belongs to another person at send time");
    const [subscription] = await t.db.select().from(pushSubscriptions);
    expect(subscription?.personId).toBe(nextOwner.id);
    expect(subscription?.disabledAt).toBeNull();
    const inApp = await t.db
      .select({ recipientToken: notificationDeliveries.recipientToken })
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.channel, "in_app"));
    expect(inApp).toEqual([{ recipientToken: person.subjectToken }]);
  });

  async function seedDualRoleSubscriber() {
    const { person, endpoint } = await seedCandidateSubscriber("en");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: person.id, role: "member" });
    await t.db.insert(staffAuthUsers).values({
      name: "Taro Candidate",
      email: `staff-${crypto.randomUUID()}@example.com`,
      emailVerified: true,
      personId: person.id,
      organizationId,
    });
    return { person, endpoint };
  }

  async function queueStaffCancellation(recipientToken: string, ref: string) {
    const result = await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "staff",
        kind: "interview_cancelled",
        organizationId,
        recipientToken,
        subject: { kind: "candidacy", ref },
        occurredAt: new Date(),
      },
      [createPushChannel(() => t.db, VAPID_ENV)],
    );
    if (result.status !== "published") throw new Error("no cancellation");
    return first(
      await t.db
        .select()
        .from(pushDeliveries)
        .where(eq(pushDeliveries.notificationDeliveryId, first(result.deliveries).id)),
    );
  }

  it("a cancellation addressed to staff uses the staff wording and schedule link even with a candidate sign-in", async () => {
    const { person } = await seedDualRoleSubscriber();
    const ref = crypto.randomUUID();
    const attempt = await queueStaffCancellation(person.subjectToken, ref);
    const { send, calls } = fakeSend();
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(1);
    const copy = staffNotificationMailFor("interview_cancelled", { locale: "en" });
    expect(JSON.parse(calls[0]?.payload ?? "{}")).toMatchObject({
      title: copy.subject,
      body: copy.text.split("\n")[0],
      url: `https://app.example.com/org/decisions/schedule/${ref}`,
    });
  });

  it.each([
    { kind: "candidacy_advance_pending", receivers: "staff only" },
    { kind: "interview_cancelled", receivers: "candidates and staff" },
  ] as const)(
    "a staff member removed after enqueue gets no push of a kind for $receivers",
    async ({ kind }) => {
      const [admin, member] = await t.db
        .insert(persons)
        .values([
          { name: "Remaining Admin", resume },
          { name: "Hana Recruiter", resume },
        ])
        .returning();
      if (admin === undefined || member === undefined) throw new Error("seed persons failed");
      await t.db.insert(orgMemberships).values([
        { organizationId, personId: admin.id, role: "admin" },
        { organizationId, personId: member.id, role: "member" },
      ]);
      await t.db.insert(staffAuthUsers).values({
        name: "Hana Recruiter",
        email: `staff-${crypto.randomUUID()}@example.com`,
        emailVerified: true,
        personId: member.id,
        organizationId,
      });
      await t.db.insert(candidateAuthUsers).values({
        name: "Hana Recruiter",
        email: `cand-${crypto.randomUUID()}@example.com`,
        emailVerified: true,
        personId: member.id,
      });
      await registerPushSubscription(t.db, {
        personId: member.id,
        endpoint: `https://push.example.com/${crypto.randomUUID()}`,
        p256dh: "key-p256dh",
        auth: "key-auth",
      });
      await publishNotification(
        t.db,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          addressedTo: "staff",
          kind,
          organizationId,
          recipientToken: member.subjectToken,
          subject: { kind: "candidacy", ref: crypto.randomUUID() },
          occurredAt: new Date(),
        },
        [createPushChannel(() => t.db, VAPID_ENV)],
      );
      const attempt = first(await t.db.select().from(pushDeliveries));
      await removeOrgMember(t.db, { organizationId }, { personId: member.id });
      const { send, calls } = fakeSend();
      await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
      expect(calls).toHaveLength(0);
      const [row] = await t.db.select().from(pushDeliveries);
      expect(row?.deliveredAt).toBeNull();
      expect(row?.lastError).toBe(`recipient has no sign-in for ${kind} at send time`);
    },
  );

  it("410 Gone sets disabled_at to NOW and removes the channel from participation", async () => {
    const { person, endpoint, attempt } = await seedAttempt();
    const { send } = fakeSend(statusError(410));
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    const [subscription] = await t.db.select().from(pushSubscriptions);
    expect(subscription?.disabledAt).not.toBeNull();
    const [row] = await t.db.select().from(pushDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).not.toContain(endpoint);
    // The NEXT event no longer participates: no new delivery/attempt rows.
    const result = await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "candidate",
        kind: "interview_completed",
        organizationId: organizationId,
        recipientToken: person.subjectToken,
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
        occurredAt: new Date(),
      },
      [createPushChannel(() => t.db, VAPID_ENV)],
    );
    expect(result).toEqual({ status: "published", deliveries: [] });
    expect(await t.db.select().from(pushDeliveries)).toHaveLength(1);
  });

  it("an endpoint failing the send-time SSRF re-guard is disabled — NO request leaves", async () => {
    const { attempt } = await seedAttempt();
    // Mutated out-of-band past the write-time guard (defense in depth).
    await t.db.execute(
      sql`UPDATE push_subscriptions SET endpoint = 'https://169.254.169.254/push'`,
    );
    const { send, calls } = fakeSend();
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [subscription] = await t.db.select().from(pushSubscriptions);
    expect(subscription?.disabledAt).not.toBeNull();
    const [row] = await t.db.select().from(pushDeliveries);
    expect(row?.lastError).toContain("SSRF");
  });

  it("404 is treated as Gone too (protocol-definitive)", async () => {
    const { attempt } = await seedAttempt();
    const { send } = fakeSend(statusError(404));
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    const [subscription] = await t.db.select().from(pushSubscriptions);
    expect(subscription?.disabledAt).not.toBeNull();
  });

  it("a 5xx answer records the attempt and THROWS (Graphile backoff owns retries)", async () => {
    const { attempt } = await seedAttempt();
    const { send } = fakeSend(statusError(503));
    await expect(
      deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send)),
    ).rejects.toThrow(/transient/);
    const [row] = await t.db.select().from(pushDeliveries);
    expect(row?.attempts).toBe(1);
    // Transient never disables the subscription.
    const [subscription] = await t.db.select().from(pushSubscriptions);
    expect(subscription?.disabledAt).toBeNull();
  });

  it("a 4xx that is not Gone (e.g. 403 VAPID mismatch) is permanent: recorded, no throw", async () => {
    const { attempt } = await seedAttempt();
    const { send } = fakeSend(statusError(403));
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    const [row] = await t.db.select().from(pushDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toContain("403");
    const [subscription] = await t.db.select().from(pushSubscriptions);
    expect(subscription?.disabledAt).toBeNull();
  });

  it("an already-delivered row is an idempotent no-op (at-least-once re-run)", async () => {
    const { attempt } = await seedAttempt();
    const { send, calls } = fakeSend();
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(1);
  });

  async function seedOffer(personId: string) {
    await setDisclosurePolicy(t.db, {
      personId,
      actorPersonId: personId,
      subject: "identity",
      policy: "private",
    });
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: organizationId,
          title: "Founding Engineer",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding Engineer",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    );
    const channels = [createPushChannel(() => t.db, VAPID_ENV)];
    const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId: job.id });
    for (const step of ["screening_passed", "interviewing", "offered"] as const) {
      await transitionCandidacy(
        t.db,
        staffRecordViewer({ organizationId }),
        { candidacyId: candidacy.id, to: step },
        channels,
      );
    }
    const attempts = await t.db
      .select({ id: pushDeliveries.id, kind: notificationDeliveries.kind })
      .from(pushDeliveries)
      .innerJoin(
        notificationDeliveries,
        eq(notificationDeliveries.id, pushDeliveries.notificationDeliveryId),
      );
    const attempt = first(attempts.filter((row) => row.kind === "candidacy_stage_changed"));
    const requests = attempts.filter((row) => row.kind === "material_request_received");
    expect(attempts).toHaveLength(2);
    return { job, attempt, request: first(requests) };
  }

  it("sends the offer to the engagement and the sharing request to Decisions", async () => {
    const { person } = await seedCandidateSubscriber("ja");
    const { job, attempt, request } = await seedOffer(person.id);
    const { send, calls } = fakeSend();
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    const payload = JSON.parse(calls[0]?.payload ?? "{}");
    expect(payload.title).toBe(candidacyStageChangedMail("offered", { locale: "ja" }).subject);
    expect(payload.url).toBe(`https://app.example.com/engagements/${job.id}`);

    await deliverPush(t.db, { organizationId, pushDeliveryId: request.id }, deps(send));
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[1]?.payload ?? "{}")).toMatchObject({
      title: notificationMailFor("material_request_received", { locale: "ja" }).subject,
      url: "https://app.example.com/decisions?tab=material",
    });
  });

  it.each(["muted", "login removed"])(
    "skips a sharing request retry after a change to the candidate account (%s)",
    async (reason) => {
      const { person } = await seedDualRoleSubscriber();
      const { request } = await seedOffer(person.id);
      const task = { organizationId, pushDeliveryId: request.id };
      const { send, calls } = fakeSend(statusError(503));
      await expect(deliverPush(t.db, task, deps(send))).rejects.toThrow(/transient/);
      expect(calls).toHaveLength(1);
      if (reason === "muted") {
        await setNotificationPreference(t.db, {
          personId: person.id,
          kind: "material_request_received",
          channel: "push",
          enabled: false,
        });
      } else {
        await t.db.delete(candidateAuthUsers).where(eq(candidateAuthUsers.personId, person.id));
      }
      await deliverPush(t.db, task, deps(send, 2));
      expect(calls).toHaveLength(1);
      const row = first(
        await t.db.select().from(pushDeliveries).where(eq(pushDeliveries.id, task.pushDeliveryId)),
      );
      expect(row.deliveredAt).toBeNull();
      expect(row.lastError).toBe(
        reason === "muted"
          ? "material_request_received is off for push at send time"
          : "recipient has no sign-in for material_request_received at send time",
      );
    },
  );

  async function queueProposal(recipientToken: string, proposedAt: Date) {
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "candidate",
        kind: "proposal_received",
        organizationId,
        recipientToken,
        subject: {
          kind: "organization",
          ref: organizationId,
          seat: { kind: "job", ref: crypto.randomUUID() },
        },
        occurredAt: proposedAt,
      },
      [createPushChannel(() => t.db, VAPID_ENV)],
    );
    return first(await t.db.select().from(pushDeliveries));
  }

  it("closing a candidate account stops a queued proposal but keeps the browser available to staff", async () => {
    const { person, endpoint } = await seedDualRoleSubscriber();
    const proposal = await queueProposal(person.subjectToken, new Date());
    const closed = await deleteCandidateAccount(t.db, person.id, {
      deleteStoredObjects: async () => {},
    });
    expect(closed.outcome).toBe("closed");

    const { send, calls } = fakeSend();
    await deliverPush(t.db, { organizationId, pushDeliveryId: proposal.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [row] = await t.db
      .select()
      .from(pushDeliveries)
      .where(eq(pushDeliveries.id, proposal.id));
    expect(row).toMatchObject({
      deliveredAt: null,
      lastError: "recipient has no sign-in for proposal_received at send time",
    });
    const [subscription] = await t.db.select().from(pushSubscriptions);
    expect(subscription?.disabledAt).toBeNull();

    const cancellation = await queueStaffCancellation(person.subjectToken, crypto.randomUUID());
    await deliverPush(t.db, { organizationId, pushDeliveryId: cancellation.id }, deps(send));
    expect(calls.map((call) => call.endpoint)).toEqual([endpoint]);
  });

  it("a proposal retry skips the send when the candidate sign-in has gone", async () => {
    const { person } = await seedCandidateSubscriber("en");
    const proposal = await queueProposal(person.subjectToken, new Date());
    const job = { organizationId, pushDeliveryId: proposal.id };
    const { send, calls } = fakeSend(statusError(503));
    await expect(deliverPush(t.db, job, deps(send))).rejects.toThrow(/transient/);
    expect(calls).toHaveLength(1);
    await t.db.delete(candidateAuthUsers).where(eq(candidateAuthUsers.personId, person.id));
    await deliverPush(t.db, job, deps(send, 2));
    expect(calls).toHaveLength(1);
    const [row] = await t.db.select().from(pushDeliveries);
    expect(row?.lastError).toBe("recipient has no sign-in for proposal_received at send time");
  });

  it("a proposal push counts the proposed jobs — from a job that carries another organization's id", async () => {
    const { person } = await seedCandidateSubscriber("en");
    const proposedAt = new Date("2026-06-01T09:00:00Z");
    for (const title of ["A", "B", "C"]) {
      const job = first(
        await t.db
          .insert(jobs)
          .values({
            organizationId,
            title,
            posting: {
              schemaVersion: JOB_POSTING_VERSION,
              title,
              description: "Proposal push fixture.",
              hiringOrganization: { name: "matchwire" },
            },
            publishedAt: new Date(),
          })
          .returning(),
      );
      await t.db.insert(interests).values({
        organizationId,
        provenance: "provided",
        occurredAt: proposedAt,
        actorToken: crypto.randomUUID(),
        direction: "job_to_person",
        personToken: person.subjectToken,
        jobId: job.id,
        kind: "offered",
      });
    }
    const attempt = await queueProposal(person.subjectToken, proposedAt);
    const { send, calls } = fakeSend();
    await deliverPush(
      t.db,
      { organizationId: olderOrganizationId, pushDeliveryId: attempt.id },
      deps(send),
    );
    const payload = JSON.parse(calls[0]?.payload ?? "{}");
    expect(payload.body).toContain("A company sent you 3 proposals");
  });

  it("the message digest push re-tallies only the last 48 hours — an older thread does not move the landing off the room", async () => {
    const { person } = await seedAttempt("en");
    await t.db.delete(pushDeliveries);
    const seedThreadMessage = async (threadRef: string, hoursAgo: number) => {
      const dedupeKey = `msg:${crypto.randomUUID()}`;
      const hoursAgoInMilliseconds = hoursAgo * 60 * 60 * 1000;
      await publishNotification(
        t.db,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          addressedTo: "candidate",
          kind: "message_received",
          organizationId: organizationId,
          recipientToken: person.subjectToken,
          subject: { kind: "thread", ref: threadRef },
          dedupeKey,
          occurredAt: new Date(Date.now() - hoursAgoInMilliseconds),
        },
        [inAppChannel],
      );
      return first(
        await t.db
          .select({ id: notificationDeliveries.id })
          .from(notificationDeliveries)
          .where(eq(notificationDeliveries.dedupeKey, dedupeKey)),
      ).id;
    };
    const recentThread = crypto.randomUUID();
    await seedThreadMessage(crypto.randomUUID(), 49);
    const anchorId = await seedThreadMessage(recentThread, 47);
    await enqueuePushDeliveriesForNotification(
      t.db,
      { organizationId },
      { notificationDeliveryId: anchorId, personId: person.id },
    );
    const attempt = first(await t.db.select().from(pushDeliveries));
    const { send, calls } = fakeSend();
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(calls[0]?.payload ?? "{}");
    expect(payload.url).toBe(`https://app.example.com/conversations/${recentThread}`);
  });
});

describe("deliver-push worker — the send-time interview slot re-read", () => {
  const startsAt = futureSlotStart(7);
  const SKIP = "no longer in its eligible state";

  /** A subscribed person with a candidate or a staff sign-in identity. */
  async function seedSubscriber(realm: "candidate" | "staff") {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: "Notification Recipient", resume, locale: "ja" })
        .returning(),
    );
    const identity = {
      name: "Notification Recipient",
      email: `slot-${crypto.randomUUID()}@example.com`,
      emailVerified: true,
      personId: person.id,
    };
    if (realm === "staff") {
      await t.db.insert(staffAuthUsers).values({ ...identity, organizationId });
    } else {
      await t.db.insert(candidateAuthUsers).values(identity);
    }
    await registerPushSubscription(t.db, {
      personId: person.id,
      endpoint: `https://push.example.com/${crypto.randomUUID()}`,
      p256dh: "key-p256dh",
      auth: "key-auth",
    });
    return person;
  }

  /** A candidacy-parented slot for `candidatePersonId`, in the given state. */
  async function seedSlot(
    candidatePersonId: string,
    state: { status: "confirmed" } | { status: "proposed"; candidateResponse: "accepted" | null },
  ) {
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Founding Engineer",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding Engineer",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    );
    const applied = await openCandidacyForTest(t.db, {
      personId: candidatePersonId,
      jobId: job.id,
    });
    return first(
      await t.db
        .insert(interviewSlots)
        .values({
          organizationId,
          candidacyId: applied.candidacy.id,
          startsAt,
          ...(state.status === "confirmed"
            ? { status: "confirmed" as const, confirmedAt: new Date() }
            : {
                status: "proposed" as const,
                candidateResponse: state.candidateResponse,
                ...(state.candidateResponse !== null && { respondedAt: new Date() }),
              }),
        })
        .returning(),
    );
  }

  /** Publish one slot-timed notification through the push channel; return its attempt row. */
  async function seedSlotAttempt(
    kind: Extract<
      NotificationKind,
      "interview_reminder" | "interview_slot_response_nudge" | "interview_slot_confirmation_nudge"
    >,
    recipientToken: string,
    candidacyId: string,
    dedupeKey: string,
  ) {
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: kind === "interview_slot_confirmation_nudge" ? "staff" : "candidate",
        kind,
        organizationId,
        recipientToken,
        subject: { kind: "candidacy", ref: candidacyId },
        dedupeKey,
        occurredAt: new Date(),
      },
      [createPushChannel(() => t.db, VAPID_ENV)],
    );
    return first(await t.db.select().from(pushDeliveries));
  }

  /** The attempt was dropped for its slot: nothing delivered, the reason recorded. */
  async function expectSlotSkip(attemptId: string) {
    const [row] = await t.db.select().from(pushDeliveries).where(eq(pushDeliveries.id, attemptId));
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toContain(SKIP);
    // A slot skip says nothing about the device: the subscription stays live.
    const [subscription] = await t.db.select().from(pushSubscriptions);
    expect(subscription?.disabledAt).toBeNull();
  }

  it("a reminder for a still-confirmed interview and a nudge for a still-unanswered slot are each sent once, unchanged — from a job that carries another organization's id", async () => {
    const person = await seedSubscriber("candidate");
    const confirmed = await seedSlot(person.id, { status: "confirmed" });
    const reminder = await seedSlotAttempt(
      "interview_reminder",
      person.subjectToken,
      confirmed.candidacyId,
      `interview_reminder:${confirmed.id}:24h`,
    );
    const { send, calls } = fakeSend();
    await deliverPush(
      t.db,
      { organizationId: olderOrganizationId, pushDeliveryId: reminder.id },
      deps(send),
    );
    expect(calls).toHaveLength(1);
    const reminderCopy = notificationMailFor("interview_reminder", { locale: "ja" });
    const reminderPush = JSON.parse(calls[0]?.payload ?? "{}");
    expect(reminderPush.title).toBe(reminderCopy.subject);
    expect(reminderPush.body).toBe(reminderCopy.text.split("\n")[0]);
    expect(reminderPush.tag).toBe(`interview_reminder:${confirmed.candidacyId}`);

    await t.db.delete(pushDeliveries);
    const proposed = await seedSlot(person.id, { status: "proposed", candidateResponse: null });
    const nudge = await seedSlotAttempt(
      "interview_slot_response_nudge",
      person.subjectToken,
      proposed.candidacyId,
      `interview_slot_response_nudge:${proposed.id}:24h`,
    );
    await deliverPush(
      t.db,
      { organizationId: olderOrganizationId, pushDeliveryId: nudge.id },
      deps(send),
    );
    expect(calls).toHaveLength(2);
    const nudgeCopy = notificationMailFor("interview_slot_response_nudge", { locale: "ja" });
    const nudgePush = JSON.parse(calls[1]?.payload ?? "{}");
    expect(nudgePush.title).toBe(nudgeCopy.subject);
    expect(nudgePush.body).toBe(nudgeCopy.text.split("\n")[0]);
    expect(nudgePush.tag).toBe(`interview_slot_response_nudge:${proposed.candidacyId}`);
    const [row] = await t.db.select().from(pushDeliveries).where(eq(pushDeliveries.id, nudge.id));
    expect(row?.deliveredAt).not.toBeNull();
  });

  it("a staff member's confirmation nudge is not sent once the slot was confirmed", async () => {
    const candidate = await seedSubscriber("candidate");
    await t.db.delete(pushSubscriptions);
    const staff = await seedSubscriber("staff");
    const slot = await seedSlot(candidate.id, {
      status: "proposed",
      candidateResponse: "accepted",
    });
    const attempt = await seedSlotAttempt(
      "interview_slot_confirmation_nudge",
      staff.subjectToken,
      slot.candidacyId,
      `interview_slot_confirmation_nudge:${slot.id}:24h`,
    );
    await t.db
      .update(interviewSlots)
      .set({ status: "confirmed", confirmedAt: new Date() })
      .where(eq(interviewSlots.id, slot.id));
    const { send, calls } = fakeSend();
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    await expectSlotSkip(attempt.id);
  });

  it("a staff member's confirmation nudge for a slot still waiting is sent in the staff voice", async () => {
    const candidate = await seedSubscriber("candidate");
    await t.db.delete(pushSubscriptions);
    const staff = await seedSubscriber("staff");
    const slot = await seedSlot(candidate.id, {
      status: "proposed",
      candidateResponse: "accepted",
    });
    const attempt = await seedSlotAttempt(
      "interview_slot_confirmation_nudge",
      staff.subjectToken,
      slot.candidacyId,
      `interview_slot_confirmation_nudge:${slot.id}:24h`,
    );
    const { send, calls } = fakeSend();
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]?.payload ?? "{}").title).toBe(
      staffNotificationMailFor("interview_slot_confirmation_nudge", { locale: "ja" }).subject,
    );
  });

  it("a retry re-reads the slot: cancelled between a failed attempt and the next, the second attempt sends nothing", async () => {
    const person = await seedSubscriber("candidate");
    const slot = await seedSlot(person.id, { status: "confirmed" });
    const attempt = await seedSlotAttempt(
      "interview_reminder",
      person.subjectToken,
      slot.candidacyId,
      `interview_reminder:${slot.id}:24h`,
    );
    const { send, calls } = fakeSend(statusError(503));
    await expect(
      deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send)),
    ).rejects.toThrow(/transient/);
    expect(calls).toHaveLength(1);
    await t.db
      .update(interviewSlots)
      .set({ status: "cancelled", cancelledAt: new Date() })
      .where(eq(interviewSlots.id, slot.id));
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send, 2));
    expect(calls).toHaveLength(1);
    await expectSlotSkip(attempt.id);
  });

  it("a reminder whose dedupe key carries no slot id is not sent", async () => {
    const person = await seedSubscriber("candidate");
    const slot = await seedSlot(person.id, { status: "confirmed" });
    const attempt = await seedSlotAttempt(
      "interview_reminder",
      person.subjectToken,
      slot.candidacyId,
      "interview_reminder:not-a-slot-id:24h",
    );
    const { send, calls } = fakeSend();
    await deliverPush(t.db, { organizationId, pushDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    await expectSlotSkip(attempt.id);
  });
});
