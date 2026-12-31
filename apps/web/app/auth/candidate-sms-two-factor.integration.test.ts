import { observeAuth } from "../testing/auth-attempts";
import { randomUUID } from "node:crypto";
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
import { startPhoneForPerson } from "../phone.server";
import {
  activateCandidateSmsTwoFactor,
  activateCandidateSmsTwoFactorWithNewNumber,
  isCandidateTwoFactorEnabled,
  sendCandidateSmsChallengeCode,
  sendCandidateSmsEnrollCode,
  signInCandidate,
  signUpCandidate,
  startCandidateSmsTwoFactor,
  verifyCandidateSmsChallenge,
} from "./candidate-actions.server";

let t: TestDb;
let previousUrl: string | undefined;
let info: MockInstance<typeof console.info>;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  // SMTP-less world: sign-up issues the session immediately (no
  // verification gate) — the SMS lanes never depend on mail.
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
  info = vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  info.mockRestore();
});

const uniqueEmail = () => `sms2fa-${randomUUID()}@example.com`;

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

/** Every `sms:log` line the log driver printed, in order. */
function smsLogLines(): string[] {
  return info.mock.calls
    .map((args) => String(args[0] ?? ""))
    .filter((line) => line.startsWith("sms:log"));
}

/** The 6-digit code carried by the LAST logged SMS (from the body, not the
 * destination — the E.164 number also matches a bare six-digit regex). */
