import { randomUUID } from "node:crypto";
import {
  candidateAuthSessions,
  candidateAuthTwoFactors,
  candidateAuthUsers,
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
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { generateSync } from "otplib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { action as candidateAuthAction } from "../routes/api-auth";
import { forceCandidateSmsOtp, TEST_SMS_OTP_CODE } from "../testing/sms-two-factor";
import {
  activateCandidateSmsTwoFactor,
  changeCandidatePassword,
  disableCandidateTwoFactor,
  sendCandidateMagicLink,
  sendCandidateSmsChallengeCode,
  signInCandidate,
  signUpCandidate,
  startCandidateSmsTwoFactor,
  verifyCandidateSmsChallenge,
} from "./candidate-actions.server";
import { getCandidateAuth } from "./candidate.server";
import {
  CANDIDATE_RECENT_VERIFICATION_SECONDS,
  STAFF_RECENT_VERIFICATION_SECONDS,
} from "./recent-verification.server";
import {
  acceptInvitation,
  changeStaffPassword,
  disableStaffTwoFactor,
  enableStaffTwoFactor,
  staffTwoFactorStartAsksPassword,
  reissueStaffBackupCodes,
  signInStaff,
  verifyStaffTotp,
  verifyStaffTwoFactorSetup,
} from "./staff-actions.server";
import { getStaffAuth, handleStaffAuthRequest } from "./staff.server";
import { rewriteTwoFactorRegistration } from "./two-factor-registration.server";

/**
 * The last-verified time of a session at the real-DB seam, in both realms
 * (ADR-0273): which events set it, which leave it, and that nothing a client
 * sends can write it. The first block runs one behaviour of the auth library
 * that the design stands on: the rebuild keeps an empty time empty. The
 * blocks after it read the library's other behaviours through the actions.
 */

const transport = vi.hoisted(() => {
  const sendMail = vi.fn(
    async (_mail: { text?: string }): Promise<unknown> => ({ messageId: "stub" }),
  );
  return { sendMail, createTransport: vi.fn(() => ({ sendMail })) };
});
vi.mock("nodemailer", () => ({ createTransport: transport.createTransport }));

type Realm = "candidate" | "staff";

const PASSWORD = "correct horse battery";
const SESSIONS = { candidate: candidateAuthSessions, staff: staffAuthSessions } as const;

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  // The candidate realm with mail on (magic link exists; password fixtures
  // mark themselves verified) and the SMS log driver.
  vi.stubEnv("MW_SMTP_URL", "smtp://localhost:2525");
  vi.stubEnv("MW_SMTP_FROM", "matchwire <auth@example.com>");
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost");
  vi.stubEnv("MW_SMS_PROVIDER", "log");
  vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "1000");
  await closeDb();
});
afterAll(async () => {
  vi.unstubAllEnvs();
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
      .values({ name: "organization A", requireStaffTwoFactor: false })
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
  transport.sendMail.mockClear();
});

const uniqueEmail = () => `recent-${randomUUID()}@example.com`;
const anHourAgo = () => new Date(Date.now() - 60 * 60 * 1000);

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

const withCookie = (cookie: string, url = "http://localhost/settings") =>
  new Request(url, { headers: { "accept-language": "en", cookie } });

const authOf = (realm: Realm) => (realm === "candidate" ? getCandidateAuth() : getStaffAuth());

/** The session row the cookie names, read from the table. */
async function rowOf(realm: Realm, cookie: string) {
  const session = await authOf(realm).api.getSession({ headers: new Headers({ cookie }) });
  if (session === null) throw new Error("the cookie names no session");
  const table = SESSIONS[realm];
  return first(await t.db.select().from(table).where(eq(table.token, session.session.token)));
}

/** Put a known time (or none) on the row the cookie names; returns what was written. */
async function setVerifiedAt(realm: Realm, cookie: string, value: Date | null) {
  const { token } = await rowOf(realm, cookie);
  const table = SESSIONS[realm];
  await t.db.update(table).set({ lastVerifiedAt: value }).where(eq(table.token, token));
  return value;
}

