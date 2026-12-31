import { createHash, randomUUID } from "node:crypto";
import { closeDb, createStaffInvitation, getDb, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { action as apiAuthAction, loader as apiAuthLoader } from "../routes/api-auth";
import { action as apiOrgAuthAction, loader as apiOrgAuthLoader } from "../routes/api-org-auth";
import { signUpCandidate } from "./candidate-actions.server";
import { acceptInvitation, signInStaff } from "./staff-actions.server";

/**
 * The authorization endpoint of both authorization servers answers a browser
 * navigation only. The library behind the mount also takes the authorization
 * request as a POST with the parameters in the body, and answers that one
 * from a stored consent without showing the consent screen; the mount refuses
 * the method before the library sees the request.
 *
 * Each case first walks the flow a browser walks — the GET, the consent
 * screen, the consent — so a stored consent covering the request exists when
 * the POST arrives: that is the state in which the library would issue a code.
 */

const ORIGIN = "http://localhost";
const REDIRECT_URI = "https://client.example/callback";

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
  delete process.env.MW_PUBLIC_BACKEND_URL;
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
  readonly action: (args: never) => Promise<unknown>;
  readonly loader: (args: never) => Promise<unknown>;
  readonly signIn: () => Promise<string>;
}

const routeArgs = (request: Request) => ({ request, context: {}, params: {} }) as never;

const CANDIDATE: Realm = {
  name: "candidate",
  mount: "/api/auth",
  consentPath: "/oauth/consent",
  action: apiAuthAction as never,
  loader: apiAuthLoader as never,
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
  action: apiOrgAuthAction as never,
  loader: apiOrgAuthLoader as never,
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

function authorizeParams(clientId: string, scope?: string): URLSearchParams {
  const verifier = `verifier-${randomUUID()}-${randomUUID()}`;
  return new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "client-state-1",
    ...(scope === undefined ? {} : { scope }),
  });
}

/**
 * The browser's walk: the GET lands on the consent screen, and accepting it
 * issues a code and stores the consent. Returns the scopes that consent
 * covers.
 */
async function consentOnce(realm: Realm, cookie: string, clientId: string): Promise<string> {
  const response = (await realm.loader(
    routeArgs(
      new Request(`${ORIGIN}${realm.mount}/oauth2/authorize?${authorizeParams(clientId)}`, {
        headers: { cookie },
      }),
    ),
  )) as Response;
  expect(response.status).toBe(302);
  const location = response.headers.get("location") ?? "";
  expect(location).toContain(`${realm.consentPath}?`);
  const signedQuery = new URL(location, ORIGIN).searchParams;
  const consent = (await realm.action(
    routeArgs(
      new Request(`${ORIGIN}${realm.mount}/oauth2/consent`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", cookie },
        body: JSON.stringify({ accept: true, oauth_query: signedQuery.toString() }),
      }),
    ),
  )) as Response;
  expect(consent.status).toBe(200);
  const { url } = (await consent.json()) as { url: string };
  expect(new URL(url).searchParams.get("code") ?? "").not.toBe("");
  return signedQuery.get("scope") ?? "";
}

/** The authorization request as a POST, parameters in a form-encoded body. */
async function postAuthorize(
  realm: Realm,
  body: URLSearchParams,
  cookie?: string,
): Promise<{ status: number; allow: string | null; location: string | null; body: string }> {
  const response = (await realm.action(
    routeArgs(
      new Request(`${ORIGIN}${realm.mount}/oauth2/authorize`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...(cookie === undefined ? {} : { cookie }),
        },
        body: body.toString(),
      }),
    ),
  )) as Response;
  return {
    status: response.status,
    allow: response.headers.get("allow"),
    location: response.headers.get("location"),
    body: await response.text(),
  };
}

const REFUSED = { status: 405, allow: "GET, HEAD", location: null, body: "" };

describe.each([CANDIDATE, STAFF])("the $name authorization endpoint, asked by POST", (realm) => {
  it("issues no code to a signed-in person whose stored consent covers the request", async () => {
    const cookie = await realm.signIn();
    const clientId = await registerClient(realm);
    const consented = await consentOnce(realm, cookie, clientId);
    expect(consented).not.toBe("");

    expect(await postAuthorize(realm, authorizeParams(clientId, consented), cookie)).toEqual(
      REFUSED,
    );
  });

  it("gives a signed-out sender the same answer, not the way to sign in", async () => {
    const clientId = await registerClient(realm);

    expect(await postAuthorize(realm, authorizeParams(clientId))).toEqual(REFUSED);
  });
});
