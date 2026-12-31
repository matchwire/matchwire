import ts from "typescript";

/**
 * DB-free outputSchema provenance sweep: the coverage-gate
 * pattern (`choke-write-coverage.ts` ADR-0101) applied to the tool-output
 * convention (`tool.ts`: "outputSchema derived from `@matchwire/schema`,
 * never hand-rolled"): every `defineTool({ outputSchema: … })` expression is
 * statically parsed, and every root identifier it references must be either
 * a pure `z` structural combinator ({@link Z_STRUCTURAL_COMBINATORS}) or a
 * named import from `@matchwire/schema`. A same-file top-level `const`
 * (e.g. a shared shape like `postingRecordShape`) is followed transitively —
 * its own initializer is held to the same rule.
 *
 * This is a REGRESSION GUARD, not a proof: provenance is
 * not expressible in the type system (a branded helper only proves the helper
 * was called, not where the shape came from), and the sweep cannot see
 * through aliased imports or dynamic construction. What it catches cheaply is
 * a domain shape imported from outside
 * `@matchwire/schema`, or a hand-written named shape, silently becoming a
 * tool's output contract. Runs under `pnpm test` — the PR gate — with no
 * database. `typescript` stays a devDependency: this module is imported by
 * its test only and is deliberately NOT exported from `src/index.ts` (tsup
 * bundles that entry and `src/tool-error-envelope.ts`, and neither reaches it).
 */

/**
 * The `z.<member>` roots allowed inside an `outputSchema` expression: pure
 * structural/primitive combinators — the envelope around `@matchwire/schema`
 * contracts that tool.ts's convention has always permitted (`z.object`,
 * `z.array(jobSchema)`, `z.boolean().describe(…)`, …). A new legitimate
 * combinator joins this list in review, exactly like a new choke-point owner;
 * escape hatches (`z.custom`, `z.any`, `z.unknown`, `z.lazy`) stay out — an
 * output contract needs a real schema.
 */
/**
 * The pagination-convention output fragments live in `./pagination`, the
 * ONE shared home of the list-tool wire fragments, and its `nextCursorOutput`
 * is itself a nullable `z.string()` with its author declared (`writtenBy`), so a tool
 * referencing it keeps the convention rather than hand-rolling a shape. Only
 * the enumerated names are allowed — a new fragment joins in review.
 */
const PAGINATION_OUTPUT_FRAGMENTS: ReadonlySet<string> = new Set(["nextCursorOutput"]);

export const Z_STRUCTURAL_COMBINATORS: ReadonlySet<string> = new Set([
  "array",
  "boolean",
  "enum",
  "int",
  "iso",
  "literal",
  "null",
  "number",
  "object",
  "record",
  "strictObject",
  "string",
  "tuple",
  "union",
  "uuid",
]);

export interface ToolSourceFile {
  /** Repo-root-relative POSIX path (reporting only). */
  path: string;
  content: string;
}

interface OutputSchemaProvenanceViolation {
  file: string;
  /** The tool's declared `name`, or `(unnamed tool)`. */
  tool: string;
  /** The offending root reference, e.g. `z.custom` or `handRolledShape`. */
  identifier: string;
  /** 1-based line of the reference in its file. */
  line: number;
}

export interface OutputSchemaProvenanceSweep {
  /** defineTool calls with an `outputSchema` property that were checked. */
  toolsChecked: number;
  /** Empty = every outputSchema root is schema-imported or an allowed `z` combinator. */
  violations: OutputSchemaProvenanceViolation[];
}

/**
 * Sweep scope: `packages/mcp/src` production sources only. Deliberately FLAT
 * (no subdirectories) — every tool file lives directly in `src/` today, and
 * the `toolsChecked` floor in the test catches a mass migration; a tool file
 * moved into a subdirectory must widen this pattern with it.
 */
export function isToolSweepTarget(path: string): boolean {
  if (!/^packages\/mcp\/src\/[^/]+\.ts$/.test(path)) return false;
  return !/\.test\.ts$/.test(path);
}

