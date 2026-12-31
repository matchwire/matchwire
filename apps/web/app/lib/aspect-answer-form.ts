import {
  EVALUATION_ASPECT_OPTION_MAX_LENGTH,
  EVALUATION_ASPECT_OPTIONS_MAX,
  EVALUATION_ASPECTS_MAX,
  EVALUATION_TEXT_ANSWER_MAX_LENGTH,
  type EvaluationAspectAnswerInput,
  evaluationAspectLabelsSchema,
  type JobEvalAspect,
} from "@matchwire/schema";

/** The hidden field that names the aspect the `aspect:<index>` field beside it answers. */
export function aspectLabelFieldName(index: number): string {
  return `aspect-label:${index}`;
}

/** What a recording form posted: the answers, and the names they answer when the form sent them. */
export interface ParsedAspectAnswerFields {
  aspectAnswers: (EvaluationAspectAnswerInput | null)[];
  /** The names the form sent, in field order — absent when it sent none (the answers then pair by index). */
  aspectLabels?: string[];
}

/**
 * The names a form sent: `aspect-label:0`, `aspect-label:1`, … read until the
 * first index with none. `undefined` = the form sent no names; `null` = a
 * malformed post — names the contract refuses (empty, over-long, repeated, or
 * more than a lane holds).
 */
function readAspectLabelFields(form: FormData): string[] | undefined | null {
  const labels: string[] = [];
  // One past the lane's ceiling is enough to see that a post exceeds it.
  for (let index = 0; index <= EVALUATION_ASPECTS_MAX; index += 1) {
    const raw = form.get(aspectLabelFieldName(index));
    if (typeof raw !== "string") break;
    labels.push(raw);
  }
  if (labels.length === 0) return undefined;
  return evaluationAspectLabelsSchema.safeParse(labels).success ? labels : null;
}

/**
 * The `aspect:<i>` form-field grammar shared by every recording surface —
 * the evaluation page and the doc-decision card. Each field is read against
 * the SERVER's own lane definitions, so the client never declares the
 * form's shape. Per definition type: choice = the picked option's text
 * (radio; "" or absent = unanswered), multi = every picked option
 * (checkboxes; none = unanswered), text = the trimmed body (empty =
 * unanswered).
 *
 * A form that names its aspects (`aspect-label:<i>` beside each field) is
 * read name by name: field i is read as the aspect of name i, wherever that
 * aspect now stands in the lane, and the names are returned for the save to
 * hold the answers by. A name the lane no longer has is read as free text —
 * whether a non-blank answer to it refuses is the save's decision, never
 * this reader's. A form that sends no names is read by index: exactly
 * `aspects.length` fields, never break-on-absent, so an unanswered aspect
 * mid-form cannot truncate the answers behind it.
 *
 * `null` = a malformed post (forged lengths/duplicates the contract would
 * refuse) — the caller 400s.
 */
export function parseAspectAnswerFields(
  form: FormData,
  aspects: readonly JobEvalAspect[],
): ParsedAspectAnswerFields | null {
  const aspectLabels = readAspectLabelFields(form);
  if (aspectLabels === null) return null;
  const types =
    aspectLabels === undefined
      ? aspects.map((aspect) => aspect.type)
      : aspectLabels.map(
          (label) => aspects.find((aspect) => aspect.label === label)?.type ?? "text",
        );
  const aspectAnswers: (EvaluationAspectAnswerInput | null)[] = [];
  for (const [index, type] of types.entries()) {
    const key = `aspect:${index}`;
    if (type === "multi") {
      const picked = [
        ...new Set(
          form
            .getAll(key)
            .filter((value): value is string => typeof value === "string" && value !== ""),
        ),
      ];
      if (
        picked.length > EVALUATION_ASPECT_OPTIONS_MAX ||
        picked.some((value) => value.length > EVALUATION_ASPECT_OPTION_MAX_LENGTH)
      )
        return null;
      aspectAnswers.push(picked.length === 0 ? null : { type: "multi", answer: picked });
      continue;
    }
    const raw = form.get(key);
    const value = typeof raw === "string" ? raw : "";
    if (type === "choice") {
      if (value.length > EVALUATION_ASPECT_OPTION_MAX_LENGTH) return null;
      aspectAnswers.push(value === "" ? null : { type: "choice", answer: value });
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length > EVALUATION_TEXT_ANSWER_MAX_LENGTH) return null;
    aspectAnswers.push(trimmed === "" ? null : { type: "text", answer: trimmed });
  }
  return { aspectAnswers, ...(aspectLabels !== undefined && { aspectLabels }) };
}

/** The client-side mirror of the choke's required check: the blank REQUIRED form indices. */
export function unansweredRequiredIndices(
  aspects: readonly JobEvalAspect[],
  aspectAnswers: readonly (EvaluationAspectAnswerInput | null)[],
): number[] {
  return aspects.flatMap((aspect, index) =>
    aspect.required && (aspectAnswers[index] ?? null) === null ? [index] : [],
  );
}
