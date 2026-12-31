import {
  candidateAuthPasskeys,
  candidateAuthTwoFactors,
  candidateAuthUsers,
  type Database,
} from "@matchwire/db";
import { describe, expect, it, vi } from "vitest";
import { TWO_FACTOR_CONTINUATION_PATHS } from "./candidate-two-factor-continuation.server";
import {
  CANDIDATE_AUTH_BASE_PATH,
  CANDIDATE_AUTH_DRIZZLE_SCHEMA,
  CANDIDATE_COOKIE_PREFIX,
  CANDIDATE_SESSION_EXPIRES_IN,
  CANDIDATE_SESSION_UPDATE_AGE,
  type CandidateAuthEnv,
  candidateAuthOptions,
  isFacebookOAuthConfigured,
  isGoogleOAuthConfigured,
  isLinkedInOAuthConfigured,
  MCP_OAUTH_CONSENT_PAGE,
  resolveCandidateAuthSecret,
  candidateResetLink,
} from "./candidate.server";
import { isMailerConfigured, type SendAuthMail } from "./mailer.server";
import { MCP_OAUTH_ACCESS_TOKEN_TTL_S_DEFAULT, mcpOAuthAccessTokenTtl } from "./mcp-oauth.server";
import { requestOriginTrust } from "./request-origin.server";

/**
 * DB-free config acceptance: realm constants, secret policy,
 * SMTP-conditional flows, and structural OAuth absence are properties of the
 * options object — assert them here; the DB-backed behavior lives in
 * candidate-auth.integration.test.ts.
 */

const db = {} as unknown as Database;
const noMail = vi.fn(async () => {});

describe("resolveCandidateAuthSecret enforces the realm-scoped secret policy", () => {
  it("uses MW_AUTH_SECRET_CANDIDATE when set", () => {
    expect(resolveCandidateAuthSecret({ MW_AUTH_SECRET_CANDIDATE: "s3cret" })).toBe("s3cret");
  });

  it("falls back to a fixed dev secret outside production", () => {
    expect(resolveCandidateAuthSecret({ NODE_ENV: "development" })).toBe(
      "mw-dev-candidate-auth-secret",
    );
  });

  it("refuses to boot in production without the env", () => {
    expect(() => resolveCandidateAuthSecret({ NODE_ENV: "production" })).toThrow(
      /MW_AUTH_SECRET_CANDIDATE/,
    );
  });
});

