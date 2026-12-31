import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { sso } from "@better-auth/sso";
import {
  type Database,
  getDb,
  keepStaffLoginOnlyWithRosterRow,
  staffAuthAccounts,
  staffAuthOauthAccessTokens,
  staffAuthOauthClientAssertions,
  staffAuthOauthClientResources,
  staffAuthOauthClients,
  staffAuthOauthConsents,
  staffAuthOauthRefreshTokens,
  staffAuthOauthResources,
  staffAuthPasskeys,
  staffAuthSessions,
  staffAuthSsoProviders,
  staffAuthTwoFactors,
  staffAuthUsers,
  staffAuthVerifications,
} from "@matchwire/db";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { twoFactor } from "better-auth/plugins";
import { employerOAuthScopes } from "@matchwire/schema";
import { staffClosedPaths } from "./auth-endpoints.server";
import { authLogger, logAuthServerFailure } from "./auth-logger.server";
import { orgMcpConnectUrl } from "../connections.server";
import { mcpOAuthCimd } from "./mcp-oauth-cimd.server";
import {
  MCP_OAUTH_AUTHORIZE_ENDPOINT,
  MCP_OAUTH_TOKEN_ENDPOINT,
  keepTokensAtSignOut,
  mcpOAuthAccessTokenTtl,
  mcpOAuthResource,
} from "./mcp-oauth.server";
import { creatingLogin, interactiveLogin } from "./auth-attempt.server";
import { STAFF_COUNTED_PAGE_ACTIONS, pageActionCount } from "./page-action-count.server";
import { NO_PROVIDER_TOKENS } from "./provider-tokens.server";
import { realmBeforeHook } from "./realm-before-hook.server";
import { verificationTimeForNewSession } from "./recent-verification.server";
import { requestOriginTrust } from "./request-origin.server";
import {
  type AuthRedisProvider,
  createAuthRateLimitStorage,
  isAuthCacheConfigured,
  STAFF_AUTH_KEY_NAMESPACE,
} from "./secondary-storage.server";
import { gateSamlAcsPost } from "./staff-saml.server";
import { assertNonSsoStaffSessionAllowed } from "./staff-sso-enforcement.server";
import {
  assertSsoAccountCreate,
  assertSsoAccountUpdate,
  assertSsoSessionCreate,
  currentSsoCallbackScope,
  provisionSsoUserCreate,
  runInSsoCallbackScope,
  samlAcsProviderId,
  ssoCallbackProviderId,
} from "./staff-sso.server";

/**
 * Company-staff better-auth instance (ADR-0098) — the invite-only
 * side of the two-realm split. No public sign-up (`disableSignUp` + a
 * user-create hook that refuses unanchored creations), no PERSONAL social
 * OAuth by construction (`socialProviders` never defined AND the social
 * paths are disabled), password + TOTP two-factor as the default posture,
 * passkeys as an optional addition, and a SHORT ABSOLUTE session: 12 hours
 * with refresh disabled — activity never extends a staff session.
 * Organization-IdP SSO (admin-registered; OIDC for Google Workspace /
 * Entra ID, SAML SP for any IdP by metadata paste) rides alongside:
 * sign-ins may JIT-provision through the verified-callback exception in the
 * user-create hook (see staff-sso.server.ts / staff-saml.server.ts), and
 * such sessions carry `ssoProviderId` — the organization 2FA gate treats
 * them as satisfied, MFA being the IdP's job.
 */

export const STAFF_AUTH_BASE_PATH = "/api/org-auth";
export const STAFF_COOKIE_PREFIX = "mw-staff";
/** 12 hours, ABSOLUTE (disableSessionRefresh) — a workday, not a month. */
export const STAFF_SESSION_EXPIRES_IN = 60 * 60 * 12;

