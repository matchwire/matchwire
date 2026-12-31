import { observeAuth, sessionIn, sessionOf } from "../testing/auth-attempts";
import { createHash, randomUUID } from "node:crypto";
import {
  candidateAuthSessions,
  candidateAuthTwoFactors,
  candidateAuthUsers,
  closeDb,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { getCandidateSession } from "../session.server";
import { forceCandidateSmsOtp, TEST_SMS_OTP_CODE } from "../testing/sms-two-factor";
import {
  activateCandidateSmsTwoFactor,
  disableCandidateTwoFactor,
  isCandidateTwoFactorEnabled,
  sendCandidateMagicLink,
  sendCandidateSmsChallengeCode,
  signInCandidate,
  signUpCandidate,
  startCandidateSmsTwoFactor,
  verifyCandidateBackupCode,
  verifyCandidateSmsChallenge,
} from "./candidate-actions.server";
import { getCandidateAuth } from "./candidate.server";

const transport = vi.hoisted(() => {
  const sendMail = vi.fn(
    async (_mail: { text?: string }): Promise<unknown> => ({ messageId: "stub" }),
  );
  return { sendMail, createTransport: vi.fn(() => ({ sendMail })) };
});
vi.mock("nodemailer", () => ({ createTransport: transport.createTransport }));

let t: TestDb;
let previousUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  // SMTP-on world for the WHOLE file (stubbed before the lazily-cached
  // instance is first built): magic link exists, and password fixtures mark
  // themselves verified directly. The SMS tap runs the log driver.
  vi.stubEnv("MW_SMTP_URL", "smtp://localhost:2525");
  vi.stubEnv("MW_SMTP_FROM", "matchwire <auth@example.com>");
  // The magic-link plugin builds its verify URL from the public-origin pin.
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
  await t.db.insert(organizations).values({ name: "organization A" });
  transport.sendMail.mockClear();
});

const uniqueEmail = () => `sms2fa-gate-${randomUUID()}@example.com`;

const enRequest = (url = "http://localhost/signin", cookie?: string) =>
  new Request(url, {
    headers: { "accept-language": "en", ...(cookie === undefined ? {} : { cookie }) },
  });

/** name=value pairs of every Set-Cookie on the headers, browser-style. */
function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Values every `mw-cand.session_token` Set-Cookie carries (empty = cleared). */
function sessionTokenValues(headers: Headers): string[] {
  return headers
    .getSetCookie()
    .filter((line) => line.startsWith("mw-cand.session_token="))
    .map((line) => (line.split(";")[0] ?? "").slice("mw-cand.session_token=".length));
}

/** Password candidate, email pre-verified (the SMTP-on world's fixture). */
async function verifiedPasswordCandidate() {
  const email = uniqueEmail();
  const password = "correct horse battery";
  const signedUp = await signUpCandidate(enRequest(), { email, password });
  expect(signedUp.ok).toBe(true);
  await t.db
    .update(candidateAuthUsers)
    .set({ emailVerified: true })
    .where(eq(candidateAuthUsers.email, email));
  const signedIn = await signInCandidate(enRequest(), { email, password });
  if (!signedIn.ok) throw new Error(`fixture sign-in refused: ${signedIn.error}`);
  const personId = await personIdOf(email);
  return { email, password, personId, cookie: cookieOf(signedIn.headers) };
}

async function personIdOf(email: string): Promise<string> {
  const [user] = await t.db
    .select({ personId: candidateAuthUsers.personId })
    .from(candidateAuthUsers)
    .where(eq(candidateAuthUsers.email, email));
  if (user === undefined) throw new Error("fixture auth user missing");
  return user.personId;
}

/** Write a verified number straight onto the person (the D-008 shape). */
async function givePhone(personId: string, phone = "+819012345678") {
  await t.db.update(persons).set({ phone, phoneContactUse: true }).where(eq(persons.id, personId));
}

