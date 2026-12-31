import ts from "typescript";

/**
 * The stable scan target ids declared in `helpers/vrt-inventory.ts`, read from
 * its SOURCE as a TypeScript syntax tree.
 *
 * `scripts/check-axe-baseline.ts` cannot import the inventory: it runs under
 * Node's strip-types loader and the inventory pulls the DB seed graph, whose
 * extensionless imports that loader does not resolve. So the guard reads the file
 * as text — and the text is TypeScript, which is the one grammar that does not
 * care where `id` sits in its object, whether a comment separates it from the
 * next key, or how the object is wrapped. A regular expression that pinned
 * `id:` to the line before `realm:` let every other shape through unpinned.
 *
 * The contract the guard's identity pin relies on is checked here rather than
 * assumed: every element of `VRT_STABLE_SCAN_TARGETS` is an object literal
 * made of plain `key: value` assignments with literal keys, exactly one of them
 * `id`, whose value is a string literal. Anything else refuses by element,
 * because an element this reader skips is exactly the target that would enter
 * the scan without a pin — and a `...spread` or a computed `[KEY]:` beside a
 * pinned `id` is the same escape one level down: the id the scan runs is
 * whatever that member overrides it with.
 */
const STABLE_SCAN_TARGETS_DECLARATION = "VRT_STABLE_SCAN_TARGETS";

/** Peel `satisfies`, `as`, `!`, `<T>` and parentheses down to the expression they wrap. */
function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isSatisfiesExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * The node's kind by its own name. `ts.SyntaxKind[kind]` hands back the LAST
 * enum member at that value, which for a template literal is the range marker
 * `FirstTemplateToken` — a name nobody wrote in the inventory.
 */
function kindName(node: ts.Node): string {
  const own = Object.entries(ts.SyntaxKind).find(
    ([name, value]) => value === node.kind && !/^(First|Last)[A-Z]/.test(name),
  );
  return own?.[0] ?? String(node.kind);
}

/** The literal key of a property name, or undefined for a computed (or bigint) one. */
function propertyKey(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

function findStableScanTargetsInitializer(sourceFile: ts.SourceFile): ts.Expression {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        !ts.isIdentifier(declaration.name) ||
        declaration.name.text !== STABLE_SCAN_TARGETS_DECLARATION
      )
        continue;
      if (declaration.initializer === undefined) {
        throw new Error(
          `axe inventory declares ${STABLE_SCAN_TARGETS_DECLARATION} without an initializer`,
        );
      }
      return declaration.initializer;
    }
  }
  throw new Error(
    `axe inventory has no top-level ${STABLE_SCAN_TARGETS_DECLARATION} declaration to read stable scan targets from`,
  );
}

function refuseSyntaxError(source: string, sourceFile: ts.SourceFile) {
  const syntaxError = ts.transpileModule(source, {
    fileName: sourceFile.fileName,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.Latest },
  }).diagnostics?.[0];
  if (syntaxError !== undefined) {
    const line = sourceFile.getLineAndCharacterOfPosition(syntaxError.start ?? 0).line + 1;
    throw new Error(
      `axe inventory does not parse (line ${line}): ${ts.flattenDiagnosticMessageText(syntaxError.messageText, " ")}`,
    );
  }
}

function plainAssignments(target: ts.ObjectLiteralExpression, where: string) {
  const assignments: ts.PropertyAssignment[] = [];
  for (const property of target.properties) {
    if (!ts.isPropertyAssignment(property)) {
      throw new Error(
        `axe inventory ${where} must be plain \`key: value\` assignments with literal keys only (has ${kindName(property)})`,
      );
    }
    if (propertyKey(property.name) === undefined) {
      throw new Error(
        `axe inventory ${where} must be plain \`key: value\` assignments with literal keys only (has ${kindName(property.name)})`,
      );
    }
    assignments.push(property);
  }
  return assignments;
}

/** What the guard reads of one target: its id, and the viewports it narrows itself to (null = every viewport). */
export interface StableScanTargetShape {
  id: string;
  viewports: string[] | null;
}

