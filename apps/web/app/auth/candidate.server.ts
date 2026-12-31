import { beginAccountOperation, finishCandidateRegistration } from "./account-operation.server";
import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import {
  candidateAuthAccounts,
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClientAssertions,
  candidateAuthOauthClientResources,
  candidateAuthOauthClients,
  candidateAuthOauthConsents,
  candidateAuthOauthRefreshTokens,
  candidateAuthOauthResources,
  candidateAuthPasskeys,
  candidateAuthSessions,
  candidateAuthTwoFactors,
  candidateAuthUsers,
  candidateAuthVerifications,
  type Database,
  getDb,
} from "@matchwire/db";
import { candidateOAuthScopes, DEFAULT_LOCALE } from "@matchwire/schema";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { magicLink, twoFactor } from "better-auth/plugins";
import { resolveCandidateAuthSecret } from "./candidate-auth-secret.server";
import { resolveLocale, resolvePersistentLocale } from "../i18n/locale";
import { findOrCreatePerson } from "../profile.server";
import { candidateClosedPaths } from "./auth-endpoints.server";
import { authLogger } from "./auth-logger.server";
import { renderAuthMail } from "./auth-mail-renderer.server";
import { candidateTwoFactorContinuation } from "./candidate-two-factor-continuation.server";
import { CANDIDATE_COUNTED_PAGE_ACTIONS, pageActionCount } from "./page-action-count.server";
import {
  CANDIDATE_SMS_OTP_MAX_ATTEMPTS,
  CANDIDATE_SMS_OTP_PERIOD_MINUTES,
  sendCandidateTwoFactorSms,
} from "./candidate-two-factor-sms.server";
import {
  EMAIL_SUBADDRESS_BANNED_CODE,
  EMAIL_SUBADDRESS_BANNED_MESSAGE,
  isEmailSubaddressBanEnabled,
  isSubaddressedEmail,
} from "./email-subaddress.server";
import { isMailerConfigured, type SendAuthMail, sendAuthMail } from "./mailer.server";
import { mcpConnectUrl } from "../connections.server";
import { mcpOAuthCimd } from "./mcp-oauth-cimd.server";
import {
  MCP_OAUTH_AUTHORIZE_ENDPOINT,
  MCP_OAUTH_TOKEN_ENDPOINT,
  keepTokensAtSignOut,
  mcpOAuthAccessTokenTtl,
  mcpOAuthResource,
} from "./mcp-oauth.server";
import { creatingLogin, interactiveLogin } from "./auth-attempt.server";
import { NO_PROVIDER_TOKENS } from "./provider-tokens.server";
import { realmBeforeHook } from "./realm-before-hook.server";
import { verificationTimeForNewSession } from "./recent-verification.server";
import { publicOriginFromRequest, requestOriginTrust } from "./request-origin.server";
import { existingAccountSignInPath } from "./signup-continuation.server";
import {
  type AuthRedisProvider,
  CANDIDATE_AUTH_KEY_NAMESPACE,
  createAuthRateLimitStorage,
  isAuthCacheConfigured,
} from "./secondary-storage.server";

/**
 * Candidate-realm better-auth instance (ADR-0098) — the B2C side of
 * the two-realm split. Email+password is always on (open sign-up anchored
 * on a service-global person, at any organization count ≥ 1;
 * magic link / email verification / password reset activate only when SMTP
 * is configured; OAuth providers only when their env pair is set. The
 * staff realm is a SEPARATE instance over `staff_auth_*` tables — the two
 * never share credential storage, cookies, or secrets.
 */

export const CANDIDATE_AUTH_BASE_PATH = "/api/auth";
export const CANDIDATE_COOKIE_PREFIX = "mw-cand";
/** 30 days — dev-grade parity; rolling refresh at most daily. */
export const CANDIDATE_SESSION_EXPIRES_IN = 60 * 60 * 24 * 30;
export const CANDIDATE_SESSION_UPDATE_AGE = 60 * 60 * 24;

