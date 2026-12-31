import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { useLocation } from "react-router";
import { SETTINGS_PARAM } from "../components/settings-params";
import {
  clearLastSend,
  isTransportFailed,
  readLastSend,
  readNoLastSend,
  subscribeLastSend,
  type TransportFailed,
} from "./transport-failure";

/**
 * Which send of this page was cut off before the server's verdict (design
 * README §8, D-248) — the face's one `SendFailedBanner` reads it:
 *
 * - `"own"`: the face's own answer (`saveData ?? actionData`, or a plain
 *   fetcher's `data`) is `TransportFailed` and is the page's last cut-off
 *   send — the Banner carries the rail's `retry` when the face has one. The
 *   router keeps a navigation's `actionData` and an idle fetcher's `data`
 *   until that same hand answers again, so the answer alone cannot say the
 *   line is back: the next send of any hand that reaches a verdict clears
 *   it, exactly as it clears `"other"`, and a newer failure of another hand
 *   turns it into `"other"`.
 * - `"other"`: another hand of the page (a panel's row, a combobox's write)
 *   was cut off — the route's `clientAction` answered it into the face, and a
 *   hand that does not read it would otherwise fail in silence. The pressed
 *   hand is still on the page and is its retry, so the Banner carries none.
 *   Answers a seat of its own already shows are passed as `shownElsewhere`
 *   or registered in place ({@link useSendFailedInPlace}); while the settings
 *   modal is open the modal's tabs own their wires' answers, so the face
 *   behind says nothing. The next send that reaches a verdict clears it.
 * - `null`: nothing failed in transit.
 *
 * A send refused for its size (413, `tooLarge`) is one of these answers and
 * is read the same way; the Banner chooses its sentence and drops the retry
 * from the answer itself, so a face never branches on it.
 */
export function useSendFailed(
  own: unknown,
  shownElsewhere: readonly unknown[] = [],
): "own" | "other" | null {
  const location = useLocation();
  const last = useSyncExternalStore(subscribeLastSend, readLastSend, readNoLastSend);
  useSyncExternalStore(subscribe, readVersion, readVersion);
  // The path the document is on (the router's own path off the browser): a
  // failure on another path was left behind. The face only declines to read
  // it — forgetting is the root's ({@link ForgetLeftSend}).
  const here = typeof window === "undefined" ? location.pathname : window.location.pathname;
  const elsewhere = last !== null && last.pathname !== here;
  if (isTransportFailed(own) && last !== null && last.failed === own) return "own";
  if (last === null || elsewhere || last.inSettings) return null;
  if (new URLSearchParams(location.search).has(SETTINGS_PARAM)) return null;
  const { failed } = last;
  if (failed === own || shownElsewhere.includes(failed) || shownInPlace.has(failed)) return null;
  return "other";
}

/**
 * The root's one resident that forgets the page's cut-off send once the page
 * is left (D-248): whichever page the move lands on — most carry no Banner
 * and never call {@link useSendFailed} — and whichever way it was made (a
 * link, the browser's Back or Forward). Coming back by any road then says
 * nothing of the earlier visit: the face that held what was typed, and the
 * body its retry would send, went with the page. A move that keeps the path
 * (a URL lens, the settings modal) is not leaving. The page is left when
 * either reading of the landing names another path: the document's, where
 * `guardTransport` read it, or the router's own. The router pushes the path
 * it lands on before the landed page is drawn, so a Back that takes effect
 * in between has the document on the left page again by the time this runs —
 * the page drawn is the router's, and the face went with it all the same.
 */
export function ForgetLeftSend(): null {
  const location = useLocation();
  useEffect(() => {
    const last = readLastSend();
    if (last === null) return;
    if (last.pathname !== window.location.pathname || last.pathname !== location.pathname)
      clearLastSend(last);
  }, [location]);
  return null;
}

/**
 * The resident of every face a route boundary draws (D-248): once an error
 * screen has taken the page's place — a failed load, or a verdict the
 * boundary draws — the face that held what was typed, and the body its retry
 * would send, is gone though the path never changed, so the page's cut-off
 * send is forgotten there and then. A send still in the air when the screen
 * came up and cut off under it is forgotten as it lands: the screen has no
 * seat to say it, and the face mounted afresh once the load comes back would
 * say it with no hand. A move on the same path that loads keeps the face, and
 * with it the record ({@link ForgetLeftSend} decides the moves that leave).
 */
export function ForgetLostFaceSend(): null {
  useEffect(() => {
    const forget = () => clearLastSend();
    forget();
    return subscribeLastSend(forget);
  }, []);
  return null;
}

/**
 * The answers a seat nested below a face already shows (a panel over the
 * page, a card with a Banner or a toast of its own). A nested seat renders
 * after the face that holds the page's Banner, so it registers in a layout
 * effect and the face re-reads before the paint — one voice per failure.
 */
const shownInPlace = new Set<unknown>();
const listeners = new Set<() => void>();
let version = 0;
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function readVersion(): number {
  return version;
}
function changed(): void {
  version += 1;
  for (const listener of listeners) listener();
}

/**
 * For a seat that shows its own fetcher's cut-off send in place: whether
 * `answer` is `TransportFailed`, and while it is, the page's face leaves it
 * out of its own Banner ({@link useSendFailed}).
 */
export function useSendFailedInPlace(answer: unknown): boolean {
  const failed = isTransportFailed(answer);
  useLayoutEffect(() => {
    if (!failed) return;
    shownInPlace.add(answer);
    changed();
    return () => {
      shownInPlace.delete(answer);
      changed();
    };
  }, [failed, answer]);
  return failed;
}

/**
 * The latest answer that reached the server's verdict, for a face whose step
 * or local state is read from its answer (the sign-in's identify → password →
 * code steps): a send cut off before the verdict keeps the face on the step
 * it was on, with what was typed in it (D-248), instead of reading the
 * failure as "no answer yet".
 */
export function useLastVerdict<T>(answer: T | TransportFailed | undefined): T | undefined {
  const [verdict, setVerdict] = useState<T | undefined>(
    isTransportFailed(answer) ? undefined : answer,
  );
  if (!isTransportFailed(answer) && answer !== verdict) {
    setVerdict(answer);
    return answer;
  }
  return verdict;
}
