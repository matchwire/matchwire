import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { errorCatalogKey } from "./tool-text";

const src = dirname(fileURLToPath(import.meta.url));

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "testing" ? [] : productionFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

function variants(type: ts.Type) {
  return type.isUnion() ? type.types : [type];
}

function field(property: ts.ObjectLiteralElementLike) {
  const name = property.name;
  if (!name) return;
  const key = ts.isComputedPropertyName(name) ? name.expression : name;
  return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
}

it("selects a sentence for every reason that a core tool can return", () => {
  const files = productionFiles(src);
  const config = ts.readConfigFile(join(src, "../tsconfig.json"), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(src));
  const program = ts.createProgram(files, options);
  const checker = program.getTypeChecker();
  const reasons = new Set<string>();
  const unknown: string[] = [];

  function collect(value: ts.Expression) {
    const owners = ts.isPropertyAccessExpression(value)
      ? variants(checker.getTypeAtLocation(value.expression)).map((t) => t.getSymbol()?.name)
      : [];
    // Matching gates pass through the edition's own vocabulary.
    if (
      owners.length &&
      owners.every(
        (name) => name === "RelationshipRefusal" || name === "RelationshipRefusalOfChosenJobs",
      )
    )
      return;
    for (const type of variants(checker.getTypeAtLocation(value))) {
      if (type.isStringLiteral()) {
        // Only the web app changes visibility or deletes a draft.
        if (
          owners.length === 1 &&
          owners[0] === "JobPostingRefusedError" &&
          ["not_assignee", "no_active_owner", "draft_in_use"].includes(type.value)
        )
          continue;
        reasons.add(type.value);
      } else if (
        !(
          type.isIntersection() &&
          owners.includes("InterestRefusedError") &&
          type.types.includes(checker.getStringType())
        )
      ) {
        unknown.push(
          `${value.getSourceFile().fileName}: ${value.getText()} (${checker.typeToString(type)})`,
        );
      }
    }
  }

  function visit(node: ts.Node) {
    // Read the expression at the write, after any conversion to plain not_found.
    if (ts.isObjectLiteralExpression(node) && node.properties.some((p) => field(p) === "code")) {
      for (const prop of node.properties) {
        if (field(prop) !== "reason") continue;
        // The schema defines what a reader accepts. It produces no refusals.
        if (ts.isCallExpression(node.parent) && node.parent.expression.getText() === "z.object")
          continue;
        if (ts.isPropertyAssignment(prop)) collect(prop.initializer);
        else if (ts.isShorthandPropertyAssignment(prop)) collect(prop.name);
        else unknown.push(prop.getText());
      }
    }
    ts.forEachChild(node, visit);
  }

  for (const path of files) {
    const file = program.getSourceFile(path);
    if (!file) throw new Error(`Missing source: ${path}`);
    visit(file);
  }

  // InterestRefusedError also accepts arbitrary strings from an edition.
  // Check the core union independently of the open type on the error.
  const mapper = program.getSourceFile(join(src, "tool-error.ts"));
  const db = mapper?.statements.find(
    (node): node is ts.ImportDeclaration =>
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "@matchwire/db",
  );
  const module = db && checker.getSymbolAtLocation(db.moduleSpecifier);
  const interest =
    module && checker.getExportsOfModule(module).find((s) => s.name === "InterestRefusalReason");
  if (!interest) throw new Error("Cannot read the core interest reasons");
  for (const type of variants(checker.getDeclaredTypeOfSymbol(interest))) {
    if (!type.isStringLiteral()) throw new Error(checker.typeToString(type));
    reasons.add(type.value);
  }

  expect(unknown).toEqual([]);
  expect(reasons.has("persona_mismatch")).toBe(true);
  expect(reasons.has("profile_moved")).toBe(true);
  expect(
    [...reasons]
      .filter((reason) => errorCatalogKey({ code: "refused", reason }) !== `reason.${reason}`)
      .sort(),
  ).toEqual([]);
});
