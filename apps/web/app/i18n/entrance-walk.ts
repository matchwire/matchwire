import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

/**
 * Test-side reader: which catalog namespaces the sources reachable from a set of entry modules speak.
 * Reads each file with the TypeScript parser, follows value imports inside `app/` — static and dynamic,
 * never a type-only import, a package, or a `*.server` module (those run on the server, which holds
 * every catalog) — and collects the namespace a translation hook is given, an `ns` option or attribute
 * names, and every string that carries a namespace prefix (`"ns:key"`), wherever the string sits.
 * A string that only looks like a key counts too: a false namespace costs bytes, a missed one costs
 * copy. Three spellings stay out of reach: a key built as a template whose namespace part is itself
 * a variable (telling it from any other template would need to know the callee is a translator),
 * an `ns` property written as a quoted key (`{ "ns": … }`), and a hook reached through a
 * namespace import of `react-i18next`. None is reached from the entrance today; if one ever is, the
 * four-locale browser walks that look for raw keys are what catches it.
 * Test-only: it reads the file system.
 */

export type NamespaceUse = { namespace: string; file: string; via: string };

const EXTENSIONS = [".tsx", ".ts", "/index.tsx", "/index.ts"];

function resolveImport(appDir: string, from: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = join(appDir, specifier.slice(2));
  else if (specifier.startsWith(".")) base = resolve(dirname(from), specifier);
  else return null;
  if (/\.server(\.tsx?)?$/.test(base)) return null;
  if (/\.(css|json|svg|png)$/.test(base)) return null;
  if (existsSync(base) && /\.tsx?$/.test(base)) return base;
  for (const extension of EXTENSIONS) {
    const candidate = `${base}${extension}`;
    if (/\.server\.tsx?$/.test(candidate)) continue;
    if (existsSync(candidate)) return candidate;
  }
  if (existsSync(`${base}.server.ts`) || existsSync(`${base}.server.tsx`)) return null;
  throw new Error(`cannot resolve "${specifier}" from ${from}`);
}

function isTypeOnly(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (clause === undefined) return false;
    if (clause.isTypeOnly) return true;
    if (clause.name !== undefined) return false;
    const bindings = clause.namedBindings;
    if (bindings === undefined || ts.isNamespaceImport(bindings)) return false;
    return bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly);
  }
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  if (clause === undefined || !ts.isNamedExports(clause)) return false;
  return clause.elements.length > 0 && clause.elements.every((element) => element.isTypeOnly);
}

const HOOKS = new Set(["useTranslation", "withTranslation"]);

/**
 * `ns` beside `defaultNS` is i18next's init option — the list of every namespace the instance may
 * hold — not a namespace some copy is read from.
 */
function isInitOption(node: ts.PropertyAssignment | ts.JsxAttribute): boolean {
  return (
    ts.isPropertyAssignment(node) &&
    ts.isObjectLiteralExpression(node.parent) &&
    node.parent.properties.some(
      (property) =>
        ts.isPropertyAssignment(property) &&
        ts.isIdentifier(property.name) &&
        property.name.text === "defaultNS",
    )
  );
}

function addImportedHooks(
  node: ts.ImportDeclaration | ts.ExportDeclaration,
  specifier: ts.StringLiteral,
  hooks: Set<string>,
) {
  const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : undefined;
  if (specifier.text === "react-i18next" && bindings !== undefined && ts.isNamedImports(bindings)) {
    for (const element of bindings.elements) {
      if (HOOKS.has((element.propertyName ?? element.name).text)) hooks.add(element.name.text);
    }
  }
}

