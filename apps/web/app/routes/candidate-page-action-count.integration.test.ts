import { randomUUID } from "node:crypto";
import { candidateAuthSessions, candidateAuthUsers, closeDb, organizations } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { getCandidateAuth } from "../auth/candidate.server";
import { RESET_PASSWORD_IDENTIFIER_PREFIX } from "../auth/password-ban.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action as settingsSecurityAction } from "./api-settings-security";
import { action as resetPasswordAction } from "./reset-password";
import { action as signinAction } from "./signin";

/**
 * The candidate pages in production mode, through the real auth library and
 * with mail configured: the router counts sign-up, the request for the
 * verification mail, the request for a password reset, the reset and the
 * password change by address. Sign-up, the reset and the password change
 * are three in ten seconds; the two mail requests are three in sixty. Each
 * case uses addresses of its own, because the count lives in the process.
 */

const transport = vi.hoisted(() => {
  const sendMail = vi.fn(
    async (_mail: { to?: string; text?: string }): Promise<unknown> => ({ messageId: "stub" }),
  );
  return { sendMail, createTransport: vi.fn(() => ({ sendMail })) };
});
vi.mock("nodemailer", () => ({ createTransport: transport.createTransport }));

const RATE_LIMITED_MESSAGE = "Too many requests. Please wait a moment and try again.";
const WRONG_CURRENT_PASSWORD_MESSAGE = "The current password is incorrect.";
const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "a new long password";
const PUBLIC_HOST = "jobs.example.test";
const ENV_KEYS = [
  "DATABASE_URL",
  "NODE_ENV",
  "MW_AUTH_SECRET_CANDIDATE",
  "MW_SMTP_URL",
  "MW_SMTP_FROM",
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
  // Mail is configured, and the transport is the stub above: every mail the
  // product would send is counted and none leaves the machine.
  process.env.MW_SMTP_URL = "smtp://localhost:2525";
  process.env.MW_SMTP_FROM = "matchwire <auth@example.com>";
  // The public origin, which a mailed link is built from.
  process.env.BETTER_AUTH_URL = `https://${PUBLIC_HOST}`;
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
  // The windows are ten and sixty seconds of the clock. Hold the clock where
  // it is, so that a slow machine cannot let a window pass between two requests.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  await truncateAll(t.db);
  await t.db.insert(organizations).values({ name: "Receiving Organization" });
  transport.sendMail.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

type ActionResult = {
  init?: { status?: number; headers?: HeadersInit } | null;
  data?: Record<string, unknown>;
};
type PageAction = (args: never) => Promise<unknown>;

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

async function runPage(
  run: PageAction,
  path: string,
  fields: Record<string, string>,
  ip: string,
  cookie?: string,
): Promise<ActionResult | Response> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`http://internal.example.test${path}`, {
    method: "POST",
    body: form,
    headers: pageHeaders(ip, cookie),
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await run({ request, context, params: {} } as never);
    return new Response(null);
  });
  return result as ActionResult | Response;
}

const signUp = (email: string, ip: string) =>
  runPage(
    signinAction as PageAction,
    "/signin",
    { intent: "signup", email, password: PASSWORD },
    ip,
  );
const signIn = (email: string, password: string, ip: string) =>
  runPage(signinAction as PageAction, "/signin", { intent: "signin", email, password }, ip);
const askVerificationMail = (email: string, ip: string) =>
  runPage(signinAction as PageAction, "/signin", { intent: "resend-verification", email }, ip);
const askReset = (email: string, ip: string) =>
  runPage(resetPasswordAction as PageAction, "/reset-password", { intent: "request", email }, ip);
const reset = (token: string, ip: string) =>
  runPage(
    resetPasswordAction as PageAction,
    "/reset-password",
    { intent: "reset", token, newPassword: NEW_PASSWORD },
    ip,
  );
const changePassword = (currentPassword: string, ip: string, cookie: string) =>
  runPage(
    settingsSecurityAction as PageAction,
    "/api/settings-security",
    { intent: "change-password", currentPassword, newPassword: NEW_PASSWORD },
    ip,
    cookie,
  );

function answerOf(result: ActionResult | Response) {
  if (result instanceof Response) throw new Error(`unexpected redirect ${result.status}`);
  return { status: result.init?.status ?? 200, data: result.data };
}

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

const newEmail = (label: string) => `${label}-${randomUUID()}@example.com`;

// A fixture signs its account up from an address of its own, so that it
// spends nobody else's count.
let fixtureAddresses = 0;
function fixtureAddress(): string {
  fixtureAddresses += 1;
  return `198.18.${Math.floor(fixtureAddresses / 250)}.${(fixtureAddresses % 250) + 1}`;
}

