import { AsyncLocalStorage } from "node:async_hooks";
import { sanitizeRealmReturnTo } from "./return-to.server";

/**
 * The sign-up arm's request-scoped deep link. better-auth's
 * `onExistingUserSignUp` hook — the one place that learns an address is
 * already registered — sees no form field, only the request, so the /signin
 * action wraps its server-side sign-up call in this scope (the legal-consent
 * AsyncLocalStorage shape) and the existing-account notice mail can point
 * its link back at the same job. The browser response stays byte-identical
 * with or without a deep link: the link rides the MAIL, which only the
 * address's owner reads — never the enumeration-resistant reply.
 */
const signUpReturnToScope = new AsyncLocalStorage<string>();

/** Wrap a server-side sign-up call so the existing-user hook sees the validated deep link. */
export function runWithSignUpReturnTo<T>(returnTo: string | null, fn: () => T): T {
  return returnTo === null ? fn() : signUpReturnToScope.run(returnTo, fn);
}

/**
 * The deep link of the sign-up in flight, or null. Re-validated on read:
 * the scope is a carrier, never an authority — a mail link is built from
 * the validator's answer alone.
 */
function currentSignUpReturnTo(): string | null {
  return sanitizeRealmReturnTo("candidate", signUpReturnToScope.getStore());
}

/** The entrance path the existing-account notice mail links to: `/signin`, with the deep link when one is in flight. */
export function existingAccountSignInPath(): string {
  const returnTo = currentSignUpReturnTo();
  return returnTo === null ? "/signin" : `/signin?returnTo=${encodeURIComponent(returnTo)}`;
}
