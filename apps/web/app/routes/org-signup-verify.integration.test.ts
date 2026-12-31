import { observeAuth } from "../testing/auth-attempts";
import {
  closeDb,
  createOrgSignupRequest,
  getDb,
  legalAcceptances,
  organizations,
  orgMemberships,
  orgSignupRequests,
  persons,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  editionMetadataSlot,
  type OrgSignupIssuance,
  orgSignupAfterIssuanceSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneAfterCommitHook,
  resetEditionState,
} from "@matchwire/edition/testing";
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

import { getCandidateAuth } from "../auth/candidate.server";
import { resetOrgSignupRateLimiters } from "../auth/org-signup.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { getStaffSession } from "../staff-session.server";
import { restoreCommunityEdition } from "../testing/paused-organizations";
import { action, loader } from "./org-signup-verify";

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
  resetEditionState();
});
beforeEach(async () => {
  vi.clearAllMocks();
  mailer.configured = true;
  previousFlag = process.env.MW_ORG_SELF_SIGNUP;
  process.env.MW_ORG_SELF_SIGNUP = "true";
  resetOrgSignupRateLimiters();
  // Community boot by default — the completion announces to the edition's
  // after-commit hooks once its transaction has committed; the announcement
  // describe re-boots with an inline EE module that records it.
  await restoreCommunityEdition();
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

async function seedPending(
  email = "founder@example.com",
  companyName = "Test Ltd.",
): Promise<string> {
  let token = "";
  await createOrgSignupRequest(
    getDb(),
    { companyName, founderName: "Taro Founder", email, locale: "ja" },
    async (mail) => {
      token = mail.token;
    },
  );
  return token;
}

async function runLoader(token: string | null): Promise<unknown> {
  const search = token === null ? "" : `?token=${encodeURIComponent(token)}`;
  const request = new Request(`http://localhost/org/signup/verify${search}`);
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
  token: string | null,
  fields: Record<string, string>,
  options: { ip?: string } = {},
): Promise<unknown> {
  const search = token === null ? "" : `?token=${encodeURIComponent(token)}`;
  const request = new Request(`http://localhost/org/signup/verify${search}`, {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-forwarded-for": options.ip ?? "203.0.113.20",
    },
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

const PASSWORD = "founder-password-1";
const passwordFields = (password = PASSWORD, confirm = password) => ({
  password,
  passwordConfirm: confirm,
});

const INVALID_MESSAGE =
  "This verification link is invalid. It has expired, was already used, or is unknown.";

describe("completion (AC2)", () => {
  it("GET peeks idempotently; POST issues everything, signs in via REAL better-auth, and redirects to /org (the onboarding gate walks the founder to /company)", async () => {
    const token = await seedPending();

    const { calls, starts } = await observeAuth();
    // Mail-scanner prefetch: repeated GETs consume nothing.
    for (let i = 0; i < 2; i += 1) {
      const peeked = await runLoader(token);
      expect(payloadOf(peeked)).toMatchObject({
        pending: { companyName: "Test Ltd.", email: "founder@example.com" },
      });
    }
    expect(first(await t.db.select().from(orgSignupRequests)).consumedAt).toBeNull();

    const result = await runAction(token, passwordFields());
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/org");
    const cookies = response.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);

    // The minted session RESOLVES — the official signInEmail accepted the
    // password against the directly-INSERTed scrypt hash (AC2's proof).
    const cookie = cookies.map((line) => line.split(";")[0]).join("; ");
    const session = await getStaffSession(
      new Request("http://localhost/org/ready", { headers: { cookie } }),
    );
    expect(session?.email).toBe("founder@example.com");
    expect(starts).toEqual([]);
    expect(calls.map((c) => c.event)).toEqual(["organization_created"]);

    const org = first(await t.db.select().from(organizations));
    expect(org.requireStaffTwoFactor).toBe(true);
    expect(session?.organizationId).toBe(org.id);
    expect(first(await t.db.select().from(orgMemberships)).role).toBe("admin");
    expect(first(await t.db.select().from(staffAuthUsers)).emailVerified).toBe(true);
    expect(first(await t.db.select().from(orgSignupRequests)).consumedAt).not.toBeNull();
    // Creation writes no ledger row (ADR-0201) — here unconfigured; the
    // configured arm is pinned below.
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);
  });

  it("refuses a short password and a mismatched confirmation before any issuance", async () => {
    const token = await seedPending();
    const short = await runAction(token, passwordFields("short"));
    expect(statusOf(short)).toBe(400);
    expect(payloadOf(short)).toEqual({
      error: "Password must be at least 8 characters.",
      field: "password",
    });
    const mismatch = await runAction(token, passwordFields(PASSWORD, "different-password"));
    expect(statusOf(mismatch)).toBe(400);
    expect(payloadOf(mismatch)).not.toHaveProperty("field");
    expect(await t.db.select().from(organizations)).toHaveLength(0);
    expect(first(await t.db.select().from(orgSignupRequests)).consumedAt).toBeNull();
  });

  it("names the empty field in the 400 — password, then the confirmation — before the token is read", async () => {
    const token = await seedPending();
    const password = await runAction(token, passwordFields(""));
    expect(statusOf(password)).toBe(400);
    expect(payloadOf(password)).toEqual({ error: "Enter your password.", field: "password" });
    const confirm = await runAction(token, passwordFields(PASSWORD, ""));
    expect(statusOf(confirm)).toBe(400);
    expect(payloadOf(confirm)).toEqual({ error: "Enter your password.", field: "passwordConfirm" });
    expect(await t.db.select().from(organizations)).toHaveLength(0);
    expect(first(await t.db.select().from(orgSignupRequests)).consumedAt).toBeNull();
  });
});

describe("creating accounts without requiring or recording consent in configured environments", () => {
  const stubLegalEnv = () => {
    vi.stubEnv("MW_LEGAL_TERMS_URL", "https://legal.example/terms");
    vi.stubEnv("MW_LEGAL_TERMS_VERSION", "rev-initial");
    vi.stubEnv("MW_LEGAL_PRIVACY_URL", "https://legal.example/privacy");
    vi.stubEnv("MW_LEGAL_PRIVACY_VERSION", "rev-initial");
  };
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("redirects a POST without legalConsent to /org with an empty ledger and leaves consent writes to /org/legal-notice (ADR-0201)", async () => {
    stubLegalEnv();
    const token = await seedPending();
    const completed = await runAction(token, passwordFields());
    expect(completed).toBeInstanceOf(Response);
    expect((completed as Response).headers.get("location")).toBe("/org");
    expect(first(await t.db.select().from(orgSignupRequests)).consumedAt).not.toBeNull();
    expect(await t.db.select().from(organizations)).toHaveLength(1);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(1);
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);

    // A stray `legalConsent` field changes nothing: still no row.
    const again = await seedPending("second-founder@example.com", "Second Company Ltd.");
    const alsoCompleted = await runAction(again, { ...passwordFields(), legalConsent: "on" });
    expect((alsoCompleted as Response).headers.get("location")).toBe("/org");
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);
  });
});

