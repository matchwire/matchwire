import { randomUUID } from "node:crypto";
import { closeDb, organizations, persons, pushSubscriptions } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_NOTIFICATION_PREFERENCE_KINDS } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./api-settings-notifications";

/**
 * With a real database (ADR-0056), the loader folds defaults with overrides and derives
 * `emailConfigured`/`pushConfigured` from the env; the action persists one
 * cell through `setNotificationPreference` and a reload keeps it; the push
 * subscribe → list → unsubscribe roundtrip runs at the action layer
 * (SW/Push API stay browser-side, /verify's ground); bad input 400s BEFORE
 * any write. The fold/upsert semantics themselves are pinned in
 * `packages/db/src/notification-preferences.integration.test.ts`.
 */

let t: TestDb;
let previousDbUrl: string | undefined;
let previousSmtpUrl: string | undefined;
let previousSmtpFrom: string | undefined;
let previousSmsProvider: string | undefined;
const VAPID_KEYS = ["MW_VAPID_PUBLIC_KEY", "MW_VAPID_PRIVATE_KEY", "MW_VAPID_SUBJECT"] as const;
let previousVapid: Record<string, string | undefined> = {};

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  previousSmtpUrl = process.env.MW_SMTP_URL;
  previousSmtpFrom = process.env.MW_SMTP_FROM;
  previousSmsProvider = process.env.MW_SMS_PROVIDER;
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
  if (previousSmsProvider === undefined) delete process.env.MW_SMS_PROVIDER;
  else process.env.MW_SMS_PROVIDER = previousSmsProvider;
  for (const key of VAPID_KEYS) {
    const value = previousVapid[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  delete process.env.MW_SMTP_URL;
  delete process.env.MW_SMTP_FROM;
  delete process.env.MW_SMS_PROVIDER;
  for (const key of VAPID_KEYS) delete process.env[key];
  // Candidate sign-up requires a seeded organization.
  await t.db.insert(organizations).values({ name: "organization A" });
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{ cookie: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  return { cookie: cookieOf(result.headers) };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie?: string): Promise<LoaderData> {
  const request = new Request("http://localhost/api/settings-notifications", {
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

async function runAction(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/api/settings-notifications", {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

describe("/api/settings-notifications", () => {
  it("redirects an unauthenticated visitor to /signin", async () => {
    const thrown = await runLoader().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe("/signin");
  });

  it("returns default preferences and emailConfigured=false when SMTP is unset", async () => {
    const { cookie } = await candidateSession();
    const data = await runLoader(cookie);
    expect(data.emailConfigured).toBe(false);
    expect(data.pushConfigured).toBe(false);
    expect(data.vapidPublicKey).toBeNull();
    expect(Object.keys(data.preferences)).toEqual(CANDIDATE_NOTIFICATION_PREFERENCE_KINDS);
    expect(data.preferences).not.toHaveProperty("new_candidate");
    expect(data.preferences).not.toHaveProperty("interview_slot_confirmation_nudge");
    expect(data.preferences.mutual_interest.email).toBe(true);
    expect(data.preferences.message_received.email).toBe(true);
  });

  it("reports emailConfigured=true when both SMTP envs are set", async () => {
    process.env.MW_SMTP_URL = "smtp://localhost:2525";
    process.env.MW_SMTP_FROM = "matchwire <noreply@example.com>";
    const { cookie } = await candidateSession();
    const data = await runLoader(cookie);
    expect(data.emailConfigured).toBe(true);
  });

  it.each(["mutual_interest", "material_request_received"] as const)(
    "persists the %s email toggle across reload",
    async (kind) => {
      const { cookie } = await candidateSession();
      const result = await runAction(cookie, {
        _action: "set",
        kind,
        channel: "email",
        enabled: "false",
      });
      expect(result).toEqual({ ok: true, set: { kind, channel: "email" } });
      const data = await runLoader(cookie);
      expect(data.preferences[kind].email).toBe(false);
      expect(data.preferences[kind].push).toBe(true);
      expect(data.preferences[kind].sms).toBe(false);
      // Toggle back on — the upsert updates the same row.
      await runAction(cookie, {
        _action: "set",
        kind,
        channel: "email",
        enabled: "true",
      });
      const again = await runLoader(cookie);
      expect(again.preferences[kind].email).toBe(true);
    },
  );

  it("push subscribe → listed in the loader → unsubscribe roundtrip (action layer)", async () => {
    for (const key of VAPID_KEYS)
      process.env[key] = key.endsWith("SUBJECT") ? "mailto:ops@example.com" : "test-key";
    const { cookie } = await candidateSession();
    const endpoint = `https://push.example.com/sub-${randomUUID()}`;
    const result = await runAction(cookie, {
      _action: "subscribe",
      endpoint,
      p256dh: "test-p256dh",
      auth: "test-auth",
    });
    expect(result).toEqual({ ok: true });
    const data = await runLoader(cookie);
    expect(data.pushConfigured).toBe(true);
    expect(data.vapidPublicKey).toBe("test-key");
    expect(data.subscriptions).toHaveLength(1);
    expect(data.subscriptions[0]?.endpoint).toBe(endpoint);
    expect(data.subscriptions[0]?.disabledAt).toBeNull();
    expect(data.subscriptions[0]?.lastUsedAt).toBeNull();
    const deliveredAt = new Date("2026-09-01T09:30:00.000Z");
    await t.db
      .update(pushSubscriptions)
      .set({ lastUsedAt: deliveredAt })
      .where(eq(pushSubscriptions.endpoint, endpoint));
    expect((await runLoader(cookie)).subscriptions[0]?.lastUsedAt).toBe(deliveredAt.toISOString());
    // Re-subscribing the same browser upserts — no second row.
    await runAction(cookie, {
      _action: "subscribe",
      endpoint,
      p256dh: "rotated-p256dh",
      auth: "rotated-auth",
    });
    expect((await runLoader(cookie)).subscriptions).toHaveLength(1);
    // Unsubscribe removes it; a second unsubscribe is a silent no-op.
    expect(await runAction(cookie, { _action: "unsubscribe", endpoint })).toEqual({ ok: true });
    expect((await runLoader(cookie)).subscriptions).toHaveLength(0);
    expect(await runAction(cookie, { _action: "unsubscribe", endpoint })).toEqual({ ok: true });
  });

  it("subscribe keeps the first 256 characters of the User-Agent; an endpoint past 2048 or a key past 512 characters is 400", async () => {
    for (const key of VAPID_KEYS)
      process.env[key] = key.endsWith("SUBJECT") ? "mailto:ops@example.com" : "test-key";
    const { cookie } = await candidateSession();
    const endpoint = `https://push.example.com/sub-${randomUUID()}`;
    const form = new FormData();
    const fields = {
      _action: "subscribe",
      endpoint,
      p256dh: "k".repeat(512),
      auth: "a".repeat(512),
    };
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    const request = new Request("http://localhost/api/settings-notifications", {
      method: "POST",
      body: form,
      headers: { cookie, "user-agent": `${"u".repeat(256)}${"x".repeat(44)}` },
    });
    const context = new RouterContextProvider();
    let result: unknown;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      result = await action({ request, context, params: {} } as unknown as Parameters<
        typeof action
      >[0]);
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
      expect(statusOf(answer)).toBe(400);
    }
    const tooLong = await runAction(cookie, {
      _action: "unsubscribe",
      endpoint: `${base}${"e".repeat(2049 - base.length)}`,
    });
    expect(statusOf(tooLong)).toBe(400);
  });

  it("subscribe 400s when VAPID is unset or the endpoint is not https", async () => {
    const { cookie } = await candidateSession();
    // VAPID unset (beforeEach cleared it): the server refuses registration.
    expect(
      statusOf(
        await runAction(cookie, {
          _action: "subscribe",
          endpoint: "https://push.example.com/sub",
          p256dh: "k",
          auth: "a",
        }),
      ),
    ).toBe(400);
    for (const key of VAPID_KEYS) process.env[key] = "test";
    expect(
      statusOf(
        await runAction(cookie, {
          _action: "subscribe",
          endpoint: "http://push.example.com/plaintext",
          p256dh: "k",
          auth: "a",
        }),
      ),
    ).toBe(400);
    // The choke's SSRF guard (private address) maps to 400, never a 500.
    expect(
      statusOf(
        await runAction(cookie, {
          _action: "subscribe",
          endpoint: "https://10.0.0.5/push",
          p256dh: "k",
          auth: "a",
        }),
      ),
    ).toBe(400);
    expect((await runLoader(cookie)).subscriptions).toHaveLength(0);
  });

  it("400s on an unknown _action, kind, channel, or enabled value", async () => {
    const { cookie } = await candidateSession();
    expect(statusOf(await runAction(cookie, { _action: "nope" }))).toBe(400);
    expect(
      statusOf(
        await runAction(cookie, {
          _action: "set",
          kind: "job_published",
          channel: "email",
          enabled: "false",
        }),
      ),
    ).toBe(400);
    expect(
      statusOf(
        await runAction(cookie, {
          _action: "set",
          kind: "mutual_interest",
          channel: "in_app",
          enabled: "false",
        }),
      ),
    ).toBe(400);
    expect(
      statusOf(
        await runAction(cookie, {
          _action: "set",
          kind: "mutual_interest",
          channel: "email",
          enabled: "maybe",
        }),
      ),
    ).toBe(400);
    for (const kind of ["new_candidate", "interview_slot_confirmation_nudge"]) {
      expect(
        statusOf(
          await runAction(cookie, {
            _action: "set",
            kind,
            channel: "email",
            enabled: "false",
          }),
        ),
        kind,
      ).toBe(400);
    }
  });
  it("derives smsConfigured from the tap and the number's state — never the number itself", async () => {
    const { cookie } = await candidateSession();
    const unset = await runLoader(cookie);
    expect(unset.smsConfigured).toBe(false);
    process.env.MW_SMS_PROVIDER = "log";
    const none = await runLoader(cookie);
    expect(none.smsConfigured).toBe(true);
    expect(none.smsPhone).toBe("none");
    await t.db.update(persons).set({
      phone: "+818012345678",
      phoneContactUse: false,
    });
    expect((await runLoader(cookie)).smsPhone).toBe("auth_only");
    await t.db.update(persons).set({ phoneContactUse: true });
    const contact = await runLoader(cookie);
    expect(contact.smsPhone).toBe("contact");
    expect(JSON.stringify(contact)).not.toContain("+818012345678");
  });

  it("persists the reminder sms cell and refuses every other kind's sms cell by identity", async () => {
    const { cookie } = await candidateSession();
    const saved = await runAction(cookie, {
      _action: "set",
      kind: "interview_reminder",
      channel: "sms",
      enabled: "false",
    });
    expect(saved).toEqual({ ok: true, set: { kind: "interview_reminder", channel: "sms" } });
    expect((await runLoader(cookie)).preferences.interview_reminder.sms).toBe(false);
    for (const kind of CANDIDATE_NOTIFICATION_PREFERENCE_KINDS) {
      if (kind === "interview_reminder") continue;
      expect(
        statusOf(
          await runAction(cookie, { _action: "set", kind, channel: "sms", enabled: "true" }),
        ),
        kind,
      ).toBe(400);
    }
  });
});
