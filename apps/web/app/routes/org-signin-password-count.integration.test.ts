import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  staffAuthSessions,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { loadEdition } from "@matchwire/edition";
import { resetEditionState } from "@matchwire/edition/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { generateSync } from "otplib";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acceptInvitation,
  enableStaffTwoFactor,
  verifyStaffTwoFactorSetup,
} from "../auth/staff-actions.server";
import { getStaffAuth } from "../auth/staff.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action as inviteAction } from "./org-invite";
import { action } from "./org-signin";

/**
 * The password form of `/org/signin` in production mode, through the real
 * auth library: the router counts a typed password by address, three in ten
 * seconds, in one count with the endpoint `/api/org-auth/sign-in/email`.
 * Each case uses addresses of its own, because the count lives in the
 * process.
 */

const RATE_LIMITED_MESSAGE = "Too many requests. Please wait a moment and try again.";
const WRONG_PASSWORD_MESSAGE = "Incorrect email address or password.";
const PASSWORD = "dana password 123";
const PUBLIC_HOST = "hire.example.test";
const ENV_KEYS = ["DATABASE_URL", "NODE_ENV", "MW_AUTH_SECRET_STAFF", "BETTER_AUTH_URL"] as const;

let t: TestDb;
let organizationId: string;
const previousEnv = new Map<string, string | undefined>();

beforeAll(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  t = await createTestDb();
  process.env.DATABASE_URL = t.url;
  process.env.NODE_ENV = "production";
  process.env.MW_AUTH_SECRET_STAFF = "mw-test-staff-auth-secret-at-least-32-long";
  delete process.env.BETTER_AUTH_URL;
  await closeDb();
  resetEditionState();
  await loadEdition({ env: {} });
});

afterAll(async () => {
  await closeDb();
  for (const key of ENV_KEYS) {
    const value = previousEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await t.drop();
  resetEditionState();
});

beforeEach(async () => {
  // The count's window is ten seconds of the clock. Hold the clock where it
  // is, so that a slow machine cannot let a window pass between two attempts.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
});

afterEach(() => {
  vi.useRealTimers();
});

type ActionResult = {
  init?: { status?: number; headers?: HeadersInit } | null;
  data?: Record<string, unknown>;
};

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
  run: typeof action,
  url: string,
  fields: Record<string, string>,
  ip: string,
  cookie?: string,
): Promise<ActionResult | Response> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(url, {
    method: "POST",
    body: form,
    headers: pageHeaders(ip, cookie),
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await run({ request, context, params: {} } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result as ActionResult | Response;
}

const signIn = (email: string, password: string, ip: string) =>
  runPage(
    action,
    "http://internal.example.test/org/signin",
    { intent: "password", email, password },
    ip,
  );

/** A password attempt sent to the endpoint itself, as a script would. */
async function postToEndpoint(email: string, password: string, ip: string): Promise<number> {
  const headers = pageHeaders(ip);
  headers.set("content-type", "application/json");
  const response = await getStaffAuth().handler(
    new Request("http://internal.example.test/api/org-auth/sign-in/email", {
      method: "POST",
      headers,
      body: JSON.stringify({ email, password }),
    }),
  );
  return response.status;
}

function answerOf(result: ActionResult | Response) {
  if (result instanceof Response) throw new Error(`unexpected redirect ${result.status}`);
  return { status: result.init?.status ?? 200, data: result.data };
}

function expectWrongPassword(result: ActionResult | Response, email: string): void {
  expect(answerOf(result)).toEqual({
    status: 401,
    data: { error: WRONG_PASSWORD_MESSAGE, step: "password", email },
  });
}

/** The refusal stays on the password step and keeps the typed mail address. */
function expectRefusedByCount(result: ActionResult | Response, email: string): void {
  expect(answerOf(result)).toEqual({
    status: 429,
    data: { error: RATE_LIMITED_MESSAGE, step: "password", email },
  });
}

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** An open invitation for `email` in the organization; returns its token. */
async function invitation(email: string): Promise<string> {
  const inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  return created.token;
}

/** A staff account with a password, and no session left. */
async function staff(): Promise<{ email: string }> {
  const email = `count-${randomUUID().slice(0, 8)}@corp.example`;
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: await invitation(email),
    name: "Dana",
    password: PASSWORD,
  });
  if (!accepted.ok) throw new Error("acceptance failed");
  await t.db.delete(staffAuthSessions);
  return { email };
}

const sessionRows = () => t.db.select({ id: staffAuthSessions.id }).from(staffAuthSessions);