function expectSetSince(value: Date | null, since: number) {
  expect(value).toBeInstanceOf(Date);
  expect((value as Date).getTime()).toBeGreaterThanOrEqual(since);
  expect((value as Date).getTime()).toBeLessThanOrEqual(Date.now());
}

// ── candidate fixtures ──────────────────────────────────────────────────

async function passwordCandidate() {
  const email = uniqueEmail();
  const signedUp = await signUpCandidate(withCookie(""), { email, password: PASSWORD });
  expect(signedUp.ok).toBe(true);
  await t.db
    .update(candidateAuthUsers)
    .set({ emailVerified: true })
    .where(eq(candidateAuthUsers.email, email));
  const signedIn = await signInCandidate(withCookie(""), { email, password: PASSWORD });
  if (!signedIn.ok) throw new Error(`fixture sign-in refused: ${signedIn.error}`);
  return { email, personId: await personIdOf(email), cookie: cookieOf(signedIn.headers) };
}

async function personIdOf(email: string): Promise<string> {
  const user = first(
    await t.db.select().from(candidateAuthUsers).where(eq(candidateAuthUsers.email, email)),
  );
  await t.db
    .update(persons)
    .set({ phone: "+819012345678", phoneContactUse: true })
    .where(eq(persons.id, user.personId));
  return user.personId;
}

/** A candidate with no password: the account a magic link makes. */
async function magicLinkCandidate() {
  const email = uniqueEmail();
  const sent = await sendCandidateMagicLink(withCookie(""), {
    email,
    callbackURL: CANDIDATE_HOME_HREF,
    newUserCallbackURL: "/welcome",
  });
  expect(sent).toEqual({ ok: true });
  const calls = transport.sendMail.mock.calls;
  const link = String(calls[calls.length - 1]?.[0]?.text ?? "").match(/https?:\/\/\S+/)?.[0];
  if (link === undefined) throw new Error("no link in the captured mail");
  const landed = await getCandidateAuth().handler(new Request(link, { redirect: "manual" }));
  expect([302, 307]).toContain(landed.status);
  return { email, personId: await personIdOf(email), cookie: cookieOf(landed.headers) };
}

async function startCandidate(cookie: string, personId: string, password?: string) {
  return await startCandidateSmsTwoFactor(withCookie(cookie), { password, personId });
}

/** The activation code step; returns the replaced session's cookie. */
async function activateCandidate(cookie: string, personId: string): Promise<string> {
  await forceCandidateSmsOtp(t.db);
  const activated = await activateCandidateSmsTwoFactor(withCookie(cookie), {
    code: TEST_SMS_OTP_CODE,
    personId,
  });
  if (!activated.ok) throw new Error(`activation refused: ${activated.error}`);
  return cookieOf(activated.headers);
}

// ── staff fixtures ──────────────────────────────────────────────────────

async function signedInStaff() {
  const email = uniqueEmail();
  const invitation = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(withCookie(""), {
    token: invitation.token,
    name: "Staff Member",
    password: PASSWORD,
  });
  expect(accepted.ok).toBe(true);
  return { email, cookie: await staffSignIn(email) };
}

async function staffSignIn(email: string, password = PASSWORD): Promise<string> {
  const signedIn = await signInStaff(withCookie(""), { email, password });
  if (!signedIn.ok || signedIn.twoFactorPending) throw new Error("fixture staff sign-in refused");
  return cookieOf(signedIn.headers);
}

async function startStaff(cookie: string, password = PASSWORD): Promise<string> {
  const enabled = await enableStaffTwoFactor(withCookie(cookie), { password });
  if (!enabled.ok) throw new Error(`staff start refused: ${enabled.error}`);
  return new URL(enabled.totpUri).searchParams.get("secret") as string;
}

/** The activation code step; returns the replaced session's cookie. */
async function activateStaff(cookie: string, secret: string): Promise<string> {
  const activated = await verifyStaffTwoFactorSetup(withCookie(cookie), {
    code: generateSync({ secret }),
  });
  if (!activated.ok) throw new Error(`staff activation refused: ${activated.error}`);
  return cookieOf(activated.headers);
}

/**
 * Start a registration with the password, set the session row's verification
 * time to `value`, then pass the activation code. Returns the cookie of the
 * session the activation made, and the cookie from before it.
 */
