import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Who may write a selection record or an interview slot from the web
 * (ADR-0149). The seven `@matchwire/db` writers below match the organization
 * only, so the staff-side rule — a record on a job the acting staff member
 * cannot see is a record nothing holds — is kept by the wrappers that call
 * them: each takes the session's staff member as a required argument and
 * reads the record as that person first (`readRecordAsStaff`). That holds
 * only while no other web source can reach a writer, so this standing walk
 * pins, by name, every non-test source under `apps/web/app` that imports
 * one. A new importer must be added here in the PR that adds it — and a
 * staff-side one must read the record as its staff member before it writes.
 */

const RECORD_WRITERS = [
  "cancelInterviewSlot",
  "confirmInterviewSlot",
  "endSelection",
  "proposeInterviewSlot",
  "recordInterviewVerdict",
  "reproposeInterviewSlots",
  "transitionCandidacy",
] as const;

/** The importers, each with the side it writes for. */
const IMPORTERS: Record<string, { side: "staff" | "candidate" | "fixture"; writers: string[] }> = {
  // The candidate moves their own record: the staff axis does not exist there.
  "applications.server.ts": { side: "candidate", writers: ["transitionCandidacy"] },
  // The candidate ends the selection on their own agreed terms from the chat.
  "conversations.server.ts": { side: "candidate", writers: ["endSelection"] },
  "messages.server.ts": {
    side: "staff",
    writers: ["cancelInterviewSlot", "confirmInterviewSlot"],
  },
  "pipeline.server.ts": { side: "staff", writers: [...RECORD_WRITERS] },
  // Seeds for the web's own tests; no route imports them.
  "testing/confidential-job-web-world.ts": {
    side: "fixture",
    writers: ["confirmInterviewSlot", "proposeInterviewSlot", "transitionCandidacy"],
  },
  "testing/derived-filled-job.ts": { side: "fixture", writers: ["transitionCandidacy"] },
};

const appRoot = dirname(fileURLToPath(import.meta.url));
const SKIPPED_DIRS = new Set(["node_modules", "build", "dist", "coverage", ".react-router"]);

function walk(dir: string, paths: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) walk(join(dir, entry.name), paths);
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      paths.push(join(dir, entry.name));
    }
  }
  return paths;
}

/** The package by its name, or by a relative path into its directory. */
const isDbModule = (specifier: string) =>
  specifier === "@matchwire/db" ||
  specifier.startsWith("@matchwire/db/") ||
  /(^|\/)packages\/db(\/|$)/.test(specifier);

/**
 * The writers a source can reach, read off its syntax tree: a named import or
 * re-export of one (under any local alias), or — counted as all of them — a
 * namespace import, a star re-export or a dynamic `import()` of the module,
 * through which every export is reachable without spelling it. `handedOn`
 * are the writers the source exports again under any name, by which another
 * source would reach one without importing the module.
 */
