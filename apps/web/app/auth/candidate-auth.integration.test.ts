import {
  type AccountCommit,
  accountAfterCommitSlot,
  editionMetadataSlot,
  loadEdition,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneAfterCommitHook,
  resetEditionState,
} from "@matchwire/edition/testing";
import { onTestFinished } from "vitest";
import { observeAuth, sessionIn, sessionOf } from "../testing/auth-attempts";
import { randomUUID } from "node:crypto";
import {
  candidateAuthUsers,
  candidateAuthVerifications,
  closeDb,
  createStaffInvitation,
  getDb,
  legalAcceptances,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq, like, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getCandidateSession, signOutCandidateHeaders } from "../session.server";
import {
  changeCandidatePassword,
  hasCandidateCredential,
  signInCandidate,
  signUpCandidate,
} from "./candidate-actions.server";
import { getCandidateAuth, makeCandidateAuth } from "./candidate.server";
import { EMAIL_SUBADDRESS_BANNED_CODE } from "./email-subaddress.server";
import { bodylessRequest } from "./request-origin.server";
import { acceptInvitation } from "./staff-actions.server";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;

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
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "organization A", requireStaffTwoFactor: false })
      .returning(),
  ).id;
});

const uniqueEmail = () => `cand-${randomUUID()}@example.com`;

const enRequest = (url: string) => new Request(url, { headers: { "accept-language": "en" } });

function requestWithCookies(headers: Headers): Request {
  const cookie = headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return new Request("http://localhost/profile", { headers: { cookie } });
}

