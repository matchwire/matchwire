import ts from "typescript";

/**
 * How a spec under `tests/axe/` reaches the face it reads, judged from its
 * SOURCE as a TypeScript syntax tree.
 *
 * A product face is opened through `openStableTarget`
 * (`helpers/axe-stable-target.ts`), the one place that waits for the face's
 * own reads; a spec that navigates by itself reads whatever happens to be
 * drawn when `goto` returns. The specs that read no product face at all —
 * fixture pages written with `page.setContent` — are named here, and the
 * list is pinned by identity in the test beside the helper.
 *
 * What is refused is the name itself: an identifier `goto` or a literal
 * "goto" anywhere in the file — called, bound, destructured, assigned or
 * handed to `Reflect.get` — and any local binding that takes the opener's
 * name. A spec has no other use for the word, so a type position or a
 * string that is exactly "goto" reddens too. What this reader cannot see: a `goto`
 * inside another helper the spec calls, a name assembled at run time, and
 * the other ways a page changes its document (`reload`, `goBack`,
 * `goForward`, a navigation asked of the router inside the page).
 */
export const FIXTURE_ONLY_AXE_SPECS = [
  "box-contents.axe.spec.ts",
  "edge-band.axe.spec.ts",
  "media-switch-widths.axe.spec.ts",
];

const OPENER = "openStableTarget";
const OPENER_MODULE = /(^|\/)helpers\/axe-stable-target(\.ts)?$/;
const NAVIGATION = "goto";

/** Whether the file imports the shared opener, under its own name, from the helper. */
function importsOpener(source: ts.SourceFile): boolean {
  return source.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement)) return false;
    if (!ts.isStringLiteral(statement.moduleSpecifier)) return false;
    if (!OPENER_MODULE.test(statement.moduleSpecifier.text)) return false;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) return false;
    return bindings.elements.some(
      (element) => element.name.text === OPENER && element.propertyName === undefined,
    );
  });
}

/** Whether a node spells the navigation's name: the identifier `goto`, or a literal "goto". */
function spellsNavigation(node: ts.Node): boolean {
  return (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === NAVIGATION;
}

/** Whether a node binds a local of the opener's name — a function, a variable, a parameter. */
function shadowsOpener(node: ts.Node): boolean {
  if (
    !ts.isFunctionDeclaration(node) &&
    !ts.isVariableDeclaration(node) &&
    !ts.isParameter(node) &&
    !ts.isBindingElement(node)
  ) {
    return false;
  }
  return node.name !== undefined && ts.isIdentifier(node.name) && node.name.text === OPENER;
}

/**
 * The reasons one spec's entrance is refused; empty when it is in order.
 * `name` is the file's basename, the spelling `FIXTURE_ONLY_AXE_SPECS` uses.
 */
export function axeEntranceRefusals(name: string, text: string): string[] {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let opens = 0;
  let navigates = 0;
  let shadows = 0;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === OPENER
    ) {
      opens += 1;
    }
    if (spellsNavigation(node)) navigates += 1;
    if (shadowsOpener(node)) shadows += 1;
    ts.forEachChild(node, visit);
  };
  visit(source);

  const refusals: string[] = [];
  if (navigates > 0) {
    refusals.push(
      `${name}: navigates by itself (${navigates} mention(s) of \`${NAVIGATION}\`) — open a product face through \`${OPENER}\`, which waits for the face's own reads`,
    );
  }
  if (FIXTURE_ONLY_AXE_SPECS.includes(name)) {
    if (opens > 0) {
      refusals.push(
        `${name}: is listed as reading fixture pages only, and calls \`${OPENER}\` — take it off FIXTURE_ONLY_AXE_SPECS`,
      );
    }
    return refusals;
  }
  if (opens === 0 || shadows > 0 || !importsOpener(source)) {
    refusals.push(
      `${name}: does not open its face through \`${OPENER}\` from helpers/axe-stable-target — call it, or list the spec in FIXTURE_ONLY_AXE_SPECS if it reads fixture pages only`,
    );
  }
  return refusals;
}
