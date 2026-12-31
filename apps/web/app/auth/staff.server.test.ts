import {
  type Database,
  staffAuthOauthAccessTokens,
  staffAuthOauthClientAssertions,
  staffAuthOauthClientResources,
  staffAuthOauthClients,
  staffAuthOauthConsents,
  staffAuthOauthRefreshTokens,
  staffAuthOauthResources,
} from "@matchwire/db";
import { loadEdition } from "@matchwire/edition";
import { resetEditionState } from "@matchwire/edition/testing";
import { CORE_EMPLOYER_OAUTH_SCOPES } from "@matchwire/schema";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { describe, expect, it } from "vitest";
import { requestOriginTrust } from "./request-origin.server";
import {
  resolveStaffAuthSecret,
  STAFF_AUTH_BASE_PATH,
  STAFF_AUTH_DRIZZLE_SCHEMA,
  STAFF_COOKIE_PREFIX,
  STAFF_MCP_OAUTH_CONSENT_PAGE,
  STAFF_MCP_OAUTH_LOGIN_PAGE,
  STAFF_SESSION_EXPIRES_IN,
  type StaffAuthEnv,
  staffAuthOptions,
} from "./staff.server";

/**
 * DB-free config acceptance for the STAFF realm: invite-only
 * posture, structural social-OAuth absence, the 12-hour ABSOLUTE session,
 * and the plugin set (TOTP + passkey + tenant-IdP sso) are properties of
 * the options object — including the sso plugin's minimal HTTP opening
 * (/sign-in/sso + per-provider callback ONLY).
 */

const db = {} as unknown as Database;

describe("resolveStaffAuthSecret", () => {
  it("uses MW_AUTH_SECRET_STAFF, independent from the candidate secret", () => {
    expect(resolveStaffAuthSecret({ MW_AUTH_SECRET_STAFF: "staff-secret" })).toBe("staff-secret");
  });

  it("falls back only outside production; production refuses", () => {
    expect(resolveStaffAuthSecret({})).toBe("mw-dev-staff-auth-secret");
    expect(() => resolveStaffAuthSecret({ NODE_ENV: "production" })).toThrow(
      /MW_AUTH_SECRET_STAFF/,
    );
  });
});

