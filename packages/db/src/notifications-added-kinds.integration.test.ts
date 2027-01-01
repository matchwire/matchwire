import {
  CANDIDATE_PROFILE_VERSION,
  installNotificationKinds,
  NOTIFICATION_EVENT_VERSION,
  type NotificationChannel,
  type NotificationEvent,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createEmailChannel } from "./email-channel";
import { recordEmailSuppression } from "./email-suppression";
import {
  getAddedNotificationPreferences,
  setNotificationPreference,
} from "./notification-preferences";
import { inAppChannel, publishNotification } from "./notifications";
import { createPersonWebhookChannel } from "./person-webhook-channel";
import { createPushChannel } from "./push-channel";
import { registerPushSubscription } from "./push-subscriptions";
import {
  candidateAuthUsers,
  emailDeliveries,
  notificationDedupe,
  notificationDeliveries,
  notificationPreferences,
  organizations,
  persons,
  pushDeliveries,
  staffAuthUsers,
} from "./schema";
import { createTestDb, first, seedJob, type TestDb, truncateAll } from "./testing/harness";

/**
 * The publish seam with notification kinds added beside the core ones. The
 * additions are fixed from the first read on, so this state has a file of its
 * own; the seam with nothing added is ./notifications.integration.test.ts,
 * where an added kind's name is refused like any unknown one.
 */

const displayName = { en: "Test", ja: "テスト", "zh-Hans": "测试", "zh-Hant": "測試" };

const words = { subject: "A subject", body: "A body." };
const copy = { en: words, ja: words, "zh-Hans": words, "zh-Hant": words };

