import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WEB_FRAGMENT_POINT_ID_FORM,
  type WebFragmentContribution,
  type WebFragmentPointDeclaration,
} from "@matchwire/edition";
import type { Plugin } from "vite";

/**
 * The fragments an EE module puts inside this app's own pages
 * (docs/decisions/0037).
 *
 * `MW_EE_WEB_MODULE` names a JavaScript module — the one whose `routes` the
 * route table joins (./edition-web-routes.ts). The same module exports
 * `fragments`, an array of `WebFragmentContribution`: one entry per point,
 * naming the files of the fragment that goes there. Unset, nothing is
 * imported and there are no fragments.
 *
 * A point has one owner. The app declares its points, and a fragment goes to
 * one of them: a bundle cannot name a place the app has not declared, nor put
 * two fragments at one point. And an entry agrees with its point: at a point
 * that renders it names a component, and a `load` file exactly when the point
 * loads; at a text point it names the one file that answers the sentence.
 *
 * A bundle with anything wrong in it is refused whole: the read throws, and
 * none of its fragments is returned.
 *
 * The checked entries reach the app through two files the app keeps empty:
 * `app/edition-web-fragment-table.ts`, the components by point, and
 * `app/edition-web-fragment-functions.server.ts`, the `load` functions and
 * the text points' functions by point. A build that has fragments answers those two files with tables that
 * import the entries' files (`editionWebFragmentsPlugin`); any other build
 * reads the files as they are.
 */

const MODULE_ENV = "MW_EE_WEB_MODULE";

/** Env surface the read takes — `process.env` in the build, a literal in tests. */
export interface EditionWebFragmentsEnv {
  MW_EE_WEB_MODULE?: string;
}

/** What the app the bundle joins already has: the list every entry is held against. */
export interface EditionWebFragmentsRules {
  /** The points the app declares. A fragment goes to one of them. */
  points: readonly WebFragmentPointDeclaration[];
}

export interface ReadEditionWebFragmentsOptions extends EditionWebFragmentsRules {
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
    `${MODULE_ENV} names a module whose \`fragments\` ${detail} The bundle is refused whole: ` +
      "fix the module's `fragments`.",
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

/** The fields of an entry that name a file. */
const FILE_FIELDS = ["component", "load", "text"] as const;

/** Every field an entry has. One under any other name is a misspelling, not an extension. */
const ENTRY_FIELDS: ReadonlySet<string> = new Set(["point", ...FILE_FIELDS]);

/**
 * A value as a refusal names it: a string as written, anything else by its
 * type — a value JSON cannot write must not turn the refusal into another error.
 */
function shown(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  return value === null ? "null" : `a value of type ${typeof value}`;
}

/**
 * A field that names a file: left out, or the absolute path of a file that
 * exists. Relative to what is not something an entry can say — the module may
 * live anywhere.
 */
function checkedFile(value: unknown, field: string, named: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isAbsolute(value) || !isFile(value)) {
    refuse(
      `carries a fragment whose \`${field}\` is not the absolute path of a file (${named}: ` +
        `${shown(value)}) — \`${field}\` names a file on the machine that builds.`,
    );
  }
  return value;
}

/** One entry of the bundle: each field read once, checked, and copied into a plain object. */
function checkedEntry(item: unknown, index: number): WebFragmentContribution {
  if (!isFields(item)) {
    refuse(`carries a malformed entry (item ${index}) — each entry is a fragment object.`);
  }
  // The names are listed without reading a value: a field is read once, below.
  const unknown = Object.keys(item).filter((field) => !ENTRY_FIELDS.has(field));
  if (unknown.length > 0) {
    refuse(
      `carries an entry with a field no fragment has (item ${index}: ` +
        `${unknown.map((field) => `\`${field}\``).join(", ")}) — an entry is \`point\`, ` +
        "`component`, `load` and `text`, and a field under another name would never be read.",
    );
  }
  const { point, component, load, text } = item;
  if (typeof point !== "string" || point === "") {
    refuse(
      `carries a fragment without \`point\` (item ${index}) — \`point\` is the id of the ` +
        "point the fragment goes to, a non-empty string.",
    );
  }
  const named = `item ${index}, "${point}"`;
  const componentFile = checkedFile(component, "component", named);
  const loadFile = checkedFile(load, "load", named);
  const textFile = checkedFile(text, "text", named);
  return {
    point,
    ...(componentFile === undefined ? {} : { component: componentFile }),
    ...(loadFile === undefined ? {} : { load: loadFile }),
    ...(textFile === undefined ? {} : { text: textFile }),
  };
}

/**
 * The app's own points, by id. A point declared twice, or under an id outside
 * the form, is the app's mistake and not the bundle's, and it is said so: the
 * declaring function checks nothing, so that a page's point can be dropped
 * from the client code of pages that do not render it, and this is one of the
 * two places its ids are held to the rule.
 */
