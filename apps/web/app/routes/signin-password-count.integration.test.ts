import { randomUUID } from "node:crypto";
import {
  candidateAuthSessions,
  candidateAuthUsers,
  closeDb,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activateCandidateSmsTwoFactor,
  completeCandidatePasswordReset,
  signUpCandidate,
  startCandidateSmsTwoFactor,
} from "../auth/candidate-actions.server";
import { getCandidateAuth } from "../auth/candidate.server";
import { CANDIDATE_SMS_OTP_MAX_ATTEMPTS } from "../auth/candidate-two-factor-sms.server";
import { RESET_PASSWORD_IDENTIFIER_PREFIX } from "../auth/password-ban.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { forceCandidateSmsOtp, TEST_SMS_OTP_CODE } from "../testing/sms-two-factor";
import { action, loader } from "./signin";

/**
 * The password form of `/signin` in production mode, through the real auth
 * library: the router counts a typed password by address, three in ten
 * seconds, in one count with the endpoint `/api/auth/sign-in/email`. Each
 * case uses addresses of its own, because the count lives in the process.
 */

const RATE_LIMITED_MESSAGE = "Too many requests. Please wait a moment and try again.";
const WRONG_PASSWORD_MESSAGE = "Incorrect email address or password.";
const PASSWORD = "correct horse battery";
const ENV_KEYS = [
  "DATABASE_URL",
  "NODE_ENV",
  "MW_AUTH_SECRET_CANDIDATE",
  "MW_SMTP_URL",
  "MW_SMS_PROVIDER",
  "MW_SMS_DAILY_LIMIT_PER_PERSON",
  "BETTER_AUTH_URL",
] as const;

let t: TestDb;
const previousEnv = new Map<string, string | undefined>();

beforeAll(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  t = await createTestDb();
  process.env.DATABASE_URL = t.url;
  process.env.NODE_ENV = "production";
  process.env.MW_AUTH_SECRET_CANDIDATE = "mw-test-candidate-auth-secret-at-least-32";
  // The SMS second factor's tap: the log driver (nothing leaves the machine).
  process.env.MW_SMS_PROVIDER = "log";
  process.env.MW_SMS_DAILY_LIMIT_PER_PERSON = "1000";
  delete process.env.MW_SMTP_URL;
  delete process.env.BETTER_AUTH_URL;
  await closeDb();
});

afterAll(async () => {
  await closeDb();
  for (const key of ENV_KEYS) {
    const value = previousEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await t.drop();
});

beforeEach(async () => {
  // The count's window is ten seconds of the clock. Hold the clock where it
  // is, so that a slow machine cannot let a window pass between two attempts.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  await truncateAll(t.db);
  await t.db.insert(organizations).values({ name: "Receiving Organization" });
});

afterEach(() => {
  vi.useRealTimers();
});

type ActionResult = {
  init?: { status?: number; headers?: HeadersInit } | null;
  data?: Record<string, unknown>;
};

const PUBLIC_HOST = "jobs.example.test";

/** The headers a browser's form send has behind the proxy, from `ip`. */
function pageHeaders(ip: string, cookie?: string): Headers {
  const headers = new Headers({
    "accept-language": "en",
    host: "internal.example.test",
    origin: `https://${PUBLIC_HOST}`,
    "x-forwarded-for": ip,
    "x-forwarded-host": PUBLIC_HOST,
    "x-forwarded-proto": "https",
  });
  if (cookie !== undefined) headers.set("cookie", cookie);
  return headers;
}

async function runAction(
  fields: Record<string, string>,
  ip: string,
  cookie?: string,
): Promise<ActionResult | Response> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://internal.example.test/signin", {
    method: "POST",
    body: form,
    headers: pageHeaders(ip, cookie),
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result as ActionResult | Response;
}

const signIn = (email: string, password: string, ip: string) =>
  runAction({ intent: "signin", email, password }, ip);

