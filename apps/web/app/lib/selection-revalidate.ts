import type { ShouldRevalidateFunction } from "react-router";
import { STAFF_DECISIONS_HREF } from "./staff-home";

/**
 * Changing only selection must neither log an impression twice nor wait for resident
 * reads behind a navigation overlay. The router can cancel an action's refresh when the
 * panel advances. Refresh after that move and retry a cancelled read until it settles on
 * the requested location. Wait for pending reads before advancing because the router can
 * carry them into navigation without consulting the route. Only reads the decision cannot
 * affect may skip its revalidation. Chat, calendar and proposal options must stay fresh.
 * See `selection-revalidate.race.test.tsx`.
 */

/** The panel kernel's parameter (`PANEL_PARAM`), spelled here so this module stays import-free. */
const PANEL_SELECTION_PARAM = "panel";
const SELECTION_PARAMS = ["selected", PANEL_SELECTION_PARAM] as const;

/**
 * The ack-refresh latch: armed by the panel kernel synchronously around its
 * post-ack `revalidator.revalidate()`, and disarmed when that revalidation
 * settles. A consult never consumes it — single fetch consults
 * `shouldRevalidate` more than once per pass (the router core's pass plus
 * the `.data` request's route filter), so consume-on-first-consult would
 * let the later consults veto the very loader run the first one approved
 * (measured on react-router 8.3.0). Module state is safe here — the
 * predicate only runs in the browser router, and the armed window spans
 * exactly one revalidation's life.
 */
let ackRefreshArmed: false | "ack" | "poll" = false;

/**
 * Arm right before an identical-URL `revalidator.revalidate()`. Two callers
 * hold the latch: the panel kernel's post-ack refresh (`"ack"`) and the
 * shelf's visibility poll (`"poll"`, `useVisibleRefresh`). The host lists
 * defer to either; a read that must never be swapped under the decider
 * defers to the ack's alone (`isArmedPanelAckPass`). The source has no
 * default: a caller that forgot it would arm the wider of the two.
 */
export function armDecisionAckRevalidation(source: "ack" | "poll"): void {
  ackRefreshArmed = source;
}

/** Disarm when that revalidation settles (revalidator back to idle). */
export function disarmDecisionAckRevalidation(): void {
  ackRefreshArmed = false;
}

/**
 * True only for the armed ack-refresh pass: a revalidation consult carries
 * IDENTICAL current/next URLs, which no walk/open/close navigation ever
 * does — so deferring here can never make a selection navigation run
 * loaders (no scrim fuel, no exposure re-log on the walk).
 */
export function isArmedAckRefreshPass(currentUrl: URL, nextUrl: URL): boolean {
  return ackRefreshArmed !== false && currentUrl.href === nextUrl.href;
}

/**
 * True only for the panel kernel's own post-ack pass. It runs after the ack's
 * move landed, so the decided target is no longer the one on screen; the poll
 * fires on a clock, and can land between a decision's send and its ack.
 */
export function isArmedPanelAckPass(currentUrl: URL, nextUrl: URL): boolean {
  return ackRefreshArmed === "ack" && currentUrl.href === nextUrl.href;
}

/** True when the two URLs differ ONLY in the selection layer (or not at all). */
export function isSelectionOnlyChange(currentUrl: URL, nextUrl: URL): boolean {
  if (currentUrl.pathname !== nextUrl.pathname) return false;
  const withoutSelection = (url: URL) => {
    const params = new URLSearchParams(url.searchParams);
    for (const name of SELECTION_PARAMS) params.delete(name);
    return params.toString();
  };
  return withoutSelection(currentUrl) === withoutSelection(nextUrl);
}

/**
 * The shared route predicate: skip revalidation for selection-only moves —
 * except the armed ack-refresh revalidation (identical URLs), which defers
 * to the router default — and default for everything else. The three
 * hosting lists (pool, job room, decision queue) export this directly.
 */
export const shouldRevalidateIgnoringSelection: ShouldRevalidateFunction = (args) => {
  if (args.formMethod !== undefined) return args.defaultShouldRevalidate;
  if (isSelectionOnlyChange(args.currentUrl, args.nextUrl)) {
    if (isArmedAckRefreshPass(args.currentUrl, args.nextUrl)) {
      return args.defaultShouldRevalidate;
    }
    return false;
  }
  return args.defaultShouldRevalidate;
};

/**
 * True for a selection MOVE: the URL changed, and only in the selection
 * layer. An identical-URL consult is a `useRevalidator` pass, never a move.
 */
export function isSelectionMove(currentUrl: URL, nextUrl: URL): boolean {
  return currentUrl.href !== nextUrl.href && isSelectionOnlyChange(currentUrl, nextUrl);
}

/**
 * Where decision cards write: the staff cards to `/org/decisions`, the
 * candidate cards to `/decisions`. Each path serves one realm only (D-126).
 */
const DECISION_WRITE_PATHS: readonly string[] = ["/decisions", STAFF_DECISIONS_HREF];

/**
 * True for the revalidation of a decision write made while the host's panel
 * is open — where an in-panel decision's ack moves the selection at once (the
 * kernel's auto-advance or close), before this revalidation can settle.
 */
export function isPanelDecisionWrite(
  args: Pick<Parameters<ShouldRevalidateFunction>[0], "formMethod" | "formAction" | "currentUrl">,
): boolean {
  if (
    args.formMethod === undefined ||
    args.formAction === undefined ||
    !args.currentUrl.searchParams.has(PANEL_SELECTION_PARAM)
  )
    return false;
  return DECISION_WRITE_PATHS.includes(new URL(args.formAction, args.currentUrl).pathname);
}

/**
 * The submission arm of a resident read (D-241): re-read on the write's
 * answer, however the walk landed in between — unless the action failed
 * (status 400 or above), the one case where the router skips the
 * revalidation and the default (false) stays. A consult without a status is
 * a write that answered without one, and it re-reads.
 */
export function shouldRevalidateAfterWrite(
  args: Pick<Parameters<ShouldRevalidateFunction>[0], "actionStatus" | "defaultShouldRevalidate">,
): boolean {
  if (args.actionStatus !== undefined && args.actionStatus >= 400) {
    return args.defaultShouldRevalidate;
  }
  return true;
}

/**
 * The predicate of a route that a selection-hosting surface reads through a
 * RESIDENT fetcher (the panel's candidate read, the chat and calendar
 * windows, the proposal options). A fetcher's consult carries the HOST page's
 * URLs, so a selection move of the host re-reads nothing here. A submission
 * re-reads on its answer whatever landed in between (`shouldRevalidateAfterWrite`);
 * revalidator passes (identical URLs) keep the router default.
 */
export const shouldRevalidateResidentRead: ShouldRevalidateFunction = (args) => {
  if (args.formMethod !== undefined) return shouldRevalidateAfterWrite(args);
  if (isSelectionMove(args.currentUrl, args.nextUrl)) return false;
  return args.defaultShouldRevalidate;
};

/**
 * The resident read a decision cannot change (the job reference: posting,
 * brief, company). It additionally sits out the in-panel decision write, so
 * the ack's move finds no read of it in flight to carry; nothing is lost —
 * the write changed nothing here, and the armed identical-URL pass re-reads
 * it all the same. With the panel closed the write keeps the router default.
 */
export const shouldRevalidateDecisionInertRead: ShouldRevalidateFunction = (args) => {
  if (isPanelDecisionWrite(args)) return false;
  return shouldRevalidateResidentRead(args);
};