describe("sign-up anchors a person", () => {
  it("announces the inserted account once, even if an observer never settles", async () => {
    const hook = oneAfterCommitHook<AccountCommit>();
    const prepared: object[] = [];
    const starts: object[] = [];
    onTestFinished(async () => {
      resetEditionState();
      await loadEdition({ env: {} });
    });
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(accountAfterCommitSlot, [
        {
          ...hook,
          prepare: async ({ event, operation, signupStart }) => {
            if (event !== "candidate_created") return;
            if (signupStart) starts.push(operation);
            prepared.push(operation);
            return new Promise<void>(() => {});
          },
        },
        { id: "blocked", run: async () => new Promise<void>(() => {}) },
      ]);
    });
    const input = { email: uniqueEmail(), password: "correct horse battery" };
    const request = () => enRequest("http://localhost/signin");
    await t.db.execute(
      sql`ALTER TABLE candidate_auth_users ADD CONSTRAINT no_registration CHECK(false) NOT VALID`,
    );
    try {
      expect((await signUpCandidate(request(), input)).ok).toBe(false);
      expect(await t.db.select().from(persons)).toHaveLength(1);
      expect(hook.calls).toEqual([]);
    } finally {
      await t.db.execute(sql`ALTER TABLE candidate_auth_users DROP CONSTRAINT no_registration`);
    }
    const signedUp = await signUpCandidate(request(), input);
    const signedIn = await signInCandidate(request(), input);
    if (!signedUp.ok || !signedIn.ok) throw new Error("sign-up or sign-in refused");
    expect(signedUp.pendingVerification).toBe(false);
    const user = first(await t.db.select().from(candidateAuthUsers));
    expect(prepared).toHaveLength(2);
    expect(prepared[0]).not.toBe(prepared[1]);
    expect(starts).toHaveLength(2);
    expect(starts[0]).toBe(prepared[0]);
    expect(starts[1]).toBe(prepared[1]);
    expect(hook.calls).toEqual([
      {
        event: "candidate_created",
        realm: "candidate",
        accountId: user.id,
        personId: user.personId,
        writtenAt: user.createdAt.toISOString(),
        operation: prepared[1],
        session: sessionOf(signedUp.headers, "candidate"),
      },
      expect.objectContaining({
        event: "login",
        realm: "candidate",
        accountId: user.id,
        personId: user.personId,
        session: sessionOf(signedIn.headers, "candidate"),
      }),
    ]);
    expect(hook.calls[0]?.operation).toBe(prepared[1]);
  });
  it("creates the auth user linked to a NEW person, enqueues the reindex, and the session resolves", async () => {
    const email = uniqueEmail();
    const result = await signUpCandidate(
      new Request("http://localhost/signin", { headers: { "accept-language": "ja" } }),
      {
        email,
        password: "correct horse battery",
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pendingVerification).toBe(false); // no SMTP → auto-signed-in

    const [person] = await t.db.select().from(persons);
    expect(person?.email).toBe(email);
    // Nameless by design: the identity column stores "" while the
    // canonical profile remains email-free — never a faked name.
    expect(person?.name).toBe("");
    expect((person!.resume as { basics?: unknown }).basics).toEqual({});

    const [authUser] = await t.db.select().from(candidateAuthUsers);
    expect(authUser?.name).toBe("");

    // The sign-up request's locale seeds the recipient column notification
    // mail reads at send time, where there is no request (ADR-0164).
    expect(person?.locale).toBe("ja");

    const session = await getCandidateSession(requestWithCookies(result.headers));
    // The session also carries read-only email for the menu header.
    expect(session).toMatchObject({ personId: person?.id, email, createdAt: expect.any(Date) });

    const enqueued = await t.db.execute(
      sql`SELECT j.payload FROM graphile_worker._private_jobs j
            JOIN graphile_worker._private_tasks k ON k.id = j.task_id
           WHERE k.identifier = 'rag:reindex_person'`,
    );
    expect(
      enqueued.rows.filter((row) => (row.payload as { personId?: string }).personId === person?.id),
    ).toHaveLength(1);
  });

  it("seeds person.locale from the cookie and header chain even when a URL hint sets the display language", async () => {
    const email = uniqueEmail();
    const result = await signUpCandidate(
      new Request("http://localhost/signin?locale=ja", {
        headers: { "accept-language": "en-US" },
      }),
      { email, password: "correct horse battery" },
    );
    expect(result.ok).toBe(true);
    const [person] = await t.db.select().from(persons);
    expect(person?.locale).toBe("en");
  });

  it("links an EXISTING same-email person instead of creating a second one", async () => {
    const email = uniqueEmail();
    const existing = first(
      await t.db
        .insert(persons)
        .values({
          name: "Existing User",
          email,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Existing User" } },
        })
        .returning(),
    );

    const result = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "correct horse battery",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(await t.db.select().from(persons)).toHaveLength(1);
    const session = await getCandidateSession(requestWithCookies(result.headers));
    // Email comes from the better-auth user and remains the same when an existing person is reused.
    expect(session).toMatchObject({ personId: existing.id, email });
  });

  it("signs up with no organizations and leaves the organizations table empty", async () => {
    await truncateAll(t.db); // drop the seeded organization
    const email = uniqueEmail();
    const result = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "correct horse battery",
    });
    // A marketplace with zero employers is an empty market, not a broken
    // install (ADR-0070/ADR-0120).
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [person] = await t.db.select().from(persons);
    expect(await t.db.select().from(persons)).toHaveLength(1);
    expect(await t.db.select().from(candidateAuthUsers)).toHaveLength(1);
    // Sign-up creates NO organization — the invariant ADR-0120 actually states.
    expect(await t.db.select().from(organizations)).toHaveLength(0);
    // The session establishes on the person alone.
    const session = await getCandidateSession(requestWithCookies(result.headers));
    expect(session).toMatchObject({ personId: person?.id, email });
  });

  it("uses one global person and the same session regardless of organization count", async () => {
    await t.db.insert(organizations).values({ name: "organization B (second org)" });
    const email = uniqueEmail();
    const result = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "correct horse battery",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Exactly ONE service-global person, whatever the organization count.
    const people = await t.db.select().from(persons);
    expect(people).toHaveLength(1);
    expect(people[0]?.email).toBe(email);

    // Nothing about the session moves with the organization count: it is the
    // person, email, and account creation time — never an organization.
    const session = await getCandidateSession(requestWithCookies(result.headers));
    expect(session).toMatchObject({ personId: people[0]?.id, email });
  });

  it("maps a duplicate-email sign-up to the stable form message", async () => {
    const email = uniqueEmail();
    const password = "correct horse battery";
    const firstTry = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password,
    });
    expect(firstTry.ok).toBe(true);
    const { starts, calls } = await observeAuth();
    const secondTry = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "another password 123",
    });
    expect(starts).toHaveLength(1);
    expect(calls).toEqual([]);
    expect(secondTry.ok).toBe(false);
    if (secondTry.ok) return;
    expect(secondTry.error).toContain("already registered. Please log in.");
  });
});

