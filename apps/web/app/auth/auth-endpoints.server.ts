/**
 * Which of the auth library's endpoints answer over HTTP (ADR-0098). An
 * endpoint answers only while it is in the realm's open list, with the
 * reason it is there; everything else the library serves is in the realm's
 * closed list (`disabledPaths`) and answers 404. The product's own
 * server-side calls (`auth.api.*`) never pass through that list.
 *
 * The library matches a closed row against the request's pathname as a
 * literal string, so a row spelled differently from the endpoint closes
 * nothing, and a parameterized path cannot be listed at all. The census
 * test beside this file builds each realm in every configuration and
 * requires every endpoint the library serves to be in exactly one of the
 * two lists here.
 */

/** Closed in both realms, in every configuration. */
export const SHARED_CLOSED_PATHS = [
  // The account row and the session: the product writes them server-side.
  "/update-user",
  "/update-session",
  "/change-password",
  "/verify-password",
  "/change-email",
  "/delete-user",
  "/delete-user/callback",
  "/list-sessions",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  // Linked sign-in methods and the tokens a provider issued.
  "/list-accounts",
  "/unlink-account",
  "/account-info",
  "/refresh-token",
  "/get-access-token",
  "/sign-in/social",
  "/link-social",
  // Mail the product asks for server-side, and the reset it applies there.
  "/send-verification-email",
  "/request-password-reset",
  "/reset-password",
  // The second factor: enrolment, challenge and removal run in the
  // product's own actions.
  "/two-factor/enable",
  "/two-factor/disable",
  "/two-factor/generate-backup-codes",
  "/two-factor/get-totp-uri",
  "/two-factor/send-otp",
  "/two-factor/verify-otp",
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
  // Passkeys: the browser registers and signs in; the product lists and
  // deletes server-side, and names none.
  "/passkey/update-passkey",
  "/passkey/delete-passkey",
  "/passkey/list-user-passkeys",
  // OAuth client and consent management: an MCP client registers through
  // the public registration endpoint, and a connection is ended through the
  // product's own action.
  "/oauth2/create-client",
  "/oauth2/get-client",
  "/oauth2/get-clients",
  "/oauth2/update-client",
  "/oauth2/delete-client",
  "/oauth2/client/rotate-secret",
  "/oauth2/client/rotate-keys",
  "/oauth2/public-client",
  "/oauth2/public-client-prelogin",
  "/oauth2/get-consent",
  "/oauth2/get-consents",
  "/oauth2/update-consent",
  "/oauth2/delete-consent",
  "/oauth2/continue",
  "/oauth2/userinfo",
  "/oauth2/end-session",
  "/oauth2/end-session/confirm",
  // The OAuth plugin's own metadata document. Each realm serves one document,
  // the product's own route at the RFC 8414 address of the realm's issuer.
  "/.well-known/oauth-authorization-server",
  "/ok",
] as const;

/**
 * Closed rows that a request hook of the OAuth plugin answers, not the
 * router: the router's table marks the endpoint of that path server-only, so
 * the census does not count it as served. The library reads the closed list
 * before it runs any plugin's request hook, so the row closes the document.
 */
export const CLOSED_PATHS_SERVED_BY_REQUEST_HOOK = [
  "/.well-known/oauth-authorization-server",
] as const;

/** The mailed verification link's landing; open only where mail is sent. */
const VERIFY_EMAIL_PATH = "/verify-email";

/**
 * Management endpoints of the sso plugin (ADR-0098: registration is a
 * server-side org-admin path), and the shared-redirect variant of the
 * callback — unused, since no `redirectURI` option is set, so only
 * `/sso/callback/:providerId` lives.
 */
export const STAFF_SSO_DISABLED_PATHS = [
  "/sso/register",
  "/sso/providers",
  "/sso/get-provider",
  "/sso/update-provider",
  "/sso/delete-provider",
  "/sso/callback",
] as const;

/**
 * Closed rows the library does not serve in this configuration: the sso
 * plugin mounts them only with its `domainVerification` option, which this
 * realm leaves off. They stay listed so that turning the option on opens
 * nothing.
 */
export const STAFF_CLOSED_PATHS_NOT_SERVED = [
  "/sso/request-domain-verification",
  "/sso/verify-domain",
] as const;

