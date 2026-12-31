import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WEB_TAB_ID_FORM,
  type WebCatalogContribution,
  type WebTabContribution,
  type WebTabSeatDeclaration,
} from "@matchwire/edition";
import type { Plugin } from "vite";
import { editionWebTabKey } from "./app/edition-web-tab-key";
import { catalogLabelFault } from "./edition-web-catalogs";
import { EDITION_WEB_NAV_TEST_ID_FORM } from "./edition-web-nav";

/**
 * The tabs an EE module adds to the tab rails of this app's own screens
 * (docs/decisions/0037).
 *
 * `MW_EE_WEB_MODULE` names a JavaScript module — the one whose `routes` the
 * route table joins (./edition-web-routes.ts). The same module exports
 * `tabs`, an array of `WebTabContribution`: one entry per tab, naming the
 * seat it goes to, the value the seat's rail opens it under, the module's
 * catalog key it says, the test id its trigger renders under and the file of
 * its panel's component. Unset, nothing is imported and there are no tabs.
 *
 * A tab is held against what the app and the same module already have: the
 * app declares its seats, and a tab goes to one of them; its id takes the
 * core's own form and is none of the core's own ids, nor another tab's at
 * the same seat; its label is a key of one of the module's `catalogs`, in
 * every language; its component is a file on the machine that builds. A
 * module cannot name a place the app has not declared, shadow a tab the app
 * draws itself, or say a sentence it did not write.
 *
 * A bundle with anything wrong in it is refused whole: the read throws, and
 * none of its tabs is returned.
 *
 * The checked entries reach the app through two files the app keeps empty:
 * `app/edition-web-tab-table.ts`, the tabs as data — the browser renders
 * the rail from it — and `app/edition-web-tab-components.ts`, the panel
 * components by seat and tab. A build that has tabs answers those two files
 * with tables made from the entries (`editionWebTabsPlugin`); any other
 * build reads the files as they are.
 */

const MODULE_ENV = "MW_EE_WEB_MODULE";

/** Env surface the read takes — `process.env` in the build, a literal in tests. */
export interface EditionWebTabsEnv {
  MW_EE_WEB_MODULE?: string;
}

/** What the app and the same bundle already have: the three lists every entry is held against. */
export interface EditionWebTabsRules {
  /** The seats the app declares. A tab goes to one of them. */
  seats: readonly WebTabSeatDeclaration[];
  /** The app's own tab ids, every realm's: a module's tab under one of them is refused. */
  coreTabs: readonly string[];
  /** The bundle's own catalogs, as `readEditionWebCatalogs` returned them. A tab's label is a key of one. */
  catalogs: readonly WebCatalogContribution[];
}

export interface ReadEditionWebTabsOptions extends EditionWebTabsRules {
  /**
   * Import seam, defaulting to a real dynamic `import()`. Tests inject a spy
   * to pin that a read without the variable performs no import at all.
   */
  importModule?: (specifier: string) => Promise<unknown>;
}

function defaultImportModule(specifier: string): Promise<unknown> {
  return import(/* @vite-ignore */ specifier);
}

function refuse(detail: string): never {
  throw new Error(
    `${MODULE_ENV} names a module whose \`tabs\` ${detail} The bundle is refused whole: ` +
      "fix the module's `tabs`.",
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

/** Every field an entry has, all required. One under any other name is a misspelling, not an extension. */
const ENTRY_FIELDS = ["seat", "tab", "label", "testId", "component"] as const;

/**
 * A value as a refusal names it: a string as written, anything else by its
 * type — a value JSON cannot write must not turn the refusal into another error.
 */
function shown(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  return value === null ? "null" : `a value of type ${typeof value}`;
}

/** One entry of the bundle: each field read once, checked for its form, and copied into a plain object. */
function checkedEntry(item: unknown, index: number): WebTabContribution {
  if (!isFields(item)) {
    refuse(`carries a malformed entry (item ${index}) — each entry is a tab object.`);
  }
  const unknown = Object.keys(item).filter(
    (field) => !(ENTRY_FIELDS as readonly string[]).includes(field),
  );
  if (unknown.length > 0) {
    refuse(
      `carries an entry with a field no tab has (item ${index}: ` +
        `${unknown.map((field) => `\`${field}\``).join(", ")}) — an entry is \`seat\`, \`tab\`, ` +
        "`label`, `testId` and `component`, and a field under another name would never be read.",
    );
  }
  const { seat, tab, label, testId, component } = item;
  for (const [field, value] of [
    ["seat", seat],
    ["tab", tab],
    ["label", label],
    ["testId", testId],
    ["component", component],
  ] as const) {
    if (typeof value !== "string" || value === "") {
      refuse(
        `carries a tab without \`${field}\` (item ${index}: ${shown(value)}) — every field of a ` +
          "tab is a non-empty string, and none of them has a default.",
      );
    }
  }
  const named = `item ${index}, "${tab as string}"`;
  if (!WEB_TAB_ID_FORM.test(tab as string)) {
    refuse(
      `carries a tab with a malformed \`tab\` (${named}) — a tab's id is lower-case letters, ` +
        'digits and "-", starting with a letter: the value `?settings=` opens it under.',
    );
  }
  if (!EDITION_WEB_NAV_TEST_ID_FORM.test(testId as string)) {
    refuse(
      `carries a tab with a malformed \`testId\` (${named}: ${JSON.stringify(testId)}) — a ` +
        'test id is lower-case letters, digits and "-", starting with a letter.',
    );
  }
  if (!isAbsolute(component as string) || !isFile(component as string)) {
    refuse(
      `carries a tab whose \`component\` is not the absolute path of a file (${named}: ` +
        `${shown(component)}) — \`component\` names a file on the machine that builds.`,
    );
  }
  return {
    seat: seat as string,
    tab: tab as string,
    label: label as string,
    testId: testId as string,
    component: component as string,
  };
}

