import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  getOrganization,
  organizations,
  persons,
  setStaffTwoFactorRequirement,
  staffAuthSsoProviders,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type BeforeWriteHook,
  type EditionRegistry,
  editionMetadataSlot,
  type OrgAuthIntentArgs,
  type OrgAuthIntentResult,
  orgAuthBeforeProviderDeleteSlot,
  orgAuthIntentSlot,
  orgAuthPoliciesPoint,
  orgAuthProvisioningPoint,
  orgAuthRefusalTextPoint,
  type RouteIntent,
  type StaffSsoProviderDeleteInput,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneBeforeWriteHook,
  oneRouteIntent,
  resetEditionState,
} from "@matchwire/edition/testing";
import type { OrgMemberRole } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { restoreCommunityEdition } from "../testing/paused-organizations";
import { action, loader } from "./org-auth";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * The /org/auth admin surface with a real database (ADR-0056): the
 * organization 2FA policy round-trips at its new home, admins
 * register/list/delete organization IdPs, the client secret never appears in any
 * read, refusals are typed 400s without writes, and every non-admin role is
 * a 403 on both the loader and the action. A module's own cards reach
 * the tab through four seams, each pinned here at the slot boundary with
 * a fake: the intents it adds to the action (`orgAuthIntentSlot`), the
 * check it runs before an IdP's deletion (`orgAuthBeforeProviderDeleteSlot`,
 * with its sentence at the text point `org-auth.refusal`), and the data each
 * card loads (the points `org-auth.policies` and `org-auth.provisioning`).
 * Community has none of them: no point's key in the loader's data, an
 * unknown action for a module's intent, and an unguarded deletion.
 */

/**
 * The server-side function tables of a build with a fragment at each point,
 * swapped per test: `loads` for the point that loads, `texts` for the text
 * point. Empty, as a community build's, unless a test fills them.
 */
const fragments = vi.hoisted(() => ({
  loads: {} as Record<string, unknown>,
  texts: {} as Record<string, unknown>,
}));
vi.mock("../edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return fragments.loads;
  },
  get editionWebFragmentTexts() {
    return fragments.texts;
  },
}));

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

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
  // Decided COMMUNITY edition per test (the boot default); the policy
  // suite loads its inline EE module explicitly.
  await restoreCommunityEdition();
  fragments.loads = {};
  fragments.texts = {};
});

type AuthIntent = RouteIntent<OrgAuthIntentArgs, OrgAuthIntentResult>;
type DeleteHook = BeforeWriteHook<StaffSsoProviderDeleteInput>;

