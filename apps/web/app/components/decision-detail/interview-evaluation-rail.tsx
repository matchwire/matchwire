import type { EvaluationAspectAnswer, EvaluationGrade } from "@matchwire/schema";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type {
  DecisionRecordView,
  InterviewAdvanceView,
  InterviewEvaluationRowView,
} from "../../employer-decisions.server";
import { waitingDaysOf } from "../../lib/waiting-days";
import { KICKER_CLASSES } from "../evaluation-request-panel";
import { Chip } from "../ui/chip";
import { ButtonLink } from "../ui/button";

/**
 * Show the document review memo before interview answers. Group submitted
 * answers by question with a row per response even at 360px (v16.6). Show pending
 * requests with elapsed days and any reminder. If the viewer still owes an
 * evaluation, link directly to their form.
 */

const TH_CLASSES = "w-2/5 py-1.5 pr-3 text-left align-top font-normal text-fg-muted";
const TD_CLASSES = "py-1.5 align-top text-fg";

/**
 * Keep answered questions in the current form's order. Append older
 * labels in order of first appearance so editing a question never removes a saved
 * answer.
 */
export function orderedAspectLabels(
  definitionLabels: readonly string[],
  entries: readonly InterviewEvaluationRowView[],
): string[] {
  const answered: string[] = [];
  for (const entry of entries) {
    for (const answer of entry.aspectAnswers) {
      if (!answered.includes(answer.aspect)) answered.push(answer.aspect);
    }
  }
  const inDefinition = definitionLabels.filter((label) => answered.includes(label));
  const residual = answered.filter((label) => !definitionLabels.includes(label));
  return [...inDefinition, ...residual];
}

function answerText(answer: EvaluationAspectAnswer, separator: string): string {
  return answer.type === "multi" ? answer.answer.join(separator) : answer.answer;
}