/** Enroll SMS 2FA on a live session; returns the codes + rotated cookie. */
async function enrollSms(cookie: string, personId: string, password?: string) {
  await givePhone(personId);
  const started = await startCandidateSmsTwoFactor(enRequest("http://localhost/profile", cookie), {
    password,
    personId,
  });
  if (!started.ok || started.stage !== "code") throw new Error("enroll start refused");
  await forceCandidateSmsOtp(t.db);
  const activated = await activateCandidateSmsTwoFactor(
    enRequest("http://localhost/profile", cookie),
    { code: TEST_SMS_OTP_CODE, personId },
  );
  if (!activated.ok) throw new Error(`activation refused: ${activated.error}`);
  return { backupCodes: activated.backupCodes, cookie: cookieOf(activated.headers) };
}

/** Arm the sign-in challenge's code and force it to the known value. */
async function armChallenge(pendingCookie: string): Promise<void> {
  const sent = await sendCandidateSmsChallengeCode(
    enRequest("http://localhost/signin", pendingCookie),
    { onlyIfAbsent: true },
  );
  if (!sent.ok) throw new Error(`challenge send refused: ${sent.error}`);
  await forceCandidateSmsOtp(t.db);
}

/** Send a magic link through the production wrapper (the /signin action's
 * URL wiring: first-time addresses land on /welcome); return the mailed URL. */
async function magicLinkOf(email: string, returnTo?: string): Promise<URL> {
  const sent = await sendCandidateMagicLink(enRequest(), {
    email,
    callbackURL: returnTo ?? CANDIDATE_HOME_HREF,
    newUserCallbackURL: "/welcome",
  });
  expect(sent).toEqual({ ok: true });
  const calls = transport.sendMail.mock.calls;
  const lastMailText = calls[calls.length - 1]?.[0]?.text ?? "";
  const url = String(lastMailText).match(/https?:\/\/\S+/)?.[0];
  if (url === undefined) throw new Error("no link found in the last captured mail");
  return new URL(url);
}

/** GET the verify link like a mail client; return the redirect response. */
async function verifyOf(link: string): Promise<Response> {
  const landed = await getCandidateAuth().handler(new Request(link, { redirect: "manual" }));
  expect([302, 307]).toContain(landed.status);
  return landed;
}

describe("SMS verification on the password path (AC3)", () => {
  it("returns twoFactorPending without a session row or cookie until the SMS code succeeds after enabling 2FA", async () => {
    const { email, password, personId, cookie } = await verifiedPasswordCandidate();
    const { calls } = await observeAuth();
    await enrollSms(cookie, personId, password);
    const [user] = await t.db
      .select()
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.email, email));
    expect(user?.twoFactorEnabled).toBe(true);
    // Drop the enrollment session so the pending-state assertions below
    // count from zero rows.
    await t.db.delete(candidateAuthSessions);

    const pending = await signInCandidate(enRequest(), { email, password });
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;
    expect(pending.twoFactorPending).toBe(true);
    // The staff-proven invariant: NO session row, NO usable session cookie.
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(0);
    for (const value of sessionTokenValues(pending.headers)) expect(value).toBe("");
    expect(
      await getCandidateSession(enRequest("http://localhost/profile", cookieOf(pending.headers))),
    ).toBeNull();
    // The signed pending cookie is what rides instead.
    const pendingCookie = cookieOf(pending.headers);
    expect(pendingCookie).toContain("mw-cand.two_factor=");
    await armChallenge(pendingCookie);

    // A wrong code refuses on the fixed catalog copy and issues nothing.
    const wrong = await verifyCandidateSmsChallenge(
      enRequest("http://localhost/signin", pendingCookie),
      { code: "000000" },
    );
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.error).toBe("The verification code is incorrect.");
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(0);
    // The plugin's account-lockout budget counts the failure (defaults on).
    const [factor] = await t.db.select().from(candidateAuthTwoFactors);
    expect(factor?.failedVerificationCount).toBe(1);

    expect(calls).toEqual([]);
    // The correct code completes the dance: session row + resolving cookie.
    const completed = await verifyCandidateSmsChallenge(
      enRequest("http://localhost/signin", pendingCookie),
      { code: TEST_SMS_OTP_CODE },
    );
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(1);
    const session = await getCandidateSession(
      enRequest("http://localhost/profile", cookieOf(completed.headers)),
    );
    expect(session?.email).toBe(email);
    expect(calls.map((c) => c.event)).toEqual(["login"]);
    // A success resets the consecutive-failure budget.
    const [resetFactor] = await t.db.select().from(candidateAuthTwoFactors);
    expect(resetFactor?.failedVerificationCount).toBe(0);
  });

  it("creates a session immediately without 2FA (twoFactorPending=false)", async () => {
    const { email, password } = await verifiedPasswordCandidate();
    const signedIn = await signInCandidate(enRequest(), { email, password });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    expect(signedIn.twoFactorPending).toBe(false);
    expect(
      await getCandidateSession(enRequest("http://localhost/profile", cookieOf(signedIn.headers))),
    ).not.toBeNull();
  });
});