/** An EE edition with one intent bundle and one deletion hook — either may be empty. */
async function loadEeSeams(seams: {
  readonly intents?: readonly AuthIntent[];
  readonly hooks?: readonly DeleteHook[];
}): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    if (seams.intents !== undefined) registry.register(orgAuthIntentSlot, seams.intents);
    if (seams.hooks !== undefined) registry.register(orgAuthBeforeProviderDeleteSlot, seams.hooks);
  });
}

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member; returns their cookie. */
async function staffSession(
  role: OrgMemberRole = "member",
): Promise<{ cookie: string; email: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return { cookie: cookieOf(signedIn.headers), email };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie?: string): Promise<LoaderData> {
  const request = new Request("http://localhost/org/auth", {
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

async function runAction(cookie: string | undefined, fields: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/org/auth", {
    method: "POST",
    body: form,
    headers: cookie === undefined ? {} : { cookie },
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

/** Loader/action results are `data(...)`-wrapped on refusals and plain
 * objects on the happy path — unwrap either. */
const dataOf = <T>(result: unknown): T => {
  const wrapped = result as { data?: T };
  return (wrapped.data ?? result) as T;
};

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

const GOOGLE_FIELDS = {
  intent: "register",
  type: "google",
  domain: "corp.example",
  clientId: "google-client",
  clientSecret: "google-secret",
};

describe("the organization 2FA policy at its new home", () => {
  it("loader carries the flag and the toggle lands on this tab", async () => {
    const admin = await staffSession("admin");
    const before = dataOf<{ twoFactor: { required: boolean; viewerUnregistered: boolean } | null }>(
      await runLoader(admin.cookie),
    );
    // The viewer has no TOTP and no IdP session: the requirement would hold them (D-258).
    expect(before.twoFactor).toEqual({ required: false, viewerUnregistered: true });

    const enabled = await runAction(admin.cookie, { intent: "set-2fa-policy", required: "on" });
    // The answer names where the submitter is now held, so the page moves
    // itself as a marked landing: the gate's own string for a GET of /org/auth.
    expect(enabled).toEqual({
      ok: true,
      intent: "set-2fa-policy",
      sentTo: "/org/onboarding?returnTo=%2Forg%2Fauth",
    });
    expect((await getOrganization(getDb(), { organizationId })).requireStaffTwoFactor).toBe(true);

    // The freshly-enabled requirement holds the TOTP-less submitter too:
    // the next read bounces to onboarding (the realm-gates e2e walks the
    // in-product waive; here the choke point resets the flag directly).
    const held = await thrownBy(() => runLoader(admin.cookie));
    expect(held).toBeInstanceOf(Response);
    expect((held as Response).headers.get("location")).toContain("/org/onboarding");
    await setStaffTwoFactorRequirement(getDb(), { organizationId }, { required: false });
    const after = dataOf<{ twoFactor: { required: boolean; viewerUnregistered: boolean } | null }>(
      await runLoader(admin.cookie),
    );
    expect(after.twoFactor).toEqual({ required: false, viewerUnregistered: true });

    // Switching OFF holds nobody: no destination in the answer.
    const disabled = await runAction(admin.cookie, { intent: "set-2fa-policy", required: "" });
    expect(disabled).toEqual({ ok: true, intent: "set-2fa-policy" });
  });

  it("a submitter with TOTP of their own is not sent anywhere, and the loader says so", async () => {
    const admin = await staffSession("admin");
    await getDb()
      .update(staffAuthUsers)
      .set({ twoFactorEnabled: true })
      .where(eq(staffAuthUsers.email, admin.email));
    const before = dataOf<{ twoFactor: { required: boolean; viewerUnregistered: boolean } | null }>(
      await runLoader(admin.cookie),
    );
    expect(before.twoFactor).toEqual({ required: false, viewerUnregistered: false });
    const enabled = await runAction(admin.cookie, { intent: "set-2fa-policy", required: "on" });
    expect(enabled).toEqual({ ok: true, intent: "set-2fa-policy" });
    // The registered admin still reads the tab under the requirement.
    const held = dataOf<{ twoFactor: { required: boolean; viewerUnregistered: boolean } | null }>(
      await runLoader(admin.cookie),
    );
    expect(held.twoFactor).toEqual({ required: true, viewerUnregistered: false });
    await setStaffTwoFactorRequirement(getDb(), { organizationId }, { required: false });
  });
});

describe("admin registration → list → delete", () => {
  it("registers a Google IdP organization-anchored and lists it without the secret", async () => {
    const admin = await staffSession("admin");
    const result = await runAction(admin.cookie, GOOGLE_FIELDS);
    expect(result).toMatchObject({
      ok: true,
      intent: "register",
      registeredDomain: "corp.example",
    });
    const acsOrCallbackUrl = (result as { acsOrCallbackUrl: string }).acsOrCallbackUrl;
    expect(acsOrCallbackUrl).toMatch(
      /^http:\/\/localhost\/api\/org-auth\/sso\/callback\/google-[0-9a-f]{8}$/,
    );

    const row = first(await t.db.select().from(staffAuthSsoProviders));
    const adminUser = first(
      await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.email, admin.email)),
    );
    expect(row.userId).toBe(adminUser.id);

    const listed = await runLoader(admin.cookie);
    const body = dataOf<{ forbidden: null; providers: unknown[] }>(listed);
    expect(body.providers).toHaveLength(1);
    expect(body.providers[0]).toMatchObject({
      type: "google",
      domain: "corp.example",
      clientId: "google-client",
      acsOrCallbackUrl,
    });
    // The client secret never leaves the server on ANY read.
    expect(JSON.stringify(body)).not.toContain("google-secret");
  });

  it("deletes a registered IdP; an unknown id refuses without effect", async () => {
    const admin = await staffSession("admin");
    await runAction(admin.cookie, GOOGLE_FIELDS);
    const row = first(await t.db.select().from(staffAuthSsoProviders));

    const missing = await runAction(admin.cookie, { intent: "delete", id: randomUUID() });
    expect(statusOf(missing)).toBe(400);
    expect((await t.db.select().from(staffAuthSsoProviders)).length).toBe(1);

    const deleted = await runAction(admin.cookie, { intent: "delete", id: row.id });
    expect(deleted).toMatchObject({ ok: true, intent: "delete" });
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(0);
  });

  it("refuses a duplicate domain, without writes", async () => {
    const admin = await staffSession("admin");
    await runAction(admin.cookie, GOOGLE_FIELDS);
    const duplicate = await runAction(admin.cookie, {
      ...GOOGLE_FIELDS,
      clientId: "second-client",
      clientSecret: "second-secret",
    });
    expect(statusOf(duplicate)).toBe(400);
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(1);
  });

  it("refuses an EMPTY field as a 400 that names the field (D-227): the first empty one in form order per type, no row written; a malformed value stays a field-less 400", async () => {
    const admin = await staffSession("admin");
    // This harness answers in the request's default locale; the sentence is
    // the catalog's, the field is the contract under test.
    const refused = async (fields: Record<string, string>, field: string) => {
      const result = await runAction(admin.cookie, fields);
      expect(statusOf(result)).toBe(400);
      expect(dataOf(result)).toEqual({ error: expect.any(String), field });
    };
    await refused({ ...GOOGLE_FIELDS, domain: "  " }, "domain");
    await refused({ ...GOOGLE_FIELDS, clientId: "" }, "clientId");
    await refused({ ...GOOGLE_FIELDS, clientSecret: "" }, "clientSecret");
    // Domain first, then the tenant: form order, one field per answer.
    await refused({ ...GOOGLE_FIELDS, type: "entra", domain: "", entraTenantId: "" }, "domain");
    await refused({ ...GOOGLE_FIELDS, type: "entra", entraTenantId: " " }, "entraTenantId");
    await refused({ intent: "register", type: "saml", domain: "corp.example" }, "metadataXml");
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(0);

    const malformed = await runAction(admin.cookie, { ...GOOGLE_FIELDS, domain: "not a domain" });
    expect(statusOf(malformed)).toBe(400);
    expect(dataOf(malformed)).not.toHaveProperty("field");
    const badTenant = await runAction(admin.cookie, {
      ...GOOGLE_FIELDS,
      type: "entra",
      entraTenantId: "contoso.onmicrosoft.com",
    });
    expect(statusOf(badTenant)).toBe(400);
    expect(dataOf(badTenant)).not.toHaveProperty("field");
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(0);
  });
});

// Structurally valid metadata for the SAML arm — the certificate is a
// base64 placeholder (registration validates structure; cryptographic
// validity proves out at the first sign-in, the OIDC-secret posture).
const SAML_TEST_CERT = Buffer.from("org-sso-route-test-certificate").toString("base64");
const SAML_TEST_METADATA = `<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example/metadata">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
        <ds:X509Data><ds:X509Certificate>${SAML_TEST_CERT}</ds:X509Certificate></ds:X509Data>
      </ds:KeyInfo>
    </md:KeyDescriptor>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example/sso/redirect"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;

const SAML_FIELDS = {
  intent: "register",
  type: "saml",
  domain: "saml-corp.example",
  metadataXml: SAML_TEST_METADATA,
};

describe("admin SAML registration → list → delete", () => {
  it("registers a SAML IdP from pasted metadata and lists its IdP-side URLs", async () => {
    const admin = await staffSession("admin");
    const result = await runAction(admin.cookie, SAML_FIELDS);
    expect(result).toMatchObject({
      ok: true,
      intent: "register",
      registeredType: "saml",
      registeredDomain: "saml-corp.example",
    });
    const { spMetadataUrl, acsOrCallbackUrl } = result as {
      spMetadataUrl: string;
      acsOrCallbackUrl: string;
    };
    expect(spMetadataUrl).toMatch(
      /^http:\/\/localhost\/api\/org-auth\/sso\/saml2\/sp\/metadata\?providerId=saml-[0-9a-f]{8}$/,
    );
    // The IdP-side paste value for a SAML row is the ACS URL — never the
    // OIDC redirect URI.
    expect(acsOrCallbackUrl).toMatch(
      /^http:\/\/localhost\/api\/org-auth\/sso\/saml2\/sp\/acs\/saml-[0-9a-f]{8}$/,
    );

    const row = first(await t.db.select().from(staffAuthSsoProviders));
    expect(row.organizationId).toBe(organizationId);
    expect(row.issuer).toBe("https://idp.example/metadata");
    expect(row.oidcConfig).toBeNull();
    expect(row.samlConfig).not.toBeNull();

    const listed = await runLoader(admin.cookie);
    const body = dataOf<{ forbidden: null; providers: unknown[] }>(listed);
    expect(body.providers).toHaveLength(1);
    expect(body.providers[0]).toMatchObject({
      type: "saml",
      domain: "saml-corp.example",
      issuer: "https://idp.example/metadata",
      spMetadataUrl,
      acsOrCallbackUrl,
    });

    const deleted = await runAction(admin.cookie, { intent: "delete", id: row.id });
    expect(deleted).toMatchObject({ ok: true, intent: "delete" });
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(0);
  });

  it("lists the IdP-side URL per protocol — ACS for the SAML row, redirect URI for OIDC", async () => {
    const admin = await staffSession("admin");
    await runAction(admin.cookie, GOOGLE_FIELDS);
    await runAction(admin.cookie, SAML_FIELDS);

    const listed = await runLoader(admin.cookie);
    const body = dataOf<{ providers: { type: string; acsOrCallbackUrl: string }[] }>(listed);
    const byType = new Map(body.providers.map((entry) => [entry.type, entry.acsOrCallbackUrl]));
    expect(byType.get("google")).toMatch(/\/sso\/callback\/google-[0-9a-f]{8}$/);
    expect(byType.get("saml")).toMatch(/\/sso\/saml2\/sp\/acs\/saml-[0-9a-f]{8}$/);
  });

  it("refuses broken metadata and a missing certificate as typed 400s, without writes", async () => {
    const admin = await staffSession("admin");
    const broken = await runAction(admin.cookie, { ...SAML_FIELDS, metadataXml: "not xml" });
    expect(statusOf(broken)).toBe(400);
    const certless = await runAction(admin.cookie, {
      ...SAML_FIELDS,
      metadataXml: SAML_TEST_METADATA.replace(/<md:KeyDescriptor[\s\S]*?KeyDescriptor>/, ""),
    });
    expect(statusOf(certless)).toBe(400);
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(0);
  });
});

describe("a module's policies on the tab: the intent bundle, the deletion hook and the card's load", () => {
  /** The fake hook's own word — a neutral spelling: the core never knows the real one. */
  const REFUSED_CODE = "test_ee_refused";

  async function registeredProviderId(cookie: string): Promise<string> {
    await runAction(cookie, GOOGLE_FIELDS);
    return first(await t.db.select().from(staffAuthSsoProviders)).id;
  }

  it("community: the loader's data has no policies key, a module's intent is an unknown action, and a deletion is not guarded", async () => {
    const admin = await staffSession("admin");
    const listed = await runLoader(admin.cookie);
    expect(Object.hasOwn(dataOf<object>(listed), orgAuthPoliciesPoint.id)).toBe(false);

    const refused = await runAction(admin.cookie, { intent: "set-sso-policy", required: "on" });
    expect(statusOf(refused)).toBe(400);
    const unknown = await runAction(admin.cookie, { intent: "test-ee-intent" });
    expect(statusOf(unknown)).toBe(400);

    const sole = await registeredProviderId(admin.cookie);
    const deleted = await runAction(admin.cookie, { intent: "delete", id: sole });
    expect(deleted).toMatchObject({ ok: true, intent: "delete" });
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(0);
  });

  it("a registered intent answers its own completion as the action's answer, handed the request, the form, the organization and the translator", async () => {
    const entry = oneRouteIntent<OrgAuthIntentArgs, OrgAuthIntentResult>({
      ok: true,
      intent: "test-ee-intent",
    });
    await loadEeSeams({ intents: [entry] });
    const admin = await staffSession("admin");

    const completed = await runAction(admin.cookie, { intent: "test-ee-intent", extra: "x" });
    expect(completed).toEqual({ ok: true, intent: "test-ee-intent" });
    expect(statusOf(completed)).toBeUndefined();
    expect(entry.calls).toHaveLength(1);
    const [args] = entry.calls;
    expect(Object.keys(args ?? {}).sort()).toEqual(["formData", "organizationId", "request", "t"]);
    expect(args?.organizationId).toBe(organizationId);
    expect(args?.request).toBeInstanceOf(Request);
    expect(args?.formData.get("extra")).toBe("x");
    // The request's translator: this request carries no language, so the default's words.
    expect(args?.t("org:errors.unknownAction")).toBe("Unknown action.");

    // The tab's own intents are still its own.
    const own = await runAction(admin.cookie, { intent: "set-2fa-policy", required: "on" });
    expect(own).toMatchObject({ ok: true, intent: "set-2fa-policy" });
    expect(entry.calls).toHaveLength(1);
  });

  it("a registered intent's refusal is the tab's typed 400 with the entry's sentence", async () => {
    const entry = oneRouteIntent<OrgAuthIntentArgs, OrgAuthIntentResult>({
      error: "test ee refused",
    });
    await loadEeSeams({ intents: [entry] });
    const admin = await staffSession("admin");
    const refused = await runAction(admin.cookie, { intent: "test-ee-intent" });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf<{ error: string }>(refused)).toEqual({ error: "test ee refused" });
  });

  it("a bundle that takes one of the tab's own names rejects every post, the tab's own included", async () => {
    const shadowed: AuthIntent = {
      intent: "delete",
      handle: async () => ({ ok: true, intent: "delete" }),
    };
    await loadEeSeams({ intents: [shadowed] });
    const admin = await staffSession("admin");
    const thrown = await thrownBy(() =>
      runAction(admin.cookie, { intent: "set-2fa-policy", required: "on" }),
    );
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(
      /registers "delete", which the route already handles/,
    );
    expect((await getOrganization(getDb(), { organizationId })).requireStaffTwoFactor).toBe(false);
  });

  it("a hook's refusal is a typed 400 with the sentence the text point has for its code, and the row stays", async () => {
    const hook = oneBeforeWriteHook<StaffSsoProviderDeleteInput>({ ok: false, code: REFUSED_CODE });
    await loadEeSeams({ hooks: [hook] });
    fragments.texts = {
      [orgAuthRefusalTextPoint.id]: ({
        code,
        t: translate,
      }: {
        code: string;
        t: (key: string) => string;
      }) =>
        code === REFUSED_CODE ? `${translate("org:sso.deleteStart")}: refused by the module` : null,
    };
    const admin = await staffSession("admin");
    const sole = await registeredProviderId(admin.cookie);

    const refused = await runAction(admin.cookie, { intent: "delete", id: sole });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf<{ error: string }>(refused)).toEqual({
      error: "Delete: refused by the module",
    });
    expect(hook.calls).toEqual([{ organizationId, id: sole }]);
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(1);
  });

  it("a hook's refusal with no sentence at the text point rejects the action, and the row stays", async () => {
    const hook = oneBeforeWriteHook<StaffSsoProviderDeleteInput>({ ok: false, code: REFUSED_CODE });
    await loadEeSeams({ hooks: [hook] });
    const admin = await staffSession("admin");
    const sole = await registeredProviderId(admin.cookie);

    const thrown = await thrownBy(() => runAction(admin.cookie, { intent: "delete", id: sole }));
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain(`"${orgAuthRefusalTextPoint.id}"`);
    expect((thrown as Error).message).toContain(`"${REFUSED_CODE}"`);
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(1);

    // A fragment whose function answers null for the code is the same fault.
    fragments.texts = { [orgAuthRefusalTextPoint.id]: () => null };
    const again = await thrownBy(() => runAction(admin.cookie, { intent: "delete", id: sole }));
    expect(again).toBeInstanceOf(Error);
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(1);
  });

  it("a hook that allows lets the deletion through; a hook that throws rejects the action and the row stays", async () => {
    const allowing = oneBeforeWriteHook<StaffSsoProviderDeleteInput>();
    await loadEeSeams({ hooks: [allowing] });
    const admin = await staffSession("admin");
    const sole = await registeredProviderId(admin.cookie);
    const deleted = await runAction(admin.cookie, { intent: "delete", id: sole });
    expect(deleted).toMatchObject({ ok: true, intent: "delete" });
    expect(allowing.calls).toEqual([{ organizationId, id: sole }]);
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(0);

    const throwing: DeleteHook = {
      id: "test-ee-throwing",
      check: async () => {
        throw new Error("the policy could not be read");
      },
    };
    await loadEeSeams({ hooks: [throwing] });
    const next = await registeredProviderId(admin.cookie);
    const thrown = await thrownBy(() => runAction(admin.cookie, { intent: "delete", id: next }));
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/Before-write hook "test-ee-throwing"/);
    expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(1);
  });

  it("the loader spreads a fragment's load answer under the point's id, handing the load the organization", async () => {
    const handed: unknown[] = [];
    fragments.loads = {
      [orgAuthPoliciesPoint.id]: (args: unknown) => {
        handed.push(args);
        return { sso: true };
      },
    };
    const admin = await staffSession("admin");
    const listed = dataOf<Record<string, unknown>>(await runLoader(admin.cookie));
    expect(listed[orgAuthPoliciesPoint.id]).toEqual({ sso: true });
    expect(handed).toEqual([{ organizationId }]);
    // The 2FA policy's own data is still beside it.
    expect(listed.twoFactor).toEqual({ required: false, viewerUnregistered: true });

    // A load with nothing to render leaves no key.
    fragments.loads = { [orgAuthPoliciesPoint.id]: () => null };
    const empty = dataOf<Record<string, unknown>>(await runLoader(admin.cookie));
    expect(Object.hasOwn(empty, orgAuthPoliciesPoint.id)).toBe(false);
  });
});

describe("the provisioning card's point (org-auth.provisioning)", () => {
  it("community: the loader carries no key for the point", async () => {
    const admin = await staffSession("admin");
    const listed = dataOf<Record<string, unknown>>(await runLoader(admin.cookie));
    expect(Object.hasOwn(listed, orgAuthProvisioningPoint.id)).toBe(false);
    expect(Object.hasOwn(listed, orgAuthPoliciesPoint.id)).toBe(false);
  });

  it("the loader spreads the point's load answer under its id, handing the load the organization and the request's origin", async () => {
    const handed: unknown[] = [];
    fragments.loads = {
      [orgAuthProvisioningPoint.id]: (args: unknown) => {
        handed.push(args);
        return { base: "http://localhost/x", rows: [] };
      },
    };
    const admin = await staffSession("admin");
    const listed = dataOf<Record<string, unknown>>(await runLoader(admin.cookie));
    expect(listed[orgAuthProvisioningPoint.id]).toEqual({ base: "http://localhost/x", rows: [] });
    expect(handed).toEqual([{ organizationId, origin: "http://localhost" }]);
    // One point's load does not conjure the other's key.
    expect(Object.hasOwn(listed, orgAuthPoliciesPoint.id)).toBe(false);
    expect(listed.twoFactor).toEqual({ required: false, viewerUnregistered: true });

    // A load with nothing to render leaves no key.
    fragments.loads = { [orgAuthProvisioningPoint.id]: () => null };
    const empty = dataOf<Record<string, unknown>>(await runLoader(admin.cookie));
    expect(Object.hasOwn(empty, orgAuthProvisioningPoint.id)).toBe(false);
  });

  it("the two points load independently: both answered, both keys, each under its own id", async () => {
    fragments.loads = {
      [orgAuthPoliciesPoint.id]: () => ({ sso: true }),
      [orgAuthProvisioningPoint.id]: () => ({ base: "http://localhost/x" }),
    };
    const admin = await staffSession("admin");
    const listed = dataOf<Record<string, unknown>>(await runLoader(admin.cookie));
    expect(listed[orgAuthPoliciesPoint.id]).toEqual({ sso: true });
    expect(listed[orgAuthProvisioningPoint.id]).toEqual({ base: "http://localhost/x" });
  });
});

describe("the admin gate (403 for every other viewer)", () => {
  it.each<OrgMemberRole>(["member", "evaluator"])(
    "role=%s: loader and action are 403",
    async (role) => {
      // A real admin exists, so the refusal is `not_admin` guidance.
      await staffSession("admin");
      const viewer = await staffSession(role);

      const listed = await runLoader(viewer.cookie);
      expect(statusOf(listed)).toBe(403);
      expect(dataOf<{ forbidden: string }>(listed).forbidden).toBe("not_admin");

      const refused = await runAction(viewer.cookie, GOOGLE_FIELDS);
      expect(statusOf(refused)).toBe(403);
      expect(await t.db.select().from(staffAuthSsoProviders)).toHaveLength(0);
    },
  );

  it("no session: the loader redirects to /org/signin", async () => {
    const thrown = await thrownBy(() => runLoader());
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("location")).toBe("/org/signin?returnTo=%2Forg%2Fauth");
  });
});
