import { data } from "react-router";
import { completeCalendarCallback, isCalendarConfigured } from "../calendar-connections.server";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/org-settings-connections-google-calendar-callback";

/**
 * Redirect-only OAuth callback for the STAFF calendar connections
 * (ADR-0169 revised). `requireFullStaff` gates it on top of the
 * staff-realm one-shot state cookie — a stolen state alone can never attach
 * a calendar to somebody else. Every terminal path lands back on the
 * settings modal's connections tab (`/org?settings=connections` — the staff
 * home, the org connector callback's landing) with a presentation hint, never
 * an error detail.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  if (!isCalendarConfigured()) throw data(null, { status: 404 });
  return await completeCalendarCallback(session.personId, request, {}, "staff");
}

export default function OrgSettingsConnectionsGoogleCalendarCallback() {
  return null;
}