async function activatedWith(realm: Realm, value: Date | null) {
  if (realm === "candidate") {
    const { personId, cookie } = await passwordCandidate();
    expect((await startCandidate(cookie, personId, PASSWORD)).ok).toBe(true);
    await setVerifiedAt(realm, cookie, value);
    return { cookie: await activateCandidate(cookie, personId), before: cookie };
  }
  const { cookie } = await signedInStaff();
  const secret = await startStaff(cookie);
  await setVerifiedAt(realm, cookie, value);
  return { cookie: await activateStaff(cookie, secret), before: cookie, secret };
}

const REALMS: Realm[] = ["candidate", "staff"];

describe.each(REALMS)("authentication library assumptions (%s)", (realm) => {
  it("preserves a missing timestamp when recreating a session instead of using the current time", async () => {
    const { cookie } = await activatedWith(realm, null);
    expect((await rowOf(realm, cookie)).lastVerifiedAt).toBeNull();
  });
});

describe("records the sign-in time on new sessions", () => {
  it("candidate password sign-in, email link and second factor completion", async () => {
    let since = Date.now();
    const { email, personId, cookie } = await passwordCandidate();
    expectSetSince((await rowOf("candidate", cookie)).lastVerifiedAt, since);

    since = Date.now();
    const viaLink = await magicLinkCandidate();
    expectSetSince((await rowOf("candidate", viaLink.cookie)).lastVerifiedAt, since);

    expect((await startCandidate(cookie, personId, PASSWORD)).ok).toBe(true);
    await activateCandidate(cookie, personId);
    await t.db.delete(candidateAuthSessions);
    const pending = await signInCandidate(withCookie(""), { email, password: PASSWORD });
    if (!pending.ok || !pending.twoFactorPending) throw new Error("expected the second step");
    const pendingCookie = cookieOf(pending.headers);
    const sent = await sendCandidateSmsChallengeCode(withCookie(pendingCookie), {
      onlyIfAbsent: true,
    });
    expect(sent.ok).toBe(true);
    await forceCandidateSmsOtp(t.db);
    since = Date.now();
    const completed = await verifyCandidateSmsChallenge(withCookie(pendingCookie), {
      code: TEST_SMS_OTP_CODE,
    });
    if (!completed.ok) throw new Error(`second step refused: ${completed.error}`);
    expectSetSince((await rowOf("candidate", cookieOf(completed.headers))).lastVerifiedAt, since);
  });

  it("staff password sign-in and second factor completion", async () => {
    let since = Date.now();
    const { email, cookie } = await signedInStaff();
    expectSetSince((await rowOf("staff", cookie)).lastVerifiedAt, since);

    const secret = await startStaff(cookie);
    await activateStaff(cookie, secret);
    const pending = await signInStaff(withCookie(""), { email, password: PASSWORD });
    if (!pending.ok || !pending.twoFactorPending) throw new Error("expected the second step");
    since = Date.now();
    const completed = await verifyStaffTotp(withCookie(cookieOf(pending.headers)), {
      code: generateSync({ secret }),
    });
    if (!completed.ok) throw new Error(`second step refused: ${completed.error}`);
    expectSetSince((await rowOf("staff", cookieOf(completed.headers))).lastVerifiedAt, since);
  });
});

