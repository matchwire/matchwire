import type { JobFacts } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { employmentTypeLabel, remoteWorkOptions, salaryLabel } from "./job-labels";
import { jobLocationsLabel } from "./location-labels";
import { Chip } from "./ui/chip";

/**
 * Shared readable job summary for every decision detail and the engagement
 * ledger rail. It renders title and company, summary, only disclosed compact
 * facts, quiet occupation chips, and an ended-posting chip. `job === null`
 * handles capture outliving the job. Copy lives in `jobs:facts.*` and all
 * formatting goes through existing job label helpers.
 */
export function JobFactsCard({
  job,
  companyName,
}: {
  job: JobFacts | null;
  companyName?: string | null;
}) {
  const { t, i18n } = useTranslation("jobs");
  if (job === null) {
    return (
      <p className="m-0 text-fg-muted text-meta" data-testid="job-facts-gone">
        {t("facts.gone")}
      </p>
    );
  }
  const remoteLabels = new Map<string, string>(remoteWorkOptions(t));
  const factsRow = [
    salaryLabel(t, job.baseSalary, i18n.language),
    job.remote === undefined ? null : (remoteLabels.get(job.remote) ?? null),
    job.employmentType === undefined ? null : employmentTypeLabel(t, job.employmentType),
    jobLocationsLabel(t, i18n.language, job),
  ].filter((part): part is string => part !== null);
  const occupations = job.occupations ?? [];
  const cardTitle =
    companyName != null && companyName !== ""
      ? t("facts.titleWithCompany", { title: job.title, companyName })
      : job.title;
  return (
    <div className="space-y-1" data-testid="job-facts">
      <p className="font-semibold text-body text-fg" data-testid="job-facts-title">
        {cardTitle}
      </p>
      {job.summary !== null ? (
        <p className="text-fg-muted text-meta" data-testid="job-facts-summary">
          {job.summary}
        </p>
      ) : null}
      {factsRow.length > 0 ? (
        <p className="pt-1 text-fg-muted text-meta" data-testid="job-facts-row">
          {factsRow.join(t("brief.listSeparator"))}
        </p>
      ) : null}
      {occupations.length > 0 ? (
        <p className="flex flex-wrap gap-1.5 pt-1" data-testid="job-facts-occupations">
          {occupations.map((occupation) => (
            <Chip key={occupation.id} tier="quiet">
              {occupation.name}
            </Chip>
          ))}
        </p>
      ) : null}
      {job.published ? null : (
        <p className="pt-1">
          <Chip tier={2} data-testid="job-facts-unpublished">
            {t("facts.unpublished")}
          </Chip>
        </p>
      )}
    </div>
  );
}
