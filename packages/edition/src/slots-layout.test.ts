import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL(".", import.meta.url));

/** Every source file under `directory` that is not a test, as a path relative to src. */
function sourcesUnder(directory: string): string[] {
  return readdirSync(`${SRC}${directory}`, { recursive: true, withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name),
    )
    .map((entry) => relative(SRC, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();
}

const POINT_DECLARING_FUNCTIONS = ["declareWebFragmentPoint", "declareWebTextPoint"];

/**
 * How a source text declares fragment points, read with TypeScript's own
 * parser: every call of a declaring function, wherever it is written, and
 * the ones among them a list can hold — `export const name = declare…(…)` at
 * the top of the file.
 */
function pointDeclarationsIn(text: string): { calls: number; exportedConstants: number } {
  const source = ts.createSourceFile("source.ts", text, ts.ScriptTarget.ES2022, true);
  const declares = (node: ts.Node): boolean =>
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    POINT_DECLARING_FUNCTIONS.includes(node.expression.text);
  let calls = 0;
  const visit = (node: ts.Node): void => {
    if (declares(node)) calls += 1;
    ts.forEachChild(node, visit);
  };
  visit(source);
  const exportedConstants = source.statements
    .filter(ts.isVariableStatement)
    .filter((statement) =>
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
    )
    .flatMap((statement) => [...statement.declarationList.declarations])
    .filter(({ initializer }) => initializer !== undefined && declares(initializer)).length;
  return { calls, exportedConstants };
}

function pointDeclarations(file: string): { calls: number; exportedConstants: number } {
  return pointDeclarationsIn(readFileSync(`${SRC}${file}`, "utf8"));
}

describe("where fragment points are declared", () => {
  it("every point of the web app is an exported constant of slots/web-fragments.ts, and in its list", async () => {
    const { webFragmentPoints } = await import("./slots/web-fragments");
    const { calls, exportedConstants } = pointDeclarations("slots/web-fragments.ts");
    // A point declared inside a container, or kept unexported, is a call that
    // is no exported constant: the list could not be held to it.
    expect(calls).toBe(exportedConstants);
    expect(webFragmentPoints).toHaveLength(exportedConstants);
  });

  it("no other source file declares one, but the points for tests", () => {
    const sources = sourcesUnder("");
    // Not vacuous: the walk reaches every directory, the per-kind one included.
    expect(sources).toEqual(
      expect.arrayContaining(["index.ts", "slots/web-fragments.ts", "testing/web-fragments.ts"]),
    );
    const declaring = sources
      .map((file) => [file, pointDeclarations(file).calls] as const)
      .filter(([file, calls]) => calls > 0 && file !== "slots/web-fragments.ts");
    expect(declaring).toEqual([["testing/web-fragments.ts", 3]]);
  });

  it("the census sees a declaration the list could not hold", () => {
    expect(pointDeclarationsIn('export const point = declareWebFragmentPoint("a.b");')).toEqual({
      calls: 1,
      exportedConstants: 1,
    });
    expect(
      pointDeclarationsIn('export const held = { place: declareWebFragmentPoint("a.b") };'),
    ).toEqual({ calls: 1, exportedConstants: 0 });
    expect(pointDeclarationsIn('const kept = declareWebFragmentPoint("a.b");')).toEqual({
      calls: 1,
      exportedConstants: 0,
    });
    expect(pointDeclarationsIn('export const held = [declareWebTextPoint("a.b")];')).toEqual({
      calls: 1,
      exportedConstants: 0,
    });
  });
});
