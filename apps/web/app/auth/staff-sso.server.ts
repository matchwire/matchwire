import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  type Database,
  orgMemberships,
  persons,
  provisionStaffSsoFirstSignIn,
  staffAuthSsoProviders,
  staffAuthUsers,
} from "@matchwire/db";
import { UUID_PATTERN } from "@matchwire/schema";
import { APIError } from "better-auth/api";
import { and, eq } from "drizzle-orm";
import { logServerError } from "../error-log.server";
import {
  buildStaffSamlConfig,
  parseStaffSamlIdpMetadata,
  samlSpMetadataUrl,
} from "./staff-saml.server";
import { logAuthServerFailure } from "./auth-logger.server";
import { SSO_INVITATION_REQUIRED_CODE } from "./sso-refusal";
import { STAFF_AUTH_BASE_PATH, type StaffAuth } from "./staff.server";

/**
 * Tenant-IdP SSO for the staff realm (ADR-0098): registration builders,
 * the callback-scope signal, and the claim checks behind the JIT exception
 * to invitation-only account issuance.
 *
 * The claim surface is deliberately narrow. better-auth's SSO callback
 * forwards only `{email, name, emailVerified, image}` into user creation and
 * never threads the endpoint context into the database hooks, so:
 * - the HTTP entry wraps SSO-callback requests in an AsyncLocalStorage scope
 *   (the ONLY way a hook can know it runs inside a verified-callback
 *   request), and
 * - the Google registration maps the `hd` claim onto the otherwise-unused
 *   `image` field so the workspace-membership check can run BEFORE any row
 *   (person / membership / user) exists; the hook nulls the field on write.
 */

export const GOOGLE_SSO_ISSUER = "https://accounts.google.com";

const ENTRA_ISSUER_BASE = "https://login.microsoftonline.com/";

const PG_UNIQUE_VIOLATION_CODE = "23505";

export function entraIssuer(entraTenantId: string): string {
  return `${ENTRA_ISSUER_BASE}${entraTenantId}/v2.0`;
}

// ---------------------------------------------------------------------------
// Callback scope

interface SsoCallbackScope {
  providerId: string;
}

const ssoCallbackScope = new AsyncLocalStorage<SsoCallbackScope>();

/** Present exactly while serving a /sso/callback/:providerId request. */
export function currentSsoCallbackScope(): SsoCallbackScope | undefined {
  return ssoCallbackScope.getStore();
}

export function runInSsoCallbackScope<T>(providerId: string, fn: () => T): T {
  return ssoCallbackScope.run({ providerId }, fn);
}

const PROVIDER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const PROVIDER_ID_SUFFIX_LENGTH = 8;

/**
 * The provider id when `pathname` is exactly the per-provider SSO callback,
 * else undefined — anything malformed stays out of the scope (fail-closed:
 * without a scope, JIT provisioning never triggers). The prefix is computed
 * per call: this module and staff.server.ts import each other, so a
 * module-top template over the base path would hit the ESM cycle's TDZ.
 */
export function ssoCallbackProviderId(pathname: string): string | undefined {
  const prefix = `${STAFF_AUTH_BASE_PATH}/sso/callback/`;
  if (!pathname.startsWith(prefix)) return undefined;
  const rest = pathname.slice(prefix.length);
  if (!PROVIDER_ID_PATTERN.test(rest)) return undefined;
  return rest;
}

/**
 * The provider id when `pathname` is the SAML ACS target
 * `/sso/saml2/sp/acs/:providerId`, else undefined. The 1.6 plugin also
 * mounted a `/sso/saml2/callback/:providerId` alias on the same pipeline; the
 * 1.7 plugin mounts only the canonical path, so the alias is no
 * longer a gated spelling — an unmounted path never reaches the plugin's
 * response pipeline. Same fail-closed contract and per-call prefix rationale
 * as {@link ssoCallbackProviderId}; SLO and metadata paths never match.
 */
export function samlAcsProviderId(pathname: string): string | undefined {
  const prefix = `${STAFF_AUTH_BASE_PATH}/sso/saml2/sp/acs/`;
  if (!pathname.startsWith(prefix)) return undefined;
  const rest = pathname.slice(prefix.length);
  if (!PROVIDER_ID_PATTERN.test(rest)) return undefined;
  return rest;
}

