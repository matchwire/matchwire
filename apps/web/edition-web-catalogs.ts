import type { WebCatalogContribution } from "@matchwire/edition";

/**
 * The catalog namespaces an EE module adds to this app's UI copy
 * (docs/decisions/0037).
 *
 * `MW_EE_WEB_MODULE` names a JavaScript module — the one whose `routes` the
 * route table joins (./edition-web-routes.ts). The same module exports
 * `catalogs`, an array of `WebCatalogContribution`: one entry per namespace,
 * with the namespace's content in every language. Unset, nothing is imported
 * and there are no namespaces to add.
 *
 * A namespace has one owner. The bundle adds copy under names of its own: it
 * cannot take a core namespace's name, so it can neither replace a core
 * catalog nor add a key to one. And a namespace is whole or absent: it holds
 * every language the app speaks, each exactly once.
 *
 * A bundle with anything wrong in it is refused whole: the read throws, and
 * none of its namespaces is returned.
 */

const MODULE_ENV = "MW_EE_WEB_MODULE";

/** Env surface the read takes — `process.env` in the build, a literal in tests. */
export interface EditionWebCatalogsEnv {
  MW_EE_WEB_MODULE?: string;
}

/** What the app the bundle joins already has: the two lists every entry is held against. */
export interface EditionWebCatalogsRules {
  /** The core catalog's namespaces. None of them is a name the bundle may take. */
  coreNamespaces: readonly string[];
  /** The languages the app speaks. Every entry carries each of them, and no other. */
  locales: readonly string[];
}

export interface ReadEditionWebCatalogsOptions extends EditionWebCatalogsRules {
  /**
   * Import seam, defaulting to a real dynamic `import()`. Tests inject a spy
   * to pin that a read without the variable performs no import at all.
   */
  importModule?: (specifier: string) => Promise<unknown>;
}

function defaultImportModule(specifier: string): Promise<unknown> {
  return import(/* @vite-ignore */ specifier);
}

function refuse(detail: string, options?: ErrorOptions): never {
  throw new Error(
    `${MODULE_ENV} names a module whose \`catalogs\` ${detail} The bundle is refused whole: ` +
      "fix the module's `catalogs`.",
    options,
  );
}

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The form of a namespace's name: letters and digits, starting with a letter.
 * i18next splits a key at `:` and `.`, and a catalog is a file named after its
 * namespace, so neither a separator nor a character a file name cannot carry
 * is part of a name.
 */
export const EDITION_WEB_NAMESPACE_FORM = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * The bundle as data: written to JSON once and read back. Everything after
 * this line — every check, and what the read returns — sees that one copy, so
 * an entry that answers differently each time it is read, or that holds
 * something JSON does not, is checked as exactly what it will be delivered
 * as. A hole in the array comes back as `null`.
 */
function writtenOnce(catalogs: readonly unknown[]): unknown {
  let written: string | undefined;
  try {
    written = JSON.stringify(catalogs);
  } catch (error) {
    refuse("cannot be written as JSON — a catalog is plain data.", { cause: error });
  }
  return written === undefined ? undefined : JSON.parse(written);
}

/**
 * The entry's `locales` against the languages the app speaks: each of them,
 * no other, and a catalog object for each. A language left out would have its
 * readers fall back to English for this one namespace, silently; one the app
 * does not speak would never be served.
 */
function assertEveryLocale(
  held: Fields,
  locales: readonly string[],
  named: string,
): asserts held is Record<string, object> {
  const missing = locales.filter((locale) => !Object.hasOwn(held, locale));
  if (missing.length > 0) {
    refuse(
      `carries a namespace that lacks a language (${named}: ${missing.join(", ")}) — a ` +
        `namespace holds every language the app speaks: ${locales.join(", ")}.`,
    );
  }
  const unknown = Object.keys(held).filter((locale) => !locales.includes(locale));
  if (unknown.length > 0) {
    refuse(
      `carries a namespace in a language the app does not speak (${named}: ` +
        `${unknown.join(", ")}) — the languages are: ${locales.join(", ")}.`,
    );
  }
  for (const locale of locales) {
    if (!isFields(held[locale])) {
      refuse(
        `carries a namespace whose content in one language is not a catalog (${named}: ` +
          `${locale}) — each language holds an object of keys, which may be empty.`,
      );
    }
  }
}

