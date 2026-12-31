import { observeAuth, sessionIn, sessionOf } from "../testing/auth-attempts";
import {
  createSign,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  X509Certificate,
} from "node:crypto";
import { inflateRawSync } from "node:zlib";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  orgMemberships,
  persons,
  staffAuthAccounts,
  staffAuthSessions,
  staffAuthSsoProviders,
  staffAuthUsers,
  staffAuthVerifications,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { betterAuth } from "better-auth";
import { eq, like } from "drizzle-orm";
import * as samlifyNamespace from "samlify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { requireStaffSession } from "../staff-session.server";
import { FILLED_TOKEN_COLUMNS, NULL_TOKEN_COLUMNS } from "../testing/provider-tokens";
import { acceptInvitation } from "./staff-actions.server";
import {
  buildStaffSamlConfig,
  parseStaffSamlIdpMetadata,
  samlSpMetadataUrl,
} from "./staff-saml.server";
import {
  googleOidcConfig,
  listStaffSsoProviders,
  registerStaffSsoProvider,
  resolveSsoProviderForDomain,
  startStaffSsoSignIn,
} from "./staff-sso.server";
import { handleStaffAuthRequest, type StaffAuth, staffAuthOptions } from "./staff.server";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

// ---------------------------------------------------------------------------
// Minimal DER writer — just enough X.509 to mint ONE self-signed RSA cert at
// runtime (Node can generate keypairs but not certificates, and a committed
// PEM fixture would trip the secret scanner). Self-checked via samlify's own
// metadata extraction; the signature path then proves it cryptographically.

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  if (length < 0x100) return Buffer.from([0x81, length]);
  return Buffer.from([0x82, length >> 8, length & 0xff]);
}
function der(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}
const derSeq = (...parts: Buffer[]) => der(0x30, Buffer.concat(parts));
const derSet = (...parts: Buffer[]) => der(0x31, Buffer.concat(parts));
const derNull = () => Buffer.from([0x05, 0x00]);
const derUtf8 = (text: string) => der(0x0c, Buffer.from(text, "utf8"));
function derUtc(date: Date): Buffer {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(
    date.getUTCDate(),
  )}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return der(0x17, Buffer.from(stamp, "ascii"));
}

function minimalBytes(bytes: Buffer<ArrayBufferLike>) {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0x00) start += 1;
  return bytes.subarray(start);
}

function derInt(value: number | Buffer): Buffer {
  let bytes = Buffer.isBuffer(value) ? value : Buffer.from([value]);
  // DER integers must be minimal: a leading 0x00 is legal ONLY as the sign
  // byte, and a redundant one makes strict parsers reject the whole
  // certificate — which surfaces far away as a bogus PEM "no start line".
  bytes = minimalBytes(bytes);
  if ((bytes[0] ?? 0) & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return der(0x02, bytes);
}

function pushSubidentifier(arc: number, bytes: number[]) {
  const stack = [arc & 0x7f];
  let rest = arc >> 7;
  while (rest > 0) {
    stack.push((rest & 0x7f) | 0x80);
    rest >>= 7;
  }
  bytes.push(...stack.reverse());
}

function derOid(oid: string): Buffer {
  const arcs = oid.split(".").map(Number);
  const firstSubidentifier = (arcs[0] ?? 0) * 40 + (arcs[1] ?? 0);
  const bytes = [firstSubidentifier];
  for (const arc of arcs.slice(2)) {
    if (arc < 0x80) {
      bytes.push(arc);
      continue;
    }
    pushSubidentifier(arc, bytes);
  }
  return der(0x06, Buffer.from(bytes));
}
const derBitString = (content: Buffer) => der(0x03, Buffer.concat([Buffer.from([0]), content]));
const derExplicit0 = (content: Buffer) => der(0xa0, content);

function mintSelfSignedCert(publicKey: KeyObject, privateKey: KeyObject): string {
  const sigAlg = derSeq(derOid("1.2.840.113549.1.1.11"), derNull()); // sha256WithRSAEncryption
  const name = derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8("mock-saml-idp"))));
  const now = Date.now();
  const certNotBefore = now - 24 * 3600 * 1000;
  const certExpiry = now + 365 * 24 * 3600 * 1000;
  const validity = derSeq(derUtc(new Date(certNotBefore)), derUtc(new Date(certExpiry)));
  const spki = publicKey.export({ type: "spki", format: "der" });
  const serial = Buffer.from(randomUUID().replaceAll("-", "").slice(0, 16), "hex");
  const tbs = derSeq(
    derExplicit0(derInt(2)),
    derInt(serial),
    sigAlg,
    name,
    validity,
    name,
    Buffer.from(spki),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(tbs);
  // Round-trip through Node's X.509 parser so a malformed encoding fails HERE,
  // at module load, instead of downstream as an unrelated-looking PEM error.
  return new X509Certificate(
    derSeq(tbs, sigAlg, derBitString(signer.sign(privateKey))),
  ).raw.toString("base64");
}

