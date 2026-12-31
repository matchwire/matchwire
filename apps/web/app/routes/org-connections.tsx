import { redirect } from "react-router";
import { staffSettingsHref } from "../components/settings-params";

/** Preserve staff bookmarks by opening the connections tab over the staff home. */
// The permanent status speaks to tools; browsers must not replay it from
// cache, or a signed-out revisit never reaches the staff-shell gate.
export function loader() {
  return redirect(staffSettingsHref("connections"), {
    status: 301,
    headers: { "Cache-Control": "no-store" },
  });
}

export function action() {
  return redirect(staffSettingsHref("connections"), {
    status: 301,
    headers: { "Cache-Control": "no-store" },
  });
}

export default function OrgConnectionsRedirect() {
  return null;
}
