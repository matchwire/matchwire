import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { WebRouteContribution } from "@matchwire/edition";
import type { RouteConfigEntry } from "@react-router/dev/routes";

/**
 * The routes an EE module adds to this app, joined to the core route table
 * when the app is built (docs/decisions/0037).
 *
 * `MW_EE_WEB_MODULE` names a JavaScript module that exports `routes`, an array
 * of `WebRouteContribution`. It is read while the build's configuration is
 * evaluated — by `app/routes.ts` — because the route table and the client
 * JavaScript are fixed by the build: a route added when the server starts
 * could be rendered and never hydrated. Unset, nothing is imported and the
 * table is the core table itself.
 *
 * A bundle with anything wrong in it is refused whole: the error stops the
 * build, the dev server and the type generation alike, and none of its routes
 * is joined.
 */

const MODULE_ENV = "MW_EE_WEB_MODULE";

/** Env surface the read takes — `process.env` in the build, a literal in tests. */
export interface EditionWebRoutesEnv {
  MW_EE_WEB_MODULE?: string;
}

export interface ReadEditionWebRoutesOptions {
  /**
   * Import seam, defaulting to a real dynamic `import()`. Tests inject a spy
   * to pin that a build without the variable performs no import at all.
   */
  importModule?: (specifier: string) => Promise<unknown>;
}

function defaultImportModule(specifier: string): Promise<unknown> {
  return import(/* @vite-ignore */ specifier);
}

function refuse(detail: string): never {
  throw new Error(
    `${MODULE_ENV} names a module whose \`routes\` ${detail} The bundle is refused whole: fix ` +
      "the module's `routes`.",
  );
}

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SHELLS: ReadonlySet<unknown> = new Set(["candidate", "staff"]);

/** The id React Router gives the root route; no entry of the table may take it. */
const ROOT_ROUTE_ID = "root";

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The form of a bundle path: one or more segments joined by `/`, where
 * a segment is fixed (lower-case letters, digits, `.`, `_` and `-`), a
 * parameter (`:` and a name of letters and digits that starts with a letter)
 * or, in the last place only, the splat `*`. No leading or trailing slash, no
 * optional segment. Whether two paths can match one URL is decided segment by
 * segment (`sharedPathname`); every core path is held to
 * `CORE_WEB_PATH_FORM` — this form and one more kind of segment — by a test,
 * so the comparison reads both sides.
 */
export const EDITION_WEB_PATH_FORM =
  /^(?:(?:[a-z0-9._-]+|:[A-Za-z][A-Za-z0-9]*)\/)*(?:[a-z0-9._-]+|:[A-Za-z][A-Za-z0-9]*|\*)$/;

/**
 * The form of a core path: `EDITION_WEB_PATH_FORM`, and a parameter may carry
 * a fixed suffix that starts with `.` (`:indexNowKey.txt`) — React Router
 * reads the name up to the `.` and matches any one segment that ends with the
 * suffix and holds at least one character in front of it. A bundle path takes
 * no such segment.
 */
export const CORE_WEB_PATH_FORM =
  /^(?:(?:[a-z0-9._-]+|:[A-Za-z][A-Za-z0-9]*(?:\.[a-z0-9_-]+)*)\/)*(?:[a-z0-9._-]+|:[A-Za-z][A-Za-z0-9]*(?:\.[a-z0-9_-]+)*|\*)$/;

const SPLAT = "*";

function isParameter(segment: string): boolean {
  return segment.startsWith(":");
}

function segmentsOf(path: string): string[] {
  return path === "" ? [] : path.split("/");
}

/** The fixed suffix of a parameter segment — empty for a bare parameter — or `undefined` for a fixed segment. */
function parameterSuffix(segment: string): string | undefined {
  if (!isParameter(segment)) return undefined;
  const dot = segment.indexOf(".");
  return dot === -1 ? "" : segment.slice(dot);
}

/** A segment a parameter with this suffix matches. */
function sampleOf(suffix: string): string {
  return `x${suffix}`;
}

