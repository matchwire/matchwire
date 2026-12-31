import { observeAuth, sessionIn, sessionOf } from "../testing/auth-attempts";
import { createServer, type Server } from "node:http";
import { createSign, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  orgMemberships,
  persons,
  removeOrgMember,
  staffAuthAccounts,
  staffAuthSessions,
  staffAuthSsoProviders,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getStaffSession, requireStaffSession } from "../staff-session.server";
import { loader as securityTabLoader } from "../routes/api-org-settings-security";
import { FILLED_TOKEN_COLUMNS, NULL_TOKEN_COLUMNS } from "../testing/provider-tokens";
import { acceptInvitation, staffTwoFactorStartAsksPassword } from "./staff-actions.server";
import {
  deleteStaffSsoProvider,
  entraIssuer,
  GOOGLE_SSO_ISSUER,
  googleOidcConfig,
  listStaffSsoProviders,
  registerStaffSsoProvider,
  resolveSsoProviderForDomain,
  startStaffSsoSignIn,
} from "./staff-sso.server";
import {
  handleStaffAuthRequest,
  type StaffAuth,
  type StaffAuthEnv,
  staffAuthOptions,
} from "./staff.server";
import { requestOriginTrust } from "./request-origin.server";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Tenant-IdP SSO acceptance at the real-DB seam, against a LOCAL mock OIDC
 * IdP (an in-process token+jwks server; no real IdP anywhere): registration
 * → email-domain routing → callback → JIT provisioning, the linking path
 * for existing staff, the refusal matrix (nothing is created; which claim
 * sets refuse is staff-sso.server.test.ts's verifySsoClaims table), the
 * per-session 2FA delegation, and the realm's fail-closed account posture.
 */

// ---------------------------------------------------------------------------
// Mock OIDC IdP: signs RS256 id tokens with a throwaway key and serves the
// matching JWKS. The token endpoint returns whatever claims the current test
// staged — the plugin's jwks verification then accepts or our hooks refuse.

interface MockIdp {
  origin: string;
  setClaims: (claims: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function signIdToken(privateKey: KeyObject, claims: Record<string, unknown>): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "mock-idp-key" }));
  const now = Math.floor(Date.now() / 1000);
  const payload = base64url(
    JSON.stringify({ iat: now, exp: now + 3600, sub: `sub-${randomUUID()}`, ...claims }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKey).toString("base64url")}`;
}

async function startMockIdp(): Promise<MockIdp> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid: "mock-idp-key",
    alg: "RS256",
    use: "sig",
  };
  let claims: Record<string, unknown> = {};
  const server: Server = createServer((request, response) => {
    if (request.url?.startsWith("/jwks")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    if (request.url?.startsWith("/token")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          access_token: `at-${randomUUID()}`,
          token_type: "bearer",
          expires_in: 3600,
          scope: "openid email profile",
          id_token: signIdToken(privateKey, claims),
        }),
      );
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("mock idp failed to bind");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    setClaims: (next) => {
      claims = next;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// ---------------------------------------------------------------------------

let t: TestDb;
let previousUrl: string | undefined;
let idp: MockIdp;
let auth: StaffAuth;
let organizationId: string;

/** The production options with ONE test-only widening: the mock IdP's
 * loopback origin joins the trusted list so the plugin's SSRF guard
 * (public-routable-host checks on token/jwks endpoints) lets the local
 * exchange through — exactly the documented internal-IdP escape hatch. */
function optionsTrustingMockIdp(env: StaffAuthEnv): BetterAuthOptions {
  return {
    ...staffAuthOptions(getDb(), env),
    trustedOrigins: (request?: Request) => [...requestOriginTrust(request), idp.origin],
  };
}

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
  idp = await startMockIdp();
  auth = betterAuth(optionsTrustingMockIdp({}));
});
afterAll(async () => {
  await idp.close();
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

const DOMAIN = "corp.example";

/** Insert a provider whose endpoints point at the mock IdP. `issuer` keeps
 * the REAL IdP value (Google's shared issuer / Entra's tenant-scoped one) —
 * the mock signs tokens carrying that iss, so issuer verification stays
 * real while the network stays local. */
async function seedMockProvider(
  flavor: "google" | "entra",
  overrides: { domain?: string; organizationId?: string } = {},
): Promise<{ providerId: string; issuer: string }> {
  const issuer = flavor === "google" ? GOOGLE_SSO_ISSUER : entraIssuer(randomUUID());
  const providerId = `${flavor}-${randomUUID().slice(0, 8)}`;
  const config = {
    ...googleOidcConfig("mock-client-id", "mock-client-secret"),
    issuer,
    authorizationEndpoint: `${idp.origin}/authorize`,
    tokenEndpoint: `${idp.origin}/token`,
    jwksEndpoint: `${idp.origin}/jwks`,
    discoveryEndpoint: `${idp.origin}/.well-known/openid-configuration`,
    mapping:
      flavor === "google"
        ? { id: "sub", email: "email", emailVerified: "email_verified", name: "name", image: "hd" }
        : { id: "sub", email: "email", emailVerified: "xms_edov", name: "name" },
  };
  const adapter = (await auth.$context).adapter;
  await adapter.create({
    model: "ssoProvider",
    data: {
      issuer,
      domain: overrides.domain ?? DOMAIN,
      oidcConfig: JSON.stringify(config),
      samlConfig: null,
      userId: null,
      providerId,
      organizationId: overrides.organizationId ?? organizationId,
    },
  });
  return { providerId, issuer };
}

/** Drive /sign-in/sso then the callback through the PRODUCTION wrapper —
 * carrying the signed state cookie the way a browser would (better-auth
 * double-anchors the OAuth state in a verification row AND that cookie). */
async function ssoRoundTrip(email: string, instance: StaffAuth = auth): Promise<Response> {
  const start = await startStaffSsoSignIn(
    instance,
    getDb(),
    new Request("http://localhost/org/signin"),
    {
      email,
      callbackURL: "/",
      errorCallbackURL: "/org/signin?error=sso",
    },
  );
  if (!start.ok) throw new Error("sign-in start refused for a registered domain");
  const state = new URL(start.url).searchParams.get("state");
  if (state === null) throw new Error("authorization URL carries no state");
  const provider = new URL(start.url).searchParams.get("client_id");
  expect(provider).toBe("mock-client-id");
  const providerId = /\/sso\/callback\/([^?]+)/.exec(
    new URL(start.url).searchParams.get("redirect_uri") ?? "",
  )?.[1];
  if (providerId === undefined) throw new Error("redirect_uri is not the per-provider callback");
  const stateCookie = start.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return await handleStaffAuthRequest(
    new Request(
      `http://localhost/api/org-auth/sso/callback/${providerId}?code=mock-code&state=${encodeURIComponent(state)}`,
      { headers: { cookie: stateCookie } },
    ),
    instance,
  );
}

