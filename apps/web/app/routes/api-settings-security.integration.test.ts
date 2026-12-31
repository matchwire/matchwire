import { randomUUID } from "node:crypto";
import {
  candidateAuthAccounts,
  candidateAuthPasskeys,
  candidateAuthSessions,
  candidateAuthTwoFactors,
  candidateAuthUsers,
  closeDb,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { and, eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./api-settings-security";

let t: TestDb;
let previousDbUrl: string | undefined;
let info: MockInstance<typeof console.info>;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  vi.stubEnv("MW_SMS_PROVIDER", "log");
  vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "1000");
  await closeDb();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.insert(organizations).values({ name: "organization A" });
  info = vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  info.mockRestore();
});

/** The 6-digit code carried by the LAST logged SMS (body, not destination). */
function lastSmsCode(): string {
  const line = info.mock.calls
    .map((args) => String(args[0] ?? ""))
    .filter((entry) => entry.startsWith("sms:log"))
    .at(-1);
  const code = line?.match(/body=".*?(\d{6})/)?.[1];
  if (code === undefined) throw new Error(`no code in sms log: ${String(line)}`);
  return code;
}

const jaHeaders = (cookie?: string): HeadersInit => ({
  "accept-language": "en",
  ...(cookie === undefined ? {} : { cookie }),
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{ cookie: string; personId: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: jaHeaders() }),
    { email, password: "correct horse battery" },
  );
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  return { cookie: cookieOf(result.headers), personId: person.id };
}

type Middleware = Parameters<typeof loader>[0];

