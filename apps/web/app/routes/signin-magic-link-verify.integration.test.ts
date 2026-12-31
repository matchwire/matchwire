import { observeAuth } from "../testing/auth-attempts";
import { createHash } from "node:crypto";
import {
  candidateAuthUsers,
  candidateAuthVerifications,
  closeDb,
  organizations,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { betterAuth } from "better-auth";
import { notLike } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { candidateAuthOptions } from "../auth/candidate.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loader as apiAuthLoader } from "./api-auth";
import { action } from "./signin";
import { loader as welcomeLoader } from "./welcome";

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
  // The magic-link plugin builds its verify URL from the public-origin pin.
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost");
  transport.sendMail.mockClear();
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

/** Send a magic link through the real /signin action and return the mailed verify URL. */
async function sendMagicLink(email: string, returnTo?: string): Promise<URL> {
  const sent = await runAction({
    intent: "magic-link",
    email,
    ...(returnTo === undefined ? {} : { returnTo }),
  });
  expect(sent.data?.magicLinkSent).toBe(true);
  const calls = transport.sendMail.mock.calls;
  const mail = calls[calls.length - 1]?.[0];
  const url = String(mail?.text ?? "").match(/https?:\/\/\S+/)?.[0];
  if (url === undefined) throw new Error("no link found in the last captured mail");
  return new URL(url);
}

type Landing = { location: URL; setCookie: string };

function landingOf(landed: Response): Landing {
  expect([302, 307]).toContain(landed.status);
  return {
    location: new URL(landed.headers.get("location") ?? "", "http://localhost"),
    setCookie: landed.headers.get("set-cookie") ?? "",
  };
}

/** GET the link like a mail client would — through the route loader; return the redirect + its cookies. */
async function verifyOf(link: string): Promise<Landing> {
  const landed = await apiAuthLoader({
    request: new Request(link, { redirect: "manual" }),
    context: new RouterContextProvider(),
    params: { "*": "magic-link/verify" },
  } as never);
  if (!(landed instanceof Response)) throw new Error("verify did not produce a Response");
  return landingOf(landed);
}

async function runWelcome(url: URL, setCookie: string): Promise<unknown> {
  const request = new Request(url, {
    headers: {
      "accept-language": "en",
      cookie: setCookie
        .split(",")
        .map((value) => value.split(";")[0])
        .join("; "),
    },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      result = await welcomeLoader({ request, context, params: {} } as never);
    } catch (thrown) {
      result = thrown;
    }
    return new Response(null);
  });
  return result;
}

describe("submission body wiring", () => {
  it("the verification URL carries three callbacks that all preserve the submitted returnTo", async () => {
    const link = await sendMagicLink("wiring@example.com", "/decisions?tab=log");
    expect(link.pathname).toBe("/api/auth/magic-link/verify");
    expect(link.searchParams.get("callbackURL")).toBe("/decisions?tab=log");
    const newUserCallback = new URL(
      link.searchParams.get("newUserCallbackURL") ?? "",
      "http://localhost",
    );
    expect(newUserCallback.pathname).toBe("/welcome");
    expect(newUserCallback.searchParams.get("claim")).toBeTruthy();
    expect(newUserCallback.searchParams.get("returnTo")).toBe("/decisions?tab=log");
    expect(link.searchParams.get("errorCallbackURL")).toBe(
      `/signin?returnTo=${encodeURIComponent("/decisions?tab=log")}`,
    );
  });

  it("without returnTo uses the three plain destinations /, /welcome and /signin", async () => {
    const link = await sendMagicLink("bare@example.com");
    expect(link.searchParams.get("callbackURL")).toBe("/");
    const newUserCallback = new URL(
      link.searchParams.get("newUserCallbackURL") ?? "",
      "http://localhost",
    );
    expect(newUserCallback.pathname).toBe("/welcome");
    expect(newUserCallback.searchParams.get("claim")).toBeTruthy();
    expect(link.searchParams.get("errorCallbackURL")).toBe("/signin");
  });
});