/**
 * Every target of `VRT_STABLE_SCAN_TARGETS` in `source`, in declaration order
 * and WITHOUT collapsing duplicates — a duplicate is the guard's finding, not
 * this reader's to hide.
 *
 * Throws when the declaration is missing, when its initializer is not an array
 * literal once unwrapped, and per element when the element is not an object
 * literal, holds any member that is not a plain property assignment with a
 * literal key (a spread, a shorthand, a getter, a method, a computed key),
 * carries no single `id`, gives `id` anything but a string literal, or gives
 * `viewports` anything but a non-empty array of string literals — an empty
 * list would be a face the scan never visits, pinned as if it did.
 */
export function stableScanTargets(source: string): StableScanTargetShape[] {
  const sourceFile = ts.createSourceFile(
    "vrt-inventory.ts",
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ false,
    ts.ScriptKind.TS,
  );
  // The parser recovers from a syntax error and hands back whatever tree it
  // could build; a guard that read ids out of that tree would report a broken
  // inventory as one it read in full. The syntactic diagnostics live on a
  // field the public typings do not declare, so they are asked for through
  // `transpileModule`, which reports the syntactic (and option) ones and nothing
  // semantic.
  refuseSyntaxError(source, sourceFile);
  const initializer = unwrapExpression(findStableScanTargetsInitializer(sourceFile));
  if (!ts.isArrayLiteralExpression(initializer)) {
    throw new Error(
      `axe inventory ${STABLE_SCAN_TARGETS_DECLARATION} initializer is not an array literal (got ${kindName(initializer)})`,
    );
  }

  const targets: StableScanTargetShape[] = [];
  initializer.elements.forEach((element, index) => {
    const line = sourceFile.getLineAndCharacterOfPosition(element.getStart(sourceFile)).line + 1;
    const where = `${STABLE_SCAN_TARGETS_DECLARATION}[${index}] (line ${line})`;
    const target = unwrapExpression(element);
    if (!ts.isObjectLiteralExpression(target)) {
      throw new Error(`axe inventory ${where} is not an object literal (got ${kindName(target)})`);
    }
    // The rule is mechanical, and it is what makes the count below mean
    // anything: a member that is not a plain assignment, or whose key is
    // computed, can put an `id` on the runtime object that this literal never
    // spells out — a `...spread` or a `[KEY]:` beside a pinned `id` wins by
    // ordinary object semantics — so nothing but `literalKey: value` is read.
    const assignments = plainAssignments(target, where);
    const idAssignments = assignments.filter((property) => propertyKey(property.name) === "id");
    if (idAssignments.length !== 1) {
      throw new Error(
        `axe inventory ${where} must carry exactly one \`id\` property assignment (found ${idAssignments.length})`,
      );
    }
    const value = idAssignments[0]?.initializer;
    if (value === undefined || !ts.isStringLiteral(value)) {
      throw new Error(
        `axe inventory ${where} must give \`id\` a string literal (got ${value === undefined ? "nothing" : kindName(value)})`,
      );
    }
    const viewportsAssignments = assignments.filter(
      (property) => propertyKey(property.name) === "viewports",
    );
    if (viewportsAssignments.length > 1) {
      throw new Error(
        `axe inventory ${where} must carry at most one \`viewports\` property assignment (found ${viewportsAssignments.length})`,
      );
    }
    const viewportsValue = viewportsAssignments[0]?.initializer;
    let viewports: string[] | null = null;
    if (viewportsValue !== undefined) {
      const list = unwrapExpression(viewportsValue);
      if (!ts.isArrayLiteralExpression(list) || list.elements.length === 0) {
        throw new Error(
          `axe inventory ${where} must give \`viewports\` a non-empty array literal (got ${kindName(list)}${ts.isArrayLiteralExpression(list) ? " of 0 elements" : ""})`,
        );
      }
      viewports = list.elements.map((item) => {
        if (!ts.isStringLiteral(item)) {
          throw new Error(
            `axe inventory ${where} must list \`viewports\` as string literals (has ${kindName(item)})`,
          );
        }
        return item.text;
      });
    }
    targets.push({ id: value.text, viewports });
  });
  return targets;
}

/** The ids alone, in the same order and with the same duplicates. */
export function stableScanTargetIds(source: string): string[] {
  return stableScanTargets(source).map((target) => target.id);
}
