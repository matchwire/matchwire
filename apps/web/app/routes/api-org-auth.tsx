import { getDb, refreshTokenHoldsOfflineAccess } from "@matchwire/db";
import { redirect } from "react-router";
import {
  canonicalPublicRequest,
  exchangeMcpGrant,
  keepOfflineAccess,
  MCP_OAUTH_CONSENT_ENDPOINT,
  refuseAuthorizeMethod,
  refuseScopeThatNamesNothing,
  rejectMismatchedResource,
} from "../auth/mcp-oauth.server";
import { consentDecisionForSeat } from "../auth/staff-consent-seat.server";
import {
  getStaffAuth,
  handleStaffAuthRequest,
  STAFF_MCP_OAUTH_AUTHORIZE_PATH,
  STAFF_AUTH_BASE_PATH,
  STAFF_MCP_OAUTH_AUTHORIZE_RESUME_PAGE,
  STAFF_MCP_OAUTH_TOKEN_PATH,
} from "../auth/staff.server";
import { orgMcpConnectUrl } from "../connections.server";
import type { Route } from "./+types/api-org-auth";

/**
 * The staff-realm better-auth mount delegates `/api/org-auth/*`
 * verbatim to the staff instance — disjoint from the candidate handler at
 * `/api/auth/*` (separate tables, cookies, secrets). SSO callbacks pass
 * through the callback-scope wrapper (see handleStaffAuthRequest).
 *
 * Three MCP OAuth requests are intercepted BEFORE the delegation —
 * the candidate interceptor's symmetric twin (routes/api-auth.tsx), same
 * app policy the plugin does not own:
 *
 * - `GET /api/org-auth/oauth2/authorize`: consent is mandatory for every
 *   authorization (`prompt=consent` is forced server-side — without it the
 *   plugin silently issues a code against an ambient session, a consent
 *   bypass any registered client could exploit), and a signed-out flow is
 *   routed through `/org/signin?returnTo=/org/oauth/authorize?…` so the
 *   staff returnTo restoration resumes the authorization after login. A
 *   request whose `scope` parameter names no scope (`scope=`, or spaces
 *   only) is refused with `invalid_scope` on the client's redirect URI
 *   AFTER the delegation, in place of a consent page that would list no
 *   permission (`refuseScopeThatNamesNothing`); a request without the
 *   parameter is not such a request and gets the client's whole list. The
 *   endpoint answers that navigation only: the plugin also takes the request
 *   as a POST and answers it from a stored consent, so a POST, PUT, PATCH or
 *   DELETE is refused here with 405, before the session or the body is read.
 * - `POST /api/org-auth/oauth2/token`: RFC 8707 resource indication against
 *   the EMPLOYER resource (`<MW_PUBLIC_BACKEND_URL>/mcp/org`) — the
 *   candidate resource `/mcp` is a mismatch here like any other; without
 *   the env the plugin's loopback floor is the only resource and its own
 *   `invalid_target` answers. A refresh that names scopes without
 *   `offline_access` gets that scope back (`keepOfflineAccess`), so that
 *   asking for less never ends the connection.
 * - `POST /api/org-auth/oauth2/consent`: an acceptance is held to the seat
 *   the accepting person holds now (`consentDecisionForSeat`) — a person in
 *   the evaluator seat is granted that seat's scopes among the signed ask,
 *   whether the decision came from the consent page or was posted here
 *   directly. The plugin itself grants whatever the signed query asked.
 *
 * The interceptors run on the canonicalized public-origin request and sit
 * BEFORE handleStaffAuthRequest; the SAML ACS gate inside it only matches
 * `/sso/saml2` paths and never these.
 */

async function handleMcpAuthorize(request: Request, url: URL): Promise<Response> {
  const session = await getStaffAuth().api.getSession({ headers: request.headers });
  if (session === null) {
    const resume = `${STAFF_MCP_OAUTH_AUTHORIZE_RESUME_PAGE}?${url.searchParams.toString()}`;
    return redirect(`/org/signin?returnTo=${encodeURIComponent(resume)}`);
  }
  url.searchParams.set("prompt", "consent");
  const authorization = new Request(url, { headers: request.headers });
  return refuseScopeThatNamesNothing(authorization, await handleStaffAuthRequest(authorization), {
    basePath: STAFF_AUTH_BASE_PATH,
    secret: async () => (await getStaffAuth().$context).secret,
  });
}

export async function loader({ request }: Route.LoaderArgs) {
  const canonical = canonicalPublicRequest(request);
  const url = new URL(canonical.url);
  if (url.pathname === STAFF_MCP_OAUTH_AUTHORIZE_PATH) return handleMcpAuthorize(canonical, url);
  return handleStaffAuthRequest(canonical);
}

export async function action({ request }: Route.ActionArgs) {
  const canonical = canonicalPublicRequest(request);
  const { pathname } = new URL(canonical.url);
  if (pathname === STAFF_MCP_OAUTH_AUTHORIZE_PATH) return refuseAuthorizeMethod();
  if (pathname === STAFF_MCP_OAUTH_TOKEN_PATH) {
    const rejection = await rejectMismatchedResource(canonical, orgMcpConnectUrl());
    if (rejection !== null) return rejection;
    const kept = await keepOfflineAccess(canonical, (token) =>
      refreshTokenHoldsOfflineAccess(getDb(), "staff", token),
    );
    return exchangeMcpGrant(kept, "staff", handleStaffAuthRequest);
  }
  if (pathname === `${STAFF_AUTH_BASE_PATH}${MCP_OAUTH_CONSENT_ENDPOINT}`) {
    return handleStaffAuthRequest(await consentDecisionForSeat(canonical));
  }
  return handleStaffAuthRequest(canonical);
}
