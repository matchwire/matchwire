import { observeAuth } from "../testing/auth-attempts";
import { randomUUID } from "node:crypto";
import {
  candidateAuthSessions,
  candidateAuthUsers,
  closeDb,
  organizations,
  persons,
  recordEmailSuppression,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activateCandidateSmsTwoFactor,
  verifyCandidateSmsChallenge,
  sendCandidateSmsChallengeCode,
  signInCandidate,
  signUpCandidate,
  startCandidateSmsTwoFactor,
} from "../auth/candidate-actions.server";
import { forceCandidateSmsOtp, TEST_SMS_OTP_CODE } from "../testing/sms-two-factor";
import { getCandidateAuth } from "../auth/candidate.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { getCandidateSession } from "../session.server";
import { action, loader } from "./reset-password";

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
  await t.db.insert(organizations).values({ name: "Receiving Organization" });
  vi.stubEnv("MW_SMTP_URL", "smtp://localhost:2525");
  vi.stubEnv("MW_SMTP_FROM", "matchwire <auth@example.com>");
  // The SMS second factor's tap: the log driver (nothing leaves the machine).
  vi.stubEnv("MW_SMS_PROVIDER", "log");
  vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "1000");
  // The reset link builds from the public-origin pin.
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

type RouteResult = { result?: unknown; response?: Response };

/** GET the page as a mail client's click (or a scanner's prefetch) would. */
async function runLoader(url: string): Promise<Record<string, unknown>> {
  const request = new Request(url, { headers: { "accept-language": "en" } });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  return result as Record<string, unknown>;
}

