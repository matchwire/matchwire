import { WEB_FRAGMENT_POINT_ID_FORM } from "./web-fragments";

/**
 * The tab rails in the web app's own screens where an EE module may add a
 * tab, and the entry type of what a module adds: the rail of a
 * settings modal, and the rail of panels on a job's settings tab.
 *
 * Not a slot: nothing is registered at boot and the registry never holds
 * these. A tab is a trigger the browser renders and a panel it draws, so its
 * label, its id and its component have to be in the client JavaScript —
 * fixed when the app is built. A tab belongs to the build, like a web route
 * or a navigation item, and to the module that carries the web routes. This
 * package holds the seats and the entry's type and nothing else.
 *
 * The core declares each rail by name — a seat — in the same change as the
 * component that renders it; a module adds tabs to a declared seat and
 * cannot add one. A tab is data (the value the seat's rail opens it under —
 * `?settings=` in a modal, `?panel=` on the job settings rail — the key of
 * the module's catalogs it says, the test id it renders under) and
 * one component, which reads whatever it shows through the module's own
 * routes, exactly as the core's tabs read theirs: the core hands a module's
 * tab no data and asks it no question.
 */

/** What every seat is when the app runs: its id and the realm whose screen holds the rail. */
export interface WebTabSeatDeclaration {
  /** `<screen>.<place>`, in `WEB_FRAGMENT_POINT_ID_FORM`. */
  readonly id: string;
  /** The realm whose screen renders this rail. Only staff screens have a seat. */
  readonly realm: "staff";
}

/** The form of a seat's id: the same as a fragment point's. A seat is a place on a screen. */
export const WEB_TAB_SEAT_ID_FORM = WEB_FRAGMENT_POINT_ID_FORM;

/**
 * The form of a tab's id — the value its seat's rail opens it under
 * (`?settings=` in a modal, `?panel=` on the job settings rail): lower-case
 * letters, digits and `-`, starting with a letter. The core's own tab ids
 * take the same form, and the web app's build refuses a module's tab under
 * one of them.
 */
export const WEB_TAB_ID_FORM = /^[a-z][a-z0-9-]*$/;

/**
 * Declare a seat. Deliberately not part of the package's public API: seats
 * are declared inside this package, like slots, fragment points and
 * navigation seats (docs/decisions/0037). The function builds the value and
 * does nothing else — the id's form is held by the test that walks
 * `webTabSeats`, and its uniqueness by that test and by the web app's build
 * when it reads a module's tabs.
 */
export function declareWebTabSeat(
  id: string,
  options: { readonly realm: "staff" },
): WebTabSeatDeclaration {
  return { id, realm: options.realm };
}

/**
 * One tab an EE module adds to a seat. The tab is data the browser renders,
 * and `component` names the file of the panel's component by absolute path
 * the way a fragment names its `component`.
 */
export interface WebTabContribution {
  /** The id of a declared seat. A seat takes any number of tabs. */
  readonly seat: string;
  /**
   * The value the seat's rail opens the tab under (`?settings=` in a modal,
   * `?panel=` on the job settings rail), in `WEB_TAB_ID_FORM`: unique among
   * the seat's tabs, and never one of the core's own tab ids.
   */
  readonly tab: string;
  /**
   * The tab's label as `<namespace>:<key>`: a namespace of the same module's
   * `catalogs`, and a key every language of it has.
   */
  readonly label: string;
  /** The `data-testid` the trigger renders under: `^[a-z][a-z0-9-]*$`, unique in the module. */
  readonly testId: string;
  /**
   * The absolute path of the file whose default export is the panel's
   * component. It is rendered with no props inside the rail's panel for the
   * tab, and reads what it shows through the module's own routes (a panel on
   * the job settings rail reads the job's id from the route's params).
   */
  readonly component: string;
}

/**
 * The staff settings modal's rail: the tabs a staff member opens their own
 * settings from (`?settings=<tab>` over the staff shell). A tab goes after
 * the core tabs, in the order the module lists its tabs, behind the rail's
 * divider.
 */
export const staffSettingsTabSeat = declareWebTabSeat("staff-settings.tabs", { realm: "staff" });

/**
 * The rail of panels on a job's settings tab (`/jobs/:jobId/settings`,
 * `?panel=<tab>`), where a staff member sets up one job. A panel
 * goes after the core panels, in the order the module lists its tabs; its
 * component reads the job's id from the route's params.
 */
export const jobSettingsPanelSeat = declareWebTabSeat("job-settings.panels", { realm: "staff" });

/**
 * Every seat the web app declares. A seat is added here in the change that
 * declares it: a tab goes to a seat in this list, and to no other — the web
 * app's build refuses a module's tab for any other place. The candidate
 * modal has no seat: a module adds no tab there.
 */
export const webTabSeats: readonly WebTabSeatDeclaration[] = [
  staffSettingsTabSeat,
  jobSettingsPanelSeat,
];
