import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDate } from "../../lib/intl-format";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { declineReasonKindLabels } from "../decline-reason-labels";
import { LIST_FRAME_PROPS } from "../ui/answer-leave-focus";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { Confirm } from "../ui/confirm";
import { RoomHiddenFields, useRoomFormEnv } from "./form-env";
import { KICKER_CLASSES, NOTE_CLASSES, SECTION_CARD_CLASSES } from "./room-classes";
import type { RoomDeclineEntry } from "./types";

/**
 * The rail's decline state face: the org's ACTIVE reasoned
 * declines against this person — kind, job, note, registrant, time — with
 * the release valve. Release is a two-step compensating verb through the
 * single choke (the pair may re-enter the next serve, annotated); it is NOT
 * an undo, so no undo toast rides it (docs/decisions/0138 policy table).
 * Employer-realm only; nothing here ever reaches a candidate-facing wire.
 * Renders nothing while no decline is active — absence needs no face. A
 * decline recorded on the agreed terms (ADR-0229) lists like any other: the
 * topic word stands where the job title stands (D-061's reuse), and no door
 * opens from the row. The section is a frame (§12): a released row leaves,
 * and the section that stays takes the focus its hand held — the page's
 * heading is a screen above (D-420). The last release takes the section
 * with it, and the heading is what is left.
 */
export function RoomDeclinesCard({ entries }: { entries: RoomDeclineEntry[] }) {
  const { t, i18n } = useTranslation("candidates");
  const { Form, action } = useRoomFormEnv();
  const timeZone = useDeviceTimeZone();
  const [confirmingReleaseFor, setConfirmingReleaseFor] = useState<string | null>(null);
  const headingId = useId();
  if (entries.length === 0) return null;
  const dateLabel = (value: string | Date) => formatDate(new Date(value), timeZone, i18n.language);
  return (
    <section
      aria-labelledby={headingId}
      {...LIST_FRAME_PROPS}
      className={cn(SECTION_CARD_CLASSES, "outline-none")}
      data-testid="room-declines"
    >
      <p id={headingId} className={KICKER_CLASSES}>
        {t("room.declinesHeading")}
      </p>
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {entries.map((decline) => (
          <li key={decline.id} data-testid={`room-decline-${decline.id}`}>
            <p className="m-0 text-fg text-meta">
              {declineReasonKindLabels(t)[decline.kind]}
              {decline.jobTitle !== null ? (
                <span className="text-fg-muted"> — {decline.jobTitle}</span>
              ) : decline.agreementId !== null ? (
                <span className="text-fg-muted"> — {t("messages:thread.topicAgreedTerms")}</span>
              ) : null}
            </p>
            {decline.note !== null ? (
              <p className={cn(NOTE_CLASSES, "mt-0.5 whitespace-pre-wrap")}>{decline.note}</p>
            ) : null}
            {decline.resumeAt !== null ? (
              <p className={cn(NOTE_CLASSES, "mt-0.5")}>
                {t("room.declineResumeAt", { date: dateLabel(decline.resumeAt) })}
              </p>
            ) : null}
            <p className={cn(NOTE_CLASSES, "mt-0.5")}>
              {t("room.declineRegistered", {
                name: decline.decidedByName ?? t("room.declineRegistrantUnknown"),
                date: dateLabel(decline.createdAt),
              })}
            </p>
            <div className="mt-1.5">
              <Confirm
                armed={confirmingReleaseFor === decline.id}
                onArmedChange={(next) => setConfirmingReleaseFor(next ? decline.id : null)}
                cancelLabel={t("room.declineReleaseCancel")}
                question={t("room.declineReleaseQuestion")}
                trigger={
                  <Button size="sm" data-testid={`room-decline-release-${decline.id}`}>
                    {t("room.declineRelease")}
                  </Button>
                }
              >
                <Form
                  method="post"
                  {...(action !== undefined && { action })}
                  className="inline-flex"
                  onSubmit={() => setConfirmingReleaseFor(null)}
                >
                  <RoomHiddenFields />
                  <input type="hidden" name="_action" value="release-decline" />
                  <input type="hidden" name="declineId" value={decline.id} />
                  <Button
                    type="submit"
                    variant="solid"
                    size="sm"
                    data-testid={`room-decline-release-confirm-${decline.id}`}
                  >
                    {t("room.declineReleaseConfirm")}
                  </Button>
                </Form>
              </Confirm>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
