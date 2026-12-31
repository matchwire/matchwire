import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Importing the entire MCP package would load the retrieval dependencies before any CLI command
// could start.

const SRC = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(SRC, "..", "..", "..");
const EVALS_ROOT = join(REPO_ROOT, "packages", "evals");
const EVALS_PREFIX = "@matchwire/evals/";

/**
 * The CLIs that a unit test or the CI daily lane starts, the worker that
 * `quality-actor-cli` starts as a second tsx process of its own, and
 * `quality-diagnosis-cli`, which `pnpm quality:diagnose` starts.
 */
const ENTRIES = [
  "quality-write-cli",
  "quality-record-cli",
  "quality-actor-cli",
  "quality-actor-worker",
  "quality-diagnosis-producer",
  "quality-daily-cli",
  "quality-diagnosis-cli",
  "quality-diagnosis-select",
  "quality-write-handoff",
] as const;
type Entry = (typeof ENTRIES)[number];

/** The `@matchwire/evals` exports map: `./<name>` → `./src/<name>.ts`. */
const evalsExports = (
  JSON.parse(readFileSync(join(EVALS_ROOT, "package.json"), "utf8")) as {
    exports: Record<string, string>;
  }
).exports;

/** The extensions tsx loads as script and this walk parses; a `.json` is a module with no edges. */
const SCRIPT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;

/** An `import("…")` whose specifier is a string or template literal without substitutions. */
function literalImportCall(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
  const [argument] = node.arguments;
  return argument !== undefined && ts.isStringLiteralLike(argument) ? argument.text : undefined;
}

/**
 * The module specifiers a file loads at import time: its non-type-only import
 * and re-export declarations, and every literal `import()` evaluated at module
 * scope. A function body is the one place the deferral lives, so the walk
 * stops at function-like nodes (functions, arrows, methods, constructors,
 * accessors), reading only their computed names, and enters everything else —
 * a class's static blocks, field initializers, computed keys and heritage
 * clause included. An instance field
 * initializer runs at construction, not at import, so an `import()` there
 * over-counts as a false red rather than a false green. A specifier built at
 * run time is invisible to a declaration walk, and stated as residue.
 */
function specifiersOf(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  const out: string[] = [];
  const moduleScope = (node: ts.Node) => {
    if (ts.isFunctionLike(node)) {
      // The body is the deferral; a computed name is evaluated with the declaration.
      if (node.name !== undefined && ts.isComputedPropertyName(node.name)) moduleScope(node.name);
      return;
    }
    const called = literalImportCall(node);
    if (called !== undefined) out.push(called);
    ts.forEachChild(node, moduleScope);
  };
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (statement.importClause?.isTypeOnly) continue;
      if (ts.isStringLiteral(statement.moduleSpecifier)) out.push(statement.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
      if (statement.isTypeOnly) continue;
      if (ts.isStringLiteral(statement.moduleSpecifier)) out.push(statement.moduleSpecifier.text);
    } else moduleScope(statement);
  }
  return out;
}

/**
 * A relative specifier to its file, the way tsx resolves it. Unresolvable is
 * red, never a leaf, and so is a file of a kind the walk cannot read.
 */
function resolveRelative(from: string, specifier: string): string {
  const base = resolve(dirname(from), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    base.replace(/\.js$/, ".ts"),
  ];
  const hit = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  if (hit === undefined) throw new Error(`${from}: cannot resolve "${specifier}"`);
  if (!SCRIPT.test(hit) && !hit.endsWith(".json"))
    throw new Error(`${from}: "${specifier}" resolves to ${hit}, which this walk cannot read`);
  return hit;
}

/** An `@matchwire/evals/<name>` specifier to the `.ts` source its exports entry names. */
function resolveEvals(specifier: string): string {
  const target = evalsExports[`./${specifier.slice(EVALS_PREFIX.length)}`];
  if (target === undefined) throw new Error(`${specifier}: not a key of packages/evals exports`);
  return join(EVALS_ROOT, target);
}

/** The sorted leaf set and the file count of one entry's static graph. */
function walk(entry: Entry): { leaves: string[]; files: number } {
  const seen = new Set<string>();
  const leaves = new Set<string>();
  const pending = [join(SRC, "testing", `${entry}.ts`)];
  while (pending.length > 0) {
    const file = pending.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    if (!SCRIPT.test(file)) continue;
    for (const specifier of specifiersOf(file)) {
      if (specifier.startsWith(".")) pending.push(resolveRelative(file, specifier));
      else if (specifier.startsWith(EVALS_PREFIX)) pending.push(resolveEvals(specifier));
      else leaves.add(specifier);
    }
  }
  return { leaves: [...leaves].sort(), files: seen.size };
}

/**
 * Each entry's leaf set, pinned by identity. The entries that reach the
 * GitHub writer scope follow the native issue identity as a file of
 * `@matchwire/evals` (`quality-github-identity.ts`), and the collection
 * transport classifies quota in its own file: no entry carries a leaf of
 * `@matchwire/harness`, root or subpath, because a product workspace package
 * never depends on the harness (ADR-0250; a relative hop into
 * `packages/harness/src/` would be followed as a file, and `tsc` refuses it
 * outside backend's `rootDir`). `quality-actor-cli` keeps the
 * MCP SDK server, express and the db harness it stands up in-process, and its
 * worker the db and edition packages the world runs on; no entry carries the
 * root of `@matchwire/mcp` or `typescript`.
 */
