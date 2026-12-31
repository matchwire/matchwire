import type { BriefGuideResult } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";
import { Chip } from "./ui/chip";

/**
 * The save-time sufficiency guide: five fixed points, each with a status chip
 * and a grounded one-liner. Purely advisory — the save already happened, and
 * a failed run renders guide-unavailable plus a manual re-run, never a
 * rollback. `attention` stays NEUTRAL (amber is a decision-button color, §9).
 */
export function BriefGuidePanel({
  running,
  rerunPressed,
  guide,
  error,
  onRerun,
}: {
  running: boolean;
  /** This run was started by the re-run hand: it spins and keeps the focus (§8). */
  rerunPressed: boolean;
  /** The parsed five points, already in display order (the contract sorts). */
  guide: BriefGuideResult | null;
  /** Localized failure line from the guide action; null = no failure. */
  error: string | null;
  onRerun: () => void;
}) {
  const { t } = useTranslation("jobs");
  return (
    <section
      aria-label={t("tell.guide.title")}
      data-testid="tell-guide"
      className="mb-4 flex flex-col gap-3 rounded-card border border-border-soft bg-surface p-5 shadow-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="m-0 font-normal text-fg-faint text-sub tracking-kicker">
          {t("tell.guide.title")}
        </p>
        <Button
          variant="outline"
          size="sm"
          busy={running && rerunPressed}
          disabled={running}
          onClick={onRerun}
          data-testid="tell-guide-rerun"
        >
          {t("tell.guide.rerun")}
        </Button>
      </div>
      {running ? (
        <p className="m-0 text-fg-muted text-sub" data-testid="tell-guide-running">
          {t("tell.guide.running")}
        </p>
      ) : error !== null ? (
        <Banner variant="error" data-testid="tell-guide-error">
          {t("tell.guide.unavailable", { reason: error })}
        </Banner>
      ) : guide !== null ? (
        <ul className="m-0 flex list-none flex-col p-0" data-testid="tell-guide-points">
          {guide.points.map((entry) => (
            <li
              key={entry.point}
              className="flex flex-col gap-1 border-border-soft border-t py-3 first:border-t-0"
              data-testid={`tell-guide-point-${entry.point}`}
            >
              <p className="m-0 flex flex-wrap items-center gap-1.5 font-semibold text-sub">
                {t(`tell.guide.point.${entry.point}`)}
                <Chip
                  tier={entry.status === "attention" ? 1 : "quiet"}
                  data-testid={`tell-guide-status-${entry.point}`}
                >
                  {t(`tell.guide.status.${entry.status}`)}
                </Chip>
              </p>
              <p className="m-0 text-fg-muted text-sub">{entry.note}</p>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
