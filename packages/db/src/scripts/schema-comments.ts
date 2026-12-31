import { readFileSync } from "node:fs";
import { escapeIdentifier, escapeLiteral } from "pg";
import ts from "typescript";

/**
 * Read a schema module's own prose — the comments already written above each
 * table and column in `src/schema.ts` — and turn it into `COMMENT ON`
 * statements for the rendered documentation (ADR-0166).
 *
 * The module stays the single source: nothing is transcribed into `.tbls.yml`
 * and nothing is spelled twice. Drizzle has no comment API, so the prose is
 * read out of the source text rather than out of the built table objects —
 * which also keeps this reader free of any import of the module it reads.
 *
 * SQL names come from the source too (`uuid("subject_token")`), and the
 * database is the check on them: a comment naming a table or column the
 * migration chain does not have fails the render loudly, and the DB-free
 * sibling test cross-checks the same names against the built tables.
 */

/** One `COMMENT ON` target and the prose to put on it. */
export interface SchemaComment {
  /** Postgres schema — `public` unless the table was declared on a `pgSchema`. */
  schema: string;
  table: string;
  /** Column's SQL name; absent for a table comment. */
  column?: string;
  text: string;
}

/** Section banners (`// ---------`) title a region of the file, not the next declaration. */
const BANNER = /^-{3,}$/;

/** Tool directives are addressed to a linter, not to a reader of the schema. */
const DIRECTIVE = /^(?:@ts-|biome-ignore|eslint-|prettier-|v8 ignore|c8 ignore)/;

/**
 * `|` closes a cell in every Markdown table tbls renders, and it escapes the
 * character in a column row but not in the table index — so a pipe in the
 * prose splits that row into extra columns. The only pipes in the schema's
 * prose enumerate alternatives (`open | fulfilled | declined`), which a slash
 * says just as well.
 */
function withoutTableBreakers(text: string): string {
  return text.replaceAll("|", "/");
}

function startsItsLine(source: string, pos: number): boolean {
  for (let index = pos - 1; index >= 0; index--) {
    const char = source[index];
    if (char === "\n") return true;
    const isNonWhitespace = char !== " " && char !== "\t" && char !== "\r";
    if (isNonWhitespace) return false;
  }
  return true;
}

/** A comment's text, marker characters and per-line asterisks removed. */
function commentLines(source: string, range: ts.CommentRange): string[] {
  const raw = source.slice(range.pos, range.end);
  if (range.kind === ts.SyntaxKind.SingleLineCommentTrivia) {
    return [raw.replace(/^\/\/+/, "").trim()];
  }
  return raw
    .replace(/^\/\*+/, "")
    .replace(/\*+\/$/, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\*+/, "").trim());
}

/**
 * Paragraphs are kept; the line breaks inside one are the module's 100-column
 * wrapping, not the author's, so they collapse into spaces.
 *
 * A kept break is safe everywhere tbls renders a comment: it emits the newline
 * as `<br />`, in the table index and inside a Columns cell alike. `|` is the
 * one character it escapes in the cell but not in the index, which is why that
 * one is substituted above rather than passed through.
 */
function prose(lines: string[]): string {
  const kept = lines.filter((line) => !DIRECTIVE.test(line));
  if (kept.length === 0 || BANNER.test(kept[0] ?? "")) return "";
  return kept
    .join("\n")
    .replaceAll(/\{@link(?:code|plain)?\s+([^}|]+)(?:\|[^}]*)?\}/g, "$1")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replaceAll(/\s+/g, " ").trim())
    .filter((paragraph) => paragraph.length > 0)
    .join("\n\n")
    .trim();
}

/**
 * The comment block sitting directly above `node`, if any. "Directly" is the
 * whole rule: a block separated from the declaration by a blank line is the
 * section banner above it or a note about the neighbouring code, and one that
 * starts mid-line trails the previous line.
 */
function docFor(file: ts.SourceFile, node: ts.Node): string {
  const source = file.getFullText();
  const ranges = ts.getLeadingCommentRanges(source, node.getFullStart()) ?? [];
  const lineOf = (position: number): number => file.getLineAndCharacterOfPosition(position).line;
  let attachedAt = lineOf(node.getStart(file));
  const block: ts.CommentRange[] = [];
  for (const range of [...ranges].reverse()) {
    const lineBelowComment = lineOf(range.end) + 1;
    if (lineBelowComment !== attachedAt || !startsItsLine(source, range.pos)) break;
    block.unshift(range);
    attachedAt = lineOf(range.pos);
  }
  return prose(block.flatMap((range) => commentLines(source, range)));
}

