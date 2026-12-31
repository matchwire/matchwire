import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";

/**
 * The second factor must also cover email links and social sign-in. The library's
 * password sign-in hook alone does not cover those callbacks. Keep the continuation
 * checks aligned with the library's cookie and verification formats and test those
 * assumptions on upgrades (ADR-0161).
 */

/**
 * The gated route set — the two first-factor paths that answer with a
 * redirect and a full session. `/callback/:id` is better-auth's registered
 * route template for every social OAuth callback (hooks match on the
 * template, not the concrete URL).
 */
export const TWO_FACTOR_CONTINUATION_PATHS = ["/magic-link/verify", "/callback/:id"] as const;

/** Upstream `twoFactorCookieMaxAge` default (600s) — this realm never overrides it. */
const TWO_FACTOR_PENDING_MAX_AGE_S = 600;

/** Milliseconds per second: the max age above is in seconds, the row's expiry in ms. */
const SECOND_MS = 1000;

/** Upstream TWO_FACTOR_COOKIE_NAME — `createAuthCookie` adds the realm prefix. */
const TWO_FACTOR_COOKIE_NAME = "two_factor";

/** Where the pending browser lands: /signin renders its TOTP step (returnTo preserved). */
function signinTotpLocation(originalLocation: string | null, baseURL: string): string {
  if (originalLocation === null || originalLocation === "") return "/signin";
  // Keep only pathname+search: the callback URL passed better-auth's
  // trustedOrigins check, and /signin's own sanitizer re-validates the
  // carried value on consumption (path-shaped returnTo only).
  const url = new URL(originalLocation, baseURL);
  const returnTo = `${url.pathname}${url.search}`;
  return `/signin?returnTo=${encodeURIComponent(returnTo)}`;
}

export function candidateTwoFactorContinuation(): BetterAuthPlugin {
  return {
    id: "candidate-two-factor-continuation",
    hooks: {
      after: [
        {
          matcher: (context) =>
            (TWO_FACTOR_CONTINUATION_PATHS as readonly string[]).includes(context.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            const data = ctx.context.newSession;
            if (!data) return;
            const user = data.user as typeof data.user & { twoFactorEnabled?: boolean | null };
            if (user.twoFactorEnabled !== true) return;
            // The upstream after-hook's procedure, verbatim: the first
            // factor succeeded, so the already-created session dies here
            // (cookie scrubbed from the response, row deleted) and nothing
            // downstream may observe it.
            deleteSessionCookie(ctx, true);
            await ctx.context.internalAdapter.deleteSession(data.session.token);
            ctx.context.setNewSession(null);
            const maxAgeSeconds = TWO_FACTOR_PENDING_MAX_AGE_S;
            const twoFactorCookie = ctx.context.createAuthCookie(TWO_FACTOR_COOKIE_NAME, {
              maxAge: maxAgeSeconds,
            });
            const identifier = `2fa-${generateRandomString(20)}`;
            const expiresAt = new Date(Date.now() + maxAgeSeconds * SECOND_MS);
            await ctx.context.internalAdapter.createVerificationValue({
              value: user.id,
              identifier,
              expiresAt,
            });
            // The verify endpoints' per-challenge attempt budget refuses a
            // challenge without this counter row — park it alongside.
            await ctx.context.internalAdapter.createVerificationValue({
              value: "0",
              identifier: `2fa-attempts-${identifier}`,
              expiresAt,
            });
            await ctx.setSignedCookie(
              twoFactorCookie.name,
              identifier,
              ctx.context.secret,
              twoFactorCookie.attributes,
            );
            // Both gated paths answer 302 — rewrite the Location onto the
            // TOTP step, carrying the original destination.
            throw ctx.redirect(
              signinTotpLocation(
                ctx.context.responseHeaders?.get("location") ?? null,
                ctx.context.baseURL,
              ),
            );
          }),
        },
      ],
    },
  };
}
