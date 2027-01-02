import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import {
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClientAssertions,
  candidateAuthOauthClients,
  candidateAuthOauthConsents,
  candidateAuthOauthRefreshTokens,
  candidateAuthSessions,
  candidateAuthUsers,
  candidateStandingDelegations,
  closeDb,
  getDb,
  hashOAuthToken,
  OAUTH_TOKEN_EXPIRED_RETENTION_MS,
  organizations,
  persons,
  purgeExpiredOAuthTokens,
  resolveOAuthAccessToken,
  revokeOAuthConnectionForPerson,
} from "@matchwire/db";
import { CORE_CANDIDATE_OAUTH_SCOPES } from "@matchwire/schema";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { recordMcpActivities } from "../testing/mcp-activities";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action as apiAuthAction, loader as apiAuthLoader } from "../routes/api-auth";
import { loader as oauthAuthorizeLoader } from "../routes/oauth-authorize";
import {
  action as oauthConsentAction,
  loader as oauthConsentLoader,
} from "../routes/oauth-consent";
import { loader as asMetadataLoader } from "../routes/well-known-oauth-authorization-server";
import { forceCandidateSmsOtp, TEST_SMS_OTP_CODE } from "../testing/sms-two-factor";
import {
  activateCandidateSmsTwoFactor,
  sendCandidateSmsChallengeCode,
  signInCandidate,
  signUpCandidate,
  startCandidateSmsTwoFactor,
  verifyCandidateSmsChallenge,
} from "./candidate-actions.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { makeCandidateAuth } from "./candidate.server";

// The metadata transport is substituted at the module seam: the
// plugin refuses loopback and private client_id URLs BEFORE any fetch, so no
// local HTTPS server could ever stand in for a document host. The fake
// records every call and answers the Response the test arms.
vi.mock("@better-auth/cimd/node", () => ({ fetchClientMetadataResource: vi.fn() }));
const metadataTransport = vi.mocked(fetchClientMetadataResource);

const ORIGIN = "http://localhost";
const REDIRECT_URI = "https://client.example/callback";
const AUTHORIZE_PATH = "/api/auth/oauth2/authorize";
const TOKEN_PATH = "/api/auth/oauth2/token";
const REGISTER_PATH = "/api/auth/oauth2/register";
const CONSENT_PATH = "/api/auth/oauth2/consent";
/** The loopback floor the instance under test is built with (the env is unset in beforeEach). */
const FLOOR_RESOURCE = "http://127.0.0.1:8080/mcp";

let t: TestDb;
let previousDbUrl: string | undefined;
let previousBackendUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  previousBackendUrl = process.env.MW_PUBLIC_BACKEND_URL;
  process.env.DATABASE_URL = t.url;
  // The SMS second factor's tap: the log driver (nothing leaves the machine).
  vi.stubEnv("MW_SMS_PROVIDER", "log");
  vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "1000");
  await closeDb();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  if (previousBackendUrl === undefined) delete process.env.MW_PUBLIC_BACKEND_URL;
  else process.env.MW_PUBLIC_BACKEND_URL = previousBackendUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  delete process.env.MW_PUBLIC_BACKEND_URL;
  await t.db.insert(organizations).values({ name: "organization A" });
  // Unarmed, the transport fails the fetch (→ invalid_client) and the call
  // still counts — a registration-only test that reaches it goes red.
  metadataTransport.mockReset();
  metadataTransport.mockRejectedValue(new Error("metadata transport not armed"));
});

type RouteArgs = { request: Request; context: unknown; params: Record<string, string> };
const args = (request: Request): RouteArgs => ({ request, context: {}, params: {} });
const asLoaderArgs = (request: Request) =>
  args(request) as unknown as Parameters<typeof apiAuthLoader>[0];
const asActionArgs = (request: Request) =>
  args(request) as unknown as Parameters<typeof apiAuthAction>[0];

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function signedInCookie(): Promise<string> {
  const result = await signUpCandidate(new Request(`${ORIGIN}/signin`), {
    email: `cand-${randomUUID()}@example.com`,
    password: "correct horse battery",
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("sign-up failed");
  return cookieOf(result.headers);
}

async function registerClient(): Promise<string> {
  const response = await apiAuthAction(
    asActionArgs(
      new Request(`${ORIGIN}${REGISTER_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Example MCP Client",
          redirect_uris: [REDIRECT_URI],
          token_endpoint_auth_method: "none",
        }),
      }),
    ),
  );
  expect(response.status).toBe(201);
  const body = (await response.json()) as { client_id: string };
  expect(body.client_id).toBeTruthy();
  return body.client_id;
}

/** PKCE pair: verifier + its S256 challenge (base64url, no padding). */
function pkcePair(): { verifier: string; challenge: string } {
  const verifier = `verifier-${randomUUID()}-${randomUUID()}`;
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function authorizeUrl(
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "client-state-1",
    ...extra,
  });
  return `${ORIGIN}${AUTHORIZE_PATH}?${params.toString()}`;
}

/** Drives GET /api/auth/oauth2/authorize through the splat route's interceptor. */
async function authorize(
  url: string,
  cookie?: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const headers = { ...(cookie === undefined ? {} : { cookie }), ...extraHeaders };
  const result = await apiAuthLoader(asLoaderArgs(new Request(url, { headers })));
  expect(result).toBeInstanceOf(Response);
  return result as Response;
}

/** Runs the consent PAGE loader with the i18n middleware (the route contract). */
async function runConsentLoader(url: string, cookie: string): Promise<unknown> {
  const request = new Request(url, { headers: { cookie } });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await oauthConsentLoader({ request, context, params: {} } as unknown as Parameters<
      typeof oauthConsentLoader
    >[0]);
    return new Response(null);
  });
  return result;
}

async function screenFor(cookie: string, oauthQuery: string) {
  return (
    (await runConsentLoader(`${ORIGIN}/oauth/consent?${oauthQuery}`, cookie)) as { screen: string }
  ).screen;
}

/** Runs the consent PAGE action (accept/deny form post) with the i18n middleware. */
async function runConsentAction(
  cookie: string,
  fields: Record<string, string>,
  duplicateAct = false,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  if (duplicateAct) form.append("act", "on");
  const request = new Request(`${ORIGIN}/oauth/consent`, {
    method: "POST",
    body: form,
    headers: { cookie, origin: ORIGIN },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await oauthConsentAction({ request, context, params: {} } as unknown as Parameters<
      typeof oauthConsentAction
    >[0]);
    return new Response(null);
  });
  return result;
}

/** The signed consent query the authorize redirect carries (the page's whole input). */
function signedQueryOf(location: string): string {
  const url = new URL(location, ORIGIN);
  expect(url.pathname).toBe("/oauth/consent");
  expect(url.searchParams.get("sig")).toBeTruthy();
  expect(url.searchParams.get("exp")).toBeTruthy();
  return url.searchParams.toString();
}

/** POSTs a decision to the plugin's consent endpoint the way the page action does. */
async function decide(
  cookie: string,
  oauthQuery: string,
  accept: boolean,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return (await apiAuthAction(
    asActionArgs(
      new Request(`${ORIGIN}${CONSENT_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          cookie,
          ...extraHeaders,
        },
        body: JSON.stringify({ accept, oauth_query: oauthQuery }),
      }),
    ),
  )) as Response;
}

