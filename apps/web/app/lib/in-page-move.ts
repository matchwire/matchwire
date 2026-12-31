import { type LinkProps, type NavigateOptions, useLocation, useNavigation } from "react-router";
import { usePendingGrace } from "../components/panel-latency";

/**
 * The in-page move: a `navigate` or `Link` that stays on the same
 * route and only changes which URL lens of the page is open — a `?tab=`, a
 * pager's `?page=`/`?logPage=`, the jobs ledger's `?owner=`, the organization
 * members' `?q=`/`?role=` — yet still re-runs the loader for the lens's own
 * page of data. The root scrim
 * (`navigation-progress.tsx`) belongs to document transitions (design README
 * §1-6); a move carrying this marker in `location.state` is excluded from it,
 * and in exchange the surface owes a waiting face of its own: the lens
 * container's `aria-busy` (a `TabsContent`, or `InPageLens` for a face that
 * draws no panel) and, past the panel budget, the inline progress (§8).
 *
 * The marker rides `location.state` like the house idioms `mwPanelInvalid`
 * and `mwSettingsInvalid` — never a URL-difference rule, because a lens with
 * no inline progress would otherwise wait in silence. A surface opts in with
 * `inPageMoveOptions()` / `inPageMoveLinkProps()` the day it grows its face.
 * A form submission keeps the scrim even with the marker, so a search that
 * waits in its list `navigate`s instead of submitting.
 */

export const IN_PAGE_MOVE_STATE_KEY = "mwInPageMove";

/** True when a navigation's `location.state` carries the in-page marker. */
export function isInPageMove(state: unknown): boolean {
  return (
    typeof state === "object" &&
    state !== null &&
    IN_PAGE_MOVE_STATE_KEY in state &&
    (state as Record<string, unknown>)[IN_PAGE_MOVE_STATE_KEY] === true
  );
}

/**
 * The options a tab rail passes to `navigate`: the marker, and the scroll
 * kept where it is (the rail sits at the top of the page; the `/jobs` lenses
 * keep it the same way).
 */
export function inPageMoveOptions(): NavigateOptions {
  return { state: { [IN_PAGE_MOVE_STATE_KEY]: true }, preventScrollReset: true };
}

/**
 * The same marker for a `Link` (the `LinkTabs` rails and the pagers' numbers):
 * spread onto the `Link`, so no consumer spells the marker by hand. The values
 * are those of {@link inPageMoveOptions}; only the type differs (`Link` props
 * carry `state` and `preventScrollReset` under the same names).
 */
export function inPageMoveLinkProps(): Pick<LinkProps, "state" | "preventScrollReset"> {
  return { state: { [IN_PAGE_MOVE_STATE_KEY]: true }, preventScrollReset: true };
}

export interface InPageTabMove {
  /** The tab the in-flight in-page move names, or null when none is in flight. */
  pendingTab: string | null;
  /** True while an in-page move is loading — the panel's `aria-busy`. */
  busy: boolean;
  /** True once the move has outlasted the panel budget for the same target tab. */
  overdue: boolean;
}

/**
 * The tab rail's view of an in-flight in-page move: which tab was pressed
 * (so the underline moves at once), whether the panel is busy, and whether
 * the wait has outlasted `PANEL_LATENCY_BUDGET_MS` (so the inline progress
 * may appear). `resolveTab` reads the tab the destination search names; a
 * destination it does not recognise yields no pending tab and no face. A
 * marked move whose pathname differs from the current one (the inbox's tabs
 * pressed beside a selected thread) is the root scrim's — same seam as
 * `navigation-progress.tsx` — so the lens draws no second face under it.
 */
export function useInPageTabMove(resolveTab: (search: string) => string | null): InPageTabMove {
  const navigation = useNavigation();
  const location = useLocation();
  const moving =
    navigation.state === "loading" &&
    navigation.location !== undefined &&
    navigation.location.pathname === location.pathname &&
    isInPageMove(navigation.location.state);
  const pendingTab = moving ? resolveTab(navigation.location.search) : null;
  const busy = pendingTab !== null;
  const overdue = usePendingGrace(busy, pendingTab);
  return { pendingTab, busy, overdue };
}
