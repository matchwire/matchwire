import { observeAuth, sessionIn, sessionOf } from "../testing/auth-attempts";
import { randomUUID } from "node:crypto";
import {
  candidateAuthAccounts,
  candidateAuthSessions,
  candidateAuthUsers,
  candidateAuthVerifications,
  closeDb,
  interests,
  legalAcceptances,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq, like } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loader as apiAuthLoader } from "../routes/api-auth";
import { action as signInAction } from "../routes/signin";
import { getCandidateSession } from "../session.server";
import { FILLED_TOKEN_COLUMNS, NULL_TOKEN_COLUMNS } from "../testing/provider-tokens";
import { forceCandidateSmsOtp, TEST_SMS_OTP_CODE } from "../testing/sms-two-factor";
import {
  activateCandidateSmsTwoFactor,
  type CandidateSocialProvider,
  sendCandidateSmsChallengeCode,
  signInCandidateSocial,
  signUpCandidate,
  startCandidateSmsTwoFactor,
  verifyCandidateSmsChallenge,
} from "./candidate-actions.server";
import { getCandidateAuth } from "./candidate.server";
import { readOauthContinuation, registerOauthContinuation } from "./oauth-continuation.server";

/**
 * Social-login linking acceptance at the real-DB seam: the production
 * candidate instance (env-gated providers + trustedProviders policy) runs
 * its real callback handler against IdPs stubbed at the global-fetch
 * boundary. The provider endpoint URLs are fixed inside better-auth, so a
 * network-level mock server cannot intercept them — the fetch boundary is
 * the deepest reproducible seam. Google profiles ride decode-only id
 * tokens from the stubbed token endpoint; Facebook walks its
 * debug_token + graph profile pair; LinkedIn its OIDC userinfo.
 */

let t: TestDb;
let previousUrl: string | undefined;

const OAUTH_ENV = {
  MW_OAUTH_GOOGLE_CLIENT_ID: "gid",
  MW_OAUTH_GOOGLE_CLIENT_SECRET: "gsecret",
  MW_OAUTH_FACEBOOK_CLIENT_ID: "fb-id",
  MW_OAUTH_FACEBOOK_CLIENT_SECRET: "fb-secret",
  MW_OAUTH_LINKEDIN_CLIENT_ID: "li-id",
  MW_OAUTH_LINKEDIN_CLIENT_SECRET: "li-secret",
} as const;

// Per-test IdP staging: what each provider's stubbed endpoints report.
interface StagedIdp {
  facebook?: { id: string; name: string; email: string; email_verified?: boolean };
  linkedin?: { sub: string; name: string; email: string; email_verified: boolean };
  google?: { sub: string; name: string; email: string; email_verified: boolean };
}
let staged: StagedIdp = {};

function unsignedJwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.stub-signature`;
}

const realFetch = globalThis.fetch;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const idpFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === "https://graph.facebook.com") {
    if (url.pathname === "/v24.0/oauth/access_token") {
      return json({ access_token: "fb-at", token_type: "bearer", expires_in: 3600 });
    }
    if (url.pathname === "/debug_token") {
      return json({ data: { is_valid: true, app_id: "fb-id", user_id: staged.facebook?.id } });
    }
    if (url.pathname === "/me") {
      const facebook = staged.facebook;
      return json({
        id: facebook?.id,
        name: facebook?.name,
        email: facebook?.email,
        picture: { data: { url: "https://cdn.example/f.png" } },
        ...(facebook?.email_verified === undefined
          ? {}
          : { email_verified: facebook.email_verified }),
      });
    }
  }
  if (url.origin === "https://www.linkedin.com" && url.pathname === "/oauth/v2/accessToken") {
    return json({ access_token: "li-at", token_type: "bearer", expires_in: 3600 });
  }
  if (url.origin === "https://api.linkedin.com" && url.pathname === "/v2/userinfo") {
    return json({ ...staged.linkedin, picture: "https://cdn.example/l.png" });
  }
  if (url.origin === "https://oauth2.googleapis.com" && url.pathname === "/token") {
    return json({
      access_token: "g-at",
      token_type: "bearer",
      expires_in: 3600,
      refresh_token: "g-rt",
      refresh_token_expires_in: 7200,
      scope: "openid email profile",
      id_token: unsignedJwt({ iss: "https://accounts.google.com", aud: "gid", ...staged.google }),
    });
  }
  return realFetch(input as never, init);
};

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  for (const [key, value] of Object.entries(OAUTH_ENV)) process.env[key] = value;
  // The SMS second factor's tap: the log driver (nothing leaves the machine).
  vi.stubEnv("MW_SMS_PROVIDER", "log");
  vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "1000");
  await closeDb();
  vi.stubGlobal("fetch", idpFetch);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  for (const key of Object.keys(OAUTH_ENV)) delete process.env[key];
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  staged = {};
  await truncateAll(t.db);
  await t.db.insert(organizations).values({ name: "organization A" });
});

const uniqueEmail = () => `social-${randomUUID()}@example.com`;
const enRequest = () =>
  new Request("http://localhost/signin", { headers: { "accept-language": "en" } });

/** Start through the PRODUCTION action helper (errorCallbackURL included),
 * then drive the real callback handler carrying the signed state cookie. */
async function socialRoundTrip(provider: CandidateSocialProvider): Promise<Response> {
  const started = await signInCandidateSocial(enRequest(), provider);
  if (!started.ok) throw new Error(`social sign-in start refused: ${started.error}`);
  const state = new URL(started.url).searchParams.get("state");
  if (state === null) throw new Error("authorization URL carries no state");
  const stateCookie = started.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return await getCandidateAuth().handler(
    new Request(
      `http://localhost/api/auth/callback/${provider}?code=stub-code&state=${encodeURIComponent(state)}`,
      { headers: { cookie: stateCookie } },
    ),
  );
}

