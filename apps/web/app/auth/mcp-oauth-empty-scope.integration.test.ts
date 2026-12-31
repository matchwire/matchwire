import { createHash, randomUUID } from "node:crypto";
import {
  candidateAuthOauthConsents,
  candidateAuthVerifications,
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  staffAuthOauthConsents,
  staffAuthVerifications,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  CORE_CANDIDATE_OAUTH_SCOPES,
  CORE_EMPLOYER_OAUTH_SCOPES,
} from "@matchwire/schema";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action as apiAuthAction, loader as apiAuthLoader } from "../routes/api-auth";
import { action as apiOrgAuthAction, loader as apiOrgAuthLoader } from "../routes/api-org-auth";
import { loader as oauthConsentLoader } from "../routes/oauth-consent";
import { loader as orgOauthConsentLoader } from "../routes/org-oauth-consent";
import { signUpCandidate } from "./candidate-actions.server";
import { SCOPE_NAMES_NOTHING_DESCRIPTION } from "./mcp-oauth.server";
import { acceptInvitation, signInStaff } from "./staff-actions.server";

/**
 * What each realm's authorization endpoint answers when the authorization
 * request carries a `scope` parameter that names no scope. The two readings
 * of "no scope" stand side by side: a request WITHOUT the parameter reaches
 * the consent page with the realm's whole list, and a request with an EMPTY
 * one is refused with `invalid_scope` on the client's redirect URI, before
 * any consent page, where the library refuses an unknown scope (ADR-0098).
 * Nothing is stored for the refused request: no consent and no code.
 *
 * A file of its own, beside ./mcp-oauth.integration.test.ts and
 * ./staff-mcp-oauth.integration.test.ts, which hold the rest of the flow.
 * The spellings of a value that names nothing are cases of the pure split
 * (./mcp-oauth.test.ts).
 */

const ORIGIN = "http://localhost";
const REDIRECT_URI = "https://client.example/callback";

let t: TestDb;
let previousDbUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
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
  readonly name: string;
  readonly mount: string;
  readonly consentPath: string;
  /** What a request without `scope` is granted: the realm's whole list. */
  readonly wholeList: readonly string[];
  readonly action: (args: never) => Promise<unknown>;
  readonly loader: (args: never) => Promise<unknown>;
  readonly consentLoader: (args: never) => Promise<unknown>;
  /** The realm's stored consents, and its authorization codes among the stored verifications. */
  readonly stored: () => Promise<{ consents: unknown[]; codes: unknown[] }>;
  readonly signIn: () => Promise<string>;
}

/** The library keeps an authorization code as a verification whose value names its type. */
const isAuthorizationCode = (row: { value: string }) => row.value.includes("authorization_code");

const routeArgs = (request: Request) => ({ request, context: {}, params: {} }) as never;

const CANDIDATE: Realm = {
  name: "candidate",
  mount: "/api/auth",
  consentPath: "/oauth/consent",
  wholeList: [...CORE_CANDIDATE_OAUTH_SCOPES, "offline_access"],
  action: apiAuthAction as never,
  loader: apiAuthLoader as never,
  consentLoader: oauthConsentLoader as never,
  stored: async () => ({
    consents: await t.db.select().from(candidateAuthOauthConsents),
    codes: (await t.db.select().from(candidateAuthVerifications)).filter(isAuthorizationCode),
  }),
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
  name: "staff",
  mount: "/api/org-auth",
  consentPath: "/org/oauth/consent",
  wholeList: [...CORE_EMPLOYER_OAUTH_SCOPES, "offline_access"],
  action: apiOrgAuthAction as never,
  loader: apiOrgAuthLoader as never,
  consentLoader: orgOauthConsentLoader as never,
  stored: async () => ({
    consents: await t.db.select().from(staffAuthOauthConsents),
    codes: (await t.db.select().from(staffAuthVerifications)).filter(isAuthorizationCode),
  }),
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

/**
 * GET the realm's authorize endpoint, signed in; where it sent the browser.
 * `scope` is the raw text after `scope=` in the query, so an empty string
 * sends the parameter with no value; `undefined` leaves the parameter out.
 * `extra` is raw query text appended after it.
 */
async function authorize(
  realm: Realm,
  cookie: string,
  clientId: string,
  scope: string | undefined,
  { redirectUri = REDIRECT_URI, extra = "", headers = {} } = {},
): Promise<Response> {
  const verifier = `verifier-${randomUUID()}-${randomUUID()}`;
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "client-state-1",
  });
  const query = `${params.toString()}${scope === undefined ? "" : `&scope=${scope}`}${extra}`;
  return (await realm.loader(
    routeArgs(
      new Request(`${ORIGIN}${realm.mount}/oauth2/authorize?${query}`, {
        headers: { cookie, ...headers },
      }),
    ),
  )) as Response;
}