describe("sign-in and sign-out", () => {
  it("signs in with the right password, refuses the wrong one with a stable message", async () => {
    const email = uniqueEmail();
    const password = "correct horse battery";
    await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password,
    });

    const { calls, prepared } = await observeAuth();
    const wrong = await signInCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "wrong password 123",
    });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.error).toContain("Incorrect email address or password.");

    const right = await signInCandidate(enRequest("http://localhost/signin"), {
      email,
      password,
    });
    expect(right.ok).toBe(true);
    if (!right.ok) return;
    expect(await getCandidateSession(requestWithCookies(right.headers))).not.toBeNull();
    const user = first(await t.db.select().from(candidateAuthUsers));
    expect(calls).toEqual([
      {
        event: "login",
        realm: "candidate",
        personId: user.personId,
        accountId: user.id,
        writtenAt: expect.any(String),
        operation: expect.any(Object),
        session: sessionOf(right.headers, "candidate"),
      },
    ]);
    expect(calls[0]?.operation).toBe(prepared.at(-1));
    const direct = await getCandidateAuth().handler(
      new Request("http://localhost/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ email, password }),
      }),
    );
    expect(direct.status).toBe(200);
    expect(calls.map((c) => c.event)).toEqual(["login", "login"]);
    expect(calls[0]?.operation).not.toBe(calls[1]?.operation);
  });

  it("signOutHeaders revokes the DB session — the same cookie is signed out afterwards", async () => {
    const email = uniqueEmail();
    const result = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "correct horse battery",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const request = requestWithCookies(result.headers);
    expect(await getCandidateSession(request)).not.toBeNull();

    await signOutCandidateHeaders(requestWithCookies(result.headers));
    expect(await getCandidateSession(requestWithCookies(result.headers))).toBeNull();
  });
});

describe("the dev-grade entrance is gone (spec acceptance)", () => {
  it("password-less sign-in bodies are refused by the endpoint", async () => {
    const email = uniqueEmail();
    await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "correct horse battery",
    });
    const response = await getCandidateAuth().handler(
      new Request("http://localhost/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ email }),
      }),
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });
});

describe("password reset: closed over HTTP, mailed only with SMTP", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("with SMTP: request mails a link, the token sets a new password, the old one dies", async () => {
    // Asked for server-side, the mailed link takes its origin from the
    // public-origin pin.
    vi.stubEnv("BETTER_AUTH_URL", "http://localhost");
    const sendMail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => {});
    const smtpEnv = { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" };
    const auth = makeCandidateAuth(getDb(), smtpEnv, sendMail);
    const email = uniqueEmail();
    const oldPassword = "correct horse battery";
    // Seed the account on the SMTP instance (same tables), then verify the
    // user so requireEmailVerification does not block the final sign-in.
    await auth.api.signUpEmail({
      body: { email, password: oldPassword, name: "Reset User" },
    });
    await getDb().update(candidateAuthUsers).set({ emailVerified: true });
    sendMail.mockClear();

    // The product asks for the mail server-side; over HTTP the endpoint is
    // closed with SMTP as without it.
    const overHttp = await auth.handler(
      new Request("http://localhost/api/auth/request-password-reset", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ email, redirectTo: "/reset-password" }),
      }),
    );
    expect(overHttp.status).toBe(404);
    expect(sendMail).not.toHaveBeenCalled();
    const requestReset = (address: string) =>
      auth.api.requestPasswordReset({
        body: { email: address, redirectTo: "/reset-password" },
        headers: new Headers({ origin: "http://localhost" }),
        request: new Request("http://localhost/forgot-password"),
        asResponse: false,
      });

    // Unknown email: same success, no mail — no existence oracle.
    const unknown = await requestReset(uniqueEmail());
    expect(unknown.status).toBe(true);
    expect(sendMail).not.toHaveBeenCalled();

    const requested = await requestReset(email);
    expect(requested.status).toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(1);
    const text = sendMail.mock.calls[0]?.[0]?.text ?? "";
    const link = text.match(/https?:\/\/\S+/)?.[0];
    expect(link).toBeDefined();

    // The emailed link IS the app page with the token in its query:
    // no hop through the auth library's path-form URL.
    const mailed = new URL(link as string);
    expect(mailed.pathname).toBe("/reset-password");
    expect(link).not.toContain("/api/auth/reset-password/");
    const token = mailed.searchParams.get("token");
    expect(token).toBeTruthy();

    const newPassword = "brand new password 456";
    await auth.api.resetPassword({ body: { newPassword, token: token as string } });

    await expect(
      auth.api.signInEmail({ body: { email, password: oldPassword } }),
    ).rejects.toMatchObject({ statusCode: 401 });
    const signedIn = await auth.api.signInEmail({ body: { email, password: newPassword } });
    expect(signedIn.token).toBeTruthy();
  });
});

