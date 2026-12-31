import { isTimedRereadRunning, type Page, timedReread } from "./timed-reread-mark";
import { isSettledByServer } from "./transport-failure";

/**
 * A page left open re-reads itself on a clock (the match cards' 15-second
 * poll, `useVisibleRefresh`; the 5-second poll while an imported source is
 * processing, `useImportPoll`). Nobody pressed anything, so a re-read that
 * never reaches the server should leave the page, and everything typed into
 * it, exactly as it is, and let the next beat read again. The router has no
 * way to say "as before": a route loader that fails goes to the boundary,
 * which unmounts the page (the design ledger's D-295 keeps the boundary for
 * a load made by moving to a page, and for the server's verdicts). The one
 * place that can answer instead is the route's `clientLoader`, and the only
 * answer that changes nothing is the data the router already holds for that
 * route — the same reference, so the re-read ends as one that brought the
 * same thing.
 *
 * Two halves meet here. The clock's caller raises a mark around its own
 * pass ({@link beginTimedReread}, {@link endTimedReread}) and hands over the
 * router: a `clientLoader` is told the URL it reads and nothing about why,
 * and without the mark a move to the page, a reload and the re-read behind
 * a write would be kept too. A route module the pass reaches runs its
 * server read through {@link keepThroughTimedReread}.
 *
 * Everything is judged from the router's own state at the moment the read
 * fails — never from what React has drawn — so no order of commits can make
 * the answer older than the router's data or keep a read that is a move's.
 */

export {
  beginTimedReread,
  endTimedReread,
  isTimedRereadMarked,
  type TimedRereadRouter,
} from "./timed-reread-mark";

/**
 * One spelling for the two places a page's address comes from — the
 * router's location and a request's URL: the URL parser's own, so a query
 * the router holds as typed and a request carries encoded still name the
 * same page.
 */
function pathAndQuery(url: Page): string {
  const parsed = new URL(`${url.pathname}${url.search}`, "http://page.invalid");
  return `${parsed.pathname}${parsed.search}`;
}

/**
 * Runs `serverLoader` for a route module mounted under `routeIds` (every id
 * the route table gives the module). What the server settled passes through
 * untouched — its answer, a redirect, a 4xx — exactly as in `guardRead`. A
 * read that never reached an answer is answered with the data the router
 * holds for the route when, and only when, all of this is true of the router
 * at that moment: a clock-started pass is marked and still running, no move
 * is under way, the request reads the page the router is on, and the route
 * is on that page with data. Otherwise the failure is thrown on as it came,
 * to the boundary it always reached. A read the router already dropped is
 * thrown on too: nobody reads its answer.
 */
export async function keepThroughTimedReread<T>(
  routeIds: readonly string[],
  request: Request,
  serverLoader: () => Promise<T>,
): Promise<T> {
  try {
    return await serverLoader();
  } catch (error) {
    const timed = timedReread();
    if (isSettledByServer(error) || request.signal.aborted || timed === null) throw error;
    const { state } = timed.router;
    const isPassOverThisPage =
      isTimedRereadRunning() && pathAndQuery(state.location) === pathAndQuery(new URL(request.url));
    if (!isPassOverThisPage) throw error;
    const routeId = routeIds.find((id) => state.matches.some((match) => match.route.id === id));
    if (routeId === undefined || !Object.hasOwn(state.loaderData, routeId)) throw error;
    // The router's own entry for this route: what this module's loaders answered last.
    return state.loaderData[routeId] as T;
  }
}
