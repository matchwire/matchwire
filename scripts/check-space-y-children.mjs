// Guard for Tailwind's `space-y-*` / `space-x-*` against zero-margin children —
// the exit-code gate `pnpm space-y:check` / CI runs.
//
// MECHANISM. Tailwind v4 renders `space-y-N` as
// `:where(& > :not(:last-child)) { margin-block-end: … }`. `:where()` has
// specificity 0, so a direct child carrying `m-0` (specificity 0,1,0) in the
// same `@layer utilities` wins and the gap collapses to 0px. Under preflight
// (`* { margin: 0 }` in `@layer base`) a zero-margin utility on a child adds
// nothing on its own — its ONLY observable effect is to cancel an ancestor's
// `space-*`. So the rule is one sentence with no position clause: a direct JSX
// child of a `space-y-*` element never carries `m-0`, `my-0` or `mb-0`
// (`space-x-*`: `m-0`, `mx-0`, `mr-0`). Whether the child is last today, or the
// next sibling happens to carry its own `mt-*`, is not read — conditional
// rendering reorders siblings, and a rule that depends on order is a rule
// that is true only for one seed. Design canon: docs/design/README.md §10.
//
// READER. The scan set is a standing walk (`readdirRecursive` over the app
// root, `.tsx` only, `.test.tsx` excluded); the source is read by the
// TypeScript parser through the shared `parseSource` (ADR-0190) — never by a
// line regex, because parent/child is a JSX STRUCTURE and the "within 4 lines"
// heuristic this guard replaces undercounted by a third.
//
// REACH — what this guard resolves, and what it cannot see. A child's class
// list is assembled from: a string-literal `className`, a template literal's
// literal parts, every string literal inside a `className={…}` expression
// (`cn(...)`, ternaries), a module-level string constant of the same file, a
// named `export const` string constant reached through a RELATIVE import, and
// — when the child is a capitalised component declared in the same file or
// reached through a relative import — the `className` of the first JSX root
// that component returns (a fragment root contributes each element it
// renders). Children rendered through `{cond ? <A/> : null}`,
// `{cond && <A/>}`, `{cond ?? <A/>}` and `{xs.map(() => <li/>)}` are expanded.
// Variant prefixes and the important marker are stripped before a token is
// compared (`sm:mb-0`, `!m-0`, `mb-0!` all count; `-space-y-2` is a parent).
// NOT seen, by construction: a component whose root is not a JSX element in
// its own body (a hook-built tree, JSX held in a variable, a `children` prop
// passed through, `Form` and other library components), a component that
// takes its root class from props, a component reached through a non-relative
// specifier, a barrel re-export or a default-exported function declaration, a
// constant in a `.ts` module, the dynamic `${}` parts of a template (an
// interpolated string constant is resolved like any identifier), an
// arbitrary value (`mb-[0px]`, `[margin-bottom:0]`) and an inline `style`.
// Those children are simply not counted — this is a floor, and the test pins
// the floor so a future reader cannot mistake "0 findings" for "0
// occurrences".
//
// NO ALLOWLIST, NO RATCHET. The tree was made clean in the same change that
// placed the guard, so the only accepted count is zero.
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseSource } from "./js-source-view.mjs";
import { readFileIfPresent, readdirRecursive, statIfPresent } from "./sweep-fs.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Repo-root-relative directory the standing walk covers (posix separators). */
export const SCAN_ROOT = "apps/web/app";

/** The parent utility per axis, and the child utilities that cancel it. */
export const AXES = Object.freeze({
  y: Object.freeze({ parent: /^-?space-y-(?!reverse$)[\w.]+$/, zero: ["m-0", "my-0", "mb-0"] }),
  x: Object.freeze({ parent: /^-?space-x-(?!reverse$)[\w.]+$/, zero: ["m-0", "mx-0", "mr-0"] }),
});

/** A capitalised name is what makes a declaration or a JSX tag a component. */
const COMPONENT_NAME = /^[A-Z]/;

