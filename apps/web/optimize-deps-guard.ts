export type SourceFile = {
  /** app-relative POSIX path, e.g. "routes/home.tsx". */
  path: string;
  content: string;
};

export type RouteGraph = {
  /** Route-module paths the walk started from. */
  entries: string[];
  /** Every file reached, entries included. */
  visited: string[];
  /** Cleaned bare specifier → sorted unique importer paths. */
  bareImports: Map<string, string[]>;
  /** Runtime-imported internal specifiers that resolved to no file. */
  unresolved: { specifier: string; importer: string }[];
};

export type UnclassifiedSpecifier = {
  specifier: string;
  packageName: string;
  importers: string[];
};

export type StaleExcludeEntry = {
  entry: string;
  reason: "not-a-runtime-dependency" | "not-imported-in-route-graph";
};

const TEST_FILE_RE = /\.test\.tsx?$/;
const SOURCE_FILE_RE = /\.tsx?$/;
// Never optimizer candidates: styles and static assets resolve to files, not
// packages, and `import type` statements vanish at transform time
// (verbatimModuleSyntax keeps inline `{ type A, b }` imports as runtime
// edges, and those ARE counted).
const ASSET_RE = /\.(?:css|scss|svg|png|jpe?g|gif|webp|avif|ico|json|woff2?|ttf|txt|md)$/i;
const SCHEME_RE = /^[a-z][\w+.-]*:/i;
const WORKSPACE_PROTOCOL_PREFIX = "workspace:";

const IMPORT_FROM_RE = /(?:^|[\n;])\s*import\s+(type\s+)?[^'";]*?from\s*["']([^"']+)["']/g;
const SIDE_EFFECT_RE = /(?:^|[\n;])\s*import\s*["']([^"']+)["']/g;
const EXPORT_FROM_RE =
  /(?:^|[\n;])\s*export\s+(type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

/** Every specifier the module graph resolves at runtime, in source order. */
export function extractRuntimeSpecifiers(content: string): string[] {
  const specifiers: string[] = [];
  for (const match of content.matchAll(IMPORT_FROM_RE)) {
    if (!match[1] && match[2] !== undefined) specifiers.push(match[2]);
  }
  for (const match of content.matchAll(SIDE_EFFECT_RE)) {
    if (match[1] !== undefined) specifiers.push(match[1]);
  }
  for (const match of content.matchAll(EXPORT_FROM_RE)) {
    if (!match[1] && match[2] !== undefined) specifiers.push(match[2]);
  }
  for (const match of content.matchAll(DYNAMIC_IMPORT_RE)) {
    if (match[1] !== undefined) specifiers.push(match[1]);
  }
  return specifiers;
}

function stripQuery(specifier: string): string {
  return specifier.split("?")[0] ?? specifier;
}

function isNotBareSpecifier(clean: string) {
  return (
    clean.startsWith(".") ||
    clean.startsWith("/") ||
    clean.startsWith("@/") ||
    SCHEME_RE.test(clean)
  );
}

/** "@scope/name" or "name" for a bare specifier; null for anything else. */
export function packageNameOf(specifier: string): string | null {
  const clean = stripQuery(specifier);
  if (isNotBareSpecifier(clean)) return null;
  if (clean.startsWith("@")) {
    const [scope, name] = clean.split("/");
    return scope !== undefined && name !== undefined ? `${scope}/${name}` : null;
  }
  return clean.split("/")[0] ?? clean;
}

function posixDirname(path: string): string {
  const separator = path.lastIndexOf("/");
  return separator === -1 ? "" : path.slice(0, separator);
}

function normalizeSegments(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return segments.join("/");
}

function resolveInternal(
  specifier: string,
  importer: string,
  files: ReadonlyMap<string, string>,
): string | "asset" | null {
  const clean = stripQuery(specifier);
  const base = clean.startsWith("@/")
    ? normalizeSegments(clean.slice(2))
    : normalizeSegments(`${posixDirname(importer)}/${clean}`);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ]) {
    if (files.has(candidate)) return candidate;
  }
  return ASSET_RE.test(clean) ? "asset" : null;
}

function addManifestEntries(
  manifest: string | undefined,
  files: Map<string, string>,
  entries: Set<string>,
) {
  if (manifest) {
    for (const match of manifest.matchAll(/["']([^"']+\.(?:tsx?|jsx?))["']/g)) {
      if (match[1] === undefined) continue;
      const path = normalizeSegments(match[1]);
      if (files.has(path) && !TEST_FILE_RE.test(path)) entries.add(path);
    }
  }
}

function addRouteModuleEntries(files: Map<string, string>, entries: Set<string>) {
  for (const path of files.keys()) {
    if (!path.startsWith("routes/") && !path.startsWith("layouts/")) continue;
    if (SOURCE_FILE_RE.test(path) && !TEST_FILE_RE.test(path)) entries.add(path);
  }
}

function addBareImporter(bareImports: Map<string, Set<string>>, clean: string, path: string) {
  const importers = bareImports.get(clean) ?? new Set<string>();
  importers.add(path);
  bareImports.set(clean, importers);
}

/**
 * The dev CSS collection walks the route modules and everything they import
 * on the server, so the guard walks the same graph: root.tsx, every module
 * path routes.ts references, and every non-test module under routes/ and
 * layouts/, then transitively across relative and `@/` imports. Files only
 * other entrypoints reach (entry.server.tsx, entry.client.tsx) are outside
 * the walked graph and never contribute specifiers.
 */
export function collectRouteGraph(sources: SourceFile[]): RouteGraph {
  const files = new Map(sources.map((source) => [source.path, source.content]));
  const entries = new Set<string>();
  if (files.has("root.tsx")) entries.add("root.tsx");
  const manifest = files.get("routes.ts");
  addManifestEntries(manifest, files, entries);
  addRouteModuleEntries(files, entries);

  const visited = new Set<string>();
  const bareImports = new Map<string, Set<string>>();
  const unresolved: RouteGraph["unresolved"] = [];
  const queue = [...entries];
  while (queue.length > 0) {
    const path = queue.pop();
    if (path === undefined || visited.has(path)) continue;
    visited.add(path);
    const content = files.get(path);
    if (content === undefined) continue;
    for (const specifier of extractRuntimeSpecifiers(content)) {
      const clean = stripQuery(specifier);
      if (clean.startsWith(".") || clean.startsWith("@/")) {
        const resolved = resolveInternal(clean, path, files);
        if (resolved === null) unresolved.push({ specifier: clean, importer: path });
        else if (resolved !== "asset" && !visited.has(resolved) && !TEST_FILE_RE.test(resolved)) {
          queue.push(resolved);
        }
        continue;
      }
      if (SCHEME_RE.test(clean) || clean.startsWith("/")) continue;
      addBareImporter(bareImports, clean, path);
    }
  }

  return {
    entries: [...entries].sort(),
    visited: [...visited].sort(),
    bareImports: new Map(
      [...bareImports]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([specifier, importers]) => [specifier, [...importers].sort()]),
    ),
    unresolved,
  };
}