describe("/org/signin password form: attempts counted by address", () => {
  it("answers 401 for three wrong passwords from one address and 429 with the sign-in link's sentence for the fourth, while another address is still answered 401", async () => {
    const { email } = await staff();
    const ip = "198.51.100.60";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expectWrongPassword(await signIn(email, "wrong password", ip), email);
    }
    expectRefusedByCount(await signIn(email, "wrong password", ip), email);
    // The right password is refused too: the count answers before any account is read.
    expectRefusedByCount(await signIn(email, PASSWORD, ip), email);
    expectWrongPassword(await signIn(email, "wrong password", "198.51.100.61"), email);
  });

  it("counts the page and the endpoint together: after three attempts divided between them the next is refused on both", async () => {
    const { email } = await staff();
    const ip = "198.51.100.62";
    expectWrongPassword(await signIn(email, "wrong password", ip), email);
    expect(await postToEndpoint(email, "wrong password", ip)).toBe(401);
    expectWrongPassword(await signIn(email, "wrong password", ip), email);
    expect(await postToEndpoint(email, "wrong password", ip)).toBe(429);
    expectRefusedByCount(await signIn(email, "wrong password", ip), email);
  });

  it("answers the same for a mail address with an account and for one without, before and after the count is used up", async () => {
    const { email: registered } = await staff();
    const unregistered = `nobody-${randomUUID().slice(0, 8)}@corp.example`;
    const exercise = async (email: string, ip: string) => {
      const answers: string[] = [];
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        answers.push(
          JSON.stringify(answerOf(await signIn(email, "wrong password", ip))).replaceAll(
            email,
            "<typed>",
          ),
        );
      }
      return answers;
    };
    const withAccount = await exercise(registered, "198.51.100.63");
    const withoutAccount = await exercise(unregistered, "198.51.100.64");
    expect(withAccount).toEqual(withoutAccount);
    expect(withAccount.at(-1)).toContain('"status":429');
  });

  it("signs in with the right password: a redirect that carries the session cookie", async () => {
    const { email } = await staff();
    const result = await signIn(email, PASSWORD, "198.51.100.65");
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/org");
    expect(cookieOf(response.headers)).toContain("session_token=");
    expect(await sessionRows()).toHaveLength(1);
  });
});

describe("the sign-in the product makes after an accepted invitation", () => {
  it("succeeds from an address whose count is used up", async () => {
    const { email } = await staff();
    const ip = "198.51.100.66";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expectWrongPassword(await signIn(email, "wrong password", ip), email);
    }
    expectRefusedByCount(await signIn(email, PASSWORD, ip), email);

    const invitee = `invitee-${randomUUID().slice(0, 8)}@corp.example`;
    const token = await invitation(invitee);
    const accepted = await runPage(
      inviteAction as unknown as typeof action,
      `http://internal.example.test/org/invite?token=${token}`,
      { name: "Erin", password: "erin password 123" },
      ip,
    );
    expect(accepted).toBeInstanceOf(Response);
    const response = accepted as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/org");
    expect(cookieOf(response.headers)).toContain("session_token=");
    expect(await sessionRows()).toHaveLength(1);
    // The same address is still refused on the page.
    expectRefusedByCount(await signIn(invitee, "erin password 123", ip), invitee);
  });
});

describe("the second step of a staff sign-in limits its own attempts", () => {
  it("refuses the sixth authenticator code on one challenge although it is right", async () => {
    const { email } = await staff();
    const fresh = await signIn(email, PASSWORD, "198.51.100.67");
    if (!(fresh instanceof Response)) throw new Error("sign-in before the enrolment failed");
    const sessionRequest = () =>
      new Request("http://localhost/org/signin", {
        headers: { cookie: cookieOf(fresh.headers) },
      });
    const enabled = await enableStaffTwoFactor(sessionRequest(), { password: PASSWORD });
    if (!enabled.ok) throw new Error("enrolment start failed");
    const secret = new URL(enabled.totpUri).searchParams.get("secret") as string;
    const activated = await verifyStaffTwoFactorSetup(sessionRequest(), {
      code: generateSync({ secret }),
    });
    if (!activated.ok) throw new Error("enrolment failed");
    await t.db.delete(staffAuthSessions);

    const ip = "198.51.100.68";
    const pending = (await signIn(email, PASSWORD, ip)) as ActionResult;
    expect(answerOf(pending).data).toEqual({ step: "totp" });
    const pendingCookie = cookieOf(new Headers(pending.init?.headers));
    expect(pendingCookie).not.toBe("");

    const sendCode = (code: string) =>
      runPage(
        action,
        "http://internal.example.test/org/signin",
        { intent: "totp", code },
        ip,
        pendingCookie,
      );
    const right = generateSync({ secret });
    const wrong = right === "000000" ? "111111" : "000000";
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect(await sendCode(wrong)).not.toBeInstanceOf(Response);
    }
    const sixth = await sendCode(generateSync({ secret }));
    expect(sixth).not.toBeInstanceOf(Response);
    expect(answerOf(sixth).status).toBeGreaterThanOrEqual(400);
    expect(await sessionRows()).toHaveLength(0);
  });
});
