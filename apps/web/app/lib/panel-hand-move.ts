/**
 * The panel hand's move (D-383): a person's own step or close on the
 * list-over-detail panel — Esc, the close hand, `j`/`k`, prev/next, a card's
 * person door. It changes only `?panel=` on the page it was pressed on, and
 * the panel kernel draws its destination at the press. The kernel keeps the
 * move off the router while reads are on their way back; a move that does
 * reach the router while it would pick a read up and wait on it
 * (`selection-revalidate.ts`, "NO consult at all") is drawn at its
 * destination all the same. Nothing is left to wait for on screen either
 * way, so the root scrim (`navigation-progress.tsx`) leaves a move carrying
 * this marker alone.
 *
 * The marker rides `location.state`, like `mwInPageMove`, and is a spelling
 * of its own: a tab rail lights its waiting face for `mwInPageMove`, and a
 * panel step is not a tab switch. It is never a URL-difference rule either —
 * the job settings' `?panel=` is another layer under the same name, with no
 * kernel to draw its destination. The marker lives on in the history entry,
 * so it counts only for a move that changes nothing but `?panel=`: a
 * back/forward that lands on a marked entry from another page, or with
 * another tab or page of the list, reads that page and keeps the scrim.
 *
 * Import-free on purpose: the root layout reads this module on every page.
 */

export const PANEL_HAND_MOVE_STATE_KEY = "mwPanelHandMove";

/** The panel kernel's parameter (`PANEL_PARAM`), spelled here so this module stays import-free. */
const PANEL_SELECTION_PARAM = "panel";

/** The `location.state` a panel hand's move carries. */
export function panelHandMoveState(): Record<string, true> {
  return { [PANEL_HAND_MOVE_STATE_KEY]: true };
}

function carriesPanelHandMark(state: unknown): boolean {
  return (
    typeof state === "object" &&
    state !== null &&
    PANEL_HAND_MOVE_STATE_KEY in state &&
    (state as Record<string, unknown>)[PANEL_HAND_MOVE_STATE_KEY] === true
  );
}

interface UrlParts {
  pathname: string;
  search: string;
}

/** True when the two locations are one page and differ in `?panel=` alone (or not at all). */
export function changesPanelAlone(current: UrlParts, next: UrlParts): boolean {
  if (current.pathname !== next.pathname) return false;
  const withoutPanel = (search: string) => {
    const params = new URLSearchParams(search);
    params.delete(PANEL_SELECTION_PARAM);
    return params.toString();
  };
  return withoutPanel(current.search) === withoutPanel(next.search);
}

/** True for a marked move that changes nothing but `?panel=` on the page it leaves. */
export function isPanelHandMove(current: UrlParts, next: UrlParts, nextState: unknown): boolean {
  return carriesPanelHandMark(nextState) && changesPanelAlone(current, next);
}
