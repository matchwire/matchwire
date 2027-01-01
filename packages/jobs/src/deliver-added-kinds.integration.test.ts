import {
  createEmailChannel,
  createPushChannel,
  emailDeliveries,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
  publishNotification,
  pushDeliveries,
  registerPushSubscription,
  setNotificationPreference,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  installNotificationKinds,
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
  type SupportedLocale,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deliverEmail } from "./deliver-email";
import { deliverPush } from "./deliver-push";

/**
 * The two send workers with kinds a loaded module added: the words, the link
 * and the last line come from the entry, and the person's choice is read again
 * just before the send. The additions are fixed from the first read on, so
 * this state has a file of its own.
 */

const every = (text: string) => ({
  en: `${text} (en)`,
  ja: `${text} (ja)`,
  "zh-Hans": `${text} (zh-Hans)`,
  "zh-Hant": `${text} (zh-Hant)`,
});
const words = (locale: string) => ({
  subject: `The {subject} (${locale})`,
  body: `The {body} (${locale})`,
});
const copy = {
  en: words("en"),
  ja: words("ja"),
  "zh-Hans": words("zh-Hans"),
  "zh-Hant": words("zh-Hant"),
};
const base = {
  subjectKind: "organization",
  description: "a kind a test added.",
  displayName: every("Test"),
};

installNotificationKinds([
  {
    ...base,
    kind: "test_sent_kind",
    workClass: "deadline",
    send: {
      copy,
      path: "/org/test?view=all",
      control: { settingsRow: { key: "test_settings_row", label: every("Line") } },
    },
  },
  {
    ...base,
    kind: "test_asked_for_kind",
    workClass: "announcement",
    send: { copy, path: "/org/asked", control: { askedFor: every("Stop it on that screen.") } },
  },
]);

const ENV = {
  MW_SMTP_URL: "smtp://localhost:2525",
  MW_SMTP_FROM: "matchwire <noreply@example.com>",
  MW_VAPID_PUBLIC_KEY: "test-public",
  MW_VAPID_PRIVATE_KEY: "test-private",
  MW_VAPID_SUBJECT: "mailto:ops@example.com",
  MW_PUBLIC_WEB_URL: "https://app.example.com",
};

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
  organizationId = first(
    await t.db.insert(organizations).values({ name: "an organization" }).returning(),
  ).id;
});

/** Queue one event for a new staff member by both channels. */
async function queueFor(
  kind: string,
  locale: SupportedLocale,
  seats: { signInAt?: string; alsoAt?: string } = {},
): Promise<{ personId: string }> {
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name: "Hana Recruiter",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Recruiter" } },
        locale,
      })
      .returning(),
  );
  await t.db.insert(staffAuthUsers).values({
    name: "Hana Recruiter",
    email: "hana@example.com",
    emailVerified: true,
    personId: person.id,
    organizationId: seats.signInAt ?? organizationId,
  });
  if (seats.alsoAt !== undefined) {
    await t.db.insert(orgMemberships).values(
      [organizationId, seats.alsoAt].map((seat) => ({
        organizationId: seat,
        personId: person.id,
        role: "admin" as const,
      })),
    );
  }
  await registerPushSubscription(t.db, {
    personId: person.id,
    endpoint: "https://push.example.com/one",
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
      recipientToken: person.subjectToken,
      subject: { kind: "organization", ref: organizationId },
      occurredAt: new Date(),
    } as unknown as NotificationEvent,
    [createEmailChannel(() => t.db, ENV), createPushChannel(() => t.db, ENV)],
  );
  return { personId: person.id };
}

/** Run both queued sends once and return what left, with the outcome of each. */
async function sendQueued() {
  const mails: Array<{ to: string; subject: string; text: string; html?: string }> = [];
  const pushes: unknown[] = [];
  const deps = { env: ENV, attempt: 1, maxAttempts: 3 };
  const email = first(await t.db.select().from(emailDeliveries));
  const push = first(await t.db.select().from(pushDeliveries));
  await deliverEmail(
    t.db,
    { organizationId, emailDeliveryId: email.id },
    { ...deps, send: async (mail) => void mails.push(mail) },
  );
  await deliverPush(
    t.db,
    { organizationId, pushDeliveryId: push.id },
    { ...deps, send: async ({ payload }) => void pushes.push(JSON.parse(payload)) },
  );
  return {
    mails,
    pushes,
    emailRow: first(await t.db.select().from(emailDeliveries)),
    pushRow: first(await t.db.select().from(pushDeliveries)),
  };
}

