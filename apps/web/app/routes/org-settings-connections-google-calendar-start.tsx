import { data } from "react-router";
import { isCalendarConfigured, startCalendarConnect } from "../calendar-connections.server";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/org-settings-connections-google-calendar-start";

/**
 * The STAFF calendar connect kick-off (ADR-0169 revised): the
 * candidate start's shape — a document-navigation POST from the settings
 * modal (an external 303 is not a fetcher's to follow) that mints the
 * staff-realm one-shot state cookie and forwards to Google's account
 * chooser. `requireFullStaff` (evaluators hold no calendar surface — the
 * typed 403); dark env refuses — the UI renders no button then, so only a
 * forged post lands here. No default export: this is wire, never a
 * rendered page.
 */
export async function action({ request, context }: Route.ActionArgs) {
  await requireFullStaff(request, context);
  if (!isCalendarConfigured()) {
    throw data(null, { status: 400 });
  }
  return startCalendarConnect(request, "staff");
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