/**
 * The classification invariant: a bare specifier whose package is a
 * non-workspace runtime dependency must be listed verbatim in `include`
 * (the optimizer seeds include entries into its metadata as-is) or have its
 * package name in `exclude` (one root entry covers every subpath). Workspace
 * packages are linked and externalized — never optimizer candidates.
 */
export function findUnclassifiedSpecifiers(
  graph: RouteGraph,
  dependencies: Record<string, string>,
  include: string[],
  exclude: string[],
): UnclassifiedSpecifier[] {
  const includeSet = new Set(include);
  const excludeSet = new Set(exclude);
  const violations: UnclassifiedSpecifier[] = [];
  for (const [specifier, importers] of graph.bareImports) {
    const packageName = packageNameOf(specifier);
    if (packageName === null) continue;
    const version = dependencies[packageName];
    if (version === undefined || version.startsWith(WORKSPACE_PROTOCOL_PREFIX)) continue;
    if (includeSet.has(specifier) || excludeSet.has(packageName)) continue;
    violations.push({ specifier, packageName, importers });
  }
  return violations;
}

/** An exclude entry must stay a real, route-graph-imported dependency. */
export function findStaleExcludeEntries(
  graph: RouteGraph,
  dependencies: Record<string, string>,
  exclude: string[],
): StaleExcludeEntry[] {
  const importedPackages = new Set<string>();
  for (const specifier of graph.bareImports.keys()) {
    const packageName = packageNameOf(specifier);
    if (packageName !== null) importedPackages.add(packageName);
  }
  const stale: StaleExcludeEntry[] = [];
  for (const entry of exclude) {
    if (dependencies[entry] === undefined) {
      stale.push({ entry, reason: "not-a-runtime-dependency" });
    } else if (!importedPackages.has(entry)) {
      stale.push({ entry, reason: "not-imported-in-route-graph" });
    }
  }
  return stale;
}

/**
 * An include entry must name (a subpath of) a non-workspace runtime
 * dependency. Include entries are NOT required to appear in source — the
 * crawl discovers e.g. react/jsx-runtime and intl-messageformat on its own.
 */
export function findMisdeclaredIncludeEntries(
  dependencies: Record<string, string>,
  include: string[],
): string[] {
  return include.filter((entry) => {
    const packageName = packageNameOf(entry);
    if (packageName === null) return true;
    const version = dependencies[packageName];
    return version === undefined || version.startsWith(WORKSPACE_PROTOCOL_PREFIX);
  });
}