async function runAction(fields: Record<string, string>): Promise<RouteResult> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/reset-password", {
    method: "POST",
    body: form,
    headers: { "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const out: RouteResult = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    const result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    if (result instanceof Response) out.response = result;
    else out.result = result;
    return new Response(null);
  });
  return out;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): Record<string, unknown> =>
  ((result as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>;

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

function lastMailedLink(): string {
  const calls = transport.sendMail.mock.calls;
  const mail = calls[calls.length - 1]?.[0];
  const url = String(mail?.text ?? "").match(/https?:\/\/\S+/)?.[0];
  if (url === undefined) throw new Error("no link found in the last captured mail");
  return url;
}

// Links already sent by email can still use a path parameter until the token expires.
async function landingOf(link: string): Promise<URL> {
  const landed = await getCandidateAuth().handler(new Request(link, { redirect: "manual" }));
  expect([302, 307]).toContain(landed.status);
  return new URL(landed.headers.get("location") ?? "", "http://localhost");
}

/** The path-form link the auth library itself would have mailed for `token`. */
const pathFormLink = (token: string, callbackURL = "/reset-password") =>
  `http://localhost/api/auth/reset-password/${token}?callbackURL=${encodeURIComponent(callbackURL)}`;

/** A verified candidate; SMTP-on sign-up parks it unverified, so flip. */
async function verifiedCandidate(): Promise<{ email: string; password: string }> {
  const email = `reset-${randomUUID()}@example.com`;
  const password = "correct horse battery";
  const signedUp = await signUpCandidate(
    new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
    { email, password },
  );
  if (!signedUp.ok) throw new Error("sign-up failed");
  await t.db
    .update(candidateAuthUsers)
    .set({ emailVerified: true })
    .where(eq(candidateAuthUsers.email, email));
  return { email, password };
}

/** Mint a session for the candidate (the pre-reset "other device"). */
async function mintSession(email: string, password: string): Promise<string> {
  const signedIn = await signInCandidate(
    new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
    { email, password },
  );
  if (!signedIn.ok) throw new Error("sign-in failed");
  return cookieOf(signedIn.headers);
}

/** Request a reset mail and return the emailed link's landing token. */
async function requestedToken(
  email: string,
  returnTo?: string,
): Promise<{ token: string; landing: URL }> {
  const requested = await runAction({
    intent: "request",
    email,
    ...(returnTo === undefined ? {} : { returnTo }),
  });
  expect(dataOf(requested.result).resetRequestSent).toBe(true);
  // The mailed link IS the landing: the token rides its query.
  const landing = new URL(lastMailedLink());
  const token = landing.searchParams.get("token");
  if (token === null) throw new Error("no token on the mailed link");
  return { token, landing };
}

describe("automatic sign-in on reset completion", () => {
  it("request, link GET and reset POST redirect home with 302, create a fresh session and revoke existing sessions", async () => {
    const { email, password } = await verifiedCandidate();
    const otherDeviceCookie = await mintSession(email, password);
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(1);

    const { token, landing } = await requestedToken(email);
    expect(landing.pathname).toBe("/reset-password");
    expect(landing.href).not.toContain("/api/auth/reset-password/");
    expect(landing.origin).toBe("http://localhost");

    const completed = await runAction({
      intent: "reset",
      token,
      newPassword: "new horse battery 42",
    });
    expect(completed.response?.status).toBe(302);
    expect(completed.response?.headers.get("location")).toBe("/");
    const sessionCookie = cookieOf(new Headers(completed.response?.headers));
    expect(sessionCookie).toContain("mw-cand.session_token=");
    expect(
      await getCandidateSession(
        new Request("http://localhost/profile", { headers: { cookie: sessionCookie } }),
      ),
    ).not.toBeNull();

    // revoke → create is proven by the survivor set: exactly ONE session
    // row remains and the pre-reset cookie no longer resolves.
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(1);
    expect(
      await getCandidateSession(
        new Request("http://localhost/profile", { headers: { cookie: otherDeviceCookie } }),
      ),
    ).toBeNull();
  });
});

describe("TOTP gate", () => {
  it("reset with 2FA redirects to /signin with pending two_factor and returnTo without a full session", async () => {
    const { email, password } = await verifiedCandidate();
    const sessionCookie = await mintSession(email, password);
    const sessionRequest = () =>
      new Request("http://localhost/profile", { headers: { cookie: sessionCookie } });
    const [authUser] = await t.db
      .select({ personId: candidateAuthUsers.personId })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.email, email));
    if (authUser === undefined) throw new Error("auth user missing");
    await t.db
      .update(persons)
      .set({ phone: "+819012345678", phoneContactUse: true })
      .where(eq(persons.id, authUser.personId));
    const started = await startCandidateSmsTwoFactor(sessionRequest(), {
      password,
      personId: authUser.personId,
    });
    if (!started.ok) throw new Error("enroll start failed");
    await forceCandidateSmsOtp(t.db);
    const activated = await activateCandidateSmsTwoFactor(sessionRequest(), {
      code: TEST_SMS_OTP_CODE,
      personId: authUser.personId,
    });
    if (!activated.ok) throw new Error("activation failed");
    const { calls } = await observeAuth();

    const { token } = await requestedToken(email, "/decisions?tab=log");
    const completed = await runAction({
      intent: "reset",
      token,
      newPassword: "new horse battery 42",
      returnTo: "/decisions?tab=log",
    });

    expect(completed.response?.status).toBe(302);
    expect(completed.response?.headers.get("location")).toBe(
      `/signin?returnTo=${encodeURIComponent("/decisions?tab=log")}`,
    );
    const cookies = cookieOf(new Headers(completed.response?.headers));
    expect(cookies).toContain("mw-cand.two_factor=");
    // Mail possession + the new password never bypass the second factor:
    // no full session exists until TOTP completes.
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(0);
    const challenge = new Request("http://localhost/signin", { headers: { cookie: cookies } });
    expect((await sendCandidateSmsChallengeCode(challenge, { onlyIfAbsent: true })).ok).toBe(true);
    await forceCandidateSmsOtp(t.db);
    expect((await verifyCandidateSmsChallenge(challenge, { code: TEST_SMS_OTP_CODE })).ok).toBe(
      true,
    );
    expect(calls).toEqual([]);
  });
});