describe("operations that leave the timestamp unchanged", () => {
  it("preserves the timestamp on candidate session extension", async () => {
    const { cookie } = await passwordCandidate();
    const old = await setVerifiedAt("candidate", cookie, anHourAgo());
    const { token } = await rowOf("candidate", cookie);
    // A session whose expiry is closer than the realm's refresh age is
    // extended by the next read.
    const soon = new Date(Date.now() + 60 * 60 * 1000);
    await t.db
      .update(candidateAuthSessions)
      .set({ expiresAt: soon })
      .where(eq(candidateAuthSessions.token, token));
    const extended = await rowOf("candidate", cookie);
    expect(extended.expiresAt.getTime()).toBeGreaterThan(soon.getTime());
    expect(extended.lastVerifiedAt).toEqual(old);
  });

  it("preserves the timestamp when passwordless candidates start, enable or disable 2FA", async () => {
    const { personId, cookie } = await magicLinkCandidate();
    const old = await setVerifiedAt("candidate", cookie, anHourAgo());
    expect((await startCandidate(cookie, personId)).ok).toBe(true);
    expect((await rowOf("candidate", cookie)).lastVerifiedAt).toEqual(old);
    const activated = await activateCandidate(cookie, personId);
    expect((await rowOf("candidate", activated)).lastVerifiedAt).toEqual(old);
    const disabled = await disableCandidateTwoFactor(withCookie(activated), {});
    if (!disabled.ok) throw new Error(`disable refused: ${disabled.error}`);
    expect((await rowOf("candidate", cookieOf(disabled.headers))).lastVerifiedAt).toEqual(old);
    // A password sent by a person who holds none is checked by nobody.
    const again = await magicLinkCandidate();
    const againOld = await setVerifiedAt("candidate", again.cookie, anHourAgo());
    expect((await startCandidate(again.cookie, again.personId, "typed anyway 1")).ok).toBe(true);
    expect((await rowOf("candidate", again.cookie)).lastVerifiedAt).toEqual(againOld);
  });

  it("preserves the timestamp on incorrect passwords in both realms", async () => {
    const wrong = "not the password 1";
    const candidate = await passwordCandidate();
    const candidateOld = await setVerifiedAt("candidate", candidate.cookie, anHourAgo());
    expect((await startCandidate(candidate.cookie, candidate.personId, wrong)).ok).toBe(false);
    expect((await rowOf("candidate", candidate.cookie)).lastVerifiedAt).toEqual(candidateOld);

    const old = anHourAgo();
    const { cookie } = await activatedWith("staff", old);
    expect((await enableStaffTwoFactor(withCookie(cookie), { password: wrong })).ok).toBe(false);
    expect((await reissueStaffBackupCodes(withCookie(cookie), { password: wrong })).ok).toBe(false);
    expect((await disableStaffTwoFactor(withCookie(cookie), { password: wrong })).ok).toBe(false);
    expect((await rowOf("staff", cookie)).lastVerifiedAt).toEqual(old);
  });
});

describe("updates only the session that verified the password", () => {
  it("refreshes the surviving session when deactivation extends and recreates it in the same response", async () => {
    const { personId, cookie } = await passwordCandidate();
    expect((await startCandidate(cookie, personId, PASSWORD)).ok).toBe(true);
    const activated = await activateCandidate(cookie, personId);
    const { token } = await rowOf("candidate", activated);
    // Due for its expiry extension, so the answer sets the session cookie twice.
    await t.db
      .update(candidateAuthSessions)
      .set({ expiresAt: new Date(Date.now() + 60 * 60 * 1000), lastVerifiedAt: anHourAgo() })
      .where(eq(candidateAuthSessions.token, token));
    const since = Date.now();
    const disabled = await disableCandidateTwoFactor(withCookie(activated), { password: PASSWORD });
    if (!disabled.ok) throw new Error(`disable refused: ${disabled.error}`);
    const tokens = disabled.headers
      .getSetCookie()
      .filter((line) => line.startsWith("mw-cand.session_token="));
    expect(tokens.length).toBeGreaterThan(1);
    const [row, ...others] = await t.db.select().from(candidateAuthSessions);
    expect(others).toHaveLength(0);
    expectSetSince(row?.lastVerifiedAt ?? null, since);
  });

  it("cannot target a different session with a request Set-Cookie header", async () => {
    const { cookie: initial } = await signedInStaff();
    const own = await activateStaff(initial, await startStaff(initial));
    await setVerifiedAt("staff", own, anHourAgo());
    // Another person's session whose cookie the sender holds.
    const { cookie: held } = await signedInStaff();
    const heldOld = await setVerifiedAt("staff", held, anHourAgo());

    const since = Date.now();
    const request = withCookie(own);
    for (const pair of held.split("; ")) request.headers.append("set-cookie", `${pair}; Path=/`);
    expect(request.headers.getSetCookie().length).toBeGreaterThan(0);
    const reissued = await reissueStaffBackupCodes(request, { password: PASSWORD });
    expect(reissued.ok).toBe(true);

    expect((await rowOf("staff", held)).lastVerifiedAt).toEqual(heldOld);
    expectSetSince((await rowOf("staff", own)).lastVerifiedAt, since);
  });
});