/**
 * Staff MCP OAuth surfaces — the candidate constants' symmetric
 * twins under `/org`. The consent screen and the login-resume trampoline are
 * app routes; `@better-auth/mcp` owns the protocol endpoints under
 * `/api/org-auth/oauth2/*`. Shared as constants so the route table, the
 * interceptors in `routes/api-org-auth.tsx`, and the plugin config cannot
 * drift apart.
 */
export const STAFF_MCP_OAUTH_CONSENT_PAGE = "/org/oauth/consent";
export const STAFF_MCP_OAUTH_AUTHORIZE_RESUME_PAGE = "/org/oauth/authorize";
export const STAFF_MCP_OAUTH_AUTHORIZE_PATH = `${STAFF_AUTH_BASE_PATH}${MCP_OAUTH_AUTHORIZE_ENDPOINT}`;
export const STAFF_MCP_OAUTH_TOKEN_PATH = `${STAFF_AUTH_BASE_PATH}${MCP_OAUTH_TOKEN_ENDPOINT}`;
/** The plugin's login fallback — ONE source. */
export const STAFF_MCP_OAUTH_LOGIN_PAGE = "/org/signin";
/** The authenticator-app label — the plugin's `issuer`, and the registration's otpauth URI. */
export const STAFF_TWO_FACTOR_ISSUER = "matchwire";

export interface StaffAuthEnv {
  NODE_ENV?: string;
  MW_AUTH_SECRET_STAFF?: string;
  MW_MCP_OAUTH_ACCESS_TOKEN_TTL_S?: string;
  MW_PUBLIC_BACKEND_URL?: string;
  MW_BACKEND_PORT?: string;
  MW_SMTP_URL?: string;
  MW_SMTP_FROM?: string;
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
}

/** Realm-scoped secret — independent from the candidate realm's. */
export function resolveStaffAuthSecret(env: StaffAuthEnv): string {
  const secret = env.MW_AUTH_SECRET_STAFF;
  if (secret !== undefined && secret !== "") return secret;
  if (env.NODE_ENV === "production") {
    throw new Error(
      "MW_AUTH_SECRET_STAFF is required in production (openssl rand -hex 32) — " +
        "the staff auth realm refuses a fallback secret outside dev.",
    );
  }
  return "mw-dev-staff-auth-secret";
}

// Boot-time fail-fast matches the candidate realm.
if (process.env.NODE_ENV === "production") {
  resolveStaffAuthSecret(process.env);
}

