import { closeDb, organizations } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action as resetPasswordAction } from "./reset-password";
import { action as signinAction } from "./signin";

/**
 * Auth mail actions against a REAL better-auth instance whose SMTP transport
 * fails: every send path answers with the retryable `auth:errors.mailFailed`
 * 502 through the normal error banner — never a fake "sent". This covers the
 * hook-rethrow path (magic link) AND the send paths whose rejection
 * better-auth awaits but log-and-drops (sign-up verification, reset request).
 *
 * A separate file from signin.integration.test.ts on purpose: the candidate
 * auth instance is module-cached with its SMTP configuration baked in —
 * every case here needs the SMTP-ON instance, while the returnTo suite there
 * seeds accounts with SMTP off.
 */

const transport = vi.hoisted(() => {
  const sendMail = vi.fn(async (): Promise<unknown> => {
    throw Object.assign(new Error("Greeting never received"), {
      code: "ETIMEDOUT",
      command: "CONN",
    });
  });
  return { sendMail, createTransport: vi.fn(() => ({ sendMail })) };
});
vi.mock("nodemailer", () => ({ createTransport: transport.createTransport }));

const MAIL_FAILED_MESSAGE = "The email could not be sent. Please try again later.";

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
  // The magic-link plugin builds its verify URL from the public-origin pin.
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

type ActionResult = { init?: { status?: number }; data?: Record<string, unknown> };

async function runAction(
  action: (args: never) => unknown,
  url: string,
  fields: Record<string, string>,
): Promise<ActionResult> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(url, {
    method: "POST",
    body: form,
    headers: { "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as never);
    return new Response(null);
  });
  return result as ActionResult;
}

describe("auth actions show a retryable 502 banner when SMTP is unreachable", () => {
  it("magic link requests return 502 and mailFailed without magicLinkSent", async () => {
    const result = await runAction(signinAction, "http://localhost/signin", {
      intent: "magic-link",
      email: "person@example.com",
    });
    expect(result.init?.status).toBe(502);
    expect(result.data?.error).toBe(MAIL_FAILED_MESSAGE);
    expect(result.data).not.toHaveProperty("magicLinkSent");
    expect(transport.sendMail).toHaveBeenCalled();
  });

  it("signup verification email failure returns 502 and mailFailed without verificationSent", async () => {
    const result = await runAction(signinAction, "http://localhost/signin", {
      intent: "signup",
      email: "signup-mail-fail@example.com",
      password: "long-enough-password-1",
    });
    expect(result.init?.status).toBe(502);
    expect(result.data?.error).toBe(MAIL_FAILED_MESSAGE);
    expect(result.data).not.toHaveProperty("verificationSent");
  });

  it("verification email resend failure returns 502 and mailFailed without verificationSent", async () => {
    // Seed a registered-unverified account (the only state whose resend
    // reaches the transport): better-auth creates the user before its
    // sign-up verification mail dies on the dead SMTP.
    const seeded = await runAction(signinAction, "http://localhost/signin", {
      intent: "signup",
      email: "resend-mail-fail@example.com",
      password: "long-enough-password-1",
    });
    expect(seeded.init?.status).toBe(502);

    const result = await runAction(signinAction, "http://localhost/signin", {
      intent: "resend-verification",
      email: "resend-mail-fail@example.com",
    });
    expect(result.init?.status).toBe(502);
    expect(result.data?.error).toBe(MAIL_FAILED_MESSAGE);
    expect(result.data).not.toHaveProperty("verificationSent");
  });

  it("/reset-password email requests return 502 and mailFailed without requestSent", async () => {
    // Seed the account through the sign-up action: better-auth creates the
    // user before the verification mail dies, so the 502 here still leaves a
    // resettable account behind.
    const seeded = await runAction(signinAction, "http://localhost/signin", {
      intent: "signup",
      email: "reset-mail-fail@example.com",
      password: "long-enough-password-1",
    });
    expect(seeded.init?.status).toBe(502);

    const result = await runAction(resetPasswordAction, "http://localhost/reset-password", {
      intent: "request",
      email: "reset-mail-fail@example.com",
    });
    expect(result.init?.status).toBe(502);
    expect(result.data?.error).toBe(MAIL_FAILED_MESSAGE);
    expect(result.data).not.toHaveProperty("requestSent");
  });
});
