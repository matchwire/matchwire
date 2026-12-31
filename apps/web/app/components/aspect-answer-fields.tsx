import {
  EVALUATION_TEXT_ANSWER_MAX_LENGTH,
  type EvaluationAspectAnswer,
  type JobEvalAspect,
} from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { aspectLabelFieldName } from "../lib/aspect-answer-form";
import { Checkbox, Radio, RadioGroup } from "./ui/checkbox";
import { Field } from "./ui/field";
import { Textarea } from "./ui/input";

const SEGMENT_OPTION_CLASSES =
  "cursor-pointer rounded-full border border-border-soft bg-surface px-3 py-0.5 text-meta hover:bg-ink-tint has-[input:checked]:border-wire has-[input:checked]:bg-wire-tint";

/**
 * The typed aspect controls shared by every recording surface — the
 * evaluation panel and the doc-decision judgment card:
 * A single choice starts blank and optional questions offer an empty option
 * to clear a saved answer. Multi-select accepts all that apply. Text accepts
 * free input. Place the controls inside the host form. The
 * fields are named `aspect:<index>` in form order, each beside a hidden
 * `aspect-label:<index>` naming the aspect it answers — the key a save can
 * hold the answer by when the form moved after the surface was read (the
 * recorded text stays the server's own reading, never this field). Required
 * aspects carry a separate required marker in the legend, and a refusal
 * is the field's own error box — `Field`'s for text, `RadioGroup`'s for the
 * radio/checkbox groups, each described through `aria-describedby` (D-215) —
 * the wording shared verbatim with the evaluation page. `savedAnswers`
 * prefill by label AND type, so a reworded or retyped aspect simply has no
 * prefill.
 */
export function AspectAnswerFields({
  aspects,
  idSuffix,
  savedAnswers,
  errorIndices,
}: {
  aspects: readonly JobEvalAspect[];
  /** Distinguishes test ids when several panels share a page (`-<suffix>`). */
  idSuffix: string;
  savedAnswers?: readonly EvaluationAspectAnswer[] | undefined;
  /** Form indices of required aspects flagged unanswered (undefined = nothing flagged). */
  errorIndices?: readonly number[] | undefined;
}) {
  const { t } = useTranslation("evaluationRequests");
  const { t: tCommon } = useTranslation("common");
  const suffix = `-${idSuffix}`;
  const savedAnswer = (aspect: JobEvalAspect): EvaluationAspectAnswer | undefined =>
    savedAnswers?.find((entry) => entry.aspect === aspect.label && entry.type === aspect.type);
  // The multi legend keeps its hint after the mark, so it places the word
  // itself (the same separate-word shape RadioGroup's `required` renders).
  const requiredMark = <span className="text-legend text-fg-faint">{tCommon("ui.required")}</span>;
  return (
    <>
      {aspects.map((aspect, index) => {
        const saved = savedAnswer(aspect);
        const flagged = errorIndices?.includes(index) === true;
        const error = flagged ? t("detail.aspectRequiredError") : undefined;
        const errorTestId = `evaluation-aspect-error-${index}${suffix}`;
        if (aspect.type === "text") {
          return (
            <div key={aspect.label} data-testid={`evaluation-aspect${suffix}`}>
              <input type="hidden" name={aspectLabelFieldName(index)} value={aspect.label} />
              <Field
                label={
                  <span className="wrap-anywhere" data-testid="evaluation-aspect-label">
                    {aspect.label}
                  </span>
                }
                required={aspect.required}
                error={error}
                errorTestId={errorTestId}
              >
                <Textarea
                  name={`aspect:${index}`}
                  rows={2}
                  maxLength={EVALUATION_TEXT_ANSWER_MAX_LENGTH}
                  defaultValue={saved?.type === "text" ? saved.answer : ""}
                  data-testid={`evaluation-aspect-${index}-text${suffix}`}
                />
              </Field>
            </div>
          );
        }
        if (aspect.type === "multi") {
          return (
            <div key={aspect.label} data-testid={`evaluation-aspect${suffix}`}>
              <input type="hidden" name={aspectLabelFieldName(index)} value={aspect.label} />
              <RadioGroup
                label={
                  <>
                    <span className="wrap-anywhere" data-testid="evaluation-aspect-label">
                      {aspect.label}
                    </span>
                    {aspect.required ? <> {requiredMark}</> : null}{" "}
                    <span className="font-normal normal-case text-fg-faint tracking-normal">
                      {t("detail.multiHint")}
                    </span>
                  </>
                }
                error={error}
                errorTestId={errorTestId}
              >
                <div className="flex flex-wrap gap-1.5">
                  {aspect.options.map((option, at) => (
                    <Checkbox
                      key={option}
                      name={`aspect:${index}`}
                      value={option}
                      labelClassName={SEGMENT_OPTION_CLASSES}
                      defaultChecked={saved?.type === "multi" && saved.answer.includes(option)}
                      data-testid={`evaluation-aspect-${index}-opt-${at}${suffix}`}
                    >
                      <span className="wrap-anywhere" data-testid="evaluation-aspect-option">
                        {option}
                      </span>
                    </Checkbox>
                  ))}
                </div>
              </RadioGroup>
            </div>
          );
        }
        return (
          <div key={aspect.label} data-testid={`evaluation-aspect${suffix}`}>
            <input type="hidden" name={aspectLabelFieldName(index)} value={aspect.label} />
            <RadioGroup
              label={
                <span className="wrap-anywhere" data-testid="evaluation-aspect-label">
                  {aspect.label}
                </span>
              }
              required={aspect.required}
              error={error}
              errorTestId={errorTestId}
            >
              <div className="flex flex-wrap gap-1.5">
                {aspect.options.map((option, at) => (
                  <Radio
                    key={option}
                    name={`aspect:${index}`}
                    value={option}
                    labelClassName={SEGMENT_OPTION_CLASSES}
                    defaultChecked={saved?.type === "choice" && saved.answer === option}
                    data-testid={`evaluation-aspect-${index}-opt-${at}${suffix}`}
                  >
                    <span className="wrap-anywhere" data-testid="evaluation-aspect-option">
                      {option}
                    </span>
                  </Radio>
                ))}
                {aspect.required ? null : (
                  // A fresh form has no selection. Choosing `detail.aspectNone` clears
                  // a saved answer.
                  <Radio
                    name={`aspect:${index}`}
                    value=""
                    labelClassName={SEGMENT_OPTION_CLASSES}
                    data-testid={`evaluation-aspect-${index}-none${suffix}`}
                  >
                    {t("detail.aspectNone")}
                  </Radio>
                )}
              </div>
            </RadioGroup>
          </div>
        );
      })}
    </>
  );
}
