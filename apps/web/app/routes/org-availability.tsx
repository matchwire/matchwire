import { redirect } from "react-router";

/**
 * Keep existing staff availability links working through a permanent redirect to the
 * weekly calendar.
 */
// The permanent status speaks to tools; browsers must not replay it from
// cache, or a signed-out revisit never reaches the staff-shell gate.
export function loader() {
  return redirect("/org/calendar", {
    status: 301,
    headers: { "Cache-Control": "no-store" },
  });
}

export function action() {
  return redirect("/org/calendar", {
    status: 301,
    headers: { "Cache-Control": "no-store" },
  });
}

export default function OrgAvailabilityRedirect() {
  return null;
}
