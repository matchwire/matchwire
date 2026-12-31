import { candidateAuthUsers, getDb } from "@matchwire/db";
import { UUID_PATTERN } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { redirect } from "react-router";
import { CANDIDATE_COOKIE_PREFIX, getCandidateAuth } from "./auth/candidate.server";
import { pendingLegalRevision } from "./auth/legal-revision.server";
import { legalNoticeLocation, signInLocation } from "./auth/return-to.server";
import { findOrCreatePerson } from "./profile.server";

/**
 * Candidate-realm session (ADR-0098): better-auth owns the cookie
 * (`mw-cand.session_token`, DB-backed, 30-day rolling) and this module maps
 * it to the `{ personId, email }` shape every loader/action consumes.
 * `personId` anchors on the auth user, and that is the whole identity a
 * candidate face needs: persons are service-global and belong to NO
 * organization (ADR-0070 — `organizations` is the employer entity), so
 * "which organization is this candidate signed in as" is not a question with
 * an answer. Where an employer organization matters it is the JOB's, derived
 * from the row being acted on, never the reader's.
 * The legacy `mw_session` cookie has no verification path; presenting one is
 * equivalent to being signed out. Staff-realm sessions use a separate
 * instance and cookie.
 */

export interface WebSession {
  personId: string;
  /**
   * Shell-menu header: read-only better-auth `user.email` (no writes or schema changes).
   */
  email: string;
  /** Better-auth account creation instant; absent only on defensive repair. */
  createdAt?: Date;
}

/** Better-auth's candidate session cookie name, shared by fail-closed guards. */
export const CANDIDATE_SESSION_COOKIE_NAME = `${CANDIDATE_COOKIE_PREFIX}.session_token`;

/**
 * The signed two-factor PENDING cookie: set after a successful
 * first factor on a 2FA account, consumed by the TOTP verify endpoints.
 * /signin probes its PRESENCE to render the TOTP step on a continuation
 * landing — verification stays server-side (a forged cookie only shows the
 * form; every verify demands the signature and the pending row).
 */
export const CANDIDATE_TWO_FACTOR_COOKIE_NAME = `${CANDIDATE_COOKIE_PREFIX}.two_factor`;

/** Presence probe for the pending cookie ("__Secure-"-prefixed included). */
export function hasCandidateTwoFactorPending(request: Request): boolean {
  return (request.headers.get("cookie") ?? "").includes(`${CANDIDATE_TWO_FACTOR_COOKIE_NAME}=`);
}

/**
 * Defensive repair (spec design note): a session whose user lost its person
 * link (hook contract broken by a manual write) re-anchors idempotently via
 * the same find-or-create path sign-up uses; irreparable ⇒ signed out.
 */
async function repairPersonLink(userId: string, email: string) {
  const db = getDb();
  try {
    const { personId } = await findOrCreatePerson(db, { email });
    await db.update(candidateAuthUsers).set({ personId }).where(eq(candidateAuthUsers.id, userId));
    return { personId, email };
  } catch {
    return null;
  }
}

/** Resolve the candidate session; anything invalid = signed out. */
export async function getCandidateSession(request: Request): Promise<WebSession | null> {
  const result = await getCandidateAuth().api.getSession({ headers: request.headers });
  if (result === null) return null;
  const user = result.user as { id: string; email: string } & Record<string, unknown>;
  const { personId } = user;
  if (typeof personId === "string" && UUID_PATTERN.test(personId)) {
    const parsedCreatedAt =
      user.createdAt instanceof Date
        ? user.createdAt
        : typeof user.createdAt === "string" || typeof user.createdAt === "number"
          ? new Date(user.createdAt)
          : undefined;
    return {
      personId,
      email: user.email,
      ...(parsedCreatedAt !== undefined && !Number.isNaN(parsedCreatedAt.getTime())
        ? { createdAt: parsedCreatedAt }
        : {}),
    };
  }
  return await repairPersonLink(user.id, user.email);
}

/**
 * Candidate-realm gate: no candidate session redirects to `/signin`, carrying
 * the refused GET's destination as `returnTo` so sign-in can restore it.
 *
 * An AUTHENTICATED session then passes the legal-revision gate:
 * while any configured legal document is stale for this person — revised
 * since their last acceptance, or never accepted at all — every gated
 * surface redirects to the shell-less `/legal-notice` interstitial, which
 * IS the completion surface (hence its `skipLegalGate`). Unconfigured
 * deployments skip the check before any DB read.
 *
 * `signedOutLocation` replaces the entrance location for a face whose own
 * URL is not a restorable destination but CARRIES one — the notice page's
 * inner returnTo: the face computes the location from what it
 * knows, and the gate itself stays the one door a signed-out request goes
 * through.
 */
export async function requireCandidateSession(
  request: Request,
  options: { skipLegalGate?: boolean; signedOutLocation?: string } = {},
): Promise<WebSession> {
  const session = await getCandidateSession(request);
  if (session === null) {
    throw redirect(options.signedOutLocation ?? signInLocation("candidate", request));
  }
  if (options.skipLegalGate !== true && (await pendingLegalRevision(session.personId)) !== null) {
    throw redirect(legalNoticeLocation("candidate", request));
  }
  return session;
}

/**
 * Revoke the candidate session and return the clearing `Set-Cookie` headers
 * (`/signout`, stale person). Signed-out callers get empty headers — the
 * redirect still lands.
 */
export async function signOutCandidateHeaders(request: Request): Promise<Headers> {
  try {
    const { headers } = await getCandidateAuth().api.signOut({
      headers: request.headers,
      returnHeaders: true,
    });
    return headers;
  } catch {
    return new Headers();
  }
}
