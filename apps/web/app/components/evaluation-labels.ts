import type { TFunction } from "i18next";

/**
 * Candidate-evaluation display labels. This module is imported from route components at render time, so it must
 * never touch a `.server` module. Values live in the `candidates` catalog; label lookups are t-taking builders
 * (docs/i18n.md conversion recipe ②).
 */

/** Map typed refusals to user-facing form errors. */
export function evaluationRefusalLabel(t: TFunction, reason: string): string {
  switch (reason) {
    case "person_not_found":
      return t("candidates:evaluationRefusal.person_not_found");
    case "note_too_long":
      // Use the boundary gate's copy so client and server validation agree.
      return t("candidates:candidateDetail.commentTooLong");
    default:
      return t("candidates:evaluationRefusal.fallback");
  }
}