export interface CandidateAuthEnv {
  NODE_ENV?: string;
  MW_AUTH_SECRET_CANDIDATE?: string;
  MW_EMAIL_SUBADDRESS_BAN?: string;
  MW_MCP_OAUTH_ACCESS_TOKEN_TTL_S?: string;
  MW_PUBLIC_BACKEND_URL?: string;
  MW_BACKEND_PORT?: string;
  MW_SMTP_URL?: string;
  MW_SMTP_FROM?: string;
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
  MW_OAUTH_GOOGLE_CLIENT_ID?: string;
  MW_OAUTH_GOOGLE_CLIENT_SECRET?: string;
  MW_OAUTH_FACEBOOK_CLIENT_ID?: string;
  MW_OAUTH_FACEBOOK_CLIENT_SECRET?: string;
  MW_OAUTH_LINKEDIN_CLIENT_ID?: string;
  MW_OAUTH_LINKEDIN_CLIENT_SECRET?: string;
}

function authMailLocale(request?: Request) {
  return request === undefined ? DEFAULT_LOCALE : resolveLocale(request);
}

/**
 * The password-reset link the mail carries: the app's own `/reset-password`
 * page with the token in the QUERY, never the auth library's
 * `/api/auth/reset-password/<token>` hop. The library's link puts the token in
 * the URL path, which the hosting platform's edge HTTP log keeps for as long
 * as it keeps the log (ADR-0247); its GET only looked the token up and
 * redirected to the page with `?token=` anyway, so the page does that peek
 * itself. The origin is the library's (`BETTER_AUTH_URL`, the public-origin
 * pin), and the landing is the `redirectTo` the request chose (the page plus
 * the `returnTo` it carries) — a `redirectTo` that would leave the origin
 * falls back to the bare page. The library's path GET stays mounted for the
 * links mailed before this change, for their one-hour validity.
 */
export function candidateResetLink(libraryUrl: string, token: string): string {
  const source = new URL(libraryUrl);
  const landing = new URL(
    source.searchParams.get("callbackURL") || "/reset-password",
    source.origin,
  );
  if (landing.origin !== source.origin) {
    return candidateResetLink(`${source.origin}/`, token);
  }
  landing.searchParams.set("token", token);
  return landing.toString();
}

// Realm-scoped secret resolution lives in its own dependency-free module
// (candidate-auth-secret.server.ts) so cookie-signing modules need not
// import this whole file; re-exported here to keep the public surface.
export { resolveCandidateAuthSecret } from "./candidate-auth-secret.server";

// Boot-time fail-fast: production refuses to start without a realm secret. Route modules are
// statically imported when the production server bundle loads, so resolving
// the secret here makes a half-configured deploy die at boot — not on the
// first session-touching request behind a green healthcheck. Build/dev/test
// never enter this branch.
if (process.env.NODE_ENV === "production") {
  resolveCandidateAuthSecret(process.env);
}

/**
 * MCP OAuth surfaces. The consent screen and the login-resume
 * trampoline are app routes; `@better-auth/mcp` owns the protocol endpoints
 * under `/api/auth/oauth2/*`. Shared as constants so the route
 * table, the interceptors in `routes/api-auth.tsx`, the trampoline and the
 * plugin config cannot drift apart.
 */
export const MCP_OAUTH_CONSENT_PAGE = "/oauth/consent";
export const MCP_OAUTH_AUTHORIZE_RESUME_PAGE = "/oauth/authorize";
export const MCP_OAUTH_AUTHORIZE_PATH = `${CANDIDATE_AUTH_BASE_PATH}${MCP_OAUTH_AUTHORIZE_ENDPOINT}`;
export const MCP_OAUTH_TOKEN_PATH = `${CANDIDATE_AUTH_BASE_PATH}${MCP_OAUTH_TOKEN_ENDPOINT}`;
/** The plugin's login fallback — ONE source. */
const MCP_OAUTH_LOGIN_PAGE = "/signin";

/** Google OAuth exists on the candidate instance only when its env pair is set. */
export function isGoogleOAuthConfigured(env: CandidateAuthEnv = process.env): boolean {
  return Boolean(env.MW_OAUTH_GOOGLE_CLIENT_ID) && Boolean(env.MW_OAUTH_GOOGLE_CLIENT_SECRET);
}

/** Facebook OAuth exists on the candidate instance only when its env pair is set. */
export function isFacebookOAuthConfigured(env: CandidateAuthEnv = process.env): boolean {
  return Boolean(env.MW_OAUTH_FACEBOOK_CLIENT_ID) && Boolean(env.MW_OAUTH_FACEBOOK_CLIENT_SECRET);
}