/**
 * A segment both segments match, or `undefined` when none does. Neither is
 * the splat. Two fixed segments share only themselves; a parameter takes a
 * fixed segment that ends with its suffix behind at least one character; two
 * parameters share a segment exactly when one's suffix ends the other's.
 */
function sharedSegment(one: string, other: string): string | undefined {
  const [a, b] = [parameterSuffix(one), parameterSuffix(other)];
  if (a === undefined && b === undefined) return one === other ? one : undefined;
  if (a !== undefined && b !== undefined) {
    const [longer, shorter] = a.length >= b.length ? [a, b] : [b, a];
    return longer.endsWith(shorter) ? sampleOf(longer) : undefined;
  }
  const [fixed, suffix] = a === undefined ? [one, b ?? ""] : [other, a];
  return fixed.length > suffix.length && fixed.endsWith(suffix) ? fixed : undefined;
}

/**
 * A pathname both paths match, or `undefined` when no URL reaches both. The
 * two are paths in `CORE_WEB_PATH_FORM` (or the empty path of the index
 * route). React Router matches a fixed segment literally, a parameter against
 * any one non-empty segment — one that ends with its suffix, when it has one
 * — and a splat against whatever is left, nothing included — so the two share
 * a URL exactly when they agree place by place (`sharedSegment`) until both
 * end or either reaches its splat. Exported for the test that holds this
 * against React Router's own `matchPath`.
 */
export function sharedPathname(one: string, other: string): string | undefined {
  const [a, b] = [segmentsOf(one), segmentsOf(other)];
  const shared: string[] = [];
  for (let place = 0; ; place += 1) {
    const [p, q] = [a[place], b[place]];
    if (p === SPLAT || q === SPLAT) {
      const rest = (p === SPLAT ? b : a).slice(place).filter((segment) => segment !== SPLAT);
      const filled = rest.map((segment) => {
        const suffix = parameterSuffix(segment);
        return suffix === undefined ? segment : sampleOf(suffix);
      });
      return `/${[...shared, ...filled].join("/")}`;
    }
    if (p === undefined || q === undefined) {
      return p === q ? `/${shared.join("/")}` : undefined;
    }
    const segment = sharedSegment(p, q);
    if (segment === undefined) return undefined;
    shared.push(segment);
  }
}

/** One entry of the bundle: each field read once, checked, and copied into a plain object. */
function checkedEntry(item: unknown, index: number): WebRouteContribution {
  if (!isFields(item)) {
    refuse(`carries a malformed entry (item ${index}) — each entry is a route object.`);
  }
  const { id, path, file, shell, formContentTypeGate } = item;
  for (const [field, value] of [
    ["id", id],
    ["path", path],
    ["file", file],
  ] as const) {
    if (typeof value !== "string" || value === "") {
      refuse(
        `carries a route without \`${field}\` (item ${index}) — \`id\`, \`path\` and \`file\` ` +
          "are non-empty strings, and none of them has a default.",
      );
    }
  }
  if (shell !== undefined && !SHELLS.has(shell)) {
    refuse(
      `carries a route with a malformed \`shell\` (item ${index}) — \`shell\`, when declared, ` +
        'is "candidate" or "staff".',
    );
  }
  // Anything but the one word is refused rather than read as "held to the
  // rule": a misspelt declaration would otherwise ship a route that answers
  // 415 to its own clients.
  if (formContentTypeGate !== undefined && formContentTypeGate !== "exempt") {
    refuse(
      `carries a route with a malformed \`formContentTypeGate\` (item ${index}) — ` +
        '`formContentTypeGate`, when declared, is "exempt".',
    );
  }
  const entry: WebRouteContribution = {
    id: id as string,
    path: path as string,
    file: file as string,
    ...(shell === undefined ? {} : { shell: shell as "candidate" | "staff" }),
    ...(formContentTypeGate === undefined ? {} : { formContentTypeGate }),
  };
  if (!EDITION_WEB_PATH_FORM.test(entry.path)) {
    refuse(
      `carries a route with a malformed path (item ${index}, "${entry.id}": "${entry.path}") — ` +
        '`path` is segments joined by "/", with no leading or trailing slash: a segment is ' +
        'lower-case letters, digits, ".", "_" and "-", or ":" and a parameter name, and the ' +
        'last one may be "*".',
    );
  }
  // Relative to what is not something an entry can say: the module may live
  // anywhere, and the table would resolve a relative file against the app
  // directory.
  if (!isAbsolute(entry.file) || !isFile(entry.file)) {
    refuse(
      `carries a route whose \`file\` is not the absolute path of a file (item ${index}, ` +
        `"${entry.id}": "${entry.file}") — \`file\` names the route module on the machine that builds.`,
    );
  }
  return entry;
}