describe("enrollment and removal (server side of AC8)", () => {
  it("requires the current password after 15 minutes, always rejects incorrect passwords and sends a code to the registered number on success", async () => {
    const { password, personId, cookie } = await verifiedPasswordCandidate();
    await givePhone(personId);
    // The session was verified by the sign-in a moment ago; make that an hour.
    await t.db
      .update(candidateAuthSessions)
      .set({ lastVerifiedAt: new Date(Date.now() - 60 * 60 * 1000) });
    const missing = await startCandidateSmsTwoFactor(
      enRequest("http://localhost/profile", cookie),
      { personId },
    );
    expect(missing.ok).toBe(false);
    const wrong = await startCandidateSmsTwoFactor(enRequest("http://localhost/profile", cookie), {
      password: "not the password 1",
      personId,
    });
    expect(wrong.ok).toBe(false);
    expect(
      await t.db
        .select()
        .from(candidateAuthUsers)
        .then(([u]) => u?.twoFactorEnabled),
    ).toBe(false);

    const started = await startCandidateSmsTwoFactor(
      enRequest("http://localhost/profile", cookie),
      {
        password,
        personId,
      },
    );
    expect(started.ok).toBe(true);
    if (!started.ok || started.stage !== "code") throw new Error("expected code stage");
    // D-018: the liveness code goes to the REGISTERED number.
    expect(started.phone).toBe("+819012345678");
    // Starting alone does not flip the flag — activation does. And the
    // TOTP material better-auth mints stays UNDISCLOSED (no totpUri leaves).
    const [user] = await t.db.select().from(candidateAuthUsers);
    expect(user?.twoFactorEnabled).toBe(false);
    expect("totpUri" in started).toBe(false);

    // The accepted password made the session recent: starting again within
    // fifteen minutes asks for nothing.
    const again = await startCandidateSmsTwoFactor(enRequest("http://localhost/profile", cookie), {
      personId,
    });
    expect(again.ok).toBe(true);
  });

  it("rotates the session and returns backup codes once on activation, then rotates and removes enrollment on password-confirmed deactivation", async () => {
    const { password, personId, cookie } = await verifiedPasswordCandidate();
    const enrolled = await enrollSms(cookie, personId, password);
    expect(enrolled.backupCodes).toHaveLength(10);
    // Rotation: the enrollment-time cookie is dead, the returned one lives.
    expect(await getCandidateSession(enRequest("http://localhost/profile", cookie))).toBeNull();
    expect(
      await getCandidateSession(enRequest("http://localhost/profile", enrolled.cookie)),
    ).not.toBeNull();

    const refused = await disableCandidateTwoFactor(
      enRequest("http://localhost/profile", enrolled.cookie),
      { password: "not the password 1" },
    );
    expect(refused.ok).toBe(false);
    expect(await isCandidateTwoFactorEnabled(personId)).toBe(true);

    const disabled = await disableCandidateTwoFactor(
      enRequest("http://localhost/profile", enrolled.cookie),
      { password },
    );
    expect(disabled.ok).toBe(true);
    if (!disabled.ok) return;
    const [user] = await t.db.select().from(candidateAuthUsers);
    expect(user?.twoFactorEnabled).toBe(false);
    expect(await t.db.select().from(candidateAuthTwoFactors)).toHaveLength(0);
    // Disable rotates too: old cookie dead, returned cookie alive.
    expect(
      await getCandidateSession(enRequest("http://localhost/profile", enrolled.cookie)),
    ).toBeNull();
    expect(
      await getCandidateSession(enRequest("http://localhost/profile", cookieOf(disabled.headers))),
    ).not.toBeNull();
  });

  it("allows magic link accounts to enable and disable 2FA without a password (allowPasswordless)", async () => {
    const email = uniqueEmail();
    const landed = await verifyOf((await magicLinkOf(email)).toString());
    const cookie = cookieOf(landed.headers);
    expect(cookie).toContain("mw-cand.session_token=");

    const enrolled = await enrollSms(cookie, await personIdOf(email)); // no password passed
    expect(enrolled.backupCodes).toHaveLength(10);
    const [user] = await t.db.select().from(candidateAuthUsers);
    expect(user?.twoFactorEnabled).toBe(true);

    const disabled = await disableCandidateTwoFactor(
      enRequest("http://localhost/profile", enrolled.cookie),
      {},
    );
    expect(disabled.ok).toBe(true);
    const [after] = await t.db.select().from(candidateAuthUsers);
    expect(after?.twoFactorEnabled).toBe(false);
  });
});

