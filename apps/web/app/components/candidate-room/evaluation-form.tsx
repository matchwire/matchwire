import type { CandidateEvaluation } from "@matchwire/schema";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EvaluationPanelFields } from "../evaluation-panel";
import { Button } from "../ui/button";
import { RoomHiddenFields, useRoomFormEnv } from "./form-env";

const SAVE_VERB = "save-evaluation";

function gradeInputs(form: HTMLFormElement): HTMLInputElement[] {
  return [...form.querySelectorAll<HTMLInputElement>('input[type="radio"][name="grade"]')];
}

function pickedGrade(form: HTMLFormElement): string {
  return gradeInputs(form).find((input) => input.checked)?.value ?? "";
}

function noteInput(form: HTMLFormElement): HTMLTextAreaElement | null {
  return form.querySelector<HTMLTextAreaElement>('textarea[name="note"]');
}

/**
 * The room's quick evaluation form. The visible fields are uncontrolled and
 * keep what they showed through every other reread of the room, so the
 * opened values the form posts beside them are held at the same read — an
 * opened value that moved ahead of a field still showing the old one would
 * post that old one as a change. Both move only when this form's own save
 * comes back with a new read of the room: the fields then show the saved
 * evaluation, except a field the person went on editing while the save was
 * in flight. A save that comes back without a new read (its reread was cut
 * off) moves nothing — the read at hand is the one from before the save.
 */
export function RoomEvaluationForm({ evaluation }: { evaluation: CandidateEvaluation | null }) {
  const { t } = useTranslation("candidates");
  const { Form, action, answer, sending } = useRoomFormEnv();
  const [opened, setOpened] = useState(evaluation);
  const formRef = useRef<HTMLFormElement>(null);
  const save = useRef<{
    grade: string;
    note: string;
    readAtSubmit: CandidateEvaluation | null;
    isInFlight: boolean;
  } | null>(null);

  useEffect(() => {
    if (sending === SAVE_VERB) {
      if (save.current !== null) save.current.isInFlight = true;
      return;
    }
    // Another hand took the fetcher: this save's answer will never arrive.
    if (typeof sending === "string" && sending !== "") {
      save.current = null;
      return;
    }
    const posted = save.current;
    if (sending !== null || posted === null || !posted.isInFlight) return;
    save.current = null;
    const form = formRef.current;
    const isSaved =
      typeof answer === "object" && answer !== null && "ok" in answer && answer.ok === true;
    if (!isSaved || form === null || evaluation === posted.readAtSubmit) return;
    setOpened(evaluation);
    const savedGrade = evaluation?.grade ?? "";
    const shown = pickedGrade(form);
    if (shown === posted.grade && shown !== savedGrade) {
      for (const input of gradeInputs(form)) {
        input.checked = evaluation !== null && input.value === savedGrade;
      }
    }
    const note = noteInput(form);
    if (note !== null && note.value === posted.note) note.value = evaluation?.note ?? "";
  }, [sending, answer, evaluation]);

  return (
    <Form
      ref={formRef}
      method="post"
      {...(action !== undefined && { action })}
      className="flex flex-col gap-4"
      // A browser restoring this form on back/forward would put the old
      // picks beside the new read's opened values.
      autoComplete="off"
      data-testid="evaluation-form"
      onSubmit={(event) => {
        save.current = {
          grade: pickedGrade(event.currentTarget),
          note: noteInput(event.currentTarget)?.value ?? "",
          readAtSubmit: evaluation,
          // A second press while the first is in flight replaces the send
          // under the same verb, so the effect will not run again to mark it.
          isInFlight: sending === SAVE_VERB,
        };
      }}
    >
      <RoomHiddenFields />
      <input type="hidden" name="_action" value={SAVE_VERB} />
      <EvaluationPanelFields evaluation={opened} />
      <div>
        <Button type="submit" variant="solid" data-testid="evaluation-save">
          {t("common:action.save")}
        </Button>
      </div>
    </Form>
  );
}