describe("explicit destination for newly created accounts", () => {
  it("verification for an unregistered address redirects with 302 to /welcome with returnTo, issues a session and creates an emailVerified user", async () => {
    const email = "first-time@example.com";
    const link = await sendMagicLink(email, "/decisions?tab=log");

    const { location, setCookie } = await verifyOf(link.toString());

    expect(location.pathname).toBe("/welcome");
    expect(location.searchParams.get("returnTo")).toBe("/decisions?tab=log");
    // Landed signed in: the session cookie is already on the redirect.
    expect(setCookie).toContain("mw-cand.session_token=");
    // Creation happened at verify — mailbox ownership proven — and the
    // address needs no separate confirmation round.
    const users = await t.db
      .select({ email: candidateAuthUsers.email, emailVerified: candidateAuthUsers.emailVerified })
      .from(candidateAuthUsers);
    expect(users).toEqual([{ email, emailVerified: true }]);
    // The welcome proof is tied to account creation, not to the browser that
    // requested the mail: only the verify response's session cookie is needed.
    const welcome = (await runWelcome(location, setCookie)) as { data?: { email?: string } };
    expect(welcome.data?.email).toBe(email);
    // A replay of the same landing no longer re-asserts the creation — and it
    // resumes the carried deep link rather than the home (`/`) fallback.
    const replay = await runWelcome(location, setCookie);
    expect(replay).toBeInstanceOf(Response);
    expect((replay as Response).headers.get("location")).toBe("/decisions?tab=log");
  });
});

describe("existing user destination", () => {
  it("verification for a registered address redirects with 302 to returnTo ?? / and skips /welcome", async () => {
    const email = "returning@example.com";
    const observed = await observeAuth();
    // Register through the same passwordless path: the first verify creates.
    const first = await verifyOf((await sendMagicLink(email)).toString());
    expect(first.location.pathname).toBe("/welcome");
    expect(observed.prepared).toHaveLength(1);
    expect(observed.calls.map((c) => c.event)).toEqual(["candidate_created"]);
    expect(observed.calls[0]?.operation).toBe(observed.prepared[0]);
    expect(observed.preparedAt[0]).toBeLessThanOrEqual(
      Date.parse(observed.calls[0]?.writtenAt ?? ""),
    );

    const bare = await verifyOf((await sendMagicLink(email)).toString());
    expect(bare.location.pathname).toBe("/");
    expect(bare.setCookie).toContain("mw-cand.session_token=");
    expect(observed.starts).toEqual([]);
    expect(observed.prepared).toHaveLength(2);
    expect(observed.calls.map((c) => c.event)).toEqual(["candidate_created", "login"]);
    expect(observed.calls[1]?.operation).toBe(observed.prepared[1]);

    // Even though the mailed verify URL exposes its new-user callback, a
    // returning account predates that signed claim and cannot force the
    // creation-success surface by navigating there directly.
    const maliciousLink = await sendMagicLink(email);
    const maliciousCallback = new URL(
      maliciousLink.searchParams.get("newUserCallbackURL") ?? "",
      "http://localhost",
    );
    const returning = await verifyOf(maliciousLink.toString());
    const refusedWelcome = await runWelcome(maliciousCallback, returning.setCookie);
    expect(refusedWelcome).toBeInstanceOf(Response);
    expect((refusedWelcome as Response).headers.get("location")).toBe("/");

    const deepLinked = await verifyOf(
      (await sendMagicLink(email, "/decisions?tab=log")).toString(),
    );
    expect(deepLinked.location.pathname).toBe("/decisions");
    expect(deepLinked.location.searchParams.get("tab")).toBe("log");

    // Still exactly one user — the sends and verifies created nothing new.
    const users = await t.db.select({ email: candidateAuthUsers.email }).from(candidateAuthUsers);
    expect(users).toEqual([{ email }]);
  });
});

