import { useTranslation } from "react-i18next";
import type { EvaluationRequestFormData } from "../evaluation-requests.server";
import { RoomHiddenFields, useRoomFormEnv } from "./candidate-room/form-env";
import { EvaluationRequestFormFields } from "./evaluation-request-form";
import { Button } from "./ui/button";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./ui/disclosure";

const NOTE_CLASSES = "m-0 text-fg-faint text-sub";

/**
 * The rail's evaluation request hand: a toggle that expands an inline
 * one-candidate request form inside the room's hands card — the pool bulk
 * form's single-person twin. The form posts `_action="request-evaluation"`
 * to the room's own action through the same shared fields (their testids
 * unchanged); zero jobs or zero members degrade the expansion to the
 * existing catalog notes. The open flag is the caller's local state, like
 * the pool's `bulkOpen`; the group replicates the hands card's gap so the
 * wrap stays layout-neutral.
 */
export function RequestEvaluationHand({
  open,
  onToggle,
  form,
  defaultJobId,
  requested,
}: {
  open: boolean;
  onToggle: () => void;
  form: EvaluationRequestFormData;
  /** The room's `?job=` context, when present — preselects the job select. */
  defaultJobId?: string;
  /** True after a successful send (`?requested=1`) — shows the sent note. */
  requested: boolean;
}) {
  const { t } = useTranslation("evaluationRequests");
  const { Form, action } = useRoomFormEnv();
  return (
    <Disclosure open={open} onOpenChange={onToggle} className="flex flex-col gap-2">
      <DisclosureTrigger asChild>
        <Button
          type="button"
          className="min-h-11 w-full text-(length:--font-size-action)"
          data-testid="request-evaluation-toggle"
        >
          {t("entry.request")}
        </Button>
      </DisclosureTrigger>
      {requested ? (
        <p className={NOTE_CLASSES} data-testid="request-sent-note">
          {t("list.requested")}
        </p>
      ) : null}
      <DisclosureContent className="flex flex-col gap-2">
        {!open ? null : form.jobs.length === 0 ? (
          <p className={NOTE_CLASSES} data-testid="request-no-jobs">
            {t("form.noJobs")}
          </p>
        ) : form.members.length === 0 ? (
          <p className={NOTE_CLASSES} data-testid="request-no-members">
            {t("form.noMembers")}
          </p>
        ) : (
          <Form
            method="post"
            {...(action !== undefined && { action })}
            className="flex flex-col gap-4"
            data-testid="request-evaluation-form"
          >
            <RoomHiddenFields />
            <input type="hidden" name="_action" value="request-evaluation" />
            <EvaluationRequestFormFields
              members={form.members}
              jobs={form.jobs}
              {...(defaultJobId !== undefined && { defaultJobId })}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" variant="solid" data-testid="request-submit">
                {t("form.submit")}
              </Button>{" "}
              <Button type="button" onClick={onToggle} data-testid="request-cancel">
                {t("common:action.cancel")}
              </Button>
            </div>
          </Form>
        )}
      </DisclosureContent>
    </Disclosure>
  );
}