describe("unverified password sign-in with SMTP mails the verification link", () => {
  it("refuses with 403 AND sends the verification mail (self-recovery, not a dead end)", async () => {
    const sendMail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => {});
    const auth = makeCandidateAuth(
      getDb(),
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" },
      sendMail,
    );
    const email = uniqueEmail();
    const password = "correct horse battery";
    // Sign-up sends the sendOnSignUp mail; the user stays unverified.
    await auth.api.signUpEmail({ body: { email, password, name: "Unverified User" } });
    sendMail.mockClear();

    // Through the HTTP handler so the verification URL derives its origin
    // from the request (the raw server API carries none).
    const refused = await auth.handler(
      new Request("http://localhost/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ email, password }),
      }),
    );
    expect(refused.status).toBe(403);
    expect(sendMail).toHaveBeenCalledTimes(1);
    const text = sendMail.mock.calls[0]?.[0]?.text ?? "";
    const link = text.match(/https?:\/\/\S+/)?.[0];
    expect(link).toContain("/verify-email");

    // The emailed link completes verification; the same password now signs in.
    await auth.handler(new Request(link as string, { redirect: "manual" }));
    const signedIn = await auth.api.signInEmail({ body: { email, password } });
    expect(signedIn.token).toBeTruthy();
  });
});

describe("SMTP-conditional magic link", () => {
  it("without SMTP the magic-link endpoint does not exist (404)", async () => {
    const response = await getCandidateAuth().handler(
      new Request("http://localhost/api/auth/sign-in/magic-link", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ email: uniqueEmail() }),
      }),
    );
    expect(response.status).toBe(404);
  });

  it("with SMTP the link goes through the mail seam and verifying it signs the person in", async () => {
    const sendMail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => {});
    const auth = makeCandidateAuth(
      getDb(),
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" },
      sendMail,
    );
    const email = uniqueEmail();
    const sent = await auth.handler(
      new Request("http://localhost/api/auth/sign-in/magic-link", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
          "Accept-Language": "zh-TW",
        },
        body: JSON.stringify({ email, name: "Link User", callbackURL: "/profile" }),
      }),
    );
    expect(sent.status).toBe(200);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0]?.[0]?.subject).toBe("以電子郵件連結登入");
    const text = sendMail.mock.calls[0]?.[0]?.text ?? "";
    const url = text.match(/https?:\/\/\S+/)?.[0];
    expect(url).toBeDefined();

    const observed = await observeAuth();
    const verified = await auth.handler(
      new Request(url as string, {
        redirect: "manual",
        headers: { "accept-language": "zh-TW" },
      }),
    );
    expect([302, 307]).toContain(verified.status);
    const cookie = verified.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    const session = await auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    expect(session).not.toBeNull();

    expect(observed.starts).toEqual([]);
    expect(observed.prepared).toHaveLength(1);
    // The name sent with the request is not stored on the account it opens.
    const accounts = await t.db.select().from(candidateAuthUsers);
    expect(accounts.map((user) => [user.email, user.name])).toEqual([[email, ""]]);
    // The registration is announced once, after the answer set its session.
    const account = first(accounts);
    expect(observed.calls).toEqual([
      {
        event: "candidate_created",
        realm: "candidate",
        accountId: account.id,
        personId: account.personId,
        writtenAt: account.createdAt.toISOString(),
        operation: observed.prepared[0],
        session: sessionOf(verified.headers, "candidate"),
      },
    ]);

    // Opening another link signs the same account in and names its new session.
    await auth.handler(
      new Request("http://localhost/api/auth/sign-in/magic-link", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ email, callbackURL: "/profile" }),
      }),
    );
    const again = sendMail.mock.calls[1]?.[0]?.text.match(/https?:\/\/\S+/)?.[0];
    const returned = await auth.handler(new Request(again as string, { redirect: "manual" }));
    expect([302, 307]).toContain(returned.status);
    expect(observed.calls.map((c) => c.event)).toEqual(["candidate_created", "login"]);
    expect(observed.calls[1]).toMatchObject({
      accountId: account.id,
      session: sessionOf(returned.headers, "candidate"),
    });
    expect(sessionIn(observed.calls[1])).not.toBe(sessionIn(observed.calls[0]));

    const [person] = await t.db.select().from(persons);
    expect(person?.email).toBe(email);
    // Magic-link first registration creates the person at VERIFY time, so the
    // recipient locale comes from the browser that opened the link — not from
    // the send. Either way the person leaves sign-up with a real locale
    // instead of the `en` default notification mail would otherwise use
    // (ADR-0164).
    expect(person?.locale).toBe("zh-Hant");
  });

  it("a sign-up that waits for verification announces its registration without a session", async () => {
    const auth = makeCandidateAuth(
      getDb(),
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" },
      vi.fn(async () => {}),
    );
    const { calls } = await observeAuth();
    const signedUp = await auth.api.signUpEmail({
      body: { email: uniqueEmail(), password: "correct horse battery", name: "" },
      headers: new Headers({ "accept-language": "en" }),
      request: bodylessRequest(enRequest("http://localhost/signin")),
      asResponse: false,
      returnHeaders: true,
    });
    expect(signedUp.response.token).toBeNull();
    const account = first(await t.db.select().from(candidateAuthUsers));
    expect(calls).toStrictEqual([
      {
        event: "candidate_created",
        realm: "candidate",
        accountId: account.id,
        personId: account.personId,
        writtenAt: account.createdAt.toISOString(),
        operation: expect.any(Object),
      },
    ]);
  });

  it("a relative callbackURL rides the emailed link and becomes the verified redirect (returnTo's carrier)", async () => {
    const sendMail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => {});
    const auth = makeCandidateAuth(
      getDb(),
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" },
      sendMail,
    );
    const email = uniqueEmail();
    const sent = await auth.handler(
      new Request("http://localhost/api/auth/sign-in/magic-link", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ email, name: "Link User", callbackURL: "/decisions?tab=log" }),
      }),
    );
    expect(sent.status).toBe(200);
    const text = sendMail.mock.calls[0]?.[0]?.text ?? "";
    const url = text.match(/https?:\/\/\S+/)?.[0];
    expect(url).toBeDefined();

    const verified = await auth.handler(new Request(url as string, { redirect: "manual" }));
    expect([302, 307]).toContain(verified.status);
    const location = verified.headers.get("location") ?? "";
    expect(new URL(location, "http://localhost").pathname).toBe("/decisions");
    expect(new URL(location, "http://localhost").search).toBe("?tab=log");
  });
});

