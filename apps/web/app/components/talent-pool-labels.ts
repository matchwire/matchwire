import type { TFunction } from "i18next";

/**
 * Talent-pool display labels. This module is imported from route components at render time, so it must never
 * touch a `.server` module. Values live in the `candidates` catalog; this module is the t-taking builder
 * (docs/i18n.md conversion recipe ②).
 */

/** Labels target lists, talent pools, and saved-interest pools. */
export function poolKindLabel(t: TFunction, kind: string, jobTitle?: string): string {
  switch (kind) {
    case "target":
      return jobTitle !== undefined && jobTitle !== ""
        ? t("candidates:poolKind.targetWithJob", { jobTitle })
        : t("candidates:poolKind.target");
    case "watchlist":
      return t("candidates:poolKind.watchlist");
    default:
      return t("candidates:poolKind.talentPool");
  }
}

export function poolRefusalLabel(t: TFunction, reason: string): string {
  switch (reason) {
    case "pool_not_found":
      return t("candidates:poolRefusal.pool_not_found");
    case "duplicate_pool_name":
      return t("candidates:poolRefusal.duplicate_pool_name");
    case "job_not_found":
      return t("candidates:poolRefusal.job_not_found");
    case "watchlist_immutable":
      return t("candidates:poolRefusal.watchlist_immutable");
    case "person_not_found":
      return t("candidates:poolRefusal.person_not_found");
    default:
      return t("candidates:poolRefusal.fallback");
  }
}
