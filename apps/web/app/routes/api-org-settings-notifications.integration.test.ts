import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  notificationPreferences,
  organizations,
  persons,
  pushSubscriptions,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  installNotificationKinds,
  STAFF_NOTIFICATION_PREFERENCE_KINDS,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./api-org-settings-notifications";

// A module's line beside the core rows. The core rows every case below reads stay as they are.
const label = { en: "Added line", ja: "足した行", "zh-Hans": "添加的行", "zh-Hant": "新增的列" };
const words = { subject: "A subject", body: "A body." };
installNotificationKinds([
  {
    kind: "test_sent_kind",
    workClass: "deadline",
    subjectKind: "organization",
    description: "a kind a test added.",
    displayName: label,
    send: {
      copy: { en: words, ja: words, "zh-Hans": words, "zh-Hant": words },
      path: "/org/test",
      control: { settingsRow: { key: "test_added_row", label } },
    },
  },
]);

const VAPID_KEYS = ["MW_VAPID_PUBLIC_KEY", "MW_VAPID_PRIVATE_KEY", "MW_VAPID_SUBJECT"] as const;

let t: TestDb;
let previousDbUrl: string | undefined;
let previousSmtpUrl: string | undefined;
let previousSmtpFrom: string | undefined;
let previousVapid: Record<string, string | undefined>;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  previousSmtpUrl = process.env.MW_SMTP_URL;
  previousSmtpFrom = process.env.MW_SMTP_FROM;
  previousVapid = Object.fromEntries(VAPID_KEYS.map((key) => [key, process.env[key]]));
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  if (previousSmtpUrl === undefined) delete process.env.MW_SMTP_URL;
  else process.env.MW_SMTP_URL = previousSmtpUrl;
  if (previousSmtpFrom === undefined) delete process.env.MW_SMTP_FROM;
  else process.env.MW_SMTP_FROM = previousSmtpFrom;
  for (const key of VAPID_KEYS) {
    if (previousVapid[key] === undefined) delete process.env[key];
    else process.env[key] = previousVapid[key];
  }
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  delete process.env.MW_SMTP_URL;
  delete process.env.MW_SMTP_FROM;
  for (const key of VAPID_KEYS) delete process.env[key];
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member of `role`; returns cookie + identity. */
async function staffSession(
  role: "admin" | "member" | "evaluator" = "member",
): Promise<{ cookie: string; personId: string; subjectToken: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const [person] = await t.db
    .select({ id: persons.id, subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after acceptance");
  return {
    cookie: cookieOf(signedIn.headers),
    personId: person.id,
    subjectToken: person.subjectToken,
  };
}

async function candidateSession(): Promise<{ cookie: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  return { cookie: cookieOf(result.headers) };
}

type Middleware = Parameters<typeof loader>[0];

async function runLoader(
  cookie?: string,
  acceptLanguage?: string,
): Promise<{ result?: unknown; thrown?: Response }> {
  const request = new Request("http://localhost/api/org-settings-notifications", {
    headers: {
      ...(cookie !== undefined && { cookie }),
      ...(acceptLanguage !== undefined && { "accept-language": acceptLanguage }),
    },
  });
  const context = new RouterContextProvider();
  const out: { result?: unknown; thrown?: Response } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      out.result = await loader({ request, context, params: {} } as unknown as Middleware);
    } catch (error) {
      if (error instanceof Response) out.thrown = error;
      else throw error;
    }
    return new Response(null);
  });
  return out;
}

async function runAction(
  cookie: string | undefined,
  fields: Record<string, string>,
): Promise<{ result?: unknown; thrown?: Response }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/api/org-settings-notifications", {
    method: "POST",
    body: form,
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  const out: { result?: unknown; thrown?: Response } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      out.result = await action({ request, context, params: {} } as unknown as Middleware);
    } catch (error) {
      if (error instanceof Response) out.thrown = error;
      else throw error;
    }
    return new Response(null);
  });
  return out;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

