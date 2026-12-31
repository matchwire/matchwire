import { type CandidateEvaluation, EVALUATION_COMMENT_MAX_LENGTH } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { Radio, RadioGroup } from "./ui/checkbox";
import { Field } from "./ui/field";
import { Textarea } from "./ui/input";

/**
 * Shared evaluation fields: one four-value grade axis and one short comment.
 * The candidate room renders it; the room owns the surrounding
 * form and posts to the single `saveCandidateEvaluation` writer.
 */

/**
 * Parse the evaluation panel form. A fresh form has no grade picked, and
 * posting it unchanged is a legitimate save of no grade (D-221): an absent `grade`
 * reads as the explicit "" pick (`null`). Returns `null` only on a malformed
 * grade (a value outside S/A/B/""); the comment's changed-value 300-char
 * limit is seam-owned (the route actions surface the typed `note_too_long`
 * refusal as a 400).
 */
export function parseEvaluationForm(form: FormData): {
  grade: "S" | "A" | "B" | null;
  note: string;
} | null {
  const grade = form.get("grade") ?? "";
  const isMalformedGrade = grade !== "S" && grade !== "A" && grade !== "B" && grade !== "";
  if (isMalformedGrade) return null;
  const rawNote = form.get("note");
  return {
    grade: grade === "" ? null : grade,
    note: typeof rawNote === "string" ? rawNote : "",
  };
}

/** The hidden fields that carry the grade and the comment the form was drawn with. */
export const OPENED_GRADE_FIELD = "openedGrade";
export const OPENED_NOTE_FIELD = "openedNote";

/** A no-JS post sends a line break as CRLF where a fetcher post sends LF. */
function sameLines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * The fields the person changed since the form was drawn: a grade or a
 * comment equal to the opened value the form carried beside it is left out,
 * so a save writes only what was changed and a value someone else saved in
 * the meantime stays. A never-evaluated candidate opens as no grade (""), the
 * same token nothing-picked posts. A field posted without its opened value
 * is taken as changed. Returns `null` on an opened grade outside S/A/B/"" or
 * an opened value that is not text.
 */
export function changedEvaluationFields(
  form: FormData,
  parsed: { grade: "S" | "A" | "B" | null; note: string },
): { grade?: "S" | "A" | "B" | null; note?: string } | null {
  const openedGrade = form.get(OPENED_GRADE_FIELD);
  const openedNote = form.get(OPENED_NOTE_FIELD);
  const isMalformedOpenedGrade =
    openedGrade !== null &&
    openedGrade !== "S" &&
    openedGrade !== "A" &&
    openedGrade !== "B" &&
    openedGrade !== "";
  if (isMalformedOpenedGrade) return null;
  if (openedNote !== null && typeof openedNote !== "string") return null;
  const isGradeChanged = openedGrade === null || (parsed.grade ?? "") !== openedGrade;
  const isNoteChanged = openedNote === null || sameLines(parsed.note) !== sameLines(openedNote);
  return {
    ...(isGradeChanged && { grade: parsed.grade }),
    ...(isNoteChanged && { note: parsed.note }),
  };
}

export interface EvaluationPanelFieldsProps {
  /**
   * The evaluation the form opens with, or null when never evaluated. The
   * hidden opened values are read from it, so the owner keeps it at the read
   * the visible fields show.
   */
  evaluation: CandidateEvaluation | null;
}

/** The panel's form fields — place inside a route-owned `<Form method="post">`. */
export function EvaluationPanelFields({ evaluation }: EvaluationPanelFieldsProps) {
  const { t } = useTranslation("candidates");
  return (
    <>
      <input type="hidden" name={OPENED_GRADE_FIELD} value={evaluation?.grade ?? ""} />
      <input type="hidden" name={OPENED_NOTE_FIELD} value={evaluation?.note ?? ""} />
      <RadioGroup label={t("candidateDetail.gradeLegend")}>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          <Radio
            name="grade"
            value="S"
            defaultChecked={evaluation?.grade === "S"}
            data-testid="evaluation-grade-s"
          >
            {t("candidateDetail.gradeS")}
          </Radio>
          <Radio
            name="grade"
            value="A"
            defaultChecked={evaluation?.grade === "A"}
            data-testid="evaluation-grade-a"
          >
            {t("candidateDetail.gradeA")}
          </Radio>
          <Radio
            name="grade"
            value="B"
            defaultChecked={evaluation?.grade === "B"}
            data-testid="evaluation-grade-b"
          >
            {t("candidateDetail.gradeB")}
          </Radio>
          <Radio
            name="grade"
            value=""
            // no grade is a saved value, never a default (D-221): an unevaluated
            // candidate shows nothing picked, the same as the evaluation page.
            defaultChecked={evaluation !== null && evaluation.grade === null}
            data-testid="evaluation-grade-none"
          >
            {t("candidateDetail.gradeNone")}
          </Radio>
        </div>
      </RadioGroup>
      <Field label={t("candidateDetail.commentLabel")} hint={t("candidateDetail.commentHint")}>
        <Textarea
          name="note"
          defaultValue={evaluation?.note ?? ""}
          maxLength={EVALUATION_COMMENT_MAX_LENGTH}
          rows={3}
          data-testid="evaluation-note"
        />
      </Field>
    </>
  );
}