/**
 * A class token reduced to its bare utility: named variant prefixes (`sm:`,
 * `dark:`, `group-hover:`) and the important marker (`!mb-0`, `mb-0!`) are
 * stripped, because under any of them the cancelled gap is still a cancelled
 * gap. A selector variant (`[&>*]:`, `*:`, `[&_p]:`) is NOT stripped — it
 * aims the utility at descendants, not at the child itself — and an
 * arbitrary value (`mb-[0px]`, `[margin-bottom:0]`) is a declared floor, not
 * a spelling this guard reads.
 */
export function bareUtility(token) {
  return token
    .replace(/^(?:[\w-]+:)+/, "")
    .replace(/^!/, "")
    .replace(/!$/, "");
}

const isTestFile = (path) => path.endsWith(".test.tsx");

/**
 * Every `.tsx` under the scan root except test files, sorted, repo-root-
 * relative with posix separators. The walk is the enumeration; nothing else
 * scopes it.
 */
export function listScanFiles(root) {
  const base = join(root, SCAN_ROOT);
  const files = [];
  for (const entry of readdirRecursive(base)) {
    const rel = `${SCAN_ROOT}/${String(entry).split("\\").join("/")}`;
    if (!rel.endsWith(".tsx") || isTestFile(rel)) continue;
    const stats = statIfPresent(join(root, rel));
    if (stats === null || !stats.isFile()) continue;
    files.push(rel);
  }
  return files.sort();
}

// --- class-list resolution ---------------------------------------------------------

/** Every literal string inside a node (templates by their literal parts). */
function literalStrings(node, acc = []) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) acc.push(node.text);
  else if (ts.isTemplateExpression(node)) {
    acc.push(node.head.text);
    for (const span of node.templateSpans) acc.push(span.literal.text);
  }
  // `forEachChild` stops at the first callback that returns a truthy value, so
  // the recursion must not hand its accumulator back through the callback.
  ts.forEachChild(node, (child) => {
    literalStrings(child, acc);
  });
  return acc;
}

class Program {
  constructor(root) {
    this.root = root;
    /** rel path → module record, or null when the file vanished mid-sweep */
    this.modules = new Map();
  }

  module(rel) {
    if (this.modules.has(rel)) return this.modules.get(rel);
    const text = readFileIfPresent(join(this.root, rel));
    let mod = null;
    if (text !== null) {
      mod = {
        rel,
        sourceFile: parseSource(text, rel),
        consts: new Map(),
        components: new Map(),
        imports: null,
      };
      this.modules.set(rel, mod);
      this.index(mod);
    }
    this.modules.set(rel, mod);
    return mod;
  }