/**
 * An id names one route: not the root's, and not another entry's. Nor a name
 * every object answers to (`__proto__`, `hasOwnProperty`, …): React Router
 * keeps the table in a plain object keyed by id, where such a key drops the
 * route or breaks the build without naming it.
 */
function assertOwnIds(entries: readonly WebRouteContribution[]): void {
  const taken = new Set<string>([ROOT_ROUTE_ID]);
  entries.forEach(({ id }, index) => {
    if (taken.has(id) || id in Object.prototype) {
      refuse(
        `carries a route whose id is already taken (item ${index}, "${id}") — an id names ` +
          `exactly one route, "${ROOT_ROUTE_ID}" is the root route's, and a name every object ` +
          "has is no route's.",
      );
    }
    taken.add(id);
  });
}

/**
 * Two entries whose paths differ only in what they call their parameters are
 * one pattern registered twice, and the second could never be matched. Two
 * that merely overlap — a fixed segment beside a parameter — are siblings the
 * router ranks, as it does inside the core table.
 */
function assertOwnPatterns(entries: readonly WebRouteContribution[]): void {
  const taken = new Map<string, string>();
  entries.forEach(({ id, path }, index) => {
    const pattern = segmentsOf(path)
      .map((segment) => (isParameter(segment) ? ":" : segment))
      .join("/");
    const first = taken.get(pattern);
    if (first !== undefined) {
      refuse(
        `carries the same path twice (item ${index}, "${id}": "${path}", already taken by ` +
          `"${first}") — a path belongs to exactly one route, whatever its parameters are called.`,
      );
    }
    taken.set(pattern, path);
  });
}

/**
 * The routes the module named by `MW_EE_WEB_MODULE` adds, in the order it
 * lists them. Unset or empty: no import is attempted and the answer is no
 * routes. Set: the value is imported verbatim (an absolute path, a `file://`
 * URL or a bare specifier), and what comes back is a checked copy of each
 * entry — the whole bundle is checked before any of it is returned.
 */
export async function readEditionWebRoutes(
  env: EditionWebRoutesEnv,
  { importModule = defaultImportModule }: ReadEditionWebRoutesOptions = {},
): Promise<readonly WebRouteContribution[]> {
  const specifier = env.MW_EE_WEB_MODULE;
  if (specifier === undefined || specifier === "") return [];
  let moduleNamespace: unknown;
  try {
    moduleNamespace = await importModule(specifier);
  } catch (error) {
    throw new Error(
      `${MODULE_ENV} is set but its module could not be imported (specifier: "${specifier}"). ` +
        `Fix the specifier, or unset ${MODULE_ENV} to build without the module's routes — a ` +
        "named module is never silently skipped.",
      { cause: error },
    );
  }
  const routes = (moduleNamespace as { routes?: unknown } | null | undefined)?.routes;
  if (!Array.isArray(routes)) {
    refuse("is not an array — the module exports `routes`, an array of route entries.");
  }
  // `Array.from` visits a hole as `undefined`, so a sparse array is refused at the hole.
  const entries = Array.from(routes, checkedEntry);
  assertOwnIds(entries);
  assertOwnPatterns(entries);
  return entries;
}