interface FileBindings {
  /** Named imports from `@matchwire/schema`. */
  schemaImports: Set<string>;
  /** Named imports from `./pagination` limited to {@link PAGINATION_OUTPUT_FRAGMENTS}. */
  paginationImports: Set<string>;
  /** Top-level `const`/`let`/`var` name → initializer (followed transitively). */
  localInitializers: Map<string, ts.Expression>;
}

function collectSchemaImports(statement: ts.Statement, schemaImports: Set<string>) {
  if (
    ts.isImportDeclaration(statement) &&
    ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.moduleSpecifier.text === "@matchwire/schema" &&
    statement.importClause?.namedBindings !== undefined &&
    ts.isNamedImports(statement.importClause.namedBindings)
  ) {
    for (const element of statement.importClause.namedBindings.elements) {
      schemaImports.add(element.name.text);
    }
  }
}

function collectPaginationImports(statement: ts.Statement, paginationImports: Set<string>) {
  if (
    ts.isImportDeclaration(statement) &&
    ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.moduleSpecifier.text === "./pagination" &&
    statement.importClause?.namedBindings !== undefined &&
    ts.isNamedImports(statement.importClause.namedBindings)
  ) {
    for (const element of statement.importClause.namedBindings.elements) {
      if (PAGINATION_OUTPUT_FRAGMENTS.has(element.name.text)) {
        paginationImports.add(element.name.text);
      }
    }
  }
}

function collectLocalInitializers(
  statement: ts.Statement,
  localInitializers: Map<string, ts.Expression>,
) {
  if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
        localInitializers.set(declaration.name.text, declaration.initializer);
      }
    }
  }
}

function collectFileBindings(sourceFile: ts.SourceFile): FileBindings {
  const schemaImports = new Set<string>();
  const paginationImports = new Set<string>();
  const localInitializers = new Map<string, ts.Expression>();
  for (const statement of sourceFile.statements) {
    collectSchemaImports(statement, schemaImports);
  }
  for (const statement of sourceFile.statements) {
    collectPaginationImports(statement, paginationImports);
  }
  for (const statement of sourceFile.statements) {
    collectLocalInitializers(statement, localInitializers);
  }
  return { schemaImports, paginationImports, localInitializers };
}

/** A root value reference inside an outputSchema expression. */
interface RootReference {
  identifier: ts.Identifier;
}

/**
 * Collect the ROOT identifiers an expression references as values: the
 * leftmost base of every access/call chain, object-literal initializers,
 * spreads, and shorthand properties. Member names (`.describe`, `.shape`)
 * and property keys are structure, not references, and are skipped.
 */
function collectRootReferences(node: ts.Node, out: RootReference[]): void {
  if (ts.isIdentifier(node)) {
    out.push({ identifier: node });
    return;
  }
  if (ts.isPropertyAccessExpression(node)) {
    collectRootReferences(node.expression, out);
    return;
  }
  if (ts.isElementAccessExpression(node)) {
    collectRootReferences(node.expression, out);
    collectRootReferences(node.argumentExpression, out);
    return;
  }
  if (ts.isCallExpression(node)) {
    collectRootReferences(node.expression, out);
    for (const argument of node.arguments) collectRootReferences(argument, out);
    return;
  }
  if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (ts.isPropertyAssignment(property)) {
        // A computed key ([foo]: …) is a value reference; a plain key is not.
        if (ts.isComputedPropertyName(property.name)) {
          collectRootReferences(property.name.expression, out);
        }
        collectRootReferences(property.initializer, out);
      } else if (ts.isShorthandPropertyAssignment(property)) {
        out.push({ identifier: property.name });
      } else if (ts.isSpreadAssignment(property)) {
        collectRootReferences(property.expression, out);
      }
      // Method/accessor declarations would fall through — none are legal in
      // a ZodRawShape literal, and the fallback below never sees them.
    }
    return;
  }
  if (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isParenthesizedExpression(node)
  ) {
    collectRootReferences(node.expression, out);
    return;
  }
  // Everything else (array literals, template strings, binary/conditional
  // expressions, arrow bodies, …): recurse structurally so no value
  // reference escapes. Type nodes carry no runtime provenance and literals
  // carry no identifiers, so over-visiting is harmless.
  node.forEachChild((child) => collectRootReferences(child, out));
}