// samlify ships CJS whose re-exports defeat Node's named-export detection —
// resolve whichever interop shape arrived (same dance as the server module).
const samlify =
  typeof samlifyNamespace.SamlLib === "function" || typeof samlifyNamespace.SamlLib === "object"
    ? samlifyNamespace
    : ((samlifyNamespace as { default?: typeof samlifyNamespace }).default ?? samlifyNamespace);

// ---------------------------------------------------------------------------
// Mock IdP identity (one keypair per run) + response minting.

const IDP_ENTITY_ID = "https://mock-idp.example/metadata";
const IDP_ENTRY_POINT = "https://mock-idp.example/sso/redirect";
const DOMAIN = "corp.example";
const ORIGIN = "http://localhost";

const idpKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const idpCertB64 = mintSelfSignedCert(idpKeys.publicKey, idpKeys.privateKey);
const idpPrivateKeyPem = idpKeys.privateKey.export({ type: "pkcs8", format: "pem" }) as string;

const IDP_METADATA_XML = `<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${IDP_ENTITY_ID}">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
        <ds:X509Data><ds:X509Certificate>${idpCertB64}</ds:X509Certificate></ds:X509Data>
      </ds:KeyInfo>
    </md:KeyDescriptor>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${IDP_ENTRY_POINT}"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;

function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

interface MintOptions {
  nameId: string;
  audience: string;
  recipientAndDestination: string;
  /** Response/SubjectConfirmationData InResponseTo; omitted when undefined. */
  inResponseTo?: string;
  notBefore?: Date;
  notOnOrAfter?: Date;
}

function samlLib() {
  const samlLibExport: unknown = samlify.SamlLib;
  return (
    typeof samlLibExport === "function" ? (samlLibExport as () => unknown)() : samlLibExport
  ) as { constructSAMLSignature: (options: Record<string, unknown>) => string };
}

/**
 * Sign the way a real IdP does: the Assertion carries its own enveloped
 * signature (the SP metadata advertises `WantAssertionsSigned`, and the
 * 1.7 plugin ENFORCES it — a response-only signature is refused as
 * `SAML_ASSERTION_SIGNATURE_REQUIRED`), then the whole Response is signed
 * over it (message-level XML-DSig, certificate in KeyInfo).
 */
function signSamlMessage(xml: string) {
  const lib = samlLib();
  const assertionSigned = lib.constructSAMLSignature({
    rawSamlMessage: xml,
    referenceTagXPath: "/*[local-name(.)='Response']/*[local-name(.)='Assertion']",
    privateKey: idpPrivateKeyPem,
    signingCert: idpCertB64,
    isMessageSigned: false,
    isBase64Output: false,
    signatureConfig: {
      prefix: "ds",
      location: {
        reference:
          "/*[local-name(.)='Response']/*[local-name(.)='Assertion']/*[local-name(.)='Issuer']",
        action: "after",
      },
    },
  });
  return lib.constructSAMLSignature({
    rawSamlMessage: assertionSigned,
    privateKey: idpPrivateKeyPem,
    signingCert: idpCertB64,
    isMessageSigned: true,
    isBase64Output: true,
    signatureConfig: {
      prefix: "ds",
      location: {
        reference: "/*[local-name(.)='Response']/*[local-name(.)='Issuer']",
        action: "after",
      },
    },
  });
}

/** A signed login Response the way a real IdP would emit it (assertion-level
 * and message-level XML-DSig, certificate in KeyInfo). */
function mintSamlResponse(options: MintOptions): string {
  const now = new Date();
  const notBefore = options.notBefore ?? new Date(now.getTime() - 60_000);
  const notOnOrAfter = options.notOnOrAfter ?? new Date(now.getTime() + 300_000);
  const inResponseToAttr =
    options.inResponseTo === undefined ? "" : ` InResponseTo="${options.inResponseTo}"`;
  const responseId = `_resp${randomUUID().replaceAll("-", "")}`;
  const assertionId = `_assert${randomUUID().replaceAll("-", "")}`;
  const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${responseId}" Version="2.0" IssueInstant="${isoSeconds(now)}" Destination="${options.recipientAndDestination}"${inResponseToAttr}>
  <saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>
  <samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>
  <saml:Assertion ID="${assertionId}" Version="2.0" IssueInstant="${isoSeconds(now)}">
    <saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>
    <saml:Subject>
      <saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${options.nameId}</saml:NameID>
      <saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
        <saml:SubjectConfirmationData NotOnOrAfter="${isoSeconds(notOnOrAfter)}" Recipient="${options.recipientAndDestination}"${inResponseToAttr}/>
      </saml:SubjectConfirmation>
    </saml:Subject>
    <saml:Conditions NotBefore="${isoSeconds(notBefore)}" NotOnOrAfter="${isoSeconds(notOnOrAfter)}">
      <saml:AudienceRestriction><saml:Audience>${options.audience}</saml:Audience></saml:AudienceRestriction>
    </saml:Conditions>
    <saml:AuthnStatement AuthnInstant="${isoSeconds(now)}" SessionIndex="_sess${randomUUID().slice(0, 8)}">
      <saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext>
    </saml:AuthnStatement>
  </saml:Assertion>
</samlp:Response>`;
  // samlify's type declares the invoked lib object; some interop shapes hand
  // over the factory instead — normalize at runtime, then type the one call.
  return signSamlMessage(xml);
}

