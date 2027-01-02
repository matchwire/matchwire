import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import {
  candidateAuthOauthAccessTokens,
  candidateAuthUsers,
  changeOrgMemberRole,
  closeDb,
  createStaffInvitation,
  getDb,
  hashOAuthToken,
  OAUTH_TOKEN_EXPIRED_RETENTION_MS,
  organizations,
  persons,
  purgeExpiredOAuthTokens,
  resolveStaffOAuthAccessToken,
  revokeOAuthConnectionForOrgMember,
  staffAuthOauthAccessTokens,
  staffAuthOauthClientAssertions,
  staffAuthOauthClients,
  staffAuthOauthConsents,
  staffAuthOauthRefreshTokens,
  staffAuthSessions,
  staffAuthUsers,
} from "@matchwire/db";
import { CORE_EMPLOYER_OAUTH_SCOPES, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { recordMcpActivities } from "../testing/mcp-activities";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action as apiAuthAction, loader as apiAuthLoader } from "../routes/api-auth";
import { action as apiOrgAuthAction, loader as apiOrgAuthLoader } from "../routes/api-org-auth";
import { loader as orgOauthAuthorizeLoader } from "../routes/org-oauth-authorize";
import { loader as orgAsMetadataLoader } from "../routes/well-known-oauth-authorization-server-org";
import {
  action as orgOauthConsentAction,
  loader as orgOauthConsentLoader,
} from "../routes/org-oauth-consent";
import { signUpCandidate } from "./candidate-actions.server";
import { acceptInvitation, signInStaff } from "./staff-actions.server";
import { staffConsentSeat } from "./staff-consent-seat.server";
import { makeStaffAuth } from "./staff.server";

// The metadata transport is substituted at the module seam, as in the
// candidate suite: the plugin refuses loopback and private
// client_id URLs before any fetch, so no local server can host a document.
vi.mock("@better-auth/cimd/node", () => ({ fetchClientMetadataResource: vi.fn() }));
const metadataTransport = vi.mocked(fetchClientMetadataResource);

const ORIGIN = "http://localhost";
const REDIRECT_URI = "https://client.example/callback";
const AUTHORIZE_PATH = "/api/org-auth/oauth2/authorize";
const TOKEN_PATH = "/api/org-auth/oauth2/token";
const REGISTER_PATH = "/api/org-auth/oauth2/register";
const CONSENT_PATH = "/api/org-auth/oauth2/consent";
/** The loopback floor the instance under test is built with (the env is unset in beforeEach). */
const FLOOR_RESOURCE = "http://127.0.0.1:8080/mcp/org";

let t: TestDb;
let previousDbUrl: string | undefined;
let previousBackendUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  previousBackendUrl = process.env.MW_PUBLIC_BACKEND_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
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
  metadataTransport.mockReset();
  metadataTransport.mockRejectedValue(new Error("metadata transport not armed"));
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "organization A", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
});

type RouteArgs = { request: Request; context: unknown; params: Record<string, string> };
const args = (request: Request): RouteArgs => ({ request, context: {}, params: {} });
const asLoaderArgs = (request: Request) =>
  args(request) as unknown as Parameters<typeof apiOrgAuthLoader>[0];
const asActionArgs = (request: Request) =>
  args(request) as unknown as Parameters<typeof apiOrgAuthAction>[0];

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite → accept → sign in: a full staff session cookie. */
async function staffCookie(
  email = `staff-${randomUUID()}@example.com`,
  role: "member" | "evaluator" = "member",
  org = organizationId,
): Promise<string> {
  const created = await createStaffInvitation(
    getDb(),
    { organizationId: org },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request(`${ORIGIN}/org/invite`), {
    token: created.token,
    name: "Staff Member",
    password: "staff password 123",
  });
  expect(accepted.ok).toBe(true);
  const signedIn = await signInStaff(new Request(`${ORIGIN}/org/signin`), {
    email,
    password: "staff password 123",
  });
  expect(signedIn.ok).toBe(true);
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return cookieOf(signedIn.headers);
}

