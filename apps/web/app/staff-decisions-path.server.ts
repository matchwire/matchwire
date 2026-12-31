import { redirect } from "react-router";
import { documentPathname, documentSearchParams, withQuery } from "./lib/document-request";
import { STAFF_DECISIONS_HREF } from "./lib/staff-home";
import { getCandidateSession } from "./session.server";
import { getStaffSession } from "./staff-session.server";

/**
 * The two decision route modules are registered under both `/decisions…` and
 * `/org/decisions…`, and the PATH names the realm (ADR-0240, D-126): `/org/decisions…` is the
 * staff arm and `/decisions…` is
 * the candidate's, whatever sessions the browser holds. Their loaders and
 * actions ask `isStaffDecisionsRequest` first, and on the candidate path run
 * `rescueLegacyDecisionsUrl` before any gate.
 */

const REALM_PARAM = "realm";

const CANDIDATE_DECISIONS_PATH = "/decisions";

/** A redirect whose target depends on the session is never cached (ADR-0240). */
const NO_STORE = { "Cache-Control": "no-store" } as const;

/**
 * Whether a request addresses the staff decisions surface by its path. A
 * client-side navigation's loader fetch arrives as `<path>.data`, so the
 * document path decides.
 */
export function isStaffDecisionsRequest(request: Request): boolean {
  const pathname = documentPathname(request);
  return pathname === STAFF_DECISIONS_HREF || pathname.startsWith(`${STAFF_DECISIONS_HREF}/`);
}

/**
 * The old-URL rescue on the candidate path, two rules in this order.
 *
 * One: a `realm` query — the candidate doors' old pin, in
 * sent mail, agent seat URLs and bookmarks — is dropped with a 301 to the same
 * path, the rest of the query kept. The target does not depend on the session,
 * so it is cacheable and answers every visitor alike, signed out included.
 *
 * Two: mail already sent to staff, and staff bookmarks, still say
 * `/decisions…`. A browser holding a staff session and NO candidate session is
 * sent to the same place under `/org/decisions`, query kept, as a 302 that is never cached — the answer changes the day the
 * same person signs in as a candidate. It reads the sessions without their
 * account-state gates (onboarding, password change, 2FA): the destination's
 * loader owns those. The kind is never consulted — a browser holding both
 * sessions gets the candidate surface even for a staff kind. The target is built from the
 * document URL, so a data request leaks neither `.data` nor `_routes`.
 * Loaders and actions both call it: a stale form's POST must not fall through
 * to the candidate sign-in.
 */
export async function rescueLegacyDecisionsUrl(request: Request): Promise<void> {
  const params = documentSearchParams(request);
  if (params.has(REALM_PARAM)) {
    params.delete(REALM_PARAM);
    throw redirect(withQuery(documentPathname(request), params), { status: 301 });
  }
  if ((await getCandidateSession(request)) !== null || (await getStaffSession(request)) === null)
    return;
  const rest = documentPathname(request).slice(CANDIDATE_DECISIONS_PATH.length);
  throw redirect(withQuery(`${STAFF_DECISIONS_HREF}${rest}`, params), { headers: NO_STORE });
}