describe("refreshes the timestamp after successful password verification", () => {
  it("candidate enrollment start, deactivation on the response cookie session and password change", async () => {
    const { email, personId, cookie } = await passwordCandidate();
    // Another device of the same person: its row is never touched below.
    const other = await signInCandidate(withCookie(""), { email, password: PASSWORD });
    if (!other.ok) throw new Error("second sign-in refused");
    const otherCookie = cookieOf(other.headers);
    const otherOld = await setVerifiedAt("candidate", otherCookie, anHourAgo());

    await setVerifiedAt("candidate", cookie, anHourAgo());
    let since = Date.now();
    expect((await startCandidate(cookie, personId, PASSWORD)).ok).toBe(true);
    expectSetSince((await rowOf("candidate", cookie)).lastVerifiedAt, since);

    await setVerifiedAt("candidate", cookie, anHourAgo());
    const activated = await activateCandidate(cookie, personId);
    since = Date.now();
    const disabled = await disableCandidateTwoFactor(withCookie(activated), { password: PASSWORD });
    if (!disabled.ok) throw new Error(`disable refused: ${disabled.error}`);
    const afterDisable = cookieOf(disabled.headers);
    expectSetSince((await rowOf("candidate", afterDisable)).lastVerifiedAt, since);
    expect((await rowOf("candidate", otherCookie)).lastVerifiedAt).toEqual(otherOld);

    await setVerifiedAt("candidate", afterDisable, anHourAgo());
    since = Date.now();
    const changed = await changeCandidatePassword(withCookie(afterDisable), {
      currentPassword: PASSWORD,
      newPassword: "a chosen new pass 9",
    });
    if (!changed.ok) throw new Error(`change refused: ${changed.error}`);
    expectSetSince((await rowOf("candidate", cookieOf(changed.headers))).lastVerifiedAt, since);
  });

  it("staff enrollment, re-enrollment, backup code regeneration, deactivation and password change", async () => {
    const { cookie: initial } = await signedInStaff();
    await setVerifiedAt("staff", initial, anHourAgo());
    let since = Date.now();
    const secret = await startStaff(initial);
    expectSetSince((await rowOf("staff", initial)).lastVerifiedAt, since);

    await setVerifiedAt("staff", initial, anHourAgo());
    const cookie = await activateStaff(initial, secret);

    // Re-registration by a person whose two-factor is on.
    since = Date.now();
    await startStaff(cookie);
    expectSetSince((await rowOf("staff", cookie)).lastVerifiedAt, since);

    await setVerifiedAt("staff", cookie, anHourAgo());
    since = Date.now();
    const reissued = await reissueStaffBackupCodes(withCookie(cookie), { password: PASSWORD });
    expect(reissued.ok).toBe(true);
    expectSetSince((await rowOf("staff", cookie)).lastVerifiedAt, since);

    await setVerifiedAt("staff", cookie, anHourAgo());
    since = Date.now();
    const disabled = await disableStaffTwoFactor(withCookie(cookie), { password: PASSWORD });
    if (!disabled.ok) throw new Error(`disable refused: ${disabled.error}`);
    const afterDisable = cookieOf(disabled.headers);
    expect(afterDisable).not.toBe(cookie);
    expectSetSince((await rowOf("staff", afterDisable)).lastVerifiedAt, since);

    await setVerifiedAt("staff", afterDisable, anHourAgo());
    since = Date.now();
    const changed = await changeStaffPassword(withCookie(afterDisable), {
      currentPassword: PASSWORD,
      newPassword: "a chosen new pass 9",
    });
    if (!changed.ok) throw new Error(`change refused: ${changed.error}`);
    expectSetSince((await rowOf("staff", cookieOf(changed.headers))).lastVerifiedAt, since);
  });

  it("initial staff password change", async () => {
    const email = uniqueEmail();
    const personId = first(
      await t.db
        .insert(persons)
        .values({
          name: "Bootstrap Admin",
          email,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Bootstrap Admin" } },
        })
        .returning(),
    ).id;
    const user = first(
      await t.db
        .insert(staffAuthUsers)
        .values({
          organizationId,
          personId,
          name: "Bootstrap Admin",
          email,
          emailVerified: true,
          requirePasswordChange: true,
        })
        .returning(),
    );
    await t.db.insert(staffAuthAccounts).values({
      userId: user.id,
      accountId: user.id,
      providerId: "credential",
      password: await hashPassword("printed initial pass 1"),
    });
    const cookie = await staffSignIn(email, "printed initial pass 1");
    await setVerifiedAt("staff", cookie, anHourAgo());
    const since = Date.now();
    const changed = await changeStaffPassword(withCookie(cookie), {
      currentPassword: "printed initial pass 1",
      newPassword: "a chosen new pass 9",
      confirmPassword: "a chosen new pass 9",
    });
    if (!changed.ok) throw new Error(`change refused: ${changed.error}`);
    expectSetSince((await rowOf("staff", cookieOf(changed.headers))).lastVerifiedAt, since);
  });
});