function declaredPoints(
  points: readonly WebFragmentPointDeclaration[],
): Map<string, WebFragmentPointDeclaration> {
  const declared = new Map<string, WebFragmentPointDeclaration>();
  for (const point of points) {
    if (!WEB_FRAGMENT_POINT_ID_FORM.test(point.id)) {
      throw new Error(
        `The web app declares a fragment point whose id is malformed (${JSON.stringify(point.id)}) ` +
          '— an id is two or more parts joined by ".", each lower-case letters, digits and "-", ' +
          "starting with a letter. Fix the declaration: no bundle can be read against it.",
      );
    }
    if (declared.has(point.id)) {
      throw new Error(
        `The web app declares the fragment point "${point.id}" twice — an id names exactly one ` +
          "place. Fix the declaration: no bundle can be read against it.",
      );
    }
    declared.set(point.id, point);
  }
  return declared;
}

/**
 * Each entry against the point it names: a declared one, taken by no earlier
 * entry, and carrying the files of the point's kind and no other. At a point
 * that renders that is a component, and a `load` exactly when the point
 * loads; at a text point it is the one function that answers the sentence.
 * One file may serve several points — the same sentence shown in five places
 * is five entries.
 */
function assertOwnPoints(
  entries: readonly WebFragmentContribution[],
  declared: ReadonlyMap<string, WebFragmentPointDeclaration>,
): void {
  const taken = new Set<string>();
  entries.forEach(({ point, component, load, text }, index) => {
    const named = `item ${index}, "${point}"`;
    const declaration = declared.get(point);
    if (declaration === undefined) {
      refuse(
        `carries a fragment for a point the app does not declare (${named}) — a fragment goes ` +
          `to one of the app's points: ${[...declared.keys()].join(", ") || "it declares none"}.`,
      );
    }
    if (taken.has(point)) {
      refuse(
        `carries two fragments for one point (${named}) — a point takes exactly one fragment.`,
      );
    }
    taken.add(point);
    if (declaration.kind === "text") {
      if (text === undefined) {
        refuse(
          `carries a fragment without \`text\` for a text point (${named}) — \`text\` is the ` +
            "absolute path of the file whose default export answers the point's sentence.",
        );
      }
      if (component !== undefined || load !== undefined) {
        refuse(
          `carries a fragment with \`${component !== undefined ? "component" : "load"}\` for a ` +
            `text point (${named}) — nothing is rendered or loaded at a text point: its entry ` +
            "is `point` and `text`.",
        );
      }
      return;
    }
    if (text !== undefined) {
      refuse(
        `carries a fragment with \`text\` for a point that renders (${named}) — only a text ` +
          "point is asked for a sentence, and no code would ever call it.",
      );
    }
    if (component === undefined) {
      refuse(
        `carries a fragment without \`component\` (${named}) — \`component\` is the absolute ` +
          "path of the file whose default export the point renders.",
      );
    }
    if (declaration.load && load === undefined) {
      refuse(
        `carries a fragment without \`load\` for a point that loads (${named}) — the page asks ` +
          "the fragment for its data, and the component would never receive any.",
      );
    }
    if (!declaration.load && load !== undefined) {
      refuse(
        `carries a fragment with \`load\` for a point that does not load (${named}) — no page ` +
          "would ever call it.",
      );
    }
  });
}

/**
 * The fragments the module named by `MW_EE_WEB_MODULE` adds, in the order it
 * lists them. Unset or empty: no import is attempted and the answer is no
 * fragments. Set: the value is imported verbatim (an absolute path, a
 * `file://` URL or a bare specifier), and what comes back is a checked copy
 * of each entry — the whole bundle is checked before any of it is returned.
 * A module without a `fragments` array is refused, not read as "no
 * fragments": a misspelt export would otherwise build an app without them. A
 * module that adds none exports an empty array.
 */
export async function readEditionWebFragments(
  env: EditionWebFragmentsEnv,
  { importModule = defaultImportModule, points }: ReadEditionWebFragmentsOptions,
): Promise<readonly WebFragmentContribution[]> {
  const specifier = env.MW_EE_WEB_MODULE;
  if (specifier === undefined || specifier === "") return [];
  const declared = declaredPoints(points);
  let moduleNamespace: unknown;
  try {
    moduleNamespace = await importModule(specifier);
  } catch (error) {
    throw new Error(
      `${MODULE_ENV} is set but its module could not be imported (specifier: "${specifier}"). ` +
        `Fix the specifier, or unset ${MODULE_ENV} to build without the module's fragments — a ` +
        "named module is never silently skipped.",
      { cause: error },
    );
  }
  const fragments = (moduleNamespace as { fragments?: unknown } | null | undefined)?.fragments;
  if (!Array.isArray(fragments)) {
    refuse("is not an array — the module exports `fragments`, an array of fragment entries.");
  }
  // `Array.from` visits a hole as `undefined`, so a sparse array is refused at the hole.
  const entries = Array.from(fragments, checkedEntry);
  assertOwnPoints(entries, declared);
  return entries;
}

/** The file the app reads a point's component from, and the name it exports. */
export const EDITION_WEB_FRAGMENT_TABLE_FILE = fileURLToPath(
  new URL("./app/edition-web-fragment-table.ts", import.meta.url),
).replaceAll("\\", "/");