installNotificationKinds([
  {
    kind: "test_sent_kind",
    workClass: "deadline",
    subjectKind: "organization",
    description: "a kind a test added, with a settings line.",
    displayName,
    send: {
      copy,
      path: "/org/test",
      control: { settingsRow: { key: "test_settings_row", label: displayName } },
    },
  },
  {
    kind: "test_asked_for_kind",
    workClass: "announcement",
    subjectKind: "organization",
    description: "a kind a test added, for someone who asked for it.",
    displayName,
    send: { copy, path: "/org/test", control: { askedFor: displayName } },
  },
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

describe("added kinds that go out by email and push", () => {
  const email = () =>
    createEmailChannel(() => t.db, {
      MW_SMTP_URL: "smtp://localhost:2525",
      MW_SMTP_FROM: "matchwire <noreply@example.com>",
    });
  const push = () =>
    createPushChannel(() => t.db, {
      MW_VAPID_PUBLIC_KEY: "test-public",
      MW_VAPID_PRIVATE_KEY: "test-private",
      MW_VAPID_SUBJECT: "mailto:ops@example.com",
    });
  const everyChannel = () => [inAppChannel, email(), push()];

  /** One person with a browser that takes pushes, and the sign-in the case asks for. */
  async function seedRecipient(
    signIn: { realm?: "staff" | "candidate"; verified?: boolean } = {},
  ): Promise<{ id: string; token: string; address: string }> {
    const address = `person-${crypto.randomUUID()}@example.com`;
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Test Person",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } },
        })
        .returning(),
    );
    const user = {
      name: "Test Person",
      email: address,
      emailVerified: signIn.verified ?? true,
      personId: person.id,
    };
    if (signIn.realm === "candidate") await t.db.insert(candidateAuthUsers).values(user);
    else await t.db.insert(staffAuthUsers).values({ ...user, organizationId });
    await registerPushSubscription(t.db, {
      personId: person.id,
      endpoint: `https://push.example.com/${crypto.randomUUID()}`,
      p256dh: "key-p256dh",
      auth: "key-auth",
    });
    return { id: person.id, token: person.subjectToken, address };
  }

  const eventFor = (
    kind: string,
    recipientToken: string,
    dedupeKey?: string,
  ): NotificationEvent => ({
    ...addedEvent(kind, { kind: "organization", ref: organizationId }),
    recipientToken,
    ...(dedupeKey !== undefined && { dedupeKey }),
  });

  async function channelsOf(recipientToken: string): Promise<string[]> {
    const rows = await t.db.select().from(notificationDeliveries);
    return rows
      .filter((row) => row.recipientToken === recipientToken)
      .map((row) => row.channel)
      .sort();
  }

  async function queuedSends(): Promise<{ email: number; push: number }> {
    return {
      email: (await t.db.select().from(emailDeliveries)).length,
      push: (await t.db.select().from(pushDeliveries)).length,
    };
  }

  it("reaches a staff member by both, and each switch of the line stops its own channel", async () => {
    const staff = await seedRecipient();
    await publishNotification(t.db, eventFor("test_sent_kind", staff.token), everyChannel());
    expect(await channelsOf(staff.token)).toEqual(["email", "in_app", "push"]);
    expect(await queuedSends()).toEqual({ email: 1, push: 1 });

    for (const channel of ["email", "push"] as const) {
      const other = await seedRecipient();
      await setNotificationPreference(t.db, {
        personId: other.id,
        addedRow: "test_settings_row",
        channel,
        enabled: false,
      });
      await publishNotification(t.db, eventFor("test_sent_kind", other.token), everyChannel());
      expect(await channelsOf(other.token)).toEqual(
        ["email", "in_app", "push"].filter((name) => name !== channel),
      );
    }
  });

  it("a notice the person asked for elsewhere reads no setting", async () => {
    const staff = await seedRecipient();
    for (const channel of ["email", "push"] as const) {
      await setNotificationPreference(t.db, {
        personId: staff.id,
        addedRow: "test_settings_row",
        channel,
        enabled: false,
      });
    }
    await publishNotification(t.db, eventFor("test_asked_for_kind", staff.token), everyChannel());
    expect(await channelsOf(staff.token)).toEqual(["email", "in_app", "push"]);
  });

  it("a kind without send stays in the log, whoever receives it", async () => {
    const staff = await seedRecipient();
    const jobId = await seedJob(t.db, organizationId);
    await publishNotification(
      t.db,
      {
        ...addedEvent("test_added_kind", { kind: "job", ref: jobId }),
        recipientToken: staff.token,
      },
      everyChannel(),
    );
    expect(await channelsOf(staff.token)).toEqual(["in_app"]);
  });

  it("sends no email to an unverified or suppressed address, and nothing to a person with a candidate account only", async () => {
    const unverified = await seedRecipient({ verified: false });
    const suppressed = await seedRecipient();
    await recordEmailSuppression(t.db, {
      email: suppressed.address,
      reason: "hard_bounce",
      source: "test",
      eventAt: new Date(),
    });
    const candidate = await seedRecipient({ realm: "candidate" });
    for (const { token } of [unverified, suppressed, candidate]) {
      await publishNotification(t.db, eventFor("test_sent_kind", token), everyChannel());
    }
    expect(await channelsOf(unverified.token)).toEqual(["in_app", "push"]);
    expect(await channelsOf(suppressed.token)).toEqual(["in_app", "push"]);
    expect(await channelsOf(candidate.token)).toEqual(["in_app"]);
  });

  it("an event already recorded under its key is never sent later, while a new key is", async () => {
    const staff = await seedRecipient();
    await publishNotification(t.db, eventFor("test_sent_kind", staff.token, "old"));
    const again = await publishNotification(
      t.db,
      eventFor("test_sent_kind", staff.token, "old"),
      everyChannel(),
    );
    expect(again).toEqual({ status: "deduplicated" });
    expect(await channelsOf(staff.token)).toEqual(["in_app"]);
    expect(await queuedSends()).toEqual({ email: 0, push: 0 });

    await publishNotification(t.db, eventFor("test_sent_kind", staff.token, "new"), everyChannel());
    expect(await queuedSends()).toEqual({ email: 1, push: 1 });
  });

  it("a send cut off after its row was written is picked up by the next publish of the key", async () => {
    const staff = await seedRecipient();
    const event = eventFor("test_sent_kind", staff.token, "cut-off");
    const cutOff: NotificationChannel = {
      ...email(),
      deliver: async () => {
        throw new Error("the process stopped here");
      },
    };
    await expect(publishNotification(t.db, event, [inAppChannel, cutOff])).rejects.toThrow(
      "the process stopped here",
    );
    expect(await queuedSends()).toEqual({ email: 0, push: 0 });
    await publishNotification(t.db, event, [inAppChannel, email()]);
    await publishNotification(t.db, event, [inAppChannel, email()]);
    expect(await channelsOf(staff.token)).toEqual(["email", "in_app"]);
    expect(await queuedSends()).toEqual({ email: 1, push: 0 });
  });

  it("a publish that loses the record to another one at the last moment sends nothing", async () => {
    const staff = await seedRecipient();
    const event = eventFor("test_sent_kind", staff.token, "raced");
    // The other publish commits its record after this one looked for rows of the key.
    const late: NotificationChannel = {
      ...email(),
      participates: async (delivery, db) => {
        await t.db.insert(notificationDedupe).values({
          recipientToken: staff.token,
          kind: event.kind,
          channel: "in_app",
          dedupeKey: "raced",
        });
        return (await email().participates?.(delivery, db)) === true;
      },
    };
    const result = await publishNotification(t.db, event, [inAppChannel, late]);
    expect(result).toEqual({ status: "deduplicated" });
    expect(await channelsOf(staff.token)).toEqual([]);
    expect(await queuedSends()).toEqual({ email: 0, push: 0 });
  });

  it("a publish that loses one of its record channels to another one sends nothing", async () => {
    const staff = await seedRecipient();
    const event = eventFor("test_sent_kind", staff.token, "half-raced");
    const webhook: NotificationChannel = {
      name: "webhook",
      participates: async () => {
        await t.db.insert(notificationDedupe).values({
          recipientToken: staff.token,
          kind: event.kind,
          channel: "webhook",
          dedupeKey: "half-raced",
        });
        return true;
      },
      deliver: async () => {},
    };
    await publishNotification(t.db, event, [inAppChannel, webhook, email()]);
    expect(await channelsOf(staff.token)).toEqual(["in_app"]);
    expect(await queuedSends()).toEqual({ email: 0, push: 0 });
  });

  it("a core kind still gains email when a later publish of the key brings it", async () => {
    const staff = await seedRecipient();
    const event: NotificationEvent = {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "staff",
      kind: "candidacy_advance_pending",
      organizationId,
      recipientToken: staff.token,
      subject: { kind: "candidacy", ref: crypto.randomUUID() },
      dedupeKey: "core",
      occurredAt: new Date(),
    };
    await publishNotification(t.db, event);
    await publishNotification(t.db, event, [inAppChannel, email()]);
    expect(await channelsOf(staff.token)).toEqual(["email", "in_app"]);
  });

  it("saves a choice only for a line this process has, and never for sms", async () => {
    const staff = await seedRecipient();
    const choice = { personId: staff.id, enabled: false };
    await expect(
      setNotificationPreference(t.db, { ...choice, addedRow: "test_unknown", channel: "email" }),
    ).rejects.toThrow(/"test_unknown" is not a settings line of this process/);
    await expect(
      setNotificationPreference(t.db, { ...choice, addedRow: "test_settings_row", channel: "sms" }),
    ).rejects.toThrow(/the sms channel serves no test_settings_row cell/);
    expect(await t.db.select().from(notificationPreferences)).toHaveLength(0);
    await setNotificationPreference(t.db, {
      ...choice,
      addedRow: "test_settings_row",
      channel: "email",
    });
    expect(await getAddedNotificationPreferences(t.db, staff.id)).toEqual({
      test_settings_row: { email: false, push: true },
    });
  });
});
