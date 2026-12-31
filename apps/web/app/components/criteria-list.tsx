import type { TFunction } from "i18next";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { formatDate } from "../lib/intl-format";
import type { CriteriaJudgmentView, JobFitView, JobFitViewState } from "../lib/job-fit-view";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { NOTE_CLASSES } from "./candidate-room/room-classes";
import { JobReferenceSourceHandle, useJobReference } from "./job-reference-env";
import { MatchList, type MatchListRow } from "./match-list";

/**
 * Each row shows a criterion, verdict and evidence sentence.
 * Evidence of fit precedes points to check. Show the stored brief version,
 * profile version and generation time so staff can spot outdated judgments.
 *
 * Show a status line while a judgment is pending. If the brief lacks criteria,
 * explain what is missing and link to the editor when the host supplies `briefHref`.
 */

/** Centralize the labels for support, concern and points to check. */
function criteriaVerdictLabels(t: TFunction): Record<CriteriaJudgmentView["verdict"], string> {
  return {
    supports: t("candidates:criteria.verdict.supports"),
    against: t("candidates:criteria.verdict.against"),
    unknown: t("candidates:criteria.verdict.unknown"),
  };
}

const VERDICT_TONE: Record<CriteriaJudgmentView["verdict"], MatchListRow["tone"]> = {
  supports: "within",
  against: "outside",
  unknown: "neutral",
};

function buildCriteriaRows(
  t: TFunction,
  fit: JobFitView,
  action?: (judgment: CriteriaJudgmentView) => ReactNode,
): MatchListRow[] {
  const words = criteriaVerdictLabels(t);
  return fit.judgments.map((judgment) => ({
    key: judgment.id,
    item: judgment.text,
    verdict: words[judgment.verdict],
    tone: VERDICT_TONE[judgment.verdict],
    sides: [],
    ...(judgment.evidence !== null && { evidence: judgment.evidence }),
    // Offer the source only when the host can open it.
    ...(action !== undefined && { action: action(judgment) }),
  }));
}

export function CriteriaList({
  state,
  briefHref,
}: {
  state: JobFitViewState;
  /** The door to write the brief (staff surfaces supply it; panel hosts may omit). */
  briefHref?: string;
}) {
  const { t, i18n } = useTranslation("candidates");
  const deviceTimeZone = useDeviceTimeZone();
  const reference = useJobReference();
  if (state.kind === "no_brief") {
    return (
      <p className={NOTE_CLASSES} data-testid="criteria-no-brief">
        {t("criteria.noBrief")}
        {briefHref !== undefined ? (
          <>
            {" "}
            <Link className="text-wire-text" data-testid="criteria-brief-door" to={briefHref}>
              {t("criteria.noBriefDoor")}
            </Link>
          </>
        ) : null}
      </p>
    );
  }
  if (state.kind === "pending") {
    return (
      <p className={NOTE_CLASSES} data-testid="criteria-pending">
        {t("criteria.pending")}
      </p>
    );
  }
  const fit = state.fit;
  const generatedAt = formatDate(new Date(fit.generatedAt), deviceTimeZone, i18n.language);
  return (
    <div data-testid="criteria-list">
      <MatchList
        rows={buildCriteriaRows(
          t,
          fit,
          reference === null
            ? undefined
            : (judgment) => (
                <JobReferenceSourceHandle kind={judgment.kind} criterionId={judgment.id} />
              ),
        )}
        testId="criteria-rows"
      />
      <p className="m-0 mt-1 text-fg-faint text-sub" data-testid="criteria-basis">
        {t("criteria.basis", {
          briefVersion: String(fit.briefVersion),
          profileVersion:
            fit.profileVersion === null
              ? t("criteria.profileVersionNone")
              : t("criteria.profileVersionN", { version: String(fit.profileVersion) }),
          generatedAt,
        })}
      </p>
    </div>
  );
}