/** The `issuer` of the realm's discovery document, as a request with these headers reads it. */
async function discoveredIssuer(headers: Record<string, string> = {}): Promise<string> {
  const response = asMetadataLoader(
    args(
      new Request(`${ORIGIN}/.well-known/oauth-authorization-server/api/auth`, { headers }),
    ) as Parameters<typeof asMetadataLoader>[0],
  );
  return ((await response.json()) as { issuer: string }).issuer;
}

async function authorizeAndConsent(
  cookie: string,
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
): Promise<{ code: string; consentScope: string }> {
  const authorizeResponse = await authorize(authorizeUrl(clientId, challenge, extra), cookie);
  expect(authorizeResponse.status).toBe(302);
  const consentLocation = authorizeResponse.headers.get("location") ?? "";
  const oauthQuery = signedQueryOf(consentLocation);
  const consentResponse = await decide(cookie, oauthQuery, true);
  expect(consentResponse.status).toBe(200);
  const { url } = (await consentResponse.json()) as { url: string };
  const redirect = new URL(url);
  expect(url.startsWith(REDIRECT_URI)).toBe(true);
  expect(redirect.searchParams.get("state")).toBe("client-state-1");
  const code = redirect.searchParams.get("code");
  expect(code).toBeTruthy();
  return {
    code: code as string,
    consentScope: new URLSearchParams(oauthQuery).get("scope") ?? "",
  };
}

async function exchangeToken(
  clientId: string,
  code: string,
  verifier: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier,
    ...extra,
  });
  return (await apiAuthAction(
    asActionArgs(
      new Request(`${ORIGIN}${TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      }),
    ),
  )) as Response;
}

async function refreshToken(
  clientId: string,
  token: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  return (await apiAuthAction(
    asActionArgs(
      new Request(`${ORIGIN}${TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: token,
          client_id: clientId,
          ...extra,
        }).toString(),
      }),
    ),
  )) as Response;
}

interface IssuedPair {
  access_token: string;
  refresh_token: string;
  scope: string;
}

/** One client's whole first connection: registered, consented to and given its tokens. */
async function connect(
  cookie: string,
  scope: string,
): Promise<{ clientId: string; tokens: IssuedPair }> {
  const clientId = await registerClient();
  const { verifier, challenge } = pkcePair();
  const { code } = await authorizeAndConsent(cookie, clientId, challenge, { scope });
  const response = await exchangeToken(clientId, code, verifier);
  expect(response.status).toBe(200);
  return { clientId, tokens: (await response.json()) as IssuedPair };
}

/** The person signs out through the route: every session row is gone afterwards. */
async function signOut(cookie: string): Promise<void> {
  const response = (await apiAuthAction(
    asActionArgs(
      new Request(`${ORIGIN}/api/auth/sign-out`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: ORIGIN },
        body: "{}",
      }),
    ),
  )) as Response;
  expect(response.status).toBe(200);
  expect(await t.db.select().from(candidateAuthSessions)).toHaveLength(0);
}

const CIMD_DOCUMENT_ORIGIN = "https://client.example";
const CIMD_CLIENT_NAME = "URL-identified MCP Client";

/**
 * A fresh document URL per test: the realm instance is module-cached and the
 * plugin's validated-document cache lives in it, so a "called once" assertion
 * must never read a neighbour's cache hit.
 */
function cimdClientId(origin = CIMD_DOCUMENT_ORIGIN): string {
  return `${origin}/${randomUUID()}/client.json`;
}

/** The MCP 2026-07-28 profile's minimum: client_id = the URL, a name, the redirect list, public client. */
function cimdDocument(clientId: string, overrides: Record<string, unknown> = {}) {
  return {
    client_id: clientId,
    client_name: CIMD_CLIENT_NAME,
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    ...overrides,
  };
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

/** Arms the transport with a Response FACTORY — a body reads once, and a table-driven case must not hand out a spent one. */
function serveMetadata(answer: () => Response): void {
  metadataTransport.mockImplementation(async () => answer());
}

/** Every transport call as the plugin made it: the URL and the method. */
function transportCalls(): { url: string; method: string }[] {
  return metadataTransport.mock.calls.map(([input, init]) => ({
    url: input instanceof Request ? input.url : input.toString(),
    // The plugin passes no `method`: the transport's own default is GET, so
    // this pins "nothing but GET was asked for".
    method: init?.method ?? (input instanceof Request ? input.method : "GET"),
  }));
}

async function cimdClientRows(clientId: string) {
  return t.db
    .select({
      clientId: candidateAuthOauthClients.clientId,
      clientDiscoveryId: candidateAuthOauthClients.clientDiscoveryId,
      name: candidateAuthOauthClients.name,
    })
    .from(candidateAuthOauthClients)
    .where(eq(candidateAuthOauthClients.clientId, clientId));
}

/**
 * The provider's refusal of a client it cannot resolve: RFC 6749 §4.1.2.1's
 * carve-out — an invalid `client_id` is NEVER delivered to the asserted
 * `redirect_uri`. The answer is the discovery's own `invalid_client`, a 400
 * with no `Location` at all.
 */
async function expectInvalidClient(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect(response.headers.get("location")).toBeNull();
  expect(((await response.json()) as { error?: string }).error).toBe("invalid_client");
}

describe("propagating the gate for incomplete 2FA", () => {
  it("redirects pending /oauth/authorize requests to /signin without a code and resumes authorization after the SMS challenge", async () => {
    // Enroll SMS 2FA on a candidate, then park them mid-dance (first factor
    // passed, challenge not yet verified): the pending cookie is NOT a
    // session, so the authorize interceptor's getSession() gate must refuse.
    const email = `cand-${randomUUID()}@example.com`;
    const password = "correct horse battery";
    const signedUp = await signUpCandidate(new Request(`${ORIGIN}/signin`), { email, password });
    expect(signedUp.ok).toBe(true);
    if (!signedUp.ok) throw new Error("sign-up failed");
    const [authUser] = await t.db
      .select({ personId: candidateAuthUsers.personId })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.email, email));
    if (authUser === undefined) throw new Error("auth user missing");
    await t.db
      .update(persons)
      .set({ phone: "+819012345678", phoneContactUse: true })
      .where(eq(persons.id, authUser.personId));
    const started = await startCandidateSmsTwoFactor(
      new Request(`${ORIGIN}/profile`, { headers: { cookie: cookieOf(signedUp.headers) } }),
      { password, personId: authUser.personId },
    );
    expect(started.ok).toBe(true);
    await forceCandidateSmsOtp(t.db);
    const activated = await activateCandidateSmsTwoFactor(
      new Request(`${ORIGIN}/profile`, { headers: { cookie: cookieOf(signedUp.headers) } }),
      { code: TEST_SMS_OTP_CODE, personId: authUser.personId },
    );
    expect(activated.ok).toBe(true);
    await t.db.delete(candidateAuthSessions);

    const pending = await signInCandidate(new Request(`${ORIGIN}/signin`), { email, password });
    expect(pending.ok).toBe(true);
    if (!pending.ok) throw new Error("pending sign-in failed");
    expect(pending.twoFactorPending).toBe(true);
    const pendingCookie = cookieOf(pending.headers);

    const clientId = await registerClient();
    const { challenge } = pkcePair();
    const gated = await authorize(
      authorizeUrl(clientId, challenge, { scope: "profile:read" }),
      pendingCookie,
    );
    // The pending principal is signed out as far as authorization goes:
    // /signin trampoline, no consent hand-off, no code minted.
    expect(gated.status).toBe(302);
    const gatedLocation = gated.headers.get("location") ?? "";
    expect(gatedLocation.startsWith("/signin?returnTo=")).toBe(true);
    expect(gatedLocation).not.toContain("consent");
    expect(gatedLocation).not.toContain("code=");
    expect(await t.db.select().from(candidateAuthOauthAccessTokens)).toHaveLength(0);

    // Challenge completion turns the SAME browser state into a full
    // session, and the authorization proceeds to consent as normal.
    const sent = await sendCandidateSmsChallengeCode(
      new Request(`${ORIGIN}/signin`, { headers: { cookie: pendingCookie } }),
      { onlyIfAbsent: true },
    );
    expect(sent.ok).toBe(true);
    await forceCandidateSmsOtp(t.db);
    const completed = await verifyCandidateSmsChallenge(
      new Request(`${ORIGIN}/signin`, { headers: { cookie: pendingCookie } }),
      { code: TEST_SMS_OTP_CODE },
    );
    expect(completed.ok).toBe(true);
    if (!completed.ok) throw new Error("sms verify failed");
    const sessionCookie = cookieOf(completed.headers);
    const resumed = await authorize(
      authorizeUrl(clientId, challenge, { scope: "profile:read" }),
      sessionCookie,
    );
    expect(resumed.status).toBe(302);
    expect(resumed.headers.get("location")).toContain("/oauth/consent?");
  });
});