/**
 * The app's own seats, by id. A seat declared twice is the app's mistake and
 * not the bundle's, and it is said so: the declaring function checks nothing,
 * so this is one of the two places its values are held to the rule.
 */
function declaredSeats(
  seats: readonly WebTabSeatDeclaration[],
): Map<string, WebTabSeatDeclaration> {
  const declared = new Map<string, WebTabSeatDeclaration>();
  for (const seat of seats) {
    if (declared.has(seat.id)) {
      throw new Error(
        `The web app declares the tab seat "${seat.id}" twice — an id names exactly one rail. ` +
          "Fix the declaration: no bundle can be read against it.",
      );
    }
    declared.set(seat.id, seat);
  }
  return declared;
}

/**
 * Each entry against the lists it names, and against the other entries: a
 * declared seat; a tab id that is none of the core's and taken by no earlier
 * tab at the seat; a label the bundle's catalogs have; a test id no earlier
 * tab renders under.
 */
function assertOwnEntries(
  entries: readonly WebTabContribution[],
  rules: EditionWebTabsRules,
): readonly WebTabContribution[] {
  const seats = declaredSeats(rules.seats);
  const catalogs = new Map(rules.catalogs.map((catalog) => [catalog.namespace, catalog]));
  const takenTabs = new Set<string>();
  const takenTestIds = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const named = `item ${index}, "${entry.tab}"`;
    if (!seats.has(entry.seat)) {
      refuse(
        `carries a tab for a seat the app does not declare (${named}: "${entry.seat}") — a ` +
          `tab goes to one of the app's seats: ${[...seats.keys()].join(", ") || "it declares none"}.`,
      );
    }
    if (rules.coreTabs.includes(entry.tab)) {
      refuse(
        `carries a tab under one of the app's own tab ids (${named}) — the app draws that tab ` +
          `itself, and a module's tab cannot shadow it: ${rules.coreTabs.join(", ")}.`,
      );
    }
    const key = editionWebTabKey(entry.seat, entry.tab);
    if (takenTabs.has(key)) {
      refuse(`carries two tabs under one id at one seat (${named}) — a tab's id names one panel.`);
    }
    takenTabs.add(key);
    const fault = catalogLabelFault(entry.label, catalogs);
    if (fault !== null) {
      refuse(`carries a tab ${fault.subject} (${named}: ${fault.detail}) — ${fault.rule}.`);
    }
    if (takenTestIds.has(entry.testId)) {
      refuse(
        `carries two tabs under one \`testId\` (${named}: "${entry.testId}") — a test id names ` +
          "exactly one tab.",
      );
    }
    takenTestIds.add(entry.testId);
  }
  return entries;
}

/**
 * The tabs the module named by `MW_EE_WEB_MODULE` adds, in the order it
 * lists them. Unset or empty: no import is attempted and the answer is no
 * tabs. Set: the value is imported verbatim (an absolute path, a `file://`
 * URL or a bare specifier), and what comes back is a checked copy of each
 * entry — the whole bundle is checked before any of it is returned. A module
 * without a `tabs` array is refused, not read as "no tabs": a misspelt export
 * would otherwise build an app without them. A module that adds none exports
 * an empty array.
 */
