import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * `isDeliverableMaterial` reads `kind`, `ref` and `content`, and the sharing
 * seam relies on its answer never moving while a row exists. That holds only
 * while no UPDATE in the import-source seam writes one of the three — so the
 * seam's `.set(...)` arguments are read with the TypeScript parser and held
 * to object literals whose keys are all visible.
 */

const FROZEN_COLUMNS = ["kind", "ref", "content"];

interface SetCall {
  line: number;
  /** Property names of the literal argument; null when the keys cannot all be read. */
  keys: string[] | null;
}

function setCallsOf(fileName: string, text: string): SetCall[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const calls: SetCall[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "set"
    ) {
      const [argument] = node.arguments;
      const literal =
        node.arguments.length === 1 &&
        argument !== undefined &&
        ts.isObjectLiteralExpression(argument)
          ? argument
          : null;
      const keys =
        literal?.properties.map((property) =>
          (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
          (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
            ? property.name.text
            : null,
        ) ?? null;
      calls.push({
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        keys: keys === null || keys.includes(null) ? null : (keys as string[]),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

const frozenWrites = (calls: SetCall[]): SetCall[] =>
  calls.filter(
    (call) => call.keys === null || call.keys.some((key) => FROZEN_COLUMNS.includes(key)),
  );

describe("profile-import-sources.ts never rewrites what delivery is judged on", () => {
  const path = new URL("./profile-import-sources.ts", import.meta.url);
  const calls = setCallsOf("profile-import-sources.ts", readFileSync(path, "utf8"));

  it("reads every UPDATE of the seam", () => {
    // Nine writers after registration: four worker transitions, three
    // thumbnail transitions, the review resolution and the re-run.
    expect(calls).toHaveLength(9);
    expect(text(path).match(/\.update\(profileImportSources\)/g)).toHaveLength(calls.length);
  });

  it("writes none of kind, ref or content, through keys it can all see", () => {
    expect(frozenWrites(calls)).toEqual([]);
  });

  it.each([
    ["a frozen column", "tx.update(t).set({ status: 'queued', ref: next })"],
    ["a quoted frozen column", "tx.update(t).set({ 'content': body })"],
    ["a spread hiding the keys", "tx.update(t).set({ ...patch, status: 'queued' })"],
    ["a computed key", "tx.update(t).set({ [column]: value })"],
    ["a non-literal argument", "tx.update(t).set(patch)"],
  ])("goes red on %s", (_what, planted) => {
    expect(frozenWrites(setCallsOf("planted.ts", planted))).toHaveLength(1);
  });
});

function text(path: URL): string {
  return readFileSync(path, "utf8");
}
