import { INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH } from "@matchwire/schema";
import { type ReactNode, useId, useState } from "react";
import { requestDecisionUndo } from "./decision-undo";
import { Button } from "./ui/button";
import { Confirm } from "./ui/confirm";
import { Input } from "./ui/input";

/**
 * The person's cancel of a confirmed interview (D-139) — ONE hand
 * drawn in two homes, the room's rail and the history row: a danger trigger,
 * one confirm in place (never a modal) with the optional line of the time
 * bands that suit them (no reason is asked, product canon §3 7–8), and the
 * confirm publishes the decision-undo channel's terminal hand to the
 * `/decisions` action (`slotOp: "cancel"`), the company's history row's twin.
 * The resident sender owns the fetcher, so the report outlives the surface
 * the loader's re-read replaces. Each home passes its own words and test ids;
 * the shape and the send are shared so the two can never drift.
 */
export interface InterviewCancelConfirmProps {
  slotId: string;
  /** The armed face's question — the slot, the company, the consequence. */
  question: ReactNode;
  labels: {
    trigger: string;
    noteLabel: string;
    notePlaceholder: string;
    noteHelp: string;
    confirm: string;
    dismiss: string;
  };
  testIds: {
    open: string;
    note: string;
    confirm: string;
  };
  /** The trigger's size and width: the rail draws a full-width hand, the row a small one. */
  triggerSize?: "sm" | "md";
  triggerClassName?: string;
}

export function InterviewCancelConfirm({
  slotId,
  question,
  labels,
  testIds,
  triggerSize,
  triggerClassName,
}: InterviewCancelConfirmProps) {
  const [confirming, setConfirming] = useState(false);
  const [note, setNote] = useState("");
  const noteId = useId();

  return (
    <Confirm
      variant="danger"
      armed={confirming}
      onArmedChange={(armed) => {
        setConfirming(armed);
        // Dismissing (the button or Escape) empties the line: the words
        // belong to the cancel they ride, not to the surface.
        if (!armed) setNote("");
      }}
      cancelLabel={labels.dismiss}
      trigger={
        <Button
          className={triggerClassName}
          variant="danger"
          data-testid={testIds.open}
          {...(triggerSize !== undefined && { size: triggerSize })}
        >
          {labels.trigger}
        </Button>
      }
      question={
        <span className="flex flex-col gap-2">
          {question}
          <label htmlFor={noteId} className="text-fg text-sub">
            {labels.noteLabel}
          </label>
          <Input
            id={noteId}
            value={note}
            maxLength={INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH}
            placeholder={labels.notePlaceholder}
            data-testid={testIds.note}
            onChange={(event) => setNote(event.target.value)}
          />
          <span className="text-fg-faint text-sub">{labels.noteHelp}</span>
        </span>
      }
    >
      <Button
        variant="danger"
        data-testid={testIds.confirm}
        {...(triggerSize !== undefined && { size: triggerSize })}
        onClick={() => {
          const words = note.trim();
          setConfirming(false);
          setNote("");
          requestDecisionUndo({
            realm: "candidate",
            fields: {
              kind: "slot",
              slotOp: "cancel",
              cancelSlotId: slotId,
              ...(words === "" ? {} : { availabilityNote: words }),
            },
            report: "terminal",
          });
        }}
      >
        {labels.confirm}
      </Button>
    </Confirm>
  );
}