/** One entry of the copy: checked, and rebuilt from the fields an entry has. */
function checkedEntry(
  item: unknown,
  index: number,
  rules: EditionWebCatalogsRules,
): WebCatalogContribution {
  if (!isFields(item)) {
    refuse(`carries a malformed entry (item ${index}) — each entry is a namespace object.`);
  }
  const { namespace, tier, locales } = item;
  if (typeof namespace !== "string" || !EDITION_WEB_NAMESPACE_FORM.test(namespace)) {
    refuse(
      `carries an entry with a malformed \`namespace\` (item ${index}: ` +
        `${JSON.stringify(namespace)}) — \`namespace\` is letters and digits, starting with a letter.`,
    );
  }
  // Anything but the one word is refused rather than read as "the rest": a
  // misspelt declaration would otherwise leave an entrance page without its copy.
  if (tier !== undefined && tier !== "entrance") {
    refuse(
      `carries an entry with a malformed \`tier\` (item ${index}, "${namespace}") — \`tier\`, ` +
        'when declared, is "entrance".',
    );
  }
  if (!isFields(locales)) {
    refuse(
      `carries an entry without \`locales\` (item ${index}, "${namespace}") — \`locales\` ` +
        "holds the namespace's content, keyed by locale.",
    );
  }
  assertEveryLocale(locales, rules.locales, `item ${index}, "${namespace}"`);
  return { namespace, ...(tier === undefined ? {} : { tier }), locales };
}

/**
 * A name belongs to one catalog: not a core namespace's, and not another
 * entry's. Nor a name every object answers to (`constructor`, `toString`,
 * …): the joined catalog is a plain object keyed by namespace, and so is what
 * the browser looks a namespace up in.
 */
function assertOwnNamespaces(
  entries: readonly WebCatalogContribution[],
  coreNamespaces: readonly string[],
): void {
  const taken = new Set<string>();
  entries.forEach(({ namespace }, index) => {
    if (coreNamespaces.includes(namespace)) {
      refuse(
        `carries a namespace the core catalog already has (item ${index}, "${namespace}") — ` +
          "a namespace has one owner: the bundle adds copy under names of its own, and adds " +
          "nothing to a core namespace.",
      );
    }
    if (taken.has(namespace) || namespace in Object.prototype) {
      refuse(
        `carries a namespace whose name is already taken (item ${index}, "${namespace}") — a ` +
          "name belongs to exactly one entry, and a name every object has is no namespace's.",
      );
    }
    taken.add(namespace);
  });
}

/**
 * The namespaces the module named by `MW_EE_WEB_MODULE` adds, in the order it
 * lists them. Unset or empty: no import is attempted and the answer is no
 * namespaces. Set: the value is imported verbatim (an absolute path, a
 * `file://` URL or a bare specifier), and what comes back is a checked copy
 * of the bundle — the whole bundle is checked before any of it is returned.
 * A module without a `catalogs` array is refused, not read as "no
 * namespaces": a misspelt export would otherwise build an app without its
 * copy. A module that adds none exports an empty array.
 */
export async function readEditionWebCatalogs(
  env: EditionWebCatalogsEnv,
  { importModule = defaultImportModule, ...rules }: ReadEditionWebCatalogsOptions,
): Promise<readonly WebCatalogContribution[]> {
  const specifier = env.MW_EE_WEB_MODULE;
  if (specifier === undefined || specifier === "") return [];
  let moduleNamespace: unknown;
  try {
    moduleNamespace = await importModule(specifier);
  } catch (error) {
    throw new Error(
      `${MODULE_ENV} is set but its module could not be imported (specifier: "${specifier}"). ` +
        `Fix the specifier, or unset ${MODULE_ENV} to build without the module's catalogs — a ` +
        "named module is never silently skipped.",
      { cause: error },
    );
  }
  const catalogs = (moduleNamespace as { catalogs?: unknown } | null | undefined)?.catalogs;
  if (!Array.isArray(catalogs)) {
    refuse("is not an array — the module exports `catalogs`, an array of namespace entries.");
  }
  const copy = writtenOnce(catalogs);
  if (!Array.isArray(copy)) {
    refuse("is not an array once written as JSON — a catalog is plain data.");
  }
  const entries = copy.map((item, index) => checkedEntry(item, index, rules));
  assertOwnNamespaces(entries, rules.coreNamespaces);
  return entries;
}