describe("allows recent sign-ins to start first enrollment without a password", () => {
  const WINDOW = {
    candidate: CANDIDATE_RECENT_VERIFICATION_SECONDS,
    staff: STAFF_RECENT_VERIFICATION_SECONDS,
  } as const;
  const TWO_FACTORS = {
    candidate: candidateAuthTwoFactors,
    staff: staffAuthTwoFactors,
  } as const;
  const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000);

  /** A signed-in password holder with no registration, and the start as the realm's action runs it. */
  async function unregistered(realm: Realm) {
    if (realm === "candidate") {
      const { personId, cookie } = await passwordCandidate();
      return {
        cookie,
        start: async (password: string | undefined, from = cookie) =>
          (await startCandidate(from, personId, password)).ok,
      };
    }
    const { cookie } = await signedInStaff();
    return {
      cookie,
      start: async (password: string | undefined, from = cookie) =>
        (
          await enableStaffTwoFactor(withCookie(from), {
            password: password ?? "",
          })
        ).ok,
    };
  }

  const registrationRows = (realm: Realm) => t.db.select().from(TWO_FACTORS[realm]);

  /** The refusal the registration itself gives, under the realm's own settings. */
  async function refusalCode(realm: Realm, cookie: string): Promise<unknown> {
    return await rewriteTwoFactorRegistration(authOf(realm), withCookie(cookie), {
      allowPasswordless: realm === "candidate",
      skipPasswordWithinSeconds: WINDOW[realm],
    }).then(
      () => "admitted",
      (error: { body?: { code?: unknown } }) => error.body?.code,
    );
  }

  it.each(REALMS)(
    "allows passwordless continuation within 15 minutes without refreshing the timestamp (%s)",
    async (realm) => {
      const { cookie, start } = await unregistered(realm);
      const verifiedAt = await setVerifiedAt(realm, cookie, secondsAgo(WINDOW[realm] - 60));
      expect(await start(undefined)).toBe(true);
      expect(await registrationRows(realm)).toHaveLength(1);
      // Let through without a password: nothing was proven, so the length does not stretch.
      expect((await rowOf(realm, cookie)).lastVerifiedAt).toEqual(verifiedAt);
      // Starting again before the code is still a start by a person not yet registered.
      expect(await start(undefined)).toBe(true);
    },
  );

  it.each(REALMS)(
    "rejects missing or older timestamps with INVALID_PASSWORD after 15 minutes (%s)",
    async (realm) => {
      const { cookie, start } = await unregistered(realm);
      for (const value of [secondsAgo(WINDOW[realm] + 60), null]) {
        await setVerifiedAt(realm, cookie, value);
        expect(await start(undefined)).toBe(false);
        expect(await refusalCode(realm, cookie)).toBe("INVALID_PASSWORD");
        expect(await registrationRows(realm)).toHaveLength(0);
      }
      // The password, typed, still opens the start and makes the session recent again.
      expect(await start(PASSWORD)).toBe(true);
      expect(await start(undefined)).toBe(true);
    },
  );

  it("rejects a wrong password even after recent staff sign-in", async () => {
    const { cookie, start } = await unregistered("staff");
    expect(await start("not the password 1")).toBe(false);
    expect(await registrationRows("staff")).toHaveLength(0);
    expect((await rowOf("staff", cookie)).lastVerifiedAt).not.toBeNull();
  });

  it("does not refresh this session when another device signs in", async () => {
    const { email, personId, cookie } = await passwordCandidate();
    await setVerifiedAt("candidate", cookie, anHourAgo());
    const other = await signInCandidate(withCookie(""), {
      email,
      password: PASSWORD,
    });
    expect(other.ok).toBe(true);
    expect((await startCandidate(cookie, personId)).ok).toBe(false);
  });

  it("requires a password for staff 2FA re-enrollment even after recent sign-in", async () => {
    const { cookie: initial } = await signedInStaff();
    const cookie = await activateStaff(initial, await startStaff(initial));
    await setVerifiedAt("staff", cookie, new Date());
    const before = await registrationRows("staff");
    expect((await enableStaffTwoFactor(withCookie(cookie), { password: "" })).ok).toBe(false);
    expect(await refusalCode("staff", cookie)).toBe("INVALID_PASSWORD");
    expect(await registrationRows("staff")).toEqual(before);
  });

  it("always prompts staff with a verified record even when twoFactorEnabled is false", async () => {
    const { cookie, start } = await unregistered("staff");
    expect(await start(undefined)).toBe(true);
    for (const verified of [true, null]) {
      await t.db.update(TWO_FACTORS.staff).set({ verified });
      const before = await registrationRows("staff");
      expect(await start(undefined)).toBe(false);
      expect(await refusalCode("staff", cookie)).toBe("INVALID_PASSWORD");
      expect(await registrationRows("staff")).toEqual(before);
    }
  });

  it("still accepts passwordless candidates and rejects passwordless staff", async () => {
    const candidate = await magicLinkCandidate();
    await setVerifiedAt("candidate", candidate.cookie, null);
    expect((await startCandidate(candidate.cookie, candidate.personId)).ok).toBe(true);

    const { cookie } = await signedInStaff();
    await t.db.delete(staffAuthAccounts);
    // Both staff faces still draw the field for this person.
    expect(await staffTwoFactorStartAsksPassword(withCookie(cookie))).toBe(true);
    expect((await enableStaffTwoFactor(withCookie(cookie), { password: "" })).ok).toBe(false);
    expect(await refusalCode("staff", cookie)).toBe("INVALID_PASSWORD");
  });
});