describe("subaddressed email ban (ADR-0127)", () => {
  const SMTP_ENV = { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" };
  const aliasEmail = () => `cand+${randomUUID()}@example.com`;

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("flag on: email+password sign-up is refused with the stable code — no auth user, no person", async () => {
    const auth = makeCandidateAuth(getDb(), { MW_EMAIL_SUBADDRESS_BAN: "true" });
    await expect(
      auth.api.signUpEmail({
        body: { email: aliasEmail(), password: "correct horse battery", name: "Alias User" },
      }),
    ).rejects.toMatchObject({ body: { code: "EMAIL_SUBADDRESS_BANNED" } });
    expect(await t.db.select().from(candidateAuthUsers)).toHaveLength(0);
    expect(await t.db.select().from(persons)).toHaveLength(0);
  });

  it("flag off (default): the same sign-up succeeds", async () => {
    const result = await signUpCandidate(enRequest("http://localhost/signin"), {
      email: aliasEmail(),
      password: "correct horse battery",
    });
    expect(result.ok).toBe(true);
  });

  it("flag on: the sign-up action surfaces the request-localized catalog copy", async () => {
    // The cached instance reads the flag off the live process.env at
    // request time — stubbing works without rebuilding it.
    vi.stubEnv("MW_EMAIL_SUBADDRESS_BAN", "true");
    const result = await signUpCandidate(enRequest("http://localhost/signin"), {
      email: aliasEmail(),
      password: "correct horse battery",
    });
    expect(result).toEqual({
      ok: false,
      status: 400,
      error:
        'Email addresses containing "+" (alias addresses) cannot be used to sign up. Use your regular email address.',
    });
  });

  it("flag on: an EXISTING '+' account keeps signing in — the gate guards creation only", async () => {
    const email = aliasEmail();
    const grandfathered = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "correct horse battery",
    });
    expect(grandfathered.ok).toBe(true);
    vi.stubEnv("MW_EMAIL_SUBADDRESS_BAN", "true");
    const result = await signInCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "correct horse battery",
    });
    expect(result.ok).toBe(true);
  });

  it("flag on: a NEW '+' magic link dies at verification (no user); an EXISTING one signs in", async () => {
    const sendMail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => {});
    const auth = makeCandidateAuth(
      getDb(),
      { ...SMTP_ENV, MW_EMAIL_SUBADDRESS_BAN: "true" },
      sendMail,
    );
    const magicLinkUrl = async (email: string) => {
      sendMail.mockClear();
      const sent = await auth.handler(
        new Request("http://localhost/api/auth/sign-in/magic-link", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost" },
          body: JSON.stringify({ email, name: "Link User", callbackURL: "/profile" }),
        }),
      );
      // The request-time surface stays oracle-free: always "sent".
      expect(sent.status).toBe(200);
      const text = sendMail.mock.calls[0]?.[0]?.text ?? "";
      return text.match(/https?:\/\/\S+/)?.[0] as string;
    };

    // NEW '+' identity: the user-create hook refuses at link-click time —
    // since 1.7 the verify endpoint lands that refusal on the error
    // callback with the hook's code, instead of answering the link with a
    // bare 400.
    const refused = await auth.handler(
      new Request(await magicLinkUrl(aliasEmail()), { redirect: "manual" }),
    );
    expect([302, 307]).toContain(refused.status);
    expect(
      new URL(refused.headers.get("location") ?? "", "http://localhost").searchParams.get("error"),
    ).toBe(EMAIL_SUBADDRESS_BANNED_CODE);
    expect(await t.db.select().from(candidateAuthUsers)).toHaveLength(0);

    // EXISTING '+' account (registered while the flag was off): unaffected.
    const existingEmail = aliasEmail();
    const grandfathered = await signUpCandidate(enRequest("http://localhost/signin"), {
      email: existingEmail,
      password: "correct horse battery",
    });
    expect(grandfathered.ok).toBe(true);
    const verified = await auth.handler(
      new Request(await magicLinkUrl(existingEmail), { redirect: "manual" }),
    );
    expect([302, 307]).toContain(verified.status);
  });
});