/** Options as a pure function (the candidateAuthOptions testing posture). */
export function staffAuthOptions(
  db: Database,
  env: StaffAuthEnv = process.env,
  redis?: AuthRedisProvider,
): BetterAuthOptions {
  const cacheOn = isAuthCacheConfigured(env);
  return {
    appName: "matchwire",
    basePath: STAFF_AUTH_BASE_PATH,
    secret: resolveStaffAuthSecret(env),
    telemetry: { enabled: false },
    // Request-derived same-origin trust — the SAME shared helper as the
    // candidate realm (see the note there and request-origin.server.ts).
    trustedOrigins: requestOriginTrust,
    // Same error posture as the candidate realm (see the note there).
    onAPIError: { throw: true },
    logger: authLogger,
    database: drizzleAdapterForStaff(db),
    advanced: {
      cookiePrefix: STAFF_COOKIE_PREFIX,
      database: { generateId: "uuid" },
    },
    user: {
      additionalFields: {
        personId: { type: "string", required: false, input: false },
        organizationId: { type: "string", required: false, input: false },
        // Exposed to the session for the forced-first-change
        // gate; never client input — bootstrap-admin writes it directly.
        requirePasswordChange: { type: "boolean", required: false, input: false },
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user, context) => {
            creatingLogin(context?.request);
            // Invite-only, defense in depth: this library writes a staff
            // user only when a server-side caller supplies the person and
            // organization anchors explicitly, plus the ONE exception: JIT
            // provisioning inside a verified tenant-IdP SSO callback, which
            // verifies the IdP response and supplies the anchors itself.
            // Anything else is refused; there is no open find-or-create in
            // this realm. (Invitation acceptance, registration and
            // bootstrap-admin write their logins in `@matchwire/db`, not
            // here.)
            const anchored =
              typeof (user as Record<string, unknown>).personId === "string" &&
              typeof (user as Record<string, unknown>).organizationId === "string";
            if (anchored) return;
            const scope = currentSsoCallbackScope();
            if (scope !== undefined) {
              return {
                data: (await provisionSsoUserCreate(
                  db,
                  scope.providerId,
                  user as Record<string, unknown>,
                )) as typeof user,
              };
            }
            throw new APIError("FORBIDDEN", {
              message: "staff accounts are invitation-only",
            });
          },
          after: async (user) => {
            // A login this library wrote stands only on a roster row
            // (ADR-0185). The library commits its writes one by one, so the
            // row is confirmed here, after the write: a person removed
            // between the provisioning and this point loses the login that
            // was just written. Some callbacks swallow what this throws —
            // the deleted row, not the throw, is the result.
            const { kept } = await keepStaffLoginOnlyWithRosterRow(db, { staffUserId: user.id });
            if (!kept) {
              throw new APIError("FORBIDDEN", {
                message: "this person is not a member of the organization",
              });
            }
          },
        },
      },
      account: {
        create: {
          before: async (account) => {
            // Outside an SSO callback this realm links credential accounts
            // only; inside one, the id token re-passes the claim gate (the
            // enforcement point for LINKING to an existing staff user).
            await assertSsoAccountCreate(
              db,
              currentSsoCallbackScope(),
              account as Record<string, unknown>,
            );
            return { data: NO_PROVIDER_TOKENS };
          },
        },
        update: {
          before: async (update) => {
            // A repeat SSO sign-in brings a fresh id token — re-verify it so
            // revoked workspace membership stops here.
            await assertSsoAccountUpdate(
              db,
              currentSsoCallbackScope(),
              update as Record<string, unknown>,
            );
            return { data: NO_PROVIDER_TOKENS };
          },
        },
      },
      session: {
        create: {
          // Both branches give the row its last-verified time
          // (recent-verification.server.ts), and neither stores the address
          // the library hands over: nothing reads it (ADR-0280).
          before: async (session) => {
            const scope = currentSsoCallbackScope();
            if (scope === undefined) {
              // Non-SSO issuance (password, passkey, TOTP continuation —
              // every path converges here): the "IdP only" organization
              // policy refuses every session but an admin's while an EE
              // module is loaded; community and admins pass untouched.
              await assertNonSsoStaffSessionAllowed(db, session.userId);
              return {
                data: { ...session, ...verificationTimeForNewSession(session), ipAddress: null },
              };
            }
            // An identity provider signs in the staff of its own
            // organization only; a provider that is no longer registered
            // signs in nobody.
            await assertSsoSessionCreate(db, scope, session.userId);
            // Mark IdP-authenticated sessions: the organization two-factor gate
            // treats them as satisfied (MFA delegated to the IdP's policy).
            return {
              data: {
                ...session,
                ...verificationTimeForNewSession(session),
                ssoProviderId: scope.providerId,
                ipAddress: null,
              },
            };
          },
        },
      },
    },
    session: {
      expiresIn: STAFF_SESSION_EXPIRES_IN,
      // ABSOLUTE expiry: never extended by activity.
      disableSessionRefresh: true,
      additionalFields: {
        ssoProviderId: { type: "string", required: false, input: false },
        // Written by the session-create hook and recent-verification.server.ts,
        // never client input. No `defaultValue`: the library writes a default
        // over the value a replacement session carries.
        lastVerifiedAt: { type: "date", required: false, input: false },
      },
      // Sessions and one-time verification values live in Postgres alone,
      // with or without the Upstash env pair: the login row is the one thing
      // a session read trusts (ADR-0031), so no `secondaryStorage` is wired.
    },
    emailAndPassword: {
      enabled: true,
      // Blocks /sign-up/email entirely (server-side calls included) — the
      // acceptance flow writes its account in `@matchwire/db`.
      disableSignUp: true,
      // No self-service password reset in this realm: the product
      // has no staff reset page, and a member who forgot their password is
      // re-invited by an administrator. The endpoints are closed below, so
      // no `sendResetPassword` hook exists.
    },
    // The realm's one step ahead of the library (realm-before-hook.server.ts):
    // the cross-realm password reuse ban, staff → candidate direction, among
    // its steps.
    hooks: {
      before: realmBeforeHook(db, "staff"),
    },
    // What answers over HTTP in this realm is the open list in
    // auth-endpoints.server.ts; every other endpoint the library serves is
    // closed here. No PERSONAL social OAuth, structurally: `socialProviders`
    // is never defined (the real guarantee — provider lookups 404) and the
    // entry paths are closed; the parameterized /callback/:id route cannot
    // be listed and stays covered by the absent-provider refusal. Tenant-IdP
    // SSO opens /sign-in/sso, the per-provider callbacks and SP metadata
    // only. The password-reset pair is closed whether or not SMTP is
    // configured: its mailed link carried the token in the URL
    // path (ADR-0247).
    disabledPaths: staffClosedPaths(),
    // Built-in limiter, same posture as the candidate realm (see the note
    // there): shared Redis counters when the Upstash env pair is set,
    // per-instance memory otherwise — under the staff-scoped namespace,
    // never shared with the candidate realm's (ADR-0098).
    rateLimit: {
      enabled: env.NODE_ENV === "production",
      ...(cacheOn
        ? { customStorage: createAuthRateLimitStorage(STAFF_AUTH_KEY_NAMESPACE, redis) }
        : {}),
    },
    plugins: [
      twoFactor({ issuer: STAFF_TWO_FACTOR_ISSUER }),
      // The password change calls the library directly and is counted by
      // the router through this endpoint.
      pageActionCount(STAFF_COUNTED_PAGE_ACTIONS),
      // Passkeys (2026-07-06 spec-approval amendment): optional sign-in
      // method registered by an ALREADY-authenticated staff member — never a
      // way around the invitation gate. rpID/origin derive from the request
      // (single-host self-host posture; BETTER_AUTH_URL pins them when a
      // proxy hides the public origin).
      passkey({ rpName: "matchwire" }),
      // Organization-IdP SSO (ADR-0098's reserved mount): OIDC and
      // SAML SP — protocol-neutral login, both core.
      sso({
        // Safe HERE because provider registration is closed to clients
        // (management paths disabled; registration is a server-side
        // org-admin action) — the flag's documented precondition. It maps
        // the IdP's verified-email claim onto the user payload, where the
        // create hook REQUIRES it; without the flag the hook could never
        // see the claim and JIT would fail closed.
        trustEmailVerified: true,
        saml: {
          // Assertions without NotBefore/NotOnOrAfter are refused, not just
          // logged (the bundled default only warns). Skew/size caps stay at
          // the bundled defaults.
          requireTimestamps: true,
          // DELIBERATELY not set:
          // - `allowIdpInitiated` — the plugin's default already refuses an
          //   unsolicited response, and handleStaffAuthRequest correlates
          //   each ACS post against the stored AuthnRequest record before
          //   the plugin runs (gateSamlAcsPost).
          // - `enableSingleLogout` — the SLO surfaces fail closed without it.
        },
      }),
      // OAuth 2.1 authorization server for the employer MCP endpoint
      // (ADR-0175; `@better-auth/mcp` over the 1.7 oauth-provider): PKCE-required code flow +
      // RFC 7591 dynamic client
      // registration over the staff login realm — the candidate plugin's
      // symmetric twin, option for option (the reasons sit beside the
      // candidate config). The scope vocabulary is the employer allowlist
      // (census-pinned derivation, ADR-0175 R3) plus `offline_access`; no
      // governance code rides here — SSO enforcement, TOTP, and the 12h
      // absolute session all bind at SESSION issuance, and authorization
      // only ever passes through a session (ADR-0175 R4). The session's end
      // does not end an MCP connection, and neither does a sign-out
      // (`keepTokensAtSignOut`): the refresh token (`offline_access`) carries
      // the connection into the next day. Consent is enforced for EVERY
      // authorization by the `/api/org-auth/oauth2/authorize` interceptor in
      // routes/api-org-auth.tsx; `loginPage` is the plugin's own fallback.
      // Unconditional like the candidate realm's: connect-time authorization
      // must not depend on SMTP.
      keepTokensAtSignOut(
        mcp({
          loginPage: STAFF_MCP_OAUTH_LOGIN_PAGE,
          consentPage: STAFF_MCP_OAUTH_CONSENT_PAGE,
          resource: mcpOAuthResource(orgMcpConnectUrl(env), "/mcp/org", env),
          scopes: [...employerOAuthScopes(), "offline_access"],
          grantTypes: ["authorization_code", "refresh_token"],
          clientRegistrationRequirePKCE: true,
          clientRegistrationDefaultApplicationType: "infer",
          allowDynamicClientRegistration: true,
          allowUnauthenticatedClientRegistration: true,
          enforcePerClientResources: false,
          disableJwtPlugin: true,
          storeTokens: "hashed",
          accessTokenExpiresIn: mcpOAuthAccessTokenTtl(env),
          refreshTokenReuseInterval: 0,
        }),
      ),
      // Client ID Metadata Documents beside the registration above — the
      // candidate realm's twin, its own instance (own document cache and
      // fetch budgets); directly AFTER `mcp()` for the same reason.
      mcpOAuthCimd(),
      interactiveLogin("staff"),
    ],
  };
}