export async function readEditionWebTabs(
  env: EditionWebTabsEnv,
  { importModule = defaultImportModule, ...rules }: ReadEditionWebTabsOptions,
): Promise<readonly WebTabContribution[]> {
  const specifier = env.MW_EE_WEB_MODULE;
  if (specifier === undefined || specifier === "") return [];
  let moduleNamespace: unknown;
  try {
    moduleNamespace = await importModule(specifier);
  } catch (error) {
    throw new Error(
      `${MODULE_ENV} is set but its module could not be imported (specifier: "${specifier}"). ` +
        `Fix the specifier, or unset ${MODULE_ENV} to build without the module's tabs — a ` +
        "named module is never silently skipped.",
      { cause: error },
    );
  }
  const tabs = (moduleNamespace as { tabs?: unknown } | null | undefined)?.tabs;
  if (!Array.isArray(tabs)) {
    refuse("is not an array — the module exports `tabs`, an array of tab entries.");
  }
  // `Array.from` visits a hole as `undefined`, so a sparse array is refused at the hole.
  return assertOwnEntries(Array.from(tabs, checkedEntry), rules);
}

/** The file the app reads the tabs from, as data, in the browser and on the server alike. */
export const EDITION_WEB_TAB_TABLE_FILE = fileURLToPath(
  new URL("./app/edition-web-tab-table.ts", import.meta.url),
).replaceAll("\\", "/");

/** The file the app reads a tab's panel component from. */
export const EDITION_WEB_TAB_COMPONENTS_FILE = fileURLToPath(
  new URL("./app/edition-web-tab-components.ts", import.meta.url),
).replaceAll("\\", "/");

/** What a build with these tabs reads in place of `app/edition-web-tab-table.ts`: the tabs as data, `component` left out. */
export function editionWebTabTableSource(tabs: readonly WebTabContribution[]): string {
  const rows = tabs.map(
    ({ seat, tab, label, testId }) => `  ${JSON.stringify({ seat, tab, label, testId })},\n`,
  );
  return `export const editionWebTabs = [\n${rows.join("")}];\n`;
}

/** What a build with these tabs reads in place of `app/edition-web-tab-components.ts`: each component by seat and tab. */
export function editionWebTabComponentsSource(tabs: readonly WebTabContribution[]): string {
  const names = new Map<string, string>();
  for (const { component } of tabs) {
    if (!names.has(component)) names.set(component, `file${names.size}`);
  }
  const imports = [...names].map(
    ([file, name]) => `import ${name} from ${JSON.stringify(file)};\n`,
  );
  const rows = tabs.map(
    ({ seat, tab, component }) =>
      `  ${JSON.stringify(editionWebTabKey(seat, tab))}: ${names.get(component)},\n`,
  );
  return `${imports.join("")}export const editionWebTabComponents = {\n${rows.join("")}};\n`;
}

/** The plugin's name, for the tests that look for it in a configuration. */
export const EDITION_WEB_TABS_PLUGIN = "matchwire:edition-web-tabs";

/**
 * The Vite plugin that puts the bundle's tabs into the build: it answers the
 * app's two table files with tables made from the entries, and no other
 * file. It matches the file a module resolved to, not how an import spelt
 * it, so every spelling of the two reaches the same table. `tabs` is a
 * bundle `readEditionWebTabs` returned: the plugin checks nothing.
 *
 * It also resolves the component table's own imports, for the reason
 * `editionWebFragmentsPlugin` does: a component file is named by its
 * absolute path, which Vite would first look for under the app's root. Only
 * an import from that table is resolved here, by the file's real path.
 *
 * Both tables are bundled for the server and for the browser: the rail and
 * the panels are rendered on both.
 */
export function editionWebTabsPlugin(tabs: readonly WebTabContribution[]): Plugin {
  const files: ReadonlyMap<string, string> = new Map(
    tabs.map(({ component }) => [component, realpathSync.native(component).replaceAll("\\", "/")]),
  );
  /** The file a module id names: the id without its query, with `/` between its parts. */
  const fileOf = (id: string): string => id.replace(/[?#].*$/, "").replaceAll("\\", "/");
  return {
    name: EDITION_WEB_TABS_PLUGIN,
    enforce: "pre",
    resolveId(source, importer) {
      if (importer === undefined || fileOf(importer) !== EDITION_WEB_TAB_COMPONENTS_FILE)
        return null;
      return files.get(source) ?? null;
    },
    load(id) {
      const file = fileOf(id);
      if (file === EDITION_WEB_TAB_TABLE_FILE) return editionWebTabTableSource(tabs);
      if (file === EDITION_WEB_TAB_COMPONENTS_FILE) return editionWebTabComponentsSource(tabs);
      return null;
    },
  };
}
