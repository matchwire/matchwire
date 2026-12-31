import { JOB_COMPARISON_AXES, type MatchFit, type MatchFitByAxis } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { comparisonItemLabels } from "./candidate-journey-labels";
import { Chip } from "./ui/chip";

/**
 * The match card's four fit chips (ADR-0235 §2, D-087), ONE renderer for both
 * realms: the candidate's matched job card and the company's
 * matched candidate card fold the same `judgeMatchFit` and wear the same
 * words — fit in the success tint, near and out as outlines, an axis with no
 * chip (`none`) drawn not at all. The words live in the `decisions` catalog,
 * the candidate journey's label module, so a verdict never differs between
 * the two screens. `testId` is the card's own; each chip appends its axis.
 */
export function MatchFitChips({ fit, testId }: { fit: MatchFitByAxis; testId: string }) {
  const { t } = useTranslation("decisions");
  const axisLabels = comparisonItemLabels(t);
  const fitLabels: Record<Exclude<MatchFit, "none">, string> = {
    fit: t("match.fitFit"),
    near: t("match.fitNear"),
    out: t("match.fitOut"),
  };
  return (
    <div className="mt-2 flex flex-wrap gap-1.5" data-testid={`${testId}-fit`}>
      {JOB_COMPARISON_AXES.flatMap((axis) => {
        const value = fit[axis];
        if (value === "none") return [];
        return [
          <Chip
            key={axis}
            tier="quiet"
            className={
              value === "fit" ? "border-transparent bg-success-tint text-success-text" : undefined
            }
            data-testid={`${testId}-fit-${axis}`}
            data-fit={value}
          >
            {/* The axis name stays a shade lighter than the verdict word (D-087);
                on the success tint `fg-faint` falls under 4.5:1, so that chip
                lifts it to `fg-muted` (README §4, D-200). */}
            <span className={value === "fit" ? "text-fg-muted" : "text-fg-faint"}>
              {axisLabels[axis]}
            </span>
            {fitLabels[value]}
          </Chip>,
        ];
      })}
    </div>
  );
}
