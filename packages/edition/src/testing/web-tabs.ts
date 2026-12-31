import {
  declareWebTabSeat,
  type WebTabContribution,
  type WebTabSeatDeclaration,
} from "../slots/web-tabs";

/**
 * A seat for tests, which no screen renders. It is not in `webTabSeats`: that
 * list is the rails the web app's screens render, and this is a place for a
 * test to fill.
 */
export const testEeTabSeat = declareWebTabSeat("test-ee.tabs", { realm: "staff" });

/**
 * One tab to put in a bundle: `[oneWebTab(seat, { tab, label, testId,
 * component })]`. The label and the file are the caller's: a catalog lives
 * in the module that carries it, and `component` names a file by absolute
 * path. Each call returns a new plain object. It holds nothing to call, so
 * it has no `calls`.
 */
export function oneWebTab(
  seat: Pick<WebTabSeatDeclaration, "id">,
  fields: {
    readonly tab: string;
    readonly label: string;
    readonly testId: string;
    readonly component: string;
  },
): WebTabContribution {
  return {
    seat: seat.id,
    tab: fields.tab,
    label: fields.label,
    testId: fields.testId,
    component: fields.component,
  };
}
