import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  staffAuthSessions,
  staffAuthSsoProviders,
  staffAuthUsers,
  staffAuthVerifications,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type EditionRegistry,
  editionMetadataSlot,
  type OrgSigninIntentArgs,
  type OrgSigninIntentResult,
  orgSigninIntentSlot,
  orgSigninRefusalTextPoint,
  orgSigninSsoStartRefusalTextPoint,
  type StaffNonSsoSessionAnswer,
  staffNonSsoSessionGateSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  type OneStaffSessionGate,
  oneRouteIntent,
  oneStaffSessionGate,
  resetEditionState,
} from "@matchwire/edition/testing";
import { eq } from "drizzle-orm";
import { generateSync } from "otplib";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acceptInvitation,
  changeStaffPassword,
  enableStaffTwoFactor,
  signInStaff,
  verifyStaffTwoFactorSetup,
} from "../auth/staff-actions.server";
import { googleOidcConfig } from "../auth/staff-sso.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { getStaffSession } from "../staff-session.server";
import { restoreCommunityEdition } from "../testing/paused-organizations";
import { action, loader } from "./org-signin";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * The /org/signin identify step's SERVER-side domain routing (R3) with a
 * real database: a registered tenant-IdP domain redirects to the IdP's
 * authorization endpoint with the signed state cookie riding along; every
 * other domain falls through to the password step. A direct password POST
 * for an SSO-routed domain takes the password path in COMMUNITY — automatic
 * routing is UI behavior there, and the refusals below are the staff
 * session gate's: with the fake gate of `@matchwire/edition/testing`
 * registered and answering "no" for the organization, member/evaluator
 * non-SSO sign-in is refused at session issuance while admins keep the
 * password escape hatch. The sentence of a refusal is the text point
 * `org-signin.refusal`'s, and the sentence of a start that could not be
 * made is `org-signin.sso-start-refusal`'s, so the function table of the
 * web fragments stands in for the two builds here, as in
 * ../matching-pause.integration.test.ts. An intent a module adds to the
 * identify step is the fake entry of `@matchwire/edition/testing` in
 * `orgSigninIntentSlot`: the action's reading order around it is the
 * core's contract, pinned here; what the real module's entry answers is
 * pinned on its own side.
 */

const fragments = vi.hoisted(() => ({ texts: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return {};
  },
  get editionWebFragmentTexts() {
    return fragments.texts;
  },
}));

/** The fake module's own word — a neutral spelling: the core never knows the real one. */
const REFUSED_CODE = "test_ee_gate_refused";
const REFUSED: StaffNonSsoSessionAnswer = { allowed: false, refusal: { code: REFUSED_CODE } };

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
  resetEditionState();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  // Decided COMMUNITY edition per test (the boot default); the gate arms
  // load their inline EE module explicitly.
  await restoreCommunityEdition();
  fragments.texts = {};
});

/**
 * An EE module whose gate refuses the organizations in `refusing` and allows
 * every other — the fake of `@matchwire/edition/testing`; what the real
 * module answers, and from which table, is pinned on its own side.
 */
async function loadEeGate(...refusing: string[]): Promise<OneStaffSessionGate> {
  const gate = oneStaffSessionGate(({ organizationId: asked }) =>
    refusing.includes(asked) ? REFUSED : { allowed: true },
  );
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(staffNonSsoSessionGateSlot, gate);
  });
  return gate;
}

/** The fake entry's name — `oneRouteIntent` always registers under it. */
const ADDED_INTENT = "test-ee-intent";

/**
 * An EE module that adds one intent to the identify step and registers no
 * gate: the fake entry of `@matchwire/edition/testing`, answering `result`
 * itself and keeping what the action handed it in `calls`.
 */
async function loadEeIntent(result: OrgSigninIntentResult) {
  const entry = oneRouteIntent<OrgSigninIntentArgs, OrgSigninIntentResult>(result);
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(orgSigninIntentSlot, [entry]);
  });
  return entry;
}

const DOMAIN = "corp.example";

/** Register a Google IdP for DOMAIN directly (the pinned real endpoints —
 * the identify step only BUILDS the authorization URL, nothing is fetched). */
async function seedProvider(): Promise<string> {
  const providerId = `google-${randomUUID().slice(0, 8)}`;
  await t.db.insert(staffAuthSsoProviders).values({
    organizationId: organizationId,
    providerId,
    issuer: "https://accounts.google.com",
    domain: DOMAIN,
    oidcConfig: JSON.stringify(googleOidcConfig("routing-client-id", "routing-secret")),
  });
  return providerId;
}