describe("unverified users", () => {
  it("completion verifies an unverified email and signs the person in", async () => {
    const email = `unverified-${randomUUID()}@example.com`;
    const signedUp = await signUpCandidate(
      new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
      { email, password: "correct horse battery" },
    );
    expect(signedUp.ok).toBe(true);
    transport.sendMail.mockClear();

    const { token } = await requestedToken(email);
    const completed = await runAction({
      intent: "reset",
      token,
      newPassword: "new horse battery 42",
    });

    expect(completed.response?.status).toBe(302);
    expect(completed.response?.headers.get("location")).toBe("/");
    expect(cookieOf(new Headers(completed.response?.headers))).toContain("mw-cand.session_token=");
    const [user] = await t.db
      .select({ emailVerified: candidateAuthUsers.emailVerified })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.email, email));
    // The reset mail's arrival is the same inbox proof as a verify link.
    expect(user?.emailVerified).toBe(true);
  });
});

describe("invalid, expired and used tokens", () => {
  it("reset POST with a tampered token returns 400 and invalidToken", async () => {
    const refused = await runAction({
      intent: "reset",
      token: "tampered-token",
      newPassword: "new horse battery 42",
    });
    expect(statusOf(refused.result)).toBe(400);
    expect(dataOf(refused.result)).toEqual({ invalidToken: true });
  });

  it("resubmitting a used token returns the same 400 and invalidToken", async () => {
    const { email } = await verifiedCandidate();
    const { token } = await requestedToken(email);
    const completed = await runAction({
      intent: "reset",
      token,
      newPassword: "new horse battery 42",
    });
    expect(completed.response?.status).toBe(302);

    const replay = await runAction({
      intent: "reset",
      token,
      newPassword: "another horse battery 7",
    });
    expect(statusOf(replay.result)).toBe(400);
    expect(dataOf(replay.result)).toEqual({ invalidToken: true });
  });

  it("direct GET with a valid token shows password fields without consuming it", async () => {
    const { email } = await verifiedCandidate();
    const { token } = await requestedToken(email);
    for (let i = 0; i < 2; i += 1) {
      const data = await runLoader(`http://localhost/reset-password?token=${token}`);
      expect(data.token).toBe(token);
      expect(data.invalidToken).toBe(false);
    }
    // Peeked twice, still consumable: the completion is the only consumer.
    const completed = await runAction({
      intent: "reset",
      token,
      newPassword: "new horse battery 42",
    });
    expect(completed.response?.status).toBe(302);
  });

  it("direct GET with tampered, consumed or hour-old expired tokens shows invalidToken", async () => {
    const tampered = await runLoader("http://localhost/reset-password?token=tampered-token");
    expect(tampered).toMatchObject({ token: null, invalidToken: true });

    const { email } = await verifiedCandidate();
    const { token: consumed } = await requestedToken(email);
    await runAction({ intent: "reset", token: consumed, newPassword: "new horse battery 42" });
    expect(await runLoader(`http://localhost/reset-password?token=${consumed}`)).toMatchObject({
      token: null,
      invalidToken: true,
    });

    const { token: expiring } = await requestedToken(email);
    // Date-only mock, no fake timers (the integration lane's frozen-clock
    // escape, ADR-0140(b)): the token carries a 1-hour expiry.
    vi.setSystemTime(new Date(Date.now() + (3600 + 60) * 1000));
    expect(await runLoader(`http://localhost/reset-password?token=${expiring}`)).toMatchObject({
      token: null,
      invalidToken: true,
    });
    // No token at all: the request form, not a refusal.
    expect(await runLoader("http://localhost/reset-password")).toMatchObject({
      token: null,
      invalidToken: false,
    });
  });
});