/** A password attempt sent to the endpoint itself, as a script would. */
async function postToEndpoint(email: string, password: string, ip: string): Promise<number> {
  const response = await getCandidateAuth().handler(
    new Request("http://internal.example.test/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "internal.example.test",
        origin: `https://${PUBLIC_HOST}`,
        "x-forwarded-for": ip,
        "x-forwarded-host": PUBLIC_HOST,
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ email, password }),
    }),
  );
  return response.status;
}

function answerOf(result: ActionResult | Response) {
  if (result instanceof Response) throw new Error(`unexpected redirect ${result.status}`);
  return { status: result.init?.status ?? 200, data: result.data };
}

function expectWrongPassword(result: ActionResult | Response): void {
  expect(answerOf(result)).toEqual({
    status: 401,
    data: { error: WRONG_PASSWORD_MESSAGE, intent: "signin" },
  });
}

function expectRefusedByCount(result: ActionResult | Response): void {
  expect(answerOf(result)).toEqual({
    status: 429,
    data: { error: RATE_LIMITED_MESSAGE, intent: "signin" },
  });
}

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

// The router counts a sign-up by address too, so each fixture signs its
// account up from an address of its own.
let fixtureAddresses = 0;

/** A candidate with a password (no SMTP: the sign-up needs no mailed link). */
async function candidate(): Promise<{ email: string }> {
  const email = `count-${randomUUID()}@example.com`;
  fixtureAddresses += 1;
  const signedUp = await signUpCandidate(
    new Request("http://localhost/signin", {
      headers: { "accept-language": "en", "x-forwarded-for": `198.18.0.${fixtureAddresses}` },
    }),
    { email, password: PASSWORD },
  );
  if (!signedUp.ok) throw new Error("sign-up failed");
  await t.db.delete(candidateAuthSessions);
  return { email };
}

describe("/signin password form: attempts counted by address", () => {
  it("answers 401 for three wrong passwords from one address and 429 with the sign-in link's sentence for the fourth, while another address is still answered 401", async () => {
    const { email } = await candidate();
    const ip = "198.51.100.40";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expectWrongPassword(await signIn(email, "wrong password", ip));
    }
    expectRefusedByCount(await signIn(email, "wrong password", ip));
    // The right password is refused too: the count answers before any account is read.
    expectRefusedByCount(await signIn(email, PASSWORD, ip));
    expectWrongPassword(await signIn(email, "wrong password", "198.51.100.41"));
  });

  it("counts the page and the endpoint together: after three attempts divided between them the next is refused on both", async () => {
    const { email } = await candidate();
    const ip = "198.51.100.42";
    expectWrongPassword(await signIn(email, "wrong password", ip));
    expect(await postToEndpoint(email, "wrong password", ip)).toBe(401);
    expectWrongPassword(await signIn(email, "wrong password", ip));
    expect(await postToEndpoint(email, "wrong password", ip)).toBe(429);
    expectRefusedByCount(await signIn(email, "wrong password", ip));
  });

  it("answers the same for a mail address with an account and for one without, before and after the count is used up", async () => {
    const { email: registered } = await candidate();
    const unregistered = `nobody-${randomUUID()}@example.com`;
    const exercise = async (email: string, ip: string) => {
      const answers: unknown[] = [];
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        answers.push(answerOf(await signIn(email, "wrong password", ip)));
      }
      return answers;
    };
    const withAccount = await exercise(registered, "198.51.100.43");
    const withoutAccount = await exercise(unregistered, "198.51.100.44");
    expect(withAccount).toEqual(withoutAccount);
    expect(withAccount.at(-1)).toEqual({
      status: 429,
      data: { error: RATE_LIMITED_MESSAGE, intent: "signin" },
    });
  });

  it("signs in with the right password: a redirect that carries the session cookie", async () => {
    const { email } = await candidate();
    const result = await signIn(email, PASSWORD, "198.51.100.45");
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
    expect(cookieOf(response.headers)).toContain("session_token=");
    expect(
      await t.db.select({ id: candidateAuthSessions.id }).from(candidateAuthSessions),
    ).toHaveLength(1);
  });
});