describe("continuing after a magic link (AC4)", () => {
  it("redirects verified 2FA accounts to the /signin challenge without a full session until SMS verification succeeds", async () => {
    const email = uniqueEmail();
    const { calls } = await observeAuth();
    // Passwordless enrollment through the magic-link first factor.
    const firstLanding = await verifyOf((await magicLinkOf(email)).toString());
    await enrollSms(cookieOf(firstLanding.headers), await personIdOf(email));
    await t.db.delete(candidateAuthSessions);

    const landed = await verifyOf((await magicLinkOf(email, "/decisions?tab=log")).toString());
    const location = new URL(landed.headers.get("location") ?? "", "http://localhost");
    // The continuation stage rewrote the landing onto the challenge step,
    // carrying the original destination.
    expect(location.pathname).toBe("/signin");
    expect(location.searchParams.get("returnTo")).toBe("/decisions?tab=log");
    // Mailbox possession did NOT mint a session: no row, no usable cookie.
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(0);
    for (const value of sessionTokenValues(landed.headers)) expect(value).toBe("");
    expect(
      await getCandidateSession(enRequest("http://localhost/profile", cookieOf(landed.headers))),
    ).toBeNull();
    const pendingCookie = cookieOf(landed.headers);
    expect(pendingCookie).toContain("mw-cand.two_factor=");

    expect(calls.map((c) => c.event)).toEqual(["candidate_created"]);
    expect(sessionIn(calls[0])).toBe(sessionOf(firstLanding.headers, "candidate"));
    // The pending state completes on the SAME verify machinery as password.
    await armChallenge(pendingCookie);
    const completed = await verifyCandidateSmsChallenge(
      enRequest("http://localhost/signin", pendingCookie),
      { code: TEST_SMS_OTP_CODE },
    );
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(1);
    const session = await getCandidateSession(
      enRequest("http://localhost/profile", cookieOf(completed.headers)),
    );
    expect(session?.email).toBe(email);
    expect(calls.map((c) => c.event)).toEqual(["candidate_created", "login"]);
    // The login names the session the second factor set, never the challenge.
    const challenge = pendingCookie
      .split("; ")
      .find((pair) => pair.startsWith("mw-cand.two_factor="));
    expect(sessionIn(calls[1])).toBe(sessionOf(completed.headers, "candidate"));
    expect(sessionIn(calls[1])).not.toBe(
      createHash("sha256").update(String(challenge)).digest("hex"),
    );
  });

  it("starts a session immediately after verification when 2FA is off", async () => {
    const email = uniqueEmail();
    const landed = await verifyOf((await magicLinkOf(email, "/decisions?tab=log")).toString());
    const location = new URL(landed.headers.get("location") ?? "", "http://localhost");
    // First-time address: the explicit new-account landing, untouched.
    expect(location.pathname).toBe("/welcome");
    expect(cookieOf(landed.headers)).toContain("mw-cand.session_token=");
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(1);
  });

  it("returns the same response on send regardless of 2FA status", async () => {
    // 2FA-off account.
    const plainEmail = uniqueEmail();
    await verifyOf((await magicLinkOf(plainEmail)).toString());
    // 2FA-on account.
    const guardedEmail = uniqueEmail();
    const landing = await verifyOf((await magicLinkOf(guardedEmail)).toString());
    await enrollSms(cookieOf(landing.headers), await personIdOf(guardedEmail));

    const plainSend = await sendCandidateMagicLink(enRequest(), { email: plainEmail });
    const guardedSend = await sendCandidateMagicLink(enRequest(), { email: guardedEmail });
    // Byte-identical wrapper results — account state never shapes the send.
    expect(guardedSend).toEqual(plainSend);
    expect(plainSend).toEqual({ ok: true });
  });
});