// ---------------------------------------------------------------------------
// Claims

/** Strict OIDC boolean-claim parse: only `true` / `"true"` count. */
function claimIsTrue(value: unknown): boolean {
  return value === true || value === "true";
}

/** Base64url JWT payload decode — NO signature verification here: every
 * caller holds a token obtained server-to-server from the registered token
 * endpoint (and the id-token path is additionally jwks-verified by the
 * plugin before any hook fires). */
export function decodeJwtClaims(jwt: string): Record<string, unknown> | undefined {
  const parts = jwt.split(".");
  const payload = parts[1];
  if (parts.length !== 3 || payload === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const isNonRecordPayload =
      typeof parsed !== "object" || parsed === null || Array.isArray(parsed);
    if (isNonRecordPayload) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export interface SsoProviderIdentity {
  issuer: string;
  domain: string;
}

export type SsoClaimRefusal =
  | "email_missing"
  | "email_unverified"
  | "domain_mismatch"
  | "hd_mismatch";

export interface NormalizedSsoClaims {
  email: unknown;
  emailVerified: boolean;
  /** Google Workspace hosted-domain claim; undefined elsewhere. */
  hd: unknown;
}

function isHdMismatch(claims: NormalizedSsoClaims, provider: SsoProviderIdentity) {
  return typeof claims.hd !== "string" || claims.hd.toLowerCase() !== provider.domain.toLowerCase();
}

/**
 * The R4 gate, pure and total: a verified IdP response means a verified
 * email flag, an email inside the provider's registered domain, and — for
 * Google's SHARED issuer, where any consumer account can otherwise carry a
 * custom domain — the `hd` claim proving managed-workspace membership.
 * Entra needs no hd equivalent: its issuer is already tenant-scoped and
 * signature-checked against the registration.
 */
export function verifySsoClaims(
  provider: SsoProviderIdentity,
  claims: NormalizedSsoClaims,
): SsoClaimRefusal | undefined {
  if (typeof claims.email !== "string" || !claims.email.includes("@")) return "email_missing";
  if (!claims.emailVerified) return "email_unverified";
  const domain = claims.email.split("@").at(-1)?.toLowerCase();
  if (domain === undefined || domain !== provider.domain.toLowerCase()) {
    return "domain_mismatch";
  }
  if (provider.issuer === GOOGLE_SSO_ISSUER && isHdMismatch(claims, provider)) {
    return "hd_mismatch";
  }
  return undefined;
}

export type SamlAssertionRefusal = "email_missing" | "domain_mismatch";

/**
 * The R4 gate for SAML, pure and total. SAML carries no `email_verified` or
 * `hd` equivalent — for this realm, "verified" MEANS the signed assertion
 * itself (samlify refuses unsigned responses unconditionally, and the
 * signing certificate comes from the admin-registered IdP metadata) plus an
 * email inside the provider's registered domain, checked EXACTLY here: the
 * plugin's own domain matching lets subdomains inherit, this gate does not.
 * The email is the NameID (emailAddress format requested in SP metadata) or
 * the IdP's `email` attribute — whichever the plugin extracted.
 */
export function verifySamlAssertionEmail(
  provider: Pick<SsoProviderIdentity, "domain">,
  email: unknown,
): SamlAssertionRefusal | undefined {
  const isEmailMissing = typeof email !== "string" || !email.includes("@");
  if (isEmailMissing) return "email_missing";
  const domain = email.split("@").at(-1)?.toLowerCase();
  if (domain === undefined || domain === "" || domain !== provider.domain.toLowerCase()) {
    return "domain_mismatch";
  }
  return undefined;
}

/**
 * Normalize raw id-token claims for {@link verifySsoClaims}. The verified
 * flag reads `email_verified` under Google's issuer and `xms_edov` (email
 * domain ownership verified — an optional claim the organization's app
 * registration must enable, see the setup guide) under Entra.
 */
export function normalizeIdTokenClaims(
  provider: SsoProviderIdentity,
  rawClaims: Record<string, unknown>,
): NormalizedSsoClaims {
  const verifiedClaim =
    provider.issuer === GOOGLE_SSO_ISSUER ? rawClaims.email_verified : rawClaims.xms_edov;
  return {
    email: rawClaims.email,
    emailVerified: claimIsTrue(verifiedClaim),
    hd: rawClaims.hd,
  };
}

// ---------------------------------------------------------------------------
// Database-hook arms (wired from staff.server.ts)

function ssoRefusal(reason: string): APIError {
  return new APIError("FORBIDDEN", {
    message: `sso sign-in refused: ${reason}`,
    code: "SSO_SIGNIN_REFUSED",
  });
}

/**
 * The refusal of an address that this identity provider cannot sign in and
 * that an invitation can: one code and one description for every such case,
 * so the address that the person is sent back to never tells the cases apart.
 */
function invitationRequired(): APIError {
  return new APIError("FORBIDDEN", {
    message: "single sign-on is not available for this email address",
    code: SSO_INVITATION_REQUIRED_CODE,
  });
}

async function providerRowById(db: Database, providerId: string) {
  const [row] = await db
    .select({
      issuer: staffAuthSsoProviders.issuer,
      domain: staffAuthSsoProviders.domain,
      organizationId: staffAuthSsoProviders.organizationId,
      oidcConfig: staffAuthSsoProviders.oidcConfig,
      samlConfig: staffAuthSsoProviders.samlConfig,
    })
    .from(staffAuthSsoProviders)
    .where(eq(staffAuthSsoProviders.providerId, providerId))
    .limit(1);
  return row;
}

type SsoProviderRow = NonNullable<Awaited<ReturnType<typeof providerRowById>>>;

/** Exactly one protocol config per row — registration writes one and NULLs
 * the other; anything else (or a missing row) fails closed upstream. */
function providerProtocol(provider: SsoProviderRow): "oidc" | "saml" | undefined {
  if (provider.oidcConfig !== null) return "oidc";
  if (provider.samlConfig !== null) return "saml";
  return undefined;
}

/**
 * user.create arm of the JIT exception: verify the (pre-normalized) claims
 * carried on the user payload, provision person + membership through the
 * choke point, and return the anchored payload. Throws = the callback is
 * refused before ANY row exists, also for a person who is in the service
 * without a seat in the provider's organization.
 */
export async function provisionSsoUserCreate(
  db: Database,
  providerId: string,
  user: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const provider = await providerRowById(db, providerId);
  const protocol = provider === undefined ? undefined : providerProtocol(provider);
  if (provider === undefined || protocol === undefined) {
    throw ssoRefusal("unknown_provider");
  }
  let emailVerified = user.emailVerified;
  if (protocol === "saml") {
    const refusal = verifySamlAssertionEmail(provider, user.email);
    if (refusal !== undefined) throw ssoRefusal(refusal);
    // The gate above IS this realm's verification definition for SAML (no
    // email_verified claim exists to map) — persist the user as verified so
    // SAML-provisioned staff match their OIDC-provisioned peers.
    emailVerified = true;
  } else {
    const isGoogle = provider.issuer === GOOGLE_SSO_ISSUER;
    const refusal = verifySsoClaims(provider, {
      email: user.email,
      // trustEmailVerified maps the provider's verified flag onto the payload.
      emailVerified: user.emailVerified === true,
      // The Google registration smuggles `hd` in via the image mapping.
      hd: isGoogle ? user.image : undefined,
    });
    if (refusal !== undefined) throw ssoRefusal(refusal);
  }
  // A login is written for a person who is new to the service or who holds
  // a seat in the provider's organization; anyone else joins by invitation.
  const provisioned = await provisionStaffSsoFirstSignIn(db, {
    organizationId: provider.organizationId,
    email: user.email as string,
    name: typeof user.name === "string" ? user.name : "",
  });
  if (!provisioned.ok) throw invitationRequired();
  return {
    ...user,
    emailVerified,
    personId: provisioned.personId,
    organizationId: provider.organizationId,
    // Drop the smuggled hd — staff users carry no IdP picture either way.
    image: null,
  };
}

/**
 * account.create arm: outside an SSO callback the staff realm links
 * credential accounts only; inside one, the account must belong to the
 * scoped provider, the provider and the login must belong to one organization
 * ({@link assertOneOrganization}), and the account must re-pass the protocol's R4 gate (this is the
 * enforcement point for LINKING to an existing staff user, where no
 * user-create ever fires). OIDC re-verifies the id token's claims; SAML has
 * no token, so the gate binds the TARGET user's email to the provider's
 * registered domain — exactly — before the account row exists (the
 * assertion itself was already signature-verified by the plugin, and the
 * plugin's looser suffix-matching trust is not enough here).
 */
export async function assertSsoAccountCreate(
  db: Database,
  scope: SsoCallbackScope | undefined,
  account: Record<string, unknown>,
): Promise<void> {
  if (scope === undefined) {
    if (account.providerId !== "credential") {
      throw ssoRefusal("account_provider_outside_callback");
    }
    return;
  }
  if (account.providerId !== scope.providerId) throw ssoRefusal("provider_mismatch");
  const provider = await requireProviderRow(db, scope.providerId);
  const login = await requireLogin(db, account.userId);
  assertOneOrganization(provider, login);
  if (providerProtocol(provider) === "saml") {
    const refusal = verifySamlAssertionEmail(provider, login.email);
    if (refusal !== undefined) throw ssoRefusal(refusal);
    return;
  }
  assertIdTokenAgainstProvider(provider, account.idToken);
}

/**
 * session.create arm, inside a callback: the session is issued only when the
 * scoped provider is registered and belongs to the organization of the login.
 * Every session of a callback passes here, so a sign-in method that is already
 * in the table opens nothing across organizations either. The repeat sign-in's
 * account update runs before this and is told neither the row nor the login,
 * which is why the comparison stands here and not there.
 */
export async function assertSsoSessionCreate(
  db: Database,
  scope: SsoCallbackScope,
  userId: unknown,
): Promise<void> {
  const provider = await requireProviderRow(db, scope.providerId);
  assertOneOrganization(provider, await requireLogin(db, userId));
}

/**
 * An identity provider signs in the staff of the organization that registered
 * it and nobody else (ADR-0098). The one comparison of the callback: the
 * account-create arm and the session-create arm both call it. It reads no
 * edition and no organization policy.
 */
function assertOneOrganization(
  provider: Pick<SsoProviderRow, "organizationId">,
  login: { organizationId: string },
): void {
  if (provider.organizationId !== login.organizationId) throw invitationRequired();
}

/**
 * account.update arm: a REPEAT SSO sign-in brings a fresh id token, and
 * OIDC re-verifies it every time — leaving the workspace or
 * losing the verified flag revokes sign-in, not just first provisioning.
 * SAML repeat sign-ins carry no token to inspect here: their per-sign-in
 * re-verification is the plugin's full response validation (signature,
 * audience, recipient, timestamps, replay) plus the SP-initiated
 * correlation gate — this arm only pins the provider row's continued
 * existence (deregistration fails the update closed).
 */
export async function assertSsoAccountUpdate(
  db: Database,
  scope: SsoCallbackScope | undefined,
  update: Record<string, unknown>,
): Promise<void> {
  if (scope === undefined) return;
  const provider = await requireProviderRow(db, scope.providerId);
  if (providerProtocol(provider) === "saml") return;
  assertIdTokenAgainstProvider(provider, update.idToken);
}

async function requireProviderRow(db: Database, providerId: string): Promise<SsoProviderRow> {
  const provider = await providerRowById(db, providerId);
  if (provider === undefined || providerProtocol(provider) === undefined) {
    throw ssoRefusal("unknown_provider");
  }
  return provider;
}

function assertIdTokenAgainstProvider(provider: SsoProviderRow, idToken: unknown): void {
  if (typeof idToken !== "string") throw ssoRefusal("id_token_missing");
  const rawClaims = decodeJwtClaims(idToken);
  if (rawClaims === undefined) throw ssoRefusal("id_token_malformed");
  const refusal = verifySsoClaims(provider, normalizeIdTokenClaims(provider, rawClaims));
  if (refusal !== undefined) throw ssoRefusal(refusal);
}

/** The login a callback writes for: its address and its organization.
 * Fail-closed on a missing row. */
async function requireLogin(
  db: Database,
  userId: unknown,
): Promise<{ email: string; organizationId: string }> {
  // Shape-check before the query — a non-UUID here must refuse, not 500 on
  // the uuid column cast.
  if (typeof userId !== "string" || !UUID_PATTERN.test(userId)) {
    throw ssoRefusal("account_user_missing");
  }
  const [login] = await db
    .select({ email: staffAuthUsers.email, organizationId: staffAuthUsers.organizationId })
    .from(staffAuthUsers)
    .where(eq(staffAuthUsers.id, userId))
    .limit(1);
  if (login === undefined) throw ssoRefusal("account_user_missing");
  return login;
}

// ---------------------------------------------------------------------------
// Registration (server-side, org-admin gated by the caller)

export interface StaffSsoOidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  tokenEndpointAuthentication: "client_secret_post";
  jwksEndpoint: string;
  discoveryEndpoint: string;
  pkce: boolean;
  scopes: string[];
  mapping: {
    id: string;
    email: string;
    emailVerified: string;
    name: string;
    image?: string;
  };
  overrideUserInfo: boolean;
}

/**
 * Endpoints are pinned (no discovery fetch at registration or sign-in) and
 * `userInfoEndpoint` is deliberately ABSENT: the callback then takes the
 * id-token path, whose claims are jwks-signature-verified. Scopes exclude
 * `offline_access` (the plugin default) — Google rejects it, and no flow
 * here needs refresh tokens.
 */
export function googleOidcConfig(clientId: string, clientSecret: string): StaffSsoOidcConfig {
  return {
    issuer: GOOGLE_SSO_ISSUER,
    clientId,
    clientSecret,
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    tokenEndpointAuthentication: "client_secret_post",
    jwksEndpoint: "https://www.googleapis.com/oauth2/v3/certs",
    discoveryEndpoint: "https://accounts.google.com/.well-known/openid-configuration",
    pkce: true,
    scopes: ["openid", "email", "profile"],
    // image→hd: the workspace-domain claim must reach the user-create hook
    // BEFORE any row exists, and image is the one unused pass-through field
    // (the hook nulls it on write; staff accounts never keep IdP pictures).
    mapping: {
      id: "sub",
      email: "email",
      emailVerified: "email_verified",
      name: "name",
      image: "hd",
    },
    overrideUserInfo: false,
  };
}

export function entraOidcConfig(
  entraTenantId: string,
  clientId: string,
  clientSecret: string,
): StaffSsoOidcConfig {
  const base = `https://login.microsoftonline.com/${entraTenantId}`;
  return {
    issuer: entraIssuer(entraTenantId),
    clientId,
    clientSecret,
    authorizationEndpoint: `${base}/oauth2/v2.0/authorize`,
    tokenEndpoint: `${base}/oauth2/v2.0/token`,
    tokenEndpointAuthentication: "client_secret_post",
    jwksEndpoint: `${base}/discovery/v2.0/keys`,
    discoveryEndpoint: `${base}/v2.0/.well-known/openid-configuration`,
    pkce: true,
    scopes: ["openid", "email", "profile"],
    mapping: { id: "sub", email: "email", emailVerified: "xms_edov", name: "name" },
    overrideUserInfo: false,
  };
}

const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export type RegisterStaffSsoProviderInput =
  | { type: "google"; domain: string; clientId: string; clientSecret: string }
  | {
      type: "entra";
      domain: string;
      clientId: string;
      clientSecret: string;
      entraTenantId: string;
    }
  | {
      type: "saml";
      domain: string;
      /** Pasted IdP metadata XML — never fetched server-side (SSRF posture). */
      metadataXml: string;
      /** Origin of the registering request; pins the SP entityID (= the SP
       * metadata URL) the way the OIDC callback URL display is pinned. */
      origin: string;
    };

export type RegisterStaffSsoProviderResult =
  | { ok: true; providerId: string }
  | {
      ok: false;
      reason:
        | "invalid_domain"
        | "invalid_client"
        | "invalid_entra_tenant"
        | "invalid_metadata"
        | "metadata_missing_certificate"
        | "domain_registered";
    };

/**
 * The `auth.api.registerSSOProvider` equivalent for this realm: the plugin
 * endpoint is disabled AND unusable here (its `organizationId` arm requires
 * the organization plugin), so registration writes through the same
 * better-auth adapter with the organization anchor included. Callers hold the
 * org-admin gate. Exactly one of `oidc_config`/`saml_config` is written —
 * the row's protocol discriminator everywhere else.
 */
export async function registerStaffSsoProvider(
  auth: StaffAuth,
  input: RegisterStaffSsoProviderInput & { organizationId: string; registeredByUserId: string },
): Promise<RegisterStaffSsoProviderResult> {
  const domain = input.domain.trim().toLowerCase();
  if (!DOMAIN_PATTERN.test(domain)) return { ok: false, reason: "invalid_domain" };
  let issuer: string;
  let providerId: string;
  let oidcConfig: string | null = null;
  let samlConfig: string | null = null;
  if (input.type === "saml") {
    const parsed = parseStaffSamlIdpMetadata(input.metadataXml);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    issuer = parsed.entityId;
    providerId = `saml-${randomUUID().slice(0, PROVIDER_ID_SUFFIX_LENGTH)}`;
    samlConfig = buildStaffSamlConfig({
      metadataXml: input.metadataXml,
      parsed,
      spEntityId: samlSpMetadataUrl(input.origin, providerId),
    });
  } else {
    // Trim BOTH credentials — a pasted trailing space in the secret would
    // otherwise break the token exchange silently at the first sign-in.
    const clientId = input.clientId.trim();
    const clientSecret = input.clientSecret.trim();
    if (clientId === "" || clientSecret === "") {
      return { ok: false, reason: "invalid_client" };
    }
    let config: StaffSsoOidcConfig;
    if (input.type === "entra") {
      // The v2.0 `iss` claim always carries the DIRECTORY ID form, and the
      // id-token issuer check compares against what we store — so only the
      // GUID is accepted, never the organization's domain name.
      const entraTenantId = input.entraTenantId.trim().toLowerCase();
      if (!UUID_PATTERN.test(entraTenantId)) return { ok: false, reason: "invalid_entra_tenant" };
      config = entraOidcConfig(entraTenantId, clientId, clientSecret);
    } else {
      config = googleOidcConfig(clientId, clientSecret);
    }
    issuer = config.issuer;
    providerId = `${input.type}-${randomUUID().slice(0, PROVIDER_ID_SUFFIX_LENGTH)}`;
    oidcConfig = JSON.stringify(config);
  }
  const adapter = (await auth.$context).adapter;
  try {
    await adapter.create({
      model: "ssoProvider",
      data: {
        issuer,
        domain,
        oidcConfig,
        samlConfig,
        userId: input.registeredByUserId,
        providerId,
        organizationId: input.organizationId,
      },
    });
  } catch (error) {
    // unique(organization_id, domain) — one IdP per domain keeps routing
    // deterministic; surface it as a stable refusal instead of a 500.
    if (isDomainUniqueViolation(error)) return { ok: false, reason: "domain_registered" };
    throw error;
  }
  return { ok: true, providerId };
}

/** Postgres 23505 on the organization+domain unique, wherever the driver buried
 * it in the cause chain. */
function isDomainUniqueViolation(error: unknown): boolean {
  for (
    let cursor: unknown = error;
    cursor instanceof Error;
    cursor = (cursor as { cause?: unknown }).cause
  ) {
    const pg = cursor as { code?: unknown; constraint?: unknown; detail?: unknown };
    if (pg.code === PG_UNIQUE_VIOLATION_CODE) {
      const marker = `${String(pg.constraint ?? "")} ${String(pg.detail ?? "")}`;
      return (
        marker.includes("organization_id_domain") || marker.includes("(organization_id, domain)")
      );
    }
  }
  return false;
}

export interface StaffSsoProviderListItem {
  id: string;
  providerId: string;
  type: "google" | "entra" | "saml" | "custom";
  issuer: string;
  domain: string;
  clientId: string;
  createdAt: Date;
}

/** List for the admin surface — the client secret NEVER leaves this read
 * (SAML rows carry no client credentials; their issuer is the IdP entityID). */
export async function listStaffSsoProviders(
  db: Database,
  organizationId: string,
): Promise<StaffSsoProviderListItem[]> {
  const rows = await db
    .select({
      id: staffAuthSsoProviders.id,
      providerId: staffAuthSsoProviders.providerId,
      issuer: staffAuthSsoProviders.issuer,
      domain: staffAuthSsoProviders.domain,
      oidcConfig: staffAuthSsoProviders.oidcConfig,
      samlConfig: staffAuthSsoProviders.samlConfig,
      createdAt: staffAuthSsoProviders.createdAt,
    })
    .from(staffAuthSsoProviders)
    .where(eq(staffAuthSsoProviders.organizationId, organizationId))
    .orderBy(staffAuthSsoProviders.createdAt);
  return rows.map((row) => {
    let clientId = "";
    if (row.oidcConfig !== null) {
      try {
        const parsed: unknown = JSON.parse(row.oidcConfig);
        if (typeof parsed === "object" && parsed !== null && "clientId" in parsed) {
          clientId = String((parsed as { clientId: unknown }).clientId ?? "");
        }
      } catch {
        // A malformed config row still lists (and can be deleted).
      }
    }
    return {
      id: row.id,
      providerId: row.providerId,
      type:
        row.samlConfig !== null
          ? ("saml" as const)
          : row.issuer === GOOGLE_SSO_ISSUER
            ? ("google" as const)
            : row.issuer.startsWith(ENTRA_ISSUER_BASE)
              ? ("entra" as const)
              : ("custom" as const),
      issuer: row.issuer,
      domain: row.domain,
      clientId,
      createdAt: row.createdAt,
    };
  });
}

/** Organization-scoped delete; true when a row went away. */
export async function deleteStaffSsoProvider(
  auth: StaffAuth,
  input: { organizationId: string; id: string },
): Promise<boolean> {
  const adapter = (await auth.$context).adapter;
  const deleted = await adapter.deleteMany({
    model: "ssoProvider",
    where: [
      { field: "id", value: input.id },
      { field: "organizationId", value: input.organizationId },
    ],
  });
  return deleted > 0;
}

// ---------------------------------------------------------------------------
// Sign-in routing

export type StaffSsoSignInStart =
  | {
      ok: true;
      url: string;
      /**
       * MUST ride the redirect to the browser: better-auth double-anchors
       * the OAuth state (server-side verification row AND a signed state
       * cookie), and the callback refuses without the cookie.
       */
      headers: Headers;
    }
  | {
      ok: false;
      /**
       * Present when the address DID resolve to a registered IdP but the
       * start could not produce a redirect (misconfigured metadata, dead
       * certificate, plugin refusal) — the lockout shape the identify step
       * surfaces under the EE "IdP only" policy instead of silently
       * falling back to a password prompt the member cannot use.
       */
      provider?: { providerId: string; organizationId: string };
    };

type ResolvedSsoProvider = { providerId: string; organizationId: string };

const resolvedProviderColumns = {
  providerId: staffAuthSsoProviders.providerId,
  organizationId: staffAuthSsoProviders.organizationId,
};

/**
 * The oldest provider registered for `domain`: EXACT domain match (stricter
 * than the plugin's suffix fallback — subdomains do not inherit SSO).
 * Organizations may register the SAME domain (the unique key is
 * per-organization), so for an address that belongs to none of them the
 * winner is pinned to the first registrant — deterministic, and a later
 * registration never moves it. Domain-ownership verification is a future
 * concern.
 */
export async function resolveSsoProviderForDomain(
  db: Database,
  domain: string,
): Promise<ResolvedSsoProvider | undefined> {
  const [provider] = await db
    .select(resolvedProviderColumns)
    .from(staffAuthSsoProviders)
    .where(eq(staffAuthSsoProviders.domain, domain))
    .orderBy(staffAuthSsoProviders.createdAt, staffAuthSsoProviders.id)
    .limit(1);
  return provider;
}

/**
 * The provider that a sign-in for `email` (trimmed, lower case) starts at.
 * The address goes to the identity provider of its own organization:
 *
 * 1. An address with a login starts at the provider that the login's
 *    organization registered for the domain, or starts no single sign-on when
 *    that organization registered none: only that provider can sign it in.
 * 2. An address without a login whose person holds a seat in organizations
 *    that registered the domain starts at the oldest provider among those.
 * 3. Any other address starts at the oldest provider of the domain.
 */
export async function resolveSsoProviderForEmail(
  db: Database,
  email: string,
): Promise<ResolvedSsoProvider | undefined> {
  const domain = email.split("@").at(-1);
  if (domain === undefined || domain === "" || !email.includes("@")) return undefined;
  const [login] = await db
    .select({ organizationId: staffAuthUsers.organizationId })
    .from(staffAuthUsers)
    .where(eq(staffAuthUsers.email, email))
    .limit(1);
  if (login !== undefined) {
    const [own] = await db
      .select(resolvedProviderColumns)
      .from(staffAuthSsoProviders)
      .where(
        and(
          eq(staffAuthSsoProviders.domain, domain),
          eq(staffAuthSsoProviders.organizationId, login.organizationId),
        ),
      )
      .limit(1);
    return own;
  }
  const [seated] = await db
    .select(resolvedProviderColumns)
    .from(staffAuthSsoProviders)
    .innerJoin(
      orgMemberships,
      eq(orgMemberships.organizationId, staffAuthSsoProviders.organizationId),
    )
    .innerJoin(persons, eq(persons.id, orgMemberships.personId))
    .where(and(eq(staffAuthSsoProviders.domain, domain), eq(persons.email, email)))
    .orderBy(staffAuthSsoProviders.createdAt, staffAuthSsoProviders.id)
    .limit(1);
  return seated ?? (await resolveSsoProviderForDomain(db, domain));
}

function stateCookieHeaders(response: Response) {
  const stateCookies = new Headers();
  for (const value of response.headers.getSetCookie()) stateCookies.append("set-cookie", value);
  return stateCookies;
}

/**
 * Server-side routing for /org/signin: the address resolves to a registered
 * IdP via {@link resolveSsoProviderForEmail}, then
 * hand over to the plugin's sign-in endpoint for state + authorization URL.
 *
 * The hand-over goes through the HTTP surface (`/sign-in/sso` — one of the
 * two paths deliberately left open) as a same-origin request derived from
 * the INCOMING request, not through `auth.api`: in the pinless posture
 * (no BETTER_AUTH_URL) only the request-serving path resolves a
 * baseURL, and without one the plugin would emit a RELATIVE `redirect_uri`
 * (missing origin and mount base) that every real IdP refuses.
 */
export async function startStaffSsoSignIn(
  auth: StaffAuth,
  db: Database,
  request: Request,
  input: { email: string; callbackURL: string; errorCallbackURL: string },
): Promise<StaffSsoSignInStart> {
  const email = input.email.trim().toLowerCase();
  const provider = await resolveSsoProviderForEmail(db, email);
  if (provider === undefined) return { ok: false };
  const failed = { ok: false as const, provider };
  const signInUrl = new URL(`${STAFF_AUTH_BASE_PATH}/sign-in/sso`, request.url);
  const headers = new Headers({ "content-type": "application/json" });
  // Same-origin by construction — requestOriginTrust admits it.
  headers.set("origin", signInUrl.origin);
  const cookie = request.headers.get("cookie");
  if (cookie !== null) headers.set("cookie", cookie);
  // The library counts starts by the address this header holds (ADR-0280).
  const address = request.headers.get("x-forwarded-for");
  if (address !== null) headers.set("x-forwarded-for", address);
  const ssoRequest = new Request(signInUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      providerId: provider.providerId,
      callbackURL: input.callbackURL,
      errorCallbackURL: input.errorCallbackURL,
      loginHint: email,
    }),
  });
  let response: Response;
  try {
    response = logAuthServerFailure("staff", ssoRequest, await auth.handler(ssoRequest));
  } catch (error) {
    // A provider whose stored configuration no longer parses throws before
    // any endpoint is built; since 1.7 that exception leaves the handler
    // (`onAPIError.throw`) instead of answering 500. The entrance holds the
    // identify step either way; the fault is written folded (ADR-0247).
    logServerError(error);
    return failed;
  }
  if (!response.ok) return failed;
  const payload = (await response.json().catch(() => null)) as { url?: unknown } | null;
  if (payload === null || typeof payload.url !== "string" || payload.url === "") {
    return failed;
  }
  // Only the state cookie rides along — never the JSON response's framing
  // headers (a stale content-length on the 302 would corrupt the response).
  const stateCookies = stateCookieHeaders(response);
  return { ok: true, url: payload.url, headers: stateCookies };
}