/** A SAML row in the registration's persisted shape — the identify arm must
 * route it exactly like an OIDC row, into an AuthnRequest redirect. */
async function seedSamlProvider(domain: string): Promise<string> {
  const providerId = `saml-${randomUUID().slice(0, 8)}`;
  await t.db.insert(staffAuthSsoProviders).values({
    organizationId: organizationId,
    providerId,
    issuer: "https://idp.example/metadata",
    domain,
    samlConfig: JSON.stringify({
      issuer: "https://idp.example/metadata",
      entryPoint: "https://idp.example/sso/redirect",
      cert: Buffer.from("routing-idp-cert").toString("base64"),
      // A manual IdP configuration names the IdP here since 1.7 (the
      // registration path carries the metadata XML instead).
      idpMetadata: { entityID: "https://idp.example/metadata" },
      spMetadata: {
        entityID: `http://localhost/api/org-auth/sso/saml2/sp/metadata?providerId=${providerId}`,
      },
      wantAssertionsSigned: true,
      identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
    }),
  });
  return providerId;
}

async function runAction(
  fields: Record<string, string>,
  headers: Record<string, string> = {},
  requestUrl = "http://localhost/org/signin",
) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(requestUrl, {
    method: "POST",
    body: form,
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

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

const errorOf = (result: unknown): string | undefined =>
  (result as { data?: { error?: string } }).data?.error;

describe("identify: server-side email-domain routing", () => {
  it("a registered domain redirects to SSO with the state cookie riding along", async () => {
    const providerId = await seedProvider();
    const result = await runAction({ intent: "identify", email: `alice@${DOMAIN}` });
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(location.searchParams.get("client_id")).toBe("routing-client-id");
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(location.searchParams.get("login_hint")).toBe(`alice@${DOMAIN}`);
    // ABSOLUTE, derived from the incoming request, and on the mount base —
    // a relative redirect_uri is refused by every real IdP (the pinless
    // regression this pins: baseURL resolution only happens on the
    // request-serving path).
    expect(location.searchParams.get("redirect_uri")).toBe(
      `http://localhost/api/org-auth/sso/callback/${providerId}`,
    );
    // better-auth double-anchors the OAuth state — the signed cookie MUST
    // ride this redirect or the callback refuses.
    expect(response.headers.getSetCookie().length).toBeGreaterThan(0);
  });

  it("a registered SAML domain redirects to the IdP's SP-initiated AuthnRequest", async () => {
    await seedSamlProvider("saml-corp.example");
    const result = await runAction({ intent: "identify", email: "alice@saml-corp.example" });
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    // ABSOLUTE URL to the IdP's HTTP-Redirect endpoint — same pinless
    // posture as the OIDC arm above — carrying the AuthnRequest and the
    // relay state the ACS correlates on the way back.
    expect(location.origin + location.pathname).toBe("https://idp.example/sso/redirect");
    expect(location.searchParams.get("SAMLRequest")).toBeTruthy();
    expect(location.searchParams.get("RelayState")).toBeTruthy();
  });

  it("matches the domain exactly — a subdomain is NOT routed to SSO", async () => {
    await seedProvider();
    const result = await runAction({ intent: "identify", email: `bob@sub.${DOMAIN}` });
    expect(result).toEqual({ step: "password", email: `bob@sub.${DOMAIN}` });
  });

  it("an unregistered domain falls through to the password step", async () => {
    await seedProvider();
    const result = await runAction({ intent: "identify", email: "carol@other.example" });
    expect(result).toEqual({ step: "password", email: "carol@other.example" });
  });

  it("answers with the password step for a login whose organization registered no identity provider for the domain", async () => {
    // Another organization registered the domain; the login's own did not.
    const own = organizationId;
    organizationId = first(
      await t.db
        .insert(organizations)
        .values({ name: "Other Company", requireStaffTwoFactor: false })
        .returning(),
    ).id;
    await seedProvider();
    await seedStaffAccountIn(own, `dana@${DOMAIN}`, "dana password 123");

    const result = await runAction({ intent: "identify", email: `dana@${DOMAIN}` });

    expect(result).toEqual({ step: "password", email: `dana@${DOMAIN}` });
  });

  it.each(["identify", ADDED_INTENT])(
    "asks only for a valid email address when %s receives a missing or shapeless email — an added intent's entry is not reached",
    async (intent) => {
      const entry =
        intent === ADDED_INTENT
          ? await loadEeIntent({ step: "password", email: "never-reached" })
          : null;
      for (const email of ["", "not-an-email"]) {
        const result = await runAction({ intent, email });
        expect(statusOf(result)).toBe(400);
        expect(errorOf(result)).toBe("Enter a valid email address.");
        expect((result as { data?: { step?: string } }).data?.step).toBe("identify");
      }
      expect(entry?.calls ?? []).toEqual([]);
    },
  );

  it.each(["identify", ADDED_INTENT])(
    "gives a recovery action when %s refuses a cross-site Origin — an added intent's entry is not reached",
    async (intent) => {
      const entry =
        intent === ADDED_INTENT
          ? await loadEeIntent({ step: "password", email: "never-reached" })
          : null;
      const result = await runAction(
        { intent, email: `alice@${DOMAIN}` },
        { origin: "https://evil.example" },
      );
      expect(result).not.toBeInstanceOf(Response);
      expect(statusOf(result)).toBe(403);
      expect(errorOf(result)).toBe(
        "We couldn't process this request. Reload the page and try again.",
      );
      expect(entry?.calls ?? []).toEqual([]);
    },
  );

  it("hands an added intent's entry the request, the form, the trimmed validated address and the translator — four keys, once — and returns what the entry returned, untouched", async () => {
    await seedProvider();
    const answered = { step: "password" as const, email: "as-answered@corp.example" };
    const entry = await loadEeIntent(answered);
    const result = await runAction({ intent: ADDED_INTENT, email: `  admin@${DOMAIN}  ` });
    expect(result).toBe(answered);
    expect(entry.calls).toHaveLength(1);
    const handed = entry.calls[0];
    expect(Object.keys(handed ?? {}).sort()).toEqual(["email", "formData", "request", "t"]);
    expect(handed?.email).toBe(`admin@${DOMAIN}`);
    expect(handed?.request).toBeInstanceOf(Request);
    expect(handed?.formData.get("intent")).toBe(ADDED_INTENT);
    expect(handed?.t("auth:errors.emailInvalid")).toBe("Enter a valid email address.");
  });

  it("answers an added intent's refusal — a sentence on the identify step — as its 400", async () => {
    const entry = await loadEeIntent({ step: "identify", error: "test-ee: stay here." });
    const result = await runAction({ intent: ADDED_INTENT, email: `admin@${DOMAIN}` });
    expect(result).not.toBeInstanceOf(Response);
    expect(statusOf(result)).toBe(400);
    expect((result as { data?: unknown }).data).toEqual({
      step: "identify",
      error: "test-ee: stay here.",
    });
    expect(entry.calls).toHaveLength(1);
  });

  it("accepts the identify intent and an added intent behind Railway's TLS-terminating proxy", async () => {
    await seedProvider();
    const answered = { step: "password" as const, email: `admin@${DOMAIN}` };
    const entry = await loadEeIntent(answered);
    const proxyHeaders = {
      host: "web.internal:8080",
      origin: "https://market-dev.platform.example",
      "x-forwarded-host": "market-dev.platform.example",
      "x-forwarded-proto": "https",
    };
    const internalUrl = "http://web.internal:8080/org/signin";

    const identified = await runAction(
      { intent: "identify", email: "staff@other.example" },
      proxyHeaders,
      internalUrl,
    );
    expect(identified).toEqual({ step: "password", email: "staff@other.example" });

    const added = await runAction(
      { intent: ADDED_INTENT, email: `admin@${DOMAIN}` },
      proxyHeaders,
      internalUrl,
    );
    expect(added).toBe(answered);
    expect(entry.calls).toHaveLength(1);
  });
});

/** Invite + accept one staff account in the given organization. */
async function seedStaffAccountIn(
  organization: string,
  email: string,
  password: string,
  role: "admin" | "member" | "evaluator" = "member",
): Promise<void> {
  const inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
  const created = await createStaffInvitation(
    getDb(),
    { organizationId: organization },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Dana",
    password,
  });
  expect(accepted.ok).toBe(true);
}

async function staffSessionRowCount(email: string): Promise<number> {
  const rows = await t.db
    .select({ id: staffAuthSessions.id })
    .from(staffAuthSessions)
    .innerJoin(staffAuthUsers, eq(staffAuthUsers.id, staffAuthSessions.userId))
    .where(eq(staffAuthUsers.email, email));
  return rows.length;
}

describe("community: the password path stays open (enforcement is the EE organization policy)", () => {
  it("an empty password on the password step is the field's refusal; a lost address keeps the email-and-password message", async () => {
    const result = await runAction({ intent: "password", email: "staff@example.com" });
    expect(statusOf(result)).toBe(400);
    expect(errorOf(result)).toBe("Enter your password.");
    expect((result as { data?: { field?: string } }).data?.field).toBe("password");
    const lost = await runAction({ intent: "password", password: "whatever" });
    expect(statusOf(lost)).toBe(400);
    expect(errorOf(lost)).toBe("Enter your email address and password.");
    expect((lost as { data?: { field?: string } }).data?.field).toBeUndefined();
  });

  it("a direct password POST for an SSO-routed domain is password-verified (community registers no gate)", async () => {
    await seedProvider();
    const email = `dana@${DOMAIN}`;
    await seedStaffAccountIn(organizationId, email, "dana password 123");

    const signedIn = await runAction({
      intent: "password",
      email,
      password: "dana password 123",
    });
    expect(signedIn).toBeInstanceOf(Response);
    expect((signedIn as Response).headers.get("location")).not.toContain("accounts.google.com");

    const refused = await runAction({ intent: "password", email, password: "wrong password" });
    expect(refused).not.toBeInstanceOf(Response);
    expect(statusOf(refused)).toBeGreaterThanOrEqual(400);
  });
});

describe("EE: the staff session gate's 'no' blocks member non-SSO sign-in at session issuance", () => {
  const PASSWORD = "dana password 123";

  it("refuses a member's password sign-in with the generic sentence when no function stands at the text point, and writes no session row", async () => {
    const gate = await loadEeGate(organizationId);
    const email = `member-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    await seedStaffAccountIn(organizationId, email, PASSWORD);

    const refused = await runAction({ intent: "password", email, password: PASSWORD });
    expect(refused).not.toBeInstanceOf(Response);
    expect(statusOf(refused)).toBe(403);
    expect(errorOf(refused)).toBe("Log-in failed. Please try again later.");
    expect(await staffSessionRowCount(email)).toBe(0);
    expect(gate.calls).toEqual([{ organizationId }]);
  });

  it("says the module's own sentence for its code when a function stands at the text point `org-signin.refusal`, 403, and writes nothing", async () => {
    await loadEeGate(organizationId);
    const email = `member-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    await seedStaffAccountIn(organizationId, email, PASSWORD);
    const sentence = "test-ee: sign in through your organization's identity provider.";
    const text = vi.fn(({ code }: { code: string }) => (code === REFUSED_CODE ? sentence : null));
    fragments.texts = { [orgSigninRefusalTextPoint.id]: text };

    const refused = await runAction({ intent: "password", email, password: PASSWORD });
    expect(refused).not.toBeInstanceOf(Response);
    expect(statusOf(refused)).toBe(403);
    expect(errorOf(refused)).toBe(sentence);
    // The point was handed the relayed code and the request's translator, and nothing else.
    expect(text).toHaveBeenCalledTimes(1);
    expect(Object.keys(text.mock.calls[0]?.[0] ?? {}).sort()).toEqual(["code", "t"]);
    expect(await staffSessionRowCount(email)).toBe(0);
  });

  it("the core's own refusal (a wrong password) never reaches the text point, a function there or not", async () => {
    await loadEeGate();
    const email = `member-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    await seedStaffAccountIn(organizationId, email, PASSWORD);
    const text = vi.fn(() => "test-ee: a module must not reword the core");
    fragments.texts = { [orgSigninRefusalTextPoint.id]: text };

    const refused = await runAction({ intent: "password", email, password: "wrong password" });
    expect(refused).not.toBeInstanceOf(Response);
    expect(statusOf(refused)).toBeGreaterThanOrEqual(400);
    expect(errorOf(refused)).toBe("Incorrect email address or password.");
    expect(text).not.toHaveBeenCalled();
  });

  it("refuses a 2FA member's password+TOTP dance with zero session rows — both issuance points are the one choke", async () => {
    const email = `member-${randomUUID().slice(0, 8)}@other.example`;
    await seedStaffAccountIn(organizationId, email, PASSWORD);

    // Enroll TOTP while the gate allows (community default), the state an
    // organization has before its module starts saying "no".
    const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
      email,
      password: PASSWORD,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const withCookies = (headers: Headers) =>
      new Request("http://localhost/org/signin", {
        headers: {
          cookie: headers
            .getSetCookie()
            .map((line) => line.split(";")[0] ?? "")
            .join("; "),
        },
      });
    const enabled = await enableStaffTwoFactor(withCookies(signedIn.headers), {
      password: PASSWORD,
    });
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) return;
    const secret = new URL(enabled.totpUri).searchParams.get("secret") as string;
    const activated = await verifyStaffTwoFactorSetup(withCookies(signedIn.headers), {
      code: generateSync({ secret }),
    });
    expect(activated.ok).toBe(true);

    // Mint a PENDING two-factor challenge while the gate still allows —
    // the credential handler's interim session is deleted by the 2FA hook
    // and the signed two_factor cookie is handed back.
    await t.db.delete(staffAuthSessions);
    const pending = await runAction({ intent: "password", email, password: PASSWORD });
    expect(pending).not.toBeInstanceOf(Response);
    expect((pending as { data?: { step?: string } }).data?.step).toBe("totp");
    const pendingInit = (pending as { init?: { headers?: Headers } }).init;
    const twoFactorCookie = (pendingInit?.headers?.getSetCookie() ?? [])
      .map((line) => line.split(";")[0] ?? "")
      .join("; ");
    expect(twoFactorCookie).not.toBe("");
    await t.db.delete(staffAuthSessions);

    await loadEeGate(organizationId);

    // Completing a pre-flip TOTP challenge is refused AT the continuation's
    // own issuance point — the pending cookie is not a side door.
    const completed = await runAction(
      { intent: "totp", code: generateSync({ secret }) },
      { cookie: twoFactorCookie },
    );
    expect(completed).not.toBeInstanceOf(Response);
    expect(statusOf(completed)).toBe(403);
    expect(await staffSessionRowCount(email)).toBe(0);

    // And a fresh post-flip password attempt is refused even earlier: the
    // credential handler's interim issuance (deleted-on-2FA in community)
    // is issuance too, so the 2FA member never reaches the TOTP step.
    const refused = await runAction({ intent: "password", email, password: PASSWORD });
    expect(refused).not.toBeInstanceOf(Response);
    expect(statusOf(refused)).toBe(403);
    expect(await staffSessionRowCount(email)).toBe(0);
  });

  it("lets an admin sign in with a password (the escape hatch — the gate is never asked), 2FA gate still in force", async () => {
    const gate = await loadEeGate(organizationId);
    const email = `admin-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    await seedStaffAccountIn(organizationId, email, PASSWORD, "admin");

    const signedIn = await runAction({ intent: "password", email, password: PASSWORD });
    expect(signedIn).toBeInstanceOf(Response);
    expect(await staffSessionRowCount(email)).toBe(1);
    expect(gate.calls).toEqual([]);

    // The hatch is "can get in", never "skips 2FA": enrolling TOTP under a
    // refusing gate works for the admin, and the next password sign-in
    // stops at the TOTP step instead of a session.
    const fresh = await signInStaff(new Request("http://localhost/org/signin"), {
      email,
      password: PASSWORD,
    });
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) return;
    const cookieRequest = new Request("http://localhost/org/signin", {
      headers: {
        cookie: fresh.headers
          .getSetCookie()
          .map((line) => line.split(";")[0] ?? "")
          .join("; "),
      },
    });
    const enabled = await enableStaffTwoFactor(cookieRequest, { password: PASSWORD });
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) return;
    const secret = new URL(enabled.totpUri).searchParams.get("secret") as string;
    const activated = await verifyStaffTwoFactorSetup(cookieRequest, {
      code: generateSync({ secret }),
    });
    expect(activated.ok).toBe(true);

    const pending = await runAction({ intent: "password", email, password: PASSWORD });
    expect(pending).not.toBeInstanceOf(Response);
    expect((pending as { data?: { step?: string } }).data?.step).toBe("totp");
  });

  it("leaves another organization's member sign-in untouched — the question names the member's own organization", async () => {
    const gate = await loadEeGate(organizationId);
    const otherOrganizationId = first(
      await t.db
        .insert(organizations)
        .values({ name: "Another Company", requireStaffTwoFactor: false })
        .returning(),
    ).id;
    const email = `member-${randomUUID().slice(0, 8)}@elsewhere.example`;
    await seedStaffAccountIn(otherOrganizationId, email, PASSWORD);

    const signedIn = await runAction({ intent: "password", email, password: PASSWORD });
    expect(signedIn).toBeInstanceOf(Response);
    expect(await staffSessionRowCount(email)).toBe(1);
    expect(gate.calls).toEqual([{ organizationId: otherOrganizationId }]);
  });

  it("holds the identify step when the routed IdP cannot start and the gate refuses: the module's sentence for its code from `org-signin.sso-start-refusal`, or the generic single sign-on failure sentence without a function there", async () => {
    // A registered provider whose stored config no longer parses — the
    // dead-certificate / broken-metadata lockout shape, deterministic and
    // network-free (the plugin refuses before any endpoint is built).
    await t.db.insert(staffAuthSsoProviders).values({
      organizationId,
      providerId: `google-${randomUUID().slice(0, 8)}`,
      issuer: "https://accounts.google.com",
      domain: DOMAIN,
      oidcConfig: "{broken",
    });
    const refusing = await loadEeGate(organizationId);

    // No function at the text point: the generic sentence, 400, identify.
    const generic = await runAction({ intent: "identify", email: `alice@${DOMAIN}` });
    expect(generic).not.toBeInstanceOf(Response);
    expect(statusOf(generic)).toBe(400);
    expect((generic as { data?: { step?: string } }).data?.step).toBe("identify");
    expect(errorOf(generic)).toBe("Single sign-on failed. Please try again.");
    // The same one question the issuance choke asks, with the organization alone.
    expect(refusing.calls).toEqual([{ organizationId }]);

    // A function there: its sentence for the gate's code, handed the code
    // verbatim and the request's translator, and nothing else, once.
    const sentence = "test-ee: single sign-on is required here and could not be started.";
    const text = vi.fn(({ code }: { code: string }) => (code === REFUSED_CODE ? sentence : null));
    fragments.texts = { [orgSigninSsoStartRefusalTextPoint.id]: text };
    const held = await runAction({ intent: "identify", email: `alice@${DOMAIN}` });
    expect(held).not.toBeInstanceOf(Response);
    expect(statusOf(held)).toBe(400);
    expect((held as { data?: { step?: string } }).data?.step).toBe("identify");
    expect(errorOf(held)).toBe(sentence);
    expect(text).toHaveBeenCalledTimes(1);
    expect(Object.keys(text.mock.calls[0]?.[0] ?? {}).sort()).toEqual(["code", "t"]);
    expect(text.mock.calls[0]?.[0].code).toBe(REFUSED_CODE);
    // The issuance refusal's point is a different sentence and is not asked here.
    expect(refusing.calls).toEqual([{ organizationId }, { organizationId }]);

    // Same broken start with a gate that ALLOWS: the silent password
    // fallback stands (no oracle beyond the routing itself), and the text
    // point is not asked.
    text.mockClear();
    const allowing = await loadEeGate();
    const fallback = await runAction({ intent: "identify", email: `alice@${DOMAIN}` });
    expect(fallback).toEqual({ step: "password", email: `alice@${DOMAIN}` });
    expect(allowing.calls).toEqual([{ organizationId }]);
    expect(text).not.toHaveBeenCalled();

    // And COMMUNITY: the slot-unregistered leg keeps the same silent
    // fallback without a read.
    await restoreCommunityEdition();
    const community = await runAction({ intent: "identify", email: `alice@${DOMAIN}` });
    expect(community).toEqual({ step: "password", email: `alice@${DOMAIN}` });
    expect(text).not.toHaveBeenCalled();
  });

  it("an intent no entry names — `identify-password` in community, and under a module that registers no entry — is unknown and falls through to the password arm's input validation", async () => {
    await seedProvider();
    for (const load of [restoreCommunityEdition, () => loadEeGate()]) {
      await load();
      const unknown = await runAction({ intent: "identify-password", email: `admin@${DOMAIN}` });
      expect(unknown).not.toBeInstanceOf(Response);
      expect(statusOf(unknown)).toBe(400);
      expect((unknown as { data?: { step?: string } }).data?.step).toBe("password");
      // The password arm's own validation: the empty password is the field's refusal.
      expect(errorOf(unknown)).toBe("Enter your password.");
    }
  });

  it("a refused organization's member's in-session password change fails closed: rotation refused, signed out everywhere", async () => {
    const email = `member-${randomUUID().slice(0, 8)}@other.example`;
    await seedStaffAccountIn(organizationId, email, PASSWORD);
    const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
      email,
      password: PASSWORD,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const cookie = signedIn.headers
      .getSetCookie()
      .map((line) => line.split(";")[0] ?? "")
      .join("; ");

    await loadEeGate(organizationId);
    const sentence = "test-ee: sign in through your organization's identity provider.";
    fragments.texts = {
      [orgSigninRefusalTextPoint.id]: ({ code }: { code: string }) =>
        code === REFUSED_CODE ? sentence : null,
    };

    // better-auth's changePassword revokes every session and re-issues one
    // through the same choke — the re-issuance is what gets refused (the
    // ADR-0098 fail-closed edge; the mail reset path stays the recovery),
    // and the relayed code reaches the same text point from this arm.
    const changed = await changeStaffPassword(
      new Request("http://localhost/org/security", { headers: { cookie } }),
      {
        currentPassword: PASSWORD,
        newPassword: "rotated password 456",
        confirmPassword: "rotated password 456",
      },
    );
    expect(changed.ok).toBe(false);
    if (changed.ok) return;
    expect(changed.status).toBe(403);
    expect(changed.error).toBe(sentence);
    expect(await staffSessionRowCount(email)).toBe(0);
  });

  it("never revokes a member's EXISTING password session when the gate starts refusing (deliberate posture — the 12h absolute cap bounds it)", async () => {
    const email = `member-${randomUUID().slice(0, 8)}@other.example`;
    await seedStaffAccountIn(organizationId, email, PASSWORD);
    const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
      email,
      password: PASSWORD,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const cookie = signedIn.headers
      .getSetCookie()
      .map((line) => line.split(";")[0] ?? "")
      .join("; ");

    await loadEeGate(organizationId);

    const session = await getStaffSession(
      new Request("http://localhost/org", { headers: { cookie } }),
    );
    expect(session).not.toBeNull();
    expect(session?.organizationId).toBe(organizationId);
  });
});

