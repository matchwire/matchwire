import ts from "typescript";
import type { SourceFile } from "./choke-write-coverage";

/**
 * DB-free erasure-door caller seat: the coverage-gate pattern
 * (`choke-write-coverage.ts` ADR-0101) applied to the canon's deletion rule.
 * Account deletion is, with accepting the terms of service, one of the
 * two acts only the person on the screen performs (docs/product-canon.md §5),
 * so the execution sources allowed to reference the deletion doors
 * (`erasePerson`, `deleteCandidateAccount`, and the inner sweep
 * `deletePerson`) are a closed set: the choke module, its composer, the
 * package barrel, and the two web data tabs. {@link ERASURE_DOOR_CALLERS}
 * declares that set; the unit test sweeps every apps+packages execution
 * source (`isSweepTarget`'s scope) and pins the measured referrers to the
 * declaration BY IDENTITY — a new caller (an MCP tool, a REST route, a job)
 * and a declared path that stopped referencing the door both go red under
 * `pnpm test`, the PR gate, with no database.
 *
 * Why a parser and not a regex: the three door names appear in prose comments
 * across a dozen modules (`avatar.server.ts`, `org-signup.ts`, `telemetry.ts`,
 * …), and a text match cannot tell prose from a call. A raw `\b<name>\b`
 * pre-filter bounds the set of files worth parsing — a spelled-out name is
 * always present in the raw text, and a file carrying any escape that can
 * hide a letter (`\u` in an identifier or a string; `\x`, an octal digit or
 * a line continuation in a string) is parsed for every door regardless — and
 * the TypeScript parser then applies ONE mechanical
 * rule over value positions: a node whose whole text is a door spelling is a
 * reference, whether it is an `Identifier` (a call, an import specifier, an
 * aliased `import { erasePerson as x }`, a member access `db.erasePerson`, a
 * shorthand `{ erasePerson }`) or a string literal (`db["erasePerson"]`, a
 * wrapped `db[("erasePerson" as const)]`, a destructuring
 * `const { "erasePerson": x } = db`, a string-named import specifier,
 * `Reflect.get(db, "erasePerson")`, a key held in a `const`). Two shapes are
 * carved out because they cannot reach the function: a property, method,
 * accessor or signature KEY of an object literal, class or interface (a slot,
 * and the registry below is exactly that shape), and anything inside a type
 * node. A comment, or a string carrying other words beside the spelling, is
 * prose and not counted. The rule over-counts on purpose rather than
 * enumerating what reaches the function: a type-only import specifier, an
 * enum member, a local name that happens to match, a JSX attribute value
 * all count (the real tree has none), and the remedy for a legitimate one is
 * to declare its path as a route here — never to loosen the detector.
 * `typescript` stays a devDependency: this module is imported by its test
 * only and is deliberately NOT exported from `src/index.ts` (tsup bundles
 * only that entry), the same footing as
 * `packages/mcp/src/output-schema-provenance.ts`.
 *
 * Known limits (stated, not closed): a spelling assembled at runtime
 * (`mod["erase" + "Person"]`, a template with substitutions) never appears
 * whole in any node, and `packages/db/src/scripts/` and the test harnesses
 * sit outside `isSweepTarget` by that filter's own definition.
 */

export type ErasureDoorSymbol = "deleteCandidateAccount" | "deletePerson" | "erasePerson";

/**
 * The three door verbs, each with the `packages/db/src` module that must
 * export it (liveness pin). `erasePerson` is the transport-facing choke
 * (ADR-0092), `deletePerson` the guardless inner sweep it wraps (fork
 * forbidden, `delete-person.ts`), `deleteCandidateAccount` the candidate
 * realm's single door that composes `erasePerson` (ADR-0219). Keyed by the
 * verb so this module carries each spelling only as a property key — the one
 * shape the sweep below does not count.
 */