/** The file the server reads a point's `load` or its sentence's function from. */
export const EDITION_WEB_FRAGMENT_FUNCTIONS_FILE = fileURLToPath(
  new URL("./app/edition-web-fragment-functions.server.ts", import.meta.url),
).replaceAll("\\", "/");

/** The files to import, each under one name: a file several points share is imported once. */
function importNames(files: Iterable<string>): Map<string, string> {
  const names = new Map<string, string>();
  for (const file of files) {
    if (!names.has(file)) names.set(file, `file${names.size}`);
  }
  return names;
}

/** One export of a table: a point's id mapped to its file's import, per row. */
function tableExport(
  exportName: string,
  files: ReadonlyMap<string, string>,
  names: ReadonlyMap<string, string>,
): string {
  const rows = [...files].map(
    ([point, file]) => `  ${JSON.stringify(point)}: ${names.get(file)},\n`,
  );
  return `export const ${exportName} = {\n${rows.join("")}};\n`;
}

/** The source of a table file: one default import per file, then each export. */
function tableSource(tables: Readonly<Record<string, ReadonlyMap<string, string>>>): string {
  const names = importNames(Object.values(tables).flatMap((files) => [...files.values()]));
  const imports = [...names].map(
    ([file, name]) => `import ${name} from ${JSON.stringify(file)};\n`,
  );
  const exports = Object.entries(tables).map(([exportName, files]) =>
    tableExport(exportName, files, names),
  );
  return `${imports.join("")}${exports.join("")}`;
}

/** Each point's file under `field`, for the entries that have one. */
function filesBy(
  fragments: readonly WebFragmentContribution[],
  field: (typeof FILE_FIELDS)[number],
): Map<string, string> {
  return new Map(
    fragments.flatMap((fragment) => {
      const file = fragment[field];
      return file === undefined ? [] : [[fragment.point, file]];
    }),
  );
}

/** What a build with these fragments reads in place of `app/edition-web-fragment-table.ts`. */
export function editionWebFragmentTableSource(
  fragments: readonly WebFragmentContribution[],
): string {
  return tableSource({ editionWebFragmentComponents: filesBy(fragments, "component") });
}

/** What a build with these fragments reads in place of `app/edition-web-fragment-functions.server.ts`. */
export function editionWebFragmentFunctionsSource(
  fragments: readonly WebFragmentContribution[],
): string {
  return tableSource({
    editionWebFragmentLoads: filesBy(fragments, "load"),
    editionWebFragmentTexts: filesBy(fragments, "text"),
  });
}

/** The plugin's name, for the tests that look for it in a configuration. */
export const EDITION_WEB_FRAGMENTS_PLUGIN = "matchwire:edition-web-fragments";

/**
 * The Vite plugin that puts the bundle's fragments into the build: it answers
 * the app's two table files with tables of the entries' files, and no other
 * file. It matches the file a module resolved to, not how an import spelt it,
 * so every spelling of the two reaches the same table. `fragments` is a
 * bundle `readEditionWebFragments` returned: the plugin checks nothing.
 *
 * It also resolves the tables' own imports. A table names an entry's file by
 * its absolute path, and Vite looks for a specifier that begins with `/`
 * under the app's root first: a file at the same path below the root would
 * be bundled in the entry's place. So an import of a bundle's file, from a
 * table, is the file the entry named — and nothing else is resolved here. It
 * is answered by its real path, as Vite answers every other import: an entry
 * that reaches its file through a symbolic link names the same module as an
 * import that reaches it directly.
 *
 * The component table is bundled for the server and for the browser; the
 * function table only for the server, because only server code imports it.
 */
export function editionWebFragmentsPlugin(fragments: readonly WebFragmentContribution[]): Plugin {
  const tables: ReadonlySet<string> = new Set([
    EDITION_WEB_FRAGMENT_TABLE_FILE,
    EDITION_WEB_FRAGMENT_FUNCTIONS_FILE,
  ]);
  const files: ReadonlyMap<string, string> = new Map(
    fragments
      .flatMap((fragment) =>
        FILE_FIELDS.flatMap((field) => {
          const file = fragment[field];
          return file === undefined ? [] : [file];
        }),
      )
      // The native form, which is the one Vite resolves with: on a volume that
      // ignores case it also answers the spelling the disk holds.
      .map((file) => [file, realpathSync.native(file).replaceAll("\\", "/")]),
  );
  /** The file a module id names: the id without its query, with `/` between its parts. */
  const fileOf = (id: string): string => id.replace(/[?#].*$/, "").replaceAll("\\", "/");
  return {
    name: EDITION_WEB_FRAGMENTS_PLUGIN,
    enforce: "pre",
    resolveId(source, importer) {
      if (importer === undefined || !tables.has(fileOf(importer))) return null;
      return files.get(source) ?? null;
    },
    load(id) {
      const file = fileOf(id);
      if (file === EDITION_WEB_FRAGMENT_TABLE_FILE) return editionWebFragmentTableSource(fragments);
      if (file === EDITION_WEB_FRAGMENT_FUNCTIONS_FILE) {
        return editionWebFragmentFunctionsSource(fragments);
      }
      return null;
    },
  };
}