/** The string a call was given as its name: `text("kind").notNull()` → `kind`. */
function declaredName(expression: ts.Expression): string | undefined {
  let node: ts.Node = expression;
  let base: ts.CallExpression | undefined;
  while (true) {
    if (ts.isCallExpression(node)) {
      base = node;
      node = node.expression;
    } else if (ts.isPropertyAccessExpression(node)) {
      node = node.expression;
    } else break;
  }
  // The innermost call is the builder — `uuid(…)`, or `restrictedSchema.table(…)`
  // for a table on its own schema. Anything chained onto it is a modifier, and
  // `.default("open")` would otherwise pass for a name.
  if (base === undefined) return undefined;
  const builder = base.expression;
  const builds =
    ts.isIdentifier(builder) ||
    (ts.isPropertyAccessExpression(builder) && ts.isIdentifier(builder.expression));
  if (!builds) return undefined;
  const first = base.arguments[0];
  return first !== undefined && ts.isStringLiteral(first) ? first.text : undefined;
}

/**
 * SQL column name → prose, in declaration order. Spreads are followed into the
 * shared column groups (`...timestamps`, `...captureColumns`) so a column
 * documented once is documented on every table that takes it, and a property
 * redeclared after a spread wins with its own prose — the same last-one-wins
 * the object literal itself has.
 */
function columnsOf(
  file: ts.SourceFile,
  literal: ts.ObjectLiteralExpression,
  groups: ReadonlyMap<string, ts.ObjectLiteralExpression>,
  into: Map<string, string> = new Map(),
): Map<string, string> {
  for (const property of literal.properties) {
    if (ts.isSpreadAssignment(property) && ts.isIdentifier(property.expression)) {
      const group = groups.get(property.expression.text);
      if (group !== undefined) columnsOf(file, group, groups, into);
      continue;
    }
    if (!ts.isPropertyAssignment(property)) continue;
    const name = declaredName(property.initializer);
    const text = docFor(file, property);
    if (name === undefined) {
      if (text === "") continue;
      throw new Error(
        `${file.fileName}: cannot read the SQL name of documented column \`${property.name.getText(file)}\` — give the column builder an explicit name`,
      );
    }
    into.set(name, text);
  }
  return into;
}

/** Every `COMMENT ON` a schema module's prose asks for, in declaration order. */
export function collectSchemaComments(code: string, fileName = "schema.ts"): SchemaComment[] {
  const file = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true);
  const schemas = new Map<string, string>();
  const groups = new Map<string, ts.ObjectLiteralExpression>();
  const comments: SchemaComment[] = [];

  const declarations = file.statements.filter(ts.isVariableStatement).flatMap((statement) =>
    statement.declarationList.declarations.map((declaration) => ({
      statement,
      declaration,
    })),
  );

  for (const { declaration } of declarations) {
    const initializer = declaration.initializer;
    if (!ts.isIdentifier(declaration.name) || initializer === undefined) continue;
    if (ts.isObjectLiteralExpression(initializer)) {
      groups.set(declaration.name.text, initializer);
      continue;
    }
    if (
      !ts.isCallExpression(initializer) ||
      !ts.isIdentifier(initializer.expression) ||
      initializer.expression.text !== "pgSchema"
    )
      continue;
    const name = declaredName(initializer);
    if (name !== undefined) schemas.set(declaration.name.text, name);
  }

  for (const { statement, declaration } of declarations) {
    const initializer = declaration.initializer;
    if (initializer === undefined || !ts.isCallExpression(initializer)) continue;
    const callee = initializer.expression;
    let schema: string | undefined;
    if (ts.isIdentifier(callee) && callee.text === "pgTable") schema = "public";
    else if (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === "table" &&
      ts.isIdentifier(callee.expression)
    ) {
      schema = schemas.get(callee.expression.text);
    }
    if (schema === undefined) continue;
    const table = declaredName(initializer);
    if (table === undefined) continue;

    const text = docFor(file, statement);
    if (text !== "") comments.push({ schema, table, text: withoutTableBreakers(text) });

    const literal = initializer.arguments[1];
    if (literal === undefined || !ts.isObjectLiteralExpression(literal)) continue;
    for (const [column, columnText] of columnsOf(file, literal, groups)) {
      if (columnText !== "") {
        comments.push({ schema, table, column, text: withoutTableBreakers(columnText) });
      }
    }
  }
  return comments;
}

export function extractSchemaComments(path: string): SchemaComment[] {
  return collectSchemaComments(readFileSync(path, "utf8"), path);
}

/** What a comment is about, for an error message. */
export function commentTarget({ schema, table, column }: SchemaComment): string {
  return column === undefined ? `${schema}.${table}` : `${schema}.${table}.${column}`;
}

export function commentSql(comment: SchemaComment): string {
  const table = `${escapeIdentifier(comment.schema)}.${escapeIdentifier(comment.table)}`;
  const object =
    comment.column === undefined
      ? `TABLE ${table}`
      : `COLUMN ${table}.${escapeIdentifier(comment.column)}`;
  return `COMMENT ON ${object} IS ${escapeLiteral(comment.text)}`;
}