describe("sending a kind a loaded module added", () => {
  it("speaks the entry's words in the recipient's language, links to its page and ends with the settings line", async () => {
    await queueFor("test_sent_kind", "ja");
    const { mails, pushes } = await sendQueued();
    expect(mails).toHaveLength(1);
    // The braces stay: the words are plain text, never a message format.
    expect(mails[0]).toMatchObject({ to: "hana@example.com", subject: "The {subject} (ja)" });
    expect(mails[0]?.text).toBe(
      [
        "The {body} (ja)",
        "https://app.example.com/org/test?view=all",
        "通知の受け取り方は、アプリの設定（通知）から変更できます。",
        "--\nmatchwire",
      ].join("\n\n"),
    );
    expect(mails[0]?.html).toContain('href="https://app.example.com/org/test?view=all"');
    expect(pushes).toEqual([
      {
        title: "The {subject} (ja)",
        body: "The {body} (ja)",
        url: "https://app.example.com/org/test?view=all",
        tag: `test_sent_kind:${organizationId}`,
      },
    ]);
  });

  it("names the company around the entry's own words for a reader with a seat at another one", async () => {
    const other = first(await t.db.insert(organizations).values({ name: "other" }).returning()).id;
    await queueFor("test_sent_kind", "zh-Hans", { alsoAt: other });
    const { mails, pushes } = await sendQueued();
    expect(mails[0]?.subject).toBe("The {subject} (zh-Hans)");
    expect(mails[0]?.text).toBe(
      [
        "公司：an organization",
        "The {body} (zh-Hans)",
        "请先用收到此邮件的邮箱地址登录，再打开链接。",
        "https://app.example.com/org/test?view=all",
        "你可以在应用的设置（通知）中更改通知的接收方式。",
        "--\nmatchwire",
      ].join("\n\n"),
    );
    expect(pushes).toMatchObject([{ body: "公司：an organization\nThe {body} (zh-Hans)" }]);
  });

  it("queues nothing for a seat whose only sign-in is at another company", async () => {
    const other = first(await t.db.insert(organizations).values({ name: "other" }).returning()).id;
    await queueFor("test_sent_kind", "en", { signInAt: other, alsoAt: other });
    expect(await t.db.select().from(notificationDeliveries)).toEqual([]);
  });

  it("ends a notice the person asked for with how to stop it, and says nothing about settings", async () => {
    await queueFor("test_asked_for_kind", "zh-Hant");
    const { mails, pushes } = await sendQueued();
    expect(mails[0]?.text).toBe(
      [
        "The {body} (zh-Hant)",
        "https://app.example.com/org/asked",
        "Stop it on that screen. (zh-Hant)",
        "--\nmatchwire",
      ].join("\n\n"),
    );
    expect(pushes).toHaveLength(1);
  });

  it("sends nothing once the person turned the line off, and records why", async () => {
    const { personId } = await queueFor("test_sent_kind", "en");
    for (const channel of ["email", "push"] as const) {
      await setNotificationPreference(t.db, {
        personId,
        addedRow: "test_settings_row",
        channel,
        enabled: false,
      });
    }
    const { mails, pushes, emailRow, pushRow } = await sendQueued();
    expect(mails).toEqual([]);
    expect(pushes).toEqual([]);
    expect(emailRow.lastError).toBe("test_settings_row is off for email at send time");
    expect(pushRow.lastError).toBe("test_settings_row is off for push at send time");
  });

  it("sends nothing for a queued kind whose module is no longer loaded", async () => {
    await queueFor("test_sent_kind", "en");
    await t.db.execute(sql`ALTER TABLE notification_deliveries DISABLE TRIGGER USER`);
    try {
      await t.db
        .update(notificationDeliveries)
        .set({ kind: "test_unloaded_kind" as never })
        .where(eq(notificationDeliveries.organizationId, organizationId));
    } finally {
      await t.db.execute(sql`ALTER TABLE notification_deliveries ENABLE TRIGGER USER`);
    }
    const { mails, pushes, emailRow, pushRow } = await sendQueued();
    expect([...mails, ...pushes]).toEqual([]);
    expect(emailRow.lastError).toBe("kind test_unloaded_kind has no mail catalog entry");
    expect(pushRow.lastError).toBe("kind test_unloaded_kind has no push catalog entry");
  });
});