/**
 * Schema mapping — the plugin model names must match these keys. Exported so
 * the config test pins the staff_auth_* tables (including the MCP OAuth
 * plugin tables) against silent drift.
 */
export const STAFF_AUTH_DRIZZLE_SCHEMA = {
  user: staffAuthUsers,
  session: staffAuthSessions,
  account: staffAuthAccounts,
  verification: staffAuthVerifications,
  twoFactor: staffAuthTwoFactors,
  passkey: staffAuthPasskeys,
  ssoProvider: staffAuthSsoProviders,
  // Keep staff credentials isolated in the staff OAuth tables.
  oauthClient: staffAuthOauthClients,
  oauthAccessToken: staffAuthOauthAccessTokens,
  oauthRefreshToken: staffAuthOauthRefreshTokens,
  oauthConsent: staffAuthOauthConsents,
  oauthResource: staffAuthOauthResources,
  oauthClientResource: staffAuthOauthClientResources,
  oauthClientAssertion: staffAuthOauthClientAssertions,
} as const;

/** The adapter over that mapping, wrapped with the SAML read decoration. */
function drizzleAdapterForStaff(db: Database) {
  const base = drizzleAdapter(db, {
    provider: "pg",
    schema: STAFF_AUTH_DRIZZLE_SCHEMA,
  });
  return (options: BetterAuthOptions) => withSamlDomainTrust(base(options));
}

