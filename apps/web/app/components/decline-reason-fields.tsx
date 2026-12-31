import { MATCH_DECLINE_REASON_KINDS, type MatchDeclineReasonKind } from "@matchwire/schema";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { dateInputValueMonthsFromNow } from "../lib/intl-format";
import { declineReasonKindLabels } from "./decline-reason-labels";
import { Button } from "./ui/button";
import { cn, FOCUS_RING } from "./ui/cn";
import { Field } from "./ui/field";
import { Input, Textarea } from "./ui/input";

/**
 * The reasoned-decline acceptance fields: reason kind (required,
 * closed 3-kind vocabulary), free-text note (required for `company_unfit`),
 * and — for `timing_not_now` only — a resume date with six-month and one-year presets.
 * Every web decline path renders these inside its OWN two-step confirm
 * (queue/panel/home/room card and the candidacy room), so the adjudication
 * that every decline requires a reason holds on every surface; the boundary re-enforces
 * with typed 400s. Controlled by the host; inputs carry `name` attributes so
 * a real-`<Form>` host submits them natively while a fetcher host reads the
 * controlled state. The hosting confirm surface owns presentation; reversal
 * postures come from the docs/decisions/0138 policy table.
 */

export interface DeclineReasonValue {
  kind: MatchDeclineReasonKind | "";
  note: string;
  resumeAt: string;
}

/** The empty acceptance state every host starts from. */
export const EMPTY_DECLINE_REASON: DeclineReasonValue = { kind: "", note: "", resumeAt: "" };

/** True ⇔ the kind-specific requirements are met and the decline may be confirmed. */
export function declineReasonComplete(value: DeclineReasonValue): boolean {
  if (
    value.kind === "" ||
    (value.kind === "company_unfit" && value.note.trim() === "") ||
    (value.kind === "timing_not_now" && value.resumeAt === "")
  )
    return false;
  return true;
}

export function DeclineReasonFields({
  value,
  onChange,
  disabled = false,
}: {
  value: DeclineReasonValue;
  onChange: (next: DeclineReasonValue) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation("staffDecisions");
  const kindLabels = declineReasonKindLabels(t);
  // Cards repeat per decision on one page — the radio group name must be
  // instance-unique or the browser folds every card into one group.
  const groupName = useId();
  const noteHintId = useId();
  return (
    <div className="flex w-full flex-col gap-2 text-left">
      {/* The submitted kind: the visible radios carry an instance-unique group
          name, so a real-Form host reads the selection from this mirror. */}
      <input type="hidden" name="declineKind" value={value.kind} />
      <fieldset
        aria-label={t("declineReason.kindLabel")}
        className="m-0 flex flex-col gap-1 border-0 p-0"
        data-testid="decision-decline-kinds"
      >
        {MATCH_DECLINE_REASON_KINDS.map((kind) => (
          // The label reaches the touch floor and centres its one child; that
          // child keeps the mark beside the reason's first line (D-344).
          <label
            key={kind}
            className="coarse-hit-target flex cursor-pointer items-center text-fg text-meta"
          >
            <span className="flex min-w-0 flex-1 items-start gap-2">
              <input
                type="radio"
                name={groupName}
                value={kind}
                checked={value.kind === kind}
                disabled={disabled}
                onChange={() => onChange({ ...value, kind })}
                className={cn("mt-radio-align accent-current", FOCUS_RING)}
                data-testid={`decision-decline-kind-${kind}`}
              />
              <span className="block">{kindLabels[kind]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <Field
        label={
          value.kind === "company_unfit"
            ? t("declineReason.noteLabelRequired")
            : t("declineReason.noteLabel")
        }
        hint={<span id={noteHintId}>{t("declineReason.noteHint")}</span>}
      >
        <Textarea
          rows={2}
          name="declineNote"
          value={value.note}
          required={value.kind === "company_unfit"}
          disabled={disabled}
          placeholder={t("declineReason.notePlaceholder")}
          aria-describedby={noteHintId}
          data-testid="decision-decline-note"
          onChange={(event) => onChange({ ...value, note: event.target.value })}
        />
      </Field>
      {value.kind === "timing_not_now" ? (
        <div className="flex flex-col gap-1.5">
          <Field label={t("declineReason.resumeAtLabel")}>
            <Input
              type="date"
              name="declineResumeAt"
              value={value.resumeAt}
              required
              disabled={disabled}
              data-testid="decision-decline-resume-at"
              onChange={(event) => onChange({ ...value, resumeAt: event.target.value })}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={disabled}
              data-testid="decision-decline-resume-preset-6m"
              onClick={() => onChange({ ...value, resumeAt: dateInputValueMonthsFromNow(6) })}
            >
              {t("declineReason.preset6m")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={disabled}
              data-testid="decision-decline-resume-preset-1y"
              onClick={() => onChange({ ...value, resumeAt: dateInputValueMonthsFromNow(12) })}
            >
              {t("declineReason.preset1y")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
