import { closeDb, organizations } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getCandidateAuth } from "../auth/candidate.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action } from "./signin";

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
  // The verification link builds from the public-origin pin.
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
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

function lastMailedLink(): string {
  const calls = transport.sendMail.mock.calls;
  const mail = calls[calls.length - 1]?.[0];
  const url = String(mail?.text ?? "").match(/https?:\/\/\S+/)?.[0];
  if (url === undefined) throw new Error("no link found in the last captured mail");
  return url;
}

/** GET the link like a mail client would and parse the redirect landing. */
async function landingOf(link: string): Promise<URL> {
  const landed = await getCandidateAuth().handler(new Request(link, { redirect: "manual" }));
  expect([302, 307]).toContain(landed.status);
  return new URL(landed.headers.get("location") ?? "", "http://localhost");
}

describe("verification link destination", () => {
  it("GET after signup redirects with 302 to /signin?verified=1 and repeat clicks before expiry reach the same destination", async () => {
    const seeded = await runAction({
      intent: "signup",
      email: "landing@example.com",
      password: "long-enough-password-1",
    });
    expect(seeded.data?.verificationSent).toBe(true);
    expect(seeded.data?.sentTo).toBe("landing@example.com");
    const link = lastMailedLink();
    expect(link).toContain("/verify-email");

    const location = await landingOf(link);
    expect(location.pathname).toBe("/signin");
    expect(location.searchParams.get("verified")).toBe("1");
    expect(location.searchParams.get("error")).toBeNull();

    // AC5: the token is a stateless, non-consumed JWT — a re-click within
    // its window lands identically, never on an error.
    const reclick = await landingOf(link);
    expect(reclick.pathname).toBe("/signin");
    expect(reclick.searchParams.get("verified")).toBe("1");
    expect(reclick.searchParams.get("error")).toBeNull();
  });
});

describe("failed verification link destination", () => {
  it("tampered tokens add error=INVALID_TOKEN and expired tokens add error=TOKEN_EXPIRED alongside verified=1", async () => {
    await runAction({
      intent: "signup",
      email: "failure@example.com",
      password: "long-enough-password-1",
    });
    const link = lastMailedLink();

    const tampered = new URL(link);
    tampered.searchParams.set("token", `${tampered.searchParams.get("token") ?? ""}x`);
    const invalid = await landingOf(tampered.toString());
    expect(invalid.pathname).toBe("/signin");
    expect(invalid.searchParams.get("verified")).toBe("1");
    expect(invalid.searchParams.get("error")).toBe("INVALID_TOKEN");

    // Date-only mock, no fake timers (the integration lane's frozen-clock
    // escape, ADR-0140(b)): the JWT carries a 1-hour exp, so one hour and a
    // minute later the untouched link must land as TOKEN_EXPIRED.
    vi.setSystemTime(new Date(Date.now() + (3600 + 60) * 1000));
    const expired = await landingOf(link);
    expect(expired.pathname).toBe("/signin");
    expect(expired.searchParams.get("verified")).toBe("1");
    expect(expired.searchParams.get("error")).toBe("TOKEN_EXPIRED");
  });
});

describe("automatic verification resend destination", () => {
  it("an unverified sign-in attempt returns 403 and resends a link to /signin?verified=1", async () => {
    await runAction({
      intent: "signup",
      email: "recovery@example.com",
      password: "long-enough-password-1",
    });
    transport.sendMail.mockClear();

    const refused = await runAction({
      intent: "signin",
      email: "recovery@example.com",
      password: "long-enough-password-1",
    });
    expect(refused.init?.status).toBe(403);
    expect(refused.data?.error).toBe(
      "Your email address has not been verified yet. Open the confirmation link in your inbox.",
    );
    expect(transport.sendMail).toHaveBeenCalledTimes(1);

    const location = await landingOf(lastMailedLink());
    expect(location.pathname).toBe("/signin");
    expect(location.searchParams.get("verified")).toBe("1");
    expect(location.searchParams.get("error")).toBeNull();
  });

  it("verification preserves returnTo from the sign-in attempt", async () => {
    await runAction({
      intent: "signup",
      email: "deeplink@example.com",
      password: "long-enough-password-1",
    });
    transport.sendMail.mockClear();

    const refused = await runAction({
      intent: "signin",
      email: "deeplink@example.com",
      password: "long-enough-password-1",
      returnTo: "/decisions?tab=log",
    });
    expect(refused.init?.status).toBe(403);

    const location = await landingOf(lastMailedLink());
    expect(location.pathname).toBe("/signin");
    expect(location.searchParams.get("verified")).toBe("1");
    expect(location.searchParams.get("returnTo")).toBe("/decisions?tab=log");
  });
});

describe("returnTo propagation through signup and resend", () => {
  it("signup verification links land on /signin?verified=1 with returnTo preserved", async () => {
    const seeded = await runAction({
      intent: "signup",
      email: "signup-deeplink@example.com",
      password: "long-enough-password-1",
      returnTo: "/decisions?tab=log",
    });
    expect(seeded.data?.verificationSent).toBe(true);

    const location = await landingOf(lastMailedLink());
    expect(location.pathname).toBe("/signin");
    expect(location.searchParams.get("verified")).toBe("1");
    expect(location.searchParams.get("returnTo")).toBe("/decisions?tab=log");
  });

  it("resend-verification also sends a link that preserves returnTo", async () => {
    await runAction({
      intent: "signup",
      email: "resend-deeplink@example.com",
      password: "long-enough-password-1",
    });
    transport.sendMail.mockClear();

    const resent = await runAction({
      intent: "resend-verification",
      email: "resend-deeplink@example.com",
      returnTo: "/decisions?tab=log",
    });
    expect(resent.data?.verificationSent).toBe(true);
    expect(transport.sendMail).toHaveBeenCalledTimes(1);

    const location = await landingOf(lastMailedLink());
    expect(location.pathname).toBe("/signin");
    expect(location.searchParams.get("verified")).toBe("1");
    expect(location.searchParams.get("returnTo")).toBe("/decisions?tab=log");
  });
});
