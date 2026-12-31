/**
 * String-length tiers for write boundaries (ADR-0153).
 *
 * Storage stays TEXT (Postgres has no perf/size gap between TEXT and
 * VARCHAR(n)); the "no unbounded input" invariant lives at the boundary
 * instead: every boundary `z.string()` carries a `.max()`, defaulting to one
 * of these tiers. All values are engineering ceilings, never UX concepts —
 * they surface only inside length-error copy, never as counters or "limits"
 * in product prose (the `BASICS_SUMMARY_MAX_LENGTH` discipline).
 *
 * Deviation rule: a field whose ceiling cannot be a tier gets its own
 * `<FIELD>_MAX_LENGTH` constant next to its schema, with a docblock stating
 * why the tier does not fit (e.g. `JOB_DESCRIPTION_MAX_LENGTH`).
 */

/** One-line values: identifiers, names, labels, titles, skill/keyword verbatims. */
export const STRING_SHORT_MAX_LENGTH = 256;

/** Mid-length prose: notes, rationales, instructions, bullet-list items. */
export const STRING_MEDIUM_MAX_LENGTH = 1_000;

/** Long free text: message bodies, descriptions. */
export const STRING_LONG_MAX_LENGTH = 10_000;

/** Email addresses — the RFC 5321 practical path ceiling. */
export const EMAIL_MAX_LENGTH = 254;

/** URLs — the de-facto interoperable ceiling. */
export const URL_MAX_LENGTH = 2_048;

/**
 * Human message bodies (scout replies, employer-thread replies) — the LONG
 * tier under a named alias so every reply boundary (MCP tools and the web
 * actions on the same seams) pins the identical ceiling.
 */
export const MESSAGE_BODY_MAX_LENGTH = STRING_LONG_MAX_LENGTH;

/**
 * One write-boundary length rule: a path pattern into the parsed document
 * (`"*"` matches every array index) and the ceiling for the string at that
 * path. Tables of these rules are the single source both for the
 * write-schema refinement and for boundary error copy (path → ceiling
 * lookup), so the two can never drift apart.
 */
export interface StringLimitRule {
  readonly path: ReadonlyArray<string>;
  readonly max: number;
}

/** One concrete over-ceiling string found by {@link stringLimitViolations}. */
export interface StringLimitViolation {
  readonly path: ReadonlyArray<string | number>;
  readonly max: number;
}

/**
 * Walk `value` along each rule's path pattern and report every string that
 * exceeds its ceiling. Non-matching shapes (absent fields, non-arrays,
 * non-strings) are skipped — shape validation is the base schema's job.
 */
export function stringLimitViolations(
  value: unknown,
  rules: ReadonlyArray<StringLimitRule>,
): StringLimitViolation[] {
  const violations: StringLimitViolation[] = [];
  for (const rule of rules) {
    collect(value, rule.path, [], rule.max, violations);
  }
  return violations;
}

function collect(
  value: unknown,
  segments: ReadonlyArray<string>,
  walked: ReadonlyArray<string | number>,
  max: number,
  violations: StringLimitViolation[],
): void {
  if (segments.length === 0) {
    if (typeof value === "string" && value.length > max) {
      violations.push({ path: walked, max });
    }
    return;
  }
  const [head, ...rest] = segments;
  if (head === undefined) return;
  if (head === "*") {
    if (!Array.isArray(value)) return;
    for (const [index, item] of value.entries()) {
      collect(item, rest, [...walked, index], max, violations);
    }
    return;
  }
  const isNonRecordValue = typeof value !== "object" || value === null || Array.isArray(value);
  if (isNonRecordValue) return;
  collect((value as Record<string, unknown>)[head], rest, [...walked, head], max, violations);
}

/**
 * Add one `custom` issue per over-ceiling string — the `superRefine` body
 * shared by every write-boundary schema. Structurally typed so callers pass
 * zod's refinement context without this module importing schema types.
 */
export function addStringLimitIssues(
  context: {
    addIssue: (issue: { code: "custom"; path: Array<string | number>; message: string }) => void;
  },
  value: unknown,
  rules: ReadonlyArray<StringLimitRule>,
): void {
  for (const violation of stringLimitViolations(value, rules)) {
    const field = [...violation.path].reverse().find((segment) => typeof segment === "string");
    context.addIssue({
      code: "custom",
      path: [...violation.path],
      message: `${String(field ?? "value")} must be at most ${violation.max} characters`,
    });
  }
}

function isPatternSegmentMatch(patternSegment: string, segments: string[], index: number) {
  return (
    patternSegment === segments[index] ||
    (patternSegment === "*" && /^\d+$/.test(segments[index] ?? ""))
  );
}

/**
 * Ceiling for a concrete dotted issue path (`"work.0.summary"`), or
 * `undefined` when no rule covers it — how error-copy layers decide that an
 * issue is a length violation and which number to render.
 */
export function stringLimitForPath(
  rules: ReadonlyArray<StringLimitRule>,
  path: string,
): number | undefined {
  const segments = path.split(".");
  return rules.find(
    (rule) =>
      rule.path.length === segments.length &&
      rule.path.every((patternSegment, index) =>
        isPatternSegmentMatch(patternSegment, segments, index),
      ),
  )?.max;
}
