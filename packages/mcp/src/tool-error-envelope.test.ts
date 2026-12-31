import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The quality CLI imports this entry point to avoid loading the rest of the application.
const SOURCE = new URL("./tool-error-envelope.ts", import.meta.url);

function importedSpecifiers(): string[] {
  const file = ts.createSourceFile(
    "tool-error-envelope.ts",
    readFileSync(SOURCE, "utf8"),
    ts.ScriptTarget.Latest,
  );
  const out: string[] = [];
  const moduleScope = (node: ts.Node) => {
    if (ts.isFunctionLike(node)) {
      // The body is the deferral; a computed name is evaluated with the declaration.
      if (node.name !== undefined && ts.isComputedPropertyName(node.name)) moduleScope(node.name);
      return;
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      if (argument !== undefined && ts.isStringLiteralLike(argument)) out.push(argument.text);
    }
    ts.forEachChild(node, moduleScope);
  };
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (statement.importClause?.isTypeOnly) continue;
      if (ts.isStringLiteral(statement.moduleSpecifier)) out.push(statement.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
      if (statement.isTypeOnly) continue;
      if (ts.isStringLiteral(statement.moduleSpecifier)) out.push(statement.moduleSpecifier.text);
    } else moduleScope(statement);
  }
  return out.sort();
}

describe("@matchwire/mcp/tool-error-envelope", () => {
  it("imports zod and nothing else", () => {
    expect(importedSpecifiers()).toEqual(["zod"]);
  });
});