/** LinkedIn OAuth exists on the candidate instance only when its env pair is set. */
export function isLinkedInOAuthConfigured(env: CandidateAuthEnv = process.env): boolean {
  return Boolean(env.MW_OAUTH_LINKEDIN_CLIENT_ID) && Boolean(env.MW_OAUTH_LINKEDIN_CLIENT_SECRET);
}

/**
 * Per-provider env gate: a provider key exists only while its pair is set.
 * `prompt` rides only on google — the other providers have no prompt
 * forwarding path in better-auth 1.6.23, so account selection stays with
 * each IdP's own session UI (docs/decisions/0098).
 */
function candidateSocialProviders(
  env: CandidateAuthEnv,
): NonNullable<BetterAuthOptions["socialProviders"]> {
  return {
    ...(isGoogleOAuthConfigured(env)
      ? {
          google: {
            clientId: env.MW_OAUTH_GOOGLE_CLIENT_ID as string,
            clientSecret: env.MW_OAUTH_GOOGLE_CLIENT_SECRET as string,
            // Never silently ride the browser's ambient Google session.
            prompt: "select_account" as const,
          },
        }
      : {}),
    ...(isFacebookOAuthConfigured(env)
      ? {
          facebook: {
            clientId: env.MW_OAUTH_FACEBOOK_CLIENT_ID as string,
            clientSecret: env.MW_OAUTH_FACEBOOK_CLIENT_SECRET as string,
          },
        }
      : {}),
    ...(isLinkedInOAuthConfigured(env)
      ? {
          linkedin: {
            clientId: env.MW_OAUTH_LINKEDIN_CLIENT_ID as string,
            clientSecret: env.MW_OAUTH_LINKEDIN_CLIENT_SECRET as string,
          },
        }
      : {}),
  };
}

/**
 * Schema mapping — the plugin model names must match these keys. Exported so
 * the config test pins the candidate_auth_* tables (including the twoFactor
 * and passkey plugin tables) against silent drift.
 */
export const CANDIDATE_AUTH_DRIZZLE_SCHEMA = {
  user: candidateAuthUsers,
  session: candidateAuthSessions,
  account: candidateAuthAccounts,
  verification: candidateAuthVerifications,
  // Resolve candidate credentials only against the candidate OAuth tables.
  oauthClient: candidateAuthOauthClients,
  oauthAccessToken: candidateAuthOauthAccessTokens,
  oauthRefreshToken: candidateAuthOauthRefreshTokens,
  oauthConsent: candidateAuthOauthConsents,
  oauthResource: candidateAuthOauthResources,
  oauthClientResource: candidateAuthOauthClientResources,
  oauthClientAssertion: candidateAuthOauthClientAssertions,
  // Candidate-chosen second factors (ADR-0161).
  twoFactor: candidateAuthTwoFactors,
  passkey: candidateAuthPasskeys,
} as const;

/**
 * Options as a pure function of (db, env, mail seam) so the config itself is
 * unit-testable: cookie prefix / TTLs / SMTP-conditional flows / structural
 * OAuth absence are assertions on this object, not on a live server.
 */