/** Where a 302 answer sends the browser. */
function locationOf(response: Response): string {
  expect(response.status).toBe(302);
  return response.headers.get("location") ?? "";
}

/** The parameters an answer on the client's redirect URI carries, in order. */
function redirectParams(location: string): [string, string][] {
  // A relative address, such as a consent page's, fails the comparison below.
  const url = new URL(location, ORIGIN);
  expect(`${url.origin}${url.pathname}`).toBe(REDIRECT_URI);
  return [...url.searchParams.entries()];
}

/** The consent PAGE loader with the i18n middleware, on the URL the endpoint redirected to. */
async function consentPage(
  realm: Realm,
  location: string,
  cookie: string,
): Promise<{ scopes: string[]; grant: string }> {
  const request = new Request(new URL(location, ORIGIN), {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await realm.consentLoader({ request, context, params: {} } as never);
    return new Response(null);
  });
  return result as { scopes: string[]; grant: string };
}

describe.each([CANDIDATE, STAFF])("the $name authorization server", (realm) => {
  it("refuses a request with an empty `scope=` with `invalid_scope` on the client's redirect URI and stores nothing, where a request without `scope` reaches the consent page with the realm's whole list", async () => {
    const cookie = await realm.signIn();
    const clientId = await registerClient(realm);

    const absent = locationOf(await authorize(realm, cookie, clientId, undefined));
    expect(absent).toContain(`${realm.consentPath}?`);
    const whole = await consentPage(realm, absent, cookie);
    expect([...whole.scopes].sort()).toEqual([...realm.wholeList].sort());

    // The library's own refusal of a scope outside the list: the answer the
    // refusal of an empty `scope` stands beside, with the same `state` and
    // the same `iss`.
    const unknown = redirectParams(
      locationOf(await authorize(realm, cookie, clientId, "no_such_scope")),
    );
    expect(unknown.map(([key]) => key)).toEqual(["error", "error_description", "state", "iss"]);
    const iss = new Map(unknown).get("iss");
    expect(iss).toBe(`${ORIGIN}${realm.mount}`);

    const refusal = [
      ["error", "invalid_scope"],
      ["error_description", SCOPE_NAMES_NOTHING_DESCRIPTION],
      ["state", "client-state-1"],
      ["iss", iss],
    ];
    const empty = locationOf(await authorize(realm, cookie, clientId, ""));
    expect(redirectParams(empty)).toEqual(refusal);
    // A value of spaces only names nothing either; a plus sign is a space.
    expect(redirectParams(locationOf(await authorize(realm, cookie, clientId, "+%20")))).toEqual(
      refusal,
    );

    // A request a script made gets the library's answer in a body, and the
    // refusal in the same shape.
    const scripted = await authorize(realm, cookie, clientId, "", {
      headers: { accept: "application/json" },
    });
    expect(scripted.status).toBe(200);
    const body = (await scripted.json()) as { redirect: boolean; url: string };
    expect(body.redirect).toBe(true);
    expect(redirectParams(body.url)).toEqual(refusal);

    // The refusal goes only to a redirect URI the library accepted for the
    // client. One the client did not register gets the library's own answer,
    // its error page, and never the address the request named.
    const unregistered = locationOf(
      await authorize(realm, cookie, clientId, "", {
        redirectUri: "https://elsewhere.example/callback",
      }),
    );
    expect(unregistered).not.toContain("elsewhere.example/callback?");
    expect(unregistered).not.toContain(REDIRECT_URI);
    expect(unregistered).toContain("error=invalid_redirect");

    // The library refuses a repeated `scope` before it signs anything, so
    // its own answer stands: empty values twice, and an empty value hiding
    // a named one in either order.
    for (const [first, second] of [
      ["", ""],
      ["", "offline_access"],
      ["offline_access", ""],
    ]) {
      const repeated = redirectParams(
        locationOf(await authorize(realm, cookie, clientId, first, { extra: `&scope=${second}` })),
      );
      expect(new Map(repeated).get("error")).toBe("invalid_request");
      expect(new Map(repeated).get("error_description")).not.toBe(SCOPE_NAMES_NOTHING_DESCRIPTION);
      expect(new Map(repeated).has("code")).toBe(false);
    }

    // None of the refused requests stored a consent or an authorization code.
    expect(await realm.stored()).toEqual({ consents: [], codes: [] });

    // A request that names a scope is not refused, whatever spaces surround
    // the name: it reaches the consent page with that scope.
    const named = locationOf(await authorize(realm, cookie, clientId, "%20offline_access"));
    expect(named).toContain(`${realm.consentPath}?`);
    expect((await consentPage(realm, named, cookie)).scopes).toEqual(["offline_access"]);
  });
});