function sessionRequest(response: Response, url = "http://localhost/jobs"): Request {
  const cookie = response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return new Request(url, { headers: { cookie } });
}

async function rowCounts() {
  return {
    users: (await t.db.select().from(staffAuthUsers)).length,
    persons: (await t.db.select().from(persons)).length,
    memberships: (await t.db.select().from(orgMemberships)).length,
    sessions: (await t.db.select().from(staffAuthSessions)).length,
  };
}

describe("JIT provisioning through a verified Google Workspace callback", () => {
  it("provisions person + member membership + anchored user and signs in", async () => {
    await seedMockProvider("google");
    idp.setClaims({
      iss: GOOGLE_SSO_ISSUER,
      aud: "mock-client-id",
      email: `alice@${DOMAIN}`,
      email_verified: true,
      name: "Alice Staff",
      hd: DOMAIN,
    });
    const response = await ssoRoundTrip(`alice@${DOMAIN}`);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");

    const user = first(await t.db.select().from(staffAuthUsers));
    expect(user.email).toBe(`alice@${DOMAIN}`);
    expect(user.emailVerified).toBe(true);
    // The smuggled hd never persists.
    expect(user.image).toBeNull();
    // The person anchor is service-global (no organization column); the STAFF auth
    // user still carries its organization.
    const person = first(await t.db.select().from(persons).where(eq(persons.id, user.personId)));
    expect(person.id).toBe(user.personId);
    expect(user.organizationId).toBe(organizationId);
    const memberships = await t.db.select().from(orgMemberships);
    expect(memberships).toEqual([
      expect.objectContaining({
        organizationId: organizationId,
        personId: user.personId,
        role: "member",
      }),
    ]);
    // The session carries the IdP mark.
    const session = first(await t.db.select().from(staffAuthSessions));
    expect(session.ssoProviderId).toMatch(/^google-/);
    // The SSO account row is linked to the provider, not "credential".
    const account = first(await t.db.select().from(staffAuthAccounts));
    expect(account.providerId).toMatch(/^google-/);
    // What the IdP returned was checked and is not kept.
    expect(account).toMatchObject(NULL_TOKEN_COLUMNS);
  });

  it("a person removed between the provisioning and the login write keeps no login, account or session", async () => {
    // The production options, with the removal placed in the one gap the
    // library leaves: right after the production user-create hook has
    // provisioned the person and the roster row, before the library writes
    // the login. Everything else is the real callback against the mock IdP.
    const production = staffAuthOptions(getDb(), {});
    const provision = production.databaseHooks?.user?.create?.before;
    if (provision === undefined) throw new Error("the staff realm has no user-create hook");
    const removedMidway = betterAuth({
      ...production,
      trustedOrigins: (request?: Request) => [...requestOriginTrust(request), idp.origin],
      databaseHooks: {
        ...production.databaseHooks,
        user: {
          create: {
            ...production.databaseHooks?.user?.create,
            before: async (user, context) => {
              const provisioned = await provision(user, context);
              const [seat] = await t.db.select().from(orgMemberships);
              if (seat === undefined) throw new Error("the provisioning wrote no roster row");
              await removeOrgMember(getDb(), { organizationId }, { personId: seat.personId });
              return provisioned;
            },
          },
        },
      },
    }) as unknown as StaffAuth;
    await seedMockProvider("google");
    idp.setClaims({
      iss: GOOGLE_SSO_ISSUER,
      aud: "mock-client-id",
      email: `removed@${DOMAIN}`,
      email_verified: true,
      name: "Removed Midway",
      hd: DOMAIN,
    });

    const response = await ssoRoundTrip(`removed@${DOMAIN}`, removedMidway);

    expect(await rowCounts()).toMatchObject({ users: 0, memberships: 0, sessions: 0 });
    expect(await t.db.select().from(staffAuthAccounts)).toHaveLength(0);
    // The library reports the check's refusal to its log and still answers
    // with the cookie of the session it had issued. That session went with
    // the login, so the cookie opens nothing.
    expect(await getStaffSession(sessionRequest(response))).toBeNull();
  });

  it("a second sign-in reuses everything (no duplicate person/membership)", async () => {
    const { calls } = await observeAuth();
    await seedMockProvider("google");
    const claims = {
      iss: GOOGLE_SSO_ISSUER,
      aud: "mock-client-id",
      email: `bob@${DOMAIN}`,
      email_verified: true,
      name: "Bob",
      hd: DOMAIN,
      sub: "stable-sub-bob",
    };
    idp.setClaims(claims);
    expect((await ssoRoundTrip(`bob@${DOMAIN}`)).status).toBe(302);
    expect(calls).toEqual([]);
    await t.db.update(staffAuthAccounts).set(FILLED_TOKEN_COLUMNS);
    idp.setClaims(claims);
    const second = await ssoRoundTrip(`bob@${DOMAIN}`);
    expect(second.status).toBe(302);
    expect(second.headers.get("location")).toBe("/");
    const counts = await rowCounts();
    expect(counts.users).toBe(1);
    expect(counts.persons).toBe(1);
    expect(counts.memberships).toBe(1);
    expect(counts.sessions).toBe(2);
    expect(first(await t.db.select().from(staffAuthAccounts))).toMatchObject(NULL_TOKEN_COLUMNS);
    expect(calls.map((c) => c.event)).toEqual(["login"]);
    expect(sessionIn(calls[0])).toBe(sessionOf(second.headers, "staff"));
  });

  it("a repeat sign-in whose FRESH claims fail is refused (token refresh gate)", async () => {
    await seedMockProvider("google");
    const claims = {
      iss: GOOGLE_SSO_ISSUER,
      aud: "mock-client-id",
      email: `carol@${DOMAIN}`,
      email_verified: true,
      name: "Carol",
      hd: DOMAIN,
      sub: "stable-sub-carol",
    };
    idp.setClaims(claims);
    expect((await ssoRoundTrip(`carol@${DOMAIN}`)).status).toBe(302);
    const before = await rowCounts();
    // The workspace revoked the domain: the SAME account comes back with a
    // failing hd — the account-update arm must refuse the sign-in.
    idp.setClaims({ ...claims, hd: "other.example" });
    const refused = await ssoRoundTrip(`carol@${DOMAIN}`);
    expect(refused.status).toBe(302);
    expect(refused.headers.get("location")).toContain("error=");
    expect((await rowCounts()).sessions).toBe(before.sessions);
  });
});