const LEAVES: Record<Entry, string[]> = {
  "quality-write-cli": [
    "@matchwire/mcp/tool-error-envelope",
    "@matchwire/schema",
    "node:assert/strict",
    "node:child_process",
    "node:crypto",
    "node:fs",
    "node:module",
    "node:os",
    "node:path",
    "node:timers/promises",
    "node:url",
    "node:util",
    "zod",
  ],
  "quality-diagnosis-producer": [
    "@matchwire/mcp/tool-error-envelope",
    "@matchwire/schema",
    "node:assert/strict",
    "node:child_process",
    "node:crypto",
    "node:fs",
    "node:module",
    "node:os",
    "node:path",
    "node:url",
    "node:util",
    "zod",
  ],
  "quality-record-cli": [
    "@matchwire/mcp/tool-error-envelope",
    "@matchwire/schema",
    "node:assert/strict",
    "node:child_process",
    "node:crypto",
    "node:fs",
    "node:fs/promises",
    "node:module",
    "node:os",
    "node:path",
    "node:url",
    "node:util",
    "zod",
  ],
  "quality-actor-cli": [
    "@matchwire/db/testing",
    "@matchwire/mcp/tool-error-envelope",
    "@matchwire/schema",
    "@modelcontextprotocol/client/validators/ajv",
    "@modelcontextprotocol/node",
    "@modelcontextprotocol/server",
    "express",
    "node:assert/strict",
    "node:child_process",
    "node:crypto",
    "node:fs",
    "node:module",
    "node:os",
    "node:path",
    "node:url",
    "node:util",
    "zod",
  ],
  "quality-actor-worker": [
    "@matchwire/db",
    "@matchwire/db/testing",
    "@matchwire/edition",
    "@matchwire/mcp/tool-error-envelope",
    "@matchwire/schema",
    "@modelcontextprotocol/client",
    "@modelcontextprotocol/client/validators/ajv",
    "@modelcontextprotocol/node",
    "@modelcontextprotocol/server",
    "express",
    "node:assert/strict",
    "node:async_hooks",
    "node:child_process",
    "node:crypto",
    "node:fs",
    "node:http",
    "node:net",
    "node:path",
    "node:readline",
    "node:url",
    "node:util",
    "zod",
  ],
  "quality-daily-cli": [
    "@matchwire/mcp/tool-error-envelope",
    "@matchwire/schema",
    "node:assert/strict",
    "node:child_process",
    "node:crypto",
    "node:fs",
    "node:os",
    "node:path",
    "node:util",
    "zod",
  ],
  "quality-diagnosis-cli": [
    "@matchwire/mcp/tool-error-envelope",
    "@matchwire/schema",
    "node:assert/strict",
    "node:child_process",
    "node:crypto",
    "node:fs",
    "node:module",
    "node:os",
    "node:path",
    "node:url",
    "node:util",
    "zod",
  ],
  "quality-diagnosis-select": [
    "@matchwire/mcp/tool-error-envelope",
    "@matchwire/schema",
    "node:assert/strict",
    "node:child_process",
    "node:crypto",
    "node:fs",
    "node:module",
    "node:os",
    "node:path",
    "node:url",
    "node:util",
    "node:worker_threads",
    "zod",
  ],
  "quality-write-handoff": [
    "@matchwire/mcp/tool-error-envelope",
    "@matchwire/schema",
    "node:assert/strict",
    "node:child_process",
    "node:crypto",
    "node:fs",
    "node:module",
    "node:os",
    "node:path",
    "node:url",
    "node:util",
    "node:worker_threads",
    "zod",
  ],
};

/** The two packages the rule took out of every start; named once more beside the identity pins. */
const NEVER_IN_A_START = ["@matchwire/mcp", "typescript"];
/** The package no start may reach at all, root or subpath: the development harness (ADR-0250). */
const NEVER_IN_A_START_AT_ALL = ["@matchwire/harness"];

const graphs = Object.fromEntries(ENTRIES.map((entry) => [entry, walk(entry)])) as Record<
  Entry,
  ReturnType<typeof walk>
>;

describe("the quality CLIs' static import graphs", () => {
  it.each(ENTRIES)("%s carries exactly the pinned leaves", (entry) => {
    expect(graphs[entry].leaves).toEqual(LEAVES[entry]);
  });

  it("carry neither the root of @matchwire/mcp nor typescript in any entry", () => {
    for (const entry of ENTRIES)
      for (const name of NEVER_IN_A_START) expect(graphs[entry].leaves).not.toContain(name);
  });

  it("carry no leaf of @matchwire/harness in any entry, root or subpath", () => {
    for (const entry of ENTRIES)
      for (const name of NEVER_IN_A_START_AT_ALL)
        expect(
          graphs[entry].leaves.filter((leaf) => leaf === name || leaf.startsWith(`${name}/`)),
        ).toEqual([]);
  });
});
