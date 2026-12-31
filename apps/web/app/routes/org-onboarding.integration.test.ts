import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  staffAuthAccounts,
  staffAuthSessions,
  staffAuthTwoFactors,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { generateSync } from "otplib";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { requireStaffSession } from "../staff-session.server";
import { rejectedTotpCode, sealBytesAsText } from "../testing/totp";
import { action, loader } from "./org-onboarding";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Real-DB acceptance for the shell-less staff onboarding surface: the
 * account-state gates attach the interrupted destination as returnTo, the
 * password step precedes the 2FA step, an ADMIN can waive the organization
 * two-factor requirement from behind the gate (the whole point — the `/org`
 * policy knob is itself gate-locked), a member cannot, and returnTo is
 * sanitized at consumption so completion never resumes into an open
 * redirect or the onboarding page itself.
 */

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
  // The ENFORCED state is this suite's subject, so the flag is explicit
  // true — unlike ordinary fixtures, which opt out.
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "organization A", requireStaffTwoFactor: true })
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

async function invitedStaff(role: "admin" | "member") {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(
    new Request("http://localhost/org/invite", { headers: { "accept-language": "en" } }),
    { token: created.token, name: "Staff Member", password },
  );
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(
    new Request("http://localhost/org/signin", { headers: { "accept-language": "en" } }),
    { email, password },
  );
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return { email, password, cookie: cookieOf(signedIn.headers) };
}

function requestFor(url: string, cookie: string, init?: RequestInit): Request {
  return new Request(url, {
    ...init,
    headers: { cookie, "accept-language": "en", ...(init?.headers ?? {}) },
  });
}

type LoaderData = Extract<Awaited<ReturnType<typeof loader>>, { step: unknown }>;

async function runLoader(
  url: string,
  cookie: string,
): Promise<{ data?: LoaderData; location?: string; headers?: Headers }> {
  const request = requestFor(url, cookie);
  const context = new RouterContextProvider();
  let result: unknown;
  try {
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      result = await loader({ request, params: {}, context } as unknown as Parameters<
        typeof loader
      >[0]);
      return new Response(null);
    });
  } catch (thrown) {
    // Nothing pending (or no session) leaves as a thrown redirect Response.
    if (thrown instanceof Response) {
      return { location: thrown.headers.get("location") ?? undefined, headers: thrown.headers };
    }
    throw thrown;
  }
  // An answer that clears the notice rides the data() envelope.
  const envelope = result as { data?: LoaderData; init?: { headers?: Headers } };
  if (envelope.init !== undefined) {
    return { data: envelope.data, headers: new Headers(envelope.init.headers) };
  }
  return { data: result as LoaderData };
}

const NOTICE_COOKIE = "mw_onboarding_password_changed";

/** The Set-Cookie lines of an answer that touch the one-shot notice. */
function noticeLines(headers: Headers | undefined): string[] {
  return (headers?.getSetCookie() ?? []).filter((line) => line.startsWith(`${NOTICE_COOKIE}=`));
}

async function runAction(
  url: string,
  form: Record<string, string>,
  cookie: string,
): Promise<{
  status?: number;
  location?: string;
  error?: string;
  payload?: Record<string, unknown>;
  headers?: Headers;
}> {
  const request = requestFor(url, cookie, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, params: {}, context } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  // Completion RETURNS a redirect Response; refusals and mid-flow answers
  // ride the data() envelope.
  if (result instanceof Response) {
    return {
      status: result.status,
      location: result.headers.get("location") ?? undefined,
      headers: result.headers,
    };
  }
  const envelope = result as {
    init?: { status?: number; headers?: Headers };
    data?: Record<string, unknown>;
  };
  return {
    status: envelope.init?.status,
    error: typeof envelope.data?.error === "string" ? envelope.data.error : undefined,
    payload: envelope.data,
    headers: envelope.init?.headers,
  };
}