/** The member accessed directly on `z` (e.g. `object` in `z.object({…})`), or undefined for a bare `z`. */
function zMemberOf(zIdentifier: ts.Identifier): string | undefined {
  const parent = zIdentifier.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === zIdentifier) {
    return parent.name.text;
  }
  return undefined;
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/**
 * Check one outputSchema expression (plus any same-file consts it references,
 * transitively) against the provenance rule, appending violations.
 */
function checkOutputSchemaExpression(
  sourceFile: ts.SourceFile,
  file: string,
  tool: string,
  expression: ts.Expression,
  bindings: FileBindings,
  violations: OutputSchemaProvenanceViolation[],
): void {
  const pending: ts.Expression[] = [expression];
  const followedConsts = new Set<string>();
  while (pending.length > 0) {
    const current = pending.pop() as ts.Expression;
    const roots: RootReference[] = [];
    collectRootReferences(current, roots);
    for (const { identifier } of roots) {
      const name = identifier.text;
      if (name === "z") {
        const member = zMemberOf(identifier);
        if (member === undefined || !Z_STRUCTURAL_COMBINATORS.has(member)) {
          violations.push({
            file,
            tool,
            identifier: member === undefined ? "z" : `z.${member}`,
            line: lineOf(sourceFile, identifier),
          });
        }
        continue;
      }
      if (bindings.schemaImports.has(name) || bindings.paginationImports.has(name)) continue;
      const localInitializer = bindings.localInitializers.get(name);
      if (localInitializer !== undefined) {
        if (!followedConsts.has(name)) {
          followedConsts.add(name);
          pending.push(localInitializer);
        }
        continue;
      }
      // Imported from anywhere else, or not resolvable at file top level:
      // not provable as `@matchwire/schema` provenance — report it.
      violations.push({ file, tool, identifier: name, line: lineOf(sourceFile, identifier) });
    }
  }
}

/**
 * Sweep `sources` for `defineTool({ …, outputSchema })` expressions whose
 * roots are not `@matchwire/schema` imports or allowed `z` combinators.
 */
export function sweepOutputSchemaProvenance(
  sources: readonly ToolSourceFile[],
): OutputSchemaProvenanceSweep {
  let toolsChecked = 0;
  const violations: OutputSchemaProvenanceViolation[] = [];

  for (const source of sources) {
    const sourceFile = ts.createSourceFile(
      source.path,
      source.content,
      ts.ScriptTarget.Latest,
      /* setParentNodes */ true,
    );
    const bindings = collectFileBindings(sourceFile);

    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "defineTool" &&
        node.arguments.length > 0 &&
        ts.isObjectLiteralExpression(node.arguments[0] as ts.Expression)
      ) {
        const definition = node.arguments[0] as ts.ObjectLiteralExpression;
        let tool = "(unnamed tool)";
        let outputSchema: ts.Expression | undefined;
        for (const property of definition.properties) {
          if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name)) {
            if (property.name.text === "name" && ts.isStringLiteral(property.initializer)) {
              tool = property.initializer.text;
            }
            if (property.name.text === "outputSchema") outputSchema = property.initializer;
          } else if (
            ts.isShorthandPropertyAssignment(property) &&
            property.name.text === "outputSchema"
          ) {
            outputSchema = property.name;
          }
        }
        if (outputSchema !== undefined) {
          toolsChecked += 1;
          checkOutputSchemaExpression(
            sourceFile,
            source.path,
            tool,
            outputSchema,
            bindings,
            violations,
          );
        }
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
  }

  violations.sort(
    (a, b) =>
      a.file.localeCompare(b.file) || a.line - b.line || a.identifier.localeCompare(b.identifier),
  );
  return { toolsChecked, violations };
}