/** The form of a label: a namespace, `:`, and a key of one or more parts joined by `.`. */
const LABEL_FORM = /^([^:]+):([^.:][^:]*)$/;

/**
 * How a `<namespace>:<key>` label of a module's entry fails to be a sentence
 * of the module's own catalogs: the three words of a refusal — what the
 * entry's label is (`subject`), the value in question (`detail`) and the rule
 * it broke (`rule`) — which the reader that holds the entry spells as its own
 * refusal, naming the entry. `null` when the label is a sentence of every
 * language.
 */
export interface CatalogLabelFault {
  readonly subject: string;
  readonly detail: string;
  readonly rule: string;
}

/**
 * The one rule every labelled entry of a module (the navigation items, the
 * tabs) is held to: the form, a namespace the module adds, and a key —
 * parts joined by `.`, followed to its leaf — that is a string in every
 * language of the namespace. A key one language lacks would show the key
 * itself to that language's readers.
 */
export function catalogLabelFault(
  label: string,
  catalogs: ReadonlyMap<string, WebCatalogContribution>,
): CatalogLabelFault | null {
  const match = LABEL_FORM.exec(label);
  if (match === null || !EDITION_WEB_NAMESPACE_FORM.test(match[1] ?? "")) {
    return {
      subject: "with a malformed `label`",
      detail: JSON.stringify(label),
      rule: 'a label is "<namespace>:<key>": a namespace of the module\'s `catalogs`, ":" and a key',
    };
  }
  const [, namespace = "", key = ""] = match;
  const catalog = catalogs.get(namespace);
  if (catalog === undefined) {
    return {
      subject: "whose label names a namespace the module does not add",
      detail: `"${namespace}"`,
      rule:
        "the namespace is one of the module's own `catalogs`: " +
        `${[...catalogs.keys()].join(", ") || "it adds none"}`,
    };
  }
  const parts = key.split(".");
  for (const [locale, content] of Object.entries(catalog.locales)) {
    let leaf: unknown = content;
    for (const part of parts) {
      leaf = isFields(leaf) && Object.hasOwn(leaf, part) ? leaf[part] : undefined;
    }
    if (typeof leaf !== "string") {
      return {
        subject: "whose label is not a sentence of every language",
        detail: `"${label}" has no string under "${key}" in ${locale}`,
        rule: "a label's key is in each language the namespace holds",
      };
    }
  }
  return null;
}

export const EDITION_WEB_CATALOGS_KEY = "import.meta.env.MW_EDITION_WEB_CATALOGS";

/**
 * The bundle's catalogs as a Vite `define` entry for the server environment:
 * the checked entries, written into the server's code when the app is built.
 * The variable belongs to the build and is gone when the server starts, so
 * what the server serves has to be written into the build. Unset: no entry at
 * all.
 *
 * The entry belongs in `environments.ssr.define` and nowhere else. A
 * top-level `define` reaches the browser's modules as well, and this one
 * holds every language of every namespace.
 */
export function editionWebCatalogsDefine(
  env: EditionWebCatalogsEnv,
  catalogs: readonly WebCatalogContribution[],
): Record<string, string> {
  if (env.MW_EE_WEB_MODULE === undefined || env.MW_EE_WEB_MODULE === "") return {};
  // `define` substitutes source text: the value is a string literal holding the JSON.
  return { [EDITION_WEB_CATALOGS_KEY]: JSON.stringify(JSON.stringify(catalogs)) };
}
