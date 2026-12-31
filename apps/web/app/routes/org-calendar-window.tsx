import { data } from "react-router";
import {
  type BusyInterval,
  type CalendarBusyAnswer,
  loadCalendarBusyUnion,
} from "../calendar-connections.server";
import { resolveBusyWindow } from "../lib/busy-window";
import { guardRead } from "../lib/transport-failure";
import { requireFullStaff } from "../org.server";
import {
  loadStaffCalendarOverview,
  type StaffCalendarOverview,
} from "../staff-availability.server";
import type { Route } from "./+types/org-calendar-window";

/**
 * `GET /org/calendar/window?from=&to=` — the decision panel's 3-day calendar
 * read: the SAME supply `/org/calendar`'s loader renders —
 * the viewer's own availability, the viewer's own confirmed interviews,
 * and the viewer's own Google busy union — cut to one window. Nobody
 * else's availability ever leaves here (E18 symmetric non-disclosure), and
 * an unconnected calendar answers an honest empty busy set (the connection
 * entrance stays the calendar page's). Beside the union it says what the
 * union is not (D-445): a live calendar that did not answer the window, and
 * an expired connection — presence only, never which one. Pull-only,
 * display-only, nothing persisted. No default export: this is wire, never a
 * rendered page.
 *
 * The window contract is the busy routes' (`lib/busy-window.ts`): a
 * malformed, reversed or oversized ask is a forged one and earns the typed
 * 400; a window outside the grid's horizon is an honest nothing — the
 * display-only read degrades to an empty supply, the busy routes' own
 * posture, instead of a refusal the panel could only show as a spinner.
 */

interface WindowSupply extends Pick<CalendarBusyAnswer, "unread" | "expired"> {
  timeZone: string | null;
  slots: StaffCalendarOverview["slots"];
  interviews: StaffCalendarOverview["interviews"];
  busy: BusyInterval[];
}

/** The outside-horizon answer: the same shape, nothing in it, no read made. */
const EMPTY_WINDOW: WindowSupply = {
  timeZone: null,
  slots: [],
  interviews: [],
  busy: [],
  unread: false,
  expired: false,
};

export async function loader({ request, context }: Route.LoaderArgs): Promise<WindowSupply> {
  const session = await requireFullStaff(request, context);
  const resolved = resolveBusyWindow(new URL(request.url), Date.now());
  if (resolved.kind === "invalid") {
    throw data({ error: "invalid_window" }, { status: 400 });
  }
  if (resolved.kind === "outside") return EMPTY_WINDOW;
  const { from, to } = resolved;
  const overview = await loadStaffCalendarOverview(
    { organizationId: session.organizationId },
    session.personId,
  );
  const inWindow = (startsAt: Date, endsAt: Date | null) =>
    startsAt.getTime() < to.getTime() &&
    (endsAt ?? new Date(startsAt.getTime() + 3_600_000)).getTime() > from.getTime();
  // Only a live grant is dialed; a person whose every connection expired is
  // answered from the page's own status, with no read made.
  const union =
    overview.calendar.configured && overview.calendar.live
      ? await loadCalendarBusyUnion(session.personId, { from, to })
      : null;
  return {
    timeZone: overview.timeZone,
    slots: overview.slots.filter((slot) => inWindow(slot.startsAt, slot.endsAt)),
    interviews: overview.interviews.filter((entry) => inWindow(entry.startsAt, entry.endsAt)),
    busy: union?.intervals ?? [],
    unread: union?.unread ?? false,
    expired: union?.expired ?? overview.calendar.expired,
  };
}

/** A read cut off before the server's answer stays in the open calendar panel (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

export async function action() {
  return new Response(null, { status: 405, headers: { Allow: "GET" } });
}

// A selection move of the hosting surface re-reads nothing here — the decision surfaces keep this read resident while the calendar window is mounted, and a
// navigation waits for every read it carries.
export { shouldRevalidateResidentRead as shouldRevalidate } from "../lib/selection-revalidate";
