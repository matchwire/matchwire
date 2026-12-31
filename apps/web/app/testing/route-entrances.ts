import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { RouteConfigEntry } from "@react-router/dev/routes";
import ts from "typescript";

/**
 * Two readers over the web app as it is written, for the tests that hold its
 * entrances as a set: the route table (what is registered) and a module's
 * value imports (what a route module can reach). Each reports, by name,
 * every shape it cannot map — a caller turns a report into a red test, never
 * into silence. The imports are read with the TypeScript parser.
 */

// --- the route table --------------------------------------------------------

export interface RouteItem {
  /** The id the framework knows the entry by: the given one, or the module path without its extension. */
  id: string;
  /** The module, relative to the app directory. */
  file: string;
  /** The whole path pattern from the root; absent on a pathless layout. */
  path?: string;
  /** The enclosing entries' ids, outermost first. */
  ancestors: string[];
  /** The `:name` segments of the whole path. */
  params: string[];
}

/** Every entry of a route table, layouts included, by id. Refuses an entry with no module and a repeated id. */
export function readRouteTable(entries: readonly RouteConfigEntry[]): RouteItem[] {
  const items: RouteItem[] = [];
  const seen = new Set<string>();
  const visit = (
    entry: RouteConfigEntry,
    parentPath: string | undefined,
    ancestors: string[],
  ): void => {
    if (typeof entry.file !== "string" || entry.file === "") {
      throw new Error(`a route entry names no module: ${JSON.stringify(entry)}`);
    }
    const id = entry.id ?? entry.file.replace(/\.[cm]?[jt]sx?$/, "");
    if (seen.has(id)) throw new Error(`two route entries share the id ${id}`);
    seen.add(id);
    const own = entry.index === true ? "" : entry.path;
    const path =
      own === undefined
        ? parentPath
        : [parentPath, own].filter((part) => part !== undefined && part !== "").join("/");
    const item: RouteItem = {
      id,
      file: entry.file,
      ancestors,
      params: [...(path ?? "").matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => match[1] ?? ""),
    };
    // A pathless layout answers no URL of its own.
    if (own !== undefined) item.path = path ?? "";
    items.push(item);
    for (const child of entry.children ?? []) visit(child, path, [...ancestors, id]);
  };
  for (const entry of entries) visit(entry, undefined, []);
  return items;
}

// --- value imports ----------------------------------------------------------

export interface ModuleImports {
  /** The specifiers the module loads at run time: imports, re-exports, `import()` and `require()`. */
  specifiers: string[];
  /** Loads whose target is not a string the reader can see. */
  unreadable: string[];
}

/**
 * The modules one source loads at run time. An `import type` and an
 * `export type … from` load nothing; an import whose every binding is marked
 * `type` is still counted, because whether it survives is the compiler
 * option's word, not the syntax's.
 */
export function readValueImports(fileName: string, content: string): ModuleImports {
  const source = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
  const specifiers = new Set<string>();
  const unreadable: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.importClause?.isTypeOnly !== true) specifiers.add(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (!node.isTypeOnly) specifiers.add(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      !node.isTypeOnly
    ) {
      const target = node.moduleReference.expression;
      if (ts.isStringLiteralLike(target)) specifiers.add(target.text);
      else unreadable.push(node.getText(source));
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const [target] = node.arguments;
      if (target !== undefined && ts.isStringLiteralLike(target)) specifiers.add(target.text);
      else unreadable.push(node.getText(source));
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isMetaProperty(node.expression.expression) &&
      node.expression.name.text.startsWith("glob")
    ) {
      // A glob loads whatever matches when it is built: the reader follows none of it.
      unreadable.push(node.getText(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { specifiers: [...specifiers].sort(), unreadable };
}

export type ResolvedImport =
  /** A source of the web app. */
  | { kind: "source"; file: string }
  /** A file of the web app that is not TypeScript (a stylesheet, an image): it imports nothing. */
  | { kind: "asset" }
  /** A package, or a path that leaves the web app. */
  | { kind: "outside" }
  | { kind: "unresolved" };

const SOURCE_SUFFIXES = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];
const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

/** Where a specifier leads from a source of the web app (`webRoot` is the package directory). */
export function resolveWebImport(
  fromFile: string,
  specifier: string,
  webRoot: string,
): ResolvedImport {
  const bare = specifier.replace(/\?.*$/, "");
  let base: string;
  if (bare.startsWith("@/")) base = join(webRoot, "app", bare.slice(2));
  else if (bare.startsWith("./") || bare.startsWith("../") || bare === "." || bare === "..")
    base = resolve(dirname(fromFile), bare);
  else return { kind: "outside" };
  if (base !== webRoot && !base.startsWith(webRoot + sep)) return { kind: "outside" };
  for (const suffix of SOURCE_SUFFIXES) {
    const candidate = base + suffix;
    if (!isFile(candidate)) continue;
    return /\.[cm]?tsx?$/.test(candidate) ? { kind: "source", file: candidate } : { kind: "asset" };
  }
  return { kind: "unresolved" };
}

export interface ImportGraph {
  /** Each source reached, with the sources it loads. */
  edges: Map<string, string[]>;
  /** `file: specifier` for every load that led nowhere. */
  unresolved: string[];
  /** `file: text` for every load whose target the reader could not see. */
  unreadable: string[];
}

/** The value-import graph of everything the given sources reach inside the web app. */
export function readImportGraph(roots: readonly string[], webRoot: string): ImportGraph {
  const graph: ImportGraph = { edges: new Map(), unresolved: [], unreadable: [] };
  const queue = [...roots];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (graph.edges.has(file)) continue;
    const imports = readValueImports(file, readFileSync(file, "utf8"));
    const targets: string[] = [];
    for (const text of imports.unreadable) graph.unreadable.push(`${file}: ${text}`);
    for (const specifier of imports.specifiers) {
      const resolved = resolveWebImport(file, specifier, webRoot);
      if (resolved.kind === "unresolved") graph.unresolved.push(`${file}: ${specifier}`);
      if (resolved.kind === "source") targets.push(resolved.file);
    }
    graph.edges.set(file, targets);
    queue.push(...targets);
  }
  return graph;
}

export function reaches(graph: ImportGraph, from: string, target: string): boolean {
  const seen = new Set<string>();
  const queue = [from];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (file === target) return true;
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...(graph.edges.get(file) ?? []));
  }
  return false;
}