/** Flip the NameID inside an already-signed response — any verifier that
 * accepts this is broken. */
function tamperSamlResponse(signedB64: string, from: string, to: string): string {
  return Buffer.from(Buffer.from(signedB64, "base64").toString("utf8").replace(from, to)).toString(
    "base64",
  );
}

// ---------------------------------------------------------------------------

let t: TestDb;
let previousUrl: string | undefined;
let auth: StaffAuth;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
  // Production options, no widening: SAML needs no server-side egress — the
  // IdP is only ever a browser redirect target.
  auth = betterAuth(staffAuthOptions(getDb(), {}));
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

/** Insert a SAML provider row the way registration writes it. */
async function seedSamlProvider(
  overrides: { domain?: string; organizationId?: string } = {},
): Promise<{ providerId: string; spEntityId: string; acsUrl: string }> {
  const providerId = `saml-${randomUUID().slice(0, 8)}`;
  const parsed = parseStaffSamlIdpMetadata(IDP_METADATA_XML);
  if (!parsed.ok) throw new Error("fixture metadata failed to parse");
  const spEntityId = samlSpMetadataUrl(ORIGIN, providerId);
  const adapter = (await auth.$context).adapter;
  await adapter.create({
    model: "ssoProvider",
    data: {
      issuer: parsed.entityId,
      domain: overrides.domain ?? DOMAIN,
      oidcConfig: null,
      samlConfig: buildStaffSamlConfig({ metadataXml: IDP_METADATA_XML, parsed, spEntityId }),
      userId: null,
      providerId,
      organizationId: overrides.organizationId ?? organizationId,
    },
  });
  return {
    providerId,
    spEntityId,
    acsUrl: `${ORIGIN}/api/org-auth/sso/saml2/sp/acs/${providerId}`,
  };
}

/** Insert an OIDC provider row the way OIDC registration writes it —
 * `oidc_config` present, `saml_config` NULL (the row's protocol marker). */
async function seedOidcProvider(): Promise<{ providerId: string }> {
  const providerId = `google-${randomUUID().slice(0, 8)}`;
  const adapter = (await auth.$context).adapter;
  await adapter.create({
    model: "ssoProvider",
    data: {
      issuer: "https://accounts.google.com",
      domain: "oidc-only.example",
      oidcConfig: JSON.stringify(googleOidcConfig("oidc-client", "oidc-secret")),
      samlConfig: null,
      userId: null,
      providerId,
      organizationId,
    },
  });
  return { providerId };
}

/** /org/signin's identify arm, server-side: domain routing → the plugin's
 * SP-initiated AuthnRequest redirect. Returns what the browser would carry
 * to the IdP. */
async function samlStart(
  email: string,
): Promise<{ entryPointUrl: URL; relayState: string; requestId: string }> {
  const start = await startStaffSsoSignIn(auth, getDb(), new Request(`${ORIGIN}/org/signin`), {
    email,
    callbackURL: "/",
    errorCallbackURL: "/org/signin?sso_error=1",
  });
  if (!start.ok) throw new Error("sign-in start refused for a registered domain");
  const entryPointUrl = new URL(start.url);
  const relayState = entryPointUrl.searchParams.get("RelayState");
  const samlRequest = entryPointUrl.searchParams.get("SAMLRequest");
  if (relayState === null || samlRequest === null) {
    throw new Error("AuthnRequest redirect is missing SAMLRequest/RelayState");
  }
  const inflated = inflateRawSync(Buffer.from(samlRequest, "base64")).toString("utf8");
  const requestId = /\bID="([^"]+)"/.exec(inflated)?.[1];
  if (requestId === undefined) throw new Error("AuthnRequest carries no ID");
  return { entryPointUrl, relayState, requestId };
}

/** The IdP's browser POST back to the ACS, through the production wrapper
 * (scope + SP-initiated correlation gate included). */