describe("single-use links", () => {
  it("a second GET after verification redirects with 302 to /signin with returnTo and error=INVALID_TOKEN", async () => {
    const link = await sendMagicLink("single-use@example.com", "/decisions?tab=log");
    const first = await verifyOf(link.toString());
    expect(first.location.pathname).toBe("/welcome");

    const reGet = await verifyOf(link.toString());
    expect(reGet.location.pathname).toBe("/signin");
    expect(reGet.location.searchParams.get("error")).toBe("INVALID_TOKEN");
    expect(reGet.location.searchParams.get("returnTo")).toBe("/decisions?tab=log");
    // The failure landing never carries the verification-family
    // discriminator — /signin maps it to the magic-link copy (AC3).
    expect(reGet.location.searchParams.get("verified")).toBeNull();
    // No session rides an error landing.
    expect(reGet.setCookie).not.toContain("mw-cand.session_token=");
  });

  it("invalid tokens use the same destination and error code as consumed tokens", async () => {
    const link = await sendMagicLink("tampered@example.com", "/decisions?tab=log");
    link.searchParams.set("token", `${link.searchParams.get("token") ?? ""}x`);

    const { location } = await verifyOf(link.toString());
    expect(location.pathname).toBe("/signin");
    expect(location.searchParams.get("error")).toBe("INVALID_TOKEN");
    expect(location.searchParams.get("returnTo")).toBe("/decisions?tab=log");
    // The tampered verify created nothing.
    const users = await t.db.select({ id: candidateAuthUsers.id }).from(candidateAuthUsers);
    expect(users).toHaveLength(0);
  });
});

describe("token hashes at rest (GHSA-965c-763c-88jm)", () => {
  /** The magic-link rows alone — the send action also mints a `welcome:` claim row. */
  async function storedMagicLinkIdentifiers(): Promise<string[]> {
    const rows = await t.db
      .select({ identifier: candidateAuthVerifications.identifier })
      .from(candidateAuthVerifications)
      .where(notLike(candidateAuthVerifications.identifier, "welcome:%"));
    return rows.map((row) => row.identifier);
  }

  it("the verification identifier stores the emailed token's base64url SHA-256 digest and the link verifies successfully", async () => {
    const link = await sendMagicLink("hashed-store@example.com", "/decisions?tab=log");
    const token = link.searchParams.get("token") ?? "";
    expect(token.length).toBeGreaterThan(0);

    // The direct proof of the mitigation: the row never holds the mailed
    // token, so an OAuth `state` row (plain by construction) can no longer be
    // presented as a magic-link token.
    const stored = await storedMagicLinkIdentifiers();
    expect(stored).toHaveLength(1);
    expect(stored[0]).not.toBe(token);
    expect(stored[0]).toBe(
      `magic-link:${createHash("sha256").update(token, "utf8").digest("base64url")}`,
    );

    // And the plugin's own send/verify pair still round-trips through it.
    const { location, setCookie } = await verifyOf(link.toString());
    expect(location.pathname).toBe("/welcome");
    expect(setCookie).toContain("mw-cand.session_token=");
    expect(await storedMagicLinkIdentifiers()).toEqual([]);
  });

  it("verification rejects legacy plaintext token identifiers without creating a session or user", async () => {
    const token = "plain-stored-token-0123456789abcdef";
    await t.db.insert(candidateAuthVerifications).values({
      identifier: token,
      value: JSON.stringify({ email: "plain-row@example.com" }),
      expiresAt: new Date(Date.now() + 5 * 60_000),
    });
    const params = new URLSearchParams({
      token,
      callbackURL: "/",
      newUserCallbackURL: "/welcome",
      errorCallbackURL: "/signin",
    });

    const { location, setCookie } = await verifyOf(
      `http://localhost/api/auth/magic-link/verify?${params.toString()}`,
    );

    expect(location.pathname).toBe("/signin");
    expect(location.searchParams.get("error")).toBe("INVALID_TOKEN");
    expect(setCookie).not.toContain("mw-cand.session_token=");
    expect(await t.db.select({ id: candidateAuthUsers.id }).from(candidateAuthUsers)).toHaveLength(
      0,
    );
    // The plain row is simply never matched — it stays, unconsumed.
    expect(await storedMagicLinkIdentifiers()).toEqual([token]);
  });
});