describe("Entra flavor (tenant-scoped issuer, xms_edov verified flag)", () => {
  it("provisions when xms_edov is true and the domain matches", async () => {
    const { issuer } = await seedMockProvider("entra");
    idp.setClaims({
      iss: issuer,
      aud: "mock-client-id",
      email: `dana@${DOMAIN}`,
      xms_edov: true,
      name: "Dana",
    });
    const response = await ssoRoundTrip(`dana@${DOMAIN}`);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
    expect((await rowCounts()).users).toBe(1);
  });

  it("refuses when the organization's app registration omits xms_edov", async () => {
    const { issuer } = await seedMockProvider("entra");
    idp.setClaims({
      iss: issuer,
      aud: "mock-client-id",
      email: `erin@${DOMAIN}`,
      email_verified: true, // present but NOT the Entra ownership signal
      name: "Erin",
    });
    const refused = await ssoRoundTrip(`erin@${DOMAIN}`);
    expect(refused.headers.get("location")).toContain("error=");
    expect(await rowCounts()).toEqual({ users: 0, persons: 0, memberships: 0, sessions: 0 });
  });
});

describe("refusal matrix — nothing is created", () => {
  // The flow always STARTS with a registered-domain email (that is all
  // routing checks) — the refusals are about what the IdP actually
  // returns, which the caller does not control.
  it.each([
    [
      "token email outside the registered domain",
      { email: "eve@other.example", email_verified: true, hd: "other.example" },
    ],
  ])("%s", async (_label, staged) => {
    await seedMockProvider("google");
    idp.setClaims({ iss: GOOGLE_SSO_ISSUER, aud: "mock-client-id", name: "Eve", ...staged });
    const response = await ssoRoundTrip(`eve@${DOMAIN}`);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("error=");
    expect(await rowCounts()).toEqual({ users: 0, persons: 0, memberships: 0, sessions: 0 });
  });

  it("an unregistered email domain never routes to SSO at all", async () => {
    await seedMockProvider("google");
    const start = await startStaffSsoSignIn(
      auth,
      getDb(),
      new Request("http://localhost/org/signin"),
      {
        email: "someone@unregistered.example",
        callbackURL: "/",
        errorCallbackURL: "/org/signin?error=sso",
      },
    );
    expect(start).toEqual({ ok: false });
  });

  it("two orgs registering the SAME domain resolve deterministically to the OLDEST provider", async () => {
    const orgB = first(
      await t.db
        .insert(organizations)
        .values({ name: "organization B", requireStaffTwoFactor: false })
        .returning(),
    ).id;
    const providerA = await seedMockProvider("google");
    // Same domain under org B — legal across orgs, the unique key is
    // per-organization. Pin creation times so A is the elder; insertion
    // order must not matter.
    const providerB = await seedMockProvider("google", { organizationId: orgB });
    await getDb()
      .update(staffAuthSsoProviders)
      .set({ createdAt: new Date("2026-01-02T00:00:00Z") })
      .where(eq(staffAuthSsoProviders.providerId, providerB.providerId));
    await getDb()
      .update(staffAuthSsoProviders)
      .set({ createdAt: new Date("2026-01-01T00:00:00Z") })
      .where(eq(staffAuthSsoProviders.providerId, providerA.providerId));

    // The first registrant wins — repeatedly, so a later same-domain
    // registration can never hijack an established sign-in route.
    for (let i = 0; i < 3; i += 1) {
      const resolved = await resolveSsoProviderForDomain(getDb(), DOMAIN);
      expect(resolved?.providerId).toBe(providerA.providerId);
    }

    // Flip the ages: the OTHER org's provider becomes the deterministic
    // winner — the rule is provider age, never row order or org identity.
    await getDb()
      .update(staffAuthSsoProviders)
      .set({ createdAt: new Date("2025-12-31T00:00:00Z") })
      .where(eq(staffAuthSsoProviders.providerId, providerB.providerId));
    const flipped = await resolveSsoProviderForDomain(getDb(), DOMAIN);
    expect(flipped?.providerId).toBe(providerB.providerId);
  });
});

