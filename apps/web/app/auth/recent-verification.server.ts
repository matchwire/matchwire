import type { betterAuth } from "better-auth";
import { logServerError } from "../error-log.server";

/**
 * When a session's person last proved who they are, and whether that was
 * recent (docs/decisions/0273). Each session row keeps one time,
 * `lastVerifiedAt`: set when the session is made by a sign-in, and set again
 * when a password typed afterwards is accepted. It is kept per session, so a
 * sign-in on another device says nothing about this one.
 *
 * This file is the only place that compares the time with the clock and the
 * only place that writes it after the session is made. A face or an action
 * asks `isRecentlyVerified` and never reads the column itself.
 */

/** How long after the last verification a candidate may skip the password, in seconds. */
export const CANDIDATE_RECENT_VERIFICATION_SECONDS = 15 * 60;
/** The staff realm's length. Its own constant, so one realm can change without the other. */
export const STAFF_RECENT_VERIFICATION_SECONDS = 15 * 60;

type AnyAuth = ReturnType<typeof betterAuth>;
type AuthContext = Awaited<AnyAuth["$context"]>;

/** What both realms' instances share, as far as this file uses them. */
export interface RecentVerificationAuth {
  api: {
    getSession: (input: { headers: Headers }) => Promise<{
      user: { id: string };
      session: { token: string };
    } | null>;
  };
  $context: Promise<AuthContext>;
}

function verifiedAtMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" && value !== "") return new Date(value).getTime();
  return Number.NaN;
}

/**
 * Whether the session's person proved who they are less than `windowSeconds`
 * ago. A session with no time, or a time that cannot be read, is not recent.
 */
export function isRecentlyVerified(
  session: { lastVerifiedAt?: unknown } | null | undefined,
  windowSeconds: number,
  now: number = Date.now(),
): boolean {
  const at = verifiedAtMs(session?.lastVerifiedAt);
  if (!Number.isFinite(at)) return false;
  return now - at < windowSeconds * 1000;
}

/**
 * The time a session row starts with, for both realms' session-create hooks.
 * The library builds a replacement session (two-factor activation and
 * turning two-factor off) from the session it replaces, and the replacement
 * keeps that session's time, an empty one included: replacing a session
 * proves nothing about the person. Every other session is a sign-in, or the
 * session a password change makes, and starts now.
 */
export function verificationTimeForNewSession(
  session: Record<string, unknown>,
  now: Date = new Date(),
): { lastVerifiedAt: Date | null } {
  if (!Object.hasOwn(session, "lastVerifiedAt")) return { lastVerifiedAt: now };
  const carried = session.lastVerifiedAt;
  return { lastVerifiedAt: carried instanceof Date ? carried : null };
}

/**
 * Set the session's time to now: its person has just typed a password that
 * was accepted. The write goes through the library's adapter. It never
 * throws — the operation that the password allowed has already happened, and
 * a time left old only means the person is asked again.
 */
export async function markSessionVerified(
  auth: Pick<RecentVerificationAuth, "$context">,
  sessionToken: string,
): Promise<void> {
  try {
    const ctx = await auth.$context;
    await ctx.internalAdapter.updateSession(sessionToken, { lastVerifiedAt: new Date() });
  } catch (error) {
    logServerError(error);
  }
}

/**
 * The `cookie` header a browser sends after an answer: the cookies it sent
 * (`sent`, a `cookie` header's value), then the ones the answer sets, and
 * when a name comes twice the later value stands. The library sets one name
 * twice when it extends a session's expiry and then replaces that session in
 * the same answer. Attributes are dropped, and a cookie the answer expires
 * stays with its empty value.
 */
export function cookieAfterAnswer(answer: Headers, sent = ""): string {
  const held = new Map<string, string>();
  const pairs = [
    ...sent.split(";"),
    ...answer.getSetCookie().map((line) => line.split(";")[0] ?? ""),
  ];
  for (const raw of pairs) {
    const pair = raw.trim();
    if (pair === "") continue;
    held.set(pair.split("=")[0] ?? "", pair);
  }
  return [...held.values()].join("; ");
}

/**
 * A read of `request` as the browser would send it after `answer`: the same
 * URL and headers, with the answer's cookies laid over the sent ones. For a
 * loader that runs in its own action's request (a page send without
 * JavaScript), which still carries only the cookies the browser sent.
 */
export function requestAfterAnswer(request: Request, answer: Headers): Request {
  const headers = new Headers(request.headers);
  headers.set("cookie", cookieAfterAnswer(answer, request.headers.get("cookie") ?? ""));
  return new Request(request.url, { headers });
}

/**
 * `markSessionVerified` for one session, when its person holds a password. A
 * person without one typed nothing that was checked, so their time stays.
 *
 * The caller says which headers name the session, and only that part of them
 * is read: `request` reads the request's `cookie` — the session the password
 * was checked for — and `response` reads the `set-cookie` of the library's
 * own answer, the session that replaced it. A request can carry any header a
 * client likes, a `set-cookie` included, so the kind is never guessed from
 * what the headers hold. Never throws.
 */
export async function markPasswordVerifiedSession(
  auth: RecentVerificationAuth,
  named: { request: Headers } | { response: Headers },
): Promise<void> {
  try {
    const cookie =
      "request" in named ? (named.request.get("cookie") ?? "") : cookieAfterAnswer(named.response);
    if (cookie === "") return;
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    if (session === null) return;
    const ctx = await auth.$context;
    const holdsPassword = (await ctx.internalAdapter.findAccounts(session.user.id)).some(
      (account) => account.providerId === "credential" && typeof account.password === "string",
    );
    if (!holdsPassword) return;
    await markSessionVerified(auth, session.session.token);
  } catch (error) {
    logServerError(error);
  }
}