/** A candidate with a password. With mail configured the account waits for its mailed link. */
async function candidate({ verified }: { verified: boolean }): Promise<{ email: string }> {
  const email = newEmail("count");
  const signedUp = await signUpCandidate(
    new Request("http://internal.example.test/signin", { headers: pageHeaders(fixtureAddress()) }),
    { email, password: PASSWORD },
  );
  if (!signedUp.ok) throw new Error("sign-up failed");
  if (verified) {
    await t.db
      .update(candidateAuthUsers)
      .set({ emailVerified: true })
      .where(eq(candidateAuthUsers.email, email));
  }
  transport.sendMail.mockClear();
  return { email };
}

/** The row a mailed reset link stands for, written as the library writes it. */
async function resetToken(email: string): Promise<string> {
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
  return token;
}

const usersWith = (email: string) =>
  t.db
    .select({ id: candidateAuthUsers.id })
    .from(candidateAuthUsers)
    .where(eq(candidateAuthUsers.email, email));

const mailsSent = () => transport.sendMail.mock.calls.length;

function expectRefusedByCount(result: ActionResult | Response, data: Record<string, unknown>) {
  expect(answerOf(result)).toEqual({ status: 429, data: { error: RATE_LIMITED_MESSAGE, ...data } });
}

describe("sign-up on /signin: counted by address", () => {
  const expectAccepted = (result: ActionResult | Response, email: string) =>
    expect(answerOf(result)).toEqual({
      status: 200,
      data: { verificationSent: true, sentTo: email, intent: "signup" },
    });

  it("accepts three sign-ups from one address and answers 429 with the sign-in link's sentence for the fourth, which creates no account and sends no mail, while another address is still accepted", async () => {
    const ip = "203.0.113.10";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const email = newEmail("signup");
      expectAccepted(await signUp(email, ip), email);
      expect(await usersWith(email)).toHaveLength(1);
    }
    expect(mailsSent()).toBe(3);
    const refused = newEmail("signup");
    expectRefusedByCount(await signUp(refused, ip), { intent: "signup" });
    expect(await usersWith(refused)).toHaveLength(0);
    expect(mailsSent()).toBe(3);
    const elsewhere = newEmail("signup");
    expectAccepted(await signUp(elsewhere, "203.0.113.11"), elsewhere);
    expect(mailsSent()).toBe(4);
  });

  it("counts the page and the endpoint together: after three sign-ups divided between them the next is refused on both", async () => {
    const ip = "203.0.113.12";
    const postToEndpoint = async (email: string): Promise<number> => {
      const headers = pageHeaders(ip);
      headers.set("content-type", "application/json");
      const response = await getCandidateAuth().handler(
        new Request("http://internal.example.test/api/auth/sign-up/email", {
          method: "POST",
          headers,
          body: JSON.stringify({ email, password: PASSWORD, name: "" }),
        }),
      );
      return response.status;
    };
    const first = newEmail("signup");
    expectAccepted(await signUp(first, ip), first);
    expect(await postToEndpoint(newEmail("signup"))).toBe(200);
    const third = newEmail("signup");
    expectAccepted(await signUp(third, ip), third);
    const refusedOnEndpoint = newEmail("signup");
    expect(await postToEndpoint(refusedOnEndpoint)).toBe(429);
    const refusedOnPage = newEmail("signup");
    expectRefusedByCount(await signUp(refusedOnPage, ip), { intent: "signup" });
    expect(await usersWith(refusedOnEndpoint)).toHaveLength(0);
    expect(await usersWith(refusedOnPage)).toHaveLength(0);
  });

  it("accepts a sign-up again once ten seconds have passed", async () => {
    const ip = "203.0.113.13";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const email = newEmail("signup");
      expectAccepted(await signUp(email, ip), email);
    }
    expectRefusedByCount(await signUp(newEmail("signup"), ip), { intent: "signup" });
    vi.setSystemTime(Date.now() + 10_001);
    const later = newEmail("signup");
    expectAccepted(await signUp(later, ip), later);
  });
});