describe("candidate password change", () => {
  const NEW_PASSWORD = "brand new cand pass 8";
  const enRequestWithCookies = (headers: Headers) => {
    const cookie = headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    return new Request("http://localhost/profile/security", {
      headers: { cookie, "accept-language": "en" },
    });
  };

  it("changes the password: the rotated session continues, OTHER sessions die, the old password dies", async () => {
    const email = uniqueEmail();
    const signedUp = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "cand pass one 1",
    });
    expect(signedUp.ok).toBe(true);
    if (!signedUp.ok) return;
    // A second session on another "device" — revokeOtherSessions must kill it.
    const otherSignIn = await signInCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "cand pass one 1",
    });
    expect(otherSignIn.ok).toBe(true);
    if (!otherSignIn.ok) return;
    const { calls } = await observeAuth();
    const changed = await changeCandidatePassword(enRequestWithCookies(signedUp.headers), {
      currentPassword: "cand pass one 1",
      newPassword: NEW_PASSWORD,
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(await getCandidateSession(requestWithCookies(changed.headers))).not.toBeNull();
    expect(await getCandidateSession(requestWithCookies(otherSignIn.headers))).toBeNull();
    expect(calls).toEqual([]);
    expect(
      (
        await signInCandidate(enRequest("http://localhost/signin"), {
          email,
          password: "cand pass one 1",
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await signInCandidate(enRequest("http://localhost/signin"), {
          email,
          password: NEW_PASSWORD,
        })
      ).ok,
    ).toBe(true);
  });

  it("a wrong current password is refused with a stable message", async () => {
    const email = uniqueEmail();
    const password = "cand pass two 2";
    const signedUp = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password,
    });
    expect(signedUp.ok).toBe(true);
    if (!signedUp.ok) return;
    const wrong = await changeCandidatePassword(enRequestWithCookies(signedUp.headers), {
      currentPassword: "not it pass 3",
      newPassword: NEW_PASSWORD,
    });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.error).toBe("The current password is incorrect.");
    expect(
      (await signInCandidate(enRequest("http://localhost/signin"), { email, password })).ok,
    ).toBe(true);
  });

  it("changing to the same person's STAFF password is refused (ADR-0098, candidate→staff direction)", async () => {
    const email = uniqueEmail();
    const staffPassword = "staff side pass 5";
    const inviterId = first(
      await t.db
        .insert(persons)
        .values({
          name: "Inviter",
          email: uniqueEmail(),
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
        })
        .returning(),
    ).id;
    const created = await createStaffInvitation(
      getDb(),
      { organizationId },
      { email, role: "member", invitedByPersonId: inviterId },
    );
    const accepted = await acceptInvitation(enRequest("http://localhost/org/invite"), {
      token: created.token,
      name: "Dual Role User",
      password: staffPassword,
    });
    expect(accepted.ok).toBe(true);

    const signedUp = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "cand pass six 6",
    });
    expect(signedUp.ok).toBe(true);
    if (!signedUp.ok) return;
    const refused = await changeCandidatePassword(enRequestWithCookies(signedUp.headers), {
      currentPassword: "cand pass six 6",
      newPassword: staffPassword,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("your other matchwire account");
    // The candidate password is unchanged.
    expect(
      (
        await signInCandidate(enRequest("http://localhost/signin"), {
          email,
          password: "cand pass six 6",
        })
      ).ok,
    ).toBe(true);
  });

  it("reports a credential for password accounts but not OAuth-only accounts", async () => {
    const email = uniqueEmail();
    const signedUp = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "cand pass seven 7",
    });
    expect(signedUp.ok).toBe(true);
    if (!signedUp.ok) return;
    const session = await getCandidateSession(requestWithCookies(signedUp.headers));
    expect(session).not.toBeNull();
    if (session === null) return;
    expect(await hasCandidateCredential(session.personId)).toBe(true);

    // OAuth-only twin: an auth user whose only account is a social provider
    // (no credential row) — the form gives way to the explanation.
    const ctx = await getCandidateAuth().$context;
    const user = await ctx.internalAdapter.createUser(
      { email: uniqueEmail(), name: "OAuth User", emailVerified: true },
      { method: "oauth", oauth: { providerId: "google" } },
    );
    await ctx.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "google",
      accountId: randomUUID(),
    });
    const [row] = await t.db
      .select()
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.id, user.id));
    expect(row?.personId).toBeTruthy();
    expect(await hasCandidateCredential(row?.personId as string)).toBe(false);
  });
});

