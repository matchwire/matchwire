import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { loadEdition } from "@matchwire/edition";
import { resetEditionState } from "@matchwire/edition/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action as settingsSecurityAction } from "./api-org-settings-security";
import { action as onboardingAction } from "./org-onboarding";
import { action as signinAction } from "./org-signin";

/**
 * The staff password change in production mode, through the real auth
 * library: the router counts it by address, three in ten seconds, in one
 * count for the settings tab (`/api/org-settings-security`) and the first
 * password's page (`/org/onboarding`). Each case uses addresses of its own,
 * because the count lives in the process.
 */

const RATE_LIMITED_MESSAGE = "Too many requests. Please wait a moment and try again.";
const WRONG_CURRENT_PASSWORD_MESSAGE = "The current password is incorrect.";
const PASSWORD = "dana password 123";
const NEW_PASSWORD = "a new long password 456";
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
  // is, so that a slow machine cannot let a window pass between two requests.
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

const signIn = (email: string, password: string, ip: string) =>
  runPage(signinAction as PageAction, "/org/signin", { intent: "password", email, password }, ip);
const changeInSettings = (currentPassword: string, ip: string, cookie: string) =>
  runPage(
    settingsSecurityAction as PageAction,
    "/api/org-settings-security",
    { intent: "change-password", currentPassword, newPassword: NEW_PASSWORD },
    ip,
    cookie,
  );
const changeInOnboarding = (currentPassword: string, ip: string, cookie: string) =>
  runPage(
    onboardingAction as PageAction,
    "/org/onboarding",
    {
      intent: "change-password",
      currentPassword,
      newPassword: NEW_PASSWORD,
      confirmPassword: NEW_PASSWORD,
    },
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

// A fixture signs its account in from an address of its own, so that it
// spends nobody else's count.
let fixtureAddresses = 0;
function fixtureAddress(): string {
  fixtureAddresses += 1;
  return `198.18.${Math.floor(fixtureAddresses / 250)}.${(fixtureAddresses % 250) + 1}`;
}

/**
 * A staff account with a password and the cookie of one session.
 * `firstPassword`: the account still has to replace its first password, so
 * it reaches `/org/onboarding` and not the settings tab.
 */
async function staff({ firstPassword }: { firstPassword: boolean }) {
  const email = `count-${randomUUID().slice(0, 8)}@corp.example`;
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
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Dana",
    password: PASSWORD,
  });
  if (!accepted.ok) throw new Error("acceptance failed");
  if (firstPassword) {
    await t.db
      .update(staffAuthUsers)
      .set({ requirePasswordChange: true })
      .where(eq(staffAuthUsers.email, email));
  }
  const signedIn = await signIn(email, PASSWORD, fixtureAddress());
  if (!(signedIn instanceof Response)) throw new Error("sign-in failed");
  return { email, cookie: cookieOf(signedIn.headers) };
}

const expectWrongCurrentPassword = (result: ActionResult | Response) =>
  expect(answerOf(result)).toEqual({
    status: 400,
    data: { error: WRONG_CURRENT_PASSWORD_MESSAGE },
  });

const expectRefusedByCount = (result: ActionResult | Response) =>
  expect(answerOf(result)).toEqual({ status: 429, data: { error: RATE_LIMITED_MESSAGE } });

/** Whether `password` signs the account in, tried from an address of its own. */
async function signsIn(email: string, password: string): Promise<boolean> {
  return (await signIn(email, password, fixtureAddress())) instanceof Response;
}

describe("the staff password change: counted by address", () => {
  it("answers three wrong current passwords from one address with 400 as before and the fourth request with 429 although its current password is right; the password is unchanged and another address is still answered 400", async () => {
    const { email, cookie } = await staff({ firstPassword: false });
    const ip = "203.0.113.60";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expectWrongCurrentPassword(await changeInSettings("wrong current password", ip, cookie));
    }
    expectRefusedByCount(await changeInSettings(PASSWORD, ip, cookie));
    expectWrongCurrentPassword(
      await changeInSettings("wrong current password", "203.0.113.61", cookie),
    );
    expect(await signsIn(email, PASSWORD)).toBe(true);
    expect(await signsIn(email, NEW_PASSWORD)).toBe(false);
  });

  it("counts the settings tab and the first password's page together: after three changes divided between them the next is refused on both", async () => {
    const settled = await staff({ firstPassword: false });
    const starting = await staff({ firstPassword: true });
    const ip = "203.0.113.62";
    expectWrongCurrentPassword(
      await changeInSettings("wrong current password", ip, settled.cookie),
    );
    expectWrongCurrentPassword(
      await changeInOnboarding("wrong current password", ip, starting.cookie),
    );
    expectWrongCurrentPassword(
      await changeInSettings("wrong current password", ip, settled.cookie),
    );
    expectRefusedByCount(await changeInOnboarding(PASSWORD, ip, starting.cookie));
    expectRefusedByCount(await changeInSettings(PASSWORD, ip, settled.cookie));
    expect(await signsIn(starting.email, NEW_PASSWORD)).toBe(false);
    expect(await signsIn(settled.email, NEW_PASSWORD)).toBe(false);
    // The first password's page still changes the password from another address.
    const changed = await changeInOnboarding(PASSWORD, "203.0.113.63", starting.cookie);
    expect(changed).toBeInstanceOf(Response);
    expect((changed as Response).status).toBe(302);
    expect(await signsIn(starting.email, NEW_PASSWORD)).toBe(true);
  });

  it("answers a change again once ten seconds have passed", async () => {
    const { email, cookie } = await staff({ firstPassword: false });
    const ip = "203.0.113.64";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expectWrongCurrentPassword(await changeInSettings("wrong current password", ip, cookie));
    }
    expectRefusedByCount(await changeInSettings(PASSWORD, ip, cookie));
    vi.setSystemTime(Date.now() + 10_001);
    expect(answerOf(await changeInSettings(PASSWORD, ip, cookie))).toEqual({
      status: 200,
      data: { passwordChanged: true },
    });
    expect(await signsIn(email, NEW_PASSWORD)).toBe(true);
  });
});