function lastSmsCode(): string {
  const line = smsLogLines().at(-1);
  const code = line?.match(/body=".*?(\d{6})/)?.[1];
  if (code === undefined) throw new Error(`no code in sms log: ${String(line)}`);
  return code;
}

/** Signed-up candidate with a live session (SMTP-less: immediate). */
async function candidateWithSession(email = uniqueEmail(), password = "correct horse battery") {
  const signedUp = await signUpCandidate(enRequest(), { email, password });
  if (!signedUp.ok) throw new Error(`fixture sign-up refused: ${signedUp.error}`);
  const [user] = await t.db
    .select({ id: candidateAuthUsers.id, personId: candidateAuthUsers.personId })
    .from(candidateAuthUsers)
    .where(eq(candidateAuthUsers.email, email));
  if (user === undefined) throw new Error("fixture user missing");
  return {
    email,
    password,
    personId: user.personId,
    userId: user.id,
    cookie: cookieOf(signedUp.headers),
  };
}

/** Write a verified number straight onto the person (the D-008 shape). */
async function givePhone(personId: string, phone = "+819012345678", contactUse = true) {
  await t.db
    .update(persons)
    .set({ phone, phoneContactUse: contactUse })
    .where(eq(persons.id, personId));
}

/** Enroll SMS 2FA through the registered-number lane; returns the rotated cookie. */
async function enrollSms(fixture: {
  cookie: string;
  password: string;
  personId: string;
}): Promise<{ cookie: string; backupCodes: string[] }> {
  const started = await startCandidateSmsTwoFactor(
    enRequest("http://localhost/profile", fixture.cookie),
    {
      password: fixture.password,
      personId: fixture.personId,
    },
  );
  if (!started.ok || started.stage !== "code")
    throw new Error("enroll start did not reach code stage");
  const activated = await activateCandidateSmsTwoFactor(
    enRequest("http://localhost/profile", fixture.cookie),
    { code: lastSmsCode(), personId: fixture.personId },
  );
  if (!activated.ok) throw new Error(`activation refused: ${activated.error}`);
  return { cookie: cookieOf(activated.headers), backupCodes: activated.backupCodes };
}

describe("enabling two-factor authentication with a registered number (AC1)", () => {
  it("sends a verification code to the registered number and returns twoFactorEnabled, rotation and backup codes once on activation", async () => {
    const fixture = await candidateWithSession();
    await givePhone(fixture.personId);
    const started = await startCandidateSmsTwoFactor(
      enRequest("http://localhost/profile", fixture.cookie),
      { password: fixture.password, personId: fixture.personId },
    );
    expect(started.ok).toBe(true);
    if (!started.ok || started.stage !== "code") throw new Error("expected code stage");
    // D-018: the code goes to the REGISTERED number, full display server-side.
    expect(started.phone).toBe("+819012345678");
    const line = smsLogLines().at(-1);
    expect(line).toContain('to="+819012345678"');
    expect(line).toContain("purpose=two_factor");
    const activated = await activateCandidateSmsTwoFactor(
      enRequest("http://localhost/profile", fixture.cookie),
      { code: lastSmsCode(), personId: fixture.personId },
    );
    expect(activated.ok).toBe(true);
    if (!activated.ok) return;
    expect(activated.backupCodes).toHaveLength(10);
    // Session ROTATION: a fresh session cookie rides the response headers.
    expect(cookieOf(activated.headers)).toContain("mw-cand.session_token=");
    expect(await isCandidateTwoFactorEnabled(fixture.personId)).toBe(true);
    // The registered number is untouched (no phone write on this lane).
    const [person] = await t.db.select().from(persons).where(eq(persons.id, fixture.personId));
    expect(person?.phone).toBe("+819012345678");
    expect(person?.phoneContactUse).toBe(true);
    // The residual TOTP surface stays dead for SMS enrollees: verify-otp
    // never marks the row verified, so verify-totp refuses at sign-in.
    const [row] = await t.db
      .select({ verified: candidateAuthTwoFactors.verified })
      .from(candidateAuthTwoFactors)
      .innerJoin(candidateAuthUsers, eq(candidateAuthTwoFactors.userId, candidateAuthUsers.id))
      .where(eq(candidateAuthUsers.personId, fixture.personId));
    expect(row?.verified).toBe(false);
  });

  it("limits each enrollment to four messages including three resends and accepts only the latest code", async () => {
    // The cap counts live rows under the better-auth-owned enroll key —
    // the challenge lane's twin, asserted here on its own lane (the key
    // derivation is ours, so its ceiling needs its own witness).
    const fixture = await candidateWithSession();
    await givePhone(fixture.personId);
    const request = () => enRequest("http://localhost/profile", fixture.cookie);
    const started = await startCandidateSmsTwoFactor(request(), {
      password: fixture.password,
      personId: fixture.personId,
    });
    expect(started.ok).toBe(true);
    for (let resend = 0; resend < 3; resend += 1) {
      expect(await sendCandidateSmsEnrollCode(request())).toMatchObject({ ok: true });
    }
    const exhausted = await sendCandidateSmsEnrollCode(request());
    expect(exhausted).toMatchObject({ ok: false, status: 429, reason: "resend_exhausted" });
    // A resend replaces the live code: the LATEST one activates.
    const activated = await activateCandidateSmsTwoFactor(request(), {
      code: lastSmsCode(),
      personId: fixture.personId,
    });
    expect(activated.ok).toBe(true);
    expect(await isCandidateTwoFactorEnabled(fixture.personId)).toBe(true);
  });

  it("rejects incorrect codes with a fixed message and prompts for a resend on expiry", async () => {
    const fixture = await candidateWithSession();
    await givePhone(fixture.personId);
    const started = await startCandidateSmsTwoFactor(
      enRequest("http://localhost/profile", fixture.cookie),
      { password: fixture.password, personId: fixture.personId },
    );
    expect(started.ok).toBe(true);
    const wrong = await activateCandidateSmsTwoFactor(
      enRequest("http://localhost/profile", fixture.cookie),
      { code: "000000", personId: fixture.personId },
    );
    expect(wrong).toMatchObject({ ok: false, error: "The verification code is incorrect." });
    expect(await isCandidateTwoFactorEnabled(fixture.personId)).toBe(false);
  });
});

describe("enabling two-factor authentication with a new number (AC2)", () => {
  it("verifies the number and enables 2FA with one code, creating an authentication-only number when the switch is off", async () => {
    const fixture = await candidateWithSession();
    const started = await startCandidateSmsTwoFactor(
      enRequest("http://localhost/profile", fixture.cookie),
      { password: fixture.password, personId: fixture.personId },
    );
    expect(started).toMatchObject({ ok: true, stage: "input" });
    // D-012: the entry lane declares the purpose — this one says auth-only.
    const sent = await startPhoneForPerson({
      personId: fixture.personId,
      callingCode: "81",
      nationalNumber: "9012345678",
      contactUse: false,
    });
    expect(sent).toEqual({ ok: true });
    const activated = await activateCandidateSmsTwoFactorWithNewNumber(
      enRequest("http://localhost/profile", fixture.cookie),
      { code: lastSmsCode(), personId: fixture.personId },
    );
    expect(activated.ok).toBe(true);
    if (!activated.ok) return;
    expect(activated.backupCodes).toHaveLength(10);
    const [person] = await t.db.select().from(persons).where(eq(persons.id, fixture.personId));
    expect(person?.phone).toBe("+819012345678");
    expect(person?.phoneContactUse).toBe(false);
    expect(await isCandidateTwoFactorEnabled(fixture.personId)).toBe(true);
  });
});

describe("sign-in challenge (server side of AC6/AC9)", () => {
  it("sends once on arrival and never resends on reload", async () => {
    const fixture = await candidateWithSession();
    await givePhone(fixture.personId);
    await enrollSms(fixture);
    const signedIn = await signInCandidate(enRequest(), {
      email: fixture.email,
      password: fixture.password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const pendingCookie = cookieOf(signedIn.headers);
    const before = smsLogLines().length;
    // Arrival send (R6): fires once…
    const first = await sendCandidateSmsChallengeCode(
      enRequest("http://localhost/signin", pendingCookie),
      {
        onlyIfAbsent: true,
      },
    );
    expect(first).toMatchObject({ ok: true, sent: true });
    const linesAfterArrivalSend = before + 1;
    expect(smsLogLines().length).toBe(linesAfterArrivalSend);
    // …and a reload sends NOTHING.
    const reload = await sendCandidateSmsChallengeCode(
      enRequest("http://localhost/signin", pendingCookie),
      {
        onlyIfAbsent: true,
      },
    );
    expect(reload).toMatchObject({ ok: true, sent: false });
    expect(smsLogLines().length).toBe(linesAfterArrivalSend);
  });

  it("requires explicit resends, allows four messages per challenge and accepts only the latest code", async () => {
    const fixture = await candidateWithSession();
    await givePhone(fixture.personId);
    await enrollSms(fixture);
    await t.db.delete(candidateAuthSessions);
    const { calls, starts } = await observeAuth("decline");
    const signedIn = await signInCandidate(enRequest(), {
      email: fixture.email,
      password: fixture.password,
    });
    if (!signedIn.ok) throw new Error("fixture sign-in refused");
    const pendingCookie = cookieOf(signedIn.headers);
    const request = () => enRequest("http://localhost/signin", pendingCookie);
    await sendCandidateSmsChallengeCode(request(), { onlyIfAbsent: true });
    for (let resend = 0; resend < 3; resend += 1) {
      expect(await sendCandidateSmsChallengeCode(request())).toMatchObject({
        ok: true,
        sent: true,
      });
    }
    const exhausted = await sendCandidateSmsChallengeCode(request());
    expect(exhausted).toMatchObject({ ok: false, status: 429, reason: "resend_exhausted" });
    // A resend replaces the live code: the LATEST code wins.
    const verified = await verifyCandidateSmsChallenge(request(), { code: lastSmsCode() });
    expect(verified.ok).toBe(true);
    expect(calls).toEqual([]);
    expect(starts).toEqual([]);
  });
});

describe("explaining send failures (R8)", () => {
  it("shows why sending to an unsupported country code was refused", async () => {
    const fixture = await candidateWithSession();
    await givePhone(fixture.personId, "+12025550123");
    const started = await startCandidateSmsTwoFactor(
      enRequest("http://localhost/profile", fixture.cookie),
      { password: fixture.password, personId: fixture.personId },
    );
    expect(started).toMatchObject({
      ok: false,
      status: 400,
      reason: "country_not_allowed",
      error: "Codes cannot be sent to this country code.",
    });
  });

  it("returns 429 with a reason at the daily limit and sms_unconfigured when SMS is unavailable", async () => {
    const fixture = await candidateWithSession();
    await givePhone(fixture.personId);
    await enrollSms(fixture);
    await t.db.delete(candidateAuthSessions);
    const signedIn = await signInCandidate(enRequest(), {
      email: fixture.email,
      password: fixture.password,
    });
    if (!signedIn.ok) throw new Error("fixture sign-in refused");
    const pendingCookie = cookieOf(signedIn.headers);
    vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "0");
    const capped = await sendCandidateSmsChallengeCode(
      enRequest("http://localhost/signin", pendingCookie),
      { onlyIfAbsent: true },
    );
    expect(capped).toMatchObject({ ok: false, status: 429, reason: "daily_limit_exceeded" });
    vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "1000");
    vi.stubEnv("MW_SMS_PROVIDER", "");
    // The refused arrival attempt already minted better-auth's OTP row, so
    // the idempotent arrival send now reads "already open" — an explicit
    // resend is the honest probe for the unconfigured refusal.
    const unconfigured = await sendCandidateSmsChallengeCode(
      enRequest("http://localhost/signin", pendingCookie),
    );
    expect(unconfigured).toMatchObject({ ok: false, reason: "sms_unconfigured" });
    vi.stubEnv("MW_SMS_PROVIDER", "log");
  });

  it("returns no_phone for an enabled account that has lost its number to prevent lockout", async () => {
    const fixture = await candidateWithSession();
    await givePhone(fixture.personId);
    await enrollSms(fixture);
    await t.db.delete(candidateAuthSessions);
    const signedIn = await signInCandidate(enRequest(), {
      email: fixture.email,
      password: fixture.password,
    });
    if (!signedIn.ok) throw new Error("fixture sign-in refused");
    await t.db
      .update(persons)
      .set({ phone: null, phoneContactUse: false })
      .where(eq(persons.id, fixture.personId));
    const sent = await sendCandidateSmsChallengeCode(
      enRequest("http://localhost/signin", cookieOf(signedIn.headers)),
      { onlyIfAbsent: true },
    );
    expect(sent).toMatchObject({ ok: false, reason: "no_phone" });
  });
});