/** Password sign-up (session #1); optionally mark the local email verified. */
async function seedLocalCandidate(email: string, verified: boolean): Promise<void> {
  const result = await signUpCandidate(enRequest(), {
    email,
    password: "correct horse battery",
  });
  expect(result.ok).toBe(true);
  if (verified) {
    await t.db
      .update(candidateAuthUsers)
      .set({ emailVerified: true })
      .where(eq(candidateAuthUsers.email, email));
  }
}

function seedVerifiedLocalCandidate(email: string): Promise<void> {
  return seedLocalCandidate(email, true);
}

function seedUnverifiedLocalCandidate(email: string): Promise<void> {
  return seedLocalCandidate(email, false);
}

async function rowCounts() {
  return {
    users: (await t.db.select().from(candidateAuthUsers)).length,
    accounts: (await t.db.select().from(candidateAuthAccounts)).length,
    sessions: (await t.db.select().from(candidateAuthSessions)).length,
    persons: (await t.db.select().from(persons)).length,
  };
}

async function continuationRows() {
  return {
    continuations: await t.db
      .select({
        identifier: candidateAuthVerifications.identifier,
        value: candidateAuthVerifications.value,
      })
      .from(candidateAuthVerifications)
      .where(like(candidateAuthVerifications.identifier, "oauth-continuation:%")),
    interests: (await t.db.select().from(interests)).length,
  };
}

