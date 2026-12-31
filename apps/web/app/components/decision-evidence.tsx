import { useTranslation } from "react-i18next";
import type {
  AdvanceVerdict,
  AdvanceVerdictProfile,
  AdvanceVerdictWorkRow,
} from "../employer-decisions.server";
import { CriteriaList } from "./criteria-list";
import { periodText } from "./profile-period";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./ui/disclosure";

/**
 * Staff can expand the evidence on the employer
 * decision card. The trigger sits AFTER the decision action row in DOM
 * order, so opening it can never move a decision button; the expanded body renders the SAME `CriteriaList` the room
 * and the decision detail show — ready = criteria rows (criterion +
 * verdict + evidence sentence) and their basis, pending / no_brief = their honest
 * one-line faces (no brief door here: writing the brief is the room's and
 * the panel's business, never the card's) — followed by work history
 * and skills: the leading rows inline, the rest behind a
 * nested Show all disclosure with a count per section; a section with nothing
 * hidden has no trigger, a section with nothing at all renders nothing.
 * The body caps its height and scrolls vertically inside the card, so a
 * long judgment never lets the card monopolize the screen; closed content
 * stays in the (SSR) DOM under display:none — the shared Disclosure
 * contract.
 */

const WORK_PREVIEW_COUNT = 2;
const SKILLS_PREVIEW_COUNT = 6;

const SECTION_HEADING_CLASSES = "m-0 font-semibold text-fg-muted text-sub";
const SECTION_LIST_CLASSES = "m-0 mt-1 list-none space-y-1 p-0";

export function DecisionEvidence({
  verdict,
}: {
  verdict: AdvanceVerdict & { absent?: undefined };
}) {
  const { t } = useTranslation("staffDecisions");
  return (
    <Disclosure>
      <DisclosureTrigger className="mt-3" data-testid="decision-evidence-toggle">
        {t("evidence.toggle")}
      </DisclosureTrigger>
      <DisclosureContent
        className="mt-2 max-h-80 overflow-y-auto"
        data-testid="decision-evidence-body"
      >
        <CriteriaList state={verdict.fit} />
        <EvidenceWorkSection work={verdict.profile.work} />
        <EvidenceSkillsSection skills={verdict.profile.skills} />
      </DisclosureContent>
    </Disclosure>
  );
}

/**
 * Each section's Show all control. The count wears the §6
 * neutral count style (`fg-faint`); the trigger itself keeps the unified
 * Disclosure face. Content precedes the trigger inside the nested root so
 * the hidden rows expand IN the list while the trigger stays at its foot.
 */
function ShowAllTrigger({ hiddenCount, testId }: { hiddenCount: number; testId: string }) {
  const { t } = useTranslation("staffDecisions");
  return (
    <DisclosureTrigger className="mt-1" data-testid={testId}>
      {t("evidence.showAll")}
      <span className="text-fg-faint">
        {t("evidence.showAllCount", { n: String(hiddenCount) })}
      </span>
    </DisclosureTrigger>
  );
}

/** Show role, organization and dates as values without catalog keys (R9). */
function WorkRow({ row }: { row: AdvanceVerdictWorkRow }) {
  const { t } = useTranslation("staffDecisions");
  const period = periodText(t, row.startDate ?? undefined, row.endDate ?? undefined);
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 text-meta">
      <span className="text-fg">{row.position}</span>
      <span className="text-fg-muted">{row.organization}</span>
      {period !== undefined ? <span className="text-fg-faint">{period}</span> : null}
    </li>
  );
}

function EvidenceWorkSection({ work }: { work: AdvanceVerdictProfile["work"] }) {
  const { t } = useTranslation("staffDecisions");
  if (work.length === 0) return null;
  const visible = work.slice(0, WORK_PREVIEW_COUNT);
  const rest = work.slice(WORK_PREVIEW_COUNT);
  const rowKey = (row: AdvanceVerdictWorkRow, index: number) =>
    `${row.organization}-${row.position}-${index}`;
  return (
    <section className="mt-3" data-testid="decision-evidence-work">
      <h4 className={SECTION_HEADING_CLASSES}>{t("evidence.workHeading")}</h4>
      <ul className={SECTION_LIST_CLASSES}>
        {visible.map((row, index) => (
          <WorkRow key={rowKey(row, index)} row={row} />
        ))}
      </ul>
      {rest.length > 0 ? (
        <Disclosure>
          <DisclosureContent>
            <ul className={SECTION_LIST_CLASSES}>
              {rest.map((row, index) => (
                <WorkRow key={rowKey(row, WORK_PREVIEW_COUNT + index)} row={row} />
              ))}
            </ul>
          </DisclosureContent>
          <ShowAllTrigger hiddenCount={rest.length} testId="decision-work-more" />
        </Disclosure>
      ) : null}
    </section>
  );
}

function EvidenceSkillsSection({ skills }: { skills: string[] }) {
  const { t } = useTranslation("staffDecisions");
  if (skills.length === 0) return null;
  const visible = skills.slice(0, SKILLS_PREVIEW_COUNT);
  const rest = skills.slice(SKILLS_PREVIEW_COUNT);
  const list = (values: string[]) => (
    <ul className="m-0 mt-1 flex list-none flex-wrap gap-x-2 gap-y-1 p-0">
      {values.map((name) => (
        <li key={name} className="text-fg text-meta">
          {name}
        </li>
      ))}
    </ul>
  );
  return (
    <section className="mt-3" data-testid="decision-evidence-skills">
      <h4 className={SECTION_HEADING_CLASSES}>{t("evidence.skillsHeading")}</h4>
      {list(visible)}
      {rest.length > 0 ? (
        <Disclosure>
          <DisclosureContent>{list(rest)}</DisclosureContent>
          <ShowAllTrigger hiddenCount={rest.length} testId="decision-skills-more" />
        </Disclosure>
      ) : null}
    </section>
  );
}
