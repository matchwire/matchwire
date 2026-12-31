import { redirect } from "react-router";
import { staffSettingsHref } from "../components/settings-params";

/**
 * Preserves the retired staff security page as a permanent redirect into the
 * settings modal's security tab over staff home (the candidate
 * `profile-security.tsx` shape). Registration stays under the staff shell on
 * purpose: a signed-out document request meets the staff gate FIRST and
 * bounces to `/org/signin?returnTo=/org/security`, so completing sign-in
 * replays this 301 and the person lands on the staff entrance's own modal —
 * never the candidate or public face of `/`.
 */
// The permanent status speaks to tools; browsers must not replay it from
// cache, or a signed-out revisit never reaches the staff-shell gate.
export function loader() {
  return redirect(staffSettingsHref("security"), {
    status: 301,
    headers: { "Cache-Control": "no-store" },
  });
}

export function action() {
  return redirect(staffSettingsHref("security"), {
    status: 301,
    headers: { "Cache-Control": "no-store" },
  });
}

export default function OrgSecurityRedirect() {
  return null;
}