async function thrownBy(promise: Promise<unknown>): Promise<Response> {
  try {
    await promise;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
  throw new Error("expected a thrown redirect Response");
}

async function orgRequiresTwoFactor(): Promise<boolean> {
  const [row] = await t.db
    .select({ required: organizations.requireStaffTwoFactor })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row?.required === true;
}

describe("gate attachment and step selection", () => {
  it("the 2FA gate redirects to /org/onboarding with the interrupted GET as returnTo", async () => {
    const { cookie } = await invitedStaff("member");
    const thrown = await thrownBy(
      requireStaffSession(requestFor("http://localhost/jobs?page=2", cookie)),
    );
    expect(thrown.status).toBe(302);
    expect(thrown.headers.get("Location")).toBe("/org/onboarding?returnTo=%2Fjobs%3Fpage%3D2");
  });

  it("an admin sees the 2FA step with the waive affordance; a member does not", async () => {
    const admin = await invitedStaff("admin");
    const adminView = await runLoader(
      "http://localhost/org/onboarding?returnTo=%2Fjobs",
      admin.cookie,
    );
    expect(adminView.data).toMatchObject({ step: "2fa", isAdmin: true, orgName: "organization A" });

    const member = await invitedStaff("member");
    const memberView = await runLoader("http://localhost/org/onboarding", member.cookie);
    expect(memberView.data).toMatchObject({ step: "2fa", isAdmin: false });
  });

  it("with nothing pending the loader resumes returnTo (sanitized, home fallback)", async () => {
    await t.db
      .update(organizations)
      .set({ requireStaffTwoFactor: false })
      .where(eq(organizations.id, organizationId));
    const { cookie } = await invitedStaff("member");
    expect(
      (await runLoader("http://localhost/org/onboarding?returnTo=%2Fjobs", cookie)).location,
    ).toBe("/jobs");
    expect(
      (
        await runLoader(
          "http://localhost/org/onboarding?returnTo=https%3A%2F%2Fevil.example",
          cookie,
        )
      ).location,
    ).toBe("/org");
    // Self-pointing returnTo is fenced out — no loop.
    expect(
      (await runLoader("http://localhost/org/onboarding?returnTo=%2Forg%2Fonboarding", cookie))
        .location,
    ).toBe("/org");
  });
});

describe("the admin waive escape hatch", () => {
  it("an admin waives the requirement and resumes the interrupted destination", async () => {
    const { cookie } = await invitedStaff("admin");
    const result = await runAction(
      "http://localhost/org/onboarding?returnTo=%2Forg%2Fready",
      { intent: "waive-2fa-requirement" },
      cookie,
    );
    expect(result.status).toBe(302);
    expect(result.location).toBe("/org/ready");
    expect(await orgRequiresTwoFactor()).toBe(false);
    // The gate now passes without any TOTP registration.
    const session = await requireStaffSession(requestFor("http://localhost/jobs", cookie));
    expect(session.twoFactorEnabled).toBe(false);
  });

  it("a member's waive is refused server-side and the gate stays up", async () => {
    const { cookie } = await invitedStaff("member");
    const result = await runAction(
      "http://localhost/org/onboarding",
      { intent: "waive-2fa-requirement" },
      cookie,
    );
    expect(result.status).toBe(403);
    expect(result.error).toBeTruthy();
    expect(await orgRequiresTwoFactor()).toBe(true);
    const thrown = await thrownBy(requireStaffSession(requestFor("http://localhost/jobs", cookie)));
    expect(thrown.headers.get("Location")).toBe("/org/onboarding?returnTo=%2Fjobs");
  });

  it("a hostile returnTo on the waive falls back to home", async () => {
    const { cookie } = await invitedStaff("admin");
    const result = await runAction(
      "http://localhost/org/onboarding?returnTo=https%3A%2F%2Fevil.example%2Fx",
      { intent: "waive-2fa-requirement" },
      cookie,
    );
    expect(result.status).toBe(302);
    expect(result.location).toBe("/org");
  });
});

describe("the confirmed waiver on the page's fetcher rail", () => {
  it("a marked POST lifts the policy and answers a completion naming the destination — not a redirect", async () => {
    const { cookie } = await invitedStaff("admin");
    const result = await runAction(
      "http://localhost/org/onboarding?returnTo=%2Forg%2Fready",
      { intent: "waive-2fa-requirement", _panel: "1" },
      cookie,
    );
    expect(result.location).toBeUndefined();
    expect(result.status).toBeUndefined();
    expect(result.payload).toEqual({ waived: true, destination: "/org/ready" });
    expect(await orgRequiresTwoFactor()).toBe(false);
    // The destination the page then navigates to is open.
    const session = await requireStaffSession(requestFor("http://localhost/org/ready", cookie));
    expect(session.twoFactorEnabled).toBe(false);
  });

  it("a member's marked POST is refused 403 and the policy stays on", async () => {
    const { cookie } = await invitedStaff("member");
    const result = await runAction(
      "http://localhost/org/onboarding",
      { intent: "waive-2fa-requirement", _panel: "1" },
      cookie,
    );
    expect(result.status).toBe(403);
    expect(result.payload).toEqual({
      error: "Only organization admins can change organization settings.",
    });
    expect(await orgRequiresTwoFactor()).toBe(true);
  });
});

describe("a rejected code keeps the same registration", () => {
  const CODE_RETRY =
    "The verification code is incorrect. Enter the latest 6-digit code shown in your authenticator app.";
  const URL_WITH_RETURN = "http://localhost/org/onboarding?returnTo=%2Fjobs";

  async function storedTwoFactor(email: string): Promise<{ id: string; secret: string }[]> {
    return t.db
      .select({ id: staffAuthTwoFactors.id, secret: staffAuthTwoFactors.secret })
      .from(staffAuthTwoFactors)
      .innerJoin(staffAuthUsers, eq(staffAuthUsers.id, staffAuthTwoFactors.userId))
      .where(eq(staffAuthUsers.email, email));
  }

  async function start(staff: { password: string; cookie: string }) {
    const started = await runAction(
      URL_WITH_RETURN,
      { intent: "enable-2fa", password: staff.password },
      staff.cookie,
    );
    const totpUri = String(started.payload?.totpUri ?? "");
    const backupCodes = started.payload?.backupCodes as string[];
    const setupToken = String(started.payload?.setupToken ?? "");
    const secret = new URL(totpUri).searchParams.get("secret") ?? "";
    expect(secret.length).toBeGreaterThan(0);
    expect(backupCodes).toHaveLength(10);
    // What the form will carry is ciphertext: neither the secret nor a
    // backup code can be read off it, as text or as decoded bytes.
    expect(setupToken).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    for (const carried of [setupToken, sealBytesAsText(setupToken)]) {
      expect(carried).not.toContain(secret);
      expect(carried).not.toContain("otpauth");
      for (const code of backupCodes) expect(carried).not.toContain(code);
    }
    return { totpUri, backupCodes, secret, setupToken };
  }

  async function startedRegistration() {
    const staff = await invitedStaff("member");
    return { ...staff, ...(await start(staff)) };
  }

  it("returns the same totpUri and backupCodes with a 4xx codeError and accepts a valid code for the original secret", async () => {
    const { email, cookie, totpUri, backupCodes, secret, setupToken } = await startedRegistration();
    const storedBefore = await storedTwoFactor(email);
    expect(storedBefore).toHaveLength(1);

    const rejected = await runAction(
      URL_WITH_RETURN,
      { intent: "activate-2fa", code: rejectedTotpCode(secret), setupToken },
      cookie,
    );
    expect(rejected.status).toBeGreaterThanOrEqual(400);
    expect(rejected.status).toBeLessThan(500);
    expect(rejected.location).toBeUndefined();
    // "Same registration, wrong code": the material the page was drawn
    // from, the same seal for the next attempt, and the field error — no
    // page-band error.
    expect(rejected.payload).toEqual({ totpUri, backupCodes, setupToken, codeError: CODE_RETRY });
    expect(await storedTwoFactor(email)).toEqual(storedBefore);

    const completed = await runAction(
      URL_WITH_RETURN,
      { intent: "activate-2fa", code: generateSync({ secret }), setupToken },
      cookie,
    );
    expect(completed.status).toBe(302);
    expect(completed.location).toBe("/jobs");
  });

  it("returns 400 for an empty code without changing the secret", async () => {
    const { email, cookie, totpUri, backupCodes, setupToken } = await startedRegistration();
    const storedBefore = await storedTwoFactor(email);

    const empty = await runAction(
      URL_WITH_RETURN,
      { intent: "activate-2fa", code: "   ", setupToken },
      cookie,
    );
    expect(empty.status).toBe(400);
    expect(empty.payload).toEqual({
      totpUri,
      backupCodes,
      setupToken,
      codeError: "Enter the code.",
    });
    expect(await storedTwoFactor(email)).toEqual(storedBefore);
  });

  it.each([["missing enrollment token", (_seal: string): string | null => null]])(
    "returns only the password-step error for an incorrect code and %s",
    async (_label, tamper) => {
      const { cookie, secret, setupToken } = await startedRegistration();
      const carried = tamper(setupToken);
      const rejected = await runAction(
        URL_WITH_RETURN,
        {
          intent: "activate-2fa",
          code: rejectedTotpCode(secret),
          ...(carried === null ? {} : { setupToken: carried }),
        },
        cookie,
      );
      expect(rejected.status).toBeGreaterThanOrEqual(400);
      expect(rejected.payload).toEqual({ error: "The verification code is incorrect." });
    },
  );

  it("refuses to restore enrollment from an outdated token after restarting with an empty or incorrect code", async () => {
    const staff = await invitedStaff("member");
    const first = await start(staff);
    const second = await start(staff);
    expect(second.secret).not.toBe(first.secret);

    // The stored registration is the second one; the first page's QR could
    // never produce an accepted code again, so it must not be redrawn.
    for (const code of ["", rejectedTotpCode(second.secret)]) {
      const stale = await runAction(
        URL_WITH_RETURN,
        { intent: "activate-2fa", code, setupToken: first.setupToken },
        staff.cookie,
      );
      expect(stale.payload).toEqual({ error: "The verification code is incorrect." });
    }
    // The current page's seal still works.
    const current = await runAction(
      URL_WITH_RETURN,
      { intent: "activate-2fa", code: "", setupToken: second.setupToken },
      staff.cookie,
    );
    expect(current.payload?.totpUri).toBe(second.totpUri);
  });

  it("reports an incorrect current password at enrollment start", async () => {
    const { cookie } = await invitedStaff("member");
    const refused = await runAction(
      "http://localhost/org/onboarding",
      { intent: "enable-2fa", password: "wrong password 999" },
      cookie,
    );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.payload).toEqual({ error: "The current password is incorrect." });
  });
});