describe("candidateAuthOptions", () => {
  it("declares the last-verified time as a server-only session field with no default, and gives every new session row its time", async () => {
    const options = candidateAuthOptions(db, {}, noMail);
    // A `defaultValue` would be written over the time a replacement session
    // carries over from the session it replaces.
    expect(options.session?.additionalFields?.lastVerifiedAt).toEqual({
      type: "date",
      required: false,
      input: false,
    });
    const before = options.databaseHooks?.session?.create?.before as unknown as (
      session: Record<string, unknown>,
    ) => Promise<{ data: Record<string, unknown> }>;
    const session = { userId: "user-1", token: "t" };
    const since = Date.now();
    const made = await before(session);
    expect(made.data).toMatchObject(session);
    expect((made.data.lastVerifiedAt as Date).getTime()).toBeGreaterThanOrEqual(since);
    const carried = new Date(since - 3_600_000);
    expect((await before({ ...session, lastVerifiedAt: carried })).data.lastVerifiedAt).toBe(
      carried,
    );
    expect((await before({ ...session, lastVerifiedAt: null })).data.lastVerifiedAt).toBeNull();
    // The library hands over the address it read; the row keeps none.
    const addressed = { ...session, ipAddress: "198.51.100.7" };
    expect((await before(addressed)).data.ipAddress).toBeNull();
  });

  it("pins the realm constants: basePath, cookie prefix, 30-day rolling session", () => {
    const options = candidateAuthOptions(db, {}, noMail);
    expect(options.basePath).toBe(CANDIDATE_AUTH_BASE_PATH);
    expect(CANDIDATE_AUTH_BASE_PATH).toBe("/api/auth");
    expect(options.advanced?.cookiePrefix).toBe(CANDIDATE_COOKIE_PREFIX);
    expect(CANDIDATE_COOKIE_PREFIX).toBe("mw-cand");
    expect(options.session?.expiresIn).toBe(CANDIDATE_SESSION_EXPIRES_IN);
    expect(CANDIDATE_SESSION_EXPIRES_IN).toBe(60 * 60 * 24 * 30);
    expect(options.session?.updateAge).toBe(CANDIDATE_SESSION_UPDATE_AGE);
    // No line by the session's age: the before-hook holds passkey
    // registration to the recent-verification rule (docs/decisions/0273).
    expect(options.session?.freshAge).toBe(0);
    expect(options.telemetry?.enabled).toBe(false);
    expect(options.onAPIError?.errorURL).toBe("/signin");
    expect(options.emailAndPassword?.enabled).toBe(true);
    expect(options.emailAndPassword?.revokeSessionsOnPasswordReset).toBe(true);
  });

  it("SMTP unset: no magic-link plugin, no email verification", () => {
    const options = candidateAuthOptions(db, {}, noMail);
    expect(isMailerConfigured({})).toBe(false);
    // The SMTP-independent set stays: second factors + mcp
    // must work on the mail-less self-host floor (§6.2).
    expect(options.plugins?.map((plugin) => plugin.id)).toEqual([
      "two-factor",
      "passkey",
      "candidate-two-factor-continuation",
      "page-action-count",
      "oauth-provider",
      "cimd",
      "interactive-login",
    ]);
    expect(options.emailAndPassword?.requireEmailVerification).toBe(false);
    expect(options.emailVerification).toBeUndefined();
  });

  it("second factors are candidate-chosen and SMTP-free: issuer/rpName pinned, allowPasswordless on", () => {
    // Both SMTP postures mount the same three second-factor pieces.
    for (const env of [
      {},
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "a@example.com" },
    ]) {
      const options = candidateAuthOptions(db, env, noMail);
      const ids = options.plugins?.map((plugin) => plugin.id);
      expect(ids).toContain("two-factor");
      expect(ids).toContain("passkey");
      expect(ids).toContain("candidate-two-factor-continuation");
      const twoFactorPlugin = options.plugins?.find((plugin) => plugin.id === "two-factor") as
        | {
            options?: {
              issuer?: string;
              allowPasswordless?: boolean;
              otpOptions?: {
                period?: number;
                allowedAttempts?: number;
                storeOTP?: string;
                sendOTP?: unknown;
              };
            };
          }
        | undefined;
      expect(twoFactorPlugin?.options?.issuer).toBe("matchwire");
      // Passwordless accounts (magic link / OAuth-only) can never set a
      // password on an SMTP-less self-host — password-gated second factors
      // would break the "every capability on the floor" canon (§6.2).
      expect(twoFactorPlugin?.options?.allowPasswordless).toBe(true);
      // The SMS-OTP adapter is the candidate method and TOTP is dead at the
      // endpoint level: 10-minute window and 5 attempts
      // (the phone lane's calibration), and codes stored HASHED — the
      // plugin default is plaintext, so this pin is what keeps live codes
      // out of candidate_auth_verifications.
      expect(
        (twoFactorPlugin?.options as { totpOptions?: { disable?: boolean } } | undefined)
          ?.totpOptions?.disable,
      ).toBe(true);
      expect(twoFactorPlugin?.options?.otpOptions?.period).toBe(10);
      expect(twoFactorPlugin?.options?.otpOptions?.allowedAttempts).toBe(5);
      expect(twoFactorPlugin?.options?.otpOptions?.storeOTP).toBe("hashed");
      expect(typeof twoFactorPlugin?.options?.otpOptions?.sendOTP).toBe("function");
      const passkeyPlugin = options.plugins?.find((plugin) => plugin.id === "passkey") as
        | { options?: { rpName?: string } }
        | undefined;
      expect(passkeyPlugin?.options?.rpName).toBe("matchwire");
    }
  });

  it("maps the second-factor plugin models onto the candidate_auth_* tables", () => {
    // The adapter factory closes over this exported mapping — identity
    // assertions pin the plugin model names to the realm's own tables.
    expect(CANDIDATE_AUTH_DRIZZLE_SCHEMA.twoFactor).toBe(candidateAuthTwoFactors);
    expect(CANDIDATE_AUTH_DRIZZLE_SCHEMA.passkey).toBe(candidateAuthPasskeys);
    expect(CANDIDATE_AUTH_DRIZZLE_SCHEMA.user).toBe(candidateAuthUsers);
    expect(Object.keys(CANDIDATE_AUTH_DRIZZLE_SCHEMA).sort()).toEqual([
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
      "twoFactor",
      "user",
      "verification",
    ]);
  });

  it("the continuation stage gates exactly {magic-link verify, social callback} — passkey sign-in stays outside", () => {
    expect([...TWO_FACTOR_CONTINUATION_PATHS].sort()).toEqual([
      "/callback/:id",
      "/magic-link/verify",
    ]);
    const options = candidateAuthOptions(db, {}, noMail);
    const continuation = options.plugins?.find(
      (plugin) => plugin.id === "candidate-two-factor-continuation",
    );
    const matcher = continuation?.hooks?.after?.[0]?.matcher;
    if (matcher === undefined) throw new Error("continuation after-hook missing");
    const matches = (path: string) => matcher({ path } as never);
    expect(matches("/magic-link/verify")).toBe(true);
    expect(matches("/callback/:id")).toBe(true);
    // Passkey sign-in is a multi-factor credential by itself (ADR-0098's
    // enumeration deliberately omits it); password sign-in is the upstream
    // hook's own territory; the verify endpoints must never re-enter.
    expect(matches("/passkey/verify-authentication")).toBe(false);
    expect(matches("/sign-in/email")).toBe(false);
    expect(matches("/two-factor/verify-totp")).toBe(false);
    expect(matches("/two-factor/verify-backup-code")).toBe(false);
  });

  it("SMTP set: magic-link plugin present, verification required", () => {
    const env = { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" };
    const options = candidateAuthOptions(db, env, noMail);
    expect(options.plugins?.map((plugin) => plugin.id)).toContain("magic-link");
    // Look up the stored identifier by its hash.
    const magicLinkPlugin = options.plugins?.find((plugin) => plugin.id === "magic-link") as
      | { options?: { storeToken?: unknown } }
      | undefined;
    expect(magicLinkPlugin?.options?.storeToken).toBe("hashed");
    expect(options.emailAndPassword?.requireEmailVerification).toBe(true);
    expect(options.emailVerification?.sendOnSignUp).toBe(true);
    // The self-recovery path: a refused unverified sign-in re-mails the link.
    expect(options.emailVerification?.sendOnSignIn).toBe(true);
  });

  it("never mounts tenant-IdP sso — that plugin is staff-realm-only", () => {
    // Realm non-impact: the staff realm's SSO mount must not leak here in
    // ANY configuration (the env-gated socialProviders posture is separate).
    for (const env of [
      {},
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "a@example.com" },
    ]) {
      const options = candidateAuthOptions(db, env, noMail);
      expect(options.plugins?.map((plugin) => plugin.id)).not.toContain("sso");
    }
  });

  it("renders reset and verification mail from cookie > Accept-Language > en", async () => {
    const sendMail = vi.fn<SendAuthMail>(async () => {});
    const options = candidateAuthOptions(
      db,
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" },
      sendMail,
    );
    const user = {
      id: "u1",
      email: "candidate@example.com",
      emailVerified: false,
      name: "Candidate",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const reset = options.emailAndPassword?.sendResetPassword;
    const verify = options.emailVerification?.sendVerificationEmail;
    if (reset === undefined || verify === undefined) throw new Error("SMTP callbacks missing");

    await reset(
      { user, url: "https://example.test/reset", token: "reset" },
      new Request("http://localhost/", {
        headers: { cookie: "mw_locale=ja", "Accept-Language": "zh-TW" },
      }),
    );
    expect(sendMail.mock.lastCall?.[0].subject).toBe("パスワードの再設定");

    await verify(
      { user, url: "https://example.test/verify", token: "verify" },
      new Request("http://localhost/", { headers: { "Accept-Language": "zh-TW" } }),
    );
    expect(sendMail.mock.lastCall?.[0].subject).toBe("確認電子郵件地址");

    await reset({ user, url: "https://example.test/reset", token: "reset" });
    expect(sendMail.mock.lastCall?.[0].subject).toBe("Reset your password");

    await reset(
      { user, url: "https://example.test/reset", token: "reset" },
      new Request("http://localhost/", { headers: { "Accept-Language": "de" } }),
    );
    expect(sendMail.mock.lastCall?.[0].subject).toBe("Reset your password");
  });

  const OAUTH_PAIRS = {
    google: { MW_OAUTH_GOOGLE_CLIENT_ID: "gid", MW_OAUTH_GOOGLE_CLIENT_SECRET: "gsecret" },
    facebook: { MW_OAUTH_FACEBOOK_CLIENT_ID: "fid", MW_OAUTH_FACEBOOK_CLIENT_SECRET: "fsecret" },
    linkedin: { MW_OAUTH_LINKEDIN_CLIENT_ID: "lid", MW_OAUTH_LINKEDIN_CLIENT_SECRET: "lsecret" },
  } as const;
  const ALL_OAUTH_ENV = {
    ...OAUTH_PAIRS.google,
    ...OAUTH_PAIRS.facebook,
    ...OAUTH_PAIRS.linkedin,
  };

  it("OAuth is env-gated per provider: no pair no key, one pair one key, three pairs exactly three keys", () => {
    expect(candidateAuthOptions(db, {}, noMail).socialProviders).toBeUndefined();
    expect("socialProviders" in candidateAuthOptions(db, {}, noMail)).toBe(false);
    for (const [provider, env] of Object.entries(OAUTH_PAIRS)) {
      expect(Object.keys(candidateAuthOptions(db, env, noMail).socialProviders ?? {})).toEqual([
        provider,
      ]);
    }
    const options = candidateAuthOptions(db, ALL_OAUTH_ENV, noMail);
    expect(Object.keys(options.socialProviders ?? {}).sort()).toEqual([
      "facebook",
      "google",
      "linkedin",
    ]);
  });

  it("retired LINE env keys are ignored: no line provider can be configured", () => {
    // The pair is no longer part of CandidateAuthEnv — feed it as unknown
    // extra env and assert it configures NOTHING (alone) and adds NOTHING
    // (alongside the canonical three).
    const retired = {
      MW_OAUTH_LINE_CLIENT_ID: "nid",
      MW_OAUTH_LINE_CLIENT_SECRET: "nsecret",
    } as CandidateAuthEnv;
    expect("socialProviders" in candidateAuthOptions(db, retired, noMail)).toBe(false);
    const withRetired = candidateAuthOptions(db, { ...ALL_OAUTH_ENV, ...retired }, noMail);
    expect(Object.keys(withRetired.socialProviders ?? {}).sort()).toEqual([
      "facebook",
      "google",
      "linkedin",
    ]);
  });

  it("a half-set pair configures nothing", () => {
    expect(isGoogleOAuthConfigured({})).toBe(false);
    expect(isGoogleOAuthConfigured({ MW_OAUTH_GOOGLE_CLIENT_ID: "id" })).toBe(false);
    expect(isGoogleOAuthConfigured({ MW_OAUTH_GOOGLE_CLIENT_SECRET: "s" })).toBe(false);
    expect(isFacebookOAuthConfigured({})).toBe(false);
    expect(isFacebookOAuthConfigured({ MW_OAUTH_FACEBOOK_CLIENT_ID: "id" })).toBe(false);
    expect(isFacebookOAuthConfigured({ MW_OAUTH_FACEBOOK_CLIENT_SECRET: "s" })).toBe(false);
    expect(isLinkedInOAuthConfigured({})).toBe(false);
    expect(isLinkedInOAuthConfigured({ MW_OAUTH_LINKEDIN_CLIENT_ID: "id" })).toBe(false);
    expect(isLinkedInOAuthConfigured({ MW_OAUTH_LINKEDIN_CLIENT_SECRET: "s" })).toBe(false);
    expect(
      candidateAuthOptions(db, { MW_OAUTH_GOOGLE_CLIENT_ID: "id" }, noMail).socialProviders,
    ).toBeUndefined();
  });

  it("google alone carries prompt select_account (the others have no forwarding path)", () => {
    const providers = candidateAuthOptions(db, ALL_OAUTH_ENV, noMail).socialProviders ?? {};
    const google = providers.google;
    // The type also admits a lazy options function; this realm pins objects.
    if (google === undefined || typeof google === "function") {
      throw new Error("google provider options missing");
    }
    expect(google.prompt).toBe("select_account");
    expect(providers.facebook).not.toHaveProperty("prompt");
    expect(providers.linkedin).not.toHaveProperty("prompt");
  });

  it("implicit linking trusts exactly google+linkedin; the other knobs stay at defaults", () => {
    // The policy is provider-set-independent: present even with zero providers.
    for (const env of [{}, ALL_OAUTH_ENV]) {
      const linking = candidateAuthOptions(db, env, noMail).account?.accountLinking;
      expect(linking?.trustedProviders).toEqual(["google", "linkedin"]);
      expect(linking).not.toHaveProperty("enabled");
      expect(linking).not.toHaveProperty("allowDifferentEmails");
      expect(linking).not.toHaveProperty("disableImplicitLinking");
      expect(linking).not.toHaveProperty("requireLocalEmailVerified");
    }
  });

  it("wires the SHARED request-derived trustedOrigins function", () => {
    // Identity, not shape: both realms must evaluate the ONE helper so a
    // browser's same-origin form sign-in passes without BETTER_AUTH_URL.
    expect(candidateAuthOptions(db, {}, noMail).trustedOrigins).toBe(requestOriginTrust);
  });

  it("rate limiter is on in production and off elsewhere (single-instance memory storage)", () => {
    expect(
      candidateAuthOptions(db, { NODE_ENV: "production", MW_AUTH_SECRET_CANDIDATE: "x" }, noMail)
        .rateLimit?.enabled,
    ).toBe(true);
    expect(candidateAuthOptions(db, { NODE_ENV: "test" }, noMail).rateLimit?.enabled).toBe(false);
  });

  it("Upstash env pair set: no session or verification mirror is configured, and the limiter counts in Redis", () => {
    const options = candidateAuthOptions(
      db,
      { UPSTASH_REDIS_REST_URL: "https://r.example", UPSTASH_REDIS_REST_TOKEN: "t" },
      noMail,
    );
    expect("secondaryStorage" in options).toBe(false);
    expect(options.session?.storeSessionInDatabase).toBeUndefined();
    expect(options.verification).toBeUndefined();
    expect(options.rateLimit?.customStorage).toBeDefined();
  });

  it("Upstash env pair unset: neither the mirror nor the Redis limiter storage is configured", () => {
    const options = candidateAuthOptions(db, {}, noMail);
    expect("secondaryStorage" in options).toBe(false);
    expect(options.session?.storeSessionInDatabase).toBeUndefined();
    expect(options.verification).toBeUndefined();
    expect("customStorage" in (options.rateLimit ?? {})).toBe(false);
  });
});

