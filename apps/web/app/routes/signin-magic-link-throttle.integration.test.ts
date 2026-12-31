import { candidateAuthUsers, closeDb, organizations } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action } from "./signin";

/**
 * Production-shaped `/signin` magic-link sends through the REAL better-auth
 * HTTP handler. The limiter is request-phase middleware, so this suite pins
 * the route action itself rather than calling the plugin API directly.
 */

const transport = vi.hoisted(() => {
  const sendMail = vi.fn(
    async (_mail: { subject?: string; text?: string }): Promise<unknown> => ({ messageId: "stub" }),
  );
  return { sendMail, createTransport: vi.fn(() => ({ sendMail })) };
});
vi.mock("nodemailer", () => ({ createTransport: transport.createTransport }));

const RATE_LIMITED_MESSAGE = "Too many requests. Please wait a moment and try again.";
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
  process.env.MW_SMTP_URL = "smtp://localhost:2525";
  process.env.MW_SMTP_FROM = "matchwire <auth@example.com>";
  delete process.env.BETTER_AUTH_URL;
  await closeDb();
});

afterAll(async () => {
  vi.useRealTimers();
  await closeDb();
  for (const key of ENV_KEYS) {
    const value = previousEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await t.drop();
});

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-09T00:00:00.000Z"));
  await truncateAll(t.db);
  await t.db.insert(organizations).values({ name: "Receiving Organization" });
  transport.sendMail.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

type ActionResult = { init?: { status?: number } | null; data?: Record<string, unknown> };

async function runAction(
  fields: Record<string, string>,
  options: { ip: string; locale?: string; localeCookie?: string; publicHost?: string } = {
    ip: "198.51.100.1",
  },
): Promise<ActionResult> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const headers = new Headers({
    "accept-language": options.locale ?? "en",
    "x-forwarded-for": options.ip,
  });
  if (options.publicHost !== undefined) {
    headers.set("host", "internal.example.test");
    headers.set("origin", `https://${options.publicHost}`);
    headers.set("x-forwarded-host", options.publicHost);
    headers.set("x-forwarded-proto", "https");
  }
  if (options.localeCookie !== undefined)
    headers.set("cookie", `mw_locale=${options.localeCookie}`);
  const request = new Request("http://internal.example.test/signin", {
    method: "POST",
    body: form,
    headers,
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result as ActionResult;
}

function expectSent(result: ActionResult, email: string): void {
  expect(result.init?.status ?? 200).toBe(200);
  expect(result.data).toEqual({ magicLinkSent: true, sentTo: email, intent: "magic-link" });
}

function expectRateLimited(result: ActionResult): void {
  expect(result.init?.status).toBe(429);
  expect(result.data).toEqual({ error: RATE_LIMITED_MESSAGE, intent: "magic-link" });
  expect(result.data).not.toHaveProperty("magicLinkSent");
}

describe("/signin magic-link production throttle", () => {
  it("allows five requests per IP and endpoint across emails, returns 429 on the sixth and resets for a different IP or after 60 seconds", async () => {
    const ip = "198.51.100.10";
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const email = `person-${attempt}@example.com`;
      expectSent(await runAction({ intent: "magic-link", email }, { ip }), email);
    }
    expect(transport.sendMail).toHaveBeenCalledTimes(5);

    expectRateLimited(
      await runAction({ intent: "magic-link", email: "sixth@example.com" }, { ip }),
    );
    expect(transport.sendMail).toHaveBeenCalledTimes(5);

    const otherIpEmail = "other-ip@example.com";
    expectSent(
      await runAction({ intent: "magic-link", email: otherIpEmail }, { ip: "198.51.100.11" }),
      otherIpEmail,
    );
    vi.setSystemTime(new Date("2026-08-09T00:01:01.000Z"));
    const afterWindowEmail = "after-window@example.com";
    expectSent(
      await runAction({ intent: "magic-link", email: afterWindowEmail }, { ip }),
      afterWindowEmail,
    );
    expect(transport.sendMail).toHaveBeenCalledTimes(7);
  });

  it("registered and unregistered addresses have identical limits and 429 status, data and messages", async () => {
    const registered = "registered@example.com";
    const seeded = await runAction(
      { intent: "signup", email: registered, password: "long-enough-password-1" },
      { ip: "198.51.100.20" },
    );
    expect(seeded.data?.verificationSent).toBe(true);
    expect(
      (await t.db.select({ email: candidateAuthUsers.email }).from(candidateAuthUsers))[0]?.email,
    ).toBe(registered);
    transport.sendMail.mockClear();

    const exerciseBucket = async (email: string, ip: string) => {
      const allowed: ActionResult[] = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        allowed.push(await runAction({ intent: "magic-link", email }, { ip }));
      }
      return { allowed, refused: await runAction({ intent: "magic-link", email }, { ip }) };
    };
    const registeredBucket = await exerciseBucket(registered, "198.51.100.21");
    const unregistered = "unregistered@example.com";
    const unregisteredBucket = await exerciseBucket(unregistered, "198.51.100.22");

    const normalize = (result: ActionResult, email: string) =>
      JSON.stringify({ status: result.init?.status ?? 200, data: result.data }).replaceAll(
        email,
        "<typed>",
      );
    expect(registeredBucket.allowed.map((result) => normalize(result, registered))).toEqual(
      unregisteredBucket.allowed.map((result) => normalize(result, unregistered)),
    );
    expect(normalize(registeredBucket.refused, registered)).toBe(
      normalize(unregisteredBucket.refused, unregistered),
    );
    expectRateLimited(registeredBucket.refused);
    expectRateLimited(unregisteredBucket.refused);
    expect(transport.sendMail).toHaveBeenCalledTimes(10);
  });

  it("preserves the forwarded public origin, callbackURL, locale and cookie through the handler and email", async () => {
    const email = "public-origin@example.com";
    const result = await runAction(
      { intent: "magic-link", email, returnTo: "/decisions?tab=log" },
      {
        ip: "198.51.100.30",
        locale: "en",
        localeCookie: "zh-Hant",
        publicHost: "jobs.example.test",
      },
    );
    expectSent(result, email);
    const mail = transport.sendMail.mock.calls[0]?.[0] as
      | { subject?: string; text?: string }
      | undefined;
    expect(mail?.subject).toBe("以電子郵件連結登入");
    const link = mail?.text?.match(/https?:\/\/\S+/)?.[0];
    expect(link).toBeDefined();
    const verifyUrl = new URL(link as string);
    expect(verifyUrl.origin).toBe("https://jobs.example.test");
    expect(verifyUrl.pathname).toBe("/api/auth/magic-link/verify");
    expect(verifyUrl.searchParams.get("callbackURL")).toBe("/decisions?tab=log");
  });
});
