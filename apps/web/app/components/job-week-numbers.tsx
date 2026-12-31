import type { JobWeekNumbers as JobWeek } from "@matchwire/db";
import { useTranslation } from "react-i18next";

/** One job's running week as the loaders send it. */
export type JobWeekView = Omit<JobWeek, "jobId">;

/**
 * This week's three numbers of one job, drawn alike on the job list and the
 * job page. The columns are of one width, so the numbers of a list line up; a
 * label folds inside its column. A dash for "Considered" stands for "no match
 * yet", never for 0.
 */
export function JobWeekNumbers({ jobId, week }: { jobId: string; week: JobWeekView }) {
  const { t } = useTranslation("jobs");
  const cells = [
    {
      testId: `job-match-reviewed-${jobId}`,
      label: t("list.matchReviewed"),
      value: week.considered,
    },
    {
      testId: `job-match-interested-${jobId}`,
      label: t("list.matchInterested"),
      value: week.interested,
    },
    { testId: `job-match-replies-${jobId}`, label: t("list.matchReplies"), value: week.replied },
  ];
  return (
    <span className="grid grid-cols-3 gap-x-3.5" data-testid={`job-match-${jobId}`}>
      {cells.map((cell) => (
        <span key={cell.testId} className="flex min-w-0 flex-col">
          <b className="text-fg text-title tabular-nums" data-testid={cell.testId}>
            {cell.value ?? t("list.metricNone")}
          </b>
          <span className="wrap-break-word text-fg-muted text-legend">{cell.label}</span>
        </span>
      ))}
    </span>
  );
}
