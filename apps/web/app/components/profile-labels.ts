import type { EmploymentType } from "@matchwire/schema";
import type { TFunction } from "i18next";

/**
 * Profile-specific employment-type vocabulary. Job postings intentionally own
 * separate wording; profile TEMPORARY uses the contract-employee label. Values
 * live only in the `profile` catalog.
 */
export const EMPLOYMENT_TYPE_ORDER = [
  "FULL_TIME",
  "PART_TIME",
  "CONTRACTOR",
  "TEMPORARY",
  "INTERN",
] as const satisfies readonly EmploymentType[];

export function profileEmploymentTypeLabels(t: TFunction): Record<EmploymentType, string> {
  return {
    FULL_TIME: t("profile:employmentType.fullTime"),
    PART_TIME: t("profile:employmentType.partTime"),
    CONTRACTOR: t("profile:employmentType.contractor"),
    TEMPORARY: t("profile:employmentType.temporary"),
    INTERN: t("profile:employmentType.intern"),
  } satisfies Record<EmploymentType, string>;
}