describe("loader: no edition flag — the recovery affordances are the module's fragments, not the loader's", () => {
  async function runSignedOutLoader(
    url = "http://localhost/org/signin",
  ): Promise<Record<string, unknown>> {
    const request = new Request(url);
    const context = new RouterContextProvider();
    let result: unknown;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      result = await loader({ request, context, params: {} } as unknown as Parameters<
        typeof loader
      >[0]);
      return new Response(null);
    });
    return result as Record<string, unknown>;
  }

  it("names the refusal that an invitation resolves, and every other refused single sign-on as one failure", async () => {
    const ssoErrorAt = async (query: string) =>
      (await runSignedOutLoader(`http://localhost/org/signin${query}`)).ssoError;
    expect(await ssoErrorAt("")).toBe(false);
    expect(await ssoErrorAt("?error=SSO_INVITATION_REQUIRED")).toBe(false);
    expect(await ssoErrorAt("?sso_error=1")).toBe("failed");
    expect(await ssoErrorAt("?sso_error=1&error=SSO_SIGNIN_REFUSED")).toBe("failed");
    expect(await ssoErrorAt("?sso_error=1&error=SSO_INVITATION_REQUIRED")).toBe(
      "invitationRequired",
    );
  });

  it("answers the same three keys in community and with the gate registered", async () => {
    const community = await runSignedOutLoader();
    expect(Object.keys(community).sort()).toEqual(["metaTitle", "selfSignupEnabled", "ssoError"]);
    await loadEeGate();
    expect(Object.keys(await runSignedOutLoader()).sort()).toEqual(Object.keys(community).sort());
  });
});

