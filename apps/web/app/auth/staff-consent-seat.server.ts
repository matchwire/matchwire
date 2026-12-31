import { getDb, getOrgMembership } from "@matchwire/db";
import { getStaffSession, type StaffSession } from "../staff-session.server";
import { evaluatorConsentScopes, STAFF_CONSENT_KEEPALIVE_SCOPE } from "./staff-consent-groups";

/**
 * Which form of the staff consent screen a person is shown, and how wide an
 * acceptance grants: `"full"` for an admin or a member, `"evaluator"`
 * for everybody else on a staff session — the evaluator seat, a seat this
 * function has not been taught, and a login with no roster row. The narrow
 * side is the default because this decides a GRANT: a seat nobody could read
 * as full is not handed the hiring team's scopes.
 */
export type StaffConsentSeat = "full" | "evaluator";

type SeatSession = Pick<StaffSession, "organizationId" | "personId">;

/** Settings keep a missing membership distinct so the connection remains revocable but unavailable. */
export async function staffMembershipSeat(session: SeatSession): Promise<StaffConsentSeat | null> {
  const membership = await getOrgMembership(
    getDb(),
    { organizationId: session.organizationId },
    { personId: session.personId },
  );
  if (membership === null) return null;
  return membership.role === "admin" || membership.role === "member" ? "full" : "evaluator";
}

/** Ask again at acceptance. A missing membership still gets only the evaluator form. */
export async function staffConsentSeat(session: SeatSession): Promise<StaffConsentSeat> {
  return (await staffMembershipSeat(session)) ?? "evaluator";
}

/**
 * What an acceptance grants a person in the evaluator seat: of the scopes the
 * decision would grant — the signed ask, or the subset the decision already
 * names — the ones that seat can use, which the consent endpoint checks
 * against the signed ask and grants in its place. With nothing the seat can
 * use there is nothing to grant, and the acceptance becomes a refusal.
 */
export function evaluatorAcceptance(
  oauthQuery: string,
  chosen?: string,
): { accept: boolean; scope?: string } {
  const asked = (chosen ?? new URLSearchParams(oauthQuery).get("scope") ?? "").split(" ");
  const scopes = evaluatorConsentScopes(asked);
  return scopes.some((scope) => scope !== STAFF_CONSENT_KEEPALIVE_SCOPE)
    ? { accept: true, scope: scopes.join(" ") }
    : { accept: false };
}

/**
 * The consent decision as the seat held NOW allows it — the one place the
 * grant is held to the seat, in front of the authorization server's consent
 * endpoint on both ways in: the consent page's action and a decision posted
 * to the endpoint directly. An acceptance by anyone who is not an admin or a
 * member is rewritten to {@link evaluatorAcceptance}; a refusal, a full seat,
 * and a request this cannot read (no session, no JSON body) pass through
 * untouched, for the endpoint's own answer.
 */
export async function consentDecisionForSeat(request: Request): Promise<Request> {
  const body: unknown = await request
    .clone()
    .json()
    .catch(() => null);
  if (typeof body !== "object" || body === null) return request;
  const decision = body as { accept?: unknown; oauth_query?: unknown; scope?: unknown };
  if (decision.accept !== true || typeof decision.oauth_query !== "string") return request;
  const session = await getStaffSession(request);
  if (session === null || (await staffConsentSeat(session)) === "full") return request;
  const { scope: _asked, ...rest } = decision;
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    method: request.method,
    headers,
    body: JSON.stringify({
      ...rest,
      ...evaluatorAcceptance(
        decision.oauth_query,
        typeof decision.scope === "string" ? decision.scope : undefined,
      ),
    }),
  });
}