  /** Module-level string constants and capitalised components declared in a module. */
  index(mod) {
    for (const statement of mod.sourceFile.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
          const init = declaration.initializer;
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            if (COMPONENT_NAME.test(declaration.name.text))
              mod.components.set(declaration.name.text, this.rootClassOf(mod, init.body));
          } else mod.consts.set(declaration.name.text, literalStrings(init).join(" "));
        }
      } else if (
        ts.isFunctionDeclaration(statement) &&
        statement.name !== undefined &&
        COMPONENT_NAME.test(statement.name.text) &&
        statement.body !== undefined
      ) {
        mod.components.set(statement.name.text, this.rootClassOf(mod, statement.body));
      }
    }
  }

  /**
   * The class lists of the elements a component contributes to its parent: the
   * first JSX root the function body returns, or — when that root is a
   * fragment — every element the fragment renders, since each of those is a
   * direct child of whatever the component is placed in. A return that is not a
   * JSX element (`return null`) is passed over, and a function declared inside
   * the body is not entered: its returns are not the component's. Null when the
   * component returns no JSX element at all.
   */
  rootClassOf(mod, body) {
    const rootsOf = (expression) => {
      if (ts.isParenthesizedExpression(expression)) return rootsOf(expression.expression);
      if (ts.isJsxElement(expression)) return [expression.openingElement];
      if (ts.isJsxSelfClosingElement(expression)) return [expression];
      if (ts.isJsxFragment(expression)) {
        const elements = [];
        for (const child of expression.children) childElements(child, elements);
        return elements.map((e) => (ts.isJsxElement(e) ? e.openingElement : e));
      }
      return null;
    };
    const classesOf = (opens) => opens.map((open) => this.classOf(mod, open) ?? "");
    if (!ts.isBlock(body)) {
      const opens = rootsOf(body);
      return opens === null ? null : classesOf(opens);
    }
    let found = null;
    const visit = (node) => {
      if (found !== null) return;
      if (ts.isReturnStatement(node) && node.expression !== undefined) {
        const opens = rootsOf(node.expression);
        if (opens !== null) found = classesOf(opens);
        return;
      }
      if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
    };
    visit(body);
    return found;
  }

  /** Relative-import bindings of a module: local name → { rel, exported name }. */
  importsOf(mod) {
    if (mod.imports !== null) return mod.imports;
    const imports = new Map();
    for (const statement of mod.sourceFile.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        statement.importClause === undefined ||
        !ts.isStringLiteral(statement.moduleSpecifier)
      )
        continue;
      const target = this.resolveRelative(mod.rel, statement.moduleSpecifier.text);
      if (target === null) continue;
      const clause = statement.importClause;
      if (clause.name !== undefined)
        imports.set(clause.name.text, { rel: target, name: "default" });
      if (clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          imports.set(element.name.text, {
            rel: target,
            name: (element.propertyName ?? element.name).text,
          });
        }
      }
    }
    mod.imports = imports;
    return imports;
  }

  resolveRelative(fromRel, specifier) {
    if (!specifier.startsWith(".")) return null;
    const base = join(dirname(fromRel), specifier).split("\\").join("/");
    for (const candidate of [`${base}.tsx`, `${base}/index.tsx`]) {
      const stats = statIfPresent(join(this.root, candidate));
      if (stats?.isFile()) return candidate;
    }
    return null;
  }

  /** A string constant by local name: same module first, then a relative import. */
  constOf(mod, name) {
    const own = mod.consts.get(name);
    if (own !== undefined) return own;
    const binding = this.importsOf(mod).get(name);
    if (binding === undefined) return null;
    const target = this.module(binding.rel);
    return target?.consts.get(binding.name) ?? null;
  }

  /** A component's root class lists by local name (see `rootClassOf`), or null when unresolvable. */
  componentRootOf(mod, name) {
    if (mod.components.has(name)) return mod.components.get(name);
    const binding = this.importsOf(mod).get(name);
    if (binding === undefined) return null;
    const target = this.module(binding.rel);
    if (target === null) return null;
    if (binding.name === "default") {
      const exported = target.sourceFile.statements.find(
        (s) => ts.isExportAssignment(s) && ts.isIdentifier(s.expression),
      );
      return exported === undefined
        ? null
        : (target.components.get(exported.expression.text) ?? null);
    }
    return target.components.get(binding.name) ?? null;
  }

  /** The resolved class list of a JSX opening element, or null when it has no className. */
  classOf(mod, open) {
    const attribute = open.attributes.properties.find(
      (p) => ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === "className",
    );
    if (attribute === undefined || attribute.initializer === undefined) return null;
    const init = attribute.initializer;
    if (ts.isStringLiteral(init)) return init.text;
    if (!ts.isJsxExpression(init) || init.expression === undefined) return "";
    const parts = literalStrings(init.expression);
    const visit = (node) => {
      if (ts.isIdentifier(node)) {
        const value = this.constOf(mod, node.text);
        if (value !== null) parts.push(value);
      }
      ts.forEachChild(node, visit);
    };
    visit(init.expression);
    return parts.join(" ");
  }
}

function expandBinaryBranches(op, node, acc) {
  if (op === ts.SyntaxKind.AmpersandAmpersandToken) renderedElements(node.right, acc);
  else if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
    renderedElements(node.left, acc);
    renderedElements(node.right, acc);
  }
}

function expandCallbacks(node, acc) {
  for (const argument of node.arguments) {
    if (!ts.isArrowFunction(argument) && !ts.isFunctionExpression(argument)) continue;
    if (ts.isBlock(argument.body)) {
      const visit = (inner) => {
        if (ts.isReturnStatement(inner)) renderedElements(inner.expression, acc);
        else if (!ts.isFunctionLike(inner)) ts.forEachChild(inner, visit);
      };
      visit(argument.body);
    } else renderedElements(argument.body, acc);
  }
}

