import { redirect } from "react-router";

/**
 * Preserves the retired SSO URL as a permanent redirect to the authentication
 * tab, which absorbed the page (the org-security.tsx shape). Registration
 * stays under the staff shell on purpose: a signed-out document request meets
 * the staff gate FIRST and bounces to `/org/signin?returnTo=/org/sso`, so
 * completing sign-in replays this 301 onto the staff destination.
 */
// The permanent status speaks to tools; browsers must not replay it from
// cache, or a signed-out revisit never reaches the staff-shell gate.
export function loader() {
  return redirect("/org/auth", { status: 301, headers: { "Cache-Control": "no-store" } });
}

export function action() {
  return redirect("/org/auth", { status: 301, headers: { "Cache-Control": "no-store" } });
}

export default function OrgSsoRedirect() {
  return null;
}
