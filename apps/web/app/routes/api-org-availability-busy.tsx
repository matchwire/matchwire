import { data } from "react-router";
import { loadCalendarBusyUnion } from "../calendar-connections.server";
import { resolveBusyWindow } from "../lib/busy-window";
import { guardRead } from "../lib/transport-failure";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/api-org-availability-busy";

/**
 * The staff calendar's on-demand busy read (ADR-0169 revised):
 * the candidate `api-availability-busy` wire under the staff gate
 * (`requireFullStaff` — evaluators hold no calendar surface). The window
 * contract is the shared `lib/busy-window` vocabulary, the body the same
 * person-scoped answer (the union, an unread live calendar, an expired
 * connection) — pull-only, display-only, nothing persisted; dark env or zero
 * connections answer the honest empty set. No default export:
 * this is wire, never a rendered page.
 */

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const window = resolveBusyWindow(new URL(request.url), Date.now());
  if (window.kind === "invalid") {
    // typed 400 — never a 500 (the candidates-count `invalid_search` posture).
    throw data({ error: "invalid_window" }, { status: 400 });
  }
  // Outside the horizon degrades to nothing shown, never a refusal — the
  // overlay is display-only and must not replace the page it decorates.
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