function writersReachedBy(
  fileName: string,
  content: string,
): { reached: string[]; handedOn: string[] } {
  const source = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
  const reached = new Set<string>();
  /** Local binding → the writer it names. */
  const locals = new Map<string, string>();
  const handedOn = new Set<string>();
  const all = () => {
    for (const writer of RECORD_WRITERS) reached.add(writer);
  };
  const named = (elements: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[]) => {
    for (const element of elements) {
      const exported = (element.propertyName ?? element.name).text;
      if (!(RECORD_WRITERS as readonly string[]).includes(exported)) continue;
      reached.add(exported);
      if (ts.isImportSpecifier(element)) locals.set(element.name.text, exported);
      else handedOn.add(exported);
    }
  };
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      isDbModule(node.moduleSpecifier.text)
    ) {
      const bindings = node.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) all();
      if (bindings !== undefined && ts.isNamedImports(bindings)) named(bindings.elements);
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      isDbModule(node.moduleSpecifier.text)
    ) {
      if (node.exportClause === undefined || ts.isNamespaceExport(node.exportClause)) {
        all();
        for (const writer of RECORD_WRITERS) handedOn.add(writer);
      } else named(node.exportClause.elements);
    }
    // `export { confirm }` of an imported writer, and `export const x = confirm`.
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier === undefined &&
      node.exportClause !== undefined &&
      ts.isNamedExports(node.exportClause)
    ) {
      for (const element of node.exportClause.elements) {
        const writer = locals.get((element.propertyName ?? element.name).text);
        if (writer !== undefined) handedOn.add(writer);
      }
    }
    if (
      ts.isVariableStatement(node) &&
      node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      for (const declaration of node.declarationList.declarations) {
        const value = declaration.initializer;
        const writer =
          value !== undefined && ts.isIdentifier(value) ? locals.get(value.text) : undefined;
        if (writer !== undefined) handedOn.add(writer);
      }
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const [specifier] = node.arguments;
      if (specifier !== undefined && ts.isStringLiteralLike(specifier)) {
        if (isDbModule(specifier.text)) all();
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { reached: [...reached].sort(), handedOn: [...handedOn].sort() };
}

describe("only the named web wrappers import the selection and interview scheduling writers", () => {
  const files = walk(appRoot).map((file) => ({
    path: relative(appRoot, file).split(sep).join("/"),
    content: readFileSync(file, "utf8"),
  }));

  it("the walk reads the tree (a sweep over nothing proves nothing)", () => {
    expect(files.length).toBeGreaterThan(500);
    const paths = files.map((file) => file.path);
    expect(paths).toContain("pipeline.server.ts");
    expect(paths).toContain("routes/pipeline-candidacy.tsx");
    expect(paths).toContain("employer-decisions.server.ts");
  });

  it("the importers and what each imports are exactly the named list", () => {
    const found: Record<string, string[]> = {};
    for (const file of files) {
      const { reached } = writersReachedBy(file.path, file.content);
      if (reached.length > 0) found[file.path] = reached;
    }
    expect(found).toEqual(
      Object.fromEntries(
        Object.entries(IMPORTERS).map(([path, { writers }]) => [path, [...writers].sort()]),
      ),
    );
  });

  it("no importer hands a writer on under its own exports", () => {
    for (const path of Object.keys(IMPORTERS)) {
      const content = files.find((file) => file.path === path)?.content ?? "";
      expect(writersReachedBy(path, content).handedOn, path).toEqual([]);
    }
  });

  it("every staff-side importer reads the record as its staff member", () => {
    const staff = Object.entries(IMPORTERS).filter(([, importer]) => importer.side === "staff");
    expect(staff.map(([path]) => path)).toEqual(["messages.server.ts", "pipeline.server.ts"]);
    for (const [path] of staff) {
      const content = files.find((file) => file.path === path)?.content ?? "";
      expect(content, path).toContain("readRecordAsStaff(");
    }
  });

  it("the reader sees a writer under an alias, a namespace, a re-export, a dynamic import and a path into the package", () => {
    const db = "@matchwire/db";
    const reached = (content: string) => writersReachedBy("probe.ts", content).reached;
    const handedOn = (content: string) => writersReachedBy("probe.ts", content).handedOn;
    expect(reached(`import { confirmInterviewSlot as confirm } from "${db}";`)).toEqual([
      "confirmInterviewSlot",
    ]);
    expect(reached(`import * as db from "${db}";`)).toEqual([...RECORD_WRITERS]);
    expect(reached(`export { transitionCandidacy } from "${db}";`)).toEqual([
      "transitionCandidacy",
    ]);
    expect(reached(`export * from "${db}";`)).toEqual([...RECORD_WRITERS]);
    expect(reached(`const db = await import("${db}");`)).toEqual([...RECORD_WRITERS]);
    expect(
      reached(`import { cancelInterviewSlot } from "../../../packages/db/src/interview-slots";`),
    ).toEqual(["cancelInterviewSlot"]);
    // A type, a reader and a comment naming a writer reach none.
    expect(
      reached(`import { getCandidacyForEmployer } from "${db}"; // confirmInterviewSlot`),
    ).toEqual([]);

    const imported = `import { confirmInterviewSlot as confirm } from "${db}";`;
    expect(handedOn(imported)).toEqual([]);
    expect(handedOn(`${imported} export { confirm };`)).toEqual(["confirmInterviewSlot"]);
    expect(handedOn(`${imported} export const again = confirm;`)).toEqual(["confirmInterviewSlot"]);
    expect(handedOn(`export { transitionCandidacy as move } from "${db}";`)).toEqual([
      "transitionCandidacy",
    ]);
  });
});