export const ERASURE_DOOR_MODULES: Record<ErasureDoorSymbol, string> = {
  deleteCandidateAccount: "candidate-account.ts",
  deletePerson: "delete-person.ts",
  erasePerson: "delete-person.ts",
};

export interface ErasureDoorCaller {
  /** Repo-root-relative POSIX path of an execution source allowed to reference the door. */
  path: string;
  /** Why this path is the person's own route (or the door's own module). */
  why: string;
}

const DELETE_PERSON_MODULE = "packages/db/src/delete-person.ts";
const CANDIDATE_ACCOUNT_MODULE = "packages/db/src/candidate-account.ts";
const DB_BARREL = "packages/db/src/index.ts";

/**
 * The closed set of execution sources that may reference each door, with the
 * reason each one is the person's own route. A new row is argued in review as
 * a new screen of the person's own — never a tool, a REST route or a job:
 * the canon's deletion rule has no MCP face by design.
 */
export const ERASURE_DOOR_CALLERS: Record<ErasureDoorSymbol, readonly ErasureDoorCaller[]> = {
  deleteCandidateAccount: [
    { path: CANDIDATE_ACCOUNT_MODULE, why: "the candidate door's definition (ADR-0219)" },
    { path: DB_BARREL, why: "the package barrel that re-exports the door" },
    {
      path: "apps/web/app/profile.server.ts",
      why: "the candidate settings modal's data tab (/api/settings-data) — the person closing their own candidate account",
    },
  ],
  deletePerson: [
    {
      path: DELETE_PERSON_MODULE,
      why: "the inner sweep's definition and its one caller, erasePerson's transaction",
    },
    { path: DB_BARREL, why: "the package barrel that re-exports the sweep" },
  ],
  erasePerson: [
    { path: DELETE_PERSON_MODULE, why: "the transport-facing choke's definition (ADR-0092)" },
    {
      path: CANDIDATE_ACCOUNT_MODULE,
      why: "the candidate door composes the choke for a person without an organization seat",
    },
    { path: DB_BARREL, why: "the package barrel that re-exports the choke" },
    {
      path: "apps/web/app/routes/api-org-settings-data.tsx",
      why: "the staff settings modal's data tab (_action=erase-person) — the person erasing themselves",
    },
  ],
};

export interface ErasureDoorViolation {
  /** Repo-root-relative POSIX path of the undeclared referrer. */
  path: string;
  symbol: ErasureDoorSymbol;
  /** 1-based line of the first counted reference in the file. */
  line: number;
}

export function listErasureDoorSymbols(
  registry: Record<ErasureDoorSymbol, readonly ErasureDoorCaller[]> = ERASURE_DOOR_CALLERS,
): ErasureDoorSymbol[] {
  return Object.keys(registry) as ErasureDoorSymbol[];
}

type PropertyKeyOwner =
  | ts.PropertyAssignment
  | ts.PropertySignature
  | ts.PropertyDeclaration
  | ts.MethodDeclaration
  | ts.MethodSignature
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration;

