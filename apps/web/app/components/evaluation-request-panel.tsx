import {
  EVALUATION_COMMENT_MAX_LENGTH,
  type EvaluationGrade,
  type EvaluationRequestItemEvaluation,
  type JobEvalAspect,
} from "@matchwire/schema";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AspectAnswerFields } from "./aspect-answer-fields";
import { RewriteButton, useRewriteField } from "./rewrite-parts";
import { Radio, RadioGroup } from "./ui/checkbox";
import { FormErrorSummary, type FormErrorSummaryItem } from "./ui/form-error-summary";
import { Textarea } from "./ui/input";

/**
 * The evaluation page's hand: the aspects TYPED as the form defines them
 * (choice = one option, multi = all that apply, text = free text), then the
 * overall grade (S/A/B/no grade — an EXPLICIT choice, so a fresh form has no
 * default), then the comment with Rewrite. Place inside the route-owned
 * `<Form>`; the route reads `aspect:<index>` (answers in form order — the
 * texts are the server's own, snapshotted in the seam, never trusted from
 * the client), `grade`, and `note`. A saved evaluation pre-fills every
 * control; an aspect saved under a text or type no longer on the form simply
 * has no row. Required aspects include a separate required label in
 * their legend, and a failed save is told the D-215 way: the card's own
 * `FormErrorSummary` at the head of the form names every flagged field in
 * form order and takes focus on arrival, while each field keeps its inline
 * error box (`RadioGroup`'s for overall grade and the choice/multi aspects, `Field`'s
 * for text), described through `aria-describedby`.
 */

const GRADES: readonly EvaluationGrade[] = ["S", "A", "B"];

const STACKED_OPTION_CLASSES =
  "w-full cursor-pointer gap-2.5 rounded-slot border border-border-soft bg-surface px-3.5 py-option-y hover:bg-ink-tint has-[input:checked]:border-wire has-[input:checked]:bg-wire-tint";

export const KICKER_CLASSES = "font-semibold text-fg-muted text-legend tracking-wide";

/** Inline field errors the route computed — the client check and the server refusal write the same shape. */
export interface EvaluationPanelErrors {
  /** No overall grade selected on a save attempt. */
  grade?: boolean;
  /** Form indices of required aspects left unanswered. */
  aspects?: readonly number[];
}

export interface EvaluationRequestPanelFieldsProps {
  evaluation: EvaluationRequestItemEvaluation | null;
  /** The request lane's current typed aspects, in form order; empty = the aspect section is absent. */
  aspects: readonly JobEvalAspect[];
  /** Distinguishes test ids when several panels share a page (`-<suffix>`). */
  idSuffix: string;
  /** The route the rewrite fetcher posts to (the page's own action). */
  rewriteAction: string;
  /** Inline errors to flag (undefined = nothing flagged). */
  errors?: EvaluationPanelErrors | undefined;
}

