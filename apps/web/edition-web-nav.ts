import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WEB_FRAGMENT_POINT_ID_FORM,
  type WebCatalogContribution,
  type WebNavItemContribution,
  type WebNavSeatDeclaration,
  type WebRouteContribution,
} from "@matchwire/edition";
import type { Plugin } from "vite";
import { catalogLabelFault } from "./edition-web-catalogs";

/**
 * The navigation items an EE module adds to this app's own navigations
 * (docs/decisions/0037).
 *
 * `MW_EE_WEB_MODULE` names a JavaScript module — the one whose `routes` the
 * route table joins (./edition-web-routes.ts). The same module exports
 * `navItems`, an array of `WebNavItemContribution`: one entry per item, naming
 * the seat it goes to, the module's route it leads to, the module's catalog
 * key it says and the test id it renders under. Unset, nothing is imported
 * and there are no items.
 *
 * An item is held against what the same module brought: the app declares its
 * seats, and an item goes to one of them; the route is one of the module's
 * `routes`, a staff-shell page on a fixed path under the seat's `under`; the
 * label is a key of one of the module's `catalogs`, in every language. A
 * module cannot name a place the app has not declared, a page it did not
 * bring, or a sentence it did not write.
 *
 * A bundle with anything wrong in it is refused whole: the read throws, and
 * none of its items is returned.
 *
 * The checked entries reach the app through two files the app keeps empty:
 * `app/edition-web-nav-table.ts`, the items as data — the browser renders
 * them — and `app/edition-web-nav-functions.server.ts`, the `visible`
 * functions by route. A build that has items answers those two files with
 * tables made from the entries (`editionWebNavPlugin`); any other build reads
 * the files as they are.
 */

const MODULE_ENV = "MW_EE_WEB_MODULE";

/** Env surface the read takes — `process.env` in the build, a literal in tests. */
export interface EditionWebNavEnv {
  MW_EE_WEB_MODULE?: string;
}

/** What the app and the same bundle already have: the three lists every entry is held against. */
export interface EditionWebNavRules {
  /** The seats the app declares. An item goes to one of them. */
  seats: readonly WebNavSeatDeclaration[];
  /** The bundle's own routes, as `readEditionWebRoutes` returned them. An item leads to one. */
  routes: readonly WebRouteContribution[];
  /** The bundle's own catalogs, as `readEditionWebCatalogs` returned them. An item's label is a key of one. */
  catalogs: readonly WebCatalogContribution[];
}

export interface ReadEditionWebNavItemsOptions extends EditionWebNavRules {
  /**
   * Import seam, defaulting to a real dynamic `import()`. Tests inject a spy
   * to pin that a read without the variable performs no import at all.
   */
  importModule?: (specifier: string) => Promise<unknown>;
}

/**
 * One item as the build states it: the entry's fields, and `to` — the
 * pathname the item links to, derived here from the route's path because the
 * browser has no route table of the module's to look it up in.
 */
export interface EditionWebNavItem extends WebNavItemContribution {
  /** `/` and the route's path. */
  readonly to: string;
}

function defaultImportModule(specifier: string): Promise<unknown> {
  return import(/* @vite-ignore */ specifier);
}

function refuse(detail: string): never {
  throw new Error(
    `${MODULE_ENV} names a module whose \`navItems\` ${detail} The bundle is refused whole: ` +
      "fix the module's `navItems`.",
  );
}

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const REQUIRED_FIELDS = ["seat", "route", "label", "testId"] as const;

/** Every field an entry has. One under any other name is a misspelling, not an extension. */
const ENTRY_FIELDS: ReadonlySet<string> = new Set([...REQUIRED_FIELDS, "visible"]);

/** The form of a test id: lower-case letters, digits and `-`, starting with a letter. */
export const EDITION_WEB_NAV_TEST_ID_FORM = /^[a-z][a-z0-9-]*$/;

/**
 * The form of a seat's `under`: one or more fixed segments of
 * `EDITION_WEB_PATH_FORM`, each followed by `/`.
 */
const UNDER_FORM = /^(?:[a-z0-9._-]+\/)+$/;

/**
 * A value as a refusal names it: a string as written, anything else by its
 * type — a value JSON cannot write must not turn the refusal into another error.
 */
