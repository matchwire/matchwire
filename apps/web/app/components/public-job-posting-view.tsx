import {
  JOB_POSTING_PUBLISH_ITEM_IDS,
  type JobPostingPublishItemId,
  type PublicJobPostingView as PublicJobPostingViewDocument,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { JobContactLine } from "./job-contact-line";
import {
  employmentTypeLabel,
  externalPublishItemLabels,
  officeFrequencyJobLabel,
  publishItemLabels,
  salaryLabel,
} from "./job-labels";
import { legalPairValue } from "./job-posting-preview";
import { jobLocationsLabel } from "./location-labels";
import { Markdown } from "./markdown";
import { Card } from "./ui/card";
import { Chip } from "./ui/chip";
import { Pair, PairList } from "./ui/pair-list";

/**
 * The public face of ONE job posting — drawn from `publicJobPostingView`'s
 * return value and nothing else (ADR-0082). The employer's public page preview
 * preview and the anonymous public page render this same component over
 * the same projection, so "only what is really published" is a property of
 * identity: a key the allowlist does not carry has no prop to arrive in.
 *
 * Content order follows the approved mock: the recruiting entity's name and
 * the title, the fact chips, the work as written, the requirements, then the
 * employment conditions list — the twelve statutory pairs the market preview already
 * spells, followed by the two recruiting-entity disclosure items the market
 * does not show (the address and the contact, MHLW notice 001358742). No
 * matching, no interest hand, no assignee, no internal id: none exist on the
 * input type.
 *
 * The fact chips, the requirements card and the conditions card are exported
 * on their own: the candidate's own job page (`/search/:jobId`) draws them
 * over the same projection under its own headline and beside its own hands,
 * so the words a reader saw on the public page are the words the signed-in
 * reader sees. The two cards take one prop beyond the view — the heading
 * class — because the candidate face sets its section headings one step
 * larger (D-111); everything else is identical, and the public page passes
 * nothing.
 */

const NAME_ROW: JobPostingPublishItemId = "employer_name";

/** The public face's own heading step: quiet, meta-sized, one per card. */
const REQUIREMENTS_HEADING_CLASSES = "m-0 mb-2 font-semibold text-fg-muted text-meta";
const CONDITIONS_HEADING_CLASSES = "m-0 mb-3 font-semibold text-fg-muted text-meta";

/** The fact chips the public page's head wears, in the mock's order: wage, location, office, employment. */
export function publicJobFactChips(
  t: TFunction,
  locale: string,
  view: PublicJobPostingViewDocument,
): string[] {
  return [
    salaryLabel(t, view.baseSalary, locale),
    jobLocationsLabel(t, locale, view) ?? undefined,
    officeFrequencyJobLabel(t, view),
    view.employmentType === undefined ? undefined : employmentTypeLabel(t, view.employmentType),
  ].filter((chip): chip is string => typeof chip === "string" && chip !== "");
}

/**
 * job requirements — required and preferred skills, years of experience and
 * certifications. Absent as a whole when the posting states none of them.
 */
export function PublicJobRequirements({
  view,
  headingClassName = REQUIREMENTS_HEADING_CLASSES,
}: {
  view: PublicJobPostingViewDocument;
  headingClassName?: string;
}) {
  const { t } = useTranslation("jobs");
  const required = (view.skillRequirements ?? [])
    .filter((requirement) => requirement.necessity === "required")
    .map((requirement) => requirement.name);
  const preferred = (view.skillRequirements ?? [])
    .filter((requirement) => requirement.necessity === "preferred")
    .map((requirement) => requirement.name);
  const certifications = (view.certificationRequirements ?? []).map(
    (requirement) => requirement.name,
  );
  const experienceYears = view.experienceRequirement?.minYears;
  const hasRequirements =
    required.length > 0 ||
    preferred.length > 0 ||
    certifications.length > 0 ||
    (experienceYears !== undefined && experienceYears > 0);
  if (!hasRequirements) return null;
  return (
    <Card padding="lg" data-testid="public-job-requirements">
      <h2 className={headingClassName}>{t("publicPreview.requirements")}</h2>
      {required.length > 0 ? (
        <p className="m-0 text-body text-fg" data-testid="public-job-skills-required">
          {t("brief.preview.skillsRequired", {
            skills: required.join(t("brief.listSeparator")),
          })}
        </p>
      ) : null}
      {preferred.length > 0 ? (
        <p className="m-0 mt-1 text-body text-fg-muted" data-testid="public-job-skills-preferred">
          {t("brief.preview.skillsPreferred", {
            skills: preferred.join(t("brief.listSeparator")),
          })}
        </p>
      ) : null}
      {experienceYears !== undefined && experienceYears > 0 ? (
        <p className="m-0 mt-1 text-body text-fg" data-testid="public-job-experience">
          {t("publicPreview.experienceYears", { years: String(experienceYears) })}
        </p>
      ) : null}
      {certifications.length > 0 ? (
        <p className="m-0 mt-1 text-body text-fg" data-testid="public-job-certifications">
          {t("publicPreview.certifications", {
            names: certifications.join(t("brief.listSeparator")),
          })}
        </p>
      ) : null}
    </Card>
  );
}

/**
 * employment conditions — the twelve statutory pairs in the market preview's order, then
 * the recruiting entity's address and contact. A pair the posting leaves
 * blank stays as a row and says so (unspecified): the list is the disclosure.
 */
export function PublicJobConditions({
  view,
  headingClassName = CONDITIONS_HEADING_CLASSES,
}: {
  view: PublicJobPostingViewDocument;
  headingClassName?: string;
}) {
  const { t, i18n } = useTranslation("jobs");
  const locale = i18n.language;
  const itemLabels = publishItemLabels(t);
  const externalLabels = externalPublishItemLabels(t);
  const organizationName = view.hiringOrganization.name;
  return (
    <Card padding="lg" id="conditions" data-testid="public-job-conditions">
      <h2 className={headingClassName}>{t("publicPreview.conditions")}</h2>
      <PairList>
        {JOB_POSTING_PUBLISH_ITEM_IDS.map((id) => {
          const value =
            id === NAME_ROW
              ? organizationName
              : legalPairValue(t, locale, view, id, organizationName);
          return (
            <Pair
              key={id}
              term={itemLabels[id]}
              blank={value === null}
              testId={`public-job-condition-${id}`}
            >
              {value ?? t("brief.preview.blank")}
            </Pair>
          );
        })}
        <Pair
          term={externalLabels.employer_address}
          blank={view.hiringOrganization.address === undefined}
          testId="public-job-condition-employer_address"
        >
          {view.hiringOrganization.address ?? t("brief.preview.blank")}
        </Pair>
        <Pair
          term={externalLabels.employer_contact}
          blank={view.contact === undefined}
          testId="public-job-condition-employer_contact"
        >
          {view.contact === undefined ? (
            t("brief.preview.blank")
          ) : (
            <JobContactLine contact={view.contact} testId="public-job-contact-line" />
          )}
        </Pair>
      </PairList>
    </Card>
  );
}

export function PublicJobPostingView({ view }: { view: PublicJobPostingViewDocument }) {
  const { t, i18n } = useTranslation("jobs");
  const chips = publicJobFactChips(t, i18n.language, view);

  return (
    <article className="flex flex-col gap-5" data-testid="public-job-posting">
      {/* `work` / `conditions` are the public page's in-page nav targets; the preview carries the same ids. */}
      <Card padding="lg" id="work">
        <header className="flex flex-col gap-1">
          <p
            className="wrap-anywhere m-0 text-fg-muted text-body"
            data-testid="public-job-organization"
          >
            {view.hiringOrganization.name}
          </p>
          <h1
            className="wrap-anywhere m-0 font-semibold text-fg text-section"
            data-testid="public-job-title"
          >
            {view.title}
          </h1>
        </header>
        {chips.length > 0 ? (
          <ul
            className="m-0 mt-3 flex list-none flex-wrap gap-2 p-0"
            data-testid="public-job-chips"
          >
            {chips.map((chip) => (
              <li key={chip} className="min-w-0 max-w-full">
                <Chip tier={2} wrap className="wrap-anywhere">
                  {chip}
                </Chip>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="mt-4" data-testid="public-job-description">
          <Markdown text={view.description} className="wrap-anywhere" />
        </div>
      </Card>
      <PublicJobRequirements view={view} />
      <PublicJobConditions view={view} />
    </article>
  );
}