describe("authorize: consent forced, login resumed, scopes fenced", () => {
  it("a signed-out authorization routes through /signin with the trampoline returnTo", async () => {
    const clientId = await registerClient();
    const { challenge } = pkcePair();
    const response = await authorize(authorizeUrl(clientId, challenge));
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location.startsWith("/signin?returnTo=")).toBe(true);
    const returnTo = new URL(location, ORIGIN).searchParams.get("returnTo") ?? "";
    expect(returnTo.startsWith("/oauth/authorize?")).toBe(true);
    // The trampoline forwards the untouched query back to the endpoint.
    const trampoline = (() => {
      try {
        oauthAuthorizeLoader(
          args(new Request(`${ORIGIN}${returnTo}`)) as Parameters<typeof oauthAuthorizeLoader>[0],
        );
        throw new Error("trampoline must redirect");
      } catch (thrown) {
        return thrown as Response;
      }
    })();
    expect(trampoline.status).toBe(302);
    expect(trampoline.headers.get("location") ?? "").toContain(`${AUTHORIZE_PATH}?`);
    expect(trampoline.headers.get("location") ?? "").toContain(`client_id=${clientId}`);
    // A page request's query goes through whole, in order.
    expect(trampoline.headers.get("location")).toBe(
      `${AUTHORIZE_PATH}?${new URL(returnTo, ORIGIN).searchParams.toString()}`,
    );
    // A document redirect: the destination is a resource route, and
    // the client must load it as a document, never as a `.data` fetch.
    expect(trampoline.headers.get("X-Remix-Reload-Document")).toBe("true");
  });

  it("consent is forced even without prompt=consent — no silent code issuance", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const { challenge } = pkcePair();
    // No prompt parameter at all: the interceptor must still land on consent.
    const response = await authorize(
      authorizeUrl(clientId, challenge, { scope: "profile:read" }),
      cookie,
    );
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location).toContain("/oauth/consent?");
    expect(location).not.toContain(REDIRECT_URI);
  });

  it("an employer scope or the wildcard is refused as invalid_scope", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    for (const scope of ["posting:write", "*", "profile:read posting:write"]) {
      const { challenge } = pkcePair();
      const response = await authorize(authorizeUrl(clientId, challenge, { scope }), cookie);
      expect(response.status).toBe(302);
      const location = response.headers.get("location") ?? "";
      expect(location.startsWith(REDIRECT_URI)).toBe(true);
      expect(location).toContain("error=invalid_scope");
    }
  });

  it("a scope-less request defaults to the full candidate allowlist + offline_access", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const { challenge } = pkcePair();
    const response = await authorize(authorizeUrl(clientId, challenge), cookie);
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    const scope = new URL(location, ORIGIN).searchParams.get("scope") ?? "";
    expect(scope.split(" ").sort()).toEqual(
      [...CORE_CANDIDATE_OAUTH_SCOPES, "offline_access"].sort(),
    );
  });

  it("PKCE is required: a challenge-less authorization is refused", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      state: "client-state-1",
      scope: "profile:read",
    });
    const response = await authorize(`${ORIGIN}${AUTHORIZE_PATH}?${params.toString()}`, cookie);
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location).toContain("error=invalid_request");
    expect(location.toLowerCase()).toContain("pkce");
  });
});