function shown(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  return value === null ? "null" : `a value of type ${typeof value}`;
}

/** One entry of the bundle: each field read once, checked for its form, and copied into a plain object. */
function checkedEntry(item: unknown, index: number): WebNavItemContribution {
  if (!isFields(item)) {
    refuse(`carries a malformed entry (item ${index}) — each entry is a navigation item object.`);
  }
  // The names are listed without reading a value: a field is read once, below.
  const unknown = Object.keys(item).filter((field) => !ENTRY_FIELDS.has(field));
  if (unknown.length > 0) {
    refuse(
      `carries an entry with a field no item has (item ${index}: ` +
        `${unknown.map((field) => `\`${field}\``).join(", ")}) — an entry is \`seat\`, \`route\`, ` +
        "`label`, `testId` and `visible`, and a field under another name would never be read.",
    );
  }
  const { seat, route, label, testId, visible } = item;
  for (const [field, value] of [
    ["seat", seat],
    ["route", route],
    ["label", label],
    ["testId", testId],
  ] as const) {
    if (typeof value !== "string" || value === "") {
      refuse(
        `carries an item without \`${field}\` (item ${index}: ${shown(value)}) — \`seat\`, ` +
          "`route`, `label` and `testId` are non-empty strings, and none of them has a default.",
      );
    }
  }
  const named = `item ${index}, "${route as string}"`;
  if (
    visible !== undefined &&
    (typeof visible !== "string" || !isAbsolute(visible) || !isFile(visible))
  ) {
    refuse(
      `carries an item whose \`visible\` is not the absolute path of a file (${named}: ` +
        `${shown(visible)}) — \`visible\` names a file on the machine that builds.`,
    );
  }
  if (!EDITION_WEB_NAV_TEST_ID_FORM.test(testId as string)) {
    refuse(
      `carries an item with a malformed \`testId\` (${named}: ${JSON.stringify(testId)}) — a ` +
        'test id is lower-case letters, digits and "-", starting with a letter.',
    );
  }
  return {
    seat: seat as string,
    route: route as string,
    label: label as string,
    testId: testId as string,
    ...(visible === undefined ? {} : { visible: visible as string }),
  };
}

/**
 * The app's own seats, by id. A seat declared twice, under an id outside the
 * form, or with an `under` that is not fixed segments ending in `/`, is the
 * app's mistake and not the bundle's, and it is said so: the declaring
 * function checks nothing, so this is one of the two places its values are
 * held to the rule.
 */
function declaredSeats(
  seats: readonly WebNavSeatDeclaration[],
): Map<string, WebNavSeatDeclaration> {
  const declared = new Map<string, WebNavSeatDeclaration>();
  for (const seat of seats) {
    if (!WEB_FRAGMENT_POINT_ID_FORM.test(seat.id)) {
      throw new Error(
        `The web app declares a navigation seat whose id is malformed (${JSON.stringify(seat.id)}) ` +
          '— an id is two or more parts joined by ".", each lower-case letters, digits and "-", ' +
          "starting with a letter. Fix the declaration: no bundle can be read against it.",
      );
    }
    if (declared.has(seat.id)) {
      throw new Error(
        `The web app declares the navigation seat "${seat.id}" twice — an id names exactly one ` +
          "place. Fix the declaration: no bundle can be read against it.",
      );
    }
    if (!UNDER_FORM.test(seat.under)) {
      throw new Error(
        `The web app declares the navigation seat "${seat.id}" with a malformed \`under\` ` +
          `(${JSON.stringify(seat.under)}) — \`under\` is one or more fixed path segments, each ` +
          'followed by "/". Fix the declaration: no bundle can be read against it.',
      );
    }
    declared.set(seat.id, seat);
  }
  return declared;
}

/**
 * The route an item leads to: one of the bundle's own, a staff-shell page,
 * on a fixed path — a navigation item links to one place, so a parameter or
 * a splat has nothing to fill — that starts with the seat's `under`.
 */