interface LoaderShape {
  rows: string[];
  preferences: Record<string, { email: boolean; push: boolean }>;
  addedRows: Array<{ key: string; label: string; email: boolean; push: boolean }>;
  emailConfigured: boolean;
  pushConfigured: boolean;
  vapidPublicKey: string | null;
  subscriptions: Array<{ id: string; endpoint: string; lastUsedAt: string | null }>;
}

describe("/api/org-settings-notifications loader", () => {
  it("redirects anonymous and candidate sessions to /org/signin", async () => {
    const anonymous = await runLoader();
    expect(anonymous.thrown?.status).toBe(302);
    expect(anonymous.thrown?.headers.get("location")).toContain("/org/signin");
    const candidate = await candidateSession();
    const crossRealm = await runLoader(candidate.cookie);
    expect(crossRealm.thrown?.status).toBe(302);
    expect(crossRealm.thrown?.headers.get("location")).toContain("/org/signin");
  });

  it("returns all member rows with preferences on by default and reports missing SMTP settings", async () => {
    const staff = await staffSession("member");
    const { result } = await runLoader(staff.cookie);
    const shape = result as LoaderShape;
    expect(shape.rows).toEqual([...STAFF_NOTIFICATION_PREFERENCE_KINDS]);
    expect(Object.keys(shape.preferences).sort()).toEqual([...shape.rows].sort());
    expect(shape.preferences.mutual_interest).toEqual({ email: true, push: true, sms: false });
    expect(shape.preferences).not.toHaveProperty("new_candidate");
    expect(shape.emailConfigured).toBe(false);
    expect(shape.pushConfigured).toBe(false);
    expect(shape.vapidPublicKey).toBeNull();
    expect(shape.subscriptions).toEqual([]);
  });

  it("returns only evaluation rows for evaluators and every row in mock order for admins", async () => {
    const evaluator = await staffSession("evaluator");
    const evaluatorShape = (await runLoader(evaluator.cookie)).result as LoaderShape;
    expect(evaluatorShape.rows).toEqual(["evaluation_requested"]);
    expect(Object.keys(evaluatorShape.preferences)).toEqual(["evaluation_requested"]);

    const admin = await staffSession("admin");
    const adminShape = (await runLoader(admin.cookie)).result as LoaderShape;
    expect(adminShape.rows).toEqual([...STAFF_NOTIFICATION_PREFERENCE_KINDS]);
  });

  it("reports emailConfigured with both SMTP settings", async () => {
    process.env.MW_SMTP_URL = "smtp://localhost:2525";
    process.env.MW_SMTP_FROM = "matchwire <noreply@example.com>";
    const staff = await staffSession("member");
    const shape = (await runLoader(staff.cookie)).result as LoaderShape;
    expect(shape.emailConfigured).toBe(true);
  });
});