// --- direct-child expansion -----------------------------------------------------

/** The JSX elements an expression can render as direct children (branches and map callbacks expanded). */
function renderedElements(node, acc) {
  if (node === undefined) return acc;
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) acc.push(node);
  else if (ts.isJsxFragment(node)) for (const child of node.children) childElements(child, acc);
  else if (ts.isParenthesizedExpression(node)) renderedElements(node.expression, acc);
  else if (ts.isConditionalExpression(node)) {
    renderedElements(node.whenTrue, acc);
    renderedElements(node.whenFalse, acc);
  } else if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    expandBinaryBranches(op, node, acc);
  } else if (ts.isCallExpression(node)) {
    expandCallbacks(node, acc);
  }
  return acc;
}

function childElements(child, acc) {
  if (ts.isJsxExpression(child)) return renderedElements(child.expression, acc);
  if (ts.isJsxText(child)) return acc;
  return renderedElements(child, acc);
}

const tokensOf = (classes) => classes.split(/\s+/).filter(Boolean).map(bareUtility);
const hasToken = (classes, token) => tokensOf(classes).includes(token);
const hasParent = (classes, parent) => tokensOf(classes).some((t) => parent.test(t));

/**
 * Every direct child of a `space-*` element carrying the axis's zero-margin
 * utility, in file order. `root` is the repository root.
 */
export function checkSpaceChildren(root) {
  const program = new Program(root);
  const findings = [];
  for (const rel of listScanFiles(root)) {
    const mod = program.module(rel);
    if (mod === null) continue;
    const { sourceFile } = mod;
    const lineOf = (node) =>
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const visit = (node) => {
      if (ts.isJsxElement(node)) {
        const parentClass = program.classOf(mod, node.openingElement);
        if (parentClass !== null) {
          for (const [axis, { parent, zero }] of Object.entries(AXES)) {
            if (!hasParent(parentClass, parent)) continue;
            const children = [];
            for (const child of node.children) childElements(child, children);
            for (const child of children) {
              const open = ts.isJsxElement(child) ? child.openingElement : child;
              const tag = open.tagName.getText(sourceFile);
              // The child's own class list first; a component's root class
              // only when the child itself is clean, so `via` names the file
              // that has to change.
              const ownClass = program.classOf(mod, open) ?? "";
              let childClass = ownClass;
              let token = zero.find((t) => hasToken(ownClass, t));
              let via = null;
              const shouldReadComponentRoot =
                token === undefined && COMPONENT_NAME.test(tag) && !tag.includes(".");
              if (shouldReadComponentRoot) {
                for (const rootClass of program.componentRootOf(mod, tag) ?? []) {
                  token = zero.find((t) => hasToken(rootClass, t));
                  if (token === undefined) continue;
                  childClass = rootClass;
                  via = tag;
                  break;
                }
              }
              if (token === undefined) continue;
              findings.push({
                file: rel,
                line: lineOf(open),
                axis,
                parentLine: lineOf(node),
                parentTag: node.openingElement.tagName.getText(sourceFile),
                parentClass,
                childTag: tag,
                childClass: childClass.trim(),
                token,
                via,
              });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return findings;
}

function main() {
  const findings = checkSpaceChildren(process.argv[2] ?? REPO_ROOT);
  if (findings.length === 0) {
    console.log(
      `space-y:check ok — no zero-margin utility on a direct child of space-y/space-x under ${SCAN_ROOT}`,
    );
    return;
  }
  for (const f of findings) {
    const where = f.via === null ? `<${f.childTag}>` : `the root of <${f.childTag}>`;
    console.error(
      `${f.file}:${f.line} <${f.parentTag} class="${f.parentClass}"> (line ${f.parentLine}) has ${where} as a direct child carrying \`${f.token}\`, which cancels the space-${f.axis} gap (child class="${f.childClass}")`,
    );
  }
  console.error(`space-y:check — ${findings.length} finding(s)`);
  process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
