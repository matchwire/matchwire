import { observeAuth } from "../testing/auth-attempts";
import { candidateAuthUsers, closeDb, organizations, recordEmailSuppression } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action } from "./signin";

const transport = vi.hoisted(() => {
  const sendMail = vi.fn(async (): Promise<unknown> => ({ messageId: "stub" }));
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
  // The magic-link plugin builds its verify URL from the public-origin pin.
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

type ActionResult = { init?: { status?: number } | null; data?: Record<string, unknown> };

async function runAction(fields: Record<string, string>): Promise<ActionResult> {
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
  return result as ActionResult;
}

describe("magic link delivery prevents account enumeration", () => {
  it("registered and unregistered responses are byte-identical except for the sentTo input echo", async () => {
    const registered = "registered@example.com";
    const unregistered = "unregistered@example.com";
    // Seed the registered account through the sign-up action (the
    // verification mail rides the succeeding mocked transport).
    const seeded = await runAction({
      intent: "signup",
      email: registered,
      password: "long-enough-password-1",
    });
    expect(seeded.data?.verificationSent).toBe(true);
    // Premise made real: exactly one auth user exists — the registered one.
    const users = await t.db.select({ email: candidateAuthUsers.email }).from(candidateAuthUsers);
    expect(users.map((row) => row.email)).toEqual([registered]);

    const sentToRegistered = await runAction({ intent: "magic-link", email: registered });
    const sentToUnregistered = await runAction({ intent: "magic-link", email: unregistered });

    expect(sentToRegistered.data?.magicLinkSent).toBe(true);
    expect(sentToRegistered.data?.sentTo).toBe(registered);
    expect(sentToUnregistered.data?.magicLinkSent).toBe(true);
    expect(sentToUnregistered.data?.sentTo).toBe(unregistered);

    // Byte-identical modulo the typed input: status, key order, values.
    const normalize = (result: ActionResult, typed: string): string =>
      JSON.stringify({ status: result.init?.status ?? null, data: result.data }).replaceAll(
        typed,
        "<typed>",
      );
    expect(normalize(sentToRegistered, registered)).toBe(
      normalize(sentToUnregistered, unregistered),
    );

    // The send is attempted for BOTH addresses (sign-up verification + two
    // magic links) — existence never short-circuits the transport.
    expect(transport.sendMail).toHaveBeenCalledTimes(3);
    // The unregistered SEND creates no account; creation stays on verify.
    const after = await t.db.select({ email: candidateAuthUsers.email }).from(candidateAuthUsers);
    expect(after.map((row) => row.email)).toEqual([registered]);
  });

  it("responses remain byte-identical with returnTo, newUserCallbackURL and errorCallbackURL", async () => {
    const registered = "registered-deeplink@example.com";
    const unregistered = "unregistered-deeplink@example.com";
    const seeded = await runAction({
      intent: "signup",
      email: registered,
      password: "long-enough-password-1",
    });
    expect(seeded.data?.verificationSent).toBe(true);

    // The three callback URLs derive from returnTo alone — never from
    // account state — so the response invariant must survive the new body
    // parameters untouched.
    const returnTo = "/decisions?tab=log";
    const sentToRegistered = await runAction({ intent: "magic-link", email: registered, returnTo });
    const sentToUnregistered = await runAction({
      intent: "magic-link",
      email: unregistered,
      returnTo,
    });

    const normalize = (result: ActionResult, typed: string): string =>
      JSON.stringify({ status: result.init?.status ?? null, data: result.data }).replaceAll(
        typed,
        "<typed>",
      );
    expect(normalize(sentToRegistered, registered)).toBe(
      normalize(sentToUnregistered, unregistered),
    );
  });
});

describe("verification resend prevents account enumeration", () => {
  it("unverified, verified and unknown addresses get byte-identical responses except for sentTo and only unverified accounts receive email", async () => {
    const pending = "pending@example.com";
    const verified = "verified@example.com";
    const unregistered = "unregistered@example.com";
    for (const email of [pending, verified]) {
      const seeded = await runAction({ intent: "signup", email, password: "long-enough-pw-1" });
      expect(seeded.data?.verificationSent).toBe(true);
    }
    await t.db
      .update(candidateAuthUsers)
      .set({ emailVerified: true })
      .where(eq(candidateAuthUsers.email, verified));
    transport.sendMail.mockClear();

    const { starts, calls } = await observeAuth();
    const toPending = await runAction({ intent: "resend-verification", email: pending });
    const toVerified = await runAction({ intent: "resend-verification", email: verified });
    const toUnregistered = await runAction({ intent: "resend-verification", email: unregistered });

    expect(starts).toEqual([]);
    expect(calls).toEqual([]);
    expect(toPending.data?.verificationSent).toBe(true);
    expect(toPending.data?.sentTo).toBe(pending);

    // Byte-identical modulo the typed input: status, key order, values —
    // better-auth's own 500ms constant-time floor hides even the timing.
    const normalize = (result: ActionResult, typed: string): string =>
      JSON.stringify({ status: result.init?.status ?? null, data: result.data }).replaceAll(
        typed,
        "<typed>",
      );
    expect(normalize(toVerified, verified)).toBe(normalize(toPending, pending));
    expect(normalize(toUnregistered, unregistered)).toBe(normalize(toPending, pending));

    // The REAL send happened only for the registered-unverified address —
    // a response-invisible difference.
    expect(transport.sendMail).toHaveBeenCalledTimes(1);
  });

  it("suppressed addresses fail the precheck with 400 regardless of registration without claiming delivery (ADR-0124)", async () => {
    await recordEmailSuppression(t.db, {
      email: "bounced@example.com",
      reason: "hard_bounce",
      source: "resend",
      eventAt: new Date(),
    });
    transport.sendMail.mockClear();

    const result = await runAction({ intent: "resend-verification", email: "bounced@example.com" });

    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe(
      "We currently can't deliver email to this address, because a delivery failure or a spam report was recorded. Use another email address or a social log-in, or contact support.",
    );
    expect(result.data).not.toHaveProperty("verificationSent");
    expect(transport.sendMail).not.toHaveBeenCalled();
  });
});