describe("ignores client attempts to set the timestamp", () => {
  const BASE = { candidate: "/api/auth", staff: "/api/org-auth" } as const;

  async function post(realm: Realm, path: string, body: unknown, cookie?: string) {
    const request = new Request(`http://localhost${BASE[realm]}${path}`, {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
        ...(cookie === undefined ? {} : { cookie }),
      },
      body: JSON.stringify(body),
    });
    if (realm === "staff") return await handleStaffAuthRequest(request);
    return await candidateAuthAction({ request, params: {}, context: {} } as never);
  }

  it.each(REALMS)(
    "ignores sign-in body timestamps and disables /update-session (%s)",
    async (realm) => {
      const { email } = realm === "candidate" ? await passwordCandidate() : await signedInStaff();
      const sent = anHourAgo().toISOString();
      const since = Date.now();
      const signedIn = await post(realm, "/sign-in/email", {
        email,
        password: PASSWORD,
        lastVerifiedAt: sent,
      });
      expect(signedIn.status).toBe(200);
      const cookie = cookieOf(signedIn.headers);
      expectSetSince((await rowOf(realm, cookie)).lastVerifiedAt, since);

      const old = await setVerifiedAt(realm, cookie, anHourAgo());
      const updated = await post(
        realm,
        "/update-session",
        { lastVerifiedAt: new Date().toISOString() },
        cookie,
      );
      expect(updated.status).toBe(404);
      expect((await rowOf(realm, cookie)).lastVerifiedAt).toEqual(old);
    },
  );
});
