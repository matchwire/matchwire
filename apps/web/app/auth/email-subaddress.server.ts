/**
 * Env-gated ban on subaddressed ("+"-tagged) emails at self-serve
 * registration (ADR-0127): production sets `MW_EMAIL_SUBADDRESS_BAN=true`
 * to stop one human minting N accounts via `user+tag@…`; every other
 * environment stays permissive by default (e2e runs the production
 * bundle, so the policy must never derive from NODE_ENV). The gate
 * REFUSES — it never rewrites the address (`a+b@x` is RFC-wise a distinct
 * mailbox) — and guards account creation only: existing `+` accounts keep
 * every sign-in flow.
 */

/** Stable refusal code — the `refusal()` needle tables match on it. */
export const EMAIL_SUBADDRESS_BANNED_CODE = "EMAIL_SUBADDRESS_BANNED";

/**
 * Refusal message. Doubles as the social-callback error code: better-auth
 * shapes the redirect's `?error=` from the APIError message
 * (spaces→underscores), so /signin maps `email_subaddress_banned`.
 */
export const EMAIL_SUBADDRESS_BANNED_MESSAGE = "email subaddress banned";

/** Strict `"true"` comparison, default OFF (the `MW_ORG_SELF_SIGNUP` shape). */
export function isEmailSubaddressBanEnabled(
  env: { MW_EMAIL_SUBADDRESS_BAN?: string } = process.env,
): boolean {
  return env.MW_EMAIL_SUBADDRESS_BAN === "true";
}

/**
 * A `+` anywhere in the local part — everything before the LAST `@`
 * (the domain cannot contain one). Addresses without `@` have no domain
 * split to make; the whole string is treated as the local part.
 */
export function isSubaddressedEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  const localPart = at === -1 ? email : email.slice(0, at);
  return localPart.includes("+");
}