describe("returnTo — restoration and refusals", () => {
  const PASSWORD = "dana password 123";

  async function seedStaffAccount(email: string): Promise<void> {
    const inviterId = first(
      await t.db
        .insert(persons)
        .values({
          name: "Inviter",
          email: `inviter-${randomUUID()}@example.com`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
        })
        .returning(),
    ).id;
    const created = await createStaffInvitation(
      getDb(),
      { organizationId },
      { email, role: "member", invitedByPersonId: inviterId },
    );
    const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
      token: created.token,
      name: "Dana",
      password: PASSWORD,
    });
    expect(accepted.ok).toBe(true);
  }

  it("password sign-in lands on a validated staff returnTo, query intact", async () => {
    const email = `dana-${randomUUID().slice(0, 8)}@other.example`;
    await seedStaffAccount(email);
    const result = await runAction({
      intent: "password",
      email,
      password: PASSWORD,
      returnTo: "/org/decisions?page=2",
    });
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).headers.get("location")).toBe("/org/decisions?page=2");
  });

  it("an external returnTo falls back to the default destination", async () => {
    const email = `dana-${randomUUID().slice(0, 8)}@other.example`;
    await seedStaffAccount(email);
    const result = await runAction({
      intent: "password",
      email,
      password: PASSWORD,
      returnTo: "https://evil.example/decisions",
    });
    expect(result).toBeInstanceOf(Response);
    // The bare-home default; the onboarding gate owns any further routing.
    expect((result as Response).headers.get("location")).toBe("/org");
  });

  it("the TOTP step carries returnTo through to the verified session's landing", async () => {
    const email = `dana-${randomUUID().slice(0, 8)}@other.example`;
    await seedStaffAccount(email);

    // Enroll TOTP with a signed-in session, then run the two-step dance.
    const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
      email,
      password: PASSWORD,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const withCookies = (headers: Headers) =>
      new Request("http://localhost/org/signin", {
        headers: {
          cookie: headers
            .getSetCookie()
            .map((line) => line.split(";")[0] ?? "")
            .join("; "),
        },
      });
    const enabled = await enableStaffTwoFactor(withCookies(signedIn.headers), {
      password: PASSWORD,
    });
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) return;
    const secret = new URL(enabled.totpUri).searchParams.get("secret") as string;
    const activated = await verifyStaffTwoFactorSetup(withCookies(signedIn.headers), {
      code: generateSync({ secret }),
    });
    expect(activated.ok).toBe(true);

    const pending = await runAction({
      intent: "password",
      email,
      password: PASSWORD,
      returnTo: "/pools?tab=1",
    });
    expect(pending).not.toBeInstanceOf(Response);
    const pendingInit = (pending as { init?: { headers?: Headers } }).init;
    const twoFactorCookie = (pendingInit?.headers?.getSetCookie() ?? [])
      .map((line) => line.split(";")[0] ?? "")
      .join("; ");
    expect(twoFactorCookie).not.toBe("");

    const completed = await runAction(
      {
        intent: "totp",
        code: generateSync({ secret }),
        returnTo: "/pools?tab=1",
      },
      { cookie: twoFactorCookie },
    );
    expect(completed).toBeInstanceOf(Response);
    expect((completed as Response).headers.get("location")).toBe("/pools?tab=1");
  });

  it("the signed-in loader (the passkey arm's landing) honors a validated returnTo", async () => {
    const email = `dana-${randomUUID().slice(0, 8)}@other.example`;
    await seedStaffAccount(email);
    const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
      email,
      password: PASSWORD,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const cookie = signedIn.headers
      .getSetCookie()
      .map((line) => line.split(";")[0] ?? "")
      .join("; ");

    async function runLoader(url: string): Promise<unknown> {
      const request = new Request(url, { headers: { "accept-language": "en", cookie } });
      const context = new RouterContextProvider();
      let result: unknown;
      await i18nextMiddleware({ request, context, params: {} } as never, async () => {
        try {
          result = await loader({ request, context, params: {} } as unknown as Parameters<
            typeof loader
          >[0]);
        } catch (thrown) {
          result = thrown;
        }
        return new Response(null);
      });
      return result;
    }

    const restored = await runLoader("http://localhost/org/signin?returnTo=%2Fpools%3Ftab%3D1");
    expect(restored).toBeInstanceOf(Response);
    expect((restored as Response).headers.get("location")).toBe("/pools?tab=1");

    const refused = await runLoader("http://localhost/org/signin?returnTo=%2Fprofile");
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).headers.get("location")).toBe("/org");
  });

  it("the SSO start stores a validated returnTo as the state's callbackURL", async () => {
    await seedProvider();
    const result = await runAction({
      intent: "identify",
      email: `alice@${DOMAIN}`,
      returnTo: "/org/decisions?page=2",
    });
    expect(result).toBeInstanceOf(Response);
    const rows = await t.db.select().from(staffAuthVerifications);
    const packed = rows.map((row) => row.value).join(" ");
    expect(packed).toContain("/org/decisions");
  });

  it("the SSO start drops a cross-realm returnTo to the default callbackURL", async () => {
    await seedProvider();
    const result = await runAction({
      intent: "identify",
      email: `alice@${DOMAIN}`,
      returnTo: "/profile",
    });
    expect(result).toBeInstanceOf(Response);
    const rows = await t.db.select().from(staffAuthVerifications);
    const packed = rows.map((row) => row.value).join(" ");
    expect(packed).not.toContain("/profile");
  });
});