describe("sign-up with SMTP survives an already-read request body", () => {
  it("accepts the caller's used Request (1.7 no longer clones it) and the bodyless one the action hands down", async () => {
    const sendMail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => {});
    const auth = makeCandidateAuth(
      getDb(),
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" },
      sendMail,
    );
    // What the /signin action hands down: the form has already been read.
    const used = new Request("http://localhost/signin", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "accept-language": "en" },
      body: "intent=signup",
    });
    await used.formData();
    expect(used.bodyUsed).toBe(true);

    // better-auth 1.6 cloned ctx.request to hand it to sendVerificationEmail,
    // and undici refuses to clone a used body — the 500 that took production
    // sign-up down the moment SMTP was configured. 1.7 hands the request over
    // without cloning, so the used body no longer matters; the bodyless
    // shape signUpCandidate passes stays the one the action relies on.
    const direct = await auth.api.signUpEmail({
      body: { email: uniqueEmail(), password: "correct horse battery", name: "Already Consumed" },
      headers: used.headers,
      request: used,
    });
    expect(direct.token ?? null).toBeNull();
    expect(sendMail).toHaveBeenCalledTimes(1);

    // The shape signUpCandidate passes: same URL and headers, no body.
    const result = await auth.api.signUpEmail({
      body: { email: uniqueEmail(), password: "correct horse battery", name: "Empty Body" },
      headers: used.headers,
      request: bodylessRequest(used),
    });
    // SMTP on ⇒ verification gates the session: sign-up mints none.
    expect(result.token ?? null).toBeNull();
    expect(sendMail).toHaveBeenCalledTimes(2);
  });
});

describe("a sign-up for an address that already has an account", () => {
  it("answers identically to a fresh sign-up but mails the owner instead of going silent", async () => {
    const sendMail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => {});
    const auth = makeCandidateAuth(
      getDb(),
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" },
      sendMail,
    );
    const request = bodylessRequest(
      new Request("https://app.example.test/signin", {
        headers: { "accept-language": "ja", host: "app.example.test" },
      }),
    );
    const email = uniqueEmail();
    const signUp = (name: string) =>
      auth.api.signUpEmail({
        body: { email, password: "correct horse battery", name, callbackURL: "/profile" },
        headers: request.headers,
        request,
        asResponse: false,
        returnHeaders: true,
      });

    const first = await signUp("First");
    const second = await signUp("Second");

    // The duplicate answer is deliberately indistinguishable — same null token,
    // no throw — so the browser cannot enumerate accounts. That is exactly why
    // the caller cannot react to it, and why the mail below is the only place
    // the truth can surface.
    expect(first.response.token ?? null).toBeNull();
    expect(second.response.token ?? null).toBeNull();
    expect(second.response.user.id).not.toBe(first.response.user.id); // synthetic, never stored

    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(sendMail.mock.calls[0]?.[0].subject).toBe("メールアドレスの確認");
    const notice = sendMail.mock.calls[1]?.[0];
    expect(notice?.to).toBe(email);
    expect(notice?.subject).toBe("既にアカウントが作成されています");
    // The link must be openable: the public origin, not the internal one.
    expect(notice?.text).toContain("https://app.example.test/signin");
  });
});

