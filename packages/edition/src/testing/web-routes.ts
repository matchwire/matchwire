import type { WebRouteContribution } from "../slots/web-routes";

/**
 * One web route to put in a bundle: `[oneWebRoute(file)]`. Its id and its
 * path are always `test-ee-route`, outside both shells. `file` is the
 * caller's: the route module lives in the package that builds it, and an
 * entry names it by absolute path. Each call returns a new plain object. It
 * holds nothing to call, so unlike the other fakes it has no `calls`.
 */
export function oneWebRoute(file: string): WebRouteContribution {
  return { id: "test-ee-route", path: "test-ee-route", file };
}