async function postAcs(
  providerId: string,
  samlResponseB64: string,
  relayState?: string,
): Promise<Response> {
  const body = new URLSearchParams({ SAMLResponse: samlResponseB64 });
  if (relayState !== undefined) body.set("RelayState", relayState);
  return await handleStaffAuthRequest(
    new Request(`${ORIGIN}/api/org-auth/sso/saml2/sp/acs/${providerId}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    }),
    auth,
  );
}

async function samlRoundTrip(
  email: string,
  provider: { providerId: string; spEntityId: string; acsUrl: string },
  overrides: Partial<MintOptions> = {},
): Promise<Response> {
  const start = await samlStart(email);
  const signed = mintSamlResponse({
    nameId: email,
    audience: provider.spEntityId,
    recipientAndDestination: provider.acsUrl,
    inResponseTo: start.requestId,
    ...overrides,
  });
  return await postAcs(provider.providerId, signed, start.relayState);
}

function sessionRequest(response: Response, url = `${ORIGIN}/jobs`): Request {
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

async function seedInvitedStaff(email: string, role: "admin" | "member"): Promise<void> {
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
    { email, role, invitedByPersonId: inviter.id },
  );
  const accepted = await acceptInvitation(new Request(`${ORIGIN}/org/invite`), {
    token: invitation.token,
    name: "Invited",
    password: "invited password 123",
  });
  expect(accepted.ok).toBe(true);
}

// ---------------------------------------------------------------------------

describe("the mock IdP's DER writer", () => {
  it("encodes integers minimally — one sign byte, never a redundant one", () => {
    // Serials come from randomness, so only ~1 draw in 128 hits the leading-zero
    // shape at runtime; pin it here instead of waiting for a flake to show it.
    expect(derInt(Buffer.from("0011223344556677", "hex")).toString("hex")).toBe(
      "020711223344556677",
    );
    expect(derInt(Buffer.from("8011223344556677", "hex")).toString("hex")).toBe(
      "0209008011223344556677",
    );
    expect(derInt(Buffer.from("0000000000000000", "hex")).toString("hex")).toBe("020100");
  });
});

describe("server-side SAML registration", () => {
  it("registers from pasted metadata: issuer=entityID, saml_config only, saml- prefix", async () => {
    await seedInvitedStaff(`admin@${DOMAIN}`, "admin");
    const registrar = first(await t.db.select().from(staffAuthUsers));
    const result = await registerStaffSsoProvider(auth, {
      type: "saml",
      domain: DOMAIN,
      metadataXml: IDP_METADATA_XML,
      origin: ORIGIN,
      organizationId,
      registeredByUserId: registrar.id,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.providerId).toMatch(/^saml-[0-9a-f]{8}$/);

    const row = first(await t.db.select().from(staffAuthSsoProviders));
    expect(row.issuer).toBe(IDP_ENTITY_ID);
    expect(row.oidcConfig).toBeNull();
    expect(row.samlConfig).not.toBeNull();
    const config: Record<string, unknown> = JSON.parse(row.samlConfig ?? "{}");
    expect(config.entryPoint).toBe(IDP_ENTRY_POINT);
    expect(config.spMetadata).toEqual({
      entityID: samlSpMetadataUrl(ORIGIN, result.providerId),
    });

    // The admin list surfaces it as a saml entry — issuer shown, no client id.
    const listed = await listStaffSsoProviders(getDb(), organizationId);
    expect(listed.map((item) => [item.type, item.issuer, item.clientId])).toEqual([
      ["saml", IDP_ENTITY_ID, ""],
    ]);
  });

  it("refuses broken metadata, a missing certificate, and a bad domain — no writes", async () => {
    await seedInvitedStaff(`admin@${DOMAIN}`, "admin");
    const registrar = first(await t.db.select().from(staffAuthUsers));
    const shared = { organizationId, registeredByUserId: registrar.id, origin: ORIGIN } as const;
    expect(
      await registerStaffSsoProvider(auth, {
        type: "saml",
        domain: DOMAIN,
        metadataXml: "not metadata at all",
        ...shared,
      }),
    ).toEqual({ ok: false, reason: "invalid_metadata" });
    expect(
      await registerStaffSsoProvider(auth, {
        type: "saml",
        domain: DOMAIN,
        metadataXml: IDP_METADATA_XML.replace(/<md:KeyDescriptor[\s\S]*?KeyDescriptor>/, ""),
        ...shared,
      }),
    ).toEqual({ ok: false, reason: "metadata_missing_certificate" });
    expect(
      await registerStaffSsoProvider(auth, {
        type: "saml",
        domain: "no spaces allowed",
        metadataXml: IDP_METADATA_XML,
        ...shared,
      }),
    ).toEqual({ ok: false, reason: "invalid_domain" });
    expect(await t.db.select().from(staffAuthSsoProviders)).toEqual([]);
  });
});

describe("SP metadata serving — the ONE opened SAML literal (R2)", () => {
  it("serves SP metadata for a SAML provider; OIDC rows refuse; unknown ids 404", async () => {
    const provider = await seedSamlProvider();
    const response = await handleStaffAuthRequest(
      new Request(`${ORIGIN}/api/org-auth/sso/saml2/sp/metadata?providerId=${provider.providerId}`),
      auth,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("xml");
    const bodyXml = await response.text();
    // What the IdP-side setup needs: our SP identity + the POST ACS location.
    expect(bodyXml).toContain(`entityID="${provider.spEntityId.replaceAll("&", "&amp;")}"`);
    expect(bodyXml).toContain(provider.acsUrl);

    const unknown = await handleStaffAuthRequest(
      new Request(`${ORIGIN}/api/org-auth/sso/saml2/sp/metadata?providerId=saml-00000000`),
      auth,
    );
    expect(unknown.status).toBe(404);

    // An OIDC-only row must not answer on the SAML surface: the row carries
    // no saml_config, so the plugin refuses (400) before building any SP
    // metadata — exercised here, not assumed.
    const oidc = await seedOidcProvider();
    const oidcRefused = await handleStaffAuthRequest(
      new Request(`${ORIGIN}/api/org-auth/sso/saml2/sp/metadata?providerId=${oidc.providerId}`),
      auth,
    );
    expect(oidcRefused.status).toBe(400);
    expect(oidcRefused.headers.get("content-type")).not.toContain("xml");
    expect(await oidcRefused.text()).not.toContain("EntityDescriptor");
  });
});

function expectMillisecondExpiresAt(value: Record<string, unknown>, before: number) {
  expect(typeof value.expiresAt).toBe("number");
  expect(value.expiresAt as number).toBeGreaterThan(before);
  expect(value.expiresAt as number).toBeLessThanOrEqual(Date.now() + 600_000);
}

describe("email-domain routing to the SP-initiated AuthnRequest (R3)", () => {
  it("routes a registered domain to an ABSOLUTE IdP redirect and stores the request record", async () => {
    const provider = await seedSamlProvider();
    const before = Date.now();
    const start = await samlStart(`alice@${DOMAIN}`);
    expect(`${start.entryPointUrl.origin}${start.entryPointUrl.pathname}`).toBe(IDP_ENTRY_POINT);
    expect(start.relayState).not.toBe("");
    // The stored AuthnRequest record is what the SP-initiated gate
    // correlates against at the ACS.
    const records = await t.db
      .select()
      .from(staffAuthVerifications)
      .where(like(staffAuthVerifications.identifier, "saml-authn-request:%"));
    const record = records.find(
      (row) => row.identifier === `saml-authn-request:${start.requestId}`,
    );
    expect(record).toBeDefined();
    // The gate's freshness check compares the record's `expiresAt` against
    // `Date.now()` — pin the plugin's epoch-MILLISECOND unit so an upgrade
    // that stores seconds turns into a red test here instead of every SAML
    // sign-in silently refusing as uncorrelated.
    const value = JSON.parse(record?.value ?? "{}") as Record<string, unknown>;
    expect(value.providerId).toBe(provider.providerId);
    expectMillisecondExpiresAt(value, before);
  });

  it("never routes an unregistered or subdomain email to SAML", async () => {
    await seedSamlProvider();
    expect(await resolveSsoProviderForDomain(getDb(), "other.example")).toBeUndefined();
    expect(await resolveSsoProviderForDomain(getDb(), `sub.${DOMAIN}`)).toBeUndefined();
  });
});

describe("JIT provisioning through a verified SAML assertion (R4)", () => {
  it("provisions person + member membership + anchored VERIFIED user and stamps the session", async () => {
    const provider = await seedSamlProvider();
    const response = await samlRoundTrip(`alice@${DOMAIN}`, provider);
    expect(response.status).toBeGreaterThanOrEqual(302);
    expect(response.headers.get("location")).not.toContain("error");

    const user = first(await t.db.select().from(staffAuthUsers));
    expect(user.email).toBe(`alice@${DOMAIN}`);
    // The signed assertion + exact domain match IS the verification (R4).
    expect(user.emailVerified).toBe(true);
    expect(user.personId).not.toBeNull();
    expect(user.organizationId).toBe(organizationId);
    const membership = first(await t.db.select().from(orgMemberships));
    expect(membership.role).toBe("member");
    expect(membership.organizationId).toBe(organizationId);
    const account = first(await t.db.select().from(staffAuthAccounts));
    expect(account.providerId).toBe(provider.providerId);
    expect(account).toMatchObject(NULL_TOKEN_COLUMNS);
    const session = first(await t.db.select().from(staffAuthSessions));
    expect(session.ssoProviderId).toBe(provider.providerId);

    // The session cookie really signs the staff in.
    const staffSession = await requireStaffSession(sessionRequest(response));
    expect(staffSession.email).toBe(`alice@${DOMAIN}`);
    expect(staffSession.ssoAuthenticated).toBe(true);
  });

  it("a second sign-in reuses everything — no duplicate person/membership/user", async () => {
    const { calls } = await observeAuth();
    const provider = await seedSamlProvider();
    await samlRoundTrip(`alice@${DOMAIN}`, provider);
    expect(calls).toEqual([]);
    await t.db.update(staffAuthAccounts).set(FILLED_TOKEN_COLUMNS);
    const before = await rowCounts();
    const again = await samlRoundTrip(`alice@${DOMAIN}`, provider);
    expect(again.headers.get("location")).not.toContain("error");
    const after = await rowCounts();
    expect(after.users).toBe(before.users);
    expect(after.persons).toBe(before.persons);
    expect(after.memberships).toBe(before.memberships);
    expect(after.sessions).toBe(before.sessions + 1);
    expect(first(await t.db.select().from(staffAuthAccounts))).toMatchObject(NULL_TOKEN_COLUMNS);
    expect(calls.map((c) => c.event)).toEqual(["login"]);
    expect(sessionIn(calls[0])).toBe(sessionOf(again.headers, "staff"));
  });
});

describe("refusal matrix — nothing is created (R4/R5)", () => {
  it("refuses a tampered signature", async () => {
    const provider = await seedSamlProvider();
    const start = await samlStart(`alice@${DOMAIN}`);
    const signed = mintSamlResponse({
      nameId: `alice@${DOMAIN}`,
      audience: provider.spEntityId,
      recipientAndDestination: provider.acsUrl,
      inResponseTo: start.requestId,
    });
    const response = await postAcs(
      provider.providerId,
      tamperSamlResponse(signed, "alice@", "mallory@"),
      start.relayState,
    );
    // The plugin converts the verification failure into an error redirect.
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("error=saml_error");
    expect(await rowCounts()).toEqual({ users: 0, persons: 0, memberships: 0, sessions: 0 });
  });

  it("refuses an audience mismatch", async () => {
    const provider = await seedSamlProvider();
    const response = await samlRoundTrip(`alice@${DOMAIN}`, provider, {
      audience: "https://some-other-sp.example/metadata",
    });
    expect(response.headers.get("location")).toContain("error=");
    expect(await rowCounts()).toEqual({ users: 0, persons: 0, memberships: 0, sessions: 0 });
  });

  it("refuses a forged InResponseTo (no matching AuthnRequest) — the SP-initiated gate", async () => {
    const provider = await seedSamlProvider();
    const response = await samlRoundTrip(`alice@${DOMAIN}`, provider, {
      inResponseTo: `_forged${randomUUID().replaceAll("-", "")}`,
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/org/signin?sso_error=1`);
    expect(await rowCounts()).toEqual({ users: 0, persons: 0, memberships: 0, sessions: 0 });
  });

  it("refuses an unsolicited (IdP-initiated) response outright — SP-initiated only (R5)", async () => {
    const provider = await seedSamlProvider();
    await samlStart(`alice@${DOMAIN}`);
    const signed = mintSamlResponse({
      nameId: `alice@${DOMAIN}`,
      audience: provider.spEntityId,
      recipientAndDestination: provider.acsUrl,
      // No InResponseTo at all.
    });
    const response = await postAcs(provider.providerId, signed);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/org/signin?sso_error=1`);
    expect(await rowCounts()).toEqual({ users: 0, persons: 0, memberships: 0, sessions: 0 });
  });

  it("refuses an unsolicited response carrying a SMUGGLED id in a prolog comment", async () => {
    // The correlation id must come from the PARSED root element. A comment
    // before the root can spell a convincing `<Response InResponseTo=…>`
    // while sitting OUTSIDE the signed element — so a textual first-match
    // read would correlate against attacker-chosen bytes and admit an
    // unsolicited (or replayed) but genuinely signed assertion.
    const provider = await seedSamlProvider();
    // Any unauthenticated identify on the registered domain yields a live id.
    const start = await samlStart(`attacker@${DOMAIN}`);
    const unsolicited = mintSamlResponse({
      nameId: `victim@${DOMAIN}`,
      audience: provider.spEntityId,
      recipientAndDestination: provider.acsUrl,
      // No InResponseTo on the real root.
    });
    const smuggled = Buffer.from(
      `<!-- <samlp:Response InResponseTo="${start.requestId}"> -->${Buffer.from(
        unsolicited,
        "base64",
      ).toString("utf8")}`,
    ).toString("base64");
    const response = await postAcs(provider.providerId, smuggled, start.relayState);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/org/signin?sso_error=1`);
    expect(await rowCounts()).toEqual({ users: 0, persons: 0, memberships: 0, sessions: 0 });
  });

  it("refuses a non-POST ACS request (the gate is method-bound); the 1.6 callback alias is unmounted", async () => {
    // A matched ACS path must never reach the plugin outside the gated POST.
    const provider = await seedSamlProvider();
    const response = await handleStaffAuthRequest(
      new Request(`${ORIGIN}/api/org-auth/sso/saml2/sp/acs/${provider.providerId}`),
      auth,
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/org/signin?sso_error=1`);
    // The 1.7 plugin mounts no `/sso/saml2/callback/:providerId`:
    // the alias is neither gated nor served, by GET or by POST.
    for (const method of ["GET", "POST"]) {
      const alias = await handleStaffAuthRequest(
        new Request(`${ORIGIN}/api/org-auth/sso/saml2/callback/${provider.providerId}`, { method }),
        auth,
      );
      expect(alias.status).toBe(404);
    }
    expect(await rowCounts()).toEqual({ users: 0, persons: 0, memberships: 0, sessions: 0 });
  });

  it("refuses an expired assertion", async () => {
    const provider = await seedSamlProvider();
    const response = await samlRoundTrip(`alice@${DOMAIN}`, provider, {
      notBefore: new Date(Date.now() - 3600_000),
      notOnOrAfter: new Date(Date.now() - 1800_000),
    });
    // The time-window refusal surfaces as an error redirect, never a session.
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("error=");
    expect(await rowCounts()).toEqual({ users: 0, persons: 0, memberships: 0, sessions: 0 });
  });

  it("refuses an email outside the registered domain", async () => {
    const provider = await seedSamlProvider();
    const response = await samlRoundTrip(`alice@${DOMAIN}`, provider, {
      nameId: "alice@other.example",
    });
    // The user-create gate's refusal vocabulary rides the error redirect.
    expect(decodeURIComponent(response.headers.get("location") ?? "")).toContain("domain_mismatch");
    expect(await rowCounts()).toEqual({ users: 0, persons: 0, memberships: 0, sessions: 0 });
  });

  it("refuses a replayed response — one AuthnRequest admits exactly one response", async () => {
    const provider = await seedSamlProvider();
    const start = await samlStart(`alice@${DOMAIN}`);
    const signed = mintSamlResponse({
      nameId: `alice@${DOMAIN}`,
      audience: provider.spEntityId,
      recipientAndDestination: provider.acsUrl,
      inResponseTo: start.requestId,
    });
    const firstPost = await postAcs(provider.providerId, signed, start.relayState);
    expect(firstPost.headers.get("location")).not.toContain("error");
    const before = await rowCounts();
    // The plugin CONSUMED the AuthnRequest record on the first post (its
    // InResponseTo arm is live since 1.7) — the replay finds nothing to
    // correlate against, and the gate's peek refuses it before the plugin.
    const replay = await postAcs(provider.providerId, signed, start.relayState);
    expect(replay.status).toBe(303);
    expect(replay.headers.get("location")).toBe(`${ORIGIN}/org/signin?sso_error=1`);
    const after = await rowCounts();
    expect(after.sessions).toBe(before.sessions);
  });
});

describe("the trust flag on a provider row", () => {
  it("is on SAML rows and on no OIDC row, inside a transaction and outside", async () => {
    const saml = await seedSamlProvider();
    const oidc = await seedOidcProvider();
    const adapter = (await auth.$context).adapter;
    type Reader = Pick<typeof adapter, "findOne" | "findMany">;
    type Row = Record<string, unknown>;
    const expectFlags = async (reader: Reader) => {
      const one = async (value: string) =>
        await reader.findOne<Row>({
          model: "ssoProvider",
          where: [{ field: "providerId", value }],
        });
      const many = await reader.findMany<Row>({ model: "ssoProvider" });
      const listed = (id: string) => many.find((row) => row.providerId === id);
      for (const row of [await one(saml.providerId), listed(saml.providerId)]) {
        expect(row).toMatchObject({ providerId: saml.providerId, domainVerified: true });
      }
      for (const row of [await one(oidc.providerId), listed(oidc.providerId)]) {
        expect(row).toMatchObject({ providerId: oidc.providerId });
        expect(row).not.toHaveProperty("domainVerified");
      }
    };
    await expectFlags(adapter);
    await adapter.transaction(async (tx) => await expectFlags(tx));
  });
});

describe("linking to an existing staff user", () => {
  it("attaches the SAML account to the invited user — no duplicates, role NOT demoted", async () => {
    const email = `frank@${DOMAIN}`;
    await seedInvitedStaff(email, "admin");
    const provider = await seedSamlProvider();
    const before = await rowCounts();

    const response = await samlRoundTrip(email, provider);
    expect(response.headers.get("location")).not.toContain("error");

    const after = await rowCounts();
    expect(after.users).toBe(before.users);
    expect(after.persons).toBe(before.persons);
    expect(after.memberships).toBe(before.memberships);
    const membership = first(await t.db.select().from(orgMemberships));
    expect(membership.role).toBe("admin");
    const accounts = await t.db.select().from(staffAuthAccounts);
    expect(accounts.map((row) => row.providerId).sort()).toEqual([
      "credential",
      provider.providerId,
    ]);
  });

  it("refuses to link when the user's email domain only suffix-matches (exact-domain doctrine)", async () => {
    // The plugin's own trust check lets subdomains inherit; the account-create
    // hook holds the exact-match line and must refuse BEFORE the account row.
    const email = `bob@sub.${DOMAIN}`;
    await seedInvitedStaff(email, "member");
    const provider = await seedSamlProvider();
    const start = await samlStart(`route@${DOMAIN}`);
    const signed = mintSamlResponse({
      nameId: email,
      audience: provider.spEntityId,
      recipientAndDestination: provider.acsUrl,
      inResponseTo: start.requestId,
    });
    const response = await postAcs(provider.providerId, signed, start.relayState);
    // The hook's own refusal code on the landing (the 1.7 plugin hands a
    // refusal thrown INSIDE linkAccount — i.e. this hook, after the plugin's
    // suffix-matching trust had already said yes — through verbatim).
    const location = new URL(response.headers.get("location") ?? "", ORIGIN);
    expect(location.searchParams.get("error")).toBe("SSO_SIGNIN_REFUSED");
    expect(location.searchParams.get("error_description")).toContain("domain_mismatch");
    const accounts = await t.db.select().from(staffAuthAccounts);
    expect(accounts.map((row) => row.providerId)).toEqual(["credential"]);
  });
});

describe("repeat sign-in re-verification (R4)", () => {
  it("deleting the IdP registration revokes sign-in — routing AND a late ACS post", async () => {
    const provider = await seedSamlProvider();
    const start = await samlStart(`alice@${DOMAIN}`);
    const signed = mintSamlResponse({
      nameId: `alice@${DOMAIN}`,
      audience: provider.spEntityId,
      recipientAndDestination: provider.acsUrl,
      inResponseTo: start.requestId,
    });
    await t.db
      .delete(staffAuthSsoProviders)
      .where(eq(staffAuthSsoProviders.providerId, provider.providerId));
    // Routing: the domain no longer resolves to SSO at all.
    expect(await resolveSsoProviderForDomain(getDb(), DOMAIN)).toBeUndefined();
    // A response minted before the deletion finds no provider at the ACS.
    const response = await postAcs(provider.providerId, signed, start.relayState);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await rowCounts()).toEqual({ users: 0, persons: 0, memberships: 0, sessions: 0 });
  });
});

describe("an identity provider signs in the staff of its own organization only", () => {
  async function seedOtherOrganization(): Promise<string> {
    return first(
      await t.db
        .insert(organizations)
        .values({ name: "organization B", requireStaffTwoFactor: false })
        .returning(),
    ).id;
  }

  /** The identity provider's answer names `email`. */
  async function answerNaming(
    email: string,
    provider: { providerId: string; spEntityId: string; acsUrl: string },
  ): Promise<Response> {
    const start = await samlStart(`route@${DOMAIN}`);
    const signed = mintSamlResponse({
      nameId: email,
      audience: provider.spEntityId,
      recipientAndDestination: provider.acsUrl,
      inResponseTo: start.requestId,
    });
    return await postAcs(provider.providerId, signed, start.relayState);
  }

  function refusalOf(response: Response): string | null {
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "", ORIGIN);
    expect(location.pathname).toBe("/org/signin");
    return location.searchParams.get("error");
  }

  it("refuses an answer that names a login of another organization — no sign-in method and no session are written", async () => {
    const email = `frank@${DOMAIN}`;
    await seedInvitedStaff(email, "admin");
    const provider = await seedSamlProvider({ organizationId: await seedOtherOrganization() });

    const response = await answerNaming(email, provider);

    expect(refusalOf(response)).toBe("SSO_INVITATION_REQUIRED");
    const accounts = await t.db.select().from(staffAuthAccounts);
    expect(accounts.map((row) => row.providerId)).toEqual(["credential"]);
    expect(await t.db.select().from(staffAuthSessions)).toEqual([]);
    expect(response.headers.getSetCookie().join("\n")).not.toContain("session_token");
  });

  it("opens no session over a sign-in method that joins a login to another organization's provider", async () => {
    const email = `grace@${DOMAIN}`;
    await seedInvitedStaff(email, "member");
    // The sign-in method is written while the provider is the login's own.
    const provider = await seedSamlProvider();
    const linked = await samlRoundTrip(email, provider);
    expect(linked.headers.get("location")).toBe("/");
    await t.db.delete(staffAuthSessions);
    await t.db
      .update(staffAuthSsoProviders)
      .set({ organizationId: await seedOtherOrganization() })
      .where(eq(staffAuthSsoProviders.providerId, provider.providerId));

    const response = await answerNaming(email, provider);

    expect(refusalOf(response)).toBe("SSO_INVITATION_REQUIRED");
    expect(await t.db.select().from(staffAuthSessions)).toEqual([]);
    expect(response.headers.getSetCookie().join("\n")).not.toContain("session_token");
  });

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

  it("refuses the first sign-in of a person who is in the service without a seat in the provider's organization — no login, seat, sign-in method or session is written", async () => {
    const email = `carol@${DOMAIN}`;
    await seedPerson(email);
    const provider = await seedSamlProvider();

    const response = await samlRoundTrip(email, provider);

    expect(refusalOf(response)).toBe("SSO_INVITATION_REQUIRED");
    expect(await rowCounts()).toEqual({ users: 0, persons: 1, memberships: 0, sessions: 0 });
    expect(await t.db.select().from(staffAuthAccounts)).toEqual([]);
    expect(response.headers.getSetCookie().join("\n")).not.toContain("session_token");
  });

  it("gives a person who holds a seat in the provider's organization a login on the first sign-in, with the role of the seat", async () => {
    const email = `dave@${DOMAIN}`;
    const personId = await seedPerson(email);
    await t.db.insert(orgMemberships).values({ organizationId, personId, role: "evaluator" });
    const provider = await seedSamlProvider();

    const response = await samlRoundTrip(email, provider);

    expect(response.headers.get("location")).toBe("/");
    const login = first(await t.db.select().from(staffAuthUsers));
    expect(login).toMatchObject({ email, personId, organizationId });
    expect((await t.db.select().from(orgMemberships)).map((seat) => seat.role)).toEqual([
      "evaluator",
    ]);
  });

  it("answers an address that has a login elsewhere and an address that has no seat with the identical address", async () => {
    await seedInvitedStaff(`frank@${DOMAIN}`, "member");
    await seedPerson(`carol@${DOMAIN}`);
    const provider = await seedSamlProvider({ organizationId: await seedOtherOrganization() });

    const loginElsewhere = await answerNaming(`frank@${DOMAIN}`, provider);
    const noSeat = await answerNaming(`carol@${DOMAIN}`, provider);

    expect(refusalOf(noSeat)).toBe("SSO_INVITATION_REQUIRED");
    expect(noSeat.headers.get("location")).toBe(loginElsewhere.headers.get("location"));
    expect(
      new URL(noSeat.headers.get("location") ?? "", ORIGIN).searchParams.get("sso_error"),
    ).toBe("1");
  });
});
