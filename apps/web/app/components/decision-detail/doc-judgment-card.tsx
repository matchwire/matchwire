import {
  CANDIDACY_DECISION_NOTE_MAX_LENGTH,
  type EmployerDecision,
  type JobEvalAspect,
} from "@matchwire/schema";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  aspectLabelFieldName,
  parseAspectAnswerFields,
  unansweredRequiredIndices,
} from "../../lib/aspect-answer-form";
import { AspectAnswerFields } from "../aspect-answer-fields";
import { candidacyStateLabel } from "../candidacy-labels";
import { EMPLOYER_ANSWER_ENTERS_LOG } from "../decision-toast-copy";
import {
  DeclineControls,
  type EmployerDecideFields,
  useEmployerDecideSubmission,
} from "../employer-decision-card";
import { KICKER_CLASSES } from "../evaluation-request-panel";
import { Button } from "../ui/button";
import { Field } from "../ui/field";
import { Textarea } from "../ui/input";

/**
 * Both outcomes require the same document review answers. Show missing answers beside
 * their fields before the server validates the decision (D-215).
 */
export function DocJudgmentCard({
  decision,
  aspects,
  disabled,
  onDecided,
  advanceNote,
}: {
  decision: EmployerDecision & { kind: "advance" };
  aspects: readonly JobEvalAspect[];
  disabled: boolean;
  onDecided: () => void;
  /** The consequence note under the verbs (`detail.advanceNote`), rendered even for non-addressees. */
  advanceNote: string;
}) {
  const { t } = useTranslation("staffDecisions");
  const formRef = useRef<HTMLFormElement | null>(null);
  const [errorIndices, setErrorIndices] = useState<readonly number[]>([]);
  const decide = useEmployerDecideSubmission({
    onOk: onDecided,
    onRefused: (refusal) => {
      // The server bone writes to the same fields the client check flags.
      if (refusal.refused === "required_unanswered") {
        setErrorIndices(refusal.missingIndices ?? []);
        return true;
      }
    },
  });

  /**
   * Collect the recording from the card's own form: the `aspect:<i>` fields,
   * the name of the aspect each one answers, and the trimmed non-empty
   * notes, with the client-side required mirror.
   * `null` = blocked (the inline errors are set).
   */
  const collectRecording = (): EmployerDecideFields | null => {
    const form = formRef.current;
    const fields: EmployerDecideFields = { docStage: "1" };
    if (form === null) return fields;
    const formData = new FormData(form);
    const answered = parseAspectAnswerFields(formData, aspects);
    if (answered !== null) {
      const missing = unansweredRequiredIndices(aspects, answered.aspectAnswers);
      if (missing.length > 0) {
        setErrorIndices(missing);
        return null;
      }
    }
    setErrorIndices([]);
    aspects.forEach((aspect, index) => {
      const key = `aspect:${index}`;
      fields[aspectLabelFieldName(index)] = aspect.label;
      if (aspect.type === "multi") {
        const picked = formData
          .getAll(key)
          .filter((value): value is string => typeof value === "string" && value !== "");
        if (picked.length > 0) fields[key] = picked;
        return;
      }
      const value = formData.get(key);
      if (typeof value === "string" && value !== "") fields[key] = value;
    });
    for (const key of ["decidingNote", "handoffNote"] as const) {
      const value = formData.get(key);
      const trimmed = typeof value === "string" ? value.trim() : "";
      if (trimmed !== "") fields[key] = trimmed;
    }
    return fields;
  };

  const nextLabel = candidacyStateLabel(t, "screening_passed");
  return (
    <section
      className="min-w-0 rounded-card border border-border-soft bg-surface p-5 shadow-card"
      aria-label={t("detail.decisionHeading")}
      data-testid="doc-judgment-card"
    >
      <p className={KICKER_CLASSES}>{t("detail.decisionHeading")}</p>
      <form
        ref={formRef}
        className="mt-3 flex flex-col gap-4"
        onSubmit={(event) => event.preventDefault()}
      >
        {aspects.length > 0 ? (
          <div className="flex flex-col gap-2" data-testid="doc-judgment-aspects">
            <p className={KICKER_CLASSES}>{t("detail.docAspectsKicker")}</p>
            <AspectAnswerFields
              aspects={aspects}
              idSuffix="doc-decide"
              errorIndices={errorIndices}
            />
          </div>
        ) : null}
        <div className="flex flex-col gap-2" data-testid="doc-judgment-notes">
          <p className={KICKER_CLASSES}>{t("detail.docNotesKicker")}</p>
          <Field label={t("detail.decidingNoteLabel")}>
            <Textarea
              name="decidingNote"
              rows={2}
              maxLength={CANDIDACY_DECISION_NOTE_MAX_LENGTH}
              disabled={disabled}
              data-testid="doc-judgment-deciding-note"
            />
          </Field>
          <Field label={t("detail.handoffNoteLabel")}>
            <Textarea
              name="handoffNote"
              rows={2}
              maxLength={CANDIDACY_DECISION_NOTE_MAX_LENGTH}
              disabled={disabled}
              data-testid="doc-judgment-handoff-note"
            />
          </Field>
          <p className="m-0 text-fg-faint text-sub" data-testid="doc-judgment-privacy-note">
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
            onClick={() => {
              const extra = collectRecording();
              if (extra === null) return;
              decide(
                { kind: "advance", candidacyId: decision.ref, to: "screening_passed", ...extra },
                {
                  decidedLabel: t("decided.advance", { state: nextLabel }),
                  entersLog: EMPLOYER_ANSWER_ENTERS_LOG.advance,
                },
              );
            }}
          >
            {t("action.advanceTo", { state: nextLabel })}
          </Button>
          <DeclineControls
            fields={{ kind: "advance", candidacyId: decision.ref, to: "declined" }}
            decide={decide}
            disabled={disabled}
            prepare={collectRecording}
          />
        </div>
        {/* Show the consequence of rejection even to a non-addressee viewer. */}
        <p className="m-0 text-fg-faint text-sub" data-testid="advance-consequence-note">
          {advanceNote}
        </p>
      </form>
    </section>
  );
}