describe("candidateResetLink — the mailed reset link carries the token in the query", () => {
  const LIB = "https://app.test/api/auth/reset-password/tok123?callbackURL=";

  it("lands on the request's redirectTo under the library's origin, token in the query", () => {
    expect(candidateResetLink(`${LIB}${encodeURIComponent("/reset-password")}`, "tok123")).toBe(
      "https://app.test/reset-password?token=tok123",
    );
  });

  it("keeps a returnTo the redirectTo carries and appends the token beside it", () => {
    const redirectTo = "/reset-password?returnTo=%2Fdecisions%3Ftab%3Dlog";
    expect(candidateResetLink(`${LIB}${encodeURIComponent(redirectTo)}`, "tok123")).toBe(
      "https://app.test/reset-password?returnTo=%2Fdecisions%3Ftab%3Dlog&token=tok123",
    );
  });

  it("falls back to the bare page when the library URL names no callbackURL", () => {
    expect(candidateResetLink("https://app.test/api/auth/reset-password/tok123", "tok123")).toBe(
      "https://app.test/reset-password?token=tok123",
    );
    expect(candidateResetLink(LIB, "tok123")).toBe("https://app.test/reset-password?token=tok123");
  });

  it("never leaves the origin: an absolute or protocol-relative callbackURL lands on the bare page", () => {
    for (const foreign of ["https://evil.test/x", "//evil.test/x", "http://app.test:8443/x"]) {
      expect(candidateResetLink(`${LIB}${encodeURIComponent(foreign)}`, "tok123")).toBe(
        "https://app.test/reset-password?token=tok123",
      );
    }
    // The token itself is query-encoded, never spliced raw.
    expect(candidateResetLink(`${LIB}${encodeURIComponent("/reset-password")}`, "a b&c")).toBe(
      "https://app.test/reset-password?token=a+b%26c",
    );
  });
});