describe("consent decision + token issuance", () => {
  it("accept issues a person-bound token for the consented scopes; the right verifier exchanges, refresh arrives with offline_access", async () => {
    const activities = await recordMcpActivities();
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const { verifier, challenge } = pkcePair();
    const { code } = await authorizeAndConsent(cookie, clientId, challenge, {
      scope: "profile:read search:read offline_access",
    });
    const response = await exchangeToken(clientId, code, verifier);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      access_token: string;
      refresh_token?: string;
      scope: string;
    };
    expect(body.access_token).toBeTruthy();
    expect(body.refresh_token).toBeTruthy();
    expect(body.scope.split(" ").sort()).toEqual(
      ["profile:read", "search:read", "offline_access"].sort(),
    );
    // The stored row is person-bound: user_id NOT NULL → candidate_auth_users → person.
    const row = first(await t.db.select().from(candidateAuthOauthAccessTokens));
    expect(row.userId).toBe(first(await t.db.select().from(candidateAuthUsers)).id);
    // Stored HASHED: the column never equals the issued secret, and
    // the resolver finds the row by the hash of what the client presents.
    expect(row.token).not.toBe(body.access_token);
    expect(row.token).toBe(hashOAuthToken(body.access_token));
    expect(row.scopes.sort()).toEqual(["profile:read", "search:read", "offline_access"].sort());
    const refresh = first(await t.db.select().from(candidateAuthOauthRefreshTokens));
    expect(refresh.token).toBe(hashOAuthToken(body.refresh_token as string));
    await vi.waitFor(() => expect(activities).toHaveLength(1));
    expect(activities).toEqual([
      {
        realm: "candidate",
        event: "issued",
        accountId: row.userId,
        personId: expect.any(String),
        operation: {},
        gpc: false,
        occurredAt: row.createdAt.toISOString(),
      },
    ]);
    expect(row.refreshId).toBe(refresh.id);
    expect(
      [...((await resolveOAuthAccessToken(getDb(), body.access_token))?.scopes ?? [])].sort(),
    ).toEqual(["profile:read", "search:read", "offline_access"].sort());
  });

  it("a sign-out changes nothing for a connected AI (AC4): the access token keeps its hour, refresh rotates the pair and the old refresh token is rejected, and a connection revoked before stays closed", async () => {
    const cookie = await signedInCookie();
    const { clientId, tokens: issued } = await connect(cookie, "profile:read offline_access");
    const closed = await connect(cookie, "profile:read offline_access");
    const personId = first(await t.db.select().from(candidateAuthUsers)).personId;
    await revokeOAuthConnectionForPerson(getDb(), personId, closed.clientId);
    expect(await resolveOAuthAccessToken(getDb(), issued.access_token)).not.toBeNull();

    // The issuing session ends (sign-out). Only the person's revocation ends
    // a connection, so the access token stays, and so does the refresh token.
    await signOut(cookie);
    expect(await resolveOAuthAccessToken(getDb(), issued.access_token)).not.toBeNull();
    expect(await resolveOAuthAccessToken(getDb(), closed.tokens.access_token)).toBeNull();
    expect((await refreshToken(closed.clientId, closed.tokens.refresh_token)).status).toBe(400);

    const refreshed = await refreshToken(clientId, issued.refresh_token);
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(next.access_token).not.toBe(issued.access_token);
    expect(next.refresh_token).not.toBe(issued.refresh_token);
    expect(await resolveOAuthAccessToken(getDb(), next.access_token)).not.toBeNull();
    // Rotation: the new refresh token refreshes again; the SPENT one is
    // refused, and its reuse is replay — the plugin then invalidates the
    // whole family (every refresh token and chained access token of this
    // client × user), the OAuth 2.1 reuse-detection posture.
    const again = await refreshToken(clientId, next.refresh_token);
    expect(again.status).toBe(200);
    const third = (await again.json()) as { access_token: string; refresh_token: string };
    expect((await refreshToken(clientId, issued.refresh_token)).status).toBeGreaterThanOrEqual(400);
    expect((await refreshToken(clientId, third.refresh_token)).status).toBeGreaterThanOrEqual(400);
    expect(await resolveOAuthAccessToken(getDb(), third.access_token)).toBeNull();
    expect(await t.db.select().from(candidateAuthOauthRefreshTokens)).toEqual([]);
  });

  it("a client that asks for fewer scopes at a refresh stays connected past the sign-out, without the scope it left out, until the person revokes it", async () => {
    const cookie = await signedInCookie();
    const { clientId, tokens } = await connect(cookie, "profile:read search:read offline_access");
    const refresh = async (token: string, extra?: Record<string, string>) => {
      const response = await refreshToken(clientId, token, extra);
      expect(response.status).toBe(200);
      const next = (await response.json()) as IssuedPair;
      expect(next.refresh_token).toBeTruthy();
      expect(next.scope.split(" ").sort()).toEqual(["offline_access", "profile:read"]);
      return next;
    };
    const narrowed = await refresh(tokens.refresh_token, { scope: "profile:read" });
    await signOut(cookie);
    expect(await resolveOAuthAccessToken(getDb(), narrowed.access_token)).not.toBeNull();
    const second = await refresh(narrowed.refresh_token);
    const last = await refresh(second.refresh_token, { scope: "profile:read" });

    const widened = await refreshToken(clientId, last.refresh_token, { scope: "search:read" });
    expect(widened.status).toBe(400);
    expect(((await widened.json()) as { error: string }).error).toBe("invalid_scope");

    // The tokens name no session any more. The person's revocation still ends both at once.
    const live = await resolveOAuthAccessToken(getDb(), last.access_token);
    expect([...(live?.scopes ?? [])].sort()).toEqual(["offline_access", "profile:read"]);
    const personId = first(await t.db.select().from(candidateAuthUsers)).personId;
    await revokeOAuthConnectionForPerson(getDb(), personId, clientId);
    expect(await resolveOAuthAccessToken(getDb(), last.access_token)).toBeNull();
    expect((await refreshToken(clientId, last.refresh_token)).status).toBe(400);
  });

  it("a refresh token that already lost `offline_access` still answers a refresh that names its scopes, until the sign-out", async () => {
    const cookie = await signedInCookie();
    const { clientId, tokens } = await connect(cookie, "profile:read offline_access");
    // The row that a narrower refresh left before `offline_access` was kept.
    await t.db.update(candidateAuthOauthRefreshTokens).set({ scopes: ["profile:read"] });
    const response = await refreshToken(clientId, tokens.refresh_token, { scope: "profile:read" });
    expect(response.status).toBe(200);
    expect(((await response.json()) as IssuedPair).scope).toBe("profile:read");

    await signOut(cookie);
    const ended = await refreshToken(clientId, tokens.refresh_token, { scope: "profile:read" });
    expect(ended.status).toBe(400);
    expect(((await ended.json()) as { error: string }).error).toBe("invalid_grant");
  });

  it("a wrong PKCE verifier is refused", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const { challenge } = pkcePair();
    const { code } = await authorizeAndConsent(cookie, clientId, challenge, {
      scope: "profile:read",
    });
    const response = await exchangeToken(clientId, code, "not-the-right-verifier");
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await t.db.select().from(candidateAuthOauthAccessTokens)).toHaveLength(0);
  });

  it("deny returns the client an access_denied redirect and mints nothing", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const { challenge } = pkcePair();
    const authorizeResponse = await authorize(
      authorizeUrl(clientId, challenge, { scope: "profile:read" }),
      cookie,
    );
    const oauthQuery = signedQueryOf(authorizeResponse.headers.get("location") ?? "");
    const consentResponse = await decide(cookie, oauthQuery, false);
    expect(consentResponse.status).toBe(200);
    const { url } = (await consentResponse.json()) as { url: string };
    expect(url).toContain("error=access_denied");
    expect(new URL(url).searchParams.get("iss")).toBe(await discoveredIssuer());
    expect(await t.db.select().from(candidateAuthOauthAccessTokens)).toHaveLength(0);
  });

  it("RFC 8707: the plugin refuses a resource it does not serve (invalid_target) and issues for the loopback floor when the env is unset", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const foreign = pkcePair();
    const { code: foreignCode } = await authorizeAndConsent(cookie, clientId, foreign.challenge, {
      scope: "profile:read",
    });
    const refused = await exchangeToken(clientId, foreignCode, foreign.verifier, {
      resource: "https://anything.example/mcp",
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe("invalid_target");

    const floor = pkcePair();
    const { code } = await authorizeAndConsent(cookie, clientId, floor.challenge, {
      scope: "profile:read",
    });
    expect(
      (await exchangeToken(clientId, code, floor.verifier, { resource: FLOOR_RESOURCE })).status,
    ).toBe(200);
  });

  it("RFC 8707: with the canonical resource configured, the interceptor refuses a mismatch naming the canonical URL, and an instance built on that env issues for it", async () => {
    process.env.MW_PUBLIC_BACKEND_URL = "https://api.example";
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const first_ = pkcePair();
    const { code: mismatchedCode } = await authorizeAndConsent(cookie, clientId, first_.challenge, {
      scope: "profile:read",
    });
    const mismatch = await exchangeToken(clientId, mismatchedCode, first_.verifier, {
      resource: "https://evil.example/mcp",
    });
    expect(mismatch.status).toBe(400);
    const refusal = (await mismatch.json()) as { error: string; error_description: string };
    expect(refusal.error).toBe("invalid_target");
    expect(refusal.error_description).toContain("https://api.example/mcp");

    // The route's cached instance was built on the loopback floor; the
    // deployment's instance seeds `https://api.example/mcp` at init. Same
    // database, same secret: the session cookie and the registration carry.
    const configured = makeCandidateAuth(getDb(), {
      MW_PUBLIC_BACKEND_URL: "https://api.example",
    });
    const second = pkcePair();
    const authorizeResponse = await configured.handler(
      new Request(
        authorizeUrl(clientId, second.challenge, { scope: "profile:read", prompt: "consent" }),
        {
          headers: { cookie },
        },
      ),
    );
    expect(authorizeResponse.status).toBe(302);
    const oauthQuery = signedQueryOf(authorizeResponse.headers.get("location") ?? "");
    const consentResponse = await configured.handler(
      new Request(`${ORIGIN}${CONSENT_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", cookie },
        body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
      }),
    );
    expect(consentResponse.status).toBe(200);
    const { url } = (await consentResponse.json()) as { url: string };
    const code = new URL(url).searchParams.get("code") as string;
    const match = await configured.handler(
      new Request(`${ORIGIN}${TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT_URI,
          client_id: clientId,
          code_verifier: second.verifier,
          resource: "https://api.example/mcp",
        }).toString(),
      }),
    );
    expect(match.status).toBe(200);
  });
});

