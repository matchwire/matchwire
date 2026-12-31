import {
  JOB_POSTING_PUBLISH_ITEM_IDS,
  type JobPosting,
  type JobPostingPublishItemId,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  employmentTypeLabel,
  officeFrequencyJobLabel,
  publishItemLabels,
  salaryLabel,
} from "./job-labels";
import { JobContactLine } from "./job-contact-line";
import { jobLocationsLabel } from "./location-labels";
import { Markdown } from "./markdown";
import { Card } from "./ui/card";
import { Chip } from "./ui/chip";
import { Pair, PairList } from "./ui/pair-list";

/**
 * Candidate-view preview of the current assembled draft. The hiring
 * organization name comes from the organization even before save; the brief has no
 * editable field for it. Company introduction appears only when the company
 * profile supplies non-empty Markdown. Working conditions render all twelve
 * statutory pairs with an explicit unset fallback.
 */

/**
 * Formats one statutory value; `null` uses the unset label. Exported for the
 * public face (`PublicJobPostingView`), which spells the same twelve pairs
 * over the public projection — the parameter names only the keys it reads,
 * so the projection (which carries no `schemaVersion`) fits.
 */
export function legalPairValue(
  t: TFunction,
  locale: string,
  posting: Pick<
    JobPosting,
    "description" | "baseSalary" | "jobLocation" | "jobLocations" | "laborConditions"
  >,
  id: JobPostingPublishItemId,
  organizationName: string,
): string | null {
  const conditions = posting.laborConditions;
  switch (id) {
    case "work_content":
      return posting.description.trim() === "" ? null : t("jobs:brief.preview.inBody");
    case "employer_name":
      return organizationName === "" ? null : organizationName;
    case "wage":
      return salaryLabel(t, posting.baseSalary, locale);
    case "job_location_code":
      return jobLocationsLabel(t, locale, posting);
    case "place_of_work":
      return conditions?.placeOfWork ?? null;
    case "place_of_work_change_scope":
      return conditions?.placeOfWorkChangeScope ?? null;
    case "work_scope_change":
      return conditions?.workScopeChange ?? null;
    case "contract_period": {
      const period = conditions?.contractPeriod;
      if (period === undefined) return null;
      const base =
        period.type === "indefinite"
          ? t("jobs:editor.contract.indefinite")
          : t("jobs:editor.contract.fixed_term");
      return [base, period.endDate, period.renewalCriteria]
        .filter(Boolean)
        .join(t("jobs:brief.listSeparator"));
    }
    case "probation": {
      const probation = conditions?.probation;
      if (probation === undefined) return null;
      const base = probation.exists
        ? t("jobs:editor.probation.exists")
        : t("jobs:editor.probation.none");
      return [base, probation.detail].filter(Boolean).join(t("jobs:brief.listSeparator"));
    }
    case "working_hours": {
      const hours = conditions?.workingHours;
      if (hours === undefined) return null;
      return [
        `${hours.start}${t("profile:editor.period.rangeSeparator")}${hours.end}`,
        hours.breakMinutes === undefined
          ? undefined
          : t("jobs:brief.preview.breakMinutes", { minutes: String(hours.breakMinutes) }),
        hours.overtime ? t("jobs:brief.preview.overtime") : undefined,
        hours.holidays,
      ]
        .filter(Boolean)
        .join(t("jobs:brief.listSeparator"));
    }
    case "social_insurance": {
      const insurance = conditions?.socialInsurance;
      if (insurance === undefined) return null;
      if (insurance.length === 0) return t("jobs:brief.preview.insuranceNone");
      return insurance
        .map((kind) => t(`jobs:editor.insurance.${kind}`))
        .join(t("jobs:brief.listSeparator"));
    }
    case "smoking_policy": {
      const policy = conditions?.smokingPolicy;
      if (policy === undefined) return null;
      const base = t(`jobs:editor.smoking.${policy.measures}`);
      return [base, policy.note].filter(Boolean).join(t("jobs:brief.listSeparator"));
    }
  }
}

