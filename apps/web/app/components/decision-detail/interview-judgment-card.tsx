import { CANDIDACY_DECISION_NOTE_MAX_LENGTH, type EmployerDecision } from "@matchwire/schema";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { EMPLOYER_ANSWER_ENTERS_LOG } from "../decision-toast-copy";
import {
  CandidateIntentChip,
  DeclineControls,
  type EmployerDecideFields,
  type EmployerDecideSubmit,
} from "../employer-decision-card";
import { KICKER_CLASSES } from "../evaluation-request-panel";
import { Button } from "../ui/button";
import { Field } from "../ui/field";
import { Textarea } from "../ui/input";

/**
 * The post-interview judgment card: the interviewing
 * leg's decision as ONE set — one optional note on the deciding factor (the deciding
 * attendee's own reasoning already lives in their evaluation, so this card
 * carries exactly one note field), the candidate's intent chip (the fact read
 * next to the verbs — the home card no longer shows it), and the verb pair
 * (pass or decline in two steps). Both verbs collect the same recording;
 * it rides the verdict's own transaction (`recordInterviewVerdict`) and is
 * never a separate save. The offer action stays outside the card's recording set — the caller renders it
 * below.
 */
export function InterviewJudgmentCard({
  decision,
  decide,
  disabled,
}: {
  decision: EmployerDecision & { kind: "advance" };
  decide: EmployerDecideSubmit;
  disabled: boolean;
}) {
  const { t } = useTranslation("staffDecisions");
  const formRef = useRef<HTMLFormElement | null>(null);
  const doneSlot = decision.doneSlot ?? null;
  if (doneSlot === null) return null;

  const collectRecording = (): EmployerDecideFields => {
    const fields: EmployerDecideFields = { interviewStage: "1" };
    const form = formRef.current;
    if (form === null) return fields;
    const value = new FormData(form).get("decidingNote");
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed !== "") fields.decidingNote = trimmed;
    return fields;
  };

  return (
    <section
      className="min-w-0 rounded-card border border-border-soft bg-surface p-5 shadow-card"
      aria-label={t("detail.decisionHeading")}
      data-testid="interview-judgment-card"
    >
      <p className={KICKER_CLASSES}>{t("detail.decisionHeading")}</p>
      <p className="m-0 mt-2">
        <CandidateIntentChip doneSlot={doneSlot} />
      </p>
      <form
        ref={formRef}
        className="mt-3 flex flex-col gap-4"
        onSubmit={(event) => event.preventDefault()}
      >
        <div className="flex flex-col gap-2" data-testid="interview-judgment-notes">
          <p className={KICKER_CLASSES}>{t("detail.docNotesKicker")}</p>
          <Field label={t("detail.decidingNoteLabel")}>
            <Textarea
              name="decidingNote"
              rows={2}
              maxLength={CANDIDACY_DECISION_NOTE_MAX_LENGTH}
              disabled={disabled}
              data-testid="interview-judgment-deciding-note"
            />
          </Field>
          <p className="m-0 text-fg-faint text-sub" data-testid="interview-judgment-privacy-note">
            {t("detail.recordPrivacyNote")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="solid"
            intent="human-decision"
            disabled={disabled}
            data-testid="decision-advance-pass"
            onClick={() =>
              decide(
                {
                  kind: "advance",
                  verdictOp: "record",
                  slotId: doneSlot.slotId,
                  verdict: "passed",
                  ...collectRecording(),
                },
                {
                  decidedLabel: t("decided.verdictPassed"),
                  entersLog: EMPLOYER_ANSWER_ENTERS_LOG.verdictPassed,
                },
              )
            }
          >
            {t("action.markPass")}
          </Button>
          <DeclineControls
            fields={{
              kind: "advance",
              verdictOp: "record",
              slotId: doneSlot.slotId,
              verdict: "declined",
            }}
            decide={decide}
            disabled={disabled}
            prepare={collectRecording}
          />
        </div>
        {/* Passing the interview leaves the current stage unchanged. */}
        <p className="m-0 text-fg-faint text-sub" data-testid="interview-pass-note">
          {t("detail.interviewPassNote")}
        </p>
      </form>
    </section>
  );
}
