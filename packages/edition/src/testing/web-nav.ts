import {
  declareWebNavSeat,
  type WebNavItemContribution,
  type WebNavSeatDeclaration,
} from "../slots/web-nav";

/**
 * A seat for tests, which no page renders: its items' routes live under
 * `test-ee/`. It is not in `webNavSeats`: that list is the navigations the
 * web app's pages render, and this is a place for a test to fill.
 */
export const testEeNavSeat = declareWebNavSeat("test-ee.nav", { under: "test-ee/" });

/**
 * One item to put in a bundle: `[oneWebNavItem(seat, { route, label, testId
 * })]`, with `visible` beside them for an item a viewer may not see. The
 * route, the label and the file are the caller's: a route and a catalog live
 * in the module that carries them, and `visible` names a file by absolute
 * path. Each call returns a new plain object. It holds nothing to call, so it
 * has no `calls`.
 */
export function oneWebNavItem(
  seat: Pick<WebNavSeatDeclaration, "id">,
  fields: {
    readonly route: string;
    readonly label: string;
    readonly testId: string;
    readonly visible?: string;
  },
): WebNavItemContribution {
  return {
    seat: seat.id,
    route: fields.route,
    label: fields.label,
    testId: fields.testId,
    ...(fields.visible === undefined ? {} : { visible: fields.visible }),
  };
}