type StaffAdapter = ReturnType<ReturnType<typeof drizzleAdapter>>;

/**
 * SAML provider rows read back with `domainVerified: true`. ADR-0098 defines
 * "domain-verified" for this realm as IdP-response verification — for SAML
 * that is the signed assertion plus the EXACT registered-domain email gate
 * the account hooks enforce — and the plugin's linking trust keys off this
 * flag. The plugin reads a SAML sign-in's `emailVerified` only from an
 * attribute that the provider's mapping names, and matchwire names none, so
 * it is always false. Without the flag a verified SAML sign-in could never
 * attach to an existing invited staff user. There is no table column — the
 * flag is synthesized on read, ONLY for rows carrying a `saml_config`; OIDC
 * rows are untouched (their linking trust rides the verified-email claim),
 * and the plugin's `domainVerification` feature stays off.
 *
 * This replaces the two reads on the adapter it receives and returns that same
 * object, never a copy:
 * - better-auth looks up its check of the drizzle tables by the adapter object.
 *   For a copy it finds no check, and a missing column goes unnoticed.
 * - The adapter has no native transactions, so a transaction's callback gets
 *   this same object, with the replaced reads. An override of `transaction`
 *   would replace them once more on every call.
 * - The flag must be there inside a transaction too: at the end of a sign-in
 *   the plugin reads the provider again in one, and refuses if the flag differs
 *   from its first read.
 */
