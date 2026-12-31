/**
 * DB-free SECURITY DEFINER lint using the coverage-gate pattern
 * (`erasure-coverage.ts` ADR-0092,
 * `choke-write-coverage.ts` ADR-0101) applied to migration SQL: every
 * `SECURITY DEFINER` statement in the `.sql` files under `packages/db/`
 * (today `drizzle/` and `paradedb/`) must satisfy the convention locked by
 * ADR-0073 and migration 0007 (`resolve_api_credential`):
 *
 * 1. **search_path pinned in the same statement** — `SET search_path = …`
 *    (the recommended pin is `''`, forcing schema-qualified references; any
 *    explicit value satisfies the lint, the point is that resolution is not
 *    left to the caller's search_path).
 * 2. **`REVOKE … ON FUNCTION <name> … FROM PUBLIC` in the same file** —
 *    Postgres grants EXECUTE to PUBLIC on new functions by default; a
 *    definer function must be locked to named roles instead.
 *
 * The unit test enumerates the real migration files and feeds them to the
 * pure detector, so a new non-conforming SECURITY DEFINER function is
 * unmergeable under `pnpm test` (the PR gate) with no database.
 *
 * Known limits: a regex detector, not a SQL
 * parser. Statements are drizzle's `--> statement-breakpoint` chunks; line
 * comments (`-- …`) are stripped before matching, which would also strip a
 * `--` inside a dollar-quoted body. Block comments are NOT stripped (a pin
 * inside one would falsely satisfy the check), and two statements sharing a
 * breakpoint chunk can cross-credit a REVOKE — migration SQL is repo-authored
 * in drizzle's one-statement-per-chunk, line-comment format and
 * review-covered, so these stay documented tradeoffs until they ever bite.
 */

export interface SqlFile {
  /** Package-root-relative POSIX path (used verbatim in violation reports). */
  path: string;
  content: string;
}

export interface SecurityDefinerViolation {
  file: string;
  /** Normalized (unquoted, lowercased, schema-stripped) function name. */
  functionName: string;
  missing: "search_path" | "revoke_public";
}

/** Drizzle's statement separator (itself a line comment — split FIRST). */
const STATEMENT_BREAKPOINT = /-->\s*statement-breakpoint/g;

const SECURITY_DEFINER = /\bSECURITY\s+DEFINER\b/i;
/** Any explicit pin satisfies the lint; the value is a review concern. */
const SEARCH_PATH_PIN = /\bSET\s+search_path\s*=/i;
/** A (possibly schema-qualified, possibly quoted) function identifier. */
const IDENTIFIER = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))*`;
const FUNCTION_DEFINITION = new RegExp(
  String.raw`\b(?:CREATE(?:\s+OR\s+REPLACE)?|ALTER)\s+FUNCTION\s+(${IDENTIFIER})`,
  "i",
);
const REVOKE_FROM_PUBLIC = new RegExp(
  String.raw`\bREVOKE\b[\s\S]*?\bON\s+FUNCTION\s+(${IDENTIFIER})[\s\S]*?\bFROM\s+PUBLIC\b`,
  "i",
);

/** Reported when a SECURITY DEFINER statement defies name extraction. */
export const UNRESOLVED_FUNCTION_NAME = "(unresolved)";

function stripLineComments(statement: string): string {
  return statement.replace(/--[^\n]*/g, "");
}

/**
 * Normalize an identifier for matching across quoting/qualification styles:
 * `"public"."resolve_api_credential"` ≡ `public.resolve_api_credential` ≡
 * `resolve_api_credential`. Lowercasing quoted names is a deliberate
 * simplification — migration SQL never relies on case-only distinct names.
 */
function normalizeFunctionName(qualified: string): string {
  const segments = qualified.match(/"[^"]+"|[A-Za-z_][\w$]*/g) ?? [];
  const last = segments[segments.length - 1];
  if (last === undefined) return UNRESOLVED_FUNCTION_NAME;
  return last.replace(/^"|"$/g, "").toLowerCase();
}

function functionsRevokedFromPublic(statements: string[]) {
  const revokedFromPublic = new Set<string>(
    statements
      .map((statement) => statement.match(REVOKE_FROM_PUBLIC)?.[1])
      .filter((name) => name !== undefined)
      .map((name) => normalizeFunctionName(name)),
  );
  return revokedFromPublic;
}

/**
 * Sweep migration SQL files for SECURITY DEFINER statements that miss the
 * ADR-0073 convention. Empty result = every definer function pins its
 * search_path and is revoked from PUBLIC in the same file.
 */
export function findSecurityDefinerViolations(
  files: readonly SqlFile[],
): SecurityDefinerViolation[] {
  const violations: SecurityDefinerViolation[] = [];
  for (const file of files) {
    const statements = file.content.split(STATEMENT_BREAKPOINT).map(stripLineComments);

    // Pass 1: every function revoked from PUBLIC anywhere in this file.
    const revokedFromPublic = functionsRevokedFromPublic(statements);

    // Pass 2: every SECURITY DEFINER statement must satisfy both rules.
    for (const statement of statements) {
      if (!SECURITY_DEFINER.test(statement)) continue;
      const raw = statement.match(FUNCTION_DEFINITION)?.[1];
      // Fail closed: an unextractable name never matches a REVOKE below.
      const functionName =
        raw === undefined ? UNRESOLVED_FUNCTION_NAME : normalizeFunctionName(raw);
      if (!SEARCH_PATH_PIN.test(statement)) {
        violations.push({ file: file.path, functionName, missing: "search_path" });
      }
      if (!revokedFromPublic.has(functionName)) {
        violations.push({ file: file.path, functionName, missing: "revoke_public" });
      }
    }
  }
  return violations.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.functionName.localeCompare(b.functionName) ||
      a.missing.localeCompare(b.missing),
  );
}