export function candidateAuthOptions(
  db: Database,
  env: CandidateAuthEnv = process.env,
  sendMail: SendAuthMail = sendAuthMail,
  redis?: AuthRedisProvider,
): BetterAuthOptions {
  const mailer = isMailerConfigured(env);
  const socialProviders = candidateSocialProviders(env);
  const cacheOn = isAuthCacheConfigured(env);
  return {
    appName: "matchwire",
    basePath: CANDIDATE_AUTH_BASE_PATH,
    secret: resolveCandidateAuthSecret(env),
    telemetry: { enabled: false },
    // OAuth state is single-use. If the browser disconnects after the
    // callback consumes it and then retries the same URL, better-auth can no
    // longer recover the flow-local errorCallbackURL from the missing state.
    // Keep that pre-state failure inside the candidate realm instead of
    // falling through the production default (`/?error=…`). /signin maps the
    // closed known-code set to catalog copy and never renders raw input.
    // `throw`: an exception the library did not shape as an `APIError`
    // leaves the handler and reaches stderr through the web server's error
    // writer, which writes a failed statement without its parameters
    // (error-log.server.ts, ADR-0247); the library's own rendering printed
    // them, and since 1.7 an `onError` hook can neither stop that print nor
    // answer the request itself. `APIError`s still become their responses.
    onAPIError: { errorURL: "/signin", throw: true },
    logger: authLogger,
    // Request-derived same-origin trust: the /signin action forwards
    // the browser request into the server API, and better-auth's form CSRF
    // check would 403 it without BETTER_AUTH_URL. A FUNCTION here is
    // evaluated per request on both better-auth paths and MERGED with the
    // init-time list, so a configured pin stays trusted. Cross-site Origins
    // still 403 — see request-origin.server.ts.
    trustedOrigins: requestOriginTrust,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: CANDIDATE_AUTH_DRIZZLE_SCHEMA,
    }),
    advanced: {
      cookiePrefix: CANDIDATE_COOKIE_PREFIX,
      database: { generateId: "uuid" },
    },
    user: {
      additionalFields: {
        // Set by the user-create hook below — never client input.
        personId: { type: "string", required: false, input: false },
      },
    },
    // Implicit same-email linking trusts only providers whose email claim
    // is always verifiable; every other linking knob stays at better-auth's
    // defaults. Policy and rationale: docs/decisions/0098.
    account: {
      accountLinking: { trustedProviders: ["google", "linkedin"] },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user, context) => {
            creatingLogin(context?.request);
            // Env-gated subaddress ban (ADR-0127): user CREATION is the one
            // choke all three self-serve entrances (email+password, social
            // first registration, magic-link first registration) pass
            // through, and sign-in of an existing user never enters it —
            // refusing here bans new `+` identities without locking out
            // grandfathered ones or building an existence oracle.
            if (isEmailSubaddressBanEnabled(env) && isSubaddressedEmail(user.email)) {
              throw new APIError("BAD_REQUEST", {
                message: EMAIL_SUBADDRESS_BANNED_MESSAGE,
                code: EMAIL_SUBADDRESS_BANNED_CODE,
              });
            }
            // Create the account before collecting legal consent at the first protected
            // page. Resolve the person by global email. Persist only a durable locale
            // choice because later mail has no request context. A temporary URL hint must
            // not change the stored preference.
            if (context?.request) beginAccountOperation(context.request, "candidate_created");
            const { personId } = await findOrCreatePerson(db, {
              email: user.email,
              locale:
                context?.request === undefined
                  ? DEFAULT_LOCALE
                  : resolvePersistentLocale(context.request),
            });
            return { data: { ...user, personId } };
          },
          after: async (user, context) => {
            if (!("rollback" in db) && typeof user.personId === "string")
              finishCandidateRegistration(user.id, user.personId, user.createdAt, context?.request);
          },
        },
      },
      account: {
        create: { before: async () => ({ data: NO_PROVIDER_TOKENS }) },
        update: { before: async () => ({ data: NO_PROVIDER_TOKENS }) },
      },
      session: {
        create: {
          // Every session row starts with its last-verified time
          // (recent-verification.server.ts), and none stores the address the
          // library hands over: nothing reads it (ADR-0280).
          before: async (session) => ({
            data: { ...session, ...verificationTimeForNewSession(session), ipAddress: null },
          }),
        },
      },
    },
    session: {
      expiresIn: CANDIDATE_SESSION_EXPIRES_IN,
      updateAge: CANDIDATE_SESSION_UPDATE_AGE,
      // No line by the session's age: whether it is recent is the one
      // function's (docs/decisions/0273), and the realm's before-hook holds
      // passkey registration to it. No other endpoint that reads the age is
      // open (SHARED_CLOSED_PATHS).
      freshAge: 0,
      additionalFields: {
        // Written by the session-create hook and recent-verification.server.ts,
        // never client input. No `defaultValue`: the library writes a default
        // over the value a replacement session carries.
        lastVerifiedAt: { type: "date", required: false, input: false },
      },
      // Sessions and one-time verification values (magic link / reset /
      // verify tokens) live in Postgres alone, with or without the Upstash
      // env pair: the login row is the one thing a session read trusts
      // (ADR-0031), so no `secondaryStorage` is wired.
    },
    // The realm's one step ahead of the library (realm-before-hook.server.ts):
    // the cross-realm password reuse ban, candidate → staff direction
    // (sign-up included: the person may already hold a staff account), among
    // its steps.
    hooks: {
      before: realmBeforeHook(db, "candidate"),
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: mailer,
      // A stolen session must not survive the password reset that was made
      // to expel it: better-auth deletes every session inside resetPassword
      // (after the write, before any caller-side sign-in), aligning reset
      // with changePassword's fixed revokeOtherSessions posture. Set here —
      // not per-call — so every reset path is guarded, UI or not.
      revokeSessionsOnPasswordReset: true,
      ...(mailer
        ? {
            sendResetPassword: async (
              { user, url, token }: { user: { email: string }; url: string; token: string },
              request?: Request,
            ) => {
              await sendMail({
                to: user.email,
                ...renderAuthMail("candidate_password_reset", {
                  locale: authMailLocale(request),
                  url: candidateResetLink(url, token),
                }),
              });
            },
            // With requireEmailVerification on, better-auth answers a sign-up
            // for an existing address with a synthetic user and `token: null`
            // — byte-identical to a real pending-verification sign-up, so the
            // browser learns nothing (no account-enumeration oracle) and the
            // caller cannot tell either. Without this hook the person sees
            // "verification email sent" and NOTHING arrives. Mailing the
            // address (which only its owner can read) restores the dead end
            // without weakening the response. The mailed link keeps the
            // sign-up's validated deep link — read off the action's
            // request scope, since the hook sees no form field — so the person
            // returns to the same job; the browser reply is identical either way.
            onExistingUserSignUp: async (
              { user }: { user: { email: string } },
              request?: Request,
            ) => {
              // No request means no public origin, and an auth mail without a
              // working link is worse than none. Both real paths (the /signin
              // action and the mounted handler) always carry one.
              if (request === undefined) return;
              await sendMail({
                to: user.email,
                ...renderAuthMail("candidate_existing_account", {
                  locale: authMailLocale(request),
                  url: `${publicOriginFromRequest(request)}${existingAccountSignInPath()}`,
                }),
              });
            },
          }
        : {}),
    },
    ...(mailer
      ? {
          emailVerification: {
            sendOnSignUp: true,
            // Without this, a user who predates SMTP (unverified forever) is
            // refused sign-in with NO mail — a dead end; this resends the link
            // on each refused attempt, making verification self-recoverable.
            sendOnSignIn: true,
            sendVerificationEmail: async (
              {
                user,
                url,
              }: {
                user: { email: string };
                url: string;
              },
              request?: Request,
            ) => {
              await sendMail({
                to: user.email,
                ...renderAuthMail("candidate_email_verification", {
                  locale: authMailLocale(request),
                  url,
                }),
              });
            },
          },
        }
      : {}),
    // What answers over HTTP in this realm is the open list in
    // auth-endpoints.server.ts; every other endpoint the library serves is
    // closed here, with or without SMTP. The product reaches those through
    // `auth.api.*`, which this list does not gate. Without SMTP the mailed
    // verification link's landing is closed too.
    disabledPaths: candidateClosedPaths(mailer),
    // Built-in limiter on the auth surface (sign-in/up 3/10s, reset 3/60s
    // built-ins): enabled in production, off in dev/e2e (the default
    // posture, made explicit). With the Upstash env pair the counters are
    // SHARED through `customStorage` under a realm-scoped namespace (atomic
    // INCR — N instances consume one counter); without it the key
    // is ABSENT and the library counts in memory (single-instance behavior).
    rateLimit: {
      enabled: env.NODE_ENV === "production",
      ...(cacheOn
        ? { customStorage: createAuthRateLimitStorage(CANDIDATE_AUTH_KEY_NAMESPACE, redis) }
        : {}),
    },
    // Magic link only exists with a mail path: without SMTP the plugin
    // is absent and its endpoints 404. The MCP OAuth plugin is
    // unconditional — connect-time authorization must not depend on SMTP,
    // and the second-factor pair (TOTP + passkey) is equally SMTP-free by
    // design (§6.2: every candidate auth capability works on the
    // self-host floor), so all three mount unconditionally.
    plugins: [
      ...(mailer
        ? [
            magicLink({
              // The verification row stores SHA-256(token), never the token
              // (GHSA-965c-763c-88jm: with a plain store, an OAuth `state`
              // row doubles as a magic-link token). The mailed URL carries
              // the plain token; only the stored identifier changes. The
              // global `verification.storeIdentifier` stays unset, as the
              // advisory's 1.6 mitigation requires.
              storeToken: "hashed",
              sendMagicLink: async ({ email, url }, context) => {
                await sendMail({
                  to: email,
                  ...renderAuthMail("candidate_magic_link", {
                    locale: authMailLocale(context?.request),
                    url,
                  }),
                });
              },
            }),
          ]
        : []),
      // Candidates can opt into SMS without a password when their sign-in method has
      // none. Keep password confirmation for accounts with credentials and store only
      // hashed codes (ADR-0161).
      twoFactor({
        issuer: "matchwire",
        allowPasswordless: true,
        // The authenticator-app surface is the employer realm's (D-017):
        // this kills /two-factor/verify-totp, /get-totp-uri and the
        // server-only generateTOTP for the candidate realm outright —
        // enable's secret is minted but never disclosed, and the endpoint
        // that could consume it refuses with TOTP_NOT_CONFIGURED.
        totpOptions: { disable: true },
        otpOptions: {
          period: CANDIDATE_SMS_OTP_PERIOD_MINUTES,
          allowedAttempts: CANDIDATE_SMS_OTP_MAX_ATTEMPTS,
          storeOTP: "hashed",
          sendOTP: ({ user, otp }) => sendCandidateTwoFactorSms(db, user.id, otp),
        },
      }),
      passkey({ rpName: "matchwire" }),
      // The app-local continuation stage: magic-link verify and OAuth
      // callbacks defer full-session issuance until TOTP completes.
      candidateTwoFactorContinuation(),
      // The page actions that call the library directly are counted by the
      // router through these endpoints.
      pageActionCount(CANDIDATE_COUNTED_PAGE_ACTIONS),
      // OAuth 2.1 authorization server for the remote MCP endpoint (ADR-0098; `@better-auth/mcp`
      // over the 1.7 oauth-provider):
      // PKCE-required code flow + RFC 7591 dynamic client registration over
      // the candidate login realm. The scope vocabulary is the candidate
      // allowlist verbatim (ADR-0105) plus `offline_access` — employer
      // categories and the wildcard are structurally unrequestable, and a
      // scope-less request mints the whole list (a dynamic registration's
      // own allowlist defaults to it). Consent is enforced for EVERY
      // authorization by the `/api/auth/oauth2/authorize` interceptor in
      // routes/api-auth.tsx (the plugin alone would skip consent without
      // `prompt=consent`); `loginPage` is the plugin's own fallback — the
      // interceptor normally routes signed-out flows through the returnTo
      // trampoline before the plugin sees them. Tokens stay opaque
      // (`disableJwtPlugin`): the backend resolves them through the audited
      // DB read by SHA-256 (ADR-0073), so revocation and erasure are
      // immediate and no JWKS exists; the client secret store is therefore
      // the plugin's encrypted form (its hashed form needs the jwt plugin).
      // `resource` is the realm's canonical MCP URL, or the loopback floor
      // (mcpOAuthResource); one resource per realm, so the per-client link
      // table is not enforced. Registrations infer `application_type`, so a
      // loopback redirect (Claude Code, Cursor) registers as native.
      keepTokensAtSignOut(
        mcp({
          loginPage: MCP_OAUTH_LOGIN_PAGE,
          consentPage: MCP_OAUTH_CONSENT_PAGE,
          resource: mcpOAuthResource(mcpConnectUrl(env), "/mcp", env),
          scopes: [...candidateOAuthScopes(), "offline_access"],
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
      // Register discovery after `mcp()` because it extends the provider installed by
      // that plugin. Clients identified by an HTTPS metadata URL still follow normal
      // authorization.
      mcpOAuthCimd(),
      interactiveLogin("candidate"),
    ],
    // B2C OAuth is candidate-realm-only and env-gated: no env pair, no
    // provider — with no pair at all the key itself is absent, and the
    // STAFF instance never defines socialProviders.
    ...(Object.keys(socialProviders).length > 0 ? { socialProviders } : {}),
  };
}

/** Build a candidate-realm instance over an explicit db (tests use this). */
export function makeCandidateAuth(
  db: Database,
  env: CandidateAuthEnv = process.env,
  sendMail: SendAuthMail = sendAuthMail,
  redis?: AuthRedisProvider,
) {
  return betterAuth(candidateAuthOptions(db, env, sendMail, redis));
}

export type CandidateAuth = ReturnType<typeof makeCandidateAuth>;

let cached: CandidateAuth | undefined;

/** The app's candidate-realm instance, lazily bound to `getDb()`. */
export function getCandidateAuth(): CandidateAuth {
  cached ??= makeCandidateAuth(getDb());
  return cached;
}
