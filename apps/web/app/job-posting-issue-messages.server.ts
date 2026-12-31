import { JOB_POSTING_STRING_LIMITS, stringLimitForPath } from "@matchwire/schema";
import type { TFunction } from "i18next";

type ContractIssue = {
  code: string;
  path: readonly PropertyKey[];
  message: string;
  params?: Record<string, unknown>;
};

function isCeilingIssue(issue: ContractIssue) {
  return (
    issue.code === "custom" &&
    issue.params?.requiredDetail !== true &&
    issue.params?.skillFoldDuplicate !== true &&
    issue.params?.certificateFoldDuplicate !== true &&
    issue.params?.requiredChannel !== true
  );
}

/**
 * Converts canonical JobPosting issues into locale-resolved wire errors.
 *
 * Required-copy classification is driven by the contract path plus the
 * machine-readable issue code (and, for `custom` issues, the contract's own
 * issue params). The raw Zod message is deliberately ignored so an internal
 * English sentence can never reach the browser response.
 */
export function translateJobPostingIssues(
  t: TFunction,
  issues: ReadonlyArray<ContractIssue>,
): Array<{ path: string; message: string }> {
  return issues.map((issue) => {
    const path = issue.path.map(String).join(".");
    // Write-boundary ceilings arrive as `custom` issues on a ruled path
    // (ADR-0153); resolving them first keeps an over-ceiling title or
    // description from reading as "required". The contract's requiredDetail,
    // skillFoldDuplicate and certificateFoldDuplicate params mark the OTHER
    // custom issues that land on ruled paths (a material's missing
    // other-detail; a fold-duplicate skillRequirements name; a
    // fold-duplicate certificationRequirements name; a contact
    // with neither phone nor email, requiredChannel) so none is misread as
    // a ceiling.
    const ceiling = isCeilingIssue(issue)
      ? stringLimitForPath(JOB_POSTING_STRING_LIMITS, path)
      : undefined;
    if (ceiling !== undefined) {
      return { path, message: t("jobs:editor.error.length", { max: ceiling }) };
    }
    return {
      path,
      message: isRequiredIssue(issue, path)
        ? t("jobs:editor.error.required")
        : t("jobs:editor.error.invalid"),
    };
  });
}

function isRequiredIssue(issue: ContractIssue, path: string): boolean {
  if (
    path === "title" ||
    path === "description" ||
    // The contract-marked required-detail refinement (kind "other" without a
    // detail naming the document) reads as a required field, not an invalid one.
    (issue.code === "custom" && issue.params?.requiredDetail === true) ||
    // A contact naming no channel reads as the phone field being required.
    (issue.code === "custom" && issue.params?.requiredChannel === true)
  )
    return true;
  return (
    issue.code === "invalid_type" &&
    (path === "laborConditions.workingHours.start" || path === "laborConditions.workingHours.end")
  );
}
