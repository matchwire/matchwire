import type { JobFrameListRow, JobPosting, PublicJobPostingView } from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { employmentTypeLabel, remoteWorkOptions, salaryLabel } from "./job-labels";
import { Markdown } from "./markdown";
import { PublicJobConditions, PublicJobRequirements } from "./public-job-posting-view";
import { Card } from "./ui/card";
import { Chip } from "./ui/chip";
import { cn, STANDALONE_LINK_CLASSES } from "./ui/cn";
import { SECTION_HEADING_CLASSES } from "./ui/section-heading";

/**
 * The candidate's reading of a job posting — the one home of the body the
 * job page draws beside its rail and the match card's slide-over
 * draws in its panel. The order is D-134 (1): the company's words → about
 * the company → the public requirements card → the public conditions card →
 * the submission materials (the candidate's own section) → the company's
 * other published jobs. Every section keeps its `id` (`work` / `company` /
 * `conditions` / `materials`) — the public page's cards share them, so a deep
 * link into the body keeps resolving.
 *
 * The body takes the public projection (`PublicJobPostingView`, ADR-0082) and
 * never the posting itself: a key the anonymous page would not show has no
 * prop to arrive in here. The materials are the one candidate-only section
 * and ride their own prop. `carry` is the `?from=` context the job page
 * threads onto its same-company links (D-093); the slide-over passes `""`.
 */
export function JobPostingBody({
  view,
  companyIntro,
  materialRequirements,
  otherJobs,
  carry,
}: {
  view: PublicJobPostingView;
  companyIntro: string | null;
  materialRequirements: JobPosting["materialRequirements"];
  otherJobs: JobFrameListRow[];
  carry: string;
}) {
  const { t } = useTranslation("search");
  return (
    <>
      {/* The company's words as the company wrote them — the public
          face's Markdown (headings, paragraphs, lists), never a raw
          string. `work` / `company` / `conditions` / `materials`
          are the body's own anchors. */}
      <Card padding="lg" id="work" data-testid="posting-description">
        <Markdown text={view.description} />
      </Card>

      {companyIntro !== null ? (
        // Shared Markdown rendering keeps editor preview and exposure identical.
        <Card padding="lg" id="company" data-testid="posting-company-about">
          <h2 className={BODY_HEADING_CLASSES}>{t("job.aboutCompanyHeading")}</h2>
          <Markdown text={companyIntro} />
        </Card>
      ) : null}

      <PublicJobRequirements view={view} headingClassName={BODY_HEADING_CLASSES} />
      <PublicJobConditions view={view} headingClassName={BODY_HEADING_CLASSES} />

      {materialRequirements !== undefined ? (
        <MaterialRequirementsSection requirements={materialRequirements} />
      ) : null}

      <OtherPostings otherJobs={otherJobs} carry={carry} />
    </>
  );
}

/** Material-kind labels with extractable literal keys per `docs/i18n.md`. */
function materialKindLabels(t: TFunction): Record<string, string> {
  return {
    work_history: t("search:materials.kind.work_history"),
    resume: t("search:materials.kind.resume"),
    portfolio: t("search:materials.kind.portfolio"),
    other: t("search:materials.kind.other"),
  };
}

/** Material-stage labels — the same word stems as the shelf's response options. */
function materialStageLabels(t: TFunction): Record<string, string> {
  return {
    match: t("search:materials.stage.match"),
    scheduling: t("search:materials.stage.scheduling"),
    interview_passed: t("search:materials.stage.interview_passed"),
  };
}

function materialNecessityLabels(t: TFunction): Record<string, string> {
  return {
    required: t("search:materials.necessity.required"),
    optional: t("search:materials.necessity.optional"),
  };
}

// The same two classes the job page's rail notes wear; each home keeps its
// own constant so the body never imports from the route that draws it.
const NOTE_CLASSES = "text-fg-faint text-sub";
/** The candidate face's section headings (D-111) — the shared public cards take the same step. */
const BODY_HEADING_CLASSES = SECTION_HEADING_CLASSES;

/**
 * Submission-material declarations: one line per declared document —
 * kind (+detail), the requested stage as a quiet chip (the same rank as the
 * shelf's response chips), and required/optional as plain text (neutral — a
 * declaration is information, not a decision). Absent field = no section, no
 * note. Declaration display only — nothing here requests or gates.
 */
function MaterialRequirementsSection({
  requirements,
}: {
  requirements: NonNullable<JobPosting["materialRequirements"]>;
}) {
  const { t } = useTranslation("search");
  const kindLabels = materialKindLabels(t);
  const stageLabels = materialStageLabels(t);
  const necessityLabels = materialNecessityLabels(t);
  return (
    <Card padding="lg" id="materials" data-testid="posting-materials">
      <h2 className={BODY_HEADING_CLASSES}>{t("job.materialsHeading")}</h2>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {requirements.map((requirement, index) => (
          <li
            key={`${requirement.kind}:${requirement.detail ?? ""}`}
            className="flex flex-wrap items-center gap-2"
            data-testid={`posting-material-${index}`}
          >
            <span className="text-fg text-meta">
              {kindLabels[requirement.kind] ?? requirement.kind}
              {requirement.detail !== undefined
                ? t("labor.parenthetical", { note: requirement.detail })
                : ""}
            </span>
            <Chip tier="quiet" data-testid={`posting-material-stage-${index}`}>
              {stageLabels[requirement.stage] ?? requirement.stage}
            </Chip>
            <span className="text-fg-muted text-sub">
              {necessityLabels[requirement.necessity] ?? requirement.necessity}
            </span>
          </li>
        ))}
      </ul>
      <p className={cn(NOTE_CLASSES, "mt-2.5")} data-testid="posting-materials-note">
        {t("job.materialsNote")}
      </p>
    </Card>
  );
}

/** Other published jobs at the same company; omit the section when empty. */
function OtherPostings({ otherJobs, carry }: { otherJobs: JobFrameListRow[]; carry: string }) {
  const { t, i18n } = useTranslation("search");
  if (otherJobs.length === 0) return null;
  const remoteLabels = new Map(remoteWorkOptions(t));
  return (
    <Card padding="lg" data-testid="other-postings">
      <h2 className={BODY_HEADING_CLASSES}>{t("job.othersHeading")}</h2>
      <ul className="m-0 list-none p-0">
        {otherJobs.map((entry) => {
          const subParts = [
            salaryLabel(t, entry.facts.baseSalary, i18n.language),
            entry.facts.remote !== undefined
              ? (remoteLabels.get(entry.facts.remote) ?? null)
              : null,
            entry.facts.employmentType !== undefined
              ? employmentTypeLabel(t, entry.facts.employmentType)
              : null,
          ].filter((part): part is string => part !== null);
          return (
            <li key={entry.jobId} className="border-border-soft border-b py-2.5 last:border-b-0">
              <Link
                to={`/search/${entry.jobId}${carry}`}
                className={cn(STANDALONE_LINK_CLASSES, "wrap-anywhere text-meta")}
                data-testid={`other-posting-${entry.jobId}`}
              >
                {entry.facts.title}
              </Link>
              {subParts.length > 0 ? (
                <span className="block text-fg-faint text-sub">
                  {subParts.join(t("job.otherSeparator"))}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