describe("linking to an existing staff user", () => {
  it("attaches the SSO account to the invited user — no duplicate person/membership", async () => {
    const email = `frank@${DOMAIN}`;
    const inviter = first(
      await t.db
        .insert(persons)
        .values({
          name: "Inviter",
          email: `inviter-${randomUUID()}@example.com`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
        })
        .returning(),
    );
    const invitation = await createStaffInvitation(
      getDb(),
      { organizationId },
      { email, role: "admin", invitedByPersonId: inviter.id },
    );
    const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
      token: invitation.token,
      name: "Frank",
      password: "frank password 123",
    });
    expect(accepted.ok).toBe(true);
    const before = await rowCounts();

    await seedMockProvider("google");
    idp.setClaims({
      iss: GOOGLE_SSO_ISSUER,
      aud: "mock-client-id",
      email,
      email_verified: true,
      name: "Frank",
      hd: DOMAIN,
    });
    const response = await ssoRoundTrip(email);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");

    const after = await rowCounts();
    expect(after.users).toBe(before.users);
    expect(after.persons).toBe(before.persons);
    expect(after.memberships).toBe(before.memberships);
    // The admin role survives JIT (no demotion), and the user now holds
    // BOTH a credential account and the SSO account.
    const membership = first(await t.db.select().from(orgMemberships));
    expect(membership.role).toBe("admin");
    const accounts = await t.db.select().from(staffAuthAccounts);
    expect(accounts.map((row) => row.providerId).sort()).toEqual(
      ["credential", accounts.find((row) => row.providerId !== "credential")?.providerId].sort(),
    );
  });

  it("refuses to link when the claims fail — the invited user keeps one account", async () => {
    const email = `grace@${DOMAIN}`;
    const inviter = first(
      await t.db
        .insert(persons)
        .values({
          name: "Inviter",
          email: `inviter-${randomUUID()}@example.com`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
        })
        .returning(),
    );
    const invitation = await createStaffInvitation(
      getDb(),
      { organizationId },
      { email, role: "member", invitedByPersonId: inviter.id },
    );
    expect(
      (
        await acceptInvitation(new Request("http://localhost/org/invite"), {
          token: invitation.token,
          name: "Grace",
          password: "grace password 123",
        })
      ).ok,
    ).toBe(true);

    await seedMockProvider("google");
    idp.setClaims({
      iss: GOOGLE_SSO_ISSUER,
      aud: "mock-client-id",
      email,
      email_verified: true,
      name: "Grace",
      hd: "other.example",
    });
    const refused = await ssoRoundTrip(email);
    expect(refused.headers.get("location")).toContain("error=");
    const accounts = await t.db.select().from(staffAuthAccounts);
    expect(accounts.map((row) => row.providerId)).toEqual(["credential"]);
  });
});

