import { WEB_FRAGMENT_POINT_ID_FORM } from "./web-fragments";

/**
 * The navigations in the web app's own pages where an EE module may add an
 * item, and the entry type of what a module adds.
 *
 * Not a slot: nothing is registered at boot and the registry never holds
 * these. A navigation item is a link the browser renders, so its destination
 * and its label have to be in the client JavaScript — fixed when the app is
 * built. An item belongs to the build, like a web route, and to the module
 * that carries the web routes. This package holds the seats and the entry's
 * type and nothing else.
 *
 * The core declares each navigation by name — a seat — in the same change as
 * the component that renders it; a module adds items to a declared seat and
 * cannot add one. An item is data: where it goes (a route of the same
 * module), what it says (a key of the same module's catalogs) and the test id
 * it renders under. Only whether a viewer sees it is a function, and that
 * function is a server-only file, like a fragment's `load`: the module
 * decides from the viewer's role — the one thing the core hands over — and
 * whatever else the module alone knows.
 */

/** What every seat is when the app runs: its id and where its items' routes live. */
export interface WebNavSeatDeclaration {
  /** `<screen>.<place>`, in `WEB_FRAGMENT_POINT_ID_FORM`. */
  readonly id: string;
  /**
   * The segments every route of this seat's items starts with, as a path
   * prefix ending in `/`: an item in the organization settings' navigation
   * goes to a page under `org/`, where the shell's own navigation treats the
   * page as the core's settings tabs. One or more fixed segments.
   */
  readonly under: string;
}

/**
 * The form of a seat's id: the same as a fragment point's. A seat is a place
 * on a screen, named the same way.
 */
export const WEB_NAV_SEAT_ID_FORM = WEB_FRAGMENT_POINT_ID_FORM;

/**
 * Declare a seat. Deliberately not part of the package's public API: seats
 * are declared inside this package, like slots and fragment points
 * (docs/decisions/0037). The function builds the value and does nothing
 * else — the id's form and its uniqueness are held by the test that walks
 * `webNavSeats` and by the web app's build when it reads a module's items.
 */
export function declareWebNavSeat(
  id: string,
  options: { readonly under: string },
): WebNavSeatDeclaration {
  return { id, under: options.under };
}

/** The viewer's role, which is all the core hands an item's `visible` function. */
export interface WebNavItemViewer {
  /** Whether the viewer administers the organization. */
  readonly isAdmin: boolean;
  /** Whether the viewer is an evaluator, who sees the staff shell reduced. */
  readonly isEvaluator: boolean;
}

/**
 * The default export of an item's `visible` file: whether this viewer is
 * shown the item. Hiding an item is not authorization — the item's route
 * keeps its own gate — so the answer only decides what the navigation lists.
 * It may be a promise.
 */
export type WebNavItemVisible = (viewer: WebNavItemViewer) => boolean | Promise<boolean>;

/**
 * One item an EE module adds to a seat. The item is data the browser
 * renders, except `visible`, which names a server-only file by absolute path
 * the way a fragment names its `load`.
 */
export interface WebNavItemContribution {
  /** The id of a declared seat. A seat takes any number of items. */
  readonly seat: string;
  /**
   * The id of a route of the same module's `routes`: a staff-shell page on a
   * fixed path (no parameter, no splat) that starts with the seat's `under`.
   * The item links to that route's path.
   */
  readonly route: string;
  /**
   * The item's label as `<namespace>:<key>`: a namespace of the same
   * module's `catalogs`, and a key every language of it has.
   */
  readonly label: string;
  /** The `data-testid` the item renders under: `^[a-z][a-z0-9-]*$`, unique in the module. */
  readonly testId: string;
  /**
   * The absolute path of the file whose default export is the item's
   * `WebNavItemVisible`. Left out, every viewer who reaches the seat sees the
   * item. It reaches the server's code only.
   */
  readonly visible?: string;
}

/**
 * The organization settings' navigation: the rail of tabs an organization's
 * staff open its settings from. An item goes after the core tabs, in the
 * order the module lists its items, and leads to a page under `org/`.
 */
export const orgSettingsNavSeat = declareWebNavSeat("org-settings.nav", { under: "org/" });

/**
 * Every seat the web app declares. A seat is added here in the change that
 * declares it: an item goes to a seat in this list, and to no other — the web
 * app's build refuses a module's item for any other place.
 */
export const webNavSeats: readonly WebNavSeatDeclaration[] = [orgSettingsNavSeat];
