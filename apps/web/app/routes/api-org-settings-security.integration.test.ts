import { observeAuth } from "../testing/auth-attempts";
import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  staffAuthPasskeys,
  staffAuthSessions,
  staffAuthTwoFactors,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { generateSync } from "otplib";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff, verifyStaffBackupCode } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { rejectedTotpCode, sealBytesAsText } from "../testing/totp";
import { action, loader } from "./api-org-settings-security";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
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

const STAFF_PASSWORD = "staff password 123";

async function staffSession(): Promise<{ cookie: string; email: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password: STAFF_PASSWORD,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password: STAFF_PASSWORD,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return { cookie: cookieOf(signedIn.headers), email };
}

async function candidateSession(): Promise<string> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: jaHeaders() }),
    { email, password: "correct horse battery" },
  );
  if (!result.ok) throw new Error("candidate sign-up failed");
  return cookieOf(result.headers);
}

type Middleware = Parameters<typeof loader>[0];

async function runLoader(cookie?: string): Promise<{ result?: unknown; thrown?: Response }> {
  const request = new Request("http://localhost/api/org-settings-security", {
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
  const request = new Request("http://localhost/api/org-settings-security", {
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

const dataOf = (result: unknown): Record<string, unknown> =>
  ((result as { data?: Record<string, unknown> }).data ?? result) as Record<string, unknown>;
const headersOf = (result: unknown): Headers =>
  new Headers((result as { init?: { headers?: HeadersInit } }).init?.headers);

const statusOf = (result: unknown): number =>
  (result as { init?: { status?: number } }).init?.status ?? 200;

/** The stored TOTP registration rows (id + encrypted secret) of one staff account. */
async function storedTwoFactor(email: string): Promise<{ id: string; secret: string }[]> {
  return t.db
    .select({ id: staffAuthTwoFactors.id, secret: staffAuthTwoFactors.secret })
    .from(staffAuthTwoFactors)
    .innerJoin(staffAuthUsers, eq(staffAuthUsers.id, staffAuthTwoFactors.userId))
    .where(eq(staffAuthUsers.email, email));
}

/**
 * The round-trip: the rotated cookie authenticates the loader, the previous
 * one is bounced to /org/signin — the proof the browser really moves to the
 * NEW session when the Set-Cookie arrives on a fetcher response.
 */
async function expectRotation(result: unknown, previousCookie: string): Promise<string> {
  const setCookies = headersOf(result).getSetCookie();
  expect(setCookies.length).toBeGreaterThan(0);
  const rotated = cookieOf(headersOf(result));
  expect(rotated).not.toBe(previousCookie);

  const fresh = await runLoader(rotated);
  expect(fresh.thrown).toBeUndefined();
  expect(typeof (dataOf(fresh.result) as { twoFactorEnabled?: boolean }).twoFactorEnabled).toBe(
    "boolean",
  );

  const stale = await runLoader(previousCookie);
  expect(stale.thrown).toBeInstanceOf(Response);
  expect(stale.thrown?.status).toBe(302);
  expect(stale.thrown?.headers.get("location")).toContain("/org/signin");
  return rotated;
}

/** Enroll + activate TOTP for the session; returns the post-activation cookie. */
async function enrollTwoFactor(cookie: string): Promise<string> {
  const enabled = await runAction(cookie, { intent: "enable-2fa", password: STAFF_PASSWORD });
  const totpUri = String(dataOf(enabled.result).totpUri ?? "");
  const secret = new URL(totpUri).searchParams.get("secret") ?? "";
  expect(secret.length).toBeGreaterThan(0);
  const setupCookies = headersOf(enabled.result).getSetCookie();
  const setupCookie = setupCookies.length > 0 ? cookieOf(headersOf(enabled.result)) : cookie;
  const activated = await runAction(setupCookie, {
    intent: "activate-2fa",
    code: generateSync({ secret }),
  });
  expect(dataOf(activated.result).activated).toBe(true);
  return cookieOf(headersOf(activated.result));
}

/**
 * One sign-in through the backup-code arm: the password step hands over the
 * signed two_factor cookie, the code completes it. Returns the session
 * cookie, or null when the code was refused.
 */
async function signInWithBackupCode(email: string, code: string): Promise<string | null> {
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password: STAFF_PASSWORD,
  });
  if (!signedIn.ok || !signedIn.twoFactorPending) throw new Error("expected the 2FA step");
  const verified = await verifyStaffBackupCode(
    new Request("http://localhost/org/signin", {
      method: "POST",
      headers: jaHeaders(cookieOf(signedIn.headers)),
    }),
    { code },
  );
  return verified.ok ? cookieOf(verified.headers) : null;
}

/** Enroll + activate, keeping the show-once codes the activation handed back. */
async function enrollWithCodes(cookie: string): Promise<{ cookie: string; codes: string[] }> {
  const enabled = await runAction(cookie, { intent: "enable-2fa", password: STAFF_PASSWORD });
  const secret = new URL(String(dataOf(enabled.result).totpUri)).searchParams.get("secret") ?? "";
  const setupCookies = headersOf(enabled.result).getSetCookie();
  const setupCookie = setupCookies.length > 0 ? cookieOf(headersOf(enabled.result)) : cookie;
  const activated = await runAction(setupCookie, {
    intent: "activate-2fa",
    code: generateSync({ secret }),
  });
  expect(dataOf(activated.result).activated).toBe(true);
  const codes = dataOf(activated.result).backupCodes as string[];
  expect(codes).toHaveLength(10);
  return { cookie: cookieOf(headersOf(activated.result)), codes };
}

/** The stored (encrypted) backup-code column of one staff account. */
async function storedBackupCodes(email: string): Promise<string | null> {
  const [row] = await t.db
    .select({ backupCodes: staffAuthTwoFactors.backupCodes })
    .from(staffAuthTwoFactors)
    .innerJoin(staffAuthUsers, eq(staffAuthUsers.id, staffAuthTwoFactors.userId))
    .where(eq(staffAuthUsers.email, email));
  return row?.backupCodes ?? null;
}

describe("/api/org-settings-security loader — the backup-code count", () => {
  it("AC2: shows 10 codes after activation, 9 after one sign-in and null before enrollment", async () => {
    const { cookie, email } = await staffSession();
    expect(dataOf((await runLoader(cookie)).result).backupCodesRemaining).toBeNull();

    const enrolled = await enrollWithCodes(cookie);
    const fresh = dataOf((await runLoader(enrolled.cookie)).result);
    expect(fresh.backupCodesRemaining).toBe(10);
    // The count is a number: no code value rides the read.
    for (const code of enrolled.codes) expect(JSON.stringify(fresh)).not.toContain(code);

    const { calls } = await observeAuth();
    const byCode = await signInWithBackupCode(email, enrolled.codes[0] as string);
    expect(byCode).not.toBeNull();
    expect(calls.map((c) => c.event)).toEqual(["login"]);
    expect(dataOf((await runLoader(String(byCode))).result).backupCodesRemaining).toBe(9);
  });

  it("AC3: returns null instead of 500 for unreadable backup_codes", async () => {
    const { cookie, email } = await staffSession();
    const enrolled = await enrollWithCodes(cookie);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const [authUser] = await t.db
        .select({ id: staffAuthUsers.id })
        .from(staffAuthUsers)
        .where(eq(staffAuthUsers.email, email));
      if (authUser === undefined) throw new Error("staff auth user missing");
      // The test file is outside the choke sweep (owners empty, ADR-0186):
      // the column is broken directly to stand in for a key rotation.
      await t.db
        .update(staffAuthTwoFactors)
        .set({ backupCodes: "not-a-ciphertext" })
        .where(eq(staffAuthTwoFactors.userId, authUser.id));
      const out = await runLoader(enrolled.cookie);
      expect(out.thrown).toBeUndefined();
      expect(dataOf(out.result)).toMatchObject({
        twoFactorEnabled: true,
        backupCodesRemaining: null,
      });
      // The failure was written as a record (ADR-0247), the codes nowhere in it.
      expect(stderr).toHaveBeenCalled();
      const record = stderr.mock.calls.map((call) => String(call[0])).join("\n");
      for (const code of enrolled.codes) expect(record).not.toContain(code);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("/api/org-settings-security action — reissue-backup-codes", () => {
  it("AC7: returns 200 with 10 new codes and no cookie, replaces stored codes and accepts only new codes", async () => {
    const { cookie, email } = await staffSession();
    const enrolled = await enrollWithCodes(cookie);
    const columnBefore = await storedBackupCodes(email);

    const reissued = await runAction(enrolled.cookie, {
      intent: "reissue-backup-codes",
      password: STAFF_PASSWORD,
    });
    expect(statusOf(reissued.result)).toBe(200);
    const fresh = dataOf(reissued.result).backupCodes as string[];
    expect(dataOf(reissued.result).reissued).toBe(true);
    expect(fresh).toHaveLength(10);
    expect(headersOf(reissued.result).getSetCookie()).toHaveLength(0);
    expect(new Set(fresh).size).toBe(10);
    for (const code of fresh) expect(enrolled.codes).not.toContain(code);
    expect(await storedBackupCodes(email)).not.toBe(columnBefore);
    // The same session still authenticates and reads the fresh count.
    expect(dataOf((await runLoader(enrolled.cookie)).result).backupCodesRemaining).toBe(10);

    // An OLD, never-used code is dead at once; a NEW one signs in.
    expect(await signInWithBackupCode(email, enrolled.codes[1] as string)).toBeNull();
    expect(await signInWithBackupCode(email, fresh[0] as string)).not.toBeNull();
    expect(dataOf((await runLoader(enrolled.cookie)).result).backupCodesRemaining).toBe(9);
  });

  it("AC7: rejects an incorrect password with 4xx without changing stored codes", async () => {
    const { cookie, email } = await staffSession();
    const enrolled = await enrollWithCodes(cookie);
    const columnBefore = await storedBackupCodes(email);
    const refused = await runAction(enrolled.cookie, {
      intent: "reissue-backup-codes",
      password: "wrong password",
    });
    expect(statusOf(refused.result)).toBeGreaterThanOrEqual(400);
    expect(statusOf(refused.result)).toBeLessThan(500);
    expect(dataOf(refused.result)).toEqual({ error: "The current password is incorrect." });
    expect(await storedBackupCodes(email)).toBe(columnBefore);
  });

  it("AC7: returns 400 with an error on reissuePassword for an empty password", async () => {
    const { cookie } = await staffSession();
    const enrolled = await enrollWithCodes(cookie);
    const refused = await runAction(enrolled.cookie, {
      intent: "reissue-backup-codes",
      password: "",
    });
    expect(statusOf(refused.result)).toBe(400);
    expect(dataOf(refused.result)).toEqual({
      error: "Enter your password.",
      field: "reissuePassword",
    });
  });

  it("AC7: returns 4xx before enrollment", async () => {
    const { cookie } = await staffSession();
    const refused = await runAction(cookie, {
      intent: "reissue-backup-codes",
      password: STAFF_PASSWORD,
    });
    expect(statusOf(refused.result)).toBeGreaterThanOrEqual(400);
    expect(statusOf(refused.result)).toBeLessThan(500);
    expect(dataOf(refused.result)).toEqual({
      error: "Backup codes could not be re-issued.",
    });
  });

  it("AC8: redirects anonymous and candidate code reissues to /org/signin", async () => {
    const anonymous = await runAction("", { intent: "reissue-backup-codes", password: "x" });
    expect(anonymous.thrown?.status).toBe(302);
    expect(anonymous.thrown?.headers.get("location")).toContain("/org/signin");
    const candidate = await candidateSession();
    const crossRealm = await runAction(candidate, {
      intent: "reissue-backup-codes",
      password: "x",
    });
    expect(crossRealm.thrown?.status).toBe(302);
    expect(crossRealm.thrown?.headers.get("location")).toContain("/org/signin");
  });
});

describe("/api/org-settings-security loader — the tab's read", () => {
  it("returns status, requirement and no passkeys without optional 2FA enrollment", async () => {
    const { cookie } = await staffSession();
    const out = await runLoader(cookie);
    expect(out.thrown).toBeUndefined();
    expect(dataOf(out.result)).toMatchObject({
      twoFactorEnabled: false,
      twoFactorRequired: false,
      hasCredential: true,
      // Signed in a moment ago and not yet registered.
      twoFactorStartAsksPassword: false,
      passkeys: [],
    });
  });

  it("exposes twoFactorRequired after mandatory enrollment for P9", async () => {
    const { cookie } = await staffSession();
    const enrolled = await enrollTwoFactor(cookie);
    await t.db
      .update(organizations)
      .set({ requireStaffTwoFactor: true })
      .where(eq(organizations.id, organizationId));
    const out = await runLoader(enrolled);
    expect(out.thrown).toBeUndefined();
    expect(dataOf(out.result)).toMatchObject({ twoFactorEnabled: true, twoFactorRequired: true });
  });

  it("redirects unenrolled staff to /org/onboarding before displaying the modal when 2FA is required", async () => {
    const { cookie } = await staffSession();
    await t.db
      .update(organizations)
      .set({ requireStaffTwoFactor: true })
      .where(eq(organizations.id, organizationId));
    const out = await runLoader(cookie);
    expect(out.thrown).toBeInstanceOf(Response);
    expect(out.thrown?.status).toBe(302);
    expect(out.thrown?.headers.get("location")).toContain("/org/onboarding");
  });

  it("redirects anonymous and candidate sessions to /org/signin", async () => {
    const anonymous = await runLoader();
    expect(anonymous.thrown?.status).toBe(302);
    expect(anonymous.thrown?.headers.get("location")).toContain("/org/signin");
    const candidate = await candidateSession();
    const crossRealm = await runLoader(candidate);
    expect(crossRealm.thrown?.status).toBe(302);
    expect(crossRealm.thrown?.headers.get("location")).toContain("/org/signin");
  });
});

/**
 * The passkey list's order — registration order, oldest first, ties by row
 * id, a row without a registration time last. Every case inserts its rows in
 * an order other than the one it expects back, so a read that returns rows
 * as the table happens to hold them fails here.
 */
describe("passkey order in the /api/org-settings-security loader", () => {
  async function passkeySeat(): Promise<{
    cookie: string;
    add: (name: string, createdAt: Date | null, id?: string) => Promise<void>;
    names: () => Promise<(string | null)[]>;
  }> {
    const { cookie, email } = await staffSession();
    const [user] = await t.db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, email));
    if (user === undefined) throw new Error("staff auth user missing");
    return {
      cookie,
      add: async (name, createdAt, id) => {
        await t.db.insert(staffAuthPasskeys).values({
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
        return (dataOf(result).passkeys as { name: string | null }[]).map(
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
      .update(staffAuthPasskeys)
      .set({ counter: 1 })
      .where(eq(staffAuthPasskeys.name, "first"));
    expect(await seat.names()).toEqual(["first", "second", "third"]);
  });
});

describe("/api/org-settings-security action — session rotation on the fetcher rail", () => {
  it("change-password rotates the cookie without confirmation and accepts only the new session", async () => {
    const { cookie } = await staffSession();
    const changed = await runAction(cookie, {
      intent: "change-password",
      currentPassword: STAFF_PASSWORD,
      newPassword: "totally different battery staple",
    });
    expect(dataOf(changed.result).passwordChanged).toBe(true);
    await expectRotation(changed.result, cookie);
  });

  it("change-password rejects an incorrect current password without rotation", async () => {
    const { cookie } = await staffSession();
    const refused = await runAction(cookie, {
      intent: "change-password",
      currentPassword: "not the current password",
      newPassword: "totally different battery staple",
    });
    const status = (refused.result as { init?: { status?: number } }).init?.status ?? 0;
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    expect(typeof dataOf(refused.result).error).toBe("string");
    expect(headersOf(refused.result).getSetCookie()).toHaveLength(0);
    // The refusal changed nothing: the same cookie still authenticates.
    const still = await runLoader(cookie);
    expect(still.thrown).toBeUndefined();
  });

  it.each([
    [
      "empty current password",
      { currentPassword: "", newPassword: "totally different" },
      "currentPassword",
    ],
    ["empty new password", { currentPassword: STAFF_PASSWORD, newPassword: "" }, "newPassword"],
  ])(
    "change-password returns a field-specific 400 instead of a generic error for %s",
    async (_label, fields, field) => {
      const { cookie } = await staffSession();
      const refused = await runAction(cookie, { intent: "change-password", ...fields });
      expect(statusOf(refused.result)).toBe(400);
      expect(dataOf(refused.result)).toEqual({ error: "Enter your password.", field });
      expect(headersOf(refused.result).getSetCookie()).toHaveLength(0);
    },
  );

  it("disable-2fa returns a field-specific 400 for an empty password", async () => {
    const { cookie } = await staffSession();
    const refused = await runAction(cookie, { intent: "disable-2fa", password: "" });
    expect(statusOf(refused.result)).toBe(400);
    expect(dataOf(refused.result)).toEqual({
      error: "Enter your password.",
      field: "password",
    });
  });

  it("enable-2fa opens setup without a password field for recently signed-in unenrolled users", async () => {
    const { cookie, email } = await staffSession();
    const started = await runAction(cookie, { intent: "enable-2fa", passwordField: "absent" });
    expect(statusOf(started.result)).toBe(200);
    expect(String(dataOf(started.result).totpUri)).toMatch(/^otpauth:\/\/totp\//);
    expect(await storedTwoFactor(email)).toHaveLength(1);
  });

  it("enable-2fa requests a password on older sessions and rejects empty submissions without enrolling", async () => {
    const { cookie, email } = await staffSession();
    await t.db
      .update(staffAuthSessions)
      .set({ lastVerifiedAt: new Date(Date.now() - 60 * 60 * 1000) });
    expect(dataOf((await runLoader(cookie)).result).twoFactorStartAsksPassword).toBe(true);

    const withField = await runAction(cookie, { intent: "enable-2fa", password: "" });
    expect(statusOf(withField.result)).toBe(400);
    expect(dataOf(withField.result)).toEqual({
      error: "Enter your password.",
      field: "password",
    });
    const withoutField = await runAction(cookie, { intent: "enable-2fa", passwordField: "absent" });
    expect(statusOf(withoutField.result)).toBe(400);
    expect(dataOf(withoutField.result)).toEqual({
      error: "Some time has passed. Enter your current password to continue.",
      field: "password",
    });
    expect(await storedTwoFactor(email)).toEqual([]);
  });

  it("enable-2fa requires a password for enrolled users even after sign-in and preserves enrollment and backup codes", async () => {
    const { cookie, email } = await staffSession();
    const enrolled = await enrollTwoFactor(cookie);
    expect(dataOf((await runLoader(enrolled)).result).twoFactorStartAsksPassword).toBe(true);
    const rows = await storedTwoFactor(email);
    const codes = await storedBackupCodes(email);

    const refused = await runAction(enrolled, { intent: "enable-2fa", passwordField: "absent" });
    expect(statusOf(refused.result)).toBe(400);
    expect(dataOf(refused.result)).toEqual({
      error: "Some time has passed. Enter your current password to continue.",
      field: "password",
    });
    // The re-registration face sends its field empty: the field's own sentence.
    const withField = await runAction(enrolled, { intent: "enable-2fa", password: "" });
    expect(dataOf(withField.result)).toEqual({
      error: "Enter your password.",
      field: "password",
    });
    expect(await storedTwoFactor(email)).toEqual(rows);
    expect(await storedBackupCodes(email)).toBe(codes);
  });

  it("activate-2fa and disable-2fa both return rotated cookies", async () => {
    const { cookie } = await staffSession();

    // enable-2fa is the QR enrollment step; adopt any cookie it hands
    // over (browser semantics) before activating.
    const enabled = await runAction(cookie, { intent: "enable-2fa", password: STAFF_PASSWORD });
    const totpUri = String(dataOf(enabled.result).totpUri ?? "");
    const secret = new URL(totpUri).searchParams.get("secret") ?? "";
    expect(secret.length).toBeGreaterThan(0);
    // The codes ride ACTIVATION, not enrollment.
    expect(dataOf(enabled.result).backupCodes).toBeUndefined();
    const setupCookies = headersOf(enabled.result).getSetCookie();
    const setupCookie = setupCookies.length > 0 ? cookieOf(headersOf(enabled.result)) : cookie;

    const activated = await runAction(setupCookie, {
      intent: "activate-2fa",
      code: generateSync({ secret }),
    });
    expect(dataOf(activated.result).activated).toBe(true);
    expect(dataOf(activated.result).backupCodes).toHaveLength(10);
    const afterActivate = await expectRotation(activated.result, setupCookie);

    const disabled = await runAction(afterActivate, {
      intent: "disable-2fa",
      password: STAFF_PASSWORD,
    });
    expect(dataOf(disabled.result).disabled).toBe(true);
    await expectRotation(disabled.result, afterActivate);
  });

  it("repeating enable-2fa starts setup with a new secret and invalidates old codes (P9/OQ4)", async () => {
    const { cookie } = await staffSession();
    const enrolled = await enrollTwoFactor(cookie);
    const out = await runLoader(enrolled);
    expect(dataOf(out.result).twoFactorEnabled).toBe(true);

    // The re-enroll verb hands over a FRESH QR (a new secret)…
    const first = await runAction(enrolled, { intent: "enable-2fa", password: STAFF_PASSWORD });
    const firstSecret = new URL(String(dataOf(first.result).totpUri)).searchParams.get("secret");
    const again = await runAction(enrolled, { intent: "enable-2fa", password: STAFF_PASSWORD });
    const againSecret = new URL(String(dataOf(again.result).totpUri)).searchParams.get("secret");
    expect(againSecret).not.toBeNull();
    expect(againSecret).not.toBe(firstSecret);

    // …the OLD secret no longer activates (better-auth replaced the row;
    // the refusal keeps better-auth's own 4xx — 401 here)…
    const staleCode = await runAction(enrolled, {
      intent: "activate-2fa",
      code: generateSync({ secret: String(firstSecret) }),
    });
    const staleStatus = (staleCode.result as { init?: { status?: number } }).init?.status ?? 0;
    expect(staleStatus).toBeGreaterThanOrEqual(400);
    expect(staleStatus).toBeLessThan(500);
    expect(typeof dataOf(staleCode.result).error).toBe("string");
    expect(dataOf(staleCode.result).activated).toBeUndefined();

    // …and the NEW secret completes the re-registration with fresh codes.
    const activated = await runAction(enrolled, {
      intent: "activate-2fa",
      code: generateSync({ secret: String(againSecret) }),
    });
    expect(dataOf(activated.result).activated).toBe(true);
    expect(dataOf(activated.result).backupCodes).toHaveLength(10);
  });

  it("activate-2fa returns the same totpUri with codeError on incorrect input and accepts the original secret afterward", async () => {
    const { cookie, email } = await staffSession();
    const enabled = await runAction(cookie, { intent: "enable-2fa", password: STAFF_PASSWORD });
    const totpUri = String(dataOf(enabled.result).totpUri ?? "");
    const setupToken = String(dataOf(enabled.result).setupToken ?? "");
    const secret = new URL(totpUri).searchParams.get("secret") ?? "";
    // What the form will carry is ciphertext, as text and as decoded bytes.
    expect(setupToken).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    for (const carried of [setupToken, sealBytesAsText(setupToken)]) {
      expect(carried).not.toContain(secret);
      expect(carried).not.toContain("otpauth");
    }
    const setupCookies = headersOf(enabled.result).getSetCookie();
    const setupCookie = setupCookies.length > 0 ? cookieOf(headersOf(enabled.result)) : cookie;
    const storedBefore = await storedTwoFactor(email);
    expect(storedBefore).toHaveLength(1);

    const rejected = await runAction(setupCookie, {
      intent: "activate-2fa",
      code: rejectedTotpCode(secret),
      setupToken,
    });
    const status = statusOf(rejected.result);
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    // "Same registration, wrong code": the QR material, the same seal for
    // the next attempt, and the field error — no page-band error, no
    // activation, no backup codes.
    expect(dataOf(rejected.result)).toEqual({
      totpUri,
      setupToken,
      codeError:
        "The verification code is incorrect. Enter the latest 6-digit code shown in your authenticator app.",
    });
    // A refused code rotates nothing.
    expect(headersOf(rejected.result).getSetCookie()).toHaveLength(0);
    // The stored registration is the very same row and secret.
    expect(await storedTwoFactor(email)).toEqual(storedBefore);

    const activated = await runAction(setupCookie, {
      intent: "activate-2fa",
      code: generateSync({ secret }),
      setupToken,
    });
    expect(dataOf(activated.result).activated).toBe(true);
    expect(dataOf(activated.result).backupCodes).toHaveLength(10);
  });

  it("activate-2fa returns 400 with totpUri, setupToken and codeError on blank input without changing the secret", async () => {
    const { cookie, email } = await staffSession();
    const enabled = await runAction(cookie, { intent: "enable-2fa", password: STAFF_PASSWORD });
    const totpUri = String(dataOf(enabled.result).totpUri ?? "");
    const setupToken = String(dataOf(enabled.result).setupToken ?? "");
    const storedBefore = await storedTwoFactor(email);

    const empty = await runAction(cookie, { intent: "activate-2fa", code: "  ", setupToken });
    expect(statusOf(empty.result)).toBe(400);
    expect(dataOf(empty.result)).toMatchObject({
      totpUri,
      setupToken,
      codeError: "Enter the code.",
    });
    expect(Object.keys(dataOf(empty.result)).sort()).toEqual([
      "codeError",
      "setupToken",
      "totpUri",
    ]);
    expect(await storedTwoFactor(email)).toEqual(storedBefore);
  });

  it("activate-2fa returns only an error at the password step for a wrong code without a setup token", async () => {
    const { cookie } = await staffSession();
    const enabled = await runAction(cookie, { intent: "enable-2fa", password: STAFF_PASSWORD });
    const secret = new URL(String(dataOf(enabled.result).totpUri)).searchParams.get("secret") ?? "";

    const rejected = await runAction(cookie, {
      intent: "activate-2fa",
      code: rejectedTotpCode(secret),
    });
    expect(statusOf(rejected.result)).toBeGreaterThanOrEqual(400);
    expect(dataOf(rejected.result)).toEqual({ error: "The verification code is incorrect." });
  });

  it("enable-2fa and disable-2fa report incorrect passwords without mentioning email", async () => {
    const { cookie } = await staffSession();
    const wrongStart = await runAction(cookie, {
      intent: "enable-2fa",
      password: "wrong password",
    });
    expect(statusOf(wrongStart.result)).toBeGreaterThanOrEqual(400);
    expect(dataOf(wrongStart.result)).toEqual({ error: "The current password is incorrect." });

    const enrolled = await enrollTwoFactor(cookie);
    const wrongReenroll = await runAction(enrolled, {
      intent: "enable-2fa",
      password: "wrong password",
    });
    expect(dataOf(wrongReenroll.result)).toEqual({ error: "The current password is incorrect." });
    const wrongDisable = await runAction(enrolled, {
      intent: "disable-2fa",
      password: "wrong password",
    });
    expect(dataOf(wrongDisable.result)).toEqual({ error: "The current password is incorrect." });
    // Still enrolled: the refused disable changed nothing.
    expect(dataOf((await runLoader(enrolled)).result).twoFactorEnabled).toBe(true);
  });

  it("delete-passkey succeeds without rotating the cookie", async () => {
    const { cookie, email } = await staffSession();
    const [authUser] = await t.db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, email));
    if (authUser === undefined) throw new Error("staff auth user missing");
    // A WebAuthn ceremony cannot run here; seed the credential row directly —
    // the delete verb only needs an owned row to remove.
    const passkey = first(
      await t.db
        .insert(staffAuthPasskeys)
        .values({
          name: "Work key",
          publicKey: "test-public-key",
          userId: authUser.id,
          credentialID: `cred-${randomUUID()}`,
          counter: 0,
          deviceType: "singleDevice",
          backedUp: false,
        })
        .returning(),
    );

    const deleted = await runAction(cookie, { intent: "delete-passkey", id: passkey.id });
    expect(dataOf(deleted.result).passkeyDeleted).toBe(true);
    expect(headersOf(deleted.result).getSetCookie()).toHaveLength(0);
    expect(
      await t.db.select().from(staffAuthPasskeys).where(eq(staffAuthPasskeys.id, passkey.id)),
    ).toHaveLength(0);

    // The session itself is untouched: the same cookie still authenticates.
    const still = await runLoader(cookie);
    expect(still.thrown).toBeUndefined();
  });

  it("returns 400 for unknown intents and redirects anonymous posts to /org/signin", async () => {
    const { cookie } = await staffSession();
    const unknown = await runAction(cookie, { intent: "no-such-verb" });
    expect((unknown.result as { init?: { status?: number } }).init?.status).toBe(400);
    const anonymous = await runAction("", { intent: "change-password" });
    expect(anonymous.thrown?.status).toBe(302);
    expect(anonymous.thrown?.headers.get("location")).toContain("/org/signin");
  });
});