function expectSignedInWelcomeLanding(created: Landing) {
  expect(created.location.pathname).toBe("/welcome");
  expect(created.location.searchParams.get("claim")).toBeTruthy();
  expect(created.location.searchParams.get("returnTo")).toBe("/decisions?tab=log");
  expect(created.setCookie).toContain("mw-cand.session_token=");
}

function expectSignedInDeepLinkLanding(returning: Landing) {
  expect(returning.location.pathname).toBe("/decisions");
  expect(returning.location.search).toBe("?tab=log");
  expect(returning.setCookie).toContain("mw-cand.session_token=");
}

function expectEntranceLandingWithErrorCode(failed: Landing) {
  expect(failed.location.pathname).toBe("/signin");
  expect(failed.location.searchParams.get("returnTo")).toBe("/decisions?tab=log");
  expect(failed.location.searchParams.get("error")).toBe("INVALID_TOKEN");
  expect(failed.setCookie).not.toContain("mw-cand.session_token=");
}

describe("verification with checks enabled (better-auth 1.7)", () => {
  // Enable callback validation explicitly because the test environment skips it by default.
  function strictAuth() {
    const options = candidateAuthOptions(t.db);
    return betterAuth({
      ...options,
      advanced: { ...options.advanced, disableOriginCheck: false },
    });
  }
  // One instance per test, not per file: the options read the mailer env
  // this file stubs per test, and without it the magic-link plugin is not
  // mounted at all (the verify route would 404).
  let strict: ReturnType<typeof strictAuth>;
  beforeEach(() => {
    strict = strictAuth();
  });

  async function rawVerify(link: URL): Promise<Landing> {
    return landingOf(await strict.handler(new Request(link, { redirect: "manual" })));
  }

  it("plain email links redirect with 302 for new, existing and tampered cases and nested returnTo passes validation (AC2)", async () => {
    const email = "strict-nested@example.com";
    // (a) The first-time address is created and lands on /welcome with the
    // deep link, signed in — the nested returnTo (`?` inside the query)
    // passes the plugin's callback check as mailed.
    const created = await rawVerify(await sendMagicLink(email, "/decisions?tab=log"));
    expectSignedInWelcomeLanding(created);

    // (b) The registered address lands straight on the deep link.
    const returning = await rawVerify(await sendMagicLink(email, "/decisions?tab=log"));
    expectSignedInDeepLinkLanding(returning);

    // (c) A tampered token lands on the entrance with the deep link and the
    // single error code.
    const tampered = await sendMagicLink(email, "/decisions?tab=log");
    tampered.searchParams.set("token", `${tampered.searchParams.get("token") ?? ""}x`);
    const failed = await rawVerify(tampered);
    expectEntranceLandingWithErrorCode(failed);
  });

  it("preserves the exact bytes of a percent-encoded returnTo (/search?q=%E6%97%A5) at the destination (AC3)", async () => {
    const email = "strict-search@example.com";
    const search = "/search?q=%E6%97%A5";

    // The first-time address lands on /welcome with the escapes exactly as
    // the entrance minted them — never the decoded bytes.
    const created = await rawVerify(await sendMagicLink(email, search));
    expect(created.location.pathname).toBe("/welcome");
    expect(created.location.searchParams.get("returnTo")).toBe(search);

    // The registered address lands on the search face the same way.
    const returning = await rawVerify(await sendMagicLink(email, search));
    expect(`${returning.location.pathname}${returning.location.search}`).toBe(search);

    const tampered = await sendMagicLink(email, search);
    tampered.searchParams.set("token", `${tampered.searchParams.get("token") ?? ""}x`);
    const failed = await rawVerify(tampered);
    expect(failed.location.pathname).toBe("/signin");
    expect(failed.location.searchParams.get("returnTo")).toBe(search);
    expect(failed.location.searchParams.get("error")).toBe("INVALID_TOKEN");
  });
});
