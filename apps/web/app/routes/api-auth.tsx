import { getDb, refreshTokenHoldsOfflineAccess } from "@matchwire/db";
import { redirect } from "react-router";
import {
  CANDIDATE_AUTH_BASE_PATH,
  getCandidateAuth,
  MCP_OAUTH_AUTHORIZE_PATH,
  MCP_OAUTH_AUTHORIZE_RESUME_PAGE,
  MCP_OAUTH_TOKEN_PATH,
} from "../auth/candidate.server";
import { logAuthServerFailure } from "../auth/auth-logger.server";
import {
  canonicalPublicRequest,
  exchangeMcpGrant,
  keepOfflineAccess,
  refuseAuthorizeMethod,
  refuseScopeThatNamesNothing,
  rejectMismatchedResource,
} from "../auth/mcp-oauth.server";
import { restoreOauthContinuation } from "../auth/oauth-continuation.server";
import { mcpConnectUrl } from "../connections.server";
import type { Route } from "./+types/api-auth";

/**
 * The candidate-realm better-auth mount is a splat resource route
 * delegating `/api/auth/*` verbatim to the instance handler — the official
 * React Router integration shape. The staff realm mounts separately at
 * `/api/org-auth/*`; the two never share a handler.
 *
 * Two MCP OAuth requests are intercepted BEFORE the delegation —
 * app policy the plugin does not own:
 *
 * - `GET /api/auth/oauth2/authorize`: consent is mandatory for every
 *   authorization (`prompt=consent` is forced server-side — without it the
 *   plugin silently issues a code against an ambient session, a consent
 *   bypass any registered client could exploit), and a signed-out flow is
 *   routed through `/signin?returnTo=/oauth/authorize?…` so the shipped
 *   deep-link restoration resumes the authorization after login (the
 *   plugin's own cookie-resume path stays unused: it re-runs the authorize
 *   inside whatever endpoint set the session cookie, which the form-action
 *   sign-in flow cannot surface as a browser redirect). A request whose
 *   `scope` parameter names no scope (`scope=`, or spaces only) is refused
 *   with `invalid_scope` on the client's redirect URI AFTER the delegation,
 *   in place of a consent page that would list no permission
 *   (`refuseScopeThatNamesNothing`); a request without the parameter is
 *   not such a request and gets the client's whole list. The endpoint answers
 *   that navigation only: the plugin also takes the request as a POST and
 *   answers it from a stored consent, so a POST, PUT, PATCH or DELETE is
 *   refused here with 405, before the session or the body is read.
 * - `POST /api/auth/oauth2/token`: RFC 8707 resource indication — when the
 *   canonical MCP resource is configured (`MW_PUBLIC_BACKEND_URL`), a
 *   mismatched `resource` parameter is refused here, naming the variable,
 *   before the plugin's own `invalid_target`; without the env the plugin's
 *   loopback floor is the only resource and its check alone answers. A
 *   refresh that names scopes without `offline_access` gets that scope back
 *   (`keepOfflineAccess`), so that asking for less never ends the connection.
 *
 * Every delegated answer passes through `logAuthServerFailure`: a 5xx the
 * library shaped is written as one folded record (the library itself writes
 * nothing for it under `onAPIError.throw`). One response is amended AFTER
 * the delegation:
 *
 * - `GET /api/auth/callback/*` landing on `/signin?error=…` with
 *   no returnTo of its own — the state-less retry, where better-auth has
 *   already lost the flow's errorCallbackURL — gets the deep link the
 *   /signin action parked behind that state. Every other callback response
 *   passes through as is.
 */

const OAUTH_CALLBACK_PREFIX = `${CANDIDATE_AUTH_BASE_PATH}/callback/`;

async function delegate(request: Request): Promise<Response> {
  return logAuthServerFailure("candidate", request, await getCandidateAuth().handler(request));
}

async function handleMcpAuthorize(request: Request, url: URL): Promise<Response> {
  const session = await getCandidateAuth().api.getSession({
    headers: request.headers,
  });
  if (session === null) {
    const resume = `${MCP_OAUTH_AUTHORIZE_RESUME_PAGE}?${url.searchParams.toString()}`;
    return redirect(`/signin?returnTo=${encodeURIComponent(resume)}`);
  }
  url.searchParams.set("prompt", "consent");
  const authorization = new Request(url, { headers: request.headers });
  return refuseScopeThatNamesNothing(authorization, await delegate(authorization), {
    basePath: CANDIDATE_AUTH_BASE_PATH,
    secret: async () => (await getCandidateAuth().$context).secret,
  });
}

export async function loader({ request }: Route.LoaderArgs) {
  const canonical = canonicalPublicRequest(request);
  const url = new URL(canonical.url);
  if (url.pathname === MCP_OAUTH_AUTHORIZE_PATH) return handleMcpAuthorize(canonical, url);
  const response = await delegate(canonical);
  if (url.pathname.startsWith(OAUTH_CALLBACK_PREFIX)) {
    return restoreOauthContinuation(url, response);
  }
  return response;
}

export async function action({ request }: Route.ActionArgs) {
  const canonical = canonicalPublicRequest(request);
  const { pathname } = new URL(canonical.url);
  if (pathname === MCP_OAUTH_AUTHORIZE_PATH) return refuseAuthorizeMethod();
  if (pathname === MCP_OAUTH_TOKEN_PATH) {
    const rejection = await rejectMismatchedResource(canonical, mcpConnectUrl());
    if (rejection !== null) return rejection;
    const kept = await keepOfflineAccess(canonical, (token) =>
      refreshTokenHoldsOfflineAccess(getDb(), "candidate", token),
    );
    return exchangeMcpGrant(kept, "candidate", delegate);
  }
  return delegate(canonical);
}