describe("organization two-factor delegation (per session)", () => {
  it("an SSO session passes the 2FA gate; a password session still redirects", async () => {
    await t.db
      .update(organizations)
      .set({ requireStaffTwoFactor: true })
      .where(eq(organizations.id, organizationId));

    await seedMockProvider("google");
    idp.setClaims({
      iss: GOOGLE_SSO_ISSUER,
      aud: "mock-client-id",
      email: `henry@${DOMAIN}`,
      email_verified: true,
      name: "Henry",
      hd: DOMAIN,
    });
    const ssoResponse = await ssoRoundTrip(`henry@${DOMAIN}`);
    // Delegated to the IdP: no /org/onboarding redirect.
    const session = await requireStaffSession(sessionRequest(ssoResponse));
    expect(session.ssoAuthenticated).toBe(true);
    expect(session.twoFactorEnabled).toBe(false);

    // The password path keeps the TOTP requirement (same organization).
    const inviter = first(
      await t.db
        .insert(persons)
        .values({
          name: "Inviter",
          email: `inviter-${randomUUID()}@example.com`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
        })
        .returning(),
    );
    const invitation = await createStaffInvitation(
      getDb(),
      { organizationId },
      { email: `ivy@${DOMAIN}`, role: "member", invitedByPersonId: inviter.id },
    );
    expect(
      (
        await acceptInvitation(new Request("http://localhost/org/invite"), {
          token: invitation.token,
          name: "Ivy",
          password: "ivy password 123",
        })
      ).ok,
    ).toBe(true);
    const signIn = await auth.api.signInEmail({
      body: { email: `ivy@${DOMAIN}`, password: "ivy password 123" },
      returnHeaders: true,
    });
    const cookie = signIn.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    await expect(
      requireStaffSession(new Request("http://localhost/jobs", { headers: { cookie } })),
    ).rejects.toMatchObject({ status: 302 });
  });
});

describe("a staff member created by single sign-on holds no password", () => {
  it("the security tab's read says so, and the start's rule still asks for one", async () => {
    await seedMockProvider("google");
    idp.setClaims({
      iss: GOOGLE_SSO_ISSUER,
      aud: "mock-client-id",
      email: `nora@${DOMAIN}`,
      email_verified: true,
      name: "Nora",
      hd: DOMAIN,
    });
    const request = sessionRequest(
      await ssoRoundTrip(`nora@${DOMAIN}`),
      "http://localhost/api/org-settings-security",
    );
    const read = (await securityTabLoader({ request } as never)) as {
      hasCredential: boolean;
      twoFactorStartAsksPassword: boolean;
      passkeys: unknown[];
    };
    expect(read.hasCredential).toBe(false);
    // The server keeps refusing this person's start (docs/decisions/0273);
    // the face reads `hasCredential` and draws none.
    expect(read.twoFactorStartAsksPassword).toBe(true);
    expect(await staffTwoFactorStartAsksPassword(request)).toBe(true);
    expect(read.passkeys).toEqual([]);
  });
});