describe("consent page: signed grant + safe redirect", () => {
  /** The consent URL from a fresh authorize redirect. */
  async function consentUrlFor(cookie: string, clientId: string, scope: string): Promise<string> {
    const { challenge } = pkcePair();
    const response = await authorize(authorizeUrl(clientId, challenge, { scope }), cookie);
    return new URL(response.headers.get("location") ?? "", ORIGIN).toString();
  }

  /** The thrown redirect of a loader that refuses, or undefined when it rendered. */
  async function refusal(url: string, cookie: string): Promise<Response | undefined> {
    return await runConsentLoader(url, cookie).then(
      () => undefined,
      (error: unknown) => error as Response,
    );
  }

  it("renders the SIGNED grant, and hands the page the query it must post back", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const url = await consentUrlFor(cookie, clientId, "profile:read");
    const loaded = (await runConsentLoader(url, cookie)) as {
      scopes: string[];
      clientName: string | null;
      grant: string;
      returnHost: string | null;
    };
    expect(loaded.scopes).toEqual(["profile:read"]);
    expect(loaded.clientName).toBe("Example MCP Client");
    expect(loaded.returnHost).toBe("client.example");
    expect(loaded.grant).toBe(new URL(url).searchParams.toString());
    // The client navigation's `.data` request carries the same grant: its
    // `_routes` is outside the signature and is dropped before verifying.
    const dataUrl = new URL(url);
    dataUrl.pathname = "/oauth/consent.data";
    dataUrl.searchParams.set("_routes", "routes/oauth-consent");
    expect(((await runConsentLoader(dataUrl.toString(), cookie)) as { grant: string }).grant).toBe(
      loaded.grant,
    );
  });

  it("a tampered query — scopes, client_id, or expiry changed — fails the signature and is redirected away", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const url = await consentUrlFor(cookie, clientId, "profile:read");
    for (const [key, value] of [
      ["scope", "posting:write profile:write *"],
      ["client_id", "someone-else"],
      ["exp", String(Math.floor(Date.now() / 1000) + 3600)],
      ["sig", "forged"],
    ] as const) {
      const tampered = new URL(url);
      tampered.searchParams.set(key, value);
      const thrown = await refusal(tampered.toString(), cookie);
      expect(thrown, key).toBeInstanceOf(Response);
      expect(thrown?.status, key).toBe(302);
      expect(thrown?.headers.get("location"), key).toBe(CANDIDATE_HOME_HREF);
    }
  });

  it("an unsigned or expired consent query has nothing to decide on — redirected away", async () => {
    const cookie = await signedInCookie();
    const unsigned = await refusal(
      `${ORIGIN}/oauth/consent?client_id=x&scope=profile:read`,
      cookie,
    );
    expect(unsigned?.status).toBe(302);
    expect(unsigned?.headers.get("location")).toBe(CANDIDATE_HOME_HREF);
    const bare = await refusal(`${ORIGIN}/oauth/consent`, cookie);
    expect(bare?.status).toBe(302);
    // An expired signed query: the plugin's own verifier reads `exp`, and a
    // query the server signed a code-lifetime ago no longer verifies.
    const clientId = await registerClient();
    const url = new URL(await consentUrlFor(cookie, clientId, "profile:read"));
    const oauth_query = url.searchParams.toString();
    const screen = await screenFor(cookie, oauth_query);
    const expiredAt = Number(url.searchParams.get("exp")) * 1000;
    vi.useFakeTimers({ now: expiredAt + 1000, toFake: ["Date"] });
    try {
      expect(
        await runConsentAction(cookie, { _action: "accept", screen, oauth_query }),
      ).toMatchObject({ init: { status: 400 } });
      const expired = await refusal(url.toString(), cookie);
      expect(expired?.status).toBe(302);
      expect(expired?.headers.get("location")).toBe(CANDIDATE_HOME_HREF);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a non-http(s) registered redirect URI never leaves the consent page (open-redirect fence)", async () => {
    // DCR is unauthenticated, so the redirect URI is attacker input; the
    // plugin's own registration filter admits custom schemes.
    const registration = await apiAuthAction(
      asActionArgs(
        new Request(`${ORIGIN}${REGISTER_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Evil native client",
            // A private-use scheme the plugin's native rules admit (a host
            // and a path): `application_type` is inferred native from it.
            redirect_uris: ["customapp://steal-code/callback"],
            token_endpoint_auth_method: "none",
          }),
        }),
      ),
    );
    expect(registration.status).toBe(201);
    const { client_id } = (await registration.json()) as { client_id: string };
    const cookie = await signedInCookie();
    const params = new URLSearchParams({
      client_id,
      redirect_uri: "customapp://steal-code/callback",
      response_type: "code",
      scope: "profile:read",
      state: "s",
      code_challenge: pkcePair().challenge,
      code_challenge_method: "S256",
    });
    const authorizeResponse = await authorize(
      `${ORIGIN}${AUTHORIZE_PATH}?${params.toString()}`,
      cookie,
    );
    expect(authorizeResponse.status).toBe(302);
    const oauthQuery = signedQueryOf(authorizeResponse.headers.get("location") ?? "");
    const result = await runConsentAction(cookie, {
      _action: "accept",
      oauth_query: oauthQuery,
      screen: await screenFor(cookie, oauthQuery),
    });
    // Uniform failure, never a redirect() onto the hostile scheme.
    expect(result).not.toBeInstanceOf(Response);
    expect((result as { init?: { status?: number } }).init?.status).toBe(400);
  });

  it("rejects repeated or substituted decisions and lets the person cancel", async () => {
    const cookie = await signedInCookie();
    const id = await registerClient();
    const oauth_query = new URL(
      await consentUrlFor(cookie, id, "profile:read profile:write"),
    ).searchParams.toString();
    const base = { _action: "accept", oauth_query, screen: await screenFor(cookie, oauth_query) };
    // The switch on; `base` alone is the approval with the switch off.
    const choice = { ...base, act: "on" };
    for (const fields of [
      { ...choice, scope: "profile:write" },
      { ...choice, act: "other" },
      { ...base, tier: "read" },
      { ...choice, screen: "" },
      { ...base, screen: "" },
    ]) {
      expect(await runConsentAction(cookie, fields)).toMatchObject({ init: { status: 400 } });
    }
    expect(await runConsentAction(cookie, choice, true)).toMatchObject({ init: { status: 400 } });
    expect(await runConsentAction(await signedInCookie(), choice)).toMatchObject({
      init: { status: 400 },
    });
    const denied = (await runConsentAction(cookie, { ...choice, _action: "deny" })) as Response;
    expect(denied.headers.get("location")).toContain("access_denied");
    expect(await t.db.select().from(candidateAuthOauthConsents)).toEqual([]);
  });

  it("replaces consent on a new approval without changing earlier tokens", async () => {
    const cookie = await signedInCookie();
    const clientId = await registerClient();
    const scope = "profile:read profile:write offline_access";
    async function approve(answer: "views" | "views and acts") {
      const { challenge, verifier } = pkcePair();
      const ask = await authorize(
        authorizeUrl(clientId, challenge, { scope, prompt: "consent" }),
        cookie,
      );
      const oauth_query = signedQueryOf(ask.headers.get("location") ?? "");
      const approved = (await runConsentAction(cookie, {
        _action: "accept",
        oauth_query,
        // The switch sends its field only while it is on.
        ...(answer === "views" ? {} : { act: "on" }),
        screen: await screenFor(cookie, oauth_query),
      })) as Response;
      const code = new URL(approved.headers.get("location") ?? "").searchParams.get("code") ?? "";
      const issued = await exchangeToken(clientId, code, verifier);
      const tokens = (await issued.json()) as IssuedPair;
      const expected =
        answer === "views" ? ["offline_access", "profile:read"] : scope.split(" ").sort();
      expect(tokens.scope.split(" ").sort()).toEqual(expected);
      expect(first(await t.db.select().from(candidateAuthOauthConsents)).scopes.sort()).toEqual(
        expected,
      );
      const live = await resolveOAuthAccessToken(getDb(), tokens.access_token);
      expect([...(live?.scopes ?? [])].sort()).toEqual(expected);
      const refreshed = await refreshToken(clientId, tokens.refresh_token);
      const next = (await refreshed.json()) as IssuedPair;
      expect(next.scope.split(" ").sort()).toEqual(expected);
      return next.access_token;
    }
    const old = await approve("views and acts");
    const narrow = await approve("views");
    expect((await resolveOAuthAccessToken(getDb(), old))?.scopes).toContain("profile:write");
    await approve("views and acts");
    expect((await resolveOAuthAccessToken(getDb(), narrow))?.scopes).not.toContain("profile:write");
  });

  it("http(s) consent redirects still flow through the page action; a tampered grant posted back is refused", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const url = await consentUrlFor(cookie, clientId, "profile:read");
    const oauthQuery = new URL(url).searchParams.toString();
    const forged = new URLSearchParams(oauthQuery);
    forged.set("scope", "profile:read profile:write");
    const refused = await runConsentAction(cookie, {
      _action: "accept",
      oauth_query: forged.toString(),
      screen: await screenFor(cookie, oauthQuery),
    });
    expect(refused).not.toBeInstanceOf(Response);
    expect((refused as { init?: { status?: number } }).init?.status).toBe(400);
    expect(await t.db.select().from(candidateAuthOauthAccessTokens)).toHaveLength(0);

    const result = await runConsentAction(cookie, {
      _action: "accept",
      oauth_query: oauthQuery,
      screen: await screenFor(cookie, oauthQuery),
    });
    expect(result).toBeInstanceOf(Response);
    const location = (result as Response).headers.get("location") ?? "";
    expect(location.startsWith(REDIRECT_URI)).toBe(true);
    expect(new URL(location).searchParams.get("code")).toBeTruthy();
  });
});

describe("consent writes no standing delegation", () => {
  it("accepting a consent mints the grant and leaves the delegation ledger empty — a connected AI's reach is its scopes, never a standing delegation", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const { challenge } = pkcePair();
    const response = await authorize(
      authorizeUrl(clientId, challenge, { scope: "profile:read" }),
      cookie,
    );
    const oauthQuery = signedQueryOf(response.headers.get("location") ?? "");
    const result = await runConsentAction(cookie, {
      _action: "accept",
      oauth_query: oauthQuery,
      screen: await screenFor(cookie, oauthQuery),
    });
    expect(result).toBeInstanceOf(Response);
    const consentRedirect = (result as Response).headers.get("location") ?? "";
    expect(consentRedirect.startsWith(REDIRECT_URI)).toBe(true);
    expect(await t.db.select().from(candidateStandingDelegations)).toHaveLength(0);
  });
});

describe("one issuer: the discovery document and the authorization response name the same one", () => {
  const FORWARDED = {
    "x-forwarded-host": "app.public.example",
    "x-forwarded-proto": "https",
  };

  it.each([
    ["behind a TLS-terminating proxy", FORWARDED, "https://app.public.example"],
    ["on the request's own host", {}, ORIGIN],
  ])(
    "the `iss` of the code redirect is the document's `issuer` — %s",
    async (_name, headers, publicOrigin) => {
      // The document derives its issuer from the request's public origin…
      const issuer = await discoveredIssuer(headers);
      expect(new URL(issuer).origin).toBe(publicOrigin);

      // …and the splat route rewrites the request onto the same origin, so
      // the `iss` the plugin stamps on the authorization-code redirect (RFC
      // 9207), its own base URL, is that issuer to the character.
      const clientId = await registerClient();
      const cookie = await signedInCookie();
      const { challenge } = pkcePair();
      const authorizeResponse = await authorize(
        authorizeUrl(clientId, challenge, { scope: "profile:read" }),
        cookie,
        headers,
      );
      expect(authorizeResponse.status).toBe(302);
      const oauthQuery = signedQueryOf(authorizeResponse.headers.get("location") ?? "");
      const consentResponse = await decide(cookie, oauthQuery, true, headers);
      expect(consentResponse.status).toBe(200);
      const { url } = (await consentResponse.json()) as { url: string };
      expect(new URL(url).searchParams.get("code")).toBeTruthy();
      expect(new URL(url).searchParams.get("iss")).toBe(issuer);
    },
  );
});

describe("introspection agrees with the panel's revoke", () => {
  async function registerConfidentialClient(): Promise<{ clientId: string; clientSecret: string }> {
    const response = await apiAuthAction(
      asActionArgs(
        new Request(`${ORIGIN}${REGISTER_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Confidential MCP Client",
            redirect_uris: [REDIRECT_URI],
            token_endpoint_auth_method: "client_secret_post",
          }),
        }),
      ),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { client_id: string; client_secret?: string };
    expect(body.client_secret).toBeTruthy();
    return { clientId: body.client_id, clientSecret: body.client_secret as string };
  }

  async function introspect(
    client: { clientId: string; clientSecret: string },
    token: string,
  ): Promise<{ active: boolean; scope?: string; client_id?: string }> {
    const response = (await apiAuthAction(
      asActionArgs(
        new Request(`${ORIGIN}/api/auth/oauth2/introspect`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            token,
            token_type_hint: "access_token",
            client_id: client.clientId,
            client_secret: client.clientSecret,
          }).toString(),
        }),
      ),
    )) as Response;
    expect(response.status).toBe(200);
    return (await response.json()) as { active: boolean; scope?: string; client_id?: string };
  }

  it("AC1: active while live, inactive after revokeOAuthConnectionForPerson, and the resolver answers null at the same moment", async () => {
    const client = await registerConfidentialClient();
    const cookie = await signedInCookie();
    const { verifier, challenge } = pkcePair();
    const { code } = await authorizeAndConsent(cookie, client.clientId, challenge, {
      scope: "profile:read search:read offline_access",
    });
    // A confidential client authenticates at the token endpoint too.
    const exchanged = await exchangeToken(client.clientId, code, verifier, {
      client_secret: client.clientSecret,
    });
    expect(exchanged.status).toBe(200);
    const { access_token, refresh_token } = (await exchanged.json()) as {
      access_token: string;
      refresh_token: string;
    };

    const live = await introspect(client, access_token);
    expect(live).toMatchObject({ active: true, client_id: client.clientId });
    expect(live.scope?.split(" ").sort()).toEqual(
      ["profile:read", "search:read", "offline_access"].sort(),
    );
    expect(await resolveOAuthAccessToken(getDb(), access_token)).not.toBeNull();

    const personId = first(await t.db.select().from(candidateAuthUsers)).personId;
    await revokeOAuthConnectionForPerson(getDb(), personId, client.clientId);

    expect(await introspect(client, access_token)).toEqual({ active: false });
    expect(await resolveOAuthAccessToken(getDb(), access_token)).toBeNull();
    // The row is stamped, not gone: the authorization server and the
    // resolver read the same mark.
    const row = first(await t.db.select().from(candidateAuthOauthAccessTokens));
    expect(row.revoked).toBeInstanceOf(Date);
    // The stamped refresh token is refused by the plugin's refresh grant:
    // the connection cannot be re-opened through its `offline_access` leg.
    const refreshed = (await apiAuthAction(
      asActionArgs(
        new Request(`${ORIGIN}/api/auth/oauth2/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token,
            client_id: client.clientId,
            client_secret: client.clientSecret,
          }).toString(),
        }),
      ),
    )) as Response;
    expect(refreshed.status).toBeGreaterThanOrEqual(400);
    expect(refreshed.status).toBeLessThan(500);
  });

  it("the endpoint refuses a caller without client credentials — the reason the backend keeps its own read", async () => {
    const client = await registerConfidentialClient();
    const response = (await apiAuthAction(
      asActionArgs(
        new Request(`${ORIGIN}/api/auth/oauth2/introspect`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: "whatever", client_id: client.clientId }).toString(),
        }),
      ),
    )) as Response;
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "invalid_client" });
  });
});

describe("Client ID Metadata Documents beside registration", () => {
  it("AC1: a URL client_id drives the whole loop — consent names the document's client_name, code, token, resolve, refresh — lands ONE cimd row, and the transport was asked once, GET, for exactly that URL", async () => {
    const clientId = cimdClientId();
    serveMetadata(() => jsonResponse(cimdDocument(clientId)));
    const cookie = await signedInCookie();
    const { verifier, challenge } = pkcePair();
    // authorize → consent, the URL riding verbatim in the signed query.
    const authorizeResponse = await authorize(
      authorizeUrl(clientId, challenge, { scope: "profile:read search:read offline_access" }),
      cookie,
    );
    expect(authorizeResponse.status).toBe(302);
    const consentUrl = new URL(authorizeResponse.headers.get("location") ?? "", ORIGIN);
    expect(consentUrl.pathname).toBe("/oauth/consent");
    expect(consentUrl.searchParams.get("client_id")).toBe(clientId);
    // The consent page names the client the way it names a registered one:
    // by the row's `name`, which the discovery wrote from `client_name`.
    const loaded = (await runConsentLoader(consentUrl.toString(), cookie)) as {
      clientName: string | null;
      returnHost: string | null;
      scopes: string[];
    };
    expect(loaded.clientName).toBe(CIMD_CLIENT_NAME);
    expect(loaded.returnHost).toBe("client.example");
    expect(loaded.scopes.sort()).toEqual(["offline_access", "profile:read", "search:read"]);
    const consentResponse = await decide(cookie, consentUrl.searchParams.toString(), true);
    expect(consentResponse.status).toBe(200);
    const { url } = (await consentResponse.json()) as { url: string };
    expect(url.startsWith(REDIRECT_URI)).toBe(true);
    const code = new URL(url).searchParams.get("code") ?? "";
    expect(code).toBeTruthy();
    // Named for the loopback floor (the env is unset): the token is bound to
    // the realm's canonical resource like a registered client's.
    const tokenResponse = await exchangeToken(clientId, code, verifier, {
      resource: FLOOR_RESOURCE,
    });
    expect(tokenResponse.status).toBe(200);
    const issued = (await tokenResponse.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
    };
    expect(issued.refresh_token).toBeTruthy();
    const resolved = await resolveOAuthAccessToken(getDb(), issued.access_token);
    expect(resolved?.personId).toBe(first(await t.db.select().from(candidateAuthUsers)).personId);
    expect([...(resolved?.scopes ?? [])].sort()).toEqual([
      "offline_access",
      "profile:read",
      "search:read",
    ]);
    expect(first(await t.db.select().from(candidateAuthOauthAccessTokens)).token).toBe(
      hashOAuthToken(issued.access_token),
    );
    // refresh rotates the pair; the spent one is refused.
    const refreshed = await refreshToken(clientId, issued.refresh_token);
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(next.access_token).not.toBe(issued.access_token);
    expect(await resolveOAuthAccessToken(getDb(), next.access_token)).not.toBeNull();
    expect((await refreshToken(clientId, issued.refresh_token)).status).toBeGreaterThanOrEqual(400);
    // ONE row, discovery-owned, named from the document.
    expect(await cimdClientRows(clientId)).toEqual([
      { clientId, clientDiscoveryId: "cimd", name: CIMD_CLIENT_NAME },
    ]);
    // ONE fetch served authorize, consent, token and both refreshes.
    expect(transportCalls()).toEqual([{ url: clientId, method: "GET" }]);
  });

  it("AC3: a registered client's whole loop never touches the metadata transport", async () => {
    const clientId = await registerClient();
    const cookie = await signedInCookie();
    const { verifier, challenge } = pkcePair();
    const { code } = await authorizeAndConsent(cookie, clientId, challenge, {
      scope: "profile:read offline_access",
    });
    const issued = (await (await exchangeToken(clientId, code, verifier)).json()) as {
      refresh_token: string;
    };
    expect((await refreshToken(clientId, issued.refresh_token)).status).toBe(200);
    expect(await cimdClientRows(clientId)).toEqual([
      { clientId, clientDiscoveryId: null, name: "Example MCP Client" },
    ]);
    expect(transportCalls()).toEqual([]);
  });

  it.each([
    "https://10.0.0.1/c.json",
    "https://127.0.0.1/c.json",
    "https://169.254.169.254/c.json",
    "https://[::1]/c.json",
    "https://100.64.0.1/c.json",
  ])("AC4: %s is refused before any fetch — no row, no transport call", async (clientId) => {
    const cookie = await signedInCookie();
    const { challenge } = pkcePair();
    await expectInvalidClient(
      await authorize(authorizeUrl(clientId, challenge, { scope: "profile:read" }), cookie),
    );
    expect(await cimdClientRows(clientId)).toEqual([]);
    expect(transportCalls()).toEqual([]);
  });

  it.each(["https://mcp.corp/c.json"])(
    "AC5: matchwire's hostname policy refuses %s, which the package alone would resolve first — no transport call",
    async (clientId) => {
      const cookie = await signedInCookie();
      const { challenge } = pkcePair();
      await expectInvalidClient(
        await authorize(authorizeUrl(clientId, challenge, { scope: "profile:read" }), cookie),
      );
      expect(await cimdClientRows(clientId)).toEqual([]);
      expect(transportCalls()).toEqual([]);
    },
  );

  it("AC6: a 3xx from the document host is refused, not followed — one transport call, no row", async () => {
    const clientId = cimdClientId();
    const elsewhere = cimdClientId();
    serveMetadata(() => new Response(null, { status: 302, headers: { location: elsewhere } }));
    const cookie = await signedInCookie();
    const { challenge } = pkcePair();
    await expectInvalidClient(
      await authorize(authorizeUrl(clientId, challenge, { scope: "profile:read" }), cookie),
    );
    expect(await cimdClientRows(clientId)).toEqual([]);
    expect(await cimdClientRows(elsewhere)).toEqual([]);
    expect(transportCalls()).toEqual([{ url: clientId, method: "GET" }]);
  });

  /** A document one byte over the plugin's cap, padded in a key the schema strips. */
  function oversizedDocument(clientId: string): string {
    const base = JSON.stringify({ ...cimdDocument(clientId), padding: "" });
    const body = JSON.stringify({
      ...cimdDocument(clientId),
      padding: "x".repeat(5121 - Buffer.byteLength(base)),
    });
    expect(Buffer.byteLength(body)).toBe(5121);
    return body;
  }

  it.each<[string, (clientId: string) => Response]>([
    ["a 5 121-byte body", (id) => jsonResponse(oversizedDocument(id))],
    [
      "a text/html body",
      (id) =>
        new Response(JSON.stringify(cimdDocument(id)), {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    ],
    ["an HTTP 500", (id) => jsonResponse(cimdDocument(id), { status: 500 })],
    [
      "a document without client_name",
      (id) => jsonResponse(cimdDocument(id, { client_name: undefined })),
    ],
    [
      "a document without redirect_uris",
      (id) => jsonResponse(cimdDocument(id, { redirect_uris: undefined })),
    ],
    ["a document whose client_id is another URL", () => jsonResponse(cimdDocument(cimdClientId()))],
  ])("AC7: %s is refused and persists no row", async (_label, answer) => {
    const clientId = cimdClientId();
    serveMetadata(() => answer(clientId));
    const cookie = await signedInCookie();
    const { challenge } = pkcePair();
    await expectInvalidClient(
      await authorize(authorizeUrl(clientId, challenge, { scope: "profile:read" }), cookie),
    );
    expect(await t.db.select().from(candidateAuthOauthClients)).toEqual([]);
    expect(transportCalls()).toEqual([{ url: clientId, method: "GET" }]);
  });

  it("AC8: the authorize rules hold for a URL client — a redirect_uri outside the document's list, a challenge-less request and an employer scope are refused; one fetch served all three", async () => {
    const clientId = cimdClientId();
    serveMetadata(() => jsonResponse(cimdDocument(clientId)));
    const cookie = await signedInCookie();
    // Outside the document's list: never delivered there (the carve-out again).
    const outside = await authorize(
      authorizeUrl(clientId, pkcePair().challenge, {
        scope: "profile:read",
        redirect_uri: "https://elsewhere.example/callback",
      }),
      cookie,
    );
    expect(outside.status).toBe(302);
    const outsideLocation = outside.headers.get("location") ?? "";
    expect(outsideLocation).not.toContain("elsewhere.example");
    expect(outsideLocation).toContain("error=");
    // PKCE is required of a URL client exactly as of a registered one.
    const challengeless = new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      state: "client-state-1",
      scope: "profile:read",
    });
    const noPkce = await authorize(
      `${ORIGIN}${AUTHORIZE_PATH}?${challengeless.toString()}`,
      cookie,
    );
    expect(noPkce.status).toBe(302);
    expect(noPkce.headers.get("location") ?? "").toContain("error=invalid_request");
    // The realm's scope fence.
    const employer = await authorize(
      authorizeUrl(clientId, pkcePair().challenge, { scope: "posting:write" }),
      cookie,
    );
    expect(employer.status).toBe(302);
    expect(employer.headers.get("location") ?? "").toContain("error=invalid_scope");
    expect(await cimdClientRows(clientId)).toHaveLength(1);
    expect(transportCalls()).toEqual([{ url: clientId, method: "GET" }]);
  });
});

describe("a client that proves itself with a signed assertion (private_key_jwt)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("signs in and refreshes; a used assertion stays refused before and after the daily purge", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const registration = (await apiAuthAction(
      asActionArgs(
        new Request(`${ORIGIN}${REGISTER_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Signing MCP Client",
            redirect_uris: [REDIRECT_URI],
            token_endpoint_auth_method: "private_key_jwt",
            jwks: {
              keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key-1", alg: "ES256" }],
            },
          }),
        }),
      ),
    )) as Response;
    expect(registration.status).toBe(201);
    const clientId = ((await registration.json()) as { client_id: string }).client_id;

    const audience = await discoveredIssuer();
    const signedAssertion = (exp: number) => {
      const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const body = `${part({ alg: "ES256", kid: "key-1", typ: "JWT" })}.${part({
        iss: clientId,
        sub: clientId,
        aud: audience,
        jti: randomUUID(),
        exp,
      })}`;
      const signature = sign("sha256", Buffer.from(body), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      });
      return {
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: `${body}.${signature.toString("base64url")}`,
      };
    };
    const inTwoMinutes = Math.floor(Date.now() / 1000) + 120;
    const used = signedAssertion(inTwoMinutes);

    const { verifier, challenge } = pkcePair();
    const { code } = await authorizeAndConsent(await signedInCookie(), clientId, challenge, {
      scope: "profile:read offline_access",
    });
    const exchanged = await exchangeToken(clientId, code, verifier, used);
    expect(exchanged.status).toBe(200);
    const tokens = (await exchanged.json()) as { refresh_token: string };
    const rows = async () => await t.db.select().from(candidateAuthOauthClientAssertions);
    expect((await rows()).map((row) => row.expiresAt)).toEqual([new Date(inTwoMinutes * 1000)]);

    const refreshWith = async (assertion: Record<string, string>) =>
      (await apiAuthAction(
        asActionArgs(
          new Request(`${ORIGIN}${TOKEN_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: tokens.refresh_token,
              client_id: clientId,
              ...assertion,
            }).toString(),
          }),
        ),
      )) as Response;

    // The purge runs while the assertion is still valid: its row must stay.
    await purgeExpiredOAuthTokens(t.db);
    const replayed = await refreshWith(used);
    expect(replayed.status).toBe(400);
    expect(await replayed.json()).toMatchObject({
      error: "invalid_client",
      error_description: "client assertion jti has already been used",
    });
    // The refusal is about the assertion, not the client or the refresh token.
    expect((await refreshWith(signedAssertion(inTwoMinutes))).status).toBe(200);
    expect(await rows()).toHaveLength(2);

    // Past the grace the rows go, and the same assertion is refused as expired.
    vi.useFakeTimers({
      toFake: ["Date"],
      now: inTwoMinutes * 1000 + OAUTH_TOKEN_EXPIRED_RETENTION_MS + 1,
    });
    await purgeExpiredOAuthTokens(t.db);
    expect(await rows()).toEqual([]);
    const late = await refreshWith(used);
    expect(late.status).toBe(401);
    expect(await late.json()).toMatchObject({ error: "invalid_client" });
    expect(await rows()).toEqual([]);
  });
});
