import ts from "typescript";

/**
 * A reader of one route module's entrances as they are written: whether it
 * exports a `loader` and an `action`, which fields each reads from a form or
 * a query by a literal name, and which string values each compares a field
 * with — the branches a discriminant field selects. Read with the TypeScript
 * parser. What the reader cannot follow about a discriminant it reports by
 * name, so a caller holds it in a ledger instead of losing it.
 *
 * What it does not see: a field read by a function another module defines
 * (the form handed over whole), a field named by anything but a string
 * literal, a form iterated (`for…of`, a spread, `forEach`, `Array.from`), a
 * body that is not a form (`request.json()`), a value written into an
 * object literal and dispatched on there, a method or a class of the module
 * (only its functions are followed), a field other than a discriminant
 * compared with a name or a list, and a local name shadowed inside a nested
 * function.
 */

export type EntranceExport = "absent" | "function" | "other";

export interface FormDispatch {
  /** Field → the string values the entrance compares it with. */
  compared: Record<string, string[]>;
  /** Every field the entrance reads by a literal name. */
  fields: string[];
  /** Every field the entrance only asks the presence of (`.has("name")`). */
  presence: string[];
  /** Every place the entrance takes the fields as a whole (`Object.fromEntries`, `.entries()`, `.keys()`, `.values()`). */
  enumerated: string[];
  /**
   * What the reader could not follow about a discriminant field: the value
   * handed to a function another module defines (`handed to <callee>`), or
   * used in a shape that is none of a comparison with a string, a `switch`
   * over strings, a truthiness test or a call to a function of this module.
   */
  unread: string[];
}

export interface ModuleEntrances {
  loader: EntranceExport;
  action: EntranceExport;
  /** What the action and the module's functions it calls read from the form; absent without a declared action. */
  actionDispatch?: FormDispatch;
  /** The same reading of the loader. */
  loaderDispatch?: FormDispatch;
}

type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

const isFunctionNode = (node: ts.Node): node is FunctionNode =>
  ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node);

const hasExportModifier = (node: ts.Node) =>
  ts.canHaveModifiers(node) &&
  ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;

/** Wrappers a form value passes through unchanged in meaning. */
const STRING_METHODS = new Set(["toString", "trim", "toLowerCase"]);

/**
 * A route module's `loader` and `action`, and what each reads from a form or
 * a query by name. `discriminants` are the fields whose every use must be
 * one the reader follows; the uses it cannot follow are reported in `unread`.
 */