/** Where each shell's pages sit in the core table: the layout route that wraps them. */
const SHELL_LAYOUT_FILES = {
  candidate: "layouts/candidate-shell.tsx",
  staff: "layouts/staff-shell.tsx",
} as const;

/** The path of the core table's last entry: the catch-all every unknown URL falls to. */
const CATCH_ALL_PATH = "*";

function tableEntry({ id, path, file }: WebRouteContribution): RouteConfigEntry {
  return { id, path, file };
}

/**
 * Every id the core table uses, nested routes included. An entry that states
 * none gets its file without the extension — the rule React Router applies
 * when it builds the manifest.
 */
function coreRouteIds(entries: readonly RouteConfigEntry[], ids = new Set<string>()): Set<string> {
  for (const entry of entries) {
    ids.add(entry.id ?? entry.file.replace(/\.[a-z0-9]+$/i, ""));
    if (entry.children !== undefined) coreRouteIds(entry.children, ids);
  }
  return ids;
}

/**
 * The full path of every core route that has one, nested routes included: the
 * index route's is the empty path, and a layout has none of its own.
 * Exported for the tests that hold the core table to the path form.
 */
export function coreRoutePaths(entries: readonly RouteConfigEntry[], prefix = ""): string[] {
  return entries.flatMap((entry) => {
    const path =
      entry.path === undefined ? prefix : prefix === "" ? entry.path : `${prefix}/${entry.path}`;
    const own = entry.path !== undefined || entry.index === true ? [path] : [];
    return [...own, ...coreRoutePaths(entry.children ?? [], path)];
  });
}

/**
 * The first segments a shell's pages start with in the core table. The staff
 * set is the table sign-in uses to decide which destinations it may return a
 * staff member to, and the candidate set is that table's shell part, so a
 * page under any other segment would lose its place across a sign-in — and
 * under the other shell's segment, the two shells' tables would overlap.
 * Exported for the test that holds the sets against that table.
 */
export function shellSegments(
  coreRoutes: readonly RouteConfigEntry[],
  shell: "candidate" | "staff",
): Set<string> {
  const layout = coreRoutes.find((entry) => entry.file === SHELL_LAYOUT_FILES[shell]);
  return new Set((layout?.children ?? []).flatMap(({ path }) => path?.split("/")[0] ?? []));
}

/**
 * A path has one owner. A bundle route may take only URLs that no core route
 * answers — the ones the community build sends to its catch-all. Sharing even
 * one URL with a core route is refused, not ranked: under a core splat or in
 * a core parameter's place, a fixed bundle path would outrank the core route
 * and take part of its surface (a path under the authentication handlers, a
 * public job page). The same rule keeps a bundle route out of the publicly
 * indexed paths, all of which core routes answer.
 */
function assertOwnPaths(
  coreRoutes: readonly RouteConfigEntry[],
  contributions: readonly WebRouteContribution[],
): void {
  // The catch-all is the last entry of the table; every other path is owned.
  const owned = coreRoutePaths(coreRoutes.slice(0, -1));
  contributions.forEach(({ id, path, shell }, index) => {
    const named = `item ${index}, "${id}": "${path}"`;
    const taken = owned.find((corePath) => sharedPathname(path, corePath) !== undefined);
    if (taken !== undefined) {
      refuse(
        `carries a route on a path a core route answers (${named} meets the core route ` +
          `"${taken}" at "${sharedPathname(path, taken)}") — a bundle route takes only URLs ` +
          "that no core route matches.",
      );
    }
    if (shell !== undefined && !shellSegments(coreRoutes, shell).has(segmentsOf(path)[0] ?? "")) {
      refuse(
        `carries a ${shell}-shell route outside that shell's paths (${named}) — a page in the ` +
          `${shell} shell starts with one of: ${[...shellSegments(coreRoutes, shell)].join(", ")}.`,
      );
    }
  });
}