describe("legacy /api/auth/reset-password/<token> links remain valid until expiry", () => {
  it("valid legacy GET redirects with 302 to /reset-password and the form accepts the token query", async () => {
    const { email } = await verifiedCandidate();
    const { token } = await requestedToken(email);
    const landing = await landingOf(pathFormLink(token));
    expect(landing.pathname).toBe("/reset-password");
    expect(landing.searchParams.get("token")).toBe(token);
    expect(await runLoader(landing.href)).toMatchObject({ token, invalidToken: false });
  });

  it("legacy GET after one hour redirects with 302 to /reset-password?error=INVALID_TOKEN", async () => {
    const { email } = await verifiedCandidate();
    const { token } = await requestedToken(email);

    // Date-only mock, no fake timers (the integration lane's frozen-clock
    // escape, ADR-0140(b)): the token carries a 1-hour expiry.
    vi.setSystemTime(new Date(Date.now() + (3600 + 60) * 1000));
    const landing = await landingOf(pathFormLink(token));
    expect(landing.pathname).toBe("/reset-password");
    expect(landing.searchParams.get("error")).toBe("INVALID_TOKEN");
    expect(landing.searchParams.get("token")).toBeNull();
    expect(await runLoader(landing.href)).toMatchObject({ token: null, invalidToken: true });
  });
});

describe("returnTo propagation", () => {
  it("the email link carries returnTo and token and completion redirects to returnTo", async () => {
    const { email } = await verifiedCandidate();
    const { token, landing } = await requestedToken(email, "/decisions?tab=log");

    expect(landing.pathname).toBe("/reset-password");
    expect(landing.searchParams.get("returnTo")).toBe("/decisions?tab=log");
    expect(landing.searchParams.get("token")).toBe(token);

    const completed = await runAction({
      intent: "reset",
      token,
      newPassword: "new horse battery 42",
      returnTo: "/decisions?tab=log",
    });
    expect(completed.response?.status).toBe(302);
    expect(completed.response?.headers.get("location")).toBe("/decisions?tab=log");
  });
});

describe("uniform reset request responses", () => {
  it("registered and unknown emails receive identical status and data shape apart from sentTo", async () => {
    const { email: registered } = await verifiedCandidate();
    const unregistered = `unknown-${randomUUID()}@example.com`;
    transport.sendMail.mockClear();

    const toRegistered = await runAction({ intent: "request", email: registered });
    const toUnregistered = await runAction({ intent: "request", email: unregistered });

    const normalize = (result: RouteResult, typed: string): string =>
      JSON.stringify({
        status: statusOf(result.result) ?? null,
        data: dataOf(result.result),
      }).replaceAll(typed, "<typed>");
    expect(normalize(toRegistered, registered)).toBe(normalize(toUnregistered, unregistered));

    // The REAL send happened only for the registered address — a
    // response-invisible difference (better-auth's own uniform answer).
    expect(transport.sendMail).toHaveBeenCalledTimes(1);
  });

  it("suppressed addresses fail preflight with 400 regardless of registration without claiming delivery (ADR-0124)", async () => {
    const { email: registered } = await verifiedCandidate();
    const unregistered = `bounced-${randomUUID()}@example.com`;
    for (const email of [registered, unregistered]) {
      await recordEmailSuppression(t.db, {
        email,
        reason: "hard_bounce",
        source: "resend",
        eventAt: new Date(),
      });
    }
    transport.sendMail.mockClear();

    const toRegistered = await runAction({ intent: "request", email: registered });
    const toUnregistered = await runAction({ intent: "request", email: unregistered });
    for (const refused of [toRegistered, toUnregistered]) {
      expect(statusOf(refused.result)).toBe(400);
      expect(dataOf(refused.result).error).toBe(
        "We currently can't deliver email to this address, because a delivery failure or a spam report was recorded. Use another email address or a social log-in, or contact support.",
      );
      expect(dataOf(refused.result)).not.toHaveProperty("resetRequestSent");
    }
    expect(transport.sendMail).not.toHaveBeenCalled();
  });

  it("preserves 502 for mailFailure", async () => {
    const { email } = await verifiedCandidate();
    transport.sendMail.mockRejectedValueOnce(new Error("smtp down"));

    const refused = await runAction({ intent: "request", email });
    expect(statusOf(refused.result)).toBe(502);
    expect(dataOf(refused.result).error).toBe(
      "The email could not be sent. Please try again later.",
    );
  });
});
