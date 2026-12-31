import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { isPublicIndexingPath } from "./indexing";

const uuid = "00000000-0000-4000-8000-000000000000";

function isRouteConstructor(original: string) {
  return original === "route" || original === "index" || original === "layout";
}

function readRoutes(text: string) {
  const source = ts.createSourceFile("routes.ts", text, ts.ScriptTarget.Latest, true);
  const routes: { path: string; file: string }[] = [];
  const counts = { route: 0, index: 0, layout: 0 };
  const constructors = new Map<string, keyof typeof counts>();
  for (const statement of source.statements) {
    const isNotRouteConstructorImport =
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "@react-router/dev/routes";
    if (isNotRouteConstructorImport) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const binding of bindings.elements) {
      const original = (binding.propertyName ?? binding.name).text;
      if (isRouteConstructor(original)) constructors.set(binding.name.text, original);
    }
  }
  function walk(node: ts.Node, prefix = "") {
    const kind =
      ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        ? constructors.get(node.expression.text)
        : undefined;
    if (ts.isCallExpression(node) && kind) {
      counts[kind]++;
      const strings = node.arguments.filter(ts.isStringLiteral).map((arg) => arg.text);
      const path = kind === "route" ? `${prefix}/${strings[0]}` : prefix;
      if (kind !== "layout")
        routes.push({ path: path || "/", file: strings[kind === "route" ? 1 : 0] ?? "" });
      for (const arg of node.arguments)
        if (ts.isArrayLiteralExpression(arg)) for (const child of arg.elements) walk(child, path);
      return;
    }
    ts.forEachChild(node, (child) => walk(child, prefix));
  }
  walk(source);
  return { routes, counts };
}
const { routes, counts } = readRoutes(
  readFileSync(new URL("./routes.ts", import.meta.url), "utf8"),
);
const publicFiles = [
  "routes/public-job.tsx",
  "routes/public-jobs.tsx",
  "routes/sitemap-jobs-page.tsx",
  "routes/sitemap-jobs.tsx",
];

describe("application indexing classification", () => {
  it("counts aliased route imports so a private module cannot hide in the public exception", () => {
    const alias = readRoutes(`import { route as privateRoute } from "@react-router/dev/routes";
      export default [privateRoute("public/jobs/private-probe", "routes/profile.tsx")];`);
    expect(alias.counts).toEqual({ route: 1, index: 0, layout: 0 });
    expect(alias.routes).toEqual([
      { path: "/public/jobs/private-probe", file: "routes/profile.tsx" },
    ]);
  });
  it("walks the real route config including pathless layouts, index and nested routes", () => {
    // Exact, not a floor: a walk that skips a route's own children loses one row.
    expect(counts).toEqual({ route: 142, index: 1, layout: 2 });
    expect(
      routes
        .filter(({ path }) =>
          isPublicIndexingPath(path.replace(":jobId", uuid).replace("*", `${uuid}.xml`)),
        )
        .map(({ file }) => file)
        .sort(),
    ).toEqual(publicFiles);
  });
  it.each(routes)("classifies $path ($file)", ({ path, file }) => {
    const concrete = path.replace(/:[^/]+/g, uuid).replace("*", `${uuid}.xml`);
    const expected = publicFiles.includes(file);
    for (const suffix of ["", "?locale=ja", "?returnTo=%2Fpublic%2Fjobs"]) {
      expect(isPublicIndexingPath(new URL(concrete + suffix, "https://app.test").pathname)).toBe(
        expected,
      );
    }
    expect(isPublicIndexingPath(`${concrete}.data`)).toBe(false);
  });
  it.each([
    "/",
    "/future",
    "/public/secret",
    "/public/jobs-private",
    "/public/jobs/id/private",
    "/public/jobs.data",
    "/public/jobs/id.data",
    "/public/jobs/id/.data",
    "/sitemap-jobs/secret",
    "/sitemap-jobs.xml.data",
    "/sitemap-jobs/../../private",
    "/public/jobs//",
  ])("defaults private: %s", (path) => {
    expect(isPublicIndexingPath(path)).toBe(false);
  });
  it.each(["/public/jobs/", `/public/jobs/${uuid}/`, `/sitemap-jobs/${uuid}.xml`])(
    "recognizes only narrow public paths: %s",
    (path) => {
      expect(isPublicIndexingPath(path)).toBe(true);
    },
  );
});