export function EvaluationRequestPanelFields({
  evaluation,
  aspects,
  idSuffix,
  rewriteAction,
  errors,
}: EvaluationRequestPanelFieldsProps) {
  const { t } = useTranslation("evaluationRequests");
  const { t: tCandidates } = useTranslation("candidates");
  const suffix = `-${idSuffix}`;
  const noteId = useId();
  // Controlled so Rewrite can replace the text in place (the reply composer idiom).
  const [note, setNote] = useState(evaluation?.note ?? "");
  const rewrite = useRewriteField({
    field: "evaluation.note",
    value: note,
    onReplace: setNote,
    action: rewriteAction,
  });
  const gradeLabels: Record<EvaluationGrade, string> = {
    S: tCandidates("candidateDetail.gradeS"),
    A: tCandidates("candidateDetail.gradeA"),
    B: tCandidates("candidateDetail.gradeB"),
  };
  // The summary's list, in FORM order (aspects, then overall grade), each item jumping
  // to the field's first control. Memoised on `errors`' identity ALONE: the
  // route writes a NEW object per failed save, so a new failure is a new
  // arrival (focus), and a re-render of the same failure is not (the part's
  // contract). `aspects` is loader data and gets a new identity on every
  // revalidation — another card's successful save included — so listing it
  // would re-arm this card's focus on a failure the person already saw.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `errors`' identity is the arrival (D-215); `aspects` re-identifies on revalidation and `t` only on a locale switch, neither of which is a new failure, and `suffix` never changes.
  const summaryItems = useMemo<FormErrorSummaryItem[]>(() => {
    if (errors === undefined) return [];
    const items: FormErrorSummaryItem[] = [];
    for (const index of errors.aspects ?? []) {
      const aspect = aspects[index];
      if (aspect === undefined) continue;
      items.push({
        label: aspect.label,
        message: t("detail.aspectRequiredError"),
        targetTestId:
          aspect.type === "text"
            ? `evaluation-aspect-${index}-text${suffix}`
            : `evaluation-aspect-${index}-opt-0${suffix}`,
      });
    }
    if (errors.grade === true) {
      items.push({
        label: t("detail.overallKicker"),
        message: t("detail.overallRequiredError"),
        targetTestId: `evaluation-grade-s${suffix}`,
      });
    }
    return items;
  }, [errors]);
  return (
    <>
      <FormErrorSummary items={summaryItems} testId={`evaluation-error-summary${suffix}`} />
      {aspects.length > 0 ? (
        <div className="flex flex-col gap-2" data-testid={`evaluation-aspects${suffix}`}>
          <p className={KICKER_CLASSES}>{t("detail.aspectsKicker")}</p>
          {/* The typed controls are the shared recording part: the
              doc-decision judgment card renders the same fields. */}
          <AspectAnswerFields
            aspects={aspects}
            idSuffix={idSuffix}
            savedAnswers={evaluation?.aspectAnswers}
            errorIndices={errors?.aspects}
          />
        </div>
      ) : null}
      <div className="flex flex-col gap-2">
        <RadioGroup
          label={t("detail.overallKicker")}
          required
          error={errors?.grade === true ? t("detail.overallRequiredError") : undefined}
          errorTestId={`evaluation-grade-error${suffix}`}
        >
          <div className="flex flex-col gap-1">
            {GRADES.map((grade) => (
              <Radio
                key={grade}
                name="grade"
                value={grade}
                labelClassName={STACKED_OPTION_CLASSES}
                defaultChecked={evaluation?.grade === grade}
                data-testid={`evaluation-grade-${grade.toLowerCase()}${suffix}`}
              >
                {gradeLabels[grade]}
              </Radio>
            ))}
            <Radio
              name="grade"
              value=""
              labelClassName={STACKED_OPTION_CLASSES}
              // The overall grade is required. Choosing no grade is an explicit
              // choice, so a fresh form starts with nothing selected.
              defaultChecked={evaluation !== null && evaluation.grade === null}
              data-testid={`evaluation-grade-none${suffix}`}
            >
              {tCandidates("candidateDetail.gradeNone")}
            </Radio>
          </div>
        </RadioGroup>
      </div>
      <div className="flex flex-col gap-1.5">
        {/* The heading and the pill share a line while both fit; where they
            do not, the pill moves whole under the heading, at the line's start. */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={noteId} className="text-fg-muted text-meta">
            {t("detail.commentLabel")}
          </label>
          <RewriteButton control={rewrite} testId={`evaluation-rewrite${suffix}`} />
        </div>
        <Textarea
          id={noteId}
          aria-describedby={`${noteId}-hint`}
          name="note"
          rows={3}
          value={note}
          maxLength={EVALUATION_COMMENT_MAX_LENGTH}
          onChange={(event) => setNote(event.target.value)}
          data-testid={`evaluation-note${suffix}`}
          data-rewrite-field="evaluation.note"
        />
        <span id={`${noteId}-hint`} className="text-fg-muted text-sub">
          {t("detail.commentHint")}
        </span>
      </div>
    </>
  );
}

/** The requester's / admin's read-only face of one saved evaluation (or its absence). */
export function EvaluationRequestReadOnly({
  evaluation,
  idSuffix,
}: {
  evaluation: EvaluationRequestItemEvaluation | null;
  idSuffix: string;
}) {
  const { t } = useTranslation("evaluationRequests");
  const { t: tCandidates } = useTranslation("candidates");
  const suffix = `-${idSuffix}`;
  const gradeLabels: Record<EvaluationGrade, string> = {
    S: tCandidates("candidateDetail.gradeS"),
    A: tCandidates("candidateDetail.gradeA"),
    B: tCandidates("candidateDetail.gradeB"),
  };
  if (evaluation === null) {
    return (
      <p className="m-0 text-fg-muted text-meta" data-testid={`evaluation-readonly${suffix}`}>
        {t("detail.noEvaluation")}
      </p>
    );
  }
  return (
    <dl className="m-0 flex flex-col gap-3" data-testid={`evaluation-readonly${suffix}`}>
      <div>
        <dt className={KICKER_CLASSES}>{t("detail.overallKicker")}</dt>
        <dd className="m-0 mt-1 font-semibold text-body text-fg">
          {evaluation.grade === null
            ? tCandidates("candidateDetail.gradeNone")
            : gradeLabels[evaluation.grade]}
        </dd>
      </div>
      {evaluation.aspectAnswers.length > 0 ? (
        <div>
          <dt className={KICKER_CLASSES}>{t("detail.aspectsKicker")}</dt>
          <dd className="m-0 mt-1">
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {evaluation.aspectAnswers.map((entry) => (
                <li key={entry.aspect} className="flex flex-wrap items-baseline gap-x-2 text-meta">
                  <span
                    className="flex-auto wrap-anywhere text-fg"
                    data-testid="saved-evaluation-aspect"
                  >
                    {entry.aspect}
                  </span>
                  <span
                    className="wrap-anywhere font-semibold text-fg"
                    data-testid="saved-evaluation-answer"
                  >
                    {entry.type === "multi"
                      ? entry.answer.join(t("detail.answerSeparator"))
                      : entry.answer}
                  </span>
                </li>
              ))}
            </ul>
          </dd>
        </div>
      ) : null}
      <div>
        <dt className={KICKER_CLASSES}>{t("detail.commentKicker")}</dt>
        <dd className="m-0 mt-1 whitespace-pre-wrap text-fg text-meta">
          {evaluation.note === "" ? t("detail.noComment") : evaluation.note}
        </dd>
      </div>
    </dl>
  );
}