describe("token refusal (AC5)", () => {
  it("unknown and consumed tokens collapse to ONE stable refusal; a consumed re-POST issues no second org", async () => {
    const unknown = await runAction("no-such-token", passwordFields());
    expect(statusOf(unknown)).toBe(400);
    expect((payloadOf(unknown) as { error?: string }).error).toBe(INVALID_MESSAGE);

    const token = await seedPending();
    expect((await runAction(token, passwordFields())) as Response).toBeInstanceOf(Response);
    const replay = await runAction(token, passwordFields());
    expect(statusOf(replay)).toBe(400);
    expect((payloadOf(replay) as { error?: string }).error).toBe(INVALID_MESSAGE);
    expect(await t.db.select().from(organizations)).toHaveLength(1);

    // GET on a dead token peeks null (the invalid rendering arm).
    expect(payloadOf(await runLoader(token))).toMatchObject({ pending: null });
    expect(payloadOf(await runLoader(null))).toMatchObject({ pending: null });
  });

  it("404s both verbs when the gate is off", async () => {
    delete process.env.MW_ORG_SELF_SIGNUP;
    expect(statusOf(await thrownBy(() => runLoader("whatever")))).toBe(404);
    expect(statusOf(await thrownBy(() => runAction("whatever", passwordFields())))).toBe(404);
  });

  it("404s both verbs when the flag is on but SMTP is not configured", async () => {
    mailer.configured = false;
    expect(statusOf(await thrownBy(() => runLoader("whatever")))).toBe(404);
    expect(statusOf(await thrownBy(() => runAction("whatever", passwordFields())))).toBe(404);
  });
});

describe("cross-realm ride-along (AC8)", () => {
  it("rides the existing candidate person, refuses the candidate's own password, accepts a fresh one", async () => {
    // Seed an unrelated organization, as production has. Candidate sign-up
    // does not need one — this keeps the world realistic.
    await t.db.insert(organizations).values({ name: "Existing Other Company" });
    const email = "dual-role@example.com";
    const candidatePassword = "candidate-password-1";
    await getCandidateAuth().api.signUpEmail({
      body: { email, password: candidatePassword, name: "Existing Candidate" },
    });
    expect(await t.db.select().from(persons)).toHaveLength(1);

    const token = await seedPending(email);
    const reused = await runAction(token, passwordFields(candidatePassword));
    expect(statusOf(reused)).toBe(400);
    expect((payloadOf(reused) as { error?: string }).error).toContain("password");
    // Refusal consumed nothing: the same token still completes.
    const fresh = await runAction(token, passwordFields("fresh-staff-password-1"));
    expect(fresh).toBeInstanceOf(Response);
    expect((fresh as Response).headers.get("location")).toBe("/org");

    // ONE persons row carries both realms (the shared ADR-0098 anchor).
    const allPersons = await t.db.select().from(persons);
    expect(allPersons).toHaveLength(1);
    expect(first(await t.db.select().from(staffAuthUsers)).personId).toBe(first(allPersons).id);
  });
});

describe("the issuance's after-commit announcement", () => {
  it("a registered hook is called once with the issued organization's id, after the POST that redirects to /org", async () => {
    const hook = oneAfterCommitHook<OrgSignupIssuance>();
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(orgSignupAfterIssuanceSlot, [hook]);
    });
    const token = await seedPending();
    const result = await runAction(token, passwordFields());
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("location")).toBe("/org");
    const org = first(await t.db.select().from(organizations));
    expect(hook.calls).toEqual([{ organizationId: org.id }]);
  });
});

describe("rate limit (AC7)", () => {
  it("refuses the 31st completion POST from one IP within the hour", async () => {
    for (let i = 0; i < 30; i += 1) {
      const result = await runAction("nonexistent", passwordFields(), { ip: "198.51.100.31" });
      expect(statusOf(result)).toBe(400);
    }
    const overLimit = await runAction("nonexistent", passwordFields(), { ip: "198.51.100.31" });
    expect(statusOf(overLimit)).toBe(429);
    // Another IP is unaffected.
    const other = await runAction("nonexistent", passwordFields(), { ip: "198.51.100.32" });
    expect(statusOf(other)).toBe(400);
  });
});
