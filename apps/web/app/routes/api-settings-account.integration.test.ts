import { randomUUID } from "node:crypto";
import {
  candidateAuthAccounts,
  candidateAuthSessions,
  candidateAuthTwoFactors,
  candidateAuthUsers,
  closeDb,
  hashPhoneVerificationCode,
  organizations,
  persons,
  phoneVerificationRequests,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { and, eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import enAuth from "../locales/en/auth.json";
import enSettings from "../locales/en/settings.json";
import { action, loader } from "./api-settings-account";

let t: TestDb;
let previousDbUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.insert(organizations).values({ name: "organization A" });
  vi.stubEnv("S3_BUCKET", "");
  vi.stubEnv("S3_ACCESS_KEY_ID", "");
  vi.stubEnv("S3_SECRET_ACCESS_KEY", "");
  // SMS pinned OFF for the same reason — the phone tests stub the log driver.
  vi.stubEnv("MW_SMS_PROVIDER", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{ cookie: string; personId: string; email: string }> {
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
  return { cookie: cookieOf(result.headers), personId: person.id, email };
}

type Middleware = Parameters<typeof loader>[0];

async function runLoader(cookie?: string): Promise<{ result?: unknown; thrown?: Response }> {
  const request = new Request("http://localhost/api/settings-account", {
    headers: cookie === undefined ? {} : { cookie },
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

/** Run the account action on a prebuilt form (multipart-capable) as the router would. */
async function runForm(cookie: string, form: FormData): Promise<unknown> {
  const request = new Request("http://localhost/api/settings-account", {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Middleware);
    return new Response(null);
  });
  return result;
}

async function runIntent(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return await runForm(cookie, form);
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

/** A minimal real PNG header the server-side sniffer accepts. */
function pngBytes(): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  bytes.set([0, 0, 2, 0], 16); // width 512
  bytes.set([0, 0, 2, 0], 20); // height 512
  return bytes;
}

async function avatarRefOf(personId: string): Promise<string | null> {
  const [row] = await t.db
    .select({ avatarRef: persons.avatarRef })
    .from(persons)
    .where(eq(persons.id, personId));
  return row?.avatarRef ?? null;
}

describe("/api/settings-account loader", () => {
  it("sends unauthenticated candidates to /signin", async () => {
    const { thrown } = await runLoader();
    expect(thrown).toBeInstanceOf(Response);
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toContain("/signin");
  });

  it("returns the identity email and flags for hiding entire avatar and phone sections", async () => {
    const { cookie, email } = await candidateSession();
    const { result } = await runLoader(cookie);
    expect(result).toEqual({
      email,
      avatarStorageConfigured: false,
      timeZone: null,
      phone: {
        smsConfigured: false,
        allowedCountries: [],
        phone: null,
        contactUse: false,
        twoFactorEnabled: false,
        pending: null,
        deleteAsksPassword: false,
      },
    });
  });
});

describe("/api/settings-account action (storage pinned OFF — the e2e/VRT degrade posture)", () => {
  it("upload-avatar without storage answers the typed degrade with zero writes", async () => {
    const { cookie, personId } = await candidateSession();
    const form = new FormData();
    form.set("_action", "upload-avatar");
    form.append(
      "avatar",
      new File([pngBytes().buffer as ArrayBuffer], "avatar.jpg", { type: "image/jpeg" }),
    );
    const result = await runForm(cookie, form);
    expect(statusOf(result)).toBe(400);
    expect((result as { data: unknown }).data).toEqual({
      error: enSettings.avatar.error.storage_unconfigured,
    });
    expect(await avatarRefOf(personId)).toBeNull();
  });

  it("upload-avatar without a file is one invalid submission", async () => {
    const { cookie } = await candidateSession();
    const result = await runIntent(cookie, { _action: "upload-avatar" });
    expect(statusOf(result)).toBe(400);
  });

  it("delete-avatar with no avatar is idempotent ok", async () => {
    const { cookie, personId } = await candidateSession();
    const result = await runIntent(cookie, { _action: "delete-avatar" });
    expect(result).toEqual({ ok: true });
    expect(await avatarRefOf(personId)).toBeNull();
  });

  it("saves the time zone and restores device detection for an empty value", async () => {
    const { cookie } = await candidateSession();
    expect(await runIntent(cookie, { _action: "save-time-zone", timeZone: "Asia/Tokyo" })).toEqual({
      ok: true,
    });
    expect((await runLoader(cookie)).result).toMatchObject({ timeZone: "Asia/Tokyo" });
    expect(await runIntent(cookie, { _action: "save-time-zone", timeZone: "" })).toEqual({
      ok: true,
    });
    expect((await runLoader(cookie)).result).toMatchObject({ timeZone: null });
  });

  it("returns a typed 400 for invalid time zones", async () => {
    const { cookie } = await candidateSession();
    const result = await runIntent(cookie, {
      _action: "save-time-zone",
      timeZone: "Not/A_Real_Zone",
    });
    expect(statusOf(result)).toBe(400);
  });

  it("rejects unknown candidate actions including staff-only save-name with 400", async () => {
    const { cookie } = await candidateSession();
    const bad = await runIntent(cookie, { _action: "erase" });
    expect(statusOf(bad)).toBe(400);
    expect(typeof ((bad as { data?: { error?: unknown } }).data?.error ?? null)).toBe("string");
    const staffOnly = await runIntent(cookie, {
      _action: "save-name",
      name: "Hana Smith",
    });
    expect(statusOf(staffOnly)).toBe(400);
  });
});

describe("/api/settings-account action — phone intents (log driver)", () => {
  beforeEach(() => {
    vi.stubEnv("MW_SMS_PROVIDER", "log");
  });

  /** Force the person's active request code to a known value (the e2e helper shape). */
  async function forceCode(personId: string, code: string): Promise<void> {
    const [row] = await t.db
      .select({ id: phoneVerificationRequests.id })
      .from(phoneVerificationRequests)
      .where(eq(phoneVerificationRequests.personId, personId));
    if (row === undefined) throw new Error("no verification request");
    await t.db
      .update(phoneVerificationRequests)
      .set({ codeHash: hashPhoneVerificationCode(row.id, code) })
      .where(eq(phoneVerificationRequests.id, row.id));
  }

  it("registers a phone through phone-start and phone-verify and reloads its status (AC1/AC4)", async () => {
    const { cookie, personId } = await candidateSession();
    expect(
      await runIntent(cookie, {
        _action: "phone-start",
        countryCode: "81",
        phoneNumber: "090-1234-5678",
      }),
    ).toEqual({ ok: true });
    await forceCode(personId, "123456");
    expect(await runIntent(cookie, { _action: "phone-verify", code: "123456" })).toEqual({
      ok: true,
    });
    expect((await runLoader(cookie)).result).toMatchObject({
      phone: { phone: "+819012345678", contactUse: true, pending: null },
    });
  });

  it("shows distinct 400 messages for invalid format, unsupported country and mismatch (AC2)", async () => {
    const { cookie } = await candidateSession();
    const invalid = await runIntent(cookie, {
      _action: "phone-start",
      countryCode: "81",
      phoneNumber: "abc",
    });
    expect(statusOf(invalid)).toBe(400);
    expect((invalid as { data: unknown }).data).toEqual({
      error: enSettings.phone.error.invalid_phone,
    });
    const country = await runIntent(cookie, {
      _action: "phone-start",
      countryCode: "1",
      phoneNumber: "2125550100",
    });
    expect(statusOf(country)).toBe(400);
    expect((country as { data: unknown }).data).toEqual({
      error: enSettings.phone.error.country_not_allowed,
    });
    const noRequest = await runIntent(cookie, { _action: "phone-verify", code: "123456" });
    expect(statusOf(noRequest)).toBe(400);
    expect((noRequest as { data: unknown }).data).toEqual({
      error: enSettings.phone.error.no_active_request,
    });
  });

  it("keeps cancellation and deletion idempotent and explains unavailable SMS on start (AC8/AC11)", async () => {
    const { cookie } = await candidateSession();
    expect(await runIntent(cookie, { _action: "phone-cancel" })).toEqual({ ok: true });
    expect(await runIntent(cookie, { _action: "phone-delete" })).toEqual({ ok: true });
    vi.stubEnv("MW_SMS_PROVIDER", "");
    const degraded = await runIntent(cookie, {
      _action: "phone-start",
      countryCode: "81",
      phoneNumber: "09012345678",
    });
    expect(statusOf(degraded)).toBe(400);
    expect((degraded as { data: unknown }).data).toEqual({
      error: enSettings.phone.error.sms_unconfigured,
    });
  });
});

/**
 * The phone delete with two-factor on (D-015, docs/decisions/0273
 * decision 8): the number is the channel of the second factor's codes, so
 * deleting it turns two-factor off, and a password holder is asked for the
 * password even right after a sign-in. A refusal names the field and changes
 * nothing; an accepted password deletes in the one transaction, sets the
 * session's last-verified time and makes no new session.
 */
describe("phone-delete requires a password for password holders using 2FA", () => {
  const PASSWORD = "correct horse battery";
  const HOUR_AGO = () => new Date(Date.now() - 60 * 60 * 1000);

  beforeEach(() => {
    vi.stubEnv("MW_SMS_PROVIDER", "log");
  });

  async function turnTwoFactorOn(personId: string): Promise<void> {
    await t.db
      .update(persons)
      .set({ phone: "+819012345678", phoneContactUse: true })
      .where(eq(persons.id, personId));
    const user = first(
      await t.db.select().from(candidateAuthUsers).where(eq(candidateAuthUsers.personId, personId)),
    );
    await t.db
      .update(candidateAuthUsers)
      .set({ twoFactorEnabled: true })
      .where(eq(candidateAuthUsers.id, user.id));
    await t.db
      .insert(candidateAuthTwoFactors)
      .values({ userId: user.id, secret: "secret", backupCodes: "[]" });
  }

  async function dropPassword(personId: string): Promise<void> {
    const user = first(
      await t.db.select().from(candidateAuthUsers).where(eq(candidateAuthUsers.personId, personId)),
    );
    await t.db
      .delete(candidateAuthAccounts)
      .where(
        and(
          eq(candidateAuthAccounts.userId, user.id),
          eq(candidateAuthAccounts.providerId, "credential"),
        ),
      );
  }

  async function stateOf(personId: string) {
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    const user = first(
      await t.db.select().from(candidateAuthUsers).where(eq(candidateAuthUsers.personId, personId)),
    );
    const factors = await t.db
      .select()
      .from(candidateAuthTwoFactors)
      .where(eq(candidateAuthTwoFactors.userId, user.id));
    return {
      phone: person.phone,
      twoFactorEnabled: user.twoFactorEnabled,
      factors: factors.length,
    };
  }

  const lastVerifiedAt = async (): Promise<Date | null> =>
    first(await t.db.select().from(candidateAuthSessions)).lastVerifiedAt ?? null;

  const deleteAsksPasswordOf = async (cookie: string): Promise<unknown> =>
    ((await runLoader(cookie)).result as { phone: { deleteAsksPassword: unknown } }).phone
      .deleteAsksPassword;

  it.each([
    ["missing password", {}, enAuth.errors.passwordRequired],
    ["blank password", { password: "" }, enAuth.errors.passwordRequired],
    ["incorrect password", { password: "wrong password" }, enAuth.errors.currentPasswordInvalid],
  ])(
    "returns a field-specific 400 for %s even after sign-in and preserves phone, 2FA and enrollment",
    async (_label, fields, sentence) => {
      const { cookie, personId } = await candidateSession();
      await turnTwoFactorOn(personId);
      expect(await deleteAsksPasswordOf(cookie)).toBe(true);
      const refused = await runIntent(cookie, { _action: "phone-delete", ...fields });
      expect(statusOf(refused)).toBe(400);
      expect((refused as { data: unknown }).data).toEqual({ error: sentence, field: "password" });
      expect(await stateOf(personId)).toEqual({
        phone: "+819012345678",
        twoFactorEnabled: true,
        factors: 1,
      });
    },
  );

  it("removes phone, 2FA and enrollment together on valid password and refreshes session time without rotating cookies", async () => {
    const { cookie, personId } = await candidateSession();
    await turnTwoFactorOn(personId);
    const aged = HOUR_AGO();
    await t.db.update(candidateAuthSessions).set({ lastVerifiedAt: aged });
    const accepted = await runIntent(cookie, { _action: "phone-delete", password: PASSWORD });
    // A plain object, not `data(…)`: no status, no headers, no Set-Cookie.
    expect(accepted).toEqual({ ok: true });
    expect(await stateOf(personId)).toEqual({ phone: null, twoFactorEnabled: false, factors: 0 });
    expect((await lastVerifiedAt())?.getTime()).toBeGreaterThan(aged.getTime());
    // The same cookie still reads the tab, and the delete no longer asks.
    expect(await deleteAsksPasswordOf(cookie)).toBe(false);
  });

  it("permits deletion without a password when 2FA or credentials are absent but rejects an incorrect supplied password", async () => {
    const off = await candidateSession();
    await t.db
      .update(persons)
      .set({ phone: "+819012345678", phoneContactUse: true })
      .where(eq(persons.id, off.personId));
    expect(await deleteAsksPasswordOf(off.cookie)).toBe(false);
    const wrong = await runIntent(off.cookie, {
      _action: "phone-delete",
      password: "wrong password",
    });
    expect(statusOf(wrong)).toBe(400);
    expect((wrong as { data: unknown }).data).toEqual({
      error: enAuth.errors.currentPasswordInvalid,
      field: "password",
    });
    expect((await stateOf(off.personId)).phone).toBe("+819012345678");
    expect(await runIntent(off.cookie, { _action: "phone-delete" })).toEqual({ ok: true });
    expect((await stateOf(off.personId)).phone).toBeNull();

    const passwordless = await candidateSession();
    await turnTwoFactorOn(passwordless.personId);
    await dropPassword(passwordless.personId);
    expect(await deleteAsksPasswordOf(passwordless.cookie)).toBe(false);
    expect(await runIntent(passwordless.cookie, { _action: "phone-delete" })).toEqual({ ok: true });
    expect(await stateOf(passwordless.personId)).toEqual({
      phone: null,
      twoFactorEnabled: false,
      factors: 0,
    });
  });
});
