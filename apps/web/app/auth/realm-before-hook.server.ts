import type { Database } from "@matchwire/db";
import { beginAccountOperation } from "./account-operation.server";
import { TWO_FACTOR_CONTINUATION_PATHS } from "./candidate-two-factor-continuation.server";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import type { GenericEndpointContext } from "better-auth";
import { SESSION_NOT_RECENTLY_VERIFIED_CODE } from "./passkey-registration";
import { type AuthRealm, crossRealmPasswordBan } from "./password-ban.server";
import {
  CANDIDATE_RECENT_VERIFICATION_SECONDS,
  isRecentlyVerified,
} from "./recent-verification.server";

/**
 * Each realm's one `hooks.before` (ADR-0098). The library runs a single
 * instance-level hook before every endpoint, so everything a realm does
 * ahead of the library lives in this one middleware, in order.
 *
 * It returns nothing, always: the library treats a returned object as the
 * endpoint's answer (or as a context to merge, where a missing key cannot
 * remove one), so a step here acts by throwing or by editing the request's
 * body or query in place.
 */

export const PASSKEY_REGISTER_OPTIONS_PATH = "/passkey/generate-register-options";
export const PASSKEY_VERIFY_REGISTRATION_PATH = "/passkey/verify-registration";

/**
 * The product names no passkey: a row is told apart by the day it was
 * registered, and the account a device saves is named by the person's email
 * address. A registration carries a `name` in two places — the query of the
 * request that starts it, where the library would hand it to the device as
 * the account's name in place of the email address, and the body of the
 * request that completes it, where the library would store it on the row.
 * Both are dropped, not refused: a client that still sends one registers as
 * before.
 */
export function dropPasskeyRegistrationName(ctx: {
  path?: string;
  body?: unknown;
  query?: unknown;
}): void {
  const carrier =
    ctx.path === PASSKEY_REGISTER_OPTIONS_PATH
      ? ctx.query
      : ctx.path === PASSKEY_VERIFY_REGISTRATION_PATH
        ? ctx.body
        : undefined;
  if (typeof carrier !== "object" || carrier === null) return;
  delete (carrier as Record<string, unknown>).name;
}

/**
 * A candidate adds a passkey only from a session whose person proved who they
 * are a moment ago (docs/decisions/0273): both registration endpoints refuse
 * any other session before the library sees the request. The realm turns the
 * library's own line by the session's age off (`freshAge: 0`), so this step is
 * the one guard. A request with no session is left to the library's own
 * refusal.
 */
export async function refusePasskeyRegistrationNotRecent(
  ctx: GenericEndpointContext,
  windowSeconds: number,
): Promise<void> {
  if (ctx.path !== PASSKEY_REGISTER_OPTIONS_PATH && ctx.path !== PASSKEY_VERIFY_REGISTRATION_PATH) {
    return;
  }
  const session = await getSessionFromCtx(ctx);
  if (session === null) return;
  // `lastVerifiedAt` is the realm's additional field, which the context's type omits.
  if (isRecentlyVerified(session.session as { lastVerifiedAt?: unknown }, windowSeconds)) return;
  throw new APIError("FORBIDDEN", {
    message: "The session's person has not proved who they are recently.",
    code: SESSION_NOT_RECENTLY_VERIFIED_CODE,
  });
}

export const SIGN_UP_PATH = "/sign-up/email";
export const MAGIC_LINK_SIGN_IN_PATH = "/sign-in/magic-link";

/**
 * An account row's `name` and `image` are never taken from a request: the
 * product's sign-up sends an empty name and no image, and the display name
 * a person chooses lives on their profile. A sign-up or a magic-link
 * sign-in that carries either is let through without them — the sign-up's
 * name becomes the empty string the library's body shape requires.
 */
export function dropAccountNameAndImage(ctx: { path?: string; body?: unknown }): void {
  if (ctx.path !== SIGN_UP_PATH && ctx.path !== MAGIC_LINK_SIGN_IN_PATH) return;
  const body = ctx.body;
  if (typeof body !== "object" || body === null) return;
  const fields = body as Record<string, unknown>;
  if (ctx.path === SIGN_UP_PATH) fields.name = "";
  else delete fields.name;
  delete fields.image;
}

const NUL = "\u0000";

/**
 * True when a string anywhere in `value` — a key included — holds a NUL
 * character. Walks arrays and objects without recursion, so the depth of a
 * request body is no limit on it, and visits each container once.
 */
export function containsNul(value: unknown): boolean {
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (current.includes(NUL)) return true;
      continue;
    }
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const item of current) pending.push(item);
      continue;
    }
    for (const [key, item] of Object.entries(current)) {
      if (key.includes(NUL)) return true;
      pending.push(item);
    }
  }
  return false;
}

export const NUL_CHARACTER_CODE = "NUL_CHARACTER_NOT_ALLOWED";

/**
 * PostgreSQL stores no NUL in text, and no request the product accepts
 * carries one: a request with one in its body or its query is refused here,
 * before any endpoint hands it to a statement that would fail. (A path
 * segment is not decoded on the way in, so none arrives through one.)
 */
export function refuseNulCharacter(ctx: { body?: unknown; query?: unknown }): void {
  if (containsNul(ctx.body) || containsNul(ctx.query)) {
    throw new APIError("BAD_REQUEST", {
      message: "A NUL character is not allowed.",
      code: NUL_CHARACTER_CODE,
    });
  }
}

export function realmBeforeHook(db: Database, realm: AuthRealm) {
  const passwordBan = crossRealmPasswordBan(db, realm);
  return createAuthMiddleware(async (ctx) => {
    refuseNulCharacter(ctx);
    if (realm === "candidate") {
      if (
        ctx.request &&
        (ctx.path === SIGN_UP_PATH ||
          TWO_FACTOR_CONTINUATION_PATHS.some((path) => ctx.path === path))
      ) {
        beginAccountOperation(ctx.request, "candidate_created");
      }
      await refusePasskeyRegistrationNotRecent(ctx, CANDIDATE_RECENT_VERIFICATION_SECONDS);
    }
    dropPasskeyRegistrationName(ctx);
    dropAccountNameAndImage(ctx);
    await passwordBan(ctx);
  });
}