function withSamlDomainTrust(adapter: StaffAdapter): StaffAdapter {
  const decorate = <T>(model: string, row: T): T => {
    if (model !== "ssoProvider" || row === null || typeof row !== "object") return row;
    const samlConfig = (row as { samlConfig?: unknown }).samlConfig;
    if (samlConfig === null || samlConfig === undefined) return row;
    return { ...row, domainVerified: true };
  };
  const { findOne, findMany } = adapter;
  // The casts restate the interface's per-call generics, unchanged.
  adapter.findOne = (async (data: { model: string }) =>
    decorate(data.model, await findOne(data as never))) as StaffAdapter["findOne"];
  adapter.findMany = (async (data: { model: string }) =>
    (await findMany(data as never)).map((row: unknown) =>
      decorate(data.model, row),
    )) as StaffAdapter["findMany"];
  return adapter;
}

/** Build a staff-realm instance over an explicit db (tests use this). */
export function makeStaffAuth(
  db: Database,
  env: StaffAuthEnv = process.env,
  redis?: AuthRedisProvider,
) {
  return betterAuth(staffAuthOptions(db, env, redis));
}

export type StaffAuth = ReturnType<typeof makeStaffAuth>;

let cached: StaffAuth | undefined;

/** The app's staff-realm instance, lazily bound to `getDb()`. */
export function getStaffAuth(): StaffAuth {
  cached ??= makeStaffAuth(getDb());
  return cached;
}

/**
 * The /api/org-auth mount entry. better-auth never threads the endpoint
 * context into database hooks, so SSO-callback requests are wrapped in an
 * AsyncLocalStorage scope here — the one signal that lets the create hooks
 * distinguish "verified IdP callback" from any other write path. SAML ACS
 * posts additionally pass the SP-initiated correlation gate first (see
 * gateSamlAcsPost).
 * (`auth` is injectable so integration tests drive the SAME wrapper over a
 * test-scoped instance.)
 */
export async function handleStaffAuthRequest(
  request: Request,
  auth: StaffAuth = getStaffAuth(),
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  // Every answer the library gives passes through `logAuthServerFailure`: a
  // 5xx it shaped is written as one folded record (the library itself writes
  // nothing for it under `onAPIError.throw`).
  const delegate = async (delegated: Request) =>
    logAuthServerFailure("staff", delegated, await auth.handler(delegated));
  const samlProviderId = samlAcsProviderId(pathname);
  if (samlProviderId !== undefined) {
    // EVERY method on a matched ACS path goes through the gate — nothing may
    // reach the plugin's response pipeline without passing the SP-initiated
    // correlation.
    const gate = await gateSamlAcsPost(auth, request, samlProviderId);
    if (gate.kind === "refuse") return gate.response;
    return runInSsoCallbackScope(samlProviderId, () => delegate(gate.request));
  }
  const providerId = ssoCallbackProviderId(pathname);
  if (providerId === undefined) return delegate(request);
  return runInSsoCallbackScope(providerId, () => delegate(request));
}
