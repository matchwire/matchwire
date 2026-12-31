import { randomUUID } from "node:crypto";
import {
  candidateAuthSessions,
  candidateAuthVerifications,
  closeDb,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activateCandidateSmsTwoFactor,
  signUpCandidate,
  startCandidateSmsTwoFactor,
} from "../auth/candidate-actions.server";
import { TWO_FACTOR_OTP_IDENTIFIER_PREFIX } from "../auth/candidate-two-factor-challenge.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { getCandidateSession } from "../session.server";
import { forceCandidateSmsOtp, TEST_SMS_OTP_CODE } from "../testing/sms-two-factor";
import { action, loader } from "./signin";

let t: TestDb;
let previousUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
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
  await t.db.insert(organizations).values({ name: "Receiving Organization" });
});

type RouteResult = { result?: unknown; response?: Response };

async function runAction(
  fields: Record<string, string | string[]>,
  cookie?: string,
): Promise<RouteResult> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    for (const each of typeof value === "string" ? [value] : value) form.append(key, each);
  }
  const request = new Request("http://localhost/signin", {
    method: "POST",
    body: form,
    headers: { "accept-language": "en", ...(cookie === undefined ? {} : { cookie }) },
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

async function runLoader(url: string, cookie?: string): Promise<unknown> {
  const request = new Request(url, {
    headers: { "accept-language": "en", ...(cookie === undefined ? {} : { cookie }) },
  });
  const context = new RouterContextProvider();
  let out: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    out = await loader({ request, context, params: {} } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  return out;
}

/**
 * A page send without JavaScript, as React Router serves it: the action, then
 * the loader in the SAME request — same context, and a request that still
 * carries only the cookies the browser sent.
 */
async function runPageSend(
  fields: Record<string, string>,
): Promise<{ result: unknown; landed: LoaderChallenge }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const url = "http://localhost/signin";
  const headers = { "accept-language": "en" };
  const request = new Request(url, { method: "POST", body: form, headers });
  const context = new RouterContextProvider();
  let result: unknown;
  let landed: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    const loaderRequest = new Request(url, { headers: request.headers });
    landed = await loader({ request: loaderRequest, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  return { result, landed: landed as LoaderChallenge };
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): Record<string, unknown> =>
  ((result as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>;
const headersOf = (result: unknown): Headers =>
  new Headers((result as { init?: { headers?: HeadersInit } }).init?.headers);

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

type LoaderChallenge = {
  challenge: {
    phoneLast4: string | null;
    expiresAt: string | null;
    smsAvailable: boolean;
    sendError: string | null;
  } | null;
};

/** A 2FA-enrolled candidate (SMS); returns credentials + backup codes. */
async function enrolledCandidate() {
  const email = `sms-${randomUUID()}@example.com`;
  const password = "correct horse battery";
  const signedUp = await signUpCandidate(
    new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
    { email, password },
  );
  if (!signedUp.ok) throw new Error("sign-up failed");
  const sessionRequest = () =>
    new Request("http://localhost/profile", { headers: { cookie: cookieOf(signedUp.headers) } });
  const [person] = await t.db.select({ id: persons.id }).from(persons);
  if (person === undefined) throw new Error("person missing");
  await t.db
    .update(persons)
    .set({ phone: "+819012345678", phoneContactUse: true })
    .where(eq(persons.id, person.id));
  const started = await startCandidateSmsTwoFactor(sessionRequest(), {
    password,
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
  return { email, password, backupCodes: activated.backupCodes };
}

/** Land on /signin with the pending cookie (fires the arrival send), then
 * force the live code to the known value. */
async function armChallenge(pendingCookie: string): Promise<LoaderChallenge> {
  const landed = (await runLoader("http://localhost/signin", pendingCookie)) as LoaderChallenge;
  await forceCandidateSmsOtp(t.db);
  return landed;
}

describe("password intent to SMS challenge (AC3)", () => {
  it("2FA accounts return step=challenge with a pending cookie and no session row, then sms-code redirects to returnTo ?? /", async () => {
    const { email, password } = await enrolledCandidate();

    const pending = await runAction({
      intent: "signin",
      email,
      password,
      returnTo: "/decisions?tab=log",
    });
    expect(dataOf(pending.result).step).toBe("challenge");
    const pendingCookie = cookieOf(headersOf(pending.result));
    expect(pendingCookie).toContain("mw-cand.two_factor=");
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(0);
    await armChallenge(pendingCookie);

    const completed = await runAction(
      { intent: "sms-code", code: TEST_SMS_OTP_CODE, returnTo: "/decisions?tab=log" },
      pendingCookie,
    );
    expect(completed.response?.status).toBe(302);
    expect(completed.response?.headers.get("location")).toBe("/decisions?tab=log");
    const sessionCookie = cookieOf(new Headers(completed.response?.headers));
    expect(sessionCookie).toContain("mw-cand.session_token=");
    expect(
      await getCandidateSession(
        new Request("http://localhost/profile", { headers: { cookie: sessionCookie } }),
      ),
    ).not.toBeNull();
  });

  it("joins six code values, verifies and redirects to returnTo", async () => {
    const { email, password } = await enrolledCandidate();
    const pending = await runAction({ intent: "signin", email, password });
    const pendingCookie = cookieOf(headersOf(pending.result));
    await armChallenge(pendingCookie);

    const completed = await runAction(
      { intent: "sms-code", code: TEST_SMS_OTP_CODE.split(""), returnTo: "/conditions" },
      pendingCookie,
    );
    expect(completed.response?.status).toBe(302);
    expect(completed.response?.headers.get("location")).toBe("/conditions");
    expect(cookieOf(new Headers(completed.response?.headers))).toContain("mw-cand.session_token=");
  });

  it("backup codes also complete sign-in and default to home (/) without returnTo", async () => {
    const { email, password, backupCodes } = await enrolledCandidate();
    const pending = await runAction({ intent: "signin", email, password });
    const pendingCookie = cookieOf(headersOf(pending.result));

    const completed = await runAction(
      { intent: "backup-code", code: backupCodes[0] ?? "" },
      pendingCookie,
    );
    expect(completed.response?.status).toBe(302);
    expect(completed.response?.headers.get("location")).toBe("/");
  });

  it("incorrect codes retain step=challenge with fixed copy and a missing pending cookie always returns 401", async () => {
    const { email, password } = await enrolledCandidate();
    const pending = await runAction({ intent: "signin", email, password });
    const pendingCookie = cookieOf(headersOf(pending.result));
    await armChallenge(pendingCookie);

    const wrong = await runAction({ intent: "sms-code", code: "000000" }, pendingCookie);
    expect(statusOf(wrong.result)).toBe(401);
    expect(dataOf(wrong.result)).toEqual({
      error: "The verification code is incorrect.",
      step: "challenge",
    });

    const bare = await runAction({ intent: "sms-code", code: "123456" });
    expect(statusOf(bare.result)).toBe(401);
    expect(dataOf(bare.result)).toEqual({
      error: "The verification code is incorrect.",
      step: "challenge",
    });
  });

  it("password intent still redirects immediately for accounts without 2FA", async () => {
    const email = `plain-${randomUUID()}@example.com`;
    const password = "correct horse battery";
    const signedUp = await signUpCandidate(
      new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
      { email, password },
    );
    expect(signedUp.ok).toBe(true);
    const result = await runAction({ intent: "signin", email, password });
    expect(result.response?.status).toBe(302);
    expect(result.response?.headers.get("location")).toBe("/");
  });
});

describe("loader challenge reads and initial delivery (AC4/AC5/R6/R7)", () => {
  it("GET with a pending cookie returns only the last four digits and expiry without resending on reload, while ?restart=1 and plain GET return null", async () => {
    const { email, password } = await enrolledCandidate();
    const pending = await runAction({ intent: "signin", email, password });
    const pendingCookie = cookieOf(headersOf(pending.result));

    const landed = (await runLoader("http://localhost/signin", pendingCookie)) as LoaderChallenge;
    expect(landed.challenge).not.toBeNull();
    expect(landed.challenge?.phoneLast4).toBe("5678");
    expect(landed.challenge?.smsAvailable).toBe(true);
    expect(landed.challenge?.sendError).toBeNull();
    expect(typeof landed.challenge?.expiresAt).toBe("string");
    // The pre-auth surface never carries the whole number.
    expect(JSON.stringify(landed)).not.toContain("+819012345678");
    // A reload keeps the SAME code window — the arrival send is one-shot.
    const reloaded = (await runLoader("http://localhost/signin", pendingCookie)) as LoaderChallenge;
    expect(reloaded.challenge?.expiresAt).toBe(landed.challenge?.expiresAt);

    const restarted = (await runLoader(
      "http://localhost/signin?restart=1",
      pendingCookie,
    )) as LoaderChallenge;
    expect(restarted.challenge).toBeNull();
    const bare = (await runLoader("http://localhost/signin")) as LoaderChallenge;
    expect(bare.challenge).toBeNull();
  });

  it("without JavaScript the same request's loader reads the action's pending cookie and sends one initial message", async () => {
    const { email, password } = await enrolledCandidate();
    const countOtpRows = async () =>
      (
        await t.db
          .select({ identifier: candidateAuthVerifications.identifier })
          .from(candidateAuthVerifications)
      ).filter((row) => row.identifier.startsWith(TWO_FACTOR_OTP_IDENTIFIER_PREFIX)).length;

    const { result, landed } = await runPageSend({ intent: "signin", email, password });
    expect(dataOf(result).step).toBe("challenge");
    expect(landed.challenge?.phoneLast4).toBe("5678");
    expect(landed.challenge?.smsAvailable).toBe(true);
    expect(landed.challenge?.sendError).toBeNull();
    expect(typeof landed.challenge?.expiresAt).toBe("string");
    expect(await countOtpRows()).toBe(1);

    // The next GET carries the cookie itself and opens the same window.
    const pendingCookie = cookieOf(headersOf(result));
    const reloaded = (await runLoader("http://localhost/signin", pendingCookie)) as LoaderChallenge;
    expect(reloaded.challenge?.expiresAt).toBe(landed.challenge?.expiresAt);
    expect(await countOtpRows()).toBe(1);
  });

  it("enabled accounts missing a number get smsAvailable=false and backup code guidance without sending (R11)", async () => {
    const { email, password } = await enrolledCandidate();
    await t.db.update(persons).set({ phone: null, phoneContactUse: false });
    const pending = await runAction({ intent: "signin", email, password });
    const pendingCookie = cookieOf(headersOf(pending.result));
    const landed = (await runLoader("http://localhost/signin", pendingCookie)) as LoaderChallenge;
    expect(landed.challenge).toEqual({
      phoneLast4: null,
      expiresAt: null,
      smsAvailable: false,
      sendError: null,
    });
  });

  it("explicit resend-otp returns a new expiry", async () => {
    const { email, password } = await enrolledCandidate();
    const pending = await runAction({ intent: "signin", email, password });
    const pendingCookie = cookieOf(headersOf(pending.result));
    await runLoader("http://localhost/signin", pendingCookie);
    const resent = await runAction({ intent: "resend-otp" }, pendingCookie);
    expect(dataOf(resent.result).step).toBe("challenge");
    expect(typeof dataOf(resent.result).resentAt).toBe("string");
  });

  it("GET with a session after successful SMS verification redirects to returnTo ?? /", async () => {
    const { email, password } = await enrolledCandidate();
    const pending = await runAction({ intent: "signin", email, password });
    const pendingCookie = cookieOf(headersOf(pending.result));
    await armChallenge(pendingCookie);
    const completed = await runAction(
      { intent: "sms-code", code: TEST_SMS_OTP_CODE },
      pendingCookie,
    );
    const sessionCookie = cookieOf(new Headers(completed.response?.headers));

    let thrown: Response | undefined;
    try {
      await runLoader("http://localhost/signin", sessionCookie);
    } catch (error) {
      if (error instanceof Response) thrown = error;
      else throw error;
    }
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toBe("/");
  });

  it("incorrect password responses are identical with and without 2FA to avoid disclosing enrollment (AC9)", async () => {
    const { email } = await enrolledCandidate();
    const plainEmail = `plain-${randomUUID()}@example.com`;
    const signedUp = await signUpCandidate(
      new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
      { email: plainEmail, password: "correct horse battery" },
    );
    expect(signedUp.ok).toBe(true);
    await t.db.delete(candidateAuthSessions);
    // Same wrong-password attempt against a 2FA account and a plain one:
    // byte-identical refusals (no second-factor oracle before the first
    // factor passes).
    const guarded = await runAction({ intent: "signin", email, password: "wrong password 1" });
    const plain = await runAction({
      intent: "signin",
      email: plainEmail,
      password: "wrong password 1",
    });
    expect(statusOf(guarded.result)).toBe(statusOf(plain.result));
    expect(dataOf(guarded.result)).toEqual(dataOf(plain.result));
  });
});
