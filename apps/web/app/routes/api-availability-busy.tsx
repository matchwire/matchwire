import { data } from "react-router";
import { loadCalendarBusyUnion } from "../calendar-connections.server";
import { resolveBusyWindow } from "../lib/busy-window";
import { guardRead } from "../lib/transport-failure";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/api-availability-busy";

/**
 * The availability grid's on-demand busy read (ADR-0169): pull the person's
 * connected calendars' free/busy for the visible window and answer the
 * leveled union, with whether a live calendar went unread and whether a
 * connection has expired (D-445). Nothing is persisted — every window change
 * re-asks. Dark env or zero connections answer the honest empty set. The window contract
 * lives in the shared `lib/busy-window` (the staff route answers the same
 * vocabulary). No default export: this is wire, never a rendered page.
 */

export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const window = resolveBusyWindow(new URL(request.url), Date.now());
  if (window.kind === "invalid") {
    // typed 400 — never a 500 (the candidates-count `invalid_search` posture).
    throw data({ error: "invalid_window" }, { status: 400 });
  }
  // A window outside the horizon degrades to nothing shown, never a refusal:
  // this overlay is display-only, and a fetcher throw on a resource route
  // rises to the root boundary and would replace the editing surface itself.
  if (window.kind === "outside") {
    return { intervals: [], unread: false, expired: false };
  }
  return await loadCalendarBusyUnion(session.personId, window);
}

/** A read cut off before the server's answer stays in the calendar's status seat (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

export async function action() {
  return new Response(null, { status: 405, headers: { Allow: "GET" } });
}
