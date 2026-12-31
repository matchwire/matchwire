import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

/**
 * The directories an EE module has this app's Tailwind build read
 * (docs/decisions/0037).
 *
 * `MW_EE_WEB_MODULE` names a JavaScript module — the one whose `routes` the
 * route table joins (./edition-web-routes.ts). The same module exports
 * `styleSources`, an array of absolute paths of directories: Tailwind takes
 * its utility classes from every file under them. Under this app it leaves
 * Markdown, test files and the root Dockerfile out (`@source not` in
 * app/app.css, docs/decisions/0062); those lines name this app's files and
 * not a module's. Unset, nothing is imported and nothing is added to the
 * walk.
 *
 * The walk is the app's: a module's page is built into the app's one
 * stylesheet, so a class only the module's files spell has to be seen by the
 * app's build, which walks this directory and nothing outside it. A
 * directory inside this app is refused: the walk already has it, and the
 * declaration would state a source the module does not add. So is one that
 * contains this app: Tailwind would walk everything under it, this app
 * included, for the same empty declaration.
 *
 * A bundle with anything wrong in it is refused whole: the read throws, and
 * none of its directories is added.
 *
 * The checked directories reach the build through `app/app.css`: a build
 * that has any appends one `@source` line per directory to that file's
 * source as Tailwind reads it (`editionWebStylesPlugin`); any other build
 * reads the file as it is.
 */

const MODULE_ENV = "MW_EE_WEB_MODULE";

/** Env surface the read takes — `process.env` in the build, a literal in tests. */
export interface EditionWebStylesEnv {
  MW_EE_WEB_MODULE?: string;
}

export interface ReadEditionWebStyleSourcesOptions {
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
    `${MODULE_ENV} names a module whose \`styleSources\` ${detail} The bundle is refused whole: ` +
      "fix the module's `styleSources`.",
  );
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A value as a refusal names it: a string as written, anything else by its
 * type — a value JSON cannot write must not turn the refusal into another error.
 */
function shown(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  return value === null ? "null" : `a value of type ${typeof value}`;
}

/**
 * This app's directory, as the disk spells it: what Tailwind walks on its
 * own, which no entry may name again.
 */
export const EDITION_WEB_APP_DIRECTORY = realpathSync.native(
  fileURLToPath(new URL(".", import.meta.url)),
);

/**
 * Whether `directory` is `ancestor` or lies under it; both as the disk spells
 * them. A root already ends in the separator, and gets no second one.
 */
function isUnder(directory: string, ancestor: string): boolean {
  const prefix = ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`;
  return directory === ancestor || directory.startsWith(prefix);
}

/**
 * One entry of the bundle: the absolute path of a directory that exists,
 * outside this app. Answered in its normalized spelling, and in the spelling
 * the disk holds — the one that tells two entries for one directory apart.
 */
function checkedEntry(
  item: unknown,
  index: number,
): { readonly path: string; readonly real: string } {
  if (typeof item !== "string" || item === "") {
    refuse(
      `carries an entry that is not a path (item ${index}: ${shown(item)}) — each entry is the ` +
        "absolute path of a directory.",
    );
  }
  if (!isAbsolute(item)) {
    refuse(
      `carries an entry that is not absolute (item ${index}: ${JSON.stringify(item)}) — a ` +
        "relative path would be read from wherever the build was started, and the module may live anywhere.",
    );
  }
  if (!isDirectory(item)) {
    refuse(
      `carries an entry that is not a directory that exists (item ${index}: ` +
        `${JSON.stringify(item)}) — Tailwind reads the files under a directory on the machine that builds.`,
    );
  }
  const real = realpathSync.native(item);
  if (isUnder(real, EDITION_WEB_APP_DIRECTORY)) {
    refuse(
      `carries a directory of this app (item ${index}: ${JSON.stringify(item)}) — Tailwind's walk ` +
        `already has ${EDITION_WEB_APP_DIRECTORY}, and the entry would state a source the module ` +
        "does not add.",
    );
  }
  if (isUnder(EDITION_WEB_APP_DIRECTORY, real)) {
    refuse(
      `carries a directory that contains this app (item ${index}: ${JSON.stringify(item)}) — ` +
        `Tailwind would read everything under it, ${EDITION_WEB_APP_DIRECTORY} included, and the ` +
        "entry would state a source the module does not add. Name the module's own directory.",
    );
  }
  return { path: resolve(item), real };
}