describe("2FA loader reports password availability", () => {
  const URL_WITH_RETURN = "http://localhost/org/onboarding?returnTo=%2Fjobs";

  it("sets hasCredential for password holders and clears it after password removal even without an SSO session marker", async () => {
    const { email, cookie } = await invitedStaff("member");
    const holder = await runLoader(URL_WITH_RETURN, cookie);
    expect(holder.data).toMatchObject({ step: "2fa", hasCredential: true });

    // The stand-in for a person created by single sign-on who signed in with
    // a passkey: the same session, no password row, and no SSO mark.
    const [user] = await t.db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, email));
    await t.db.delete(staffAuthAccounts).where(eq(staffAuthAccounts.userId, user?.id as string));
    const noPassword = await runLoader(URL_WITH_RETURN, cookie);
    expect(noPassword.data).toMatchObject({
      step: "2fa",
      hasCredential: false,
      // The start's rule keeps asking; the face draws no start.
      twoFactorStartAsksPassword: true,
    });
  });
});

describe("starting first enrollment without a password after recent verification", () => {
  const URL_WITH_RETURN = "http://localhost/org/onboarding?returnTo=%2Fjobs";

  async function registrationRows(email: string) {
    return t.db
      .select({
        id: staffAuthTwoFactors.id,
        secret: staffAuthTwoFactors.secret,
        backupCodes: staffAuthTwoFactors.backupCodes,
      })
      .from(staffAuthTwoFactors)
      .innerJoin(staffAuthUsers, eq(staffAuthUsers.id, staffAuthTwoFactors.userId))
      .where(eq(staffAuthUsers.email, email));
  }

  /** The person's only session, verified an hour ago: past the fifteen minutes. */
  async function ageSession(): Promise<void> {
    await t.db
      .update(staffAuthSessions)
      .set({ lastVerifiedAt: new Date(Date.now() - 60 * 60 * 1000) });
  }

  it("skips the prompt after invitation sign-in and returns enrollment data without a password field", async () => {
    const { cookie } = await invitedStaff("member");
    const view = await runLoader(URL_WITH_RETURN, cookie);
    expect(view.data).toMatchObject({ step: "2fa", twoFactorStartAsksPassword: false });

    const started = await runAction(
      URL_WITH_RETURN,
      { intent: "enable-2fa", passwordField: "absent" },
      cookie,
    );
    expect(started.status).toBeUndefined();
    expect(String(started.payload?.totpUri)).toMatch(/^otpauth:\/\/totp\//);
    expect(started.payload?.backupCodes).toHaveLength(10);
    expect(String(started.payload?.setupToken)).toMatch(/^v1\./);
  });

  it("requires the password for older sessions and returns a field-specific 400 without writing enrollment", async () => {
    const { email, cookie } = await invitedStaff("member");
    await ageSession();
    const view = await runLoader(URL_WITH_RETURN, cookie);
    expect(view.data).toMatchObject({ step: "2fa", twoFactorStartAsksPassword: true });

    // The face with the field sends it empty: the field's own sentence.
    const withField = await runAction(
      URL_WITH_RETURN,
      { intent: "enable-2fa", password: "" },
      cookie,
    );
    expect(withField.status).toBe(400);
    expect(withField.payload).toEqual({
      error: "Enter your password.",
      field: "password",
    });
    // The face drawn without the field, sent after the fifteen minutes.
    const withoutField = await runAction(
      URL_WITH_RETURN,
      { intent: "enable-2fa", passwordField: "absent" },
      cookie,
    );
    expect(withoutField.status).toBe(400);
    expect(withoutField.payload).toEqual({
      error: "Some time has passed. Enter your current password to continue.",
      field: "password",
    });
    expect(await registrationRows(email)).toEqual([]);
  });

  it("rejects missing passwords for existing enrollment even after sign-in and preserves enrollment and backup codes", async () => {
    const staff = await invitedStaff("member");
    const started = await runAction(
      URL_WITH_RETURN,
      { intent: "enable-2fa", password: staff.password },
      staff.cookie,
    );
    const secret = new URL(String(started.payload?.totpUri)).searchParams.get("secret") ?? "";
    const activated = await runAction(
      URL_WITH_RETURN,
      {
        intent: "activate-2fa",
        code: generateSync({ secret }),
        setupToken: String(started.payload?.setupToken),
      },
      staff.cookie,
    );
    expect(activated.status).toBe(302);
    const cookie = cookieOf(activated.headers as Headers);
    const before = await registrationRows(staff.email);
    expect(before).toHaveLength(1);

    const refused = await runAction(
      URL_WITH_RETURN,
      { intent: "enable-2fa", passwordField: "absent" },
      cookie,
    );
    expect(refused.status).toBe(400);
    expect(refused.payload).toEqual({
      error: "Some time has passed. Enter your current password to continue.",
      field: "password",
    });
    expect(await registrationRows(staff.email)).toEqual(before);
  });
});

describe("the forced password change step", () => {
  async function forcePasswordChange(email: string): Promise<void> {
    // The bootstrap-admin posture, minted directly: the account still runs
    // on its initial password.
    await t.db
      .update(staffAuthUsers)
      .set({ requirePasswordChange: true })
      .where(eq(staffAuthUsers.email, email));
  }

  it("precedes the 2FA step: completing it redirects back here with the new session and the notice, read once", async () => {
    const { email, password, cookie } = await invitedStaff("admin");
    await forcePasswordChange(email);
    const view = await runLoader("http://localhost/org/onboarding?returnTo=%2Fjobs", cookie);
    expect(view.data).toMatchObject({ step: "password", passwordChanged: false });

    const result = await runAction(
      "http://localhost/org/onboarding?returnTo=%2Fjobs",
      {
        intent: "change-password",
        currentPassword: password,
        newPassword: "rotated password 456",
        confirmPassword: "rotated password 456",
      },
      cookie,
    );
    // A redirect, never a data answer: without JavaScript the loader of the
    // same request would still read the revoked cookie.
    expect(result.status).toBe(302);
    expect(result.location).toBe("/org/onboarding?returnTo=%2Fjobs");
    const notice = noticeLines(result.headers);
    expect(notice).toHaveLength(1);
    for (const attribute of ["Path=/", "Max-Age=60", "SameSite=Lax", "HttpOnly"]) {
      expect(notice[0]).toContain(attribute);
    }
    expect(notice[0]?.startsWith(`${NOTICE_COOKIE}=1;`)).toBe(true);
    // The session was rotated — the follow-up loader runs on the NEW cookie
    // and lands on the remaining 2FA step with the notice, clearing it.
    const rotatedWithNotice = cookieOf(result.headers as Headers);
    const sessionOnly = rotatedWithNotice
      .split("; ")
      .filter((pair) => !pair.startsWith(`${NOTICE_COOKIE}=`))
      .join("; ");
    expect(sessionOnly).not.toBe(rotatedWithNotice);
    const next = await runLoader(
      "http://localhost/org/onboarding?returnTo=%2Fjobs",
      rotatedWithNotice,
    );
    expect(next.data).toMatchObject({ step: "2fa", passwordChanged: true });
    const cleared = noticeLines(next.headers);
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toContain("Max-Age=0");
    // Read again without the notice (the reload): the step, no notice.
    const reread = await runLoader("http://localhost/org/onboarding?returnTo=%2Fjobs", sessionOnly);
    expect(reread.data).toMatchObject({
      step: "2fa",
      passwordChanged: false,
      // The password was typed twice on the way here, and the start asks
      // for no third.
      twoFactorStartAsksPassword: false,
    });
    expect(noticeLines(reread.headers)).toEqual([]);
    const started = await runAction(
      "http://localhost/org/onboarding?returnTo=%2Fjobs",
      { intent: "enable-2fa", passwordField: "absent" },
      sessionOnly,
    );
    expect(started.payload?.backupCodes).toHaveLength(10);
    // The notice alone is no session: the request goes to the sign-in.
    const noSession = await runLoader(
      "http://localhost/org/onboarding?returnTo=%2Fjobs",
      `${NOTICE_COOKIE}=1`,
    );
    expect(noSession.location?.startsWith("/org/signin")).toBe(true);
  });

  it.each([
    [
      "empty current password",
      { currentPassword: "", newPassword: "r", confirmPassword: "r" },
      "currentPassword",
    ],
    [
      "empty new password",
      { currentPassword: "p", newPassword: "", confirmPassword: "r" },
      "newPassword",
    ],
    [
      "empty confirmation",
      { currentPassword: "p", newPassword: "r", confirmPassword: "" },
      "confirmPassword",
    ],
  ])(
    "change-password: returns a field-specific 400 password prompt for %s without advancing",
    async (_label, fields, field) => {
      const { email, cookie } = await invitedStaff("admin");
      await forcePasswordChange(email);
      const refused = await runAction(
        "http://localhost/org/onboarding?returnTo=%2Fjobs",
        { intent: "change-password", ...fields },
        cookie,
      );
      expect(refused.status).toBe(400);
      expect(refused.payload).toEqual({ error: "Enter your password.", field });
      const view = await runLoader("http://localhost/org/onboarding?returnTo=%2Fjobs", cookie);
      expect(view.data).toMatchObject({ step: "password" });
    },
  );

  it("an admin still on the forced password cannot waive the 2FA requirement directly", async () => {
    // The UI never offers the waive before step two; this pins the SERVER
    // ordering — a raw POST from printed bootstrap credentials must not
    // weaken the org-wide policy.
    const { email, cookie } = await invitedStaff("admin");
    await forcePasswordChange(email);
    const result = await runAction(
      "http://localhost/org/onboarding",
      { intent: "waive-2fa-requirement" },
      cookie,
    );
    expect(result.status).toBe(403);
    expect(result.error).toBeTruthy();
    expect(await orgRequiresTwoFactor()).toBe(true);
  });

  it("with no 2FA step left the password change comes back here and the loader resumes returnTo", async () => {
    await t.db
      .update(organizations)
      .set({ requireStaffTwoFactor: false })
      .where(eq(organizations.id, organizationId));
    const { email, password, cookie } = await invitedStaff("member");
    await forcePasswordChange(email);
    const result = await runAction(
      "http://localhost/org/onboarding?returnTo=%2Fjobs",
      {
        intent: "change-password",
        currentPassword: password,
        newPassword: "rotated password 789",
        confirmPassword: "rotated password 789",
      },
      cookie,
    );
    expect(result.status).toBe(302);
    expect(result.location).toBe("/org/onboarding?returnTo=%2Fjobs");
    expect(noticeLines(result.headers)).toHaveLength(1);
    const next = await runLoader(
      "http://localhost/org/onboarding?returnTo=%2Fjobs",
      cookieOf(result.headers as Headers),
    );
    expect(next.location).toBe("/jobs");
    const cleared = noticeLines(next.headers);
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toContain("Max-Age=0");
  });
});