describe("staffAuthOptions", () => {
  const options = staffAuthOptions(db, {});

  it("pins the realm constants: basePath, cookie prefix, 12h ABSOLUTE session", () => {
    expect(options.basePath).toBe(STAFF_AUTH_BASE_PATH);
    expect(STAFF_AUTH_BASE_PATH).toBe("/api/org-auth");
    expect(options.advanced?.cookiePrefix).toBe(STAFF_COOKIE_PREFIX);
    expect(STAFF_COOKIE_PREFIX).toBe("mw-staff");
    expect(options.session?.expiresIn).toBe(STAFF_SESSION_EXPIRES_IN);
    expect(STAFF_SESSION_EXPIRES_IN).toBe(60 * 60 * 12);
    // ABSOLUTE: activity never extends the session (issue acceptance).
    expect(options.session?.disableSessionRefresh).toBe(true);
    expect(options.session?.updateAge).toBeUndefined();
  });

  it("is invite-only: public sign-up disabled at the endpoint level", () => {
    expect(options.emailAndPassword?.enabled).toBe(true);
    expect(options.emailAndPassword?.disableSignUp).toBe(true);
  });

  it("has NO personal social OAuth, structurally: no socialProviders key", () => {
    expect("socialProviders" in options).toBe(false);
    expect(options.socialProviders).toBeUndefined();
  });

  it("opens tenant-IdP SSO minimally: the unserved domain-verification rows stay closed", () => {
    // The served SSO endpoints are split open/closed by the endpoint census
    // (auth-endpoints.server.test.ts). These two are served only with the sso
    // plugin's domainVerification option, so the census takes them as
    // recorded-not-served from the same constant; turning the option on must
    // open nothing.
    expect(options.disabledPaths).toEqual(
      expect.arrayContaining(["/sso/request-domain-verification", "/sso/verify-domain"]),
    );
  });

  it("configures the sso plugin for this schema: verified-flag trust, no field remap", () => {
    const ssoPlugin = options.plugins?.find((plugin) => plugin.id === "sso") as
      | { options?: { trustEmailVerified?: boolean; fields?: { organizationId?: string } } }
      | undefined;
    // trustEmailVerified is safe ONLY while registration stays closed to
    // clients (the disabledPaths above) — the JIT hook requires the claim.
    expect(ssoPlugin?.options?.trustEmailVerified).toBe(true);
    // The plugin's organizationId field lands directly in the schema's
    // organization_id column — the old organization remap must stay gone.
    expect(ssoPlugin?.options?.fields).toBeUndefined();
  });

  it("pins the SAML posture: required timestamps, no IdP-initiated flag, SLO dead", () => {
    const ssoPlugin = options.plugins?.find((plugin) => plugin.id === "sso") as
      | {
          options?: {
            saml?: {
              requireTimestamps?: boolean;
              allowIdpInitiated?: boolean;
              enableSingleLogout?: boolean;
            };
          };
        }
      | undefined;
    // R5: assertions without timestamps are refused, not just logged.
    expect(ssoPlugin?.options?.saml?.requireTimestamps).toBe(true);
    // Unset keeps the plugin's default, which refuses an unsolicited response.
    expect(ssoPlugin?.options?.saml?.allowIdpInitiated).toBeUndefined();
    // SLO endpoints fail closed while this stays unset.
    expect(ssoPlugin?.options?.saml?.enableSingleLogout).toBeUndefined();
  });

  it("marks IdP-authenticated sessions via a server-only session field", () => {
    expect(options.session?.additionalFields?.ssoProviderId).toEqual({
      type: "string",
      required: false,
      input: false,
    });
  });

  it("declares the last-verified time as a server-only session field with no default", () => {
    // A `defaultValue` would be written over the time a replacement session
    // carries over from the session it replaces.
    expect(options.session?.additionalFields?.lastVerifiedAt).toEqual({
      type: "date",
      required: false,
      input: false,
    });
  });

  it("the session-create hook gives the row its last-verified time outside a single sign-on callback", async () => {
    // Inside a callback the hook reads the provider and the login first, so
    // that branch is in staff-sso-enforcement.integration.test.ts.
    const before = options.databaseHooks?.session?.create?.before as unknown as (
      session: Record<string, unknown>,
    ) => Promise<{ data: Record<string, unknown> }>;
    const session = { userId: "user-1", token: "t" };
    const since = Date.now();
    // The community build: the organization policy has no module to ask.
    resetEditionState();
    await loadEdition({ env: {} });

    const plain = await before(session);
    expect((plain.data.lastVerifiedAt as Date).getTime()).toBeGreaterThanOrEqual(since);
    expect(plain.data).toMatchObject(session);
    expect("ssoProviderId" in plain.data).toBe(false);

    // A replacement keeps what it carries over.
    const carried = new Date(since - 3_600_000);
    expect((await before({ ...session, lastVerifiedAt: carried })).data.lastVerifiedAt).toBe(
      carried,
    );
    expect((await before({ ...session, lastVerifiedAt: null })).data.lastVerifiedAt).toBeNull();
    // The library hands over the address it read; the row keeps none.
    const addressed = { ...session, ipAddress: "198.51.100.7" };
    expect((await before(addressed)).data.ipAddress).toBeNull();
    resetEditionState();
  });

  it("wires the SHARED request-derived trustedOrigins function", () => {
    // The same helper instance as the candidate realm — request-derived
    // same-origin trust is realm-agnostic by construction.
    expect(options.trustedOrigins).toBe(requestOriginTrust);
  });

  it("mounts exactly the approved plugins: TOTP two-factor, passkey, sso, the MCP oauth-provider with cimd discovery, the login observer and the product's count of page actions", () => {
    expect(options.plugins?.map((plugin) => plugin.id).sort()).toEqual([
      "cimd",
      "interactive-login",
      "oauth-provider",
      "page-action-count",
      "passkey",
      "sso",
      "two-factor",
    ]);
  });

  it("mounts the mcp plugin UNCONDITIONALLY — connect-time authorization never depends on SMTP", () => {
    // Both SMTP postures carry the plugin (the candidate realm's §6.2
    // posture: every auth capability works on the mail-less floor).
    for (const env of [
      {},
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "a@example.com" },
    ]) {
      const ids = staffAuthOptions(db, env).plugins?.map((plugin) => plugin.id) ?? [];
      expect(ids).toContain("oauth-provider");
      // Client ID Metadata Documents ride DIRECTLY after it — the
      // candidate realm's order, for the library's reason.
      expect(ids.indexOf("cimd")).toBe(ids.indexOf("oauth-provider") + 1);
    }
  });

  type McpPluginOptions = {
    loginPage?: string;
    consentPage?: string;
    scopes?: string[];
    grantTypes?: string[];
    resources?: (string | { identifier: string })[];
    clientRegistrationRequirePKCE?: boolean;
    clientRegistrationDefaultApplicationType?: string;
    allowDynamicClientRegistration?: boolean;
    allowUnauthenticatedClientRegistration?: boolean;
    enforcePerClientResources?: boolean;
    disableJwtPlugin?: boolean;
    storeTokens?: string;
    accessTokenExpiresIn?: number;
  };
  const mcpOptions = (env: StaffAuthEnv = {}): McpPluginOptions =>
    (
      staffAuthOptions(db, env).plugins?.find((plugin) => plugin.id === "oauth-provider") as
        | { options?: McpPluginOptions }
        | undefined
    )?.options ?? {};
  const resourceIds = (opts: McpPluginOptions) =>
    (opts.resources ?? []).map((entry) => (typeof entry === "string" ? entry : entry.identifier));

  it("pins the mcp plugin config: /org pages, PKCE required, the census-pinned employer allowlist + offline_access, opaque hashed tokens, shared TTL env", () => {
    const oidc = mcpOptions();
    expect(oidc.loginPage).toBe(STAFF_MCP_OAUTH_LOGIN_PAGE);
    expect(STAFF_MCP_OAUTH_LOGIN_PAGE).toBe("/org/signin");
    expect(oidc.consentPage).toBe(STAFF_MCP_OAUTH_CONSENT_PAGE);
    expect(STAFF_MCP_OAUTH_CONSENT_PAGE).toBe("/org/oauth/consent");
    expect(oidc.clientRegistrationRequirePKCE).toBe(true);
    expect(oidc.clientRegistrationDefaultApplicationType).toBe("infer");
    expect(oidc.allowDynamicClientRegistration).toBe(true);
    expect(oidc.allowUnauthenticatedClientRegistration).toBe(true);
    expect(oidc.enforcePerClientResources).toBe(false);
    expect(oidc.grantTypes).toEqual(["authorization_code", "refresh_token"]);
    expect(oidc.disableJwtPlugin).toBe(true);
    expect(oidc.storeTokens).toBe("hashed");
    // Scope-less requests default to the full employer allowlist plus
    // offline_access so refresh works.
    expect(oidc.scopes).toEqual([...CORE_EMPLOYER_OAUTH_SCOPES, "offline_access"]);
    // The SAME env knob as the candidate realm — one TTL policy, two realms.
    expect(oidc.accessTokenExpiresIn).toBe(3600);
    expect(mcpOptions({ MW_MCP_OAUTH_ACCESS_TOKEN_TTL_S: "600" }).accessTokenExpiresIn).toBe(600);
  });

  it("the EMPLOYER resource: the loopback floor's /mcp/org when the env is unset, the configured origin's otherwise, and a plain-http LAN origin refuses to boot naming the variable", () => {
    expect(resourceIds(mcpOptions())).toEqual(["http://127.0.0.1:8080/mcp/org"]);
    expect(resourceIds(mcpOptions({ MW_BACKEND_PORT: "18727" }))).toEqual([
      "http://127.0.0.1:18727/mcp/org",
    ]);
    expect(resourceIds(mcpOptions({ MW_PUBLIC_BACKEND_URL: "https://api.example" }))).toEqual([
      "https://api.example/mcp/org",
    ]);
    expect(() => mcpOptions({ MW_PUBLIC_BACKEND_URL: "http://backend.lan:8080" })).toThrow(
      /MW_PUBLIC_BACKEND_URL/,
    );
  });

  it("maps the oauth-provider models onto the staff_auth_oauth_* tables", () => {
    // The adapter factory closes over this exported mapping — identity
    // assertions pin the plugin model names to the realm's own tables, so
    // the two realms can never silently share an OAuth row.
    expect(STAFF_AUTH_DRIZZLE_SCHEMA.oauthClient).toBe(staffAuthOauthClients);
    expect(STAFF_AUTH_DRIZZLE_SCHEMA.oauthAccessToken).toBe(staffAuthOauthAccessTokens);
    expect(STAFF_AUTH_DRIZZLE_SCHEMA.oauthRefreshToken).toBe(staffAuthOauthRefreshTokens);
    expect(STAFF_AUTH_DRIZZLE_SCHEMA.oauthConsent).toBe(staffAuthOauthConsents);
    expect(STAFF_AUTH_DRIZZLE_SCHEMA.oauthResource).toBe(staffAuthOauthResources);
    expect(STAFF_AUTH_DRIZZLE_SCHEMA.oauthClientResource).toBe(staffAuthOauthClientResources);
    expect(STAFF_AUTH_DRIZZLE_SCHEMA.oauthClientAssertion).toBe(staffAuthOauthClientAssertions);
    expect(Object.keys(STAFF_AUTH_DRIZZLE_SCHEMA).sort()).toEqual([
      "account",
      "oauthAccessToken",
      "oauthClient",
      "oauthClientAssertion",
      "oauthClientResource",
      "oauthConsent",
      "oauthRefreshToken",
      "oauthResource",
      "passkey",
      "session",
      "ssoProvider",
      "twoFactor",
      "user",
      "verification",
    ]);
  });

  it("closes password reset with and without SMTP, and sends no reset mail", () => {
    // No staff reset page exists; recovery is an administrator's re-invitation.
    // The pair is closed whether or not SMTP is configured, so no link with
    // the token in its URL path is ever mailed from this realm (ADR-0247).
    for (const env of [
      {},
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" },
    ]) {
      const realm = staffAuthOptions(db, env);
      expect(realm.disabledPaths).toEqual(
        expect.arrayContaining(["/request-password-reset", "/reset-password"]),
      );
      expect(realm.emailAndPassword?.sendResetPassword).toBeUndefined();
    }
  });

  it("rate limiter is production-gated (memory storage, single instance)", () => {
    expect(
      staffAuthOptions(db, { NODE_ENV: "production", MW_AUTH_SECRET_STAFF: "x" }).rateLimit
        ?.enabled,
    ).toBe(true);
    expect(options.rateLimit?.enabled).toBe(false);
  });

  it("Upstash env pair set: no session or verification mirror is configured, and the limiter counts in Redis", () => {
    const withRedis = staffAuthOptions(db, {
      UPSTASH_REDIS_REST_URL: "https://r.example",
      UPSTASH_REDIS_REST_TOKEN: "t",
    });
    expect("secondaryStorage" in withRedis).toBe(false);
    expect(withRedis.session?.storeSessionInDatabase).toBeUndefined();
    expect(withRedis.verification).toBeUndefined();
    expect(withRedis.rateLimit?.customStorage).toBeDefined();
    // The absolute-expiry posture is the same in both configurations.
    expect(withRedis.session?.disableSessionRefresh).toBe(true);
  });

  it("Upstash env pair unset: neither the mirror nor the Redis limiter storage is configured", () => {
    expect("secondaryStorage" in options).toBe(false);
    expect(options.session?.storeSessionInDatabase).toBeUndefined();
    expect(options.verification).toBeUndefined();
    expect("customStorage" in (options.rateLimit ?? {})).toBe(false);
  });
});

describe("the library's schema check in this realm", () => {
  it("refuses requests when the library needs a column that a staff table lacks", async () => {
    const getSession = (change: (options: BetterAuthOptions) => BetterAuthOptions) =>
      betterAuth(change(staffAuthOptions(db, {}))).handler(
        new Request(`http://localhost${STAFF_AUTH_BASE_PATH}/get-session`),
      );

    expect((await getSession((options) => options)).status).toBe(200);
    await expect(
      getSession((options) => ({
        ...options,
        user: {
          ...options.user,
          additionalFields: {
            ...options.user?.additionalFields,
            notInTheTable: { type: "string", required: false },
          },
        },
      })),
    ).rejects.toThrow(/schema mismatch[\s\S]*user\.notInTheTable/);
  });
});
