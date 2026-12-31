import { observeAuth } from "../testing/auth-attempts";
import { randomUUID } from "node:crypto";
import {
  closeDb,
  hashOrgSignupToken,
  organizations,
  orgSignupRequests,
  persons,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mailer = vi.hoisted(() => ({
  sendAuthMail: vi.fn(async (_mail: { to: string; subject: string; text: string }) => undefined),
  configured: true,
}));

vi.mock("../auth/mailer.server", () => ({
  isMailerConfigured: () => mailer.configured,
  sendAuthMail: mailer.sendAuthMail,
}));

import { renderAuthMail } from "../auth/auth-mail-renderer.server";
import { resetOrgSignupRateLimiters } from "../auth/org-signup.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loader as signinLoader } from "./org-signin";
import { action, loader } from "./org-signup";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

let t: TestDb;
let previousUrl: string | undefined;
let previousFlag: string | undefined;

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
  vi.clearAllMocks();
  mailer.configured = true;
  previousFlag = process.env.MW_ORG_SELF_SIGNUP;
  process.env.MW_ORG_SELF_SIGNUP = "true";
  resetOrgSignupRateLimiters();
  await truncateAll(t.db);
});
afterEach(() => {
  if (previousFlag === undefined) delete process.env.MW_ORG_SELF_SIGNUP;
  else process.env.MW_ORG_SELF_SIGNUP = previousFlag;
});

interface DataResult {
  data?: Record<string, unknown>;
  init?: { status?: number } | null;
}

const statusOf = (r: unknown) => (r as DataResult).init?.status;
const payloadOf = (r: unknown) => (r as DataResult).data ?? (r as Record<string, unknown>);

async function runLoader(): Promise<unknown> {
  const request = new Request("http://localhost/org/signup");
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  return result;
}

