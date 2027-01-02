import { createHash, randomUUID } from "node:crypto";
import {
  candidateAuthOauthAccessTokens,
  closeDb,
  createStaffInvitation,
  getDb,
  hashOAuthToken,
  organizations,
  persons,
  staffAuthOauthConsents,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { resetEditionState } from "@matchwire/edition/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  CORE_CANDIDATE_OAUTH_SCOPES,
  CORE_EMPLOYER_OAUTH_SCOPES,
} from "@matchwire/schema";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action as apiAuthAction, loader as apiAuthLoader } from "../routes/api-auth";
import { action as apiOrgAuthAction, loader as apiOrgAuthLoader } from "../routes/api-org-auth";
import { loader as oauthConsentLoader } from "../routes/oauth-consent";
import {
  action as orgConsentAction,
  loader as orgOauthConsentLoader,
} from "../routes/org-oauth-consent";
import { loader as asMetadataLoader } from "../routes/well-known-oauth-authorization-server";
import { loader as orgAsMetadataLoader } from "../routes/well-known-oauth-authorization-server-org";
import { signUpCandidate } from "./candidate-actions.server";
import { acceptInvitation, signInStaff } from "./staff-actions.server";

/**
 * Both authorization servers in a server whose EE module added API scopes.
 * The server boots through the app's own `edition.server.ts`, which takes the
 * module's scopes in; nothing else in this file makes them known. The
 * additions are fixed from the first read on, so this state has a file of its
 * own — the same servers with nothing added are ./mcp-oauth.integration.test.ts
 * and ./staff-mcp-oauth.integration.test.ts.
 *
 * The module adds three scopes: `test_ee:read` (either consent can grant it),
 * `test_ee_staff:write` (a staff member's only) and `test_ee_key:write` (no
 * consent — an API key only).
 */

const FIXTURE_URL = new URL("../testing/edition-api-scopes-fixture.mjs", import.meta.url).href;
const ORIGIN = "http://localhost";
const REDIRECT_URI = "https://client.example/callback";

let t: TestDb;
let previousDbUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  // The lane's setup file decided community; this file boots again, as EE,
  // through the module the server entry imports — before either
  // authorization server is configured by its first request.
  resetEditionState();
  vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
  vi.stubEnv("MW_EDITION_WEB_BUILD", undefined);
  vi.stubEnv("MW_PUBLIC_BACKEND_URL", undefined);
  vi.spyOn(console, "info").mockImplementation(() => {});
  await import("../edition.server");
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
  resetEditionState();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
