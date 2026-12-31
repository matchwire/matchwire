import { candidateAuthVerifications, getDb } from "@matchwire/db";
import { and, eq, gt, like, lte } from "drizzle-orm";
import { sanitizeRealmReturnTo } from "./return-to.server";

/**
 * OAuth deep-link continuation keyed on the flow's own `state`.
 *
 * A social start carries the validated returnTo on both `callbackURL` and
 * `errorCallbackURL`, and better-auth keeps them inside the state row —
 * single-use, deleted the moment the callback reads it. A callback that
 * arrives AFTER that (the browser dropped the connection and retried the
 * same URL, or the person reloaded the landing) finds no state, so
 * better-auth can only fall back to the static `onAPIError.errorURL` and
 * the deep link is gone with the state. This row is the app's own copy of
 * that ONE fact, keyed by the same state so every tab's flow stays
 * independent, in the `candidate_auth_verifications` table under its own
 * prefix (the welcome-claim / legal-consent grammar — no migration):
 *
 * - WRITTEN by the /signin action's social arm, only when a validated
 *   returnTo exists (a foreign-realm or malformed value registers nothing);
 *   expired rows are reaped opportunistically on every mint.
 * - READ by the callback interceptor, only for the state-less landing
 *   (`/signin?error=…` with no returnTo of its own); a callback that still
 *   had its state carries its own returnTo and is passed through untouched.
 *   Reads never delete — the GET writes nothing, and a second retry restores
 *   the same link; the mint-time reap is the only cleanup (the TTL matches
 *   the welcome claim's ten minutes).
 * - RE-VALIDATED on read: the stored value is a carrier, the validator the
 *   authority.
 */

const CONTINUATION_PREFIX = "oauth-continuation:";
const CONTINUATION_TTL_MS = 10 * 60 * 1000;

const identifierOf = (state: string): string => `${CONTINUATION_PREFIX}${state}`;

/** The `state` a provider authorization URL carries, or null when it carries none. */
export function oauthStateOf(authorizationUrl: string): string | null {
  try {
    return new URL(authorizationUrl).searchParams.get("state");
  } catch {
    return null;
  }
}

/**
 * Park the validated deep link behind the flow's state. Replace-upsert on
 * the state (a re-mint with the same state is the same flow), reaping
 * expired continuations opportunistically. A value the candidate validator
 * refuses registers nothing — the row never carries a foreign realm.
 */
export async function registerOauthContinuation(
  state: string,
  returnTo: string,
  now = new Date(),
): Promise<void> {
  const validated = sanitizeRealmReturnTo("candidate", returnTo);
  if (validated === null) return;
  await getDb().transaction(async (tx) => {
    await tx
      .delete(candidateAuthVerifications)
      .where(
        and(
          like(candidateAuthVerifications.identifier, `${CONTINUATION_PREFIX}%`),
          lte(candidateAuthVerifications.expiresAt, now),
        ),
      );
    await tx
      .delete(candidateAuthVerifications)
      .where(eq(candidateAuthVerifications.identifier, identifierOf(state)));
    await tx.insert(candidateAuthVerifications).values({
      identifier: identifierOf(state),
      value: validated,
      expiresAt: new Date(now.getTime() + CONTINUATION_TTL_MS),
    });
  });
}

/** The live continuation behind `state`, re-validated; null when none, expired, or refused. A read, never a delete. */
export async function readOauthContinuation(
  state: string,
  now = new Date(),
): Promise<string | null> {
  const rows = await getDb()
    .select({ value: candidateAuthVerifications.value })
    .from(candidateAuthVerifications)
    .where(
      and(
        eq(candidateAuthVerifications.identifier, identifierOf(state)),
        gt(candidateAuthVerifications.expiresAt, now),
      ),
    )
    .limit(1);
  return sanitizeRealmReturnTo("candidate", rows[0]?.value);
}

/**
 * The callback interceptor: given the callback request's URL and the
 * better-auth handler's response, attach the parked deep link to exactly
 * the state-less failure landing — a same-origin redirect to `/signin`
 * carrying `error=` and no `returnTo` — and pass every other response
 * through byte-identical (success landings, and failures whose state still
 * lived and therefore already carry their own returnTo).
 */
export async function restoreOauthContinuation(
  requestUrl: URL,
  response: Response,
): Promise<Response> {
  const state = requestUrl.searchParams.get("state");
  const location = response.headers.get("location");
  const isNotRedirectWithState =
    state === null || location === null || response.status < 300 || response.status > 399;
  if (isNotRedirectWithState) {
    return response;
  }
  const landing = new URL(location, requestUrl.origin);
  if (
    landing.origin !== requestUrl.origin ||
    landing.pathname !== "/signin" ||
    !landing.searchParams.has("error") ||
    landing.searchParams.has("returnTo")
  ) {
    return response;
  }
  const returnTo = await readOauthContinuation(state);
  if (returnTo === null) return response;
  landing.searchParams.set("returnTo", returnTo);
  const headers = new Headers(response.headers);
  // Keep the redirect's own shape: relative stays relative.
  headers.set(
    "location",
    location.startsWith("/") ? `${landing.pathname}${landing.search}` : landing.toString(),
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