describe("fail-closed account posture", () => {
  it("outside an SSO callback, only credential accounts may be linked", async () => {
    // A rogue non-credential link (any hypothetical social path) is refused
    // even though no personal social providers exist in this realm.
    const context = await auth.$context;
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Holder",
          email: `holder@${DOMAIN}`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Holder" } },
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: person.id, role: "member" });
    const user = await context.internalAdapter.createUser(
      {
        email: `holder@${DOMAIN}`,
        name: "Holder",
        emailVerified: true,
        personId: person.id,
        organizationId,
      },
      { method: "email-password" },
    );
    await expect(
      context.internalAdapter.linkAccount({
        userId: user.id,
        providerId: "rogue-social",
        accountId: "rogue-account",
      }),
    ).rejects.toMatchObject({ status: "FORBIDDEN" });
  });
});

describe("server-side registration surface", () => {
  it("registers Google/Entra providers tenant-anchored; the secret never lists", async () => {
    const registrant = first(
      await t.db
        .insert(persons)
        .values({
          name: "Admin",
          email: `admin-${randomUUID()}@${DOMAIN}`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Admin" } },
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: registrant.id, role: "admin" });
    const context = await auth.$context;
    const adminUser = await context.internalAdapter.createUser(
      {
        email: registrant.email as string,
        name: "Admin",
        emailVerified: true,
        personId: registrant.id,
        organizationId,
      },
      { method: "email-password" },
    );

    const google = await registerStaffSsoProvider(auth, {
      type: "google",
      domain: DOMAIN,
      clientId: "google-client",
      clientSecret: "google-secret",
      organizationId,
      registeredByUserId: adminUser.id,
    });
    expect(google.ok).toBe(true);
    const entra = await registerStaffSsoProvider(auth, {
      type: "entra",
      domain: "entra.example",
      clientId: "entra-client",
      clientSecret: "entra-secret",
      entraTenantId: "22222222-2222-4222-8222-222222222222",
      organizationId,
      registeredByUserId: adminUser.id,
    });
    expect(entra.ok).toBe(true);

    const rows = await t.db.select().from(staffAuthSsoProviders);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.organizationId === organizationId)).toBe(true);
    expect(rows.every((row) => row.userId === adminUser.id)).toBe(true);
    expect(rows.every((row) => row.samlConfig === null)).toBe(true);

    const listed = await listStaffSsoProviders(getDb(), organizationId);
    expect(listed.map((item) => item.type).sort()).toEqual(["entra", "google"]);
    expect(listed.map((item) => item.clientId).sort()).toEqual(["entra-client", "google-client"]);
    expect(JSON.stringify(listed)).not.toContain("secret");

    // One IdP per domain within the organization.
    const duplicate = await registerStaffSsoProvider(auth, {
      type: "google",
      domain: DOMAIN,
      clientId: "second-client",
      clientSecret: "second-secret",
      organizationId,
      registeredByUserId: adminUser.id,
    });
    expect(duplicate).toEqual({ ok: false, reason: "domain_registered" });

    // Entra requires the directory GUID, not a domain name.
    const badEntra = await registerStaffSsoProvider(auth, {
      type: "entra",
      domain: "entra2.example",
      clientId: "cid",
      clientSecret: "cs",
      entraTenantId: "contoso.onmicrosoft.com",
      organizationId,
      registeredByUserId: adminUser.id,
    });
    expect(badEntra).toEqual({ ok: false, reason: "invalid_entra_tenant" });
  });

  it("delete is organization-scoped", async () => {
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const { providerId } = await seedMockProvider("google");
    const row = first(
      await t.db
        .select()
        .from(staffAuthSsoProviders)
        .where(eq(staffAuthSsoProviders.providerId, providerId)),
    );
    expect(
      await deleteStaffSsoProvider(auth, { organizationId: otherOrganizationId, id: row.id }),
    ).toBe(false);
    expect(await deleteStaffSsoProvider(auth, { organizationId, id: row.id })).toBe(true);
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(0);
  });
});

async function seedOtherOrganization(): Promise<string> {
  return first(
    await t.db
      .insert(organizations)
      .values({ name: "organization B", requireStaffTwoFactor: false })
      .returning(),
  ).id;
}

async function seedPerson(email: string): Promise<string> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: "Person",
        email,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Person" } },
      })
      .returning(),
  ).id;
}

/** A login in the test's own organization, made by an accepted invitation. */
async function seedInvitedStaff(email: string): Promise<void> {
  const invitation = await createStaffInvitation(
    getDb(),
    { organizationId },
    {
      email,
      role: "member",
      invitedByPersonId: await seedPerson(`inviter-${randomUUID()}@example.com`),
    },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: invitation.token,
    name: "Invited",
    password: "invited password 123",
  });
  expect(accepted.ok).toBe(true);
}