beforeEach(async () => {
  await truncateAll(t.db);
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

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** One realm's authorization server, as the route modules production serves. */
interface Realm {
  readonly mount: string;
  readonly consentPath: string;
  readonly action: (args: never) => Promise<unknown>;
  readonly loader: (args: never) => Promise<unknown>;
  readonly consentLoader: (args: never) => Promise<unknown>;
  readonly metadata: () => Response;
  readonly signIn: () => Promise<string>;
}

const routeArgs = (request: Request) => ({ request, context: {}, params: {} }) as never;

const CANDIDATE: Realm = {
  mount: "/api/auth",
  consentPath: "/oauth/consent",
  action: apiAuthAction as never,
  loader: apiAuthLoader as never,
  consentLoader: oauthConsentLoader as never,
  metadata: () =>
    asMetadataLoader(
      routeArgs(new Request(`${ORIGIN}/.well-known/oauth-authorization-server/api/auth`)),
    ) as Response,
  signIn: async () => {
    const result = await signUpCandidate(new Request(`${ORIGIN}/signin`), {
      email: `cand-${randomUUID()}@example.com`,
      password: "correct horse battery",
    });
    if (!result.ok) throw new Error("sign-up failed");
    return cookieOf(result.headers);
  },
};

const STAFF: Realm = {
  mount: "/api/org-auth",
  consentPath: "/org/oauth/consent",
  action: apiOrgAuthAction as never,
  loader: apiOrgAuthLoader as never,
  consentLoader: orgOauthConsentLoader as never,
  metadata: () =>
    orgAsMetadataLoader(
      routeArgs(new Request(`${ORIGIN}/.well-known/oauth-authorization-server/api/org-auth`)),
    ) as Response,
  signIn: async () => {
    const email = `staff-${randomUUID()}@example.com`;
    const created = await createStaffInvitation(
      getDb(),
      { organizationId },
      { email, role: "member", invitedByPersonId: inviterId },
    );
    const accepted = await acceptInvitation(new Request(`${ORIGIN}/org/invite`), {
      token: created.token,
      name: "Staff Member",
      password: "staff password 123",
    });
    if (!accepted.ok) throw new Error("invitation acceptance failed");
    const signedIn = await signInStaff(new Request(`${ORIGIN}/org/signin`), {
      email,
      password: "staff password 123",
    });
    if (!signedIn.ok) throw new Error("staff sign-in failed");
    return cookieOf(signedIn.headers);
  },
};

async function scopesSupported(realm: Realm): Promise<string[]> {
  const response = realm.metadata();
  expect(response.status).toBe(200);
  return ((await response.json()) as { scopes_supported: string[] }).scopes_supported;
}

async function registerClient(realm: Realm): Promise<string> {
  const response = (await realm.action(
    routeArgs(
      new Request(`${ORIGIN}${realm.mount}/oauth2/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Example MCP Client",
          redirect_uris: [REDIRECT_URI],
          token_endpoint_auth_method: "none",
        }),
      }),
    ),
  )) as Response;
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = `verifier-${randomUUID()}-${randomUUID()}`;
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** GET the realm's authorize endpoint, signed in; where it sent the browser. */
async function authorize(
  realm: Realm,
  cookie: string,
  clientId: string,
  challenge: string,
  scope?: string,
): Promise<string> {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "client-state-1",
    ...(scope === undefined ? {} : { scope }),
  });
  const response = (await realm.loader(
    routeArgs(
      new Request(`${ORIGIN}${realm.mount}/oauth2/authorize?${params.toString()}`, {
        headers: { cookie },
      }),
    ),
  )) as Response;
  expect(response.status).toBe(302);
  return response.headers.get("location") ?? "";
}

type ConsentPage = {
  screen: string;
  grant: string;
  scopes: string[];
  /** What the card says of the request: the areas viewed and one line per act. */
  summary: { views: string | null; areas: string[]; deeds: { id: string; text: string }[] };
};

/** The consent PAGE loader with the i18n middleware, in one request language. */
async function consentPage(
  realm: Realm,
  location: string,
  cookie: string,
  language: string,
): Promise<ConsentPage> {
  const request = new Request(new URL(location, ORIGIN), {
    headers: { cookie, "accept-language": language },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await realm.consentLoader({ request, context, params: {} } as never);
    return new Response(null);
  });
  return result as ConsentPage;
}

describe("the discovery documents of a server whose module added scopes", () => {
  it("the candidate server lists the core allowlist, then the scope a candidate's consent can grant", async () => {
    expect(await scopesSupported(CANDIDATE)).toEqual([
      ...CORE_CANDIDATE_OAUTH_SCOPES,
      "test_ee:read",
      "offline_access",
    ]);
  });

  it("the staff server lists the core allowlist, then the two scopes a staff member's consent can grant", async () => {
    expect(await scopesSupported(STAFF)).toEqual([
      ...CORE_EMPLOYER_OAUTH_SCOPES,
      "test_ee:read",
      "test_ee_staff:write",
      "offline_access",
    ]);
  });
});

describe("the candidate authorization server with added scopes", () => {
  it("a scope-less request is granted the core allowlist and the added scope, and the consent page carries the scope's candidate line in the request's language", async () => {
    const cookie = await CANDIDATE.signIn();
    const clientId = await registerClient(CANDIDATE);
    const location = await authorize(CANDIDATE, cookie, clientId, pkcePair().challenge);
    expect(location).toContain(`${CANDIDATE.consentPath}?`);
    const requested = new URL(location, ORIGIN).searchParams.get("scope") ?? "";
    expect(requested.split(" ").sort()).toEqual(
      [...CORE_CANDIDATE_OAUTH_SCOPES, "test_ee:read", "offline_access"].sort(),
    );

    const ja = await consentPage(CANDIDATE, location, cookie, "ja");
    expect(ja.scopes).toContain("test_ee:read");
    // The module's read is named after the core areas, by the module's own
    // line; an area's name starts with a capital where it stands alone.
    expect(ja.summary.areas.at(-1)).toBe("Test-ee scope, candidate (ja)");
    expect(ja.summary.views).toContain("test-ee scope, candidate (ja)");
    const en = await consentPage(CANDIDATE, location, cookie, "en");
    expect(en.summary.areas.at(-1)).toBe("Test-ee scope, candidate (en)");
    expect(en.summary.views).toContain("test-ee scope, candidate (en)");
  });

  it("a grant without the added scope carries no added line", async () => {
    const cookie = await CANDIDATE.signIn();
    const clientId = await registerClient(CANDIDATE);
    const location = await authorize(
      CANDIDATE,
      cookie,
      clientId,
      pkcePair().challenge,
      "profile:read",
    );
    const page = await consentPage(CANDIDATE, location, cookie, "en");
    expect(page.scopes).toEqual(["profile:read"]);
    expect(page.summary.areas).toEqual(["Profile and conditions"]);
    expect(page.summary.views).toBe("Profile and conditions");
  });

  it("the added scope alone runs the whole flow: consent, code, and a token that carries it", async () => {
    const cookie = await CANDIDATE.signIn();
    const clientId = await registerClient(CANDIDATE);
    const { verifier, challenge } = pkcePair();
    const location = await authorize(CANDIDATE, cookie, clientId, challenge, "test_ee:read");
    const oauthQuery = new URL(location, ORIGIN).searchParams.toString();
    const consent = (await CANDIDATE.action(
      routeArgs(
        new Request(`${ORIGIN}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", cookie },
          body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
        }),
      ),
    )) as Response;
    expect(consent.status).toBe(200);
    const { url } = (await consent.json()) as { url: string };
    const code = new URL(url).searchParams.get("code") ?? "";
    expect(code).not.toBe("");
    const token = (await CANDIDATE.action(
      routeArgs(
        new Request(`${ORIGIN}/api/auth/oauth2/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: REDIRECT_URI,
            client_id: clientId,
            code_verifier: verifier,
          }).toString(),
        }),
      ),
    )) as Response;
    expect(token.status).toBe(200);
    const body = (await token.json()) as { access_token: string; scope: string };
    expect(body.scope.split(" ")).toEqual(["test_ee:read"]);
    const row = first(await t.db.select().from(candidateAuthOauthAccessTokens));
    expect(row.token).toBe(hashOAuthToken(body.access_token));
    expect(row.scopes).toContain("test_ee:read");
  });

  it("the staff-only scope and the key-only scope are refused as invalid_scope, like any scope outside the allowlist", async () => {
    const cookie = await CANDIDATE.signIn();
    const clientId = await registerClient(CANDIDATE);
    for (const scope of ["test_ee_staff:write", "test_ee_key:write", "test_ee:write"]) {
      const location = await authorize(CANDIDATE, cookie, clientId, pkcePair().challenge, scope);
      expect(location.startsWith(REDIRECT_URI), scope).toBe(true);
      expect(location, scope).toContain("error=invalid_scope");
    }
  });
});

describe("the staff authorization server with added scopes", () => {
  it("a scope-less request is granted the core allowlist and both added scopes, and the consent page carries their employer lines in the request's language", async () => {
    const cookie = await STAFF.signIn();
    const clientId = await registerClient(STAFF);
    const location = await authorize(STAFF, cookie, clientId, pkcePair().challenge);
    expect(location).toContain(`${STAFF.consentPath}?`);
    const requested = new URL(location, ORIGIN).searchParams.get("scope") ?? "";
    expect(requested.split(" ").sort()).toEqual(
      [
        ...CORE_EMPLOYER_OAUTH_SCOPES,
        "test_ee:read",
        "test_ee_staff:write",
        "offline_access",
      ].sort(),
    );

    const ja = await consentPage(STAFF, location, cookie, "ja");
    // The module's read stands after the core areas and its write after the
    // core acts, each by the module's own line.
    expect(ja.summary.areas.at(-1)).toBe("Test-ee scope, employer (ja)");
    expect(ja.summary.deeds.at(-1)).toEqual({
      id: "test_ee_staff_write",
      text: "test-ee staff scope, employer (ja)",
    });
    const zh = await consentPage(STAFF, location, cookie, "zh-Hant");
    expect(zh.summary.areas.at(-1)).toBe("Test-ee scope, employer (zh-Hant)");
    expect(zh.summary.deeds.at(-1)).toEqual({
      id: "test_ee_staff_write",
      text: "test-ee staff scope, employer (zh-Hant)",
    });
  });

  it("an approval with the switch off keeps a module read but drops the module write", async () => {
    const cookie = await STAFF.signIn();
    const id = await registerClient(STAFF);
    const location = await authorize(
      STAFF,
      cookie,
      id,
      pkcePair().challenge,
      "test_ee:read test_ee_staff:write",
    );
    const { grant, screen } = await consentPage(STAFF, location, cookie, "en");
    const request = new Request(new URL(location, ORIGIN), {
      method: "POST",
      headers: { cookie, origin: ORIGIN },
      // A cleared switch sends no field.
      body: new URLSearchParams({ _action: "accept", oauth_query: grant, screen }),
    });
    const context = new RouterContextProvider();
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      expect(await orgConsentAction({ request, context, params: {} } as never)).toBeInstanceOf(
        Response,
      );
      return new Response(null);
    });
    expect(first(await t.db.select().from(staffAuthOauthConsents)).scopes).toEqual([
      "test_ee:read",
    ]);
  });

  it("the key-only scope is refused as invalid_scope", async () => {
    const cookie = await STAFF.signIn();
    const clientId = await registerClient(STAFF);
    const location = await authorize(
      STAFF,
      cookie,
      clientId,
      pkcePair().challenge,
      "test_ee_key:write",
    );
    expect(location.startsWith(REDIRECT_URI)).toBe(true);
    expect(location).toContain("error=invalid_scope");
  });
});
