import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { Form } from "react-router";
import {
  DeclineReasonFields,
  type DeclineReasonValue,
  declineReasonComplete,
  EMPTY_DECLINE_REASON,
} from "./decline-reason-fields";
import { Button } from "./ui/button";
import { ConfirmPopover } from "./ui/confirm-popover";

/**
 * The employer's reasoned decline, one face for every web host (the pipeline
 * page and the agreed-terms chat — D-069): two-step
 * confirmation on the ConfirmPopover face, the second step carrying the
 * reason acceptance (ADR-0137). With `verdictSlotId` the decline
 * records the slot verdict — the seam composes the same terminal transition
 * plus the reason record atomically; with `agreementId` it ends the
 * selection on those agreed terms and with `jobId` the one on that job,
 * whether or not a selection record exists yet; otherwise it posts the plain transition with the same fields. A record, never a decision of the person's: no amber
 * (D-058).
 */
export function VerdictDeclineSection({
  verdictSlotId,
  agreementId,
  jobId,
  submitSave,
  disabled = false,
  sending = false,
  testIds = { open: "decline-open", confirm: "decline-confirm" },
}: {
  verdictSlotId?: string;
  /** The agreed terms whose selection the pass ends (the chat's terms row); never with `verdictSlotId`. */
  agreementId?: string;
  /** The job of a chat whose selection the pass ends before an interview was proposed; alone, like `agreementId`. */
  jobId?: string;
  submitSave: (event: FormEvent<HTMLFormElement>) => boolean;
  /**
   * The host rail's in-flight face (README §8 inline progress): `disabled` while any
   * send on the rail is in flight — the trigger cannot open the face and the
   * confirm cannot send — and `sending` while the in-flight send is THIS
   * decline's, worn by the trigger the closed face returned to.
   */
  disabled?: boolean;
  sending?: boolean;
  /** The host's test ids for the trigger and the confirm — the pipeline page keeps the bare names. */
  testIds?: { open: string; confirm: string };
}) {
  const { t } = useTranslation("pipeline");
  const [reason, setReason] = useState<DeclineReasonValue>(EMPTY_DECLINE_REASON);
  const [open, setOpen] = useState(false);
  const incomplete = !declineReasonComplete(reason);
  return (
    <ConfirmPopover
      variant="danger"
      open={open}
      onOpenChange={setOpen}
      label={t("board.decline")}
      cancelLabel={t("board.cancel")}
      trigger={
        <Button size="sm" disabled={disabled} busy={sending} data-testid={testIds.open}>
          {t("board.decline")}
        </Button>
      }
    >
      <Form
        method="post"
        className="flex w-full flex-col items-start gap-2"
        // Close the face from the Form's OWN submit handler: by then the
        // submit event has fired and the rail owns the dispatch, so the
        // unmounting face cannot swallow it. (A click-time close would flush
        // BEFORE the browser's activation behavior and detach the form —
        // the submit would never fire.) Close only on acceptance: a
        // submission the in-flight guard ignored must not lose the form.
        onSubmit={(event) => {
          if (submitSave(event)) setOpen(false);
        }}
      >
        {agreementId !== undefined ? (
          <>
            <input type="hidden" name="_action" value="end-agreed-terms" />
            <input type="hidden" name="agreementId" value={agreementId} />
          </>
        ) : jobId !== undefined ? (
          <>
            <input type="hidden" name="_action" value="end-job-selection" />
            <input type="hidden" name="jobId" value={jobId} />
          </>
        ) : verdictSlotId === undefined ? (
          <>
            <input type="hidden" name="_action" value="transition" />
            <input type="hidden" name="to" value="declined" />
          </>
        ) : (
          <>
            <input type="hidden" name="_action" value="record-verdict" />
            <input type="hidden" name="slotId" value={verdictSlotId} />
            <input type="hidden" name="verdict" value="declined" />
          </>
        )}
        <DeclineReasonFields value={reason} onChange={setReason} />
        <Button
          type="submit"
          size="sm"
          variant="danger"
          disabled={incomplete || disabled}
          data-testid={testIds.confirm}
        >
          {t("board.declineConfirm")}
        </Button>
      </Form>
    </ConfirmPopover>
  );
}
