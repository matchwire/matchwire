import type {
  JobBriefLintViolation,
  OrgBriefDefaultsLintViolation,
  ProhibitedTextHit,
} from "@matchwire/schema";
import type { TFunction } from "i18next";

function dedupeLintItems(
  violations: readonly JobBriefLintViolation[],
  seen: Set<string>,
  items: string[],
  t: TFunction,
) {
  for (const violation of violations) {
    const key = `${violation.field} ${violation.expression}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(
      t("jobs:tell.lint.item", {
        field: t(`jobs:tell.lint.field.${violation.field}`),
        expression: violation.expression,
      }),
    );
  }
}

/**
 * The stable prohibited-criteria refusal copy (ADR-0146): a FIXED
 * template plus the writer's own flagged expressions — reproducible for the
 * same document and explanatory enough to rewrite from. Every quoted value is
 * the author's own text, so the quote leaks nothing (the stable-non-leaky
 * oracle rule guards counterparties, not the author). Shared by the tell save
 * and the import apply so both surfaces refuse with byte-identical copy.
 */
export function briefLintRefusalMessage(
  t: TFunction,
  violations: readonly JobBriefLintViolation[],
): string {
  const items: string[] = [];
  const seen = new Set<string>();
  // Dedupe identical field/expression pairs; the fold's deterministic order
  // (canonical field order → text position) carries through untouched.
  dedupeLintItems(violations, seen, items, t);
  return t("jobs:tell.lint.blocked", { violations: items.join(t("jobs:tell.lint.joiner")) });
}

/**
 * The same stable template for the org-defaults editor: the fixed
 * frame plus each flagged row's CATEGORY label and the author's own flagged
 * expression — the org document has no field axis, its rows have categories.
 */
export function orgDefaultsLintRefusalMessage(
  t: TFunction,
  violations: readonly OrgBriefDefaultsLintViolation[],
): string {
  const items: string[] = [];
  const seen = new Set<string>();
  for (const violation of violations) {
    const key = `${violation.category} ${violation.expression}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(
      t("company:companyTell.lint.item", {
        category: t(`company:companyTell.category.${violation.category}`),
        expression: violation.expression,
      }),
    );
  }
  return t("company:companyTell.lint.blocked", {
    violations: items.join(t("company:companyTell.lint.joiner")),
  });
}

/**
 * The same stable template for the job-conditions section: the fixed frame plus the staff's own
 * flagged expressions, deduped. A condition row has neither a field nor a category axis, so the item quotes
 * the expression alone (`ProhibitedTextHit.category` is the protected-attribute category — a different
 * vocabulary from the org document's row categories, never a label here). A `prohibited_criteria` refusal
 * with NO hits is the classifier's own `protected` answer: the frame's second sentence stands alone, with
 * nothing to quote.
 */
export function jobConditionsLintRefusalMessage(
  t: TFunction,
  hits: readonly ProhibitedTextHit[],
): string {
  if (hits.length === 0) return t("jobs:conditions.lint.blockedByClassifier");
  const items: string[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (seen.has(hit.expression)) continue;
    seen.add(hit.expression);
    items.push(t("jobs:conditions.lint.item", { expression: hit.expression }));
  }
  return t("jobs:tell.lint.blocked", { violations: items.join(t("jobs:tell.lint.joiner")) });
}