describe("the sign-in the product makes after a password reset", () => {
  it("succeeds from an address whose count is used up", async () => {
    const { email } = await candidate();
    const ip = "198.51.100.46";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expectWrongPassword(await signIn(email, "wrong password", ip));
    }
    expectRefusedByCount(await signIn(email, PASSWORD, ip));

    // The row a mailed reset link stands for, written as the library writes it.
    const [user] = await t.db
      .select({ id: candidateAuthUsers.id })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.email, email));
    if (user === undefined) throw new Error("user missing");
    const token = randomUUID();
    const ctx = await getCandidateAuth().$context;
    await ctx.internalAdapter.createVerificationValue({
      identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}${token}`,
      value: user.id,
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    const completed = await completeCandidatePasswordReset(
      new Request("http://internal.example.test/reset-password", {
        method: "POST",
        headers: pageHeaders(ip),
      }),
      { newPassword: "a new long password", token },
    );
    expect(completed).toMatchObject({ ok: true, signedIn: true, twoFactorPending: false });
    expect(
      await t.db.select({ id: candidateAuthSessions.id }).from(candidateAuthSessions),
    ).toHaveLength(1);
    // The same address is still refused on the page.
    expectRefusedByCount(await signIn(email, "a new long password", ip));
  });
});

describe("the second step of a candidate sign-in limits its own attempts", () => {
  it("refuses the right SMS code after the product's number of wrong ones on one challenge", async () => {
    const { email } = await candidate();
    // Enrol the SMS second factor with the session the sign-up made.
    const [person] = await t.db.select({ id: persons.id }).from(persons);
    if (person === undefined) throw new Error("person missing");
    await t.db
      .update(persons)
      .set({ phone: "+819012345678", phoneContactUse: true })
      .where(eq(persons.id, person.id));
    const fresh = await signIn(email, PASSWORD, "198.51.100.47");
    if (!(fresh instanceof Response)) throw new Error("sign-in before the enrolment failed");
    const enrolCookie = cookieOf(fresh.headers);
    const sessionRequest = () =>
      new Request("http://localhost/profile", { headers: { cookie: enrolCookie } });
    const started = await startCandidateSmsTwoFactor(sessionRequest(), {
      password: PASSWORD,
      personId: person.id,
    });
    if (!started.ok) throw new Error("enroll start failed");
    await forceCandidateSmsOtp(t.db);
    const activated = await activateCandidateSmsTwoFactor(sessionRequest(), {
      code: TEST_SMS_OTP_CODE,
      personId: person.id,
    });
    if (!activated.ok) throw new Error("activation failed");
    await t.db.delete(candidateAuthSessions);

    const ip = "198.51.100.48";
    const pendingResult = (await signIn(email, PASSWORD, ip)) as ActionResult;
    expect(answerOf(pendingResult).data).toEqual({ step: "challenge" });
    const pendingCookie = cookieOf(new Headers(pendingResult.init?.headers));
    expect(pendingCookie).not.toBe("");

    // Land on the page with the pending cookie (the arrival send), then make the live code known.
    const request = new Request("http://internal.example.test/signin", {
      headers: pageHeaders(ip, pendingCookie),
    });
    const context = new RouterContextProvider();
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      await loader({ request, context, params: {} } as unknown as Parameters<typeof loader>[0]);
      return new Response(null);
    });
    await forceCandidateSmsOtp(t.db);

    for (let attempt = 1; attempt <= CANDIDATE_SMS_OTP_MAX_ATTEMPTS; attempt += 1) {
      const wrong = await runAction({ intent: "sms-code", code: "000000" }, ip, pendingCookie);
      expect(wrong).not.toBeInstanceOf(Response);
    }
    const right = await runAction(
      { intent: "sms-code", code: TEST_SMS_OTP_CODE },
      ip,
      pendingCookie,
    );
    expect(right).not.toBeInstanceOf(Response);
    expect(answerOf(right).status).toBeGreaterThanOrEqual(400);
    expect(
      await t.db.select({ id: candidateAuthSessions.id }).from(candidateAuthSessions),
    ).toHaveLength(0);
  });
});
