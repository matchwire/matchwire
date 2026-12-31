import { redirectDocument } from "react-router";
import { STAFF_MCP_OAUTH_AUTHORIZE_PATH } from "../auth/staff.server";
import { documentSearchParams } from "../lib/document-request";
import type { Route } from "./+types/org-oauth-authorize";

/**
 * Staff MCP OAuth login-resume trampoline — the candidate
 * trampoline's symmetric twin. The `/api/org-auth/oauth2/authorize` interceptor
 * sends a signed-out authorization here via
 * `/org/signin?returnTo=/org/oauth/authorize?…` — the staff returnTo
 * restoration lands back on this path after login, and the loader forwards
 * the authorization query to the real plugin endpoint (which now sees the
 * session and proceeds to consent). The post-login `redirect(returnTo)` is
 * followed as a client navigation, so this loader is called on the `.data`
 * URL with `_routes`; only that artifact is dropped, the page request's
 * query goes through whole. The redirect is a DOCUMENT redirect: the
 * destination is a resource route, and React Router follows a relative
 * redirect without `X-Remix-Reload-Document` as a client navigation, which
 * would call the endpoint on its `.data` URL and land on a 404. Never a
 * landing page: with no session the interceptor simply routes through
 * `/org/signin` again.
 */
export function loader({ request }: Route.LoaderArgs) {
  throw redirectDocument(
    `${STAFF_MCP_OAUTH_AUTHORIZE_PATH}?${documentSearchParams(request).toString()}`,
  );
}