/**
 * The directories the module named by `MW_EE_WEB_MODULE` adds to the walk,
 * in the order it lists them, each once. Unset or empty: no import is
 * attempted and the answer is no directories. Set: the value is imported
 * verbatim (an absolute path, a `file://` URL or a bare specifier), and what
 * comes back is a checked copy of each entry — the whole bundle is checked
 * before any of it is returned. A module without a `styleSources` array is
 * refused, not read as "nothing to add": a misspelt export would otherwise
 * build an app whose pages lack their classes. A module that adds none
 * exports an empty array.
 */
export async function readEditionWebStyleSources(
  env: EditionWebStylesEnv,
  { importModule = defaultImportModule }: ReadEditionWebStyleSourcesOptions = {},
): Promise<readonly string[]> {
  const specifier = env.MW_EE_WEB_MODULE;
  if (specifier === undefined || specifier === "") return [];
  let moduleNamespace: unknown;
  try {
    moduleNamespace = await importModule(specifier);
  } catch (error) {
    throw new Error(
      `${MODULE_ENV} is set but its module could not be imported (specifier: "${specifier}"). ` +
        `Fix the specifier, or unset ${MODULE_ENV} to build without the module's style sources — ` +
        "a named module is never silently skipped.",
      { cause: error },
    );
  }
  const styleSources = (moduleNamespace as { styleSources?: unknown } | null | undefined)
    ?.styleSources;
  if (!Array.isArray(styleSources)) {
    refuse(
      "is not an array — the module exports `styleSources`, an array of the absolute paths of " +
        "the directories Tailwind reads.",
    );
  }
  const seen = new Set<string>();
  const directories: string[] = [];
  // `Array.from` visits a hole as `undefined`, so a sparse array is refused at the hole.
  for (const { path, real } of Array.from(styleSources, checkedEntry)) {
    if (seen.has(real)) continue;
    seen.add(real);
    directories.push(path);
  }
  return directories;
}

/**
 * The stylesheet Tailwind reads the walk from: the one with `@import
 * "tailwindcss"`, as the disk spells it — Vite hands the plugin a module's
 * real path, so a checkout reached through a symbolic link still matches.
 */
export const EDITION_WEB_APP_CSS_FILE = realpathSync
  .native(fileURLToPath(new URL("./app/app.css", import.meta.url)))
  .replaceAll("\\", "/");

/** What a build with these directories appends to `app/app.css`: one `@source` line per directory. */
export function editionWebStyleSourcesCss(directories: readonly string[]): string {
  // JSON's string is a CSS string: `"` around it, `\` and `"` escaped the same way.
  return directories.map((directory) => `@source ${JSON.stringify(directory)};\n`).join("");
}

/** The plugin's name, for the tests that look for it in a configuration. */
export const EDITION_WEB_STYLES_PLUGIN = "matchwire:edition-web-styles";

/**
 * The Vite plugin that adds the bundle's directories to the Tailwind walk: it
 * appends an `@source` line per directory to `app/app.css`, as Tailwind reads
 * it, and touches no other file. It runs before Tailwind's own plugins — it
 * is `pre`, and the configuration lists it ahead of them — so the directive
 * is in the stylesheet by the time Tailwind compiles it, in the dev server
 * and in the build alike. It matches the file a module resolved to, not how
 * an import spelt it. `directories` is a list `readEditionWebStyleSources`
 * returned: the plugin checks nothing.
 */
export function editionWebStylesPlugin(directories: readonly string[]): Plugin {
  const appended = editionWebStyleSourcesCss(directories);
  /** The file a module id names: the id without its query, with `/` between its parts. */
  const fileOf = (id: string): string => id.replace(/[?#].*$/, "").replaceAll("\\", "/");
  return {
    name: EDITION_WEB_STYLES_PLUGIN,
    enforce: "pre",
    transform(code, id) {
      if (fileOf(id) !== EDITION_WEB_APP_CSS_FILE) return null;
      return { code: `${code}\n${appended}`, map: null };
    },
  };
}