async function setProviderAge(providerId: string, createdAt: string): Promise<void> {
  await getDb()
    .update(staffAuthSsoProviders)
    .set({ createdAt: new Date(createdAt) })
    .where(eq(staffAuthSsoProviders.providerId, providerId));
}

describe("an identity provider signs in the staff of its own organization only", () => {
  /** The identity provider's answer names `email`. */
  async function answerNaming(email: string): Promise<Response> {
    idp.setClaims({
      iss: GOOGLE_SSO_ISSUER,
      aud: "mock-client-id",
      email,
      email_verified: true,
      name: "Named",
      hd: DOMAIN,
      sub: `stable-sub-${email}`,
    });
    return await ssoRoundTrip(`route@${DOMAIN}`);
  }

  it("refuses an answer that names a login of another organization — no sign-in method and no session are written", async () => {
    const email = `frank@${DOMAIN}`;
    await seedInvitedStaff(email);
    await seedMockProvider("google", { organizationId: await seedOtherOrganization() });

    const response = await answerNaming(email);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("error=SSO_INVITATION_REQUIRED");
    const accounts = await t.db.select().from(staffAuthAccounts);
    expect(accounts.map((row) => row.providerId)).toEqual(["credential"]);
    expect(await t.db.select().from(staffAuthSessions)).toEqual([]);
    expect(response.headers.getSetCookie().join("\n")).not.toContain("session_token");
  });

  it("opens no session over a sign-in method that joins a login to another organization's provider", async () => {
    const email = `grace@${DOMAIN}`;
    await seedInvitedStaff(email);
    // The sign-in method is written while the provider is the login's own.
    const provider = await seedMockProvider("google");
    const linked = await answerNaming(email);
    expect(linked.headers.get("location")).toBe("/");
    await t.db.delete(staffAuthSessions);
    await getDb()
      .update(staffAuthSsoProviders)
      .set({ organizationId: await seedOtherOrganization() })
      .where(eq(staffAuthSsoProviders.providerId, provider.providerId));

    const response = await answerNaming(email);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("error=SSO_INVITATION_REQUIRED");
    expect(await t.db.select().from(staffAuthSessions)).toEqual([]);
    expect(response.headers.getSetCookie().join("\n")).not.toContain("session_token");
  });
});

describe("first sign-in through an identity provider", () => {
  function stageClaimsFor(email: string): void {
    idp.setClaims({
      iss: GOOGLE_SSO_ISSUER,
      aud: "mock-client-id",
      email,
      email_verified: true,
      name: "First",
      hd: DOMAIN,
      sub: `stable-sub-${email}`,
    });
  }

  it("refuses a person who is in the service without a seat in the provider's organization — no login, seat, sign-in method or session is written", async () => {
    const email = `carol@${DOMAIN}`;
    await seedPerson(email);
    await seedMockProvider("google");
    stageClaimsFor(email);

    const response = await ssoRoundTrip(email);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("error=SSO_INVITATION_REQUIRED");
    expect(await rowCounts()).toEqual({ users: 0, persons: 1, memberships: 0, sessions: 0 });
    expect(await t.db.select().from(staffAuthAccounts)).toEqual([]);
    expect(response.headers.getSetCookie().join("\n")).not.toContain("session_token");
  });

  it("gives a person who holds a seat in the provider's organization a login, with the role of the seat", async () => {
    const email = `dave@${DOMAIN}`;
    const personId = await seedPerson(email);
    await t.db.insert(orgMemberships).values({ organizationId, personId, role: "admin" });
    await seedMockProvider("google");
    stageClaimsFor(email);

    const response = await ssoRoundTrip(email);

    expect(response.headers.get("location")).toBe("/");
    expect(first(await t.db.select().from(staffAuthUsers))).toMatchObject({
      email,
      personId,
      organizationId,
    });
    expect((await t.db.select().from(orgMemberships)).map((seat) => seat.role)).toEqual(["admin"]);
  });
});

