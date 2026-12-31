import { data } from "react-router";
import { isCalendarConfigured, startCalendarConnect } from "../calendar-connections.server";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/settings-connections-google-calendar-start";

/**
 * The calendar connect kick-off (ADR-0169): a document-navigation POST from
 * the settings modal (an external 303 is not a fetcher's to follow) that
 * mints the one-shot state cookie and forwards to Google's account chooser.
 * Dark env refuses — the UI renders no button then, so only a forged post
 * lands here. No default export: this is wire, never a rendered page.
 */
export async function action({ request }: Route.ActionArgs) {
  await requireCandidateSession(request);
  if (!isCalendarConfigured()) {
    throw data(null, { status: 400 });
  }
  return startCalendarConnect(request);
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