export function namespacesSpokenIn(
  file: string,
  text: string,
  namespaces: readonly string[],
): { uses: NamespaceUse[]; imports: string[] } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const uses: NamespaceUse[] = [];
  const imports: string[] = [];
  const known = new Set(namespaces);
  const hooks = new Set(HOOKS);
  const speak = (namespace: string, via: string) => uses.push({ namespace, file, via });

  /**
   * The namespaces a hook argument, an `ns` option or an `ns` attribute names. The value is read
   * through `as`, parentheses and both arms of a condition; a value that is still not a literal — a
   * variable, a call — cannot be read, and the walk refuses the file rather than guess.
   */
  const named = (node: ts.Node, via: string) => {
    if (
      ts.isAsExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isSatisfiesExpression(node)
    ) {
      named(node.expression, via);
      return;
    }
    if (ts.isConditionalExpression(node)) {
      named(node.whenTrue, via);
      named(node.whenFalse, via);
      return;
    }
    if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) named(element, via);
      return;
    }
    if (node.kind === ts.SyntaxKind.NullKeyword || node.getText(source) === "undefined") return;
    if (ts.isObjectLiteralExpression(node)) return;
    if (!ts.isStringLiteralLike(node)) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      throw new Error(
        `${file}:${line + 1}: the namespace given to ${via} is not a literal (${node.getText(source)}) — the entrance walk cannot read it`,
      );
    }
    if (known.has(node.text)) speak(node.text, via);
  };

  /**
   * A key that carries its namespace, wherever the string sits: an argument, a table, a branch, JSX,
   * the head of a template or of a concatenation (`"ns:" + key`).
   */
  const prefixed = (value: string, via: string) => {
    const prefix = /^([A-Za-z]+):(?:\S|$)/.exec(value)?.[1];
    if (prefix !== undefined && known.has(prefix)) speak(prefix, via);
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier !== undefined && ts.isStringLiteral(specifier)) {
        if (!isTypeOnly(node)) imports.push(specifier.text);
        // A hook imported under another name is still the hook.
        addImportedHooks(node, specifier, hooks);
      }
      // The module specifier is a string too, and never a key.
      return;
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [specifier] = node.arguments;
        if (specifier !== undefined && ts.isStringLiteralLike(specifier))
          imports.push(specifier.text);
        return;
      }
      const callee = node.expression.getText(source);
      if (hooks.has(callee)) {
        const [namespace] = node.arguments;
        if (namespace === undefined) speak("common", `${callee}()`);
        else named(namespace, `${callee}(…)`);
      }
      if (/(^|\.)getFixedT$/.test(callee)) {
        const [, namespace] = node.arguments;
        if (namespace !== undefined) named(namespace, `${callee}(…)`);
      }
    }
    if (
      (ts.isPropertyAssignment(node) || ts.isJsxAttribute(node)) &&
      node.name.getText(source) === "ns" &&
      node.initializer !== undefined &&
      !isInitOption(node)
    ) {
      const value =
        ts.isJsxExpression(node.initializer) && node.initializer.expression !== undefined
          ? node.initializer.expression
          : node.initializer;
      named(value, "ns");
    }
    // `{ ns }` hands over a variable: the same refusal as `{ ns: NS }`.
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === "ns") named(node.name, "ns");
    if (ts.isStringLiteralLike(node)) prefixed(node.text, `"${node.text}"`);
    if (ts.isTemplateExpression(node)) prefixed(node.head.text, `\`${node.head.text}…\``);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { uses, imports };
}

export function walkNamespaces(options: {
  appDir: string;
  entries: readonly string[];
  namespaces: readonly string[];
  read?: (file: string) => string;
}): { uses: NamespaceUse[]; files: string[]; importers: Map<string, string[]> } {
  const read = options.read ?? ((file: string) => readFileSync(file, "utf8"));
  const seen = new Set<string>();
  const queue = options.entries.map((entry) => join(options.appDir, entry));
  const uses: NamespaceUse[] = [];
  const importers = new Map<string, string[]>();
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const found = namespacesSpokenIn(file, read(file), options.namespaces);
    uses.push(...found.uses);
    for (const specifier of found.imports) {
      const target = resolveImport(options.appDir, file, specifier);
      if (target === null) continue;
      importers.set(target, [...(importers.get(target) ?? []), file]);
      queue.push(target);
    }
  }
  return { uses, files: [...seen].sort(), importers };
}