describe("creation never asks for legal consent (ADR-0201)", () => {
  const SMTP_ENV = { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" };
  const LEGAL_ENV = {
    MW_LEGAL_TERMS_URL: "https://legal.example/terms",
    MW_LEGAL_TERMS_VERSION: "rev-initial",
    MW_LEGAL_PRIVACY_URL: "https://legal.example/privacy",
    MW_LEGAL_PRIVACY_VERSION: "rev-initial",
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const acceptanceRows = () => t.db.select().from(legalAcceptances);

  it("configured: the server-side sign-up completes with no evidence of any kind and records nothing", async () => {
    // The configured posture lives in process.env (what
    // configuredLegalDocuments reads); the auth instance itself no longer
    // takes the legal contract at all.
    for (const [key, value] of Object.entries(LEGAL_ENV)) vi.stubEnv(key, value);
    const auth = makeCandidateAuth(getDb(), {});
    const email = uniqueEmail();
    await auth.api.signUpEmail({
      body: { email, password: "correct horse battery", name: "" },
    });
    expect(await t.db.select().from(candidateAuthUsers)).toHaveLength(1);
    expect(await t.db.select().from(persons).where(eq(persons.email, email))).toHaveLength(1);
    expect(await acceptanceRows()).toHaveLength(0);
    // No transport marker rides the creation either.
    const markers = await t.db
      .select()
      .from(candidateAuthVerifications)
      .where(like(candidateAuthVerifications.identifier, "legal-consent:%"));
    expect(markers).toHaveLength(0);
  });

  it("configured: the raw HTTP /api/auth/sign-up/email POST is accepted — the first session's gate is the choke, not creation", async () => {
    // The configured posture lives in process.env (what
    // configuredLegalDocuments reads); the auth instance itself no longer
    // takes the legal contract at all.
    for (const [key, value] of Object.entries(LEGAL_ENV)) vi.stubEnv(key, value);
    const accepted = await makeCandidateAuth(getDb(), {}).handler(
      new Request("http://localhost/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({
          email: uniqueEmail(),
          password: "correct horse battery",
          name: "",
        }),
      }),
    );
    expect(accepted.status).toBe(200);
    expect(await t.db.select().from(candidateAuthUsers)).toHaveLength(1);
    expect(await acceptanceRows()).toHaveLength(0);
  });

  it("configured magic link: a first-time open with no intent row creates the account and lands without an error code", async () => {
    const sendMail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => {});
    for (const [key, value] of Object.entries(LEGAL_ENV)) vi.stubEnv(key, value);
    const auth = makeCandidateAuth(getDb(), SMTP_ENV, sendMail);
    const sent = await auth.handler(
      new Request("http://localhost/api/auth/sign-in/magic-link", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({
          email: uniqueEmail(),
          callbackURL: "/profile",
          errorCallbackURL: "/signin",
        }),
      }),
    );
    expect(sent.status).toBe(200);
    const url = (sendMail.mock.calls[0]?.[0]?.text ?? "").match(/https?:\/\/\S+/)?.[0] as string;
    // The open arrives from ANOTHER device: a fresh request, no cookies.
    const verified = await auth.handler(new Request(url, { redirect: "manual" }));
    expect([302, 307]).toContain(verified.status);
    expect(
      new URL(verified.headers.get("location") ?? "", "http://localhost").searchParams.get("error"),
    ).toBeNull();
    expect(await t.db.select().from(candidateAuthUsers)).toHaveLength(1);
    expect(await acceptanceRows()).toHaveLength(0);
  });

  it("the /signin action path completes under the configured env and localizes nothing about consent", async () => {
    for (const [key, value] of Object.entries(LEGAL_ENV)) vi.stubEnv(key, value);
    const result = await signUpCandidate(enRequest("http://localhost/signin"), {
      email: uniqueEmail(),
      password: "correct horse battery",
    });
    expect(result.ok).toBe(true);
    expect(await acceptanceRows()).toHaveLength(0);
  });
});