/** Show the latest document review memo as a table. */
export function DocMemoSection({ record }: { record: DecisionRecordView | null }) {
  const { t } = useTranslation("staffDecisions");
  const { t: tEval } = useTranslation("evaluationRequests");
  if (record === null) return null;
  return (
    <section data-testid="doc-memo-section">
      <p className={KICKER_CLASSES}>{t("detail.docMemoKicker")}</p>
      <table className="w-full border-collapse text-meta">
        <tbody>
          {record.aspectAnswers.map((entry) => (
            <tr key={entry.aspect} className="border-border-soft border-t first:border-t-0">
              <th scope="row" className={TH_CLASSES}>
                {entry.aspect}
              </th>
              <td className={TD_CLASSES}>{answerText(entry, tEval("detail.answerSeparator"))}</td>
            </tr>
          ))}
          {record.decidingNote !== null ? (
            <tr className="border-border-soft border-t first:border-t-0">
              <th scope="row" className={TH_CLASSES}>
                {t("detail.decidingNoteLabel")}
              </th>
              <td className={`whitespace-pre-wrap ${TD_CLASSES}`}>{record.decidingNote}</td>
            </tr>
          ) : null}
          {record.handoffNote !== null ? (
            <tr className="border-border-soft border-t first:border-t-0">
              <th scope="row" className={TH_CLASSES}>
                {t("detail.handoffNoteLabel")}
              </th>
              <td className={`whitespace-pre-wrap ${TD_CLASSES}`}>{record.handoffNote}</td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </section>
  );
}

/** List answers in board order and identify the viewer as “you”. */
function PersonAnswerRows({
  rows,
}: {
  rows: { key: string; name: string; self: boolean; body: ReactNode; pre?: boolean }[];
}) {
  const { t } = useTranslation("staffDecisions");
  return (
    <table className="w-full border-collapse text-meta">
      <tbody>
        {rows.map((row) => (
          <tr key={row.key} className="border-border-soft border-t first:border-t-0">
            <th scope="row" className={TH_CLASSES}>
              {row.self ? t("detail.youLabel") : row.name}
            </th>
            <td className={row.pre === true ? `whitespace-pre-wrap ${TD_CLASSES}` : TD_CLASSES}>
              {row.body}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Show answers, grades, notes, pending requests, the viewer's next action and visibility information. */
export function InterviewEvaluationsSection({ view }: { view: InterviewAdvanceView }) {
  const { t } = useTranslation("staffDecisions");
  const { t: tEval } = useTranslation("evaluationRequests");
  const { t: tCandidates } = useTranslation("candidates");
  const gradeLabels: Record<EvaluationGrade, string> = {
    S: tCandidates("candidateDetail.gradeS"),
    A: tCandidates("candidateDetail.gradeA"),
    B: tCandidates("candidateDetail.gradeB"),
  };
  const submitted = view.entries.filter((entry) => entry.submitted);
  const collecting = view.entries.filter((entry) => !entry.submitted && !entry.self);
  const own = view.entries.find((entry) => entry.self && !entry.submitted) ?? null;
  const aspectLabels = orderedAspectLabels(view.aspectLabels, submitted);
  const noteRows = submitted.filter((entry) => (entry.note ?? "") !== "");
  return (
    <section className="space-y-4" data-testid="interview-evaluations-section">
      <p className={KICKER_CLASSES}>{t("detail.interviewEvaluationsHeading")}</p>
      {submitted.length === 0 ? (
        <p className="text-fg-muted text-meta" data-testid="interview-evaluations-empty">
          {t("detail.evaluationsEmpty")}
        </p>
      ) : (
        <>
          {aspectLabels.map((label) => (
            <div key={label} data-testid="interview-aspect-block">
              <p className="m-0 mb-1 font-semibold text-fg text-meta">{label}</p>
              <PersonAnswerRows
                rows={submitted.flatMap((entry) => {
                  const answer = entry.aspectAnswers.find((a) => a.aspect === label);
                  if (answer === undefined) return [];
                  return [
                    {
                      key: entry.requestId,
                      name: entry.evaluatorName,
                      self: entry.self,
                      body: answerText(answer, tEval("detail.answerSeparator")),
                      pre: answer.type === "text",
                    },
                  ];
                })}
              />
            </div>
          ))}
          <div data-testid="interview-overall-block">
            <p className="m-0 mb-1 font-semibold text-fg text-meta">
              {tEval("detail.overallKicker")}
            </p>
            <PersonAnswerRows
              rows={submitted.map((entry) => ({
                key: entry.requestId,
                name: entry.evaluatorName,
                self: entry.self,
                body:
                  entry.grade === null ? (
                    tCandidates("candidateDetail.gradeNone")
                  ) : (
                    <Chip tier={2}>{gradeLabels[entry.grade]}</Chip>
                  ),
              }))}
            />
          </div>
          {noteRows.length > 0 ? (
            <div data-testid="interview-note-block">
              <p className="m-0 mb-1 font-semibold text-fg text-meta">
                {t("detail.evaluationCommentLabel")}
              </p>
              <PersonAnswerRows
                rows={noteRows.map((entry) => ({
                  key: entry.requestId,
                  name: entry.evaluatorName,
                  self: entry.self,
                  body: entry.note ?? "",
                  pre: true,
                }))}
              />
            </div>
          ) : null}
        </>
      )}
      {collecting.map((entry) => {
        // For each pending request show the days since the request and any reminder on
        // the same line. The agent sends reminders.
        const remindedDays =
          entry.lastRemindedAt === null ? null : waitingDaysOf(new Date(entry.lastRemindedAt));
        return (
          <p
            key={entry.requestId}
            className="text-fg-muted text-meta"
            data-testid="interview-collecting-line"
          >
            {remindedDays === null
              ? t("detail.evaluationCollecting", {
                  name: entry.evaluatorName,
                  days: String(waitingDaysOf(new Date(entry.requestedAt))),
                })
              : t("detail.evaluationCollectingReminded", {
                  name: entry.evaluatorName,
                  days: String(waitingDaysOf(new Date(entry.requestedAt))),
                  reminded:
                    remindedDays === 0
                      ? t("detail.remindedToday")
                      : remindedDays === 1
                        ? t("detail.remindedYesterday")
                        : t("detail.remindedDaysAgo", { days: String(remindedDays) }),
                })}
          </p>
        );
      })}
      {own !== null ? (
        <div className="space-y-2" data-testid="interview-own-turn">
          <p className="text-fg text-meta">{t("detail.ownEvaluationPending")}</p>
          <ButtonLink
            to={`/evaluation-requests/${own.requestId}`}
            variant="solid"
            size="sm"
            data-testid="interview-write-evaluation"
          >
            {t("action.writeEvaluation")}
          </ButtonLink>
        </div>
      ) : null}
      <p className="text-fg-faint text-sub" data-testid="interview-evaluations-privacy">
        {tEval("detail.visibilityNote")}
      </p>
    </section>
  );
}