async function registerClient(): Promise<string> {
  const response = await apiOrgAuthAction(
    asActionArgs(
      new Request(`${ORIGIN}${REGISTER_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Example Staff MCP Client",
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

/** Drives GET /api/org-auth/oauth2/authorize through the splat route's interceptor. */
async function authorize(
  url: string,
  cookie?: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const headers = { ...(cookie === undefined ? {} : { cookie }), ...extraHeaders };
  const result = await apiOrgAuthLoader(asLoaderArgs(new Request(url, { headers })));
  expect(result).toBeInstanceOf(Response);
  return result as Response;
}

/** Runs the consent PAGE loader with the i18n middleware (the route contract). */
async function runConsentLoader(url: string, cookie: string): Promise<unknown> {
  const request = new Request(url, { headers: { cookie } });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await orgOauthConsentLoader({
      request,
      context,
      params: {},
    } as unknown as Parameters<typeof orgOauthConsentLoader>[0]);
    return new Response(null);
  });
  return result;
}

async function screenFor(cookie: string, oauthQuery: string) {
  return (
    (await runConsentLoader(`${ORIGIN}/org/oauth/consent?${oauthQuery}`, cookie)) as {
      screen: string;
    }
  ).screen;
}

/** Runs the consent PAGE action (accept/deny form post) with the i18n middleware. */
async function runConsentAction(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`${ORIGIN}/org/oauth/consent`, {
    method: "POST",
    body: form,
    headers: { cookie, origin: ORIGIN },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await orgOauthConsentAction({
      request,
      context,
      params: {},
    } as unknown as Parameters<typeof orgOauthConsentAction>[0]);
    return new Response(null);
  });
  return result;
}

/** The signed consent query the authorize redirect carries (the page's whole input). */
function signedQueryOf(location: string): string {
  const url = new URL(location, ORIGIN);
  expect(url.pathname).toBe("/org/oauth/consent");
  expect(url.searchParams.get("sig")).toBeTruthy();
  return url.searchParams.toString();
}

/** POSTs a decision to the plugin's consent endpoint the way the page action does. */
async function decide(
  cookie: string,
  oauthQuery: string,
  accept: boolean,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return (await apiOrgAuthAction(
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
  const response = orgAsMetadataLoader(
    args(
      new Request(`${ORIGIN}/.well-known/oauth-authorization-server/api/org-auth`, { headers }),
    ) as Parameters<typeof orgAsMetadataLoader>[0],
  );
  return ((await response.json()) as { issuer: string }).issuer;
}

/** Runs authorize→consent-accept and returns the authorization code. */
async function authorizeAndConsent(
  cookie: string,
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
): Promise<{ code: string }> {
  const authorizeResponse = await authorize(authorizeUrl(clientId, challenge, extra), cookie);
  expect(authorizeResponse.status).toBe(302);
  const oauthQuery = signedQueryOf(authorizeResponse.headers.get("location") ?? "");
  const consentResponse = await decide(cookie, oauthQuery, true);
  expect(consentResponse.status).toBe(200);
  const { url } = (await consentResponse.json()) as { url: string };
  const redirect = new URL(url);
  expect(url.startsWith(REDIRECT_URI)).toBe(true);
  expect(redirect.searchParams.get("state")).toBe("client-state-1");
  const code = redirect.searchParams.get("code");
  expect(code).toBeTruthy();
  return { code: code as string };
}

async function refreshToken(
  clientId: string,
  token: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  return (await apiOrgAuthAction(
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
  return (await apiOrgAuthAction(
    asActionArgs(
      new Request(`${ORIGIN}${TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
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
  const response = (await apiOrgAuthAction(
    asActionArgs(
      new Request(`${ORIGIN}/api/org-auth/sign-out`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: ORIGIN },
        body: "{}",
      }),
    ),
  )) as Response;
  expect(response.status).toBe(200);
  expect(await t.db.select().from(staffAuthSessions)).toHaveLength(0);
}

describe("authorize: login trampoline, forced consent, scopes fenced", () => {
  it("a signed-out authorization routes through /org/signin and the trampoline resumes it", async () => {
    const clientId = await registerClient();
    const { challenge } = pkcePair();
    const response = await authorize(authorizeUrl(clientId, challenge));
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location.startsWith("/org/signin?returnTo=")).toBe(true);
    const returnTo = new URL(location, ORIGIN).searchParams.get("returnTo") ?? "";
    expect(returnTo.startsWith("/org/oauth/authorize?")).toBe(true);
    // The trampoline forwards the untouched query back to the endpoint.
    const trampoline = (() => {
      try {
        orgOauthAuthorizeLoader(
          args(new Request(`${ORIGIN}${returnTo}`)) as Parameters<
            typeof orgOauthAuthorizeLoader
          >[0],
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

  it("consent is forced even without prompt=consent — no silent code issuance off the ambient session", async () => {
    const clientId = await registerClient();
    const cookie = await staffCookie();
    const { challenge } = pkcePair();
    const response = await authorize(
      authorizeUrl(clientId, challenge, { scope: "posting:read" }),
      cookie,
    );
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location).toContain("/org/oauth/consent?");
    expect(location).not.toContain(REDIRECT_URI);
  });

  it("a candidate-only scope, scim:write, and the wildcard are refused as invalid_scope", async () => {
    const clientId = await registerClient();
    const cookie = await staffCookie();
    for (const scope of ["profile:write", "scim:write", "*", "posting:read profile:write"]) {
      const { challenge } = pkcePair();
      const response = await authorize(authorizeUrl(clientId, challenge, { scope }), cookie);
      expect(response.status).toBe(302);
      const location = response.headers.get("location") ?? "";
      expect(location.startsWith(REDIRECT_URI)).toBe(true);
      expect(location).toContain("error=invalid_scope");
    }
  });

  it("a scope-less request defaults to the full employer allowlist + offline_access", async () => {
    const clientId = await registerClient();
    const cookie = await staffCookie();
    const { challenge } = pkcePair();
    const response = await authorize(authorizeUrl(clientId, challenge), cookie);
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    const scope = new URL(location, ORIGIN).searchParams.get("scope") ?? "";
    expect(scope.split(" ").sort()).toEqual(
      [...CORE_EMPLOYER_OAUTH_SCOPES, "offline_access"].sort(),
    );
  });

  it("PKCE is required: a challenge-less authorization is refused", async () => {
    const clientId = await registerClient();
    const cookie = await staffCookie();
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      state: "client-state-1",
      scope: "posting:read",
    });
    const response = await authorize(`${ORIGIN}${AUTHORIZE_PATH}?${params.toString()}`, cookie);
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location).toContain("error=invalid_request");
    expect(location.toLowerCase()).toContain("pkce");
  });
});

describe("consent page: acting identity, signed grant, safe redirect", () => {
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

  it("shows WHICH FACE authorizes — organization + staff member from the session (ADR-0175 R5) — and the SIGNED grant; a tampered query is redirected away", async () => {
    const clientId = await registerClient();
    const cookie = await staffCookie();
    const url = await consentUrlFor(cookie, clientId, "posting:read");
    const loaded = (await runConsentLoader(url, cookie)) as {
      scopes: string[];
      clientName: string | null;
      organizationName: string;
      staffName: string;
      grant: string;
    };
    expect(loaded.scopes).toEqual(["posting:read"]);
    expect(loaded.clientName).toBe("Example Staff MCP Client");
    expect(loaded.organizationName).toBe("organization A");
    expect(loaded.staffName).toBe("Staff Member");
    expect(loaded.grant).toBe(new URL(url).searchParams.toString());
    // A crafted link claims a bigger (or different) grant than was signed.
    for (const [key, value] of [
      ["scope", "scim:write profile:write *"],
      ["client_id", "someone-else"],
    ] as const) {
      const tampered = new URL(url);
      tampered.searchParams.set(key, value);
      const thrown = await refusal(tampered.toString(), cookie);
      expect(thrown?.status, key).toBe(302);
      expect(thrown?.headers.get("location"), key).toBe("/org");
    }
  });

  it("a non-http(s) registered redirect URI never leaves the consent page (open-redirect fence)", async () => {
    // DCR is unauthenticated, so the redirect URI is attacker input; the
    // plugin's own registration filter admits custom schemes.
    const registration = await apiOrgAuthAction(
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
    const cookie = await staffCookie();
    const params = new URLSearchParams({
      client_id,
      redirect_uri: "customapp://steal-code/callback",
      response_type: "code",
      scope: "posting:read",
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

  it("http(s) consent redirects still flow through the page action", async () => {
    const clientId = await registerClient();
    const cookie = await staffCookie();
    const url = await consentUrlFor(cookie, clientId, "posting:read");
    const result = await runConsentAction(cookie, {
      _action: "accept",
      oauth_query: new URL(url).searchParams.toString(),
      screen: await screenFor(cookie, new URL(url).searchParams.toString()),
    });
    expect(result).toBeInstanceOf(Response);
    const location = (result as Response).headers.get("location") ?? "";
    expect(location.startsWith(REDIRECT_URI)).toBe(true);
    expect(new URL(location).searchParams.get("code")).toBeTruthy();
  });
});

describe("consent decision + token issuance", () => {
  it("accept issues a person-bound token; the right verifier exchanges, refresh works with offline_access", async () => {
    const activities = await recordMcpActivities();
    const clientId = await registerClient();
    const cookie = await staffCookie();
    const { verifier, challenge } = pkcePair();
    const { code } = await authorizeAndConsent(cookie, clientId, challenge, {
      scope: "posting:read pipeline:read offline_access",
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
      ["posting:read", "pipeline:read", "offline_access"].sort(),
    );
    // The token row points to a staff account that identifies both the person and the
    // organization. The database stores only the hash of the issued secret.
    const row = first(await t.db.select().from(staffAuthOauthAccessTokens));
    expect(row.token).not.toBe(body.access_token);
    expect(row.token).toBe(hashOAuthToken(body.access_token));
    expect(row.userId).toBe(first(await t.db.select().from(staffAuthUsers)).id);
    expect(first(await t.db.select().from(staffAuthOauthRefreshTokens)).token).toBe(
      hashOAuthToken(body.refresh_token as string),
    );
    await vi.waitFor(() => expect(activities).toHaveLength(1));
    expect(activities).toEqual([
      {
        realm: "staff",
        event: "issued",
        accountId: row.userId,
        personId: expect.any(String),
        membershipId: expect.any(String),
        organizationId,
        operation: {},
        gpc: false,
        occurredAt: row.createdAt.toISOString(),
      },
    ]);
    // The refresh grant turns the pair over; the old refresh token is spent.
    const refreshed = await refreshToken(clientId, body.refresh_token as string);
    expect(refreshed.status).toBe(200);
    const refreshedBody = (await refreshed.json()) as { access_token: string };
    expect(refreshedBody.access_token).toBeTruthy();
    expect(
      (await refreshToken(clientId, body.refresh_token as string)).status,
    ).toBeGreaterThanOrEqual(400);
    // Wait for another account's successful observation before judging the intervening refresh.
    const nextCookie = await staffCookie();
    const next = pkcePair();
    const other = await authorizeAndConsent(nextCookie, clientId, next.challenge);
    expect((await exchangeToken(clientId, other.code, next.verifier)).status).toBe(200);
    await vi.waitFor(() =>
      expect(activities.some((event) => event.accountId !== row.userId)).toBe(true),
    );
    expect(activities.filter((event) => event.accountId === row.userId)).toHaveLength(1);
  });

  it("the 12-hour absolute session ending does not end the connection (AC4): the access token keeps its own hour, the refresh grant still issues, and a sign-out changes nothing either, while a connection revoked before stays closed", async () => {
    const cookie = await staffCookie();
    const { clientId, tokens: issued } = await connect(cookie, "posting:read offline_access");
    const closed = await connect(cookie, "posting:read offline_access");
    const member = first(await t.db.select().from(staffAuthUsers));
    await revokeOAuthConnectionForOrgMember(
      getDb(),
      { organizationId: member.organizationId },
      { personId: member.personId, clientId: closed.clientId },
    );
    expect(await resolveStaffOAuthAccessToken(getDb(), issued.access_token)).not.toBeNull();
    // The absolute expiry reached: the row stays until the browser's next
    // visit lazily deletes it, and the token still names it. The resolver
    // never gates on it — the connection lives on (the maintainer's ruling,
    // 2026-10-29).
    await t.db.update(staffAuthSessions).set({ expiresAt: new Date(Date.now() - 1000) });
    const row = first(
      await t.db
        .select()
        .from(staffAuthOauthAccessTokens)
        .where(eq(staffAuthOauthAccessTokens.token, hashOAuthToken(issued.access_token))),
    );
    expect(row.sessionId).toBe(first(await t.db.select().from(staffAuthSessions)).id);
    expect(await resolveStaffOAuthAccessToken(getDb(), issued.access_token)).not.toBeNull();
    const refreshed = await refreshToken(clientId, issued.refresh_token);
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(await resolveStaffOAuthAccessToken(getDb(), next.access_token)).not.toBeNull();

    // A sign-out deletes the session row. Only a revocation ends a
    // connection, so the open one keeps its tokens, the access token that names
    // the session included, and the closed one stays without any.
    await signOut(cookie);
    expect(await resolveStaffOAuthAccessToken(getDb(), issued.access_token)).not.toBeNull();
    expect(await resolveStaffOAuthAccessToken(getDb(), next.access_token)).not.toBeNull();
    expect(await resolveStaffOAuthAccessToken(getDb(), closed.tokens.access_token)).toBeNull();
    expect((await refreshToken(closed.clientId, closed.tokens.refresh_token)).status).toBe(400);
    const afterSignOut = await refreshToken(clientId, next.refresh_token);
    expect(afterSignOut.status).toBe(200);
    const last = (await afterSignOut.json()) as { access_token: string };
    expect(await resolveStaffOAuthAccessToken(getDb(), last.access_token)).not.toBeNull();
  });

  it("a client that asks for fewer scopes at a refresh stays connected past the sign-out, without the scope it left out, until the person revokes it", async () => {
    const cookie = await staffCookie();
    const { clientId, tokens } = await connect(cookie, "posting:read pipeline:read offline_access");
    const refresh = async (token: string, extra?: Record<string, string>) => {
      const response = await refreshToken(clientId, token, extra);
      expect(response.status).toBe(200);
      const next = (await response.json()) as IssuedPair;
      expect(next.refresh_token).toBeTruthy();
      expect(next.scope.split(" ").sort()).toEqual(["offline_access", "posting:read"]);
      return next;
    };
    const narrowed = await refresh(tokens.refresh_token, { scope: "posting:read" });
    await signOut(cookie);
    expect(await resolveStaffOAuthAccessToken(getDb(), narrowed.access_token)).not.toBeNull();
    const second = await refresh(narrowed.refresh_token);
    const last = await refresh(second.refresh_token, { scope: "posting:read" });

    const widened = await refreshToken(clientId, last.refresh_token, { scope: "pipeline:read" });
    expect(widened.status).toBe(400);
    expect(((await widened.json()) as { error: string }).error).toBe("invalid_scope");

    // The tokens name no session any more. The person's revocation still ends both at once.
    const live = await resolveStaffOAuthAccessToken(getDb(), last.access_token);
    expect([...(live?.scopes ?? [])].sort()).toEqual(["offline_access", "posting:read"]);
    const member = first(await t.db.select().from(staffAuthUsers));
    await revokeOAuthConnectionForOrgMember(
      getDb(),
      { organizationId: member.organizationId },
      { personId: member.personId, clientId },
    );
    expect(await resolveStaffOAuthAccessToken(getDb(), last.access_token)).toBeNull();
    expect((await refreshToken(clientId, last.refresh_token)).status).toBe(400);
  });

  it("a refresh token that already lost `offline_access` still answers a refresh that names its scopes, until the sign-out", async () => {
    const cookie = await staffCookie();
    const { clientId, tokens } = await connect(cookie, "posting:read offline_access");
    // The row that a narrower refresh left before `offline_access` was kept.
    await t.db.update(staffAuthOauthRefreshTokens).set({ scopes: ["posting:read"] });
    const response = await refreshToken(clientId, tokens.refresh_token, { scope: "posting:read" });
    expect(response.status).toBe(200);
    expect(((await response.json()) as IssuedPair).scope).toBe("posting:read");

    await signOut(cookie);
    const ended = await refreshToken(clientId, tokens.refresh_token, { scope: "posting:read" });
    expect(ended.status).toBe(400);
    expect(((await ended.json()) as { error: string }).error).toBe("invalid_grant");
  });

  it("a wrong PKCE verifier is refused", async () => {
    const clientId = await registerClient();
    const cookie = await staffCookie();
    const { challenge } = pkcePair();
    const { code } = await authorizeAndConsent(cookie, clientId, challenge, {
      scope: "posting:read",
    });
    const response = await exchangeToken(clientId, code, "not-the-right-verifier");
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await t.db.select().from(staffAuthOauthAccessTokens)).toHaveLength(0);
  });

  it("deny returns the client an access_denied redirect and mints nothing", async () => {
    const clientId = await registerClient();
    const cookie = await staffCookie();
    const { challenge } = pkcePair();
    const authorizeResponse = await authorize(
      authorizeUrl(clientId, challenge, { scope: "posting:read" }),
      cookie,
    );
    const oauthQuery = signedQueryOf(authorizeResponse.headers.get("location") ?? "");
    const consentResponse = await decide(cookie, oauthQuery, false);
    expect(consentResponse.status).toBe(200);
    const { url } = (await consentResponse.json()) as { url: string };
    expect(url).toContain("error=access_denied");
    expect(new URL(url).searchParams.get("iss")).toBe(await discoveredIssuer());
    expect(await t.db.select().from(staffAuthOauthAccessTokens)).toHaveLength(0);
  });

  it("RFC 8707: the EMPLOYER floor issues; the candidate floor and foreign URLs are the plugin's invalid_target; with the env set the interceptor refuses a mismatch and an instance on that env issues", async () => {
    const clientId = await registerClient();
    const cookie = await staffCookie();
    // The candidate resource `/mcp` is a mismatch HERE — audience separation.
    for (const resource of ["http://127.0.0.1:8080/mcp", "https://anything.example/mcp/org"]) {
      const pair = pkcePair();
      const { code } = await authorizeAndConsent(cookie, clientId, pair.challenge, {
        scope: "posting:read",
      });
      const response = await exchangeToken(clientId, code, pair.verifier, { resource });
      expect(response.status, resource).toBe(400);
      expect(((await response.json()) as { error: string }).error, resource).toBe("invalid_target");
    }
    const floor = pkcePair();
    const { code } = await authorizeAndConsent(cookie, clientId, floor.challenge, {
      scope: "posting:read",
    });
    expect(
      (await exchangeToken(clientId, code, floor.verifier, { resource: FLOOR_RESOURCE })).status,
    ).toBe(200);

    process.env.MW_PUBLIC_BACKEND_URL = "https://api.example";
    const mismatch = pkcePair();
    const { code: mismatchedCode } = await authorizeAndConsent(
      cookie,
      clientId,
      mismatch.challenge,
      {
        scope: "posting:read",
      },
    );
    const refused = await exchangeToken(clientId, mismatchedCode, mismatch.verifier, {
      resource: "https://api.example/mcp",
    });
    expect(refused.status).toBe(400);
    const refusal = (await refused.json()) as { error: string; error_description: string };
    expect(refusal.error).toBe("invalid_target");
    expect(refusal.error_description).toContain("https://api.example/mcp/org");

    // The deployment's instance seeds `https://api.example/mcp/org` at init;
    // same database, same secret, so the session cookie and the registration
    // carry over to it.
    const configured = makeStaffAuth(getDb(), { MW_PUBLIC_BACKEND_URL: "https://api.example" });
    const match = pkcePair();
    const authorizeResponse = await configured.handler(
      new Request(
        authorizeUrl(clientId, match.challenge, { scope: "posting:read", prompt: "consent" }),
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
    const matched = await configured.handler(
      new Request(`${ORIGIN}${TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: new URL(url).searchParams.get("code") as string,
          redirect_uri: REDIRECT_URI,
          client_id: clientId,
          code_verifier: match.verifier,
          resource: "https://api.example/mcp/org",
        }).toString(),
      }),
    );
    expect(matched.status).toBe(200);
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
      const issuer = await discoveredIssuer(headers);
      expect(new URL(issuer).origin).toBe(publicOrigin);

      const clientId = await registerClient();
      const cookie = await staffCookie();
      const { challenge } = pkcePair();
      const authorizeResponse = await authorize(
        authorizeUrl(clientId, challenge, { scope: "posting:read" }),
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

describe("two realms, one email (ADR-0175 R5)", () => {
  it("the same email authorizes independently on each AS, and one realm's revocation never reaches the other", async () => {
    const email = `both-${randomUUID()}@example.com`;

    // Candidate side: sign up and authorize against /api/auth.
    const candidateSignUp = await signUpCandidate(new Request(`${ORIGIN}/signin`), {
      email,
      password: "candidate password 456",
    });
    expect(candidateSignUp.ok).toBe(true);
    if (!candidateSignUp.ok) throw new Error("candidate sign-up failed");
    const candidateCookie = cookieOf(candidateSignUp.headers);
    const candidateClient = await apiAuthAction(
      args(
        new Request(`${ORIGIN}/api/auth/oauth2/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Candidate client",
            redirect_uris: [REDIRECT_URI],
            token_endpoint_auth_method: "none",
          }),
        }),
      ) as unknown as Parameters<typeof apiAuthAction>[0],
    );
    const { client_id: candidateClientId } = (await (candidateClient as Response).json()) as {
      client_id: string;
    };
    const candidatePkce = pkcePair();
    const candidateAuthorize = (await apiAuthLoader(
      args(
        new Request(
          `${ORIGIN}/api/auth/oauth2/authorize?${new URLSearchParams({
            client_id: candidateClientId,
            redirect_uri: REDIRECT_URI,
            response_type: "code",
            code_challenge: candidatePkce.challenge,
            code_challenge_method: "S256",
            state: "s",
            scope: "profile:read",
          }).toString()}`,
          { headers: { cookie: candidateCookie } },
        ),
      ) as unknown as Parameters<typeof apiAuthLoader>[0],
    )) as Response;
    const candidateQuery = new URL(
      candidateAuthorize.headers.get("location") ?? "",
      ORIGIN,
    ).searchParams.toString();
    const candidateConsent = (await apiAuthAction(
      args(
        new Request(`${ORIGIN}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            cookie: candidateCookie,
          },
          body: JSON.stringify({ accept: true, oauth_query: candidateQuery }),
        }),
      ) as unknown as Parameters<typeof apiAuthAction>[0],
    )) as Response;
    expect(candidateConsent.status).toBe(200);
    const candidateRedirect = (await candidateConsent.json()) as { url: string };
    const candidateCode = new URL(candidateRedirect.url).searchParams.get("code");
    const candidateExchange = (await apiAuthAction(
      args(
        new Request(`${ORIGIN}/api/auth/oauth2/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: candidateCode as string,
            redirect_uri: REDIRECT_URI,
            client_id: candidateClientId,
            code_verifier: candidatePkce.verifier,
          }).toString(),
        }),
      ) as unknown as Parameters<typeof apiAuthAction>[0],
    )) as Response;
    expect(candidateExchange.status).toBe(200);

    // Staff side: the SAME email holds a staff account and authorizes
    // against /api/org-auth.
    const staffSessionCookie = await staffCookie(email);
    const staffClientId = await registerClient();
    const staffPkce = pkcePair();
    const { code: staffCode } = await authorizeAndConsent(
      staffSessionCookie,
      staffClientId,
      staffPkce.challenge,
      { scope: "posting:read" },
    );
    expect((await exchangeToken(staffClientId, staffCode, staffPkce.verifier)).status).toBe(200);

    // Both realms hold exactly their own person-bound token rows.
    expect(await t.db.select().from(candidateAuthOauthAccessTokens)).toHaveLength(1);
    expect(await t.db.select().from(staffAuthOauthAccessTokens)).toHaveLength(1);

    // Revoking the STAFF face (user-row deletion — the shared cascade path)
    // kills only the staff realm's tokens; the candidate connection stands.
    const staffUser = first(await t.db.select().from(staffAuthUsers));
    await t.db.delete(staffAuthUsers).where(eq(staffAuthUsers.id, staffUser.id));
    expect(await t.db.select().from(staffAuthOauthAccessTokens)).toHaveLength(0);
    expect(await t.db.select().from(candidateAuthOauthAccessTokens)).toHaveLength(1);
    expect(await t.db.select().from(candidateAuthUsers)).toHaveLength(1);
  });
});

describe("introspection agrees with the panel's revoke", () => {
  async function registerConfidentialClient(): Promise<{ clientId: string; clientSecret: string }> {
    const response = await apiOrgAuthAction(
      asActionArgs(
        new Request(`${ORIGIN}${REGISTER_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Confidential Staff MCP Client",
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
  ): Promise<{ active: boolean; client_id?: string }> {
    const response = (await apiOrgAuthAction(
      asActionArgs(
        new Request(`${ORIGIN}/api/org-auth/oauth2/introspect`, {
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
    return (await response.json()) as { active: boolean; client_id?: string };
  }

  it("AC1: active while live, inactive after revokeOAuthConnectionForOrgMember, and the resolver answers null at the same moment", async () => {
    const client = await registerConfidentialClient();
    const cookie = await staffCookie();
    const { verifier, challenge } = pkcePair();
    const { code } = await authorizeAndConsent(cookie, client.clientId, challenge, {
      scope: "posting:read pipeline:read offline_access",
    });
    const exchanged = await exchangeToken(client.clientId, code, verifier, {
      client_secret: client.clientSecret,
    });
    expect(exchanged.status).toBe(200);
    const { access_token, refresh_token } = (await exchanged.json()) as {
      access_token: string;
      refresh_token: string;
    };

    expect(await introspect(client, access_token)).toMatchObject({
      active: true,
      client_id: client.clientId,
    });
    expect(await resolveStaffOAuthAccessToken(getDb(), access_token)).not.toBeNull();

    const member = first(await t.db.select().from(staffAuthUsers));
    await revokeOAuthConnectionForOrgMember(
      getDb(),
      { organizationId: member.organizationId },
      { personId: member.personId, clientId: client.clientId },
    );

    expect(await introspect(client, access_token)).toEqual({ active: false });
    expect(await resolveStaffOAuthAccessToken(getDb(), access_token)).toBeNull();
    const row = first(await t.db.select().from(staffAuthOauthAccessTokens));
    expect(row.revoked).toBeInstanceOf(Date);
    // The stamped refresh token is refused by the plugin's refresh grant:
    // the connection cannot be re-opened through its `offline_access` leg.
    const refreshed = (await apiOrgAuthAction(
      asActionArgs(
        new Request(`${ORIGIN}/api/org-auth/oauth2/token`, {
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
});

describe("Client ID Metadata Documents beside registration", () => {
  const CIMD_CLIENT_NAME = "URL-identified staff MCP client";
  /** A fresh URL per test — the staff instance's document cache is module-wide too. */
  const cimdClientId = (): string => `https://client.example/${randomUUID()}/client.json`;
  const document = (clientId: string) =>
    new Response(
      JSON.stringify({
        client_id: clientId,
        client_name: CIMD_CLIENT_NAME,
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const transportCalls = () =>
    metadataTransport.mock.calls.map(([input, init]) => ({
      url: input instanceof Request ? input.url : input.toString(),
      // The plugin passes no `method`: the transport's own default is GET, so
      // this pins "nothing but GET was asked for".
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
    }));
  const clientRows = (clientId: string) =>
    t.db
      .select({
        clientId: staffAuthOauthClients.clientId,
        clientDiscoveryId: staffAuthOauthClients.clientDiscoveryId,
        name: staffAuthOauthClients.name,
      })
      .from(staffAuthOauthClients)
      .where(eq(staffAuthOauthClients.clientId, clientId));

  it("AC2: the same loop on /api/org-auth mints a staff token for the employer floor, the consent names the document's client_name, and the row lands in staff_auth_oauth_clients", async () => {
    const clientId = cimdClientId();
    metadataTransport.mockImplementation(async () => document(clientId));
    const cookie = await staffCookie();
    const { verifier, challenge } = pkcePair();
    const authorizeResponse = await authorize(
      authorizeUrl(clientId, challenge, { scope: "posting:read pipeline:read offline_access" }),
      cookie,
    );
    expect(authorizeResponse.status).toBe(302);
    const consentUrl = new URL(authorizeResponse.headers.get("location") ?? "", ORIGIN);
    expect(consentUrl.pathname).toBe("/org/oauth/consent");
    expect(consentUrl.searchParams.get("client_id")).toBe(clientId);
    const loaded = (await runConsentLoader(consentUrl.toString(), cookie)) as {
      clientName: string | null;
      organizationName: string;
    };
    expect(loaded.clientName).toBe(CIMD_CLIENT_NAME);
    expect(loaded.organizationName).toBe("organization A");
    const consentResponse = await decide(cookie, consentUrl.searchParams.toString(), true);
    expect(consentResponse.status).toBe(200);
    const { url } = (await consentResponse.json()) as { url: string };
    expect(url.startsWith(REDIRECT_URI)).toBe(true);
    const code = new URL(url).searchParams.get("code") ?? "";
    const tokenResponse = await exchangeToken(clientId, code, verifier, {
      resource: FLOOR_RESOURCE,
    });
    expect(tokenResponse.status).toBe(200);
    const issued = (await tokenResponse.json()) as { access_token: string; refresh_token: string };
    const resolved = await resolveStaffOAuthAccessToken(getDb(), issued.access_token);
    expect(resolved?.organizationId).toBe(organizationId);
    expect([...(resolved?.scopes ?? [])].sort()).toEqual([
      "offline_access",
      "pipeline:read",
      "posting:read",
    ]);
    expect(first(await t.db.select().from(staffAuthOauthAccessTokens)).token).toBe(
      hashOAuthToken(issued.access_token),
    );
    expect((await refreshToken(clientId, issued.refresh_token)).status).toBe(200);
    expect(await clientRows(clientId)).toEqual([
      { clientId, clientDiscoveryId: "cimd", name: CIMD_CLIENT_NAME },
    ]);
    expect(transportCalls()).toEqual([{ url: clientId, method: "GET" }]);
  });

  it("a registered staff client's loop never touches the transport, and a loopback client_id is refused on this realm too before any fetch", async () => {
    const registered = await registerClient();
    const cookie = await staffCookie();
    const { verifier, challenge } = pkcePair();
    const { code } = await authorizeAndConsent(cookie, registered, challenge, {
      scope: "posting:read offline_access",
    });
    expect((await exchangeToken(registered, code, verifier)).status).toBe(200);
    expect(transportCalls()).toEqual([]);

    const refused = await authorize(
      authorizeUrl("https://127.0.0.1/c.json", pkcePair().challenge, { scope: "posting:read" }),
      cookie,
    );
    expect(refused.status).toBe(400);
    expect(refused.headers.get("location")).toBeNull();
    expect(((await refused.json()) as { error?: string }).error).toBe("invalid_client");
    expect(await clientRows("https://127.0.0.1/c.json")).toEqual([]);
    expect(transportCalls()).toEqual([]);
  });
});

describe("consent by seat: an evaluator is shown and granted that seat's scopes", () => {
  const EVALUATOR_GRANT = [
    "evaluation:read",
    "evaluation:write",
    "material:write",
    "offline_access",
  ];
  const FULL_ASK = [...CORE_EMPLOYER_OAUTH_SCOPES, "offline_access"];

  /** A signed-in staff member in `role`, with the handle that moves their seat. */
  async function staffIn(role: "member" | "evaluator") {
    const email = `seat-${randomUUID()}@example.com`;
    const cookie = await staffCookie(email, role);
    const [user] = await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.email, email));
    const personId = first(user === undefined ? [] : [user]).personId;
    return {
      cookie,
      moveTo: (to: "member" | "evaluator") =>
        changeOrgMemberRole(getDb(), { organizationId }, { personId, role: to }),
    };
  }

  /** A scope-less ask (the whole allowlist) parked on the consent page: its URL and PKCE verifier. */
  async function fullAsk(cookie: string, clientId: string) {
    const { verifier, challenge } = pkcePair();
    const response = await authorize(authorizeUrl(clientId, challenge), cookie);
    const url = new URL(response.headers.get("location") ?? "", ORIGIN);
    expect(url.searchParams.get("scope")?.split(" ").sort()).toEqual([...FULL_ASK].sort());
    return {
      url: url.toString(),
      screen: await screenFor(cookie, url.searchParams.toString()),
      oauthQuery: url.searchParams.toString(),
      verifier,
    };
  }

  const shownTo = async (url: string, cookie: string) =>
    (await runConsentLoader(url, cookie)) as { seat: string; scopes: string[] };

  /** Accept through the page action and exchange the code: the token response, or the redirect's error. */
  async function accept(
    cookie: string,
    clientId: string,
    ask: { oauthQuery: string; verifier: string; screen: string },
    fields: Record<string, string> = {},
    answer: "views" | "views and acts" = "views and acts",
  ) {
    const result = await runConsentAction(cookie, {
      _action: "accept",
      oauth_query: ask.oauthQuery,
      screen: ask.screen,
      // The switch sends its field only while it is on.
      ...(answer === "views and acts" &&
      new URLSearchParams(ask.oauthQuery).get("scope")?.includes(":write")
        ? { act: "on" }
        : {}),
      ...fields,
    });
    expect(result).toBeInstanceOf(Response);
    const redirect = new URL((result as Response).headers.get("location") ?? "");
    const code = redirect.searchParams.get("code");
    if (code === null) {
      return {
        error: redirect.searchParams.get("error"),
        scopes: [] as string[],
        access_token: "",
        refresh_token: "",
      };
    }
    const response = await exchangeToken(clientId, code, ask.verifier);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
    };
    return { ...body, error: null, scopes: body.scope.split(" ").sort() };
  }

  it.each(["evaluator", "member"] as const)(
    "limits a %s approval with the switch off through exchange and refresh",
    async (role) => {
      const clientId = await registerClient();
      const staff = await staffIn(role);
      const ask = await fullAsk(staff.cookie, clientId);
      const shown: Record<string, string> =
        role === "evaluator" ? { consent_seat: "evaluator" } : {};
      const changed: Record<string, string> =
        role === "evaluator" ? {} : { consent_seat: "evaluator" };
      const post = {
        _action: "accept",
        oauth_query: ask.oauthQuery,
        screen: ask.screen,
      };
      expect(await runConsentAction(staff.cookie, { ...post, ...changed })).toMatchObject({
        init: { status: 400 },
      });
      const colleague = await staffCookie(undefined, role);
      expect(await runConsentAction(colleague, { ...post, ...shown })).toMatchObject({
        init: { status: 400 },
      });
      const other = first(
        await t.db
          .insert(organizations)
          .values({ name: "Other", requireStaffTwoFactor: false })
          .returning(),
      );
      const swapped = await staffCookie(undefined, role, other.id);
      expect(await runConsentAction(swapped, { ...post, ...shown })).toMatchObject({
        init: { status: 400 },
      });
      expect(await t.db.select().from(staffAuthOauthConsents)).toEqual([]);
      const expected = (role === "evaluator" ? EVALUATOR_GRANT : FULL_ASK)
        .filter((s) => s.endsWith(":read") || s === "offline_access")
        .sort();
      const granted = await accept(staff.cookie, clientId, ask, shown, "views");
      expect(granted.scopes).toEqual(expected);
      expect(first(await t.db.select().from(staffAuthOauthConsents)).scopes.sort()).toEqual(
        expected,
      );
      const live = await resolveStaffOAuthAccessToken(getDb(), granted.access_token);
      expect([...(live?.scopes ?? [])].sort()).toEqual(expected);
      const refreshed = await refreshToken(clientId, granted.refresh_token);
      expect(((await refreshed.json()) as IssuedPair).scope.split(" ").sort()).toEqual(expected);
    },
  );

  it("an evaluator asked for all 23 is shown 4 and granted 4: the token, the resolved credential and the refreshed token carry the seat's scopes and nothing else", async () => {
    const clientId = await registerClient();
    const evaluator = await staffIn("evaluator");
    const ask = await fullAsk(evaluator.cookie, clientId);
    expect(await shownTo(ask.url, evaluator.cookie)).toMatchObject({
      seat: "evaluator",
      scopes: EVALUATOR_GRANT,
    });
    const granted = await accept(evaluator.cookie, clientId, ask, {
      consent_seat: "evaluator",
    });
    expect(granted.scopes).toEqual([...EVALUATOR_GRANT].sort());
    expect(first(await t.db.select().from(staffAuthOauthConsents)).scopes.sort()).toEqual(
      [...EVALUATOR_GRANT].sort(),
    );
    const resolved = await resolveStaffOAuthAccessToken(getDb(), granted.access_token);
    expect([...(resolved?.scopes ?? [])].sort()).toEqual([...EVALUATOR_GRANT].sort());
    const refreshed = await refreshToken(clientId, granted.refresh_token);
    expect(refreshed.status).toBe(200);
    expect(((await refreshed.json()) as { scope: string }).scope.split(" ").sort()).toEqual(
      [...EVALUATOR_GRANT].sort(),
    );
  });

  it("a member asked for all 23 is shown 23 and granted 23 through the same page", async () => {
    const clientId = await registerClient();
    const member = await staffIn("member");
    const ask = await fullAsk(member.cookie, clientId);
    const shown = await shownTo(ask.url, member.cookie);
    expect(shown.seat).toBe("full");
    expect([...shown.scopes].sort()).toEqual([...FULL_ASK].sort());
    const granted = await accept(member.cookie, clientId, ask);
    const expected = [...FULL_ASK].sort();
    expect(granted.scopes).toEqual(expected);
    expect(first(await t.db.select().from(staffAuthOauthConsents)).scopes.sort()).toEqual(expected);
    const live = await resolveStaffOAuthAccessToken(getDb(), granted.access_token);
    expect([...(live?.scopes ?? [])].sort()).toEqual(expected);
    const refreshed = await refreshToken(clientId, granted.refresh_token);
    expect(((await refreshed.json()) as IssuedPair).scope.split(" ").sort()).toEqual(expected);
  });

  it("the narrower of the screen read and the seat held at the press is granted, both ways round", async () => {
    const clientId = await registerClient();
    // Read as an evaluator, promoted before pressing: the evaluator's form
    // posts its marker, and the evaluator's scopes are what it showed.
    const promoted = await staffIn("evaluator");
    const readNarrow = await fullAsk(promoted.cookie, clientId);
    expect((await shownTo(readNarrow.url, promoted.cookie)).seat).toBe("evaluator");
    await promoted.moveTo("member");
    expect(
      (
        await accept(promoted.cookie, clientId, readNarrow, {
          consent_seat: "evaluator",
        })
      ).scopes,
    ).toEqual([...EVALUATOR_GRANT].sort());
    // Read as a member, demoted before pressing: the hiring team's form posts
    // no marker, and the seat at the press decides.
    const demoted = await staffIn("member");
    const readWide = await fullAsk(demoted.cookie, clientId);
    expect((await shownTo(readWide.url, demoted.cookie)).seat).toBe("full");
    await demoted.moveTo("evaluator");
    expect((await accept(demoted.cookie, clientId, readWide)).scopes).toEqual(
      [...EVALUATOR_GRANT].sort(),
    );
  });

  it("a decision posted straight to the consent endpoint, past the page, is held to the seat too: an evaluator's acceptance of all 23 grants 4, bare or naming the 23 itself", async () => {
    const clientId = await registerClient();
    const evaluator = await staffIn("evaluator");
    for (const scope of [undefined, FULL_ASK.join(" ")]) {
      const ask = await fullAsk(evaluator.cookie, clientId);
      const response = (await apiOrgAuthAction(
        asActionArgs(
          new Request(`${ORIGIN}${CONSENT_PATH}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              cookie: evaluator.cookie,
            },
            body: JSON.stringify({ accept: true, oauth_query: ask.oauthQuery, scope }),
          }),
        ),
      )) as Response;
      expect(response.status).toBe(200);
      const { url } = (await response.json()) as { url: string };
      const token = await exchangeToken(
        clientId,
        new URL(url).searchParams.get("code") ?? "",
        ask.verifier,
      );
      expect(((await token.json()) as { scope: string }).scope.split(" ").sort()).toEqual(
        [...EVALUATOR_GRANT].sort(),
      );
    }
  });

  it("only an admin or a member is read as the full seat: a seat nobody taught the screen, and a login with no roster row, get the evaluator's form", async () => {
    await staffIn("member");
    const [user] = await t.db.select().from(staffAuthUsers);
    const session = { organizationId, personId: first(user === undefined ? [] : [user]).personId };
    expect(await staffConsentSeat(session)).toBe("full");
    await t.db.execute(
      sql`UPDATE org_memberships SET role = 'observer' WHERE person_id = ${session.personId}`,
    );
    expect(await staffConsentSeat(session)).toBe("evaluator");
    await t.db.execute(sql`DELETE FROM org_memberships WHERE person_id = ${session.personId}`);
    expect(await staffConsentSeat(session)).toBe("evaluator");
  });

  it("an ask with nothing the seat can use grants nothing: the evaluator's acceptance goes back to the client as a refusal", async () => {
    const clientId = await registerClient();
    const evaluator = await staffIn("evaluator");
    const { verifier, challenge } = pkcePair();
    const response = await authorize(
      authorizeUrl(clientId, challenge, {
        scope: "posting:read offline_access",
      }),
      evaluator.cookie,
    );
    const url = new URL(response.headers.get("location") ?? "", ORIGIN);
    expect((await shownTo(url.toString(), evaluator.cookie)).scopes).toEqual(["offline_access"]);
    const refused = await accept(
      evaluator.cookie,
      clientId,
      {
        oauthQuery: url.searchParams.toString(),
        verifier,
        screen: await screenFor(evaluator.cookie, url.searchParams.toString()),
      },
      { consent_seat: "evaluator" },
    );
    expect(refused.error).toBe("access_denied");
    expect(await t.db.select().from(staffAuthOauthAccessTokens)).toEqual([]);
    expect(await t.db.select().from(staffAuthOauthConsents)).toEqual([]);
  });
});

describe("a client that proves itself with a signed assertion (private_key_jwt)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("signs in and refreshes; a used assertion stays refused before and after the daily purge", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    // The client is known by its metadata document, which can hold no shared secret.
    const clientId = `https://client.example/${randomUUID()}/client.json`;
    // Shaped like the documents hosted clients publish: keys at an address, both method fields.
    const jwksUri = new URL("jwks.json", clientId).href;
    metadataTransport.mockImplementation(async (input) =>
      Response.json(
        (input instanceof Request ? input.url : input.toString()) === jwksUri
          ? { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key-1", alg: "ES256" }] }
          : {
              client_id: clientId,
              client_name: "Signing MCP Client",
              redirect_uris: [REDIRECT_URI],
              token_endpoint_auth_method: "private_key_jwt",
              token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
              jwks_uri: jwksUri,
            },
      ),
    );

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
    const { code } = await authorizeAndConsent(await staffCookie(), clientId, challenge, {
      scope: "posting:read offline_access",
    });
    const exchanged = await exchangeToken(clientId, code, verifier, used);
    expect(exchanged.status).toBe(200);
    const tokens = (await exchanged.json()) as { refresh_token: string };
    const rows = async () => await t.db.select().from(staffAuthOauthClientAssertions);
    expect((await rows()).map((row) => row.expiresAt)).toEqual([new Date(inTwoMinutes * 1000)]);

    const refreshWith = async (assertion: Record<string, string>) =>
      (await apiOrgAuthAction(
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