describe("the entrance sends an address to the identity provider of its own organization", () => {
  /** The provider a sign-in for `email` starts at, or the refused start. */
  async function entranceFor(email: string) {
    const start = await startStaffSsoSignIn(
      auth,
      getDb(),
      new Request("http://localhost/org/signin"),
      { email, callbackURL: "/", errorCallbackURL: "/org/signin?sso_error=1" },
    );
    if (!start.ok) return start;
    return /\/sso\/callback\/([^?]+)/.exec(
      new URL(start.url).searchParams.get("redirect_uri") ?? "",
    )?.[1];
  }

  /** Another organization registered DOMAIN first; the test's own registered it later. */
  async function seedElderProviderElsewhere(): Promise<{ elder: string; orgB: string }> {
    const orgB = await seedOtherOrganization();
    const { providerId } = await seedMockProvider("google", { organizationId: orgB });
    await setProviderAge(providerId, "2026-01-01T00:00:00Z");
    return { elder: providerId, orgB };
  }

  async function seedOwnYoungerProvider(): Promise<string> {
    const { providerId } = await seedMockProvider("google");
    await setProviderAge(providerId, "2026-01-02T00:00:00Z");
    return providerId;
  }

  it("starts an address that has a login at the provider of the login's organization", async () => {
    await seedElderProviderElsewhere();
    const own = await seedOwnYoungerProvider();
    await seedInvitedStaff(`frank@${DOMAIN}`);

    expect(await entranceFor(`frank@${DOMAIN}`)).toBe(own);
    expect(await entranceFor(`  FRANK@${DOMAIN} `)).toBe(own);
  });

  it("starts a login at the provider of its own organization when its person also holds a seat in an organization with an older provider", async () => {
    const { orgB } = await seedElderProviderElsewhere();
    const own = await seedOwnYoungerProvider();
    await seedInvitedStaff(`frank@${DOMAIN}`);
    const person = first(
      await t.db
        .select()
        .from(persons)
        .where(eq(persons.email, `frank@${DOMAIN}`)),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: orgB, personId: person.id, role: "member" });

    expect(await entranceFor(`frank@${DOMAIN}`)).toBe(own);
  });

  it("starts no single sign-on for a login whose organization registered no provider for the domain", async () => {
    await seedElderProviderElsewhere();
    await seedInvitedStaff(`frank@${DOMAIN}`);

    expect(await entranceFor(`frank@${DOMAIN}`)).toEqual({ ok: false });
  });

  it("starts an address without a login at the provider of an organization where its person holds a seat", async () => {
    await seedElderProviderElsewhere();
    const own = await seedOwnYoungerProvider();
    const personId = await seedPerson(`seated@${DOMAIN}`);
    await t.db.insert(orgMemberships).values({ organizationId, personId, role: "member" });

    expect(await entranceFor(`seated@${DOMAIN}`)).toBe(own);
  });

  it("starts an address without a login and without a seat at the oldest provider of the domain", async () => {
    const { elder } = await seedElderProviderElsewhere();
    await seedOwnYoungerProvider();
    await seedPerson(`unseated@${DOMAIN}`);

    expect(await entranceFor(`unseated@${DOMAIN}`)).toBe(elder);
    expect(await entranceFor(`nobody@${DOMAIN}`)).toBe(elder);
  });
});

describe("the address of a person who starts single sign-on", () => {
  it("is what the library's own limit counts: five people at five addresses all start, and one alone runs out", async () => {
    await seedMockProvider("google");
    // The production posture: the library's limiter is on, in memory.
    const limited = betterAuth(
      optionsTrustingMockIdp({ NODE_ENV: "production", MW_AUTH_SECRET_STAFF: "test-secret" }),
    );
    const startFrom = async (address: string) =>
      (
        await startStaffSsoSignIn(
          limited,
          getDb(),
          new Request("http://localhost/org/signin", { headers: { "x-forwarded-for": address } }),
          {
            email: `person@${DOMAIN}`,
            callbackURL: "/",
            errorCallbackURL: "/org/signin?error=sso",
          },
        )
      ).ok;

    const five: boolean[] = [];
    for (let i = 1; i <= 5; i++) five.push(await startFrom(`198.51.100.${i}`));
    expect(five).toEqual([true, true, true, true, true]);

    const alone: boolean[] = [];
    for (let i = 1; i <= 4; i++) alone.push(await startFrom("198.51.100.20"));
    expect(alone).toEqual([true, true, true, false]);
  });

  it("is not kept on the session that the sign-in makes", async () => {
    await seedMockProvider("google");
    idp.setClaims({
      iss: GOOGLE_SSO_ISSUER,
      aud: "mock-client-id",
      email: `alice@${DOMAIN}`,
      email_verified: true,
      name: "Alice Staff",
      hd: DOMAIN,
    });
    // Outside production the library hands over 127.0.0.1 for a request
    // without the header, so a stored address would show here.
    await ssoRoundTrip(`alice@${DOMAIN}`);
    expect(
      await t.db.select({ ipAddress: staffAuthSessions.ipAddress }).from(staffAuthSessions),
    ).toEqual([{ ipAddress: null }]);
  });
});
