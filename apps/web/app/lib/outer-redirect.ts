import type { DataStrategyResult } from "react-router";

/**
 * When an outer route and a route inside it both answer a move with a
 * redirect, the move follows the outer one — the rule the server applies
 * when it reads every loader in one request, where the outermost redirect
 * is the one it sends. A move in the browser does not always read in one
 * request: every route with a `clientLoader` reads on its own wire, the
 * rest share one, and the router files each route's result in the order
 * the answers arrive, then follows the redirect filed LAST. Left alone,
 * whichever wire is slower decides where the person lands.
 *
 * A route with children and a loader of its own runs
 * {@link outerRedirectWins} as its client middleware, under its own route
 * id. Once every route below has answered, it moves its own redirect, and
 * nothing else, to the end of the results. Middleware enters from the
 * outside in and returns from the inside out, so when several levels
 * redirect, the outermost moves last and is the one followed — without any
 * level knowing the rest of the route table.
 *
 * The router's own reading is what this leans on: it looks for the redirect
 * from the end of the results. The real-router tests beside this file go
 * red when that changes.
 *
 * A redirect from a shared request is handed to every route that request
 * read. So when an outer route and a route inside it share a request and a
 * route between them reads apart, the outer route's "own" redirect may be
 * the inner one's, and the move follows it over the middle route's. The
 * route table has no such shape (ADR-0263 says why); one that adds it starts
 * there.
 */

type Results = Record<string, DataStrategyResult>;

/** The router's own test for a result it will follow as a redirect: a Response with a redirect status. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
function isRedirect(result: DataStrategyResult | undefined): boolean {
  const value: unknown = result?.result;
  if (value === null || typeof value !== "object") return false;
  const response = value as Partial<Response>;
  return (
    typeof response.status === "number" &&
    typeof response.statusText === "string" &&
    typeof response.headers === "object" &&
    typeof response.body !== "undefined" &&
    REDIRECT_STATUSES.has(response.status)
  );
}

/** The route id each middleware made here was made for, read by the route table's walk. */
const ruledRoutes = new WeakMap<object, string>();

/** The client middleware that puts `routeId`'s redirect last when a route inside it redirects too. */
export function outerRedirectWins(routeId: string) {
  const middleware = async (_args: unknown, next: () => Promise<Results>): Promise<Results> => {
    const results = await next();
    if (!isRedirect(results[routeId])) return results;
    const others = Object.keys(results).filter((id) => id !== routeId);
    if (!others.some((id) => isRedirect(results[id]))) return results;
    const reordered: Results = {};
    for (const id of others) reordered[id] = results[id] as DataStrategyResult;
    reordered[routeId] = results[routeId] as DataStrategyResult;
    return reordered;
  };
  ruledRoutes.set(middleware, routeId);
  return middleware;
}

/** The route id a middleware from {@link outerRedirectWins} was made for, or `undefined` for any other function. */
export function outerRedirectRouteOf(middleware: unknown): string | undefined {
  return typeof middleware === "function" ? ruledRoutes.get(middleware) : undefined;
}
