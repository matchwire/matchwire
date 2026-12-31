import { data } from "react-router";
import { completeCalendarCallback, isCalendarConfigured } from "../calendar-connections.server";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/settings-connections-google-calendar-callback";

/**
 * Redirect-only OAuth callback for the candidate's calendar connections
 * (ADR-0169). The candidate session gates it on top of the one-shot state
 * cookie — a stolen state alone can never attach a calendar to somebody
 * else. Every terminal path lands back on the settings modal's connections
 * tab (PRG) with a presentation hint, never an error detail.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  if (!isCalendarConfigured()) throw data(null, { status: 404 });
  return await completeCalendarCallback(session.personId, request);
}

export default function SettingsConnectionsGoogleCalendarCallback() {
  return null;
}