describe("MCP OAuth plugin config (@better-auth/mcp)", () => {
  type McpPluginOptions = {
    loginPage: string;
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
    refreshTokenReuseInterval?: number;
  };
  const mcpOptions = (env: CandidateAuthEnv = {}): McpPluginOptions => {
    const options = candidateAuthOptions(db, env, noMail);
    const plugin = options.plugins?.find((entry) => entry.id === "oauth-provider");
    expect(plugin).toBeDefined();
    return (plugin as unknown as { options: McpPluginOptions }).options;
  };
  const resourceIds = (opts: McpPluginOptions) =>
    (opts.resources ?? []).map((entry) => (typeof entry === "string" ? entry : entry.identifier));

  it("mounts unconditionally — connect-time authorization must not depend on SMTP", () => {
    for (const env of [
      {},
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "a@example.com" },
    ]) {
      const options = candidateAuthOptions(db, env, noMail);
      const ids = options.plugins?.map((plugin) => plugin.id) ?? [];
      expect(ids).toContain("oauth-provider");
      // The authorization server is the ONE oauth-provider; no jwt plugin
      // rides beside it (tokens stay opaque, resolved by hash — ADR-0073).
      expect(ids).not.toContain("jwt");
      // Client ID Metadata Documents ride DIRECTLY after it: the
      // cimd init extends the provider mcp() mounts, so the order is the
      // library's, and the discovery is as SMTP-free as the registration.
      expect(ids.indexOf("cimd")).toBe(ids.indexOf("oauth-provider") + 1);
    }
  });

  it("requires PKCE, routes consent to the app screen, falls back to /signin, and registers clients dynamically without authentication", () => {
    const opts = mcpOptions();
    expect(opts.loginPage).toBe("/signin");
    expect(opts.consentPage).toBe(MCP_OAUTH_CONSENT_PAGE);
    expect(opts.clientRegistrationRequirePKCE).toBe(true);
    expect(opts.allowDynamicClientRegistration).toBe(true);
    expect(opts.allowUnauthenticatedClientRegistration).toBe(true);
    // A loopback redirect (Claude Code, Cursor) registers as native.
    expect(opts.clientRegistrationDefaultApplicationType).toBe("infer");
    expect(opts.enforcePerClientResources).toBe(false);
    expect(opts.grantTypes).toEqual(["authorization_code", "refresh_token"]);
    expect(opts.disableJwtPlugin).toBe(true);
    expect(opts.storeTokens).toBe("hashed");
    expect(opts.refreshTokenReuseInterval).toBe(0);
  });

  it("scope vocabulary = the candidate allowlist verbatim plus offline_access (the scope-less default)", async () => {
    const { CORE_CANDIDATE_OAUTH_SCOPES } = await import("@matchwire/schema");
    const opts = mcpOptions();
    expect(opts.scopes).toEqual([...CORE_CANDIDATE_OAUTH_SCOPES, "offline_access"]);
    // No employer category and no wildcard can ever be configured in.
    expect(opts.scopes).not.toContain("posting:write");
    expect(opts.scopes).not.toContain("*");
  });

  it("the canonical resource: the loopback floor on the backend's port when the env is unset, the configured https origin otherwise, and a plain-http LAN origin refuses to boot naming the variable", () => {
    expect(resourceIds(mcpOptions())).toEqual(["http://127.0.0.1:8080/mcp"]);
    expect(resourceIds(mcpOptions({ MW_BACKEND_PORT: "18727" }))).toEqual([
      "http://127.0.0.1:18727/mcp",
    ]);
    // A port the backend could not listen on falls back to the default — the
    // floor is always a URL the plugin admits (`sentry-path-secrets` boots the
    // options with every variable answering "true").
    for (const raw of ["", " ", "true", "abc", "0", "70000", "1.5"]) {
      expect(resourceIds(mcpOptions({ MW_BACKEND_PORT: raw }))).toEqual([
        "http://127.0.0.1:8080/mcp",
      ]);
    }
    expect(resourceIds(mcpOptions({ MW_PUBLIC_BACKEND_URL: "https://api.example" }))).toEqual([
      "https://api.example/mcp",
    ]);
    expect(resourceIds(mcpOptions({ MW_PUBLIC_BACKEND_URL: "http://localhost:8080" }))).toEqual([
      "http://localhost:8080/mcp",
    ]);
    expect(() => mcpOptions({ MW_PUBLIC_BACKEND_URL: "http://backend.lan:8080" })).toThrow(
      /MW_PUBLIC_BACKEND_URL/,
    );
    expect(() => mcpOptions({ MW_PUBLIC_BACKEND_URL: "http://192.168.1.20:8080" })).toThrow(
      /https:\/\/ origin or a loopback/,
    );
  });

  it("access-token TTL: plugin-default hour, env-tunable, garbage falls back (Q3)", () => {
    expect(mcpOAuthAccessTokenTtl({})).toBe(MCP_OAUTH_ACCESS_TOKEN_TTL_S_DEFAULT);
    expect(MCP_OAUTH_ACCESS_TOKEN_TTL_S_DEFAULT).toBe(3600);
    expect(mcpOAuthAccessTokenTtl({ MW_MCP_OAUTH_ACCESS_TOKEN_TTL_S: "600" })).toBe(600);
    for (const raw of ["", "  ", "abc", "-1", "0", "1.5"]) {
      expect(mcpOAuthAccessTokenTtl({ MW_MCP_OAUTH_ACCESS_TOKEN_TTL_S: raw })).toBe(3600);
    }
    expect(mcpOptions({ MW_MCP_OAUTH_ACCESS_TOKEN_TTL_S: "900" }).accessTokenExpiresIn).toBe(900);
  });
});
