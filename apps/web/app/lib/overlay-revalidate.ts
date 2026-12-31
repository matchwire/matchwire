import { SETTINGS_PARAM } from "../components/settings-params";

/**
 * A move that changes only what is laid OVER a page: the settings modal
 * (`?settings=`) and the evaluation page's details panel
 * (`?open=`). The page underneath, and the frame around it, have learned
 * nothing new from such a move: a loader re-run would re-record what the
 * page lists as shown (ADR-0072: logged ≡ shown), and with the line down it
 * would fail and take the page the overlay was opened over (D-295). The
 * overlay's own content rides a fetcher against its own wire and never
 * consults this predicate.
 *
 * One home for the judgement, and three readers: the staff frame and the
 * evaluation page, so the frame never re-reads on a move the page holds still
 * for, and the unsaved-edit guard (`ProfileDirtyBoundary`), which asks before
 * a leave and does not count such a move as one.
 */

/** The evaluation page's details panel: the person whose details are open. */
export const EVALUATION_DETAIL_PARAM = "open";

/**
 * The staff frame holds still for these names on EVERY page under it, not on
 * the page that owns them alone. A page that gives one of them page state —
 * something its loader reads — must take another name, or the frame's badge
 * stops following that page's moves.
 */
const OVERLAY_PARAMS = [SETTINGS_PARAM, EVALUATION_DETAIL_PARAM] as const;

/**
 * True when the two URLs differ, and only in overlay state: one of the
 * overlay parameters was added, removed or replaced — both at once included —
 * on the same pathname, with every other parameter as it was. Identical URLs
 * are no move at all (a `useRevalidator` pass, a submission's re-read), and
 * are the caller's to judge.
 */
export function isOverlayOnlyMove(currentUrl: URL, nextUrl: URL): boolean {
  if (currentUrl.href === nextUrl.href) return false;
  if (currentUrl.pathname !== nextUrl.pathname) return false;
  const underneath = (url: URL) => {
    const params = new URLSearchParams(url.searchParams);
    for (const name of OVERLAY_PARAMS) params.delete(name);
    return params.toString();
  };
  return underneath(currentUrl) === underneath(nextUrl);
}