export function JobPostingPreview({
  posting,
  organizationName,
  companyIntro,
}: {
  /** The ASSEMBLED draft — what a save would store right now. */
  posting: JobPosting;
  /** Organization organization name, never a form field. */
  organizationName: string;
  /** Company Markdown; `null` removes the entire company section. */
  companyIntro: string | null;
}) {
  const { t, i18n } = useTranslation("jobs");
  const locale = i18n.language;
  const itemLabels = publishItemLabels(t);
  const occupation = posting.occupations?.[0];
  const metaChips = [
    occupation?.name,
    salaryLabel(t, posting.baseSalary, locale),
    jobLocationsLabel(t, locale, posting) ?? undefined,
    officeFrequencyJobLabel(t, posting),
    posting.employmentType === undefined
      ? undefined
      : employmentTypeLabel(t, posting.employmentType),
    posting.sideJobAcceptance?.available === true
      ? t("jobs:editor.sideJobAcceptance.ok")
      : undefined,
  ].filter((chip): chip is string => typeof chip === "string" && chip !== "");
  const required = (posting.skillRequirements ?? [])
    .filter((requirement) => requirement.necessity === "required")
    .map((requirement) => requirement.name);
  const preferred = (posting.skillRequirements ?? [])
    .filter((requirement) => requirement.necessity === "preferred")
    .map((requirement) => requirement.name);
  return (
    <article className="flex flex-col gap-5" data-testid="posting-preview">
      <Card padding="lg">
        <header className="flex flex-col gap-1">
          <h2 className="m-0 font-semibold text-fg text-section">
            {posting.title.trim() === "" ? t("brief.preview.untitled") : posting.title}
          </h2>
          <p className="m-0 text-fg-muted text-body" data-testid="preview-organization">
            {organizationName === "" ? t("brief.preview.noOrganization") : organizationName}
          </p>
        </header>
        {metaChips.length > 0 ? (
          <ul className="m-0 mt-3 flex list-none flex-wrap gap-2 p-0" data-testid="preview-meta">
            {metaChips.map((chip) => (
              <li key={chip}>
                <Chip tier={2}>{chip}</Chip>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="mt-4" data-testid="preview-description">
          {posting.description.trim() === "" ? (
            <p className="m-0 text-fg-muted text-body">{t("brief.preview.noDescription")}</p>
          ) : (
            <Markdown text={posting.description} />
          )}
        </div>
        {required.length > 0 ? (
          <p className="m-0 mt-4 text-body text-fg" data-testid="preview-skills-required">
            {t("brief.preview.skillsRequired", { skills: required.join(t("brief.listSeparator")) })}
          </p>
        ) : null}
        {preferred.length > 0 ? (
          <p className="m-0 mt-1 text-body text-fg-muted" data-testid="preview-skills-preferred">
            {t("brief.preview.skillsPreferred", {
              skills: preferred.join(t("brief.listSeparator")),
            })}
          </p>
        ) : null}
      </Card>
      {companyIntro !== null && companyIntro.trim() !== "" ? (
        <Card padding="lg" data-testid="preview-company-about">
          <p className="m-0 mb-2 font-semibold text-fg-muted text-meta">
            {t("brief.preview.aboutCompany", { name: organizationName })}
          </p>
          <Markdown text={companyIntro} />
        </Card>
      ) : null}
      <Card padding="lg" data-testid="preview-legal">
        <p className="m-0 mb-3 font-semibold text-fg-muted text-meta">
          {t("brief.preview.legalHeading")}
        </p>
        <PairList>
          {JOB_POSTING_PUBLISH_ITEM_IDS.map((id) => {
            const value = legalPairValue(t, locale, posting, id, organizationName);
            return (
              <Pair
                key={id}
                term={itemLabels[id]}
                blank={value === null}
                testId={`preview-legal-${id}`}
              >
                {value ?? t("brief.preview.blank")}
              </Pair>
            );
          })}
        </PairList>
      </Card>
      {posting.contact !== undefined ? (
        // The posting's own line, not a statutory pair: it sits after the
        // twelve and draws only when stated (the candidate page's row).
        <Card padding="lg" data-testid="preview-contact">
          <p className="m-0 mb-2 font-semibold text-fg-muted text-meta">
            {t("brief.preview.contact")}
          </p>
          <JobContactLine
            contact={posting.contact}
            testId="preview-contact-line"
            className="text-fg text-sub"
          />
        </Card>
      ) : null}
    </article>
  );
}