async function runAction(
  fields: Record<string, string>,
  options: { ip?: string; path?: string; acceptLanguage?: string; cookie?: string } = {},
): Promise<unknown> {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    "x-forwarded-for": options.ip ?? "203.0.113.10",
  };
  if (options.acceptLanguage !== undefined) headers["accept-language"] = options.acceptLanguage;
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  const request = new Request(`http://localhost${options.path ?? "/org/signup"}`, {
    method: "POST",
    body: new URLSearchParams(fields),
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
  return result;
}

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

const validFields = (email = "founder@example.com") => ({
  companyName: "Test Ltd.",
  founderName: "Taro Founder",
  email,
});

describe("application (AC1)", () => {
  it("writes ONE pending row, mails the plaintext-token URL once, and issues nothing", async () => {
    const { starts, applications, calls } = await observeAuth();
    const result = await runAction(validFields());
    expect(statusOf(result)).toBeUndefined();
    expect(payloadOf(result)).toMatchObject({ sent: true, email: "founder@example.com" });

    const row = first(await t.db.select().from(orgSignupRequests));
    expect(row.email).toBe("founder@example.com");
    expect(starts).toEqual([
      {
        operation: expect.any(Object),
        entry: "organization",
        realm: "staff",
        startedAt: expect.any(String),
      },
    ]);
    expect(applications).toEqual([
      {
        requestId: row.id,
        appliedAt: expect.stringContaining(row.updatedAt.toISOString().slice(0, -1)),
        operation: expect.any(Object),
      },
    ]);
    expect(applications[0]?.operation).toBe(starts[0]?.operation);
    expect(calls).toEqual([]);
    expect(row.consumedAt).toBeNull();

    expect(mailer.sendAuthMail).toHaveBeenCalledTimes(1);
    const mail = mailer.sendAuthMail.mock.calls[0]?.[0] as {
      to: string;
      subject: string;
      text: string;
    };
    expect(mail.to).toBe("founder@example.com");
    const url = mail.text.match(/https?:\/\/\S+/)?.[0];
    expect(url).toContain("/org/signup/verify?token=");
    const token = new URL(url as string).searchParams.get("token") as string;
    // The mailed plaintext token IS the row's sha256 preimage — and the
    // whole mail matches the org_signup_verification renderer output.
    expect(hashOrgSignupToken(token)).toBe(row.tokenHash);
    expect(mail).toEqual({
      to: "founder@example.com",
      ...renderAuthMail("org_signup_verification", {
        locale: "en",
        url: url as string,
        companyName: "Test Ltd.",
      }),
    });

    expect(await t.db.select().from(organizations)).toHaveLength(0);
    expect(await t.db.select().from(persons)).toHaveLength(0);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
  });

  it("stores the header-derived English ledger locale despite a Japanese URL hint for display and email", async () => {
    const result = await runAction(validFields(), {
      path: "/org/signup?locale=ja",
      acceptLanguage: "en-US",
    });
    expect(statusOf(result)).toBeUndefined();
    const row = first(await t.db.select().from(orgSignupRequests));
    expect(row.locale).toBe("en");
    const mail = mailer.sendAuthMail.mock.calls[0]?.[0] as {
      to: string;
      subject: string;
      text: string;
    };
    const url = mail.text.match(/https?:\/\/\S+/)?.[0] as string;
    expect(mail).toEqual({
      to: "founder@example.com",
      ...renderAuthMail("org_signup_verification", {
        locale: "ja",
        url,
        companyName: "Test Ltd.",
      }),
    });
  });

  it("prefers an existing cookie over URL hints for both display and ledger locale", async () => {
    await runAction(validFields(), {
      path: "/org/signup?locale=ja",
      acceptLanguage: "zh-TW",
      cookie: "mw_locale=en",
    });
    const row = first(await t.db.select().from(orgSignupRequests));
    expect(row.locale).toBe("en");
    const mail = mailer.sendAuthMail.mock.calls[0]?.[0] as {
      to: string;
      subject: string;
      text: string;
    };
    const url = mail.text.match(/https?:\/\/\S+/)?.[0] as string;
    expect(mail).toEqual({
      to: "founder@example.com",
      ...renderAuthMail("org_signup_verification", {
        locale: "en",
        url,
        companyName: "Test Ltd.",
      }),
    });
  });

  it("rolls the ledger row back and returns a retryable error when the mail send fails (OQ4)", async () => {
    const { starts, applications, calls } = await observeAuth();
    let linked = false;
    mailer.sendAuthMail.mockImplementationOnce(async () => {
      linked = applications.length === 1;
      throw new Error("connect ECONNREFUSED");
    });
    const result = await runAction(validFields());
    expect(statusOf(result)).toBe(502);
    expect(starts).toHaveLength(1);
    expect(linked).toBe(true);
    expect(calls).toEqual([]);
    expect(await t.db.select().from(orgSignupRequests)).toHaveLength(0);
  });

  it("names the empty field in the 400 — company, founder, then a shapeless email — and never the Banner's one sentence", async () => {
    const { starts } = await observeAuth();
    const company = await runAction({ ...validFields(), companyName: "  " });
    expect(statusOf(company)).toBe(400);
    expect(payloadOf(company)).toEqual({ error: "Enter the company name.", field: "companyName" });
    const founder = await runAction({ ...validFields(), founderName: "" });
    expect(statusOf(founder)).toBe(400);
    expect(payloadOf(founder)).toEqual({ error: "Enter your name.", field: "founderName" });
    const email = await runAction({ ...validFields(), email: "" });
    expect(statusOf(email)).toBe(400);
    expect(payloadOf(email)).toEqual({ error: "Enter a valid email address.", field: "email" });
    expect(starts).toEqual([]);
    expect(await t.db.select().from(orgSignupRequests)).toHaveLength(0);
    expect(mailer.sendAuthMail).not.toHaveBeenCalled();
  });

  it("refuses invalid input without touching the ledger", async () => {
    // Route-level shape check (no "@" at all): the field's own refusal.
    const result = await runAction({ ...validFields(), email: "not-an-email" });
    expect(statusOf(result)).toBe(400);
    expect(payloadOf(result)).toMatchObject({ field: "email" });
    // …and the schema's ZodError arm: "a@b" passes the route's includes("@")
    // pre-check but fails z.email() inside the choke's input contract.
    const zodArm = await runAction({ ...validFields(), email: "a@b" });
    expect(statusOf(zodArm)).toBe(400);
    expect(await t.db.select().from(orgSignupRequests)).toHaveLength(0);
  });
});

describe("subaddressed email ban (ADR-0127)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("flag on: a '+' application is refused before any ledger row or mail", async () => {
    vi.stubEnv("MW_EMAIL_SUBADDRESS_BAN", "true");
    const result = await runAction(validFields("founder+01@example.com"));
    expect(statusOf(result)).toBe(400);
    expect(payloadOf(result)).toMatchObject({
      error:
        'Email addresses containing "+" (alias addresses) cannot be used to sign up. Use your regular email address.',
    });
    expect(await t.db.select().from(orgSignupRequests)).toHaveLength(0);
    expect(mailer.sendAuthMail).not.toHaveBeenCalled();
  });

  it("flag off (default): the same application writes the row and mails the link", async () => {
    const result = await runAction(validFields("founder+01@example.com"));
    expect(statusOf(result)).toBeUndefined();
    expect(payloadOf(result)).toMatchObject({ sent: true, email: "founder+01@example.com" });
    expect(mailer.sendAuthMail).toHaveBeenCalledTimes(1);
  });
});

