import {
  type EmploymentType,
  type JobExternalPublicationItemId,
  type JobPosting,
  type JobPostingPublishItemId,
  officeFrequencyIndex,
  type RemoteWork,
  type SalaryRange,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { salaryAmountLabel } from "./salary-labels";
import { formatNumber } from "../lib/intl-format";
import { officeFrequencyRangeLabel } from "./ui/office-frequency-range";

const JPY_PER_MAN_YEN = 10_000;

/**
 * Shared display labels for canonical posting fields. Catalog-backed builders receive the request-locale `t`
 * (docs/i18n.md conversion recipe ②). Option builders and publish-item labels live here because editor,
 * preview, and job-room surfaces all consume them.
 */

export function employmentTypeOptions(t: TFunction): ReadonlyArray<[EmploymentType, string]> {
  return [
    ["FULL_TIME", t("jobs:employmentType.FULL_TIME")],
    ["PART_TIME", t("jobs:employmentType.PART_TIME")],
    ["CONTRACTOR", t("jobs:employmentType.CONTRACTOR")],
    ["TEMPORARY", t("jobs:employmentType.TEMPORARY")],
    ["INTERN", t("jobs:employmentType.INTERN")],
  ];
}

export function remoteWorkOptions(t: TFunction): ReadonlyArray<[RemoteWork, string]> {
  return [
    ["none", t("jobs:editor.remote.none")],
    ["hybrid", t("jobs:editor.remote.hybrid")],
    ["full", t("jobs:editor.remote.full")],
  ];
}

export function employmentTypeLabel(t: TFunction, value: string): string {
  return new Map<string, string>(employmentTypeOptions(t)).get(value) ?? value;
}

/**
 * One-line work-arrangement label. Office frequency reuses the candidate-side
 * range formatter; office-leaning and remote-only ranges stand alone, while
 * middle ranges receive contextual copy. Without a range, fall back to the
 * three-value remote label. Neither value means undisclosed and returns null.
 */
export function officeFrequencyJobLabel(
  t: TFunction,
  posting: Pick<JobPosting, "officeFrequency" | "remote">,
): string | null {
  const range = posting.officeFrequency;
  if (range !== undefined) {
    const label = officeFrequencyRangeLabel(t, range);
    const min = officeFrequencyIndex(range.min);
    const max = officeFrequencyIndex(range.max);
    return min >= 4 || max <= 0 ? label : t("jobs:brief.officeInLabel", { range: label });
  }
  if (posting.remote !== undefined) {
    const remoteLabel = new Map<string, string>(remoteWorkOptions(t)).get(posting.remote);
    return remoteLabel ?? posting.remote;
  }
  return null;
}

/** Labels for the twelve statutory publish-readiness checks. */
export function publishItemLabels(t: TFunction): Record<JobPostingPublishItemId, string> {
  return {
    work_content: t("jobs:edit.publishItem.work_content"),
    employer_name: t("jobs:edit.publishItem.employer_name"),
    wage: t("jobs:edit.publishItem.wage"),
    job_location_code: t("jobs:edit.publishItem.job_location_code"),
    place_of_work: t("jobs:edit.publishItem.place_of_work"),
    place_of_work_change_scope: t("jobs:edit.publishItem.place_of_work_change_scope"),
    work_scope_change: t("jobs:edit.publishItem.work_scope_change"),
    contract_period: t("jobs:edit.publishItem.contract_period"),
    probation: t("jobs:edit.publishItem.probation"),
    working_hours: t("jobs:edit.publishItem.working_hours"),
    social_insurance: t("jobs:edit.publishItem.social_insurance"),
    smoking_policy: t("jobs:edit.publishItem.smoking_policy"),
  } satisfies Record<JobPostingPublishItemId, string>;
}

/**
 * Labels for the seven external-publication readiness items (the recruiting
 * entity's disclosure items plus the Japan work-location condition) — literal
 * keys so the i18n extractor sees every arm.
 */
export function externalPublishItemLabels(
  t: TFunction,
): Record<JobExternalPublicationItemId, string> {
  return {
    employer_name: t("jobs:externalPublication.item.employer_name"),
    employer_address: t("jobs:externalPublication.item.employer_address"),
    employer_contact: t("jobs:externalPublication.item.employer_contact"),
    work_content: t("jobs:externalPublication.item.work_content"),
    place_of_work: t("jobs:externalPublication.item.place_of_work"),
    wage: t("jobs:externalPublication.item.wage"),
    japan_work_location: t("jobs:externalPublication.item.japan_work_location"),
  } satisfies Record<JobExternalPublicationItemId, string>;
}

/**
 * The external-publication choke's typed refusals as the section's Banner
 * text. `job_not_found` is the route gate's own answer (an invisible job) and
 * reads as the generic invalid submission — no oracle about the job.
 */
export type ExternalPublicationRefusalReason =
  | "job_not_found"
  | "job_not_published"
  | "invalid_instant"
  | "original_date_changed"
  | "version_ceiling"
  | "authority_refused";

export function externalPublicationRefusalText(
  t: TFunction,
  reason: ExternalPublicationRefusalReason,
): string {
  switch (reason) {
    case "job_not_found":
      return t("common:error.invalidSubmission");
    case "job_not_published":
      return t("jobs:externalPublication.error.job_not_published");
    case "invalid_instant":
      return t("jobs:externalPublication.error.invalid_instant");
    case "original_date_changed":
      return t("jobs:externalPublication.error.original_date_changed");
    case "version_ceiling":
      return t("jobs:externalPublication.error.version_ceiling");
    case "authority_refused":
      return t("jobs:externalPublication.error.authority_refused");
  }
}

/**
 * English labels and all hourly rates use full yen. Other locales quote
 * annual and monthly JPY amounts in tens of thousands of yen.
 */
export function salaryLabel(
  t: TFunction,
  baseSalary:
    | { currency?: string; min?: number; max?: number; unit?: SalaryRange["unit"] }
    | undefined,
  locale: string,
): string | null {
  if (baseSalary === undefined) return null;
  const unit = baseSalary.unit ?? "YEAR";
  const currency = baseSalary.currency ?? "JPY";
  // Pass a preformatted string because i18next-icu would regroup a numeric
  // argument and change the Japanese rendering.
  const scale = locale === "en" || locale.startsWith("en-") ? 1 : JPY_PER_MAN_YEN;
  const yen =
    unit === "HOUR"
      ? (value: number) => t("jobs:salary.amountYen", { amount: formatNumber(value, locale) })
      : (value: number) => t("jobs:salary.amount", { amount: formatNumber(value / scale, locale) });
  const amount =
    currency === "JPY" ? yen : (value: number) => salaryAmountLabel(t, locale, currency, value);
  let band: string | null = null;
  if (baseSalary.min !== undefined && baseSalary.max !== undefined) {
    band = t("jobs:salary.range", { min: amount(baseSalary.min), max: amount(baseSalary.max) });
  } else if (baseSalary.min !== undefined) {
    band = t("jobs:salary.rangeFrom", { min: amount(baseSalary.min) });
  } else if (baseSalary.max !== undefined) {
    band = t("jobs:salary.rangeUpTo", { max: amount(baseSalary.max) });
  }
  if (band === null) return null;
  if (unit === "MONTH") return t("jobs:salary.monthly", { band });
  if (unit === "HOUR") return t("jobs:salary.hourly", { band });
  return band;
}
