import {
  closeDb,
  legalAcceptances,
  organizations,
  persons,
  recordEmailSuppression,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./signin";

/**
 * /signin against a REAL suppression ledger (ADR-0124): a hard-bounced or
 * complaining address is told `auth:errors.emailSuppressed` via the normal
 * error banner — never a silent send-and-lose, never the bounce/complaint
 * detail, and the pre-flight answers BEFORE better-auth is touched.
 */

const SUPPRESSED_MESSAGE =
  "We currently can't deliver email to this address, because a delivery failure or a spam report was recorded. Use another email address or a social log-in, or contact support.";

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
  vi.stubEnv("MW_SMTP_URL", "smtp://localhost:2525");
  vi.stubEnv("MW_SMTP_FROM", "matchwire <auth@example.com>");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function runAction(fields: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/signin", {
    method: "POST",
    body: form,
    headers: { "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result as { init?: { status?: number }; data?: { error?: string } };
}

async function suppress(email: string): Promise<void> {
  await recordEmailSuppression(t.db, {
    email,
    reason: "hard_bounce",
    source: "resend",
    eventAt: new Date(),
  });
}

describe("sign-in with a suppressed address (AC15)", () => {
  it("magic link requests display auth:errors.emailSuppressed without raw values or detailed reasons", async () => {
    await suppress("bounced@example.com");
    const result = await runAction({ intent: "magic-link", email: "Bounced@example.com" });
    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe(SUPPRESSED_MESSAGE);
    expect(result.data?.error).not.toContain("hard_bounce");
    expect(result.data?.error).not.toContain("bounce");
  });

  it("signup requiring SMTP verification rejects with the same message", async () => {
    await suppress("bounced@example.com");
    const result = await runAction({
      intent: "signup",
      email: "bounced@example.com",
      password: "long-enough-password-1",
    });
    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe(SUPPRESSED_MESSAGE);
  });
});

/**
 * Deep-link restoration: a validated candidate returnTo replaces the fixed
 * home (`/`) landing on password sign-in and on the already-signed-in loader;
 * staff-realm targets, external URLs, and the entrance itself fall back.
 */
describe("returnTo — restoration and refusals", () => {
  const PASSWORD = "long-enough-password-1";

  /** SMTP off: sign-up needs no verification mail and signs straight in. */
  async function seedAccount(email: string): Promise<Response> {
    vi.stubEnv("MW_SMTP_URL", "");
    vi.stubEnv("MW_SMTP_FROM", "");
    await t.db.insert(organizations).values({ name: "Receiving Organization" });
    const signedUp = await runAction({
      intent: "signup",
      email,
      password: PASSWORD,
    });
    expect(signedUp).toBeInstanceOf(Response);
    return signedUp as unknown as Response;
  }

  async function runLoader(url: string, cookie: string): Promise<unknown> {
    const request = new Request(url, { headers: { "accept-language": "en", cookie } });
    const context = new RouterContextProvider();
    let result: unknown;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      try {
        result = await loader({ request, context, params: {} } as unknown as Parameters<
          typeof loader
        >[0]);
      } catch (thrown) {
        result = thrown;
      }
      return new Response(null);
    });
    return result;
  }

  it("successful password sign-in returns to the validated returnTo including query parameters", async () => {
    await seedAccount("deep1@example.com");
    const result = await runAction({
      intent: "signin",
      email: "deep1@example.com",
      password: PASSWORD,
      returnTo: "/decisions?tab=log&page=2",
    });
    expect(result).toBeInstanceOf(Response);
    expect((result as unknown as Response).headers.get("location")).toBe(
      "/decisions?tab=log&page=2",
    );
  });

  it("preserves the home settings deep link /?settings=account", async () => {
    await seedAccount("deep-home@example.com");
    const result = await runAction({
      intent: "signin",
      email: "deep-home@example.com",
      password: PASSWORD,
      returnTo: "/?settings=account",
    });
    expect(result).toBeInstanceOf(Response);
    expect((result as unknown as Response).headers.get("location")).toBe("/?settings=account");
  });

  it("rejects staff realm and external returnTo URLs and redirects home (/)", async () => {
    await seedAccount("deep2@example.com");
    for (const returnTo of ["/org/members", "https://evil.example/decisions"]) {
      const result = await runAction({
        intent: "signin",
        email: "deep2@example.com",
        password: PASSWORD,
        returnTo,
      });
      expect(result).toBeInstanceOf(Response);
      expect((result as unknown as Response).headers.get("location")).toBe("/");
    }
  });

  it("signed-in visits to /signin?returnTo=… use a validated destination or home (/) for invalid values", async () => {
    const signedUp = await seedAccount("deep3@example.com");
    const cookie = signedUp.headers
      .getSetCookie()
      .map((line) => line.split(";")[0] ?? "")
      .join("; ");
    expect(cookie).not.toBe("");

    const restored = await runLoader("http://localhost/signin?returnTo=%2Fconversations", cookie);
    expect(restored).toBeInstanceOf(Response);
    expect((restored as Response).headers.get("location")).toBe("/conversations");

    const refused = await runLoader("http://localhost/signin?returnTo=%2Forg%2Fmembers", cookie);
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).headers.get("location")).toBe("/");
  });
});

describe("the signup form requires no consent in the /signin action (ADR-0201)", () => {
  const PASSWORD = "long-enough-password-1";
  const stubLegalEnv = () => {
    vi.stubEnv("MW_LEGAL_TERMS_URL", "https://legal.example/terms");
    vi.stubEnv("MW_LEGAL_TERMS_VERSION", "rev-initial");
    vi.stubEnv("MW_LEGAL_PRIVACY_URL", "https://legal.example/privacy");
    vi.stubEnv("MW_LEGAL_PRIVACY_VERSION", "rev-initial");
  };

  it("configured signup succeeds without a consent field or ledger entry and signs in immediately without SMTP", async () => {
    stubLegalEnv();
    vi.stubEnv("MW_SMTP_URL", "");
    vi.stubEnv("MW_SMTP_FROM", "");
    const result = await runAction({
      intent: "signup",
      email: "no-box@example.com",
      password: PASSWORD,
    });
    // The creation completes and the sign-in leg redirects; the first gated
    // GET of this session is where the consent face stands (the session
    // gate's own pins live in legal-revision-gate.integration.test.ts).
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).headers.get("location")).toBe("/");
    expect(await t.db.select().from(persons)).toHaveLength(1);
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);
  });
});