function isPropertyKeyOwner(node: ts.Node): node is PropertyKeyOwner {
  return (
    ts.isPropertyAssignment(node) ||
    ts.isPropertySignature(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isMethodSignature(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function scriptKindOf(path: string): ts.ScriptKind {
  return path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

/**
 * An escape that can spell a name without its letters — `\u` in an identifier
 * or a string, `\x`, an octal digit or a line continuation in a string. A
 * file carrying one is parsed for every door, so the pre-filter stays a bound
 * on the parse set and never a gate on the rule.
 */
const LETTER_HIDING_ESCAPE = /\\(?:u|x|[0-7]|\r|\n|\u2028|\u2029)/;

/**
 * For each door symbol whose spelling occurs in the raw text as a whole word
 * (or every symbol, when the text carries a letter-hiding escape), the
 * 1-based line of the first value-position `Identifier` or string literal
 * whose whole text is that spelling — or nothing when every occurrence was
 * prose, a key or a type. The file is parsed at most once, and only when the
 * raw pre-filter admits it.
 */
function firstReferenceLines(
  source: SourceFile,
  symbols: readonly ErasureDoorSymbol[],
): Map<ErasureDoorSymbol, number> {
  const candidates = LETTER_HIDING_ESCAPE.test(source.content)
    ? [...symbols]
    : symbols.filter((symbol) => new RegExp(`\\b${symbol}\\b`).test(source.content));
  const lines = new Map<ErasureDoorSymbol, number>();
  if (candidates.length === 0) return lines;
  const sourceFile = ts.createSourceFile(
    source.path,
    source.content,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ false,
    scriptKindOf(source.path),
  );
  const wanted = new Set<string>(candidates);
  const record = (text: string, node: ts.Node): void => {
    const symbol = text as ErasureDoorSymbol;
    if (!lines.has(symbol)) {
      lines.set(
        symbol,
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
      );
    }
  };
  const visit = (node: ts.Node): void => {
    // A type carries no runtime reach: `typeof erasePerson`, a literal type
    // `"erasePerson"`, a type reference — none can call the function.
    if (ts.isTypeNode(node)) return;
    // A property, method, accessor or signature KEY names a slot, never the
    // door: `{ erasePerson: … }` or `{ "erasePerson": … }` in an object
    // literal, a class or an interface cannot reach the function (the
    // registry below is exactly that shape). Only the value side is walked —
    // a shorthand `{ erasePerson }` stays a reference, and so does a member
    // ACCESS (`db.erasePerson`), whose name is not a key.
    const hasSlotKey =
      isPropertyKeyOwner(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name));
    if (hasSlotKey) {
      const key = node.name;
      node.forEachChild((child) => {
        if (child !== key) visit(child);
      });
      return;
    }
    // The one rule: a value-position node whose WHOLE text is the spelling.
    const isDoorReference =
      (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && wanted.has(node.text);
    if (isDoorReference) {
      record(node.text, node);
      return;
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return lines;
}

/**
 * The measured referrer set: door symbol → sorted paths whose AST carries at
 * least one counted reference to the symbol. The identity pin compares this to
 * {@link ERASURE_DOOR_CALLERS}; a declared path with no reference is as red as
 * an undeclared one with a reference.
 */
export function listErasureDoorReferrers(
  sources: readonly SourceFile[],
  symbols: readonly ErasureDoorSymbol[] = listErasureDoorSymbols(),
): Record<ErasureDoorSymbol, string[]> {
  const referrers = Object.fromEntries(symbols.map((symbol) => [symbol, [] as string[]])) as Record<
    ErasureDoorSymbol,
    string[]
  >;
  for (const source of sources) {
    for (const symbol of firstReferenceLines(source, symbols).keys()) {
      referrers[symbol].push(source.path);
    }
  }
  for (const symbol of symbols) referrers[symbol].sort();
  return referrers;
}

/**
 * Sweep `sources` for a counted reference to a door symbol from a path the
 * registry does not declare for it. One violation per (path, symbol), at the
 * first reference's line. Empty result = every referrer is a declared route.
 */
export function findErasureDoorViolations(
  sources: readonly SourceFile[],
  registry: Record<ErasureDoorSymbol, readonly ErasureDoorCaller[]> = ERASURE_DOOR_CALLERS,
): ErasureDoorViolation[] {
  const symbols = listErasureDoorSymbols(registry);
  const declared = new Map<ErasureDoorSymbol, Set<string>>(
    symbols.map((symbol) => [symbol, new Set(registry[symbol].map((caller) => caller.path))]),
  );
  const violations: ErasureDoorViolation[] = [];
  for (const source of sources) {
    for (const [symbol, line] of firstReferenceLines(source, symbols)) {
      if (declared.get(symbol)?.has(source.path)) continue;
      violations.push({ path: source.path, symbol, line });
    }
  }
  return violations.sort(
    (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.symbol.localeCompare(b.symbol),
  );
}