describe("uniform verification failures prevent enumeration (AC9 server)", () => {
  it("returns the same 401 message for SMS verification without a pending cookie", async () => {
    const bare = await verifyCandidateSmsChallenge(enRequest(), { code: "123456" });
    expect(bare).toEqual({ ok: false, status: 401, error: "The verification code is incorrect." });
  });

  it("returns the same generic 400 for backup codes with a missing cookie, an invalid code or a used code", async () => {
    const { email, password, personId, cookie } = await verifiedPasswordCandidate();
    const { backupCodes } = await enrollSms(cookie, personId, password);
    await t.db.delete(candidateAuthSessions);

    const { calls } = await observeAuth();
    // No pending cookie at all.
    const noCookie = await verifyCandidateBackupCode(enRequest(), { code: backupCodes[0] ?? "" });
    // Wrong code with a live pending state.
    const pending = await signInCandidate(enRequest(), { email, password });
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;
    const pendingCookie = cookieOf(pending.headers);
    const wrongCode = await verifyCandidateBackupCode(
      enRequest("http://localhost/signin", pendingCookie),
      { code: "not-a-backup-code" },
    );
    // A consumed code, reused on a fresh pending state.
    const consumed = await verifyCandidateBackupCode(
      enRequest("http://localhost/signin", pendingCookie),
      { code: backupCodes[0] ?? "" },
    );
    expect(consumed.ok).toBe(true);
    const pendingAgain = await signInCandidate(enRequest(), { email, password });
    expect(pendingAgain.ok).toBe(true);
    if (!pendingAgain.ok) return;
    const reused = await verifyCandidateBackupCode(
      enRequest("http://localhost/signin", cookieOf(pendingAgain.headers)),
      { code: backupCodes[0] ?? "" },
    );

    expect(calls.map((c) => c.event)).toEqual(["login"]);
    const expected = {
      ok: false,
      status: 400,
      error: "This backup code cannot be used. Try another unused code.",
    };
    expect(noCookie).toEqual(expected);
    expect(wrongCode).toEqual(expected);
    expect(reused).toEqual(expected);
  });
});

describe("TOTP enforcement", () => {
  it("blocks the remaining candidate verify-totp endpoint with TOTP_NOT_CONFIGURED", async () => {
    const { email, password, personId, cookie } = await verifiedPasswordCandidate();
    await enrollSms(cookie, personId, password);
    await t.db.delete(candidateAuthSessions);
    const pending = await signInCandidate(enRequest(), { email, password });
    if (!pending.ok) throw new Error("fixture sign-in refused");
    const pendingCookie = cookieOf(pending.headers);
    // Over HTTP the endpoint is closed: 404.
    const response = await getCandidateAuth().handler(
      new Request("http://localhost/api/auth/two-factor/verify-totp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: pendingCookie,
          origin: "http://localhost",
        },
        body: JSON.stringify({ code: "123456" }),
      }),
    );
    expect([response.status, await response.text()]).toEqual([404, "Not Found"]);
    // Called as a function it is as dead as before: TOTP is not configured.
    const api = getCandidateAuth().api as unknown as {
      verifyTOTP: (input: { body: { code: string }; headers: Headers }) => Promise<unknown>;
    };
    await expect(
      api.verifyTOTP({
        body: { code: "123456" },
        headers: new Headers({ cookie: pendingCookie, origin: "http://localhost" }),
      }),
    ).rejects.toMatchObject({ statusCode: 400, body: { code: "TOTP_NOT_CONFIGURED" } });
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(0);
  });
});