/**
 * The route table the build uses: the core table with the bundle's routes
 * joined to it. No routes: the core table itself, the same array. Otherwise a
 * new array, and neither `coreRoutes` nor any entry in it is written.
 *
 * A route without `shell` goes in front of the core's last entry, the
 * catch-all, so it is matched before every unknown URL falls through. A route
 * with `shell` becomes the last child of that shell's layout route. Both keep
 * the bundle's order.
 *
 * An entry whose id a core route already has is refused, and the whole bundle
 * with it: two routes under one id would leave the manifest with one of them.
 */
export function composeEditionRoutes(
  coreRoutes: RouteConfigEntry[],
  contributions: readonly WebRouteContribution[],
): RouteConfigEntry[] {
  if (contributions.length === 0) return coreRoutes;
  const catchAll = coreRoutes.at(-1);
  if (catchAll?.path !== CATCH_ALL_PATH) {
    throw new Error(
      `The core route table no longer ends with its catch-all ("${CATCH_ALL_PATH}"), so there ` +
        `is no place to join the routes ${MODULE_ENV} adds in front of it.`,
    );
  }
  const coreIds = coreRouteIds(coreRoutes);
  contributions.forEach(({ id }, index) => {
    if (coreIds.has(id)) {
      refuse(
        `carries a route whose id a core route already has (item ${index}, "${id}") — an id ` +
          "names exactly one route in the whole table.",
      );
    }
  });
  const inShell = (shell: "candidate" | "staff"): RouteConfigEntry[] =>
    contributions.filter((entry) => entry.shell === shell).map(tableEntry);
  const additions = new Map<string, RouteConfigEntry[]>();
  for (const shell of ["candidate", "staff"] as const) {
    const pages = inShell(shell);
    if (pages.length === 0) continue;
    const layoutFile = SHELL_LAYOUT_FILES[shell];
    if (!coreRoutes.some((entry) => entry.file === layoutFile)) {
      throw new Error(
        `The core route table has no "${layoutFile}" layout, so there is no place to join the ` +
          `${shell}-shell routes ${MODULE_ENV} adds.`,
      );
    }
    additions.set(layoutFile, pages);
  }
  assertOwnPaths(coreRoutes, contributions);
  const outsideShells = contributions.filter((entry) => entry.shell === undefined).map(tableEntry);
  const core = coreRoutes.slice(0, -1).map((entry) => {
    const pages = additions.get(entry.file);
    return pages === undefined
      ? entry
      : { ...entry, children: [...(entry.children ?? []), ...pages] };
  });
  return [...core, ...outsideShells, catchAll];
}

/** The key the build's fact travels under, and the reader's name for it (app/edition-web-build.server.ts). */
export const EDITION_WEB_BUILD_KEY = "import.meta.env.MW_EDITION_WEB_BUILD";

/**
 * What a build made with `MW_EE_WEB_MODULE` set states about itself, as a
 * Vite `define` entry the server code reads back: the id and the path of
 * each route it joined, in the bundle's order, and `formContentTypeGate` on a
 * route that declared it. The variable belongs to the build and is gone when
 * the server starts, so what the running server needs to know — that this
 * build expects the EE module, and which routes read their own request body —
 * has to be written into the build. Unset: no entry at all, and the build's
 * `define` is what it was.
 *
 * The ids and paths are in the client's route manifest already; the fact
 * itself is read by server code only.
 */
export function editionWebBuildDefine(
  env: EditionWebRoutesEnv,
  contributions: readonly WebRouteContribution[],
): Record<string, string> {
  if (env.MW_EE_WEB_MODULE === undefined || env.MW_EE_WEB_MODULE === "") return {};
  const fact = {
    routes: contributions.map(({ id, path, formContentTypeGate }) => ({
      id,
      path,
      ...(formContentTypeGate === undefined ? {} : { formContentTypeGate }),
    })),
  };
  // `define` substitutes source text: the value is a string literal holding the JSON.
  return { [EDITION_WEB_BUILD_KEY]: JSON.stringify(JSON.stringify(fact)) };
}