/** Start through the PRODUCTION /signin action (the social arm registers the continuation). */
async function startFromSignInAction(
  returnTo?: string,
): Promise<{ state: string; cookie: string }> {
  const form = new FormData();
  form.set("intent", "google");
  if (returnTo !== undefined) form.set("returnTo", returnTo);
  const request = new Request("http://localhost/signin", {
    method: "POST",
    body: form,
    headers: { "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await signInAction({ request, context, params: {} } as never);
    return new Response(null);
  });
  if (!(result instanceof Response)) throw new Error("social start did not redirect");
  const state = new URL(result.headers.get("location") ?? "").searchParams.get("state");
  if (state === null) throw new Error("authorization URL carries no state");
  const cookie = result.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return { state, cookie };
}

/** Drive the callback through the mounted route (the interceptor lives there). */
async function callbackThroughRoute(
  provider: CandidateSocialProvider,
  state: string,
  cookie?: string,
): Promise<Response> {
  const request = new Request(
    `http://localhost/api/auth/callback/${provider}?code=stub-code&state=${encodeURIComponent(state)}`,
    { headers: cookie === undefined ? {} : { cookie } },
  );
  const response = await apiAuthLoader({
    request,
    params: { "*": `callback/${provider}` },
    context: new RouterContextProvider(),
  } as never);
  if (!(response instanceof Response)) throw new Error("callback did not produce a Response");
  return response;
}

describe("untrusted facebook × existing same-email candidate", () => {
  it("IdP-unverified email is refused at /signin?error=account_not_linked with zero writes", async () => {
    const email = uniqueEmail();
    await seedVerifiedLocalCandidate(email);
    const before = await rowCounts();

    staged.facebook = { id: "fb-user-1", name: "FB Candidate", email };
    const response = await socialRoundTrip("facebook");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/signin?error=account_not_linked");
    expect(await rowCounts()).toEqual(before);
  });

  it("IdP-verified email links the facebook account to the SAME user and signs in", async () => {
    const email = uniqueEmail();
    await seedVerifiedLocalCandidate(email);
    const before = await rowCounts();

    staged.facebook = { id: "fb-user-2", name: "FB Candidate", email, email_verified: true };
    const response = await socialRoundTrip("facebook");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");

    const after = await rowCounts();
    expect(after.users).toBe(before.users);
    expect(after.persons).toBe(before.persons);
    expect(after.accounts).toBe(before.accounts + 1);
    expect(after.sessions).toBe(before.sessions + 1);
    const user = first(await t.db.select().from(candidateAuthUsers));
    const accounts = await t.db.select().from(candidateAuthAccounts);
    expect(accounts.map((row) => row.providerId).sort()).toEqual(["credential", "facebook"]);
    expect(accounts.every((row) => row.userId === user.id)).toBe(true);
  });
});

describe("trusted providers link implicitly to a verified local user", () => {
  it("linkedin links even when the IdP omits verification — the trust bypass itself", async () => {
    const email = uniqueEmail();
    await seedVerifiedLocalCandidate(email);

    // email_verified false isolates trust: an untrusted provider would be
    // refused here (the facebook case above), so the link succeeding proves
    // the trustedProviders bypass end-to-end.
    staged.linkedin = { sub: "li-user-1", name: "LI Candidate", email, email_verified: false };
    const response = await socialRoundTrip("linkedin");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
    const accounts = await t.db.select().from(candidateAuthAccounts);
    expect(accounts.map((row) => row.providerId).sort()).toEqual(["credential", "linkedin"]);
  });

  it("google (trusted) is still refused when the LOCAL user is unverified", async () => {
    const email = uniqueEmail();
    await seedUnverifiedLocalCandidate(email);
    const before = await rowCounts();

    staged.google = { sub: "g-user-1", name: "G Candidate", email, email_verified: true };
    const response = await socialRoundTrip("google");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/signin?error=account_not_linked");
    expect(await rowCounts()).toEqual(before);
  });
});

describe("what a provider returned is not kept", () => {
  const PROFILES = {
    google: { sub: "g-kept", email_verified: true },
    linkedin: { sub: "li-kept", email_verified: true },
    facebook: { id: "fb-kept", email_verified: true },
  };

  it.each(["google", "linkedin", "facebook"] as const)(
    "a first and a repeat %s sign-in leave the token columns null",
    async (provider) => {
      staged = {
        [provider]: { ...PROFILES[provider], name: "Candidate", email: uniqueEmail() },
      };
      expect((await socialRoundTrip(provider)).headers.get("location")).toBe("/");
      expect(await t.db.select().from(candidateAuthAccounts)).toEqual([
        expect.objectContaining({ providerId: provider, ...NULL_TOKEN_COLUMNS }),
      ]);

      await t.db.update(candidateAuthAccounts).set(FILLED_TOKEN_COLUMNS);
      expect((await socialRoundTrip(provider)).headers.get("location")).toBe("/");
      expect(await t.db.select().from(candidateAuthAccounts)).toEqual([
        expect.objectContaining({ providerId: provider, ...NULL_TOKEN_COLUMNS }),
      ]);
    },
  );
});

describe("recovering returnTo when retrying a consumed OAuth state", () => {
  it("creates one continuation in the starting realm only, preserves success and returns /signin?error=state_mismatch&returnTo=… on both retries without adding rows on GET", async () => {
    const observed = await observeAuth();
    const jobId = randomUUID();
    const returnTo = `/search/${jobId}`;
    const { state, cookie } = await startFromSignInAction(returnTo);
    const minted = await continuationRows();
    expect(minted.continuations).toEqual([
      { identifier: `oauth-continuation:${state}`, value: returnTo },
    ]);

    // A foreign-realm deep link registers nothing (the row never carries one).
    const foreign = await startFromSignInAction("/org/jobs");
    expect((await continuationRows()).continuations.map((row) => row.identifier)).not.toContain(
      `oauth-continuation:${foreign.state}`,
    );

    // The live callback: better-auth's own callbackURL lands on the deep
    // link, untouched by the interceptor, and the GET wrote nothing.
    staged.google = {
      sub: "g-cont-1",
      name: "G Candidate",
      email: uniqueEmail(),
      email_verified: true,
    };
    const before = await continuationRows();
    const success = await callbackThroughRoute("google", state, cookie);
    expect(success.status).toBe(302);
    expect(success.headers.get("location")).toBe(returnTo);
    expect(observed.starts).toEqual([]);
    expect(observed.prepared).toHaveLength(1);
    expect(observed.calls.map((c) => c.event)).toEqual(["candidate_created"]);
    expect(observed.calls[0]?.operation).toBe(observed.prepared[0]);
    expect(sessionIn(observed.calls[0])).toBe(sessionOf(success.headers, "candidate"));
    const [created] = await t.db.select().from(candidateAuthUsers);
    expect(observed.calls[0]?.writtenAt).toBe(created?.createdAt.toISOString());
    expect(observed.preparedAt[0]).toBeLessThanOrEqual(
      Date.parse(observed.calls[0]?.writtenAt ?? ""),
    );
    expect(await continuationRows()).toEqual(before);

    // The retry: the state is consumed, better-auth has lost the flow's
    // errorCallbackURL, and the parked continuation restores the deep link.
    const retried = await callbackThroughRoute("google", state);
    expect(retried.status).toBe(302);
    expect(retried.headers.get("location")).toBe(
      `/signin?error=state_mismatch&returnTo=%2Fsearch%2F${jobId}`,
    );
    // Read, never deleted: a second retry lands the same, and nothing grew.
    const again = await callbackThroughRoute("google", state);
    expect(again.headers.get("location")).toBe(
      `/signin?error=state_mismatch&returnTo=%2Fsearch%2F${jobId}`,
    );
    expect(await continuationRows()).toEqual(before);
    expect(before.interests).toBe(0);
  });

  it("returns plain /signin?error=state_mismatch for unknown or expired state", async () => {
    const unknown = await callbackThroughRoute("linkedin", "never-registered");
    expect(unknown.headers.get("location")).toBe("/signin?error=state_mismatch");

    await registerOauthContinuation(
      "expired-state",
      `/search/${randomUUID()}`,
      new Date(Date.now() - 11 * 60 * 1000),
    );
    // Present but past its TTL: the read refuses it on its own clock, and the
    // read deletes nothing.
    const identifiers = async () =>
      (await continuationRows()).continuations.map((row) => row.identifier);
    expect(await identifiers()).toContain("oauth-continuation:expired-state");
    expect(await readOauthContinuation("expired-state")).toBeNull();
    expect(await identifiers()).toContain("oauth-continuation:expired-state");
    // The next mint reaps it (better-auth's own verification lookups purge
    // expired rows too, so a callback would have swept it as a side effect).
    await startFromSignInAction(`/search/${randomUUID()}`);
    expect(await identifiers()).not.toContain("oauth-continuation:expired-state");
    // Past the reap this is the unknown-state landing again — the TTL refusal
    // itself is the direct read above, since no route can reach a row that
    // better-auth's lookup has not already swept.
    const expired = await callbackThroughRoute("linkedin", "expired-state");
    expect(expired.headers.get("location")).toBe("/signin?error=state_mismatch");
  });

  it("restores two independent flows with separate state and returnTo values", async () => {
    const a = await startFromSignInAction("/search/aaaaaaaa-0000-4000-8000-000000000001");
    const b = await startFromSignInAction("/search/bbbbbbbb-0000-4000-8000-000000000002");
    for (const flow of [a, b]) {
      staged.google = {
        sub: `g-${flow.state.slice(0, 8)}`,
        name: "G Candidate",
        email: uniqueEmail(),
        email_verified: true,
      };
      await callbackThroughRoute("google", flow.state, flow.cookie);
    }
    expect((await callbackThroughRoute("google", b.state)).headers.get("location")).toBe(
      "/signin?error=state_mismatch&returnTo=%2Fsearch%2Fbbbbbbbb-0000-4000-8000-000000000002",
    );
    expect((await callbackThroughRoute("google", a.state)).headers.get("location")).toBe(
      "/signin?error=state_mismatch&returnTo=%2Fsearch%2Faaaaaaaa-0000-4000-8000-000000000001",
    );
  });

  it("preserves the account_not_linked redirect for live state with and without a better-auth returnTo", async () => {
    const email = uniqueEmail();
    await seedUnverifiedLocalCandidate(email);
    staged.google = { sub: "g-unlinked", name: "G Candidate", email, email_verified: true };

    const plain = await startFromSignInAction();
    const refused = await callbackThroughRoute("google", plain.state, plain.cookie);
    expect(refused.headers.get("location")).toBe("/signin?error=account_not_linked");

    const carried = await startFromSignInAction("/search/x");
    const refusedCarried = await callbackThroughRoute("google", carried.state, carried.cookie);
    expect(refusedCarried.headers.get("location")).toBe(
      "/signin?returnTo=%2Fsearch%2Fx&error=account_not_linked",
    );
    // …and its retry, state gone, still knows the job.
    const retried = await callbackThroughRoute("google", carried.state);
    expect(retried.headers.get("location")).toBe(
      "/signin?error=state_mismatch&returnTo=%2Fsearch%2Fx",
    );
  });
});

describe("TOTP continuation after a social callback", () => {
  const withCookies = (headers: Headers, url = "http://localhost/profile") =>
    new Request(url, {
      headers: {
        "accept-language": "en",
        cookie: headers
          .getSetCookie()
          .map((line) => line.split(";")[0])
          .join("; "),
      },
    });

  it("sends a 2FA callback to the IdP sign-in challenge and creates a session only after SMS verification", async () => {
    const email = uniqueEmail();
    await seedVerifiedLocalCandidate(email);
    staged.linkedin = { sub: "li-2fa-user", name: "LI Candidate", email, email_verified: true };
    // Link + sign in once, then enroll SMS 2FA on that session.
    const firstCallback = await socialRoundTrip("linkedin");
    expect(firstCallback.headers.get("location")).toBe("/");
    const [user] = await t.db
      .select({ personId: candidateAuthUsers.personId })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.email, email));
    if (user === undefined) throw new Error("auth user missing");
    await t.db
      .update(persons)
      .set({ phone: "+819012345678", phoneContactUse: true })
      .where(eq(persons.id, user.personId));
    const started = await startCandidateSmsTwoFactor(withCookies(firstCallback.headers), {
      password: "correct horse battery",
      personId: user.personId,
    });
    expect(started.ok).toBe(true);
    await forceCandidateSmsOtp(t.db);
    const activated = await activateCandidateSmsTwoFactor(withCookies(firstCallback.headers), {
      code: TEST_SMS_OTP_CODE,
      personId: user.personId,
    });
    expect(activated.ok).toBe(true);
    await t.db.delete(candidateAuthSessions);

    const { calls } = await observeAuth();
    // The gated round trip: IdP possession alone mints NO session.
    const response = await socialRoundTrip("linkedin");
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "", "http://localhost");
    expect(location.pathname).toBe("/signin");
    expect(location.searchParams.get("returnTo")).toBe("/");
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(0);
    for (const line of response.headers.getSetCookie()) {
      if (line.startsWith("mw-cand.session_token=")) {
        expect(line.split(";")[0]).toBe("mw-cand.session_token=");
      }
    }
    const pendingCookie = response.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    expect(pendingCookie).toContain("mw-cand.two_factor=");

    expect(calls).toEqual([]);
    // The pending state completes on the same challenge machinery.
    const sent = await sendCandidateSmsChallengeCode(withCookies(response.headers), {
      onlyIfAbsent: true,
    });
    expect(sent.ok).toBe(true);
    await forceCandidateSmsOtp(t.db);
    const completed = await verifyCandidateSmsChallenge(withCookies(response.headers), {
      code: TEST_SMS_OTP_CODE,
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(1);
    expect(await getCandidateSession(withCookies(completed.headers))).not.toBeNull();
    expect(calls.map((c) => c.event)).toEqual(["login"]);
  });

  it("starts a session at / immediately without a continuation step when 2FA is off", async () => {
    const email = uniqueEmail();
    await seedVerifiedLocalCandidate(email);
    const { calls } = await observeAuth();
    staged.google = { sub: "g-plain-user", name: "G Candidate", email, email_verified: true };
    const response = await socialRoundTrip("google");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
    expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(2);
    expect(calls.map((c) => c.event)).toEqual(["login"]);
    expect(sessionIn(calls[0])).toBe(sessionOf(response.headers, "candidate"));
  });
});

describe("first social login creates an account without consent even in a configured environment (ADR-0201)", () => {
  const LEGAL_ENV = {
    MW_LEGAL_TERMS_URL: "https://legal.example/terms",
    MW_LEGAL_TERMS_VERSION: "rev-initial",
    MW_LEGAL_PRIVACY_URL: "https://legal.example/privacy",
    MW_LEGAL_PRIVACY_VERSION: "rev-initial",
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    // The suite-wide SMS taps live in process.env for every test.
    vi.stubEnv("MW_SMS_PROVIDER", "log");
    vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "1000");
  });

  it("creates an account at / without cookie evidence or ledger rows and defers consent to the first session gate", async () => {
    for (const [key, value] of Object.entries(LEGAL_ENV)) vi.stubEnv(key, value);
    const before = await rowCounts();
    staged.google = {
      sub: "g-first-1",
      name: "First",
      email: uniqueEmail(),
      email_verified: true,
    };
    const response = await socialRoundTrip("google");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
    const after = await rowCounts();
    expect(after.users).toBe(before.users + 1);
    expect(after.persons).toBe(before.persons + 1);
    expect(after.sessions).toBe(before.sessions + 1);
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);
  });
});