function checkedRoute(
  entry: WebNavItemContribution,
  seat: WebNavSeatDeclaration,
  routes: ReadonlyMap<string, WebRouteContribution>,
  named: string,
): WebRouteContribution {
  const route = routes.get(entry.route);
  if (route === undefined) {
    refuse(
      `carries an item for a route the module does not add (${named}) — \`route\` is the id of ` +
        `one of the module's own \`routes\`: ${[...routes.keys()].join(", ") || "it adds none"}.`,
    );
  }
  if (route.shell !== "staff") {
    refuse(
      `carries an item for a route outside the staff shell (${named}: shell ` +
        `${route.shell === undefined ? "none" : JSON.stringify(route.shell)}) — a navigation ` +
        'item leads to a page of the staff shell, so its route declares `shell: "staff"`.',
    );
  }
  if (route.path.split("/").some((segment) => segment.startsWith(":") || segment === "*")) {
    refuse(
      `carries an item for a route whose path takes a parameter or a splat (${named}: ` +
        `"${route.path}") — an item links to one place, and has nothing to fill a parameter with.`,
    );
  }
  if (!route.path.startsWith(seat.under)) {
    refuse(
      `carries an item whose route is outside its seat (${named}: "${route.path}") — an item ` +
        `at "${seat.id}" leads to a page under "${seat.under}".`,
    );
  }
  return route;
}

/**
 * The label's key, in the bundle's own catalogs — the one rule every
 * labelled entry is held to (`catalogLabelFault`, shared with the tabs),
 * spelled as this reader's refusal.
 */
function assertOwnLabel(
  label: string,
  catalogs: ReadonlyMap<string, WebCatalogContribution>,
  named: string,
): void {
  const fault = catalogLabelFault(label, catalogs);
  if (fault !== null) {
    refuse(`carries an item ${fault.subject} (${named}: ${fault.detail}) — ${fault.rule}.`);
  }
}

/**
 * Each entry against the lists it names, and against the other entries: a
 * declared seat; one of the bundle's routes, taken by no earlier item; a
 * label the bundle's catalogs have; a test id no earlier item renders under.
 * Answers each entry with its `to`.
 */
function assertOwnEntries(
  entries: readonly WebNavItemContribution[],
  rules: EditionWebNavRules,
): EditionWebNavItem[] {
  const seats = declaredSeats(rules.seats);
  const routes = new Map(rules.routes.map((route) => [route.id, route]));
  const catalogs = new Map(rules.catalogs.map((catalog) => [catalog.namespace, catalog]));
  const takenRoutes = new Set<string>();
  const takenTestIds = new Set<string>();
  return entries.map((entry, index) => {
    const named = `item ${index}, "${entry.route}"`;
    const seat = seats.get(entry.seat);
    if (seat === undefined) {
      refuse(
        `carries an item for a seat the app does not declare (${named}: "${entry.seat}") — an ` +
          `item goes to one of the app's seats: ${[...seats.keys()].join(", ") || "it declares none"}.`,
      );
    }
    const route = checkedRoute(entry, seat, routes, named);
    if (takenRoutes.has(entry.route)) {
      refuse(
        `carries two items for one route (${named}) — a route is one place, and the navigation ` +
          "lists it once.",
      );
    }
    takenRoutes.add(entry.route);
    assertOwnLabel(entry.label, catalogs, named);
    if (takenTestIds.has(entry.testId)) {
      refuse(
        `carries two items under one \`testId\` (${named}: "${entry.testId}") — a test id names ` +
          "exactly one item.",
      );
    }
    takenTestIds.add(entry.testId);
    return { ...entry, to: `/${route.path}` };
  });
}

/**
 * The items the module named by `MW_EE_WEB_MODULE` adds, in the order it
 * lists them, each with the pathname it links to. Unset or empty: no import
 * is attempted and the answer is no items. Set: the value is imported
 * verbatim (an absolute path, a `file://` URL or a bare specifier), and what
 * comes back is a checked copy of each entry — the whole bundle is checked
 * before any of it is returned. A module without a `navItems` array is
 * refused, not read as "no items": a misspelt export would otherwise build an
 * app without them. A module that adds none exports an empty array.
 */