/** The candidate realm's closed list. `mailer`: whether SMTP is configured. */
export function candidateClosedPaths(mailer: boolean): string[] {
  return [...SHARED_CLOSED_PATHS, ...(mailer ? [] : [VERIFY_EMAIL_PATH])];
}

/** The staff realm's closed list — the same with and without SMTP. */
export function staffClosedPaths(): string[] {
  return [
    ...SHARED_CLOSED_PATHS,
    VERIFY_EMAIL_PATH,
    ...STAFF_SSO_DISABLED_PATHS,
    ...STAFF_CLOSED_PATHS_NOT_SERVED,
  ];
}

/** Why an endpoint answers over HTTP. One reason per endpoint. */
export type OpenEndpointReason =
  /** The product's own page script sends to it. */
  | "browser"
  /** A link in a mail the product sent lands on it. */
  | "mail-link"
  /** The organization's identity provider, or a social provider, returns to it. */
  | "identity-provider"
  /** An MCP client speaks the OAuth protocol to it. */
  | "mcp-client"
  /** The product's server builds a request and hands it to the endpoint. */
  | "product-handoff"
  /** The library redirects its own failures to it. */
  | "library-redirect"
  /** Unused, but parameterized — it cannot be listed; the library refuses it itself. */
  | "parameterized-unused"
  /**
   * The session read, sign-out and the staff realm's sign-up, which
   * refuses: they take what the product's forms take, and the repository's
   * tests and instruments send to them directly.
   */
  | "direct-http";

const BOTH_REALMS_OPEN = {
  "/passkey/generate-register-options": "browser",
  "/passkey/verify-registration": "browser",
  "/passkey/generate-authenticate-options": "browser",
  "/passkey/verify-authentication": "browser",
  "/oauth2/authorize": "browser",
  "/oauth2/consent": "product-handoff",
  "/oauth2/token": "mcp-client",
  "/oauth2/register": "mcp-client",
  "/oauth2/revoke": "mcp-client",
  "/oauth2/introspect": "mcp-client",
  "/error": "library-redirect",
  // The password forms of the two sign-in pages hand their request here.
  "/sign-in/email": "product-handoff",
  "/get-session": "direct-http",
  "/sign-out": "direct-http",
  // Counts the password change of the realm's pages and does nothing else
  // (page-action-count.server.ts). The real `/change-password` stays closed.
  "/page-action/change-password": "product-handoff",
} as const satisfies Record<string, OpenEndpointReason>;

/** The candidate realm's open endpoints. `mailer`: whether SMTP is configured. */
export function candidateOpenEndpoints(mailer: boolean): Record<string, OpenEndpointReason> {
  return {
    ...BOTH_REALMS_OPEN,
    // The sign-up form of `/signin` hands its request here.
    "/sign-up/email": "product-handoff",
    // Count the reset and the two mail requests of the candidate pages and
    // do nothing else. The real endpoints stay closed.
    "/page-action/reset-password": "product-handoff",
    "/page-action/send-verification-email": "product-handoff",
    "/page-action/request-password-reset": "product-handoff",
    "/callback/:id": "identity-provider",
    // Links mailed before the reset link moved to the product's own page
    // stay valid for their hour.
    "/reset-password/:token": "mail-link",
    ...(mailer
      ? {
          [VERIFY_EMAIL_PATH]: "mail-link",
          "/magic-link/verify": "mail-link",
          "/sign-in/magic-link": "product-handoff",
        }
      : {}),
  };
}

/** The staff realm's open endpoints — the same with and without SMTP. */
export function staffOpenEndpoints(): Record<string, OpenEndpointReason> {
  return {
    ...BOTH_REALMS_OPEN,
    // Invitation-only: the endpoint refuses, and no page hands to it.
    "/sign-up/email": "direct-http",
    "/callback/:id": "parameterized-unused",
    "/reset-password/:token": "parameterized-unused",
    "/sign-in/sso": "product-handoff",
    "/sso/callback/:providerId": "identity-provider",
    "/sso/saml2/sp/acs/:providerId": "identity-provider",
    "/sso/saml2/sp/metadata": "identity-provider",
    "/sso/saml2/sp/slo/:providerId": "parameterized-unused",
    "/sso/saml2/logout/:providerId": "parameterized-unused",
  };
}