describe("/api/org-settings-notifications action", () => {
  it("persists visible row preferences across reload", async () => {
    const staff = await staffSession("member");
    const saved = await runAction(staff.cookie, {
      _action: "set",
      kind: "mutual_interest",
      channel: "email",
      enabled: "false",
    });
    expect(saved.result).toEqual({ ok: true, set: { kind: "mutual_interest", channel: "email" } });
    const shape = (await runLoader(staff.cookie)).result as LoaderShape;
    expect(shape.preferences.mutual_interest?.email).toBe(false);
    expect(shape.preferences.mutual_interest?.push).toBe(true);
  });

  it("offers a module's line in the reader's language and keeps each channel's choice", async () => {
    const staff = await staffSession("member");
    const saved = await runAction(staff.cookie, {
      _action: "set",
      kind: "test_added_row",
      channel: "push",
      enabled: "false",
    });
    expect(saved.result).toEqual({ ok: true, set: { kind: "test_added_row", channel: "push" } });
    for (const [language, name] of [
      ["en", "Added line"],
      ["ja", "足した行"],
    ] as const) {
      const shape = (await runLoader(staff.cookie, language)).result as LoaderShape;
      expect(shape.addedRows).toEqual([
        { key: "test_added_row", label: name, email: true, push: false },
      ]);
    }
  });

  it("neither shows a module's line to an evaluator nor saves it, and refuses an unknown line and sms", async () => {
    const evaluator = await staffSession("evaluator");
    const member = await staffSession("member");
    expect(((await runLoader(evaluator.cookie)).result as LoaderShape).addedRows).toEqual([]);
    const set = { _action: "set", kind: "test_added_row", channel: "email", enabled: "false" };
    for (const [cookie, fields] of [
      [evaluator.cookie, set],
      [member.cookie, { ...set, kind: "test_unknown_row" }],
      [member.cookie, { ...set, kind: "test_sent_kind" }],
      [member.cookie, { ...set, channel: "sms" }],
    ] as const) {
      expect(statusOf((await runAction(cookie, fields)).result), JSON.stringify(fields)).toBe(400);
    }
    expect(await t.db.select().from(notificationPreferences)).toEqual([]);
  });

  it("rejects staff SMS changes with 400 even for visible rows", async () => {
    const staff = await staffSession("member");
    // Members can see mutual_interest rows. The channel gate blocks delivery.
    const refused = await runAction(staff.cookie, {
      _action: "set",
      kind: "mutual_interest",
      channel: "sms",
      enabled: "true",
    });
    expect(statusOf(refused.result)).toBe(400);
    const shape = (await runLoader(staff.cookie)).result as LoaderShape;
    expect(shape.preferences.mutual_interest?.email).toBe(true);
  });

  it("returns typed 400 for out-of-role mutual_interest and retired new_candidate (AC7)", async () => {
    const evaluator = await staffSession("evaluator");
    const foreign = await runAction(evaluator.cookie, {
      _action: "set",
      kind: "mutual_interest",
      channel: "email",
      enabled: "false",
    });
    expect(statusOf(foreign.result)).toBe(400);

    // A retired row left the preference vocabulary with its fire point — a
    // set against it is a client problem for every role (the kind itself
    // stays DORMANT in the closed delivery vocabulary).
    const member = await staffSession("member");
    const retired = await runAction(member.cookie, {
      _action: "set",
      kind: "new_candidate",
      channel: "email",
      enabled: "false",
    });
    expect(statusOf(retired.result)).toBe(400);
  });

  it("rejects candidate-only kinds and invalid action, kind, channel or enabled values with 400", async () => {
    const staff = await staffSession("member");
    for (const fields of [
      { _action: "set", kind: "candidacy_stage_changed", channel: "email", enabled: "false" },
      {
        _action: "set",
        kind: "interview_slot_confirmation_nudge",
        channel: "email",
        enabled: "false",
      },
      { _action: "set", kind: "mutual_interest", channel: "webhook", enabled: "false" },
      { _action: "set", kind: "mutual_interest", channel: "email", enabled: "maybe" },
      { _action: "unknown" },
    ]) {
      const refused = await runAction(staff.cookie, fields as Record<string, string>);
      expect(statusOf(refused.result), JSON.stringify(fields)).toBe(400);
    }
  });

  it("subscribes, loads and unsubscribes push with VAPID", async () => {
    process.env.MW_VAPID_PUBLIC_KEY = "test-public";
    process.env.MW_VAPID_PRIVATE_KEY = "test-private";
    process.env.MW_VAPID_SUBJECT = "mailto:ops@example.com";
    const staff = await staffSession("member");
    const endpoint = `https://push.example.com/${randomUUID()}`;
    const subscribed = await runAction(staff.cookie, {
      _action: "subscribe",
      endpoint,
      p256dh: "key-p256dh",
      auth: "key-auth",
    });
    expect(subscribed.result).toEqual({ ok: true });
    const shape = (await runLoader(staff.cookie)).result as LoaderShape;
    expect(shape.pushConfigured).toBe(true);
    expect(shape.vapidPublicKey).toBe("test-public");
    expect(shape.subscriptions.map((row) => row.endpoint)).toEqual([endpoint]);
    expect(shape.subscriptions[0]?.lastUsedAt).toBeNull();
    const deliveredAt = new Date("2026-09-01T09:30:00.000Z");
    await t.db
      .update(pushSubscriptions)
      .set({ lastUsedAt: deliveredAt })
      .where(eq(pushSubscriptions.endpoint, endpoint));
    const stamped = (await runLoader(staff.cookie)).result as LoaderShape;
    expect(stamped.subscriptions[0]?.lastUsedAt).toBe(deliveredAt.toISOString());
    const unsubscribed = await runAction(staff.cookie, { _action: "unsubscribe", endpoint });
    expect(unsubscribed.result).toEqual({ ok: true });
    const after = (await runLoader(staff.cookie)).result as LoaderShape;
    expect(after.subscriptions).toEqual([]);
  });

  it("subscribe keeps the first 256 characters of the User-Agent; an endpoint past 2048 or a key past 512 characters is 400", async () => {
    process.env.MW_VAPID_PUBLIC_KEY = "test-public";
    process.env.MW_VAPID_PRIVATE_KEY = "test-private";
    process.env.MW_VAPID_SUBJECT = "mailto:ops@example.com";
    const { cookie } = await staffSession("member");
    const endpoint = `https://push.example.com/sub-${randomUUID()}`;
    const form = new FormData();
    const fields = {
      _action: "subscribe",
      endpoint,
      p256dh: "k".repeat(512),
      auth: "a".repeat(512),
    };
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    const request = new Request("http://localhost/api/org-settings-notifications", {
      method: "POST",
      body: form,
      headers: { cookie, "user-agent": `${"u".repeat(256)}${"x".repeat(44)}` },
    });
    const context = new RouterContextProvider();
    let result: unknown;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      result = await action({ request, context, params: {} } as unknown as Middleware);
      return new Response(null);
    });
    expect(result).toEqual({ ok: true });
    const rows = await t.db
      .select({ userAgent: pushSubscriptions.userAgent })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, endpoint));
    expect(rows).toEqual([{ userAgent: "u".repeat(256) }]);

    const base = "https://push.example.com/";
    const refused: Record<string, string>[] = [
      { endpoint: `${base}${"e".repeat(2049 - base.length)}`, p256dh: "k", auth: "a" },
      { endpoint, p256dh: "k".repeat(513), auth: "a" },
      { endpoint, p256dh: "k", auth: "a".repeat(513) },
    ];
    for (const entry of refused) {
      const answer = await runAction(cookie, { _action: "subscribe", ...entry });
      expect(statusOf(answer.result)).toBe(400);
    }
    const tooLong = await runAction(cookie, {
      _action: "unsubscribe",
      endpoint: `${base}${"e".repeat(2049 - base.length)}`,
    });
    expect(statusOf(tooLong.result)).toBe(400);
  });

  it("rejects missing VAPID and non-HTTPS endpoints with 400", async () => {
    const staff = await staffSession("member");
    const unconfigured = await runAction(staff.cookie, {
      _action: "subscribe",
      endpoint: `https://push.example.com/${randomUUID()}`,
      p256dh: "key-p256dh",
      auth: "key-auth",
    });
    expect(statusOf(unconfigured.result)).toBe(400);
    process.env.MW_VAPID_PUBLIC_KEY = "test-public";
    process.env.MW_VAPID_PRIVATE_KEY = "test-private";
    process.env.MW_VAPID_SUBJECT = "mailto:ops@example.com";
    const insecure = await runAction(staff.cookie, {
      _action: "subscribe",
      endpoint: "http://push.example.com/insecure",
      p256dh: "key-p256dh",
      auth: "key-auth",
    });
    expect(statusOf(insecure.result)).toBe(400);
  });

  it("redirects anonymous and candidate actions to /org/signin", async () => {
    const anonymous = await runAction(undefined, { _action: "set" });
    expect(anonymous.thrown?.status).toBe(302);
    const candidate = await candidateSession();
    const crossRealm = await runAction(candidate.cookie, { _action: "set" });
    expect(crossRealm.thrown?.status).toBe(302);
    expect(crossRealm.thrown?.headers.get("location")).toContain("/org/signin");
  });
});