export async function readEditionWebNavItems(
  env: EditionWebNavEnv,
  { importModule = defaultImportModule, ...rules }: ReadEditionWebNavItemsOptions,
): Promise<readonly EditionWebNavItem[]> {
  const specifier = env.MW_EE_WEB_MODULE;
  if (specifier === undefined || specifier === "") return [];
  let moduleNamespace: unknown;
  try {
    moduleNamespace = await importModule(specifier);
  } catch (error) {
    throw new Error(
      `${MODULE_ENV} is set but its module could not be imported (specifier: "${specifier}"). ` +
        `Fix the specifier, or unset ${MODULE_ENV} to build without the module's navigation ` +
        "items — a named module is never silently skipped.",
      { cause: error },
    );
  }
  const navItems = (moduleNamespace as { navItems?: unknown } | null | undefined)?.navItems;
  if (!Array.isArray(navItems)) {
    refuse("is not an array — the module exports `navItems`, an array of navigation item entries.");
  }
  // `Array.from` visits a hole as `undefined`, so a sparse array is refused at the hole.
  return assertOwnEntries(Array.from(navItems, checkedEntry), rules);
}

/** The file the app reads the items from, as data, in the browser and on the server alike. */
export const EDITION_WEB_NAV_TABLE_FILE = fileURLToPath(
  new URL("./app/edition-web-nav-table.ts", import.meta.url),
).replaceAll("\\", "/");

/** The file the server reads an item's `visible` function from. */
export const EDITION_WEB_NAV_FUNCTIONS_FILE = fileURLToPath(
  new URL("./app/edition-web-nav-functions.server.ts", import.meta.url),
).replaceAll("\\", "/");

/** What a build with these items reads in place of `app/edition-web-nav-table.ts`: the items as data, `visible` left out. */
export function editionWebNavTableSource(items: readonly EditionWebNavItem[]): string {
  const rows = items.map(
    ({ seat, route, to, label, testId }) =>
      `  ${JSON.stringify({ seat, route, to, label, testId })},\n`,
  );
  return `export const editionWebNavItems = [\n${rows.join("")}];\n`;
}

/** What a build with these items reads in place of `app/edition-web-nav-functions.server.ts`: each `visible` by route. */
export function editionWebNavFunctionsSource(items: readonly EditionWebNavItem[]): string {
  const withVisible = items.filter((item) => item.visible !== undefined);
  const imports = withVisible.map(
    ({ visible }, index) => `import file${index} from ${JSON.stringify(visible)};\n`,
  );
  const rows = withVisible.map(({ route }, index) => `  ${JSON.stringify(route)}: file${index},\n`);
  return `${imports.join("")}export const editionWebNavVisibility = {\n${rows.join("")}};\n`;
}

/** The plugin's name, for the tests that look for it in a configuration. */
export const EDITION_WEB_NAV_PLUGIN = "matchwire:edition-web-nav";

/**
 * The Vite plugin that puts the bundle's items into the build: it answers the
 * app's two table files with tables made from the entries, and no other file.
 * It matches the file a module resolved to, not how an import spelt it, so
 * every spelling of the two reaches the same table. `items` is a bundle
 * `readEditionWebNavItems` returned: the plugin checks nothing.
 *
 * It also resolves the function table's own imports, for the reason
 * `editionWebFragmentsPlugin` does: a `visible` file is named by its absolute
 * path, which Vite would first look for under the app's root. Only an import
 * from that table is resolved here, by the file's real path.
 *
 * The item table is bundled for the server and for the browser — it is data;
 * the function table only for the server, because only server code imports it.
 */
export function editionWebNavPlugin(items: readonly EditionWebNavItem[]): Plugin {
  const files: ReadonlyMap<string, string> = new Map(
    items.flatMap(({ visible }) =>
      visible === undefined
        ? []
        : [[visible, realpathSync.native(visible).replaceAll("\\", "/")] as const],
    ),
  );
  /** The file a module id names: the id without its query, with `/` between its parts. */
  const fileOf = (id: string): string => id.replace(/[?#].*$/, "").replaceAll("\\", "/");
  return {
    name: EDITION_WEB_NAV_PLUGIN,
    enforce: "pre",
    resolveId(source, importer) {
      if (importer === undefined || fileOf(importer) !== EDITION_WEB_NAV_FUNCTIONS_FILE)
        return null;
      return files.get(source) ?? null;
    },
    load(id) {
      const file = fileOf(id);
      if (file === EDITION_WEB_NAV_TABLE_FILE) return editionWebNavTableSource(items);
      if (file === EDITION_WEB_NAV_FUNCTIONS_FILE) return editionWebNavFunctionsSource(items);
      return null;
    },
  };
}