export function readModuleEntrances(
  fileName: string,
  content: string,
  discriminants: readonly string[],
): ModuleEntrances {
  const source = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
  const functions = new Map<string, FunctionNode>();
  const exported: Record<"loader" | "action", EntranceExport> = {
    loader: "absent",
    action: "absent",
  };
  const isEntrance = (name: string): name is "loader" | "action" =>
    name === "loader" || name === "action";

  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      functions.set(statement.name.text, statement);
      if (hasExportModifier(statement) && isEntrance(statement.name.text)) {
        exported[statement.name.text] = "function";
      }
    } else if (
      ts.isClassDeclaration(statement) &&
      statement.name !== undefined &&
      hasExportModifier(statement) &&
      isEntrance(statement.name.text)
    ) {
      exported[statement.name.text] = "other";
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) {
          // A destructured export may carry either entrance, at any depth.
          const bound = (name: ts.BindingName): string[] =>
            ts.isIdentifier(name)
              ? [name.text]
              : name.elements.flatMap((element) =>
                  ts.isBindingElement(element) ? bound(element.name) : [],
                );
          if (hasExportModifier(statement)) {
            for (const name of bound(declaration.name)) {
              if (isEntrance(name)) exported[name] = "other";
            }
          }
          continue;
        }
        const value = declaration.initializer;
        if (value !== undefined && isFunctionNode(value)) {
          functions.set(declaration.name.text, value);
        }
        if (hasExportModifier(statement) && isEntrance(declaration.name.text)) {
          exported[declaration.name.text] = "other";
        }
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) {
        if (isEntrance(element.name.text)) exported[element.name.text] = "other";
      }
    } else if (ts.isExportDeclaration(statement) && statement.exportClause === undefined) {
      // `export * from` may carry either entrance without spelling it.
      if (exported.loader === "absent") exported.loader = "other";
      if (exported.action === "absent") exported.action = "other";
    }
  }

  const dispatchOf = (entrance: "loader" | "action"): FormDispatch | undefined => {
    const root = functions.get(entrance);
    if (exported[entrance] !== "function" || root === undefined) return undefined;
    const compared = new Map<string, Set<string>>();
    const fields = new Set<string>();
    const presence = new Set<string>();
    const enumerated = new Set<string>();
    const unread = new Set<string>();
    const analysed = new Set<string>();

    const analyse = (fn: FunctionNode, paramFields: (string | undefined)[]): void => {
      const key = `${fn.pos}:${paramFields.join(",")}`;
      if (analysed.has(key)) return;
      analysed.add(key);
      /** Local name → the field whose value it holds. */
      const held = new Map<string, string>();
      fn.parameters.forEach((parameter, index) => {
        const field = paramFields[index];
        if (field !== undefined && ts.isIdentifier(parameter.name)) {
          held.set(parameter.name.text, field);
        }
      });

      /** The field an expression carries, through the wrappers that keep it a form value. */
      const fieldOf = (node: ts.Expression): string | undefined => {
        if (
          ts.isParenthesizedExpression(node) ||
          ts.isAsExpression(node) ||
          ts.isNonNullExpression(node) ||
          ts.isSatisfiesExpression(node) ||
          ts.isAwaitExpression(node)
        ) {
          return fieldOf(node.expression);
        }
        if (ts.isIdentifier(node)) return held.get(node.text);
        if (
          ts.isBinaryExpression(node) &&
          (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
            node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
        ) {
          return fieldOf(node.left);
        }
        if (ts.isConditionalExpression(node)) {
          return fieldOf(node.whenTrue) ?? fieldOf(node.whenFalse);
        }
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const [first] = node.arguments;
          if (ts.isIdentifier(callee) && callee.text === "String" && first !== undefined) {
            return fieldOf(first);
          }
          if (ts.isPropertyAccessExpression(callee)) {
            if (STRING_METHODS.has(callee.name.text)) return fieldOf(callee.expression);
            if (
              callee.name.text === "get" &&
              node.arguments.length === 1 &&
              first !== undefined &&
              ts.isStringLiteralLike(first)
            ) {
              return first.text;
            }
          }
        }
        return undefined;
      };

      // Names first, to a fixed point: a value may be renamed more than once.
      for (let grew = true; grew; ) {
        grew = false;
        const collect = (node: ts.Node): void => {
          if (
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.initializer !== undefined &&
            !held.has(node.name.text)
          ) {
            const field = fieldOf(node.initializer);
            if (field !== undefined) {
              held.set(node.name.text, field);
              grew = true;
            }
          }
          ts.forEachChild(node, collect);
        };
        if (fn.body !== undefined) collect(fn.body);
      }

      const record = (field: string, value: string) => {
        const values = compared.get(field) ?? new Set<string>();
        values.add(value);
        compared.set(field, values);
      };
      const report = (field: string, text: string) => {
        if (discriminants.includes(field)) unread.add(text);
      };

      /** An occurrence of a field's value: what consumes it decides what it means. */
      const consume = (occurrence: ts.Expression, field: string): void => {
        let node: ts.Node = occurrence;
        // Climb the wrappers `fieldOf` sees through.
        for (;;) {
          const parent: ts.Node = node.parent;
          const through =
            ts.isParenthesizedExpression(parent) ||
            ts.isAsExpression(parent) ||
            ts.isNonNullExpression(parent) ||
            ts.isSatisfiesExpression(parent) ||
            ts.isAwaitExpression(parent) ||
            (ts.isBinaryExpression(parent) &&
              parent.left === node &&
              (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
                parent.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
              ts.isStringLiteralLike(parent.right)) ||
            (ts.isCallExpression(parent) &&
              ts.isIdentifier(parent.expression) &&
              parent.expression.text === "String" &&
              parent.arguments[0] === node) ||
            (ts.isPropertyAccessExpression(parent) &&
              parent.expression === node &&
              STRING_METHODS.has(parent.name.text)) ||
            (ts.isCallExpression(parent) &&
              parent.expression === node &&
              ts.isPropertyAccessExpression(node) &&
              STRING_METHODS.has(node.name.text));
          if (!through) break;
          node = parent;
        }
        const parent = node.parent;
        if (ts.isVariableDeclaration(parent) && parent.initializer === node) return;
        if (ts.isBinaryExpression(parent)) {
          const operator = parent.operatorToken.kind;
          const other = parent.left === node ? parent.right : parent.left;
          const equality =
            operator === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            operator === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
            operator === ts.SyntaxKind.EqualsEqualsToken ||
            operator === ts.SyntaxKind.ExclamationEqualsToken;
          // A comparison with the empty string asks whether the field was sent, not which value it holds.
          if (equality && ts.isStringLiteralLike(other)) {
            if (other.text !== "") record(field, other.text);
            return;
          }
          if (
            equality &&
            (other.kind === ts.SyntaxKind.NullKeyword ||
              (ts.isIdentifier(other) && other.text === "undefined"))
          ) {
            return;
          }
          if (
            operator === ts.SyntaxKind.AmpersandAmpersandToken ||
            operator === ts.SyntaxKind.BarBarToken ||
            operator === ts.SyntaxKind.QuestionQuestionToken
          ) {
            return;
          }
          report(field, parent.getText(source));
          return;
        }
        if (ts.isSwitchStatement(parent) && parent.expression === node) {
          for (const clause of parent.caseBlock.clauses) {
            if (!ts.isCaseClause(clause)) continue;
            if (ts.isStringLiteralLike(clause.expression)) record(field, clause.expression.text);
            else report(field, `case ${clause.expression.getText(source)}`);
          }
          return;
        }
        if (ts.isCallExpression(parent) && parent.arguments.includes(node as ts.Expression)) {
          const callee = parent.expression;
          const local = ts.isIdentifier(callee) ? functions.get(callee.text) : undefined;
          if (local === undefined) {
            report(field, `handed to ${callee.getText(source)}`);
            return;
          }
          const passed = parent.arguments.map((argument) =>
            argument === node ? field : fieldOf(argument),
          );
          analyse(local, passed);
          return;
        }
        // Written into an object literal, the value is echoed, not dispatched on.
        if (
          ts.isShorthandPropertyAssignment(parent) ||
          (ts.isPropertyAssignment(parent) && parent.initializer === node)
        ) {
          return;
        }
        if (
          ts.isTypeOfExpression(parent) ||
          (ts.isPrefixUnaryExpression(parent) &&
            parent.operator === ts.SyntaxKind.ExclamationToken) ||
          (ts.isIfStatement(parent) && parent.expression === node) ||
          (ts.isConditionalExpression(parent) && parent.condition === node)
        ) {
          return;
        }
        report(field, parent.getText(source).slice(0, 80));
      };

      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "get" &&
          node.arguments.length === 1
        ) {
          const [name] = node.arguments;
          if (name !== undefined && ts.isStringLiteralLike(name)) {
            fields.add(name.text);
            consume(node, name.text);
          }
        } else if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "getAll" &&
          node.arguments.length === 1
        ) {
          // A repeated field is read; a discriminant read this way is one the reader does not follow.
          const [name] = node.arguments;
          if (name !== undefined && ts.isStringLiteralLike(name)) {
            fields.add(name.text);
            report(name.text, `${name.text} read with getAll`);
          }
        } else if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "has" &&
          node.arguments.length === 1
        ) {
          const [name] = node.arguments;
          if (name !== undefined && ts.isStringLiteralLike(name)) presence.add(name.text);
        } else if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ((node.arguments.length === 0 &&
            ["entries", "keys", "values"].includes(node.expression.name.text)) ||
            node.expression.getText(source) === "Object.fromEntries")
        ) {
          enumerated.add(node.getText(source).slice(0, 80));
        } else if (ts.isIdentifier(node) && held.has(node.text)) {
          const parent = node.parent;
          const isName =
            ((ts.isVariableDeclaration(parent) || ts.isParameter(parent)) &&
              parent.name === node) ||
            (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
            (ts.isPropertyAssignment(parent) && parent.name === node) ||
            (ts.isBindingElement(parent) && parent.propertyName === node);
          if (!isName) consume(node, held.get(node.text) ?? "");
        }
        // A call to a function of this module is part of the entrance, whatever it is handed.
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
          const local = functions.get(node.expression.text);
          if (local !== undefined) analyse(local, node.arguments.map(fieldOf));
        } else if (ts.isIdentifier(node) && functions.has(node.text)) {
          // Named without being called — handed on as a value — it may be called anywhere.
          const parent = node.parent;
          const isCalleeOrName =
            (ts.isCallExpression(parent) && parent.expression === node) ||
            (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
            (ts.isPropertyAssignment(parent) && parent.name === node);
          const local = functions.get(node.text);
          if (!isCalleeOrName && local !== undefined) analyse(local, []);
        }
        ts.forEachChild(node, visit);
      };
      if (fn.body !== undefined) visit(fn.body);
    };

    analyse(root, []);
    return {
      compared: Object.fromEntries(
        [...compared.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([field, values]) => [field, [...values].sort()]),
      ),
      fields: [...fields].sort(),
      presence: [...presence].sort(),
      enumerated: [...enumerated].sort(),
      unread: [...unread].sort(),
    };
  };

  const entrances: ModuleEntrances = { loader: exported.loader, action: exported.action };
  const actionDispatch = dispatchOf("action");
  const loaderDispatch = dispatchOf("loader");
  if (actionDispatch !== undefined) entrances.actionDispatch = actionDispatch;
  if (loaderDispatch !== undefined) entrances.loaderDispatch = loaderDispatch;
  return entrances;
}