describe.each([
  {
    name: "the request for the verification mail on /signin",
    ask: askVerificationMail,
    verified: false,
    sent: (email: string) => ({
      verificationSent: true,
      sentTo: email,
      intent: "resend-verification",
    }),
    // The page keeps what was typed beside its sentence, as on any other refusal.
    refused: (_email: string): Record<string, unknown> => ({ intent: "resend-verification" }),
  },
  {
    name: "the request for a password reset on /reset-password",
    ask: askReset,
    verified: true,
    sent: (email: string) => ({ resetRequestSent: true, sentTo: email }),
    refused: (email: string): Record<string, unknown> => ({ email }),
  },
])("$name: counted by address", ({ ask, verified, sent, refused }) => {
  it("answers three requests from one address as before, with three mails, and the fourth with 429 and no mail — the same for a mail address with an account and for one without — while another address is still answered", async () => {
    const { email } = await candidate({ verified });
    const unknown = newEmail("nobody");
    const ip = "203.0.113.20";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(answerOf(await ask(email, ip))).toEqual({ status: 200, data: sent(email) });
    }
    expect(mailsSent()).toBe(3);
    expectRefusedByCount(await ask(email, ip), refused(email));
    expectRefusedByCount(await ask(unknown, ip), refused(unknown));
    expect(mailsSent()).toBe(3);
    expect(answerOf(await ask(email, "203.0.113.21"))).toEqual({ status: 200, data: sent(email) });
    expect(mailsSent()).toBe(4);
  });

  it("stays refused after ten seconds and answers again once sixty have passed", async () => {
    const { email } = await candidate({ verified });
    const ip = "203.0.113.22";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(answerOf(await ask(email, ip)).status).toBe(200);
    }
    expect(answerOf(await ask(email, ip)).status).toBe(429);
    vi.setSystemTime(Date.now() + 10_001);
    expect(answerOf(await ask(email, ip)).status).toBe(429);
    vi.setSystemTime(Date.now() + 50_000);
    expect(answerOf(await ask(email, ip))).toEqual({ status: 200, data: sent(email) });
    expect(mailsSent()).toBe(4);
  });
});

describe("the reset on /reset-password: counted by address", () => {
  it("answers three wrong tokens from one address as before and the fourth request with 429 although its token is right; the page keeps its password form and the same token still resets the password from another address", async () => {
    const { email } = await candidate({ verified: true });
    const token = await resetToken(email);
    const ip = "203.0.113.30";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(answerOf(await reset(`wrong-${attempt}`, ip))).toEqual({
        status: 400,
        data: { invalidToken: true },
      });
    }
    // No `invalidToken`: the page shows the sentence above the password form.
    expectRefusedByCount(await reset(token, ip), {});
    expect(await t.db.select({ id: candidateAuthSessions.id }).from(candidateAuthSessions)).toEqual(
      [],
    );

    const done = await reset(token, "203.0.113.31");
    expect(done).toBeInstanceOf(Response);
    expect((done as Response).status).toBe(302);
    expect(cookieOf((done as Response).headers)).toContain("session_token=");
    // The token is spent: the new password signs in, the old one does not.
    expect(await signIn(email, NEW_PASSWORD, "203.0.113.32")).toBeInstanceOf(Response);
    expect(answerOf(await signIn(email, PASSWORD, "203.0.113.33")).status).toBe(401);
  });
});

describe("the password change on /api/settings-security: counted by address", () => {
  /** A verified candidate and the cookie of a session, signed in from an address of its own. */
  async function signedIn(): Promise<{ email: string; cookie: string }> {
    const { email } = await candidate({ verified: true });
    const result = await signIn(email, PASSWORD, fixtureAddress());
    if (!(result instanceof Response)) throw new Error("sign-in failed");
    return { email, cookie: cookieOf(result.headers) };
  }

  const expectWrongCurrentPassword = (result: ActionResult | Response) =>
    expect(answerOf(result)).toEqual({
      status: 400,
      data: { error: WRONG_CURRENT_PASSWORD_MESSAGE },
    });

  it("answers three wrong current passwords from one address with 400 as before and the fourth request with 429 although its current password is right; the password is unchanged and another address is still answered 400", async () => {
    const { email, cookie } = await signedIn();
    const ip = "203.0.113.40";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expectWrongCurrentPassword(await changePassword("wrong current password", ip, cookie));
    }
    expectRefusedByCount(await changePassword(PASSWORD, ip, cookie), {});
    expectWrongCurrentPassword(
      await changePassword("wrong current password", "203.0.113.41", cookie),
    );
    // The old password still signs in, and the new one does not.
    expect(await signIn(email, PASSWORD, "203.0.113.42")).toBeInstanceOf(Response);
    expect(answerOf(await signIn(email, NEW_PASSWORD, "203.0.113.43")).status).toBe(401);
  });

  it("changes the password with the right current password, from an address that has not used up its count", async () => {
    const { email, cookie } = await signedIn();
    const changed = answerOf(await changePassword(PASSWORD, "203.0.113.44", cookie));
    expect(changed).toEqual({ status: 200, data: { passwordChanged: true } });
    expect(await signIn(email, NEW_PASSWORD, "203.0.113.45")).toBeInstanceOf(Response);
  });
});