describe("existing staff email (AC4)", () => {
  it("answers guidance — no ledger row, no oracle beyond the guidance itself", async () => {
    const org = first(
      await t.db.insert(organizations).values({ name: "Existing Co." }).returning(),
    );
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Existing Staff",
          email: `person-${randomUUID()}@example.com`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Existing Staff" } },
        })
        .returning(),
    );
    await t.db.insert(staffAuthUsers).values({
      organizationId: org.id,
      personId: person.id,
      name: "Existing Staff",
      email: "founder@example.com",
      emailVerified: true,
    });

    const result = await runAction(validFields());
    expect(statusOf(result)).toBe(400);
    expect(payloadOf(result)).toMatchObject({ emailInUse: true });
    expect(await t.db.select().from(orgSignupRequests)).toHaveLength(0);
  });
});

describe("env gate (AC3)", () => {
  it("404s loader and action when the flag is unset", async () => {
    delete process.env.MW_ORG_SELF_SIGNUP;
    expect(statusOf(await thrownBy(() => runLoader()))).toBe(404);
    expect(statusOf(await thrownBy(() => runAction(validFields())))).toBe(404);
  });

  it("404s when the flag is set but SMTP is not configured", async () => {
    mailer.configured = false;
    expect(statusOf(await thrownBy(() => runLoader()))).toBe(404);
    expect(statusOf(await thrownBy(() => runAction(validFields())))).toBe(404);
  });

  it("serves the page when flag + SMTP are both present, and drives the /org/signin link flag", async () => {
    const { starts } = await observeAuth();
    expect(await runLoader()).toMatchObject({ metaTitle: expect.any(String) });
    expect(starts).toEqual([]);

    const request = new Request("http://localhost/org/signin");
    const context = new RouterContextProvider();
    let signin: unknown;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      signin = await signinLoader({ request, context, params: {} } as unknown as Parameters<
        typeof signinLoader
      >[0]);
      return new Response(null);
    });
    expect(signin).toMatchObject({ selfSignupEnabled: true });

    delete process.env.MW_ORG_SELF_SIGNUP;
    const request2 = new Request("http://localhost/org/signin");
    const context2 = new RouterContextProvider();
    let signin2: unknown;
    await i18nextMiddleware(
      { request: request2, context: context2, params: {} } as never,
      async () => {
        signin2 = await signinLoader({
          request: request2,
          context: context2,
          params: {},
        } as unknown as Parameters<typeof signinLoader>[0]);
        return new Response(null);
      },
    );
    expect(signin2).toMatchObject({ selfSignupEnabled: false });
  });
});

describe("rate limit (AC7)", () => {
  it("refuses the 6th application from one IP within the hour — memory fallback, no Redis", async () => {
    for (let i = 0; i < 5; i += 1) {
      const result = await runAction(validFields(`attempt-${i}@example.com`), {
        ip: "198.51.100.7",
      });
      expect(statusOf(result)).toBeUndefined();
    }
    const sixth = await runAction(validFields("attempt-6@example.com"), { ip: "198.51.100.7" });
    expect(statusOf(sixth)).toBe(429);
    expect((payloadOf(sixth) as { error?: string }).error).toBe(
      "Too many attempts. Wait a while and try again.",
    );
    // The 6th attempt wrote nothing.
    expect(await t.db.select().from(orgSignupRequests)).toHaveLength(5);

    // Another IP is unaffected (the limit is per client, not global).
    const other = await runAction(validFields("other-ip@example.com"), { ip: "198.51.100.99" });
    expect(statusOf(other)).toBeUndefined();
  });
});
