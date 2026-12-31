import type { EvaluationGrade } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { formatDate } from "../../lib/intl-format";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { Chip } from "../ui/chip";
import { PersonChip } from "../ui/person-chip";
import { StateChip } from "../ui/state-chip";
import { ENTRY_CLASSES, LIST_CLASSES } from "./room-classes";
import type { RoomItemEvaluation } from "./types";

/**
 * Include saved evaluations for this person from live requests. Use the agreed terms when
 * a request has no job. Preserve the first save date and show a text label even when
 * color conveys the same grade.
 */
export function RoomEvaluationRollup({ rows }: { rows: RoomItemEvaluation[] }) {
  const { t, i18n } = useTranslation("candidates");
  const { t: tRequests } = useTranslation("evaluationRequests");
  const deviceTimeZone = useDeviceTimeZone();
  if (rows.length === 0) {
    return (
      <p className="m-0 text-fg-muted text-meta" data-testid="evaluation-rollup-empty">
        {t("candidateDetail.requestEvaluationsEmpty")}
      </p>
    );
  }
  const gradeLabels: Record<EvaluationGrade, string> = {
    S: t("candidateDetail.gradeS"),
    A: t("candidateDetail.gradeA"),
    B: t("candidateDetail.gradeB"),
  };
  return (
    <ul className={LIST_CLASSES} data-testid="evaluation-rollup">
      {rows.map((row) => (
        <li
          key={row.requestId}
          className={ENTRY_CLASSES}
          data-testid={`evaluation-rollup-row-${row.requestId}`}
        >
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <PersonChip
              name={row.evaluatorName ?? t("candidateDetail.evaluatorGone")}
              avatarUrl={row.evaluatorAvatarUrl}
              className="text-fg text-meta"
            />
            {row.jobTitle !== null ? (
              <span
                className="wrap-anywhere text-fg-muted text-meta"
                data-testid={`evaluation-rollup-job-${row.requestId}`}
              >
                {row.jobTitle}
              </span>
            ) : row.jobId === null ? (
              <span className="text-fg-muted text-meta">
                {t("messages:thread.topicAgreedTerms")}
              </span>
            ) : null}
            <span className="text-fg-faint text-meta">
              {formatDate(new Date(row.evaluatedAt), deviceTimeZone, i18n.language)}
            </span>
            <StateChip
              tone={row.evaluation.grade === null ? "closed" : "active"}
              data-testid={`evaluation-rollup-grade-${row.requestId}`}
            >
              {row.evaluation.grade === null
                ? t("candidateDetail.gradeNone")
                : gradeLabels[row.evaluation.grade]}
            </StateChip>
            {row.origin === "interview" ? (
              <Chip tier={2} data-testid={`evaluation-rollup-interview-${row.requestId}`}>
                {tRequests("detail.workflowRequester")}
              </Chip>
            ) : null}
          </div>
          {row.evaluation.aspectAnswers.length > 0 ? (
            <ul
              className="m-0 mt-1 flex list-none flex-wrap gap-x-3 gap-y-0.5 p-0 text-meta"
              data-testid={`evaluation-rollup-aspects-${row.requestId}`}
            >
              {row.evaluation.aspectAnswers.map((entry) => (
                // A wrapping row: the pair stays on one line while it fits, the
                // answer drops under its aspect whole once it does not, and either
                // one folds anywhere only when it alone is wider than the row (D-320).
                <li key={entry.aspect} className="flex flex-wrap items-baseline gap-x-1">
                  <span
                    className="wrap-anywhere text-fg-muted"
                    data-testid="evaluation-rollup-aspect"
                  >
                    {entry.aspect}
                  </span>
                  <span
                    className="wrap-anywhere font-semibold text-fg"
                    data-testid="evaluation-rollup-answer"
                  >
                    {entry.type === "multi"
                      ? entry.answer.join(tRequests("detail.answerSeparator"))
                      : entry.answer}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          <p
            className="m-0 mt-1 whitespace-pre-wrap text-fg text-meta"
            data-testid={`evaluation-rollup-note-${row.requestId}`}
          >
            {row.evaluation.note === "" ? tRequests("detail.noComment") : row.evaluation.note}
          </p>
        </li>
      ))}
    </ul>
  );
}