async function runLoader(cookie?: string): Promise<{ result?: unknown; thrown?: Response }> {
  const request = new Request("http://localhost/api/settings-security", {
    headers: jaHeaders(cookie),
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
  cookie: string,
  fields: Record<string, string>,
): Promise<{ result?: unknown; thrown?: Response }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/api/settings-security", {
    method: "POST",
    body: form,
    headers: jaHeaders(cookie),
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
const dataOf = (result: unknown): Record<string, unknown> =>
  ((result as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>;
const headersOf = (result: unknown): Headers =>
  new Headers((result as { init?: { headers?: HeadersInit } }).init?.headers);

describe("/api/settings-security loader", () => {
  it("sends unauthenticated candidates to /signin", async () => {
    const { thrown } = await runLoader();
    expect(thrown).toBeInstanceOf(Response);
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toContain("/signin");
  });

  it("returns hasCredential, disabled 2FA, no passkeys and SMS settings for password signups", async () => {
    const { cookie } = await candidateSession();
    const { result } = await runLoader(cookie);
    expect(result).toEqual({
      hasCredential: true,
      twoFactorStartAsksPassword: false,
      twoFactorEnabled: false,
      passkeys: [],
      passkeyRegistration: "ready",
      sms: {
        configured: true,
        allowedCountries: [{ alpha2: "JP", callingCode: "81" }],
        phone: null,
        enrollment: null,
      },
    });
  });

  it("lists passkeys with id, name and createdAt", async () => {
    const { cookie } = await candidateSession();
    const [user] = await t.db.select().from(candidateAuthUsers);
    if (user === undefined) throw new Error("auth user missing");
    await t.db.insert(candidateAuthPasskeys).values({
      userId: user.id,
      name: "MacBook Touch ID",
      publicKey: "pk-placeholder",
      credentialID: randomUUID(),
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: new Date("2026-08-01T00:00:00Z"),
    });
    const { result } = await runLoader(cookie);
    const passkeys = (result as { passkeys: { name: string | null; createdAt: string | null }[] })
      .passkeys;
    expect(passkeys).toHaveLength(1);
    expect(passkeys[0]?.name).toBe("MacBook Touch ID");
    expect(passkeys[0]?.createdAt).toBe("2026-08-01T00:00:00.000Z");
  });
});

/**
 * The passkey list's order — registration order, oldest first, ties by row
 * id, a row without a registration time last. Every case inserts its rows in
 * an order other than the one it expects back, so a read that returns rows
 * as the table happens to hold them fails here.
 */
describe("passkey ordering in the /api/settings-security loader", () => {
  async function passkeySeat(): Promise<{
    cookie: string;
    add: (name: string, createdAt: Date | null, id?: string) => Promise<void>;
    names: () => Promise<(string | null)[]>;
  }> {
    const { cookie } = await candidateSession();
    const [user] = await t.db.select().from(candidateAuthUsers);
    if (user === undefined) throw new Error("auth user missing");
    return {
      cookie,
      add: async (name, createdAt, id) => {
        await t.db.insert(candidateAuthPasskeys).values({
          ...(id === undefined ? {} : { id }),
          userId: user.id,
          name,
          publicKey: "pk-placeholder",
          credentialID: randomUUID(),
          counter: 0,
          deviceType: "singleDevice",
          backedUp: false,
          createdAt,
        });
      },
      names: async () => {
        const { result } = await runLoader(cookie);
        return (result as { passkeys: { name: string | null }[] }).passkeys.map(
          (passkey) => passkey.name,
        );
      },
    };
  }

  it("returns three registrations oldest first despite reverse insertion", async () => {
    const seat = await passkeySeat();
    await seat.add("third", new Date("2026-02-05T00:00:00Z"));
    await seat.add("second", new Date("2026-02-04T00:00:00Z"));
    await seat.add("first", new Date("2026-02-03T00:00:00Z"));
    expect(await seat.names()).toEqual(["first", "second", "third"]);
  });

  it("breaks registration time ties by ascending row id", async () => {
    const seat = await passkeySeat();
    const at = new Date("2026-02-03T00:00:00Z");
    await seat.add("higher id", at, "ffffffff-0000-4000-8000-000000000002");
    await seat.add("lower id", at, "00000000-0000-4000-8000-000000000001");
    expect(await seat.names()).toEqual(["lower id", "higher id"]);
  });

  it("places undated registrations last regardless of insertion order", async () => {
    const seat = await passkeySeat();
    await seat.add("no time", null);
    await seat.add("second", new Date("2026-02-04T00:00:00Z"));
    await seat.add("first", new Date("2026-02-03T00:00:00Z"));
    expect(await seat.names()).toEqual(["first", "second", "no time"]);
  });

  it("preserves order when sign-in updates the oldest passkey counter", async () => {
    const seat = await passkeySeat();
    await seat.add("third", new Date("2026-02-05T00:00:00Z"));
    await seat.add("second", new Date("2026-02-04T00:00:00Z"));
    await seat.add("first", new Date("2026-02-03T00:00:00Z"));
    await t.db
      .update(candidateAuthPasskeys)
      .set({ counter: 1 })
      .where(eq(candidateAuthPasskeys.name, "first"));
    expect(await seat.names()).toEqual(["first", "second", "third"]);
  });
});

describe("SMS 2FA and passkey actions in /api/settings-security", () => {
  it("shows the registered number, activates with backup codes and rotates cookies on activation and deactivation", async () => {
    const { cookie, personId } = await candidateSession();
    await t.db
      .update(persons)
      .set({ phone: "+819012345678", phoneContactUse: true })
      .where(eq(persons.id, personId));
    const started = await runAction(cookie, {
      intent: "start-2fa",
      password: "correct horse battery",
    });
    const startedData = dataOf(started.result) as {
      twoFactorStage?: string;
      sentTo?: string;
      expiresAt?: string;
      backupCodes?: string[];
    };
    expect(startedData.twoFactorStage).toBe("code");
    // D-018: the liveness code goes to the REGISTERED number, shown whole
    // on this signed-in surface (the last-4 mask is the challenge's).
    expect(startedData.sentTo).toBe("+819012345678");
    expect(typeof startedData.expiresAt).toBe("string");
    // Enrollment withholds the codes: they are worth saving only once the
    // registration actually succeeded.
    expect(startedData.backupCodes).toBeUndefined();

    const activated = await runAction(cookie, { intent: "activate-2fa", code: lastSmsCode() });
    expect(dataOf(activated.result).activated).toBe(true);
    expect(dataOf(activated.result).backupCodes).toHaveLength(10);
    // Activation rotates the session — the new cookie must ride the response.
    const rotated = headersOf(activated.result).getSetCookie();
    expect(rotated.some((line) => line.startsWith("mw-cand.session_token="))).toBe(true);
    const [user] = await t.db.select().from(candidateAuthUsers);
    expect(user?.twoFactorEnabled).toBe(true);

    const rotatedCookie = rotated.map((line) => line.split(";")[0]).join("; ");
    const disabled = await runAction(rotatedCookie, {
      intent: "disable-2fa",
      password: "correct horse battery",
    });
    expect(dataOf(disabled.result).disabled).toBe(true);
    expect(headersOf(disabled.result).getSetCookie().length).toBeGreaterThan(0);
    const [after] = await t.db.select().from(candidateAuthUsers);
    expect(after?.twoFactorEnabled).toBe(false);
    expect(await t.db.select().from(candidateAuthTwoFactors)).toHaveLength(0);
    // A CONTACT-USE number outlives the factor (it has its own account-tab
    // life); only the auth-only kind leaves with it (D-014, the input-lane
    // test below).
    const [personAfter] = await t.db.select().from(persons).where(eq(persons.id, personId));
    expect(personAfter?.phone).toBe("+819012345678");
  });

  it("collects a phone, verifies the code and activates 2FA with an authentication-only number", async () => {
    const { cookie, personId } = await candidateSession();
    const started = await runAction(cookie, {
      intent: "start-2fa",
      password: "correct horse battery",
    });
    expect(dataOf(started.result).twoFactorStage).toBe("input");
    const sent = await runAction(cookie, {
      intent: "start-2fa-phone",
      countryCode: "81",
      phoneNumber: "9012345678",
      contactUse: "",
    });
    const sentData = dataOf(sent.result) as { twoFactorStage?: string; sentTo?: string };
    expect(sentData.twoFactorStage).toBe("code");
    expect(sentData.sentTo).toBe("+819012345678");
    const activated = await runAction(cookie, { intent: "activate-2fa", code: lastSmsCode() });
    expect(dataOf(activated.result).activated).toBe(true);
    const [person] = await t.db.select().from(persons).where(eq(persons.id, personId));
    // D-012: the switch was OFF — the number is born auth-only.
    expect(person?.phone).toBe("+819012345678");
    expect(person?.phoneContactUse).toBe(false);
    const [user] = await t.db.select().from(candidateAuthUsers);
    expect(user?.twoFactorEnabled).toBe(true);

    // Disabling deletes the AUTH-ONLY number with the factor it served
    // (D-014 — the row has no delete verb, so leaving it would strand it).
    const rotated = headersOf(activated.result)
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    const disabled = await runAction(rotated, {
      intent: "disable-2fa",
      password: "correct horse battery",
    });
    expect(dataOf(disabled.result).disabled).toBe(true);
    const [after] = await t.db.select().from(persons).where(eq(persons.id, personId));
    expect(after?.phone).toBeNull();
  });

  it("rejects incorrect start-2fa passwords with typed 400 and no step", async () => {
    const { cookie } = await candidateSession();
    const refused = await runAction(cookie, {
      intent: "start-2fa",
      password: "wrong password entirely",
    });
    expect(statusOf(refused.result)).toBe(400);
    expect("twoFactorStage" in dataOf(refused.result)).toBe(false);
  });

  it("resends a registered-phone code with a fresh expiry", async () => {
    const { cookie, personId } = await candidateSession();
    await t.db
      .update(persons)
      .set({ phone: "+819012345678", phoneContactUse: true })
      .where(eq(persons.id, personId));
    await runAction(cookie, { intent: "start-2fa", password: "correct horse battery" });
    const before = lastSmsCode();
    const resent = await runAction(cookie, { intent: "resend-2fa-code" });
    expect(dataOf(resent.result).twoFactorStage).toBe("code");
    expect(lastSmsCode()).not.toBe(before);
  });

  it("rejects empty activation codes with typed 400 before calling the server", async () => {
    const { cookie } = await candidateSession();
    const refused = await runAction(cookie, { intent: "activate-2fa", code: "  " });
    expect(statusOf(refused.result)).toBe(400);
    expect(typeof dataOf(refused.result).error).toBe("string");
  });

  it("reports missing SMS configuration, clears settings and rejects start-2fa with 400 (R11)", async () => {
    const { cookie } = await candidateSession();
    vi.stubEnv("MW_SMS_PROVIDER", "");
    try {
      const { result } = await runLoader(cookie);
      expect((result as { sms: { configured: boolean } }).sms).toEqual({
        configured: false,
        allowedCountries: [],
        phone: null,
        enrollment: null,
      });
      const refused = await runAction(cookie, {
        intent: "start-2fa",
        password: "correct horse battery",
      });
      expect(statusOf(refused.result)).toBe(400);
    } finally {
      vi.stubEnv("MW_SMS_PROVIDER", "log");
    }
  });

  it("deletes the passkey with passkeyDeleted and rejects empty ids with typed 400", async () => {
    const { cookie } = await candidateSession();
    const [user] = await t.db.select().from(candidateAuthUsers);
    if (user === undefined) throw new Error("auth user missing");
    const inserted = first(
      await t.db
        .insert(candidateAuthPasskeys)
        .values({
          userId: user.id,
          publicKey: "pk-placeholder",
          credentialID: randomUUID(),
          counter: 0,
          deviceType: "singleDevice",
          backedUp: false,
        })
        .returning(),
    );
    const missing = await runAction(cookie, { intent: "delete-passkey" });
    expect(statusOf(missing.result)).toBe(400);
    const deleted = await runAction(cookie, { intent: "delete-passkey", id: inserted.id });
    expect(dataOf(deleted.result).passkeyDeleted).toBe(true);
    expect(await t.db.select().from(candidateAuthPasskeys)).toHaveLength(0);
  });
});

describe("/api/settings-security action", () => {
  it("returns passwordChanged and a rotated session cookie to the fetcher for the correct current password", async () => {
    const { cookie } = await candidateSession();
    const changed = await runAction(cookie, {
      intent: "change-password",
      currentPassword: "correct horse battery",
      newPassword: "totally different battery staple",
    });
    expect(dataOf(changed.result).passwordChanged).toBe(true);
    // Revoking other sessions rotates and returns the current session cookie.
    expect(headersOf(changed.result).getSetCookie().length).toBeGreaterThan(0);
  });

  it("returns typed 400 without success for an incorrect current password", async () => {
    const { cookie } = await candidateSession();
    const failed = await runAction(cookie, {
      intent: "change-password",
      currentPassword: "wrong current password",
      newPassword: "totally different battery staple",
    });
    expect(statusOf(failed.result)).toBe(400);
    expect(typeof dataOf(failed.result).error).toBe("string");
    expect("passwordChanged" in dataOf(failed.result)).toBe(false);
  });

  it("skips candidate confirmation and rejects reuse with typed 400", async () => {
    const { cookie } = await candidateSession();
    const same = await runAction(cookie, {
      intent: "change-password",
      currentPassword: "correct horse battery",
      newPassword: "correct horse battery",
    });
    expect(statusOf(same.result)).toBe(400);
  });

  it.each([
    [
      "empty current password",
      { currentPassword: "", newPassword: "totally different" },
      "currentPassword",
    ],
    [
      "empty new password",
      { currentPassword: "correct horse battery", newPassword: "" },
      "newPassword",
    ],
  ])("change-password returns a field-specific 400 for %s", async (_label, fields, field) => {
    const { cookie } = await candidateSession();
    const refused = await runAction(cookie, { intent: "change-password", ...fields });
    expect(statusOf(refused.result)).toBe(400);
    expect(dataOf(refused.result)).toEqual({ error: "Enter your password.", field });
  });

  it("rejects unknown password-change intents with 400", async () => {
    const { cookie } = await candidateSession();
    const bad = await runAction(cookie, { _action: "erase" });
    expect(statusOf(bad.result)).toBe(400);
  });
});

describe("start-2fa password requirements by session recency", () => {
  it("skips the password after recent sign-in and advances to phone input", async () => {
    const { cookie } = await candidateSession();
    const { result } = await runLoader(cookie);
    expect((result as { twoFactorStartAsksPassword: boolean }).twoFactorStartAsksPassword).toBe(
      false,
    );
    const started = await runAction(cookie, { intent: "start-2fa" });
    expect(dataOf(started.result).twoFactorStage).toBe("input");
    expect(await t.db.select().from(candidateAuthTwoFactors)).toHaveLength(1);
  });

  it.each([
    [
      "form without the field",
      {},
      "Some time has passed. Enter your current password to continue.",
    ],
    ["form with a blank field", { password: "" }, "Enter your password."],
  ])(
    "requires a password after one hour and rejects empty start-2fa without writing a row for %s",
    async (_form, fields, sentence) => {
      const { cookie } = await candidateSession();
      await t.db
        .update(candidateAuthSessions)
        .set({ lastVerifiedAt: new Date(Date.now() - 60 * 60 * 1000) });
      const { result } = await runLoader(cookie);
      expect((result as { twoFactorStartAsksPassword: boolean }).twoFactorStartAsksPassword).toBe(
        true,
      );
      const refused = await runAction(cookie, { intent: "start-2fa", ...fields });
      expect(statusOf(refused.result)).toBe(400);
      expect(dataOf(refused.result)).toEqual({ error: sentence, field: "password" });
      expect(await t.db.select().from(candidateAuthTwoFactors)).toHaveLength(0);
    },
  );
});

describe("/api/settings-security passkeyRegistration", () => {
  const registrationOf = (result: unknown) =>
    (result as { passkeyRegistration: string }).passkeyRegistration;
  const ageVerification = () =>
    t.db
      .update(candidateAuthSessions)
      .set({ lastVerifiedAt: new Date(Date.now() - 60 * 60 * 1000) });

  it("reports ready after sign-in and password or signInAgain after one hour depending on credentials", async () => {
    const { cookie } = await candidateSession();
    expect(registrationOf((await runLoader(cookie)).result)).toBe("ready");
    await ageVerification();
    expect(registrationOf((await runLoader(cookie)).result)).toBe("password");
    const user = first(await t.db.select().from(candidateAuthUsers));
    await t.db
      .delete(candidateAuthAccounts)
      .where(
        and(
          eq(candidateAuthAccounts.userId, user.id),
          eq(candidateAuthAccounts.providerId, "credential"),
        ),
      );
    expect(registrationOf((await runLoader(cookie)).result)).toBe("signInAgain");
  });

  it("returns passkeyPasswordAccepted for valid confirmation and ready on reload", async () => {
    const { cookie } = await candidateSession();
    await ageVerification();
    const accepted = await runAction(cookie, {
      intent: "confirm-passkey-password",
      password: "correct horse battery",
    });
    expect(statusOf(accepted.result)).toBeUndefined();
    expect(dataOf(accepted.result)).toEqual({ passkeyPasswordAccepted: true });
    expect(registrationOf((await runLoader(cookie)).result)).toBe("ready");
  });

  it.each([
    ["incorrect", "wrong password", "The current password is incorrect."],
    ["empty", "", "Enter your password."],
  ])(
    "returns a field-specific 400 on %s and keeps password confirmation pending",
    async (_c, password, sentence) => {
      const { cookie } = await candidateSession();
      await ageVerification();
      const refused = await runAction(cookie, { intent: "confirm-passkey-password", password });
      expect(statusOf(refused.result)).toBe(400);
      expect(dataOf(refused.result)).toEqual({ error: sentence, field: "passkeyPassword" });
      expect(registrationOf((await runLoader(cookie)).result)).toBe("password");
    },
  );
});
