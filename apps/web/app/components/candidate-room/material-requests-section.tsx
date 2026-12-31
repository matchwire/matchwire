import {
  isMaterialRequestSubjectKind,
  MATERIAL_REQUEST_KINDS,
  MATERIAL_REQUEST_NOTE_MAX_LENGTH,
  type MaterialRequestKind,
} from "@matchwire/schema";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDate } from "../../lib/intl-format";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import {
  materialKindRoomLabel,
  materialStageRoomLabel,
  requestStateLabel,
} from "../material-room-section";
import { Button } from "../ui/button";
import { Chip } from "../ui/chip";
import { cn } from "../ui/cn";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "../ui/disclosure";
import { Field } from "../ui/field";
import { Input, Textarea } from "../ui/input";
import { SECTION_HEADING_CLASSES } from "../ui/section-heading";
import { Select } from "../ui/select";
import { StateChip } from "../ui/state-chip";
import { useFieldRefusal } from "../ui/use-field-refusal";
import { RoomHiddenFields, useRoomFormEnv } from "./form-env";
import { NOTE_CLASSES, SECTION_CARD_CLASSES } from "./room-classes";
import type { CandidateRoomView } from "./types";

/**
 * The employer room's sharing requests section, beside the
 * disclosed materials: past requests and declines discourage repeated requests.
 * Staff can file a new request (following the `RequestEvaluationHand`
 * pattern: Disclosure toggle → kind/detail/note → `file-material-request`),
 * choosing a material or the person's name. The section appears
 * ONLY when a `?job=` context exists AND the pair has a relationship
 * container (`materialRequests` non-null — the same probe the choke refuses
 * `no_relationship` on, so the hand never renders where filing would
 * refuse). A within-delegation ask lands as an already-answered row
 * (`hand.autoAnswered` — the honest result face).
 */
export function RoomMaterialRequestsSection({ view }: { view: CandidateRoomView }) {
  const { t, i18n } = useTranslation(["materialRequests", "common"]);
  const { Form, action, answer } = useRoomFormEnv();
  const deviceTimeZone = useDeviceTimeZone();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<MaterialRequestKind>("work_history");
  const subjectKind = isMaterialRequestSubjectKind(kind);
  // Require a detail for Other (D-216 (g), D-227). Use the `Field` badge and inline
  // message with focus instead of native validation. Changing the kind clears the
  // error. The host can also return a field error through `answer`.
  const detailRefusal =
    typeof answer === "object" &&
    answer !== null &&
    "error" in answer &&
    typeof answer.error === "string" &&
    "field" in answer &&
    answer.field === "detail"
      ? answer.error
      : null;
  const [detailError, setDetailError] = useFieldRefusal(detailRefusal, answer);
  const detailRef = useRef<HTMLInputElement>(null);
  const job = view.job;
  const requests = view.materialRequests;
  // `== null` also absorbs older fixtures/panel payloads without the field.
  if (job === null || requests == null) return null;
  return (
    <section className={SECTION_CARD_CLASSES} data-testid="room-material-requests">
      <h2 className={SECTION_HEADING_CLASSES}>{t("materialRequests:hand.heading")}</h2>
      {view.materialAsked != null ? (
        <p className={NOTE_CLASSES} data-testid="material-request-sent-note">
          {view.materialAsked === "auto"
            ? t("materialRequests:hand.autoAnswered")
            : t("materialRequests:hand.sent")}
        </p>
      ) : null}
      {requests.length > 0 ? (
        <ul className="m-0 list-none p-0" data-testid="room-material-request-rows">
          {requests.map((entry) => (
            <li
              key={entry.id}
              className="border-border-soft border-b py-2"
              data-testid={`room-material-request-${entry.id}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="wrap-anywhere text-fg text-meta"
                  data-testid={`room-material-request-name-${entry.id}`}
                >
                  {materialKindRoomLabel(t, entry.kind)}
                  {entry.detail !== null ? ` — ${entry.detail}` : null}
                </span>
                <StateChip tone={entry.status === "open" ? "progress" : "closed"}>
                  {entry.status === "open"
                    ? t("materialRequests:hand.pendingChip")
                    : requestStateLabel(t, entry.status)}
                </StateChip>
                {/* `!= null` also absorbs older fixtures/panel payloads without the widened fields. */}
                {entry.origin === "declaration" && entry.stage != null ? (
                  <span className="text-fg-faint text-sub" data-testid="material-request-stage">
                    {t("materialRequests:state.declaredStage", {
                      stage: materialStageRoomLabel(t, entry.stage),
                    })}
                  </span>
                ) : null}
                {entry.resolvedAt !== null ? (
                  <span className="text-fg-faint text-sub">
                    {formatDate(new Date(entry.resolvedAt), deviceTimeZone, i18n.language)}
                  </span>
                ) : null}
              </div>
              {entry.origin === "offer" ? (
                <p className={NOTE_CLASSES} data-testid="material-request-offer-origin">
                  {t("materialRequests:state.offerOrigin")}
                </p>
              ) : entry.origin === "interview" ? (
                <p className={NOTE_CLASSES} data-testid="material-request-interview-origin">
                  {t("materialRequests:state.interviewOrigin")}
                </p>
              ) : entry.origin === "company_stage" ? (
                <p className={NOTE_CLASSES} data-testid="material-request-company-stage-origin">
                  {t("materialRequests:state.companyStageOrigin")}
                </p>
              ) : null}
              {entry.resolution === "delegation" ? (
                <p className={NOTE_CLASSES}>{t("materialRequests:hand.autoAnswered")}</p>
              ) : null}
              {/* A deleted item keeps its ID, so the label lookup can fail. */}
              {entry.resolvedMaterialId != null ? (
                <p
                  className={cn(NOTE_CLASSES, "wrap-anywhere")}
                  data-testid="material-request-resolved-material"
                >
                  {entry.resolvedMaterialLabel != null
                    ? t("materialRequests:state.resolvedMaterial", {
                        label: entry.resolvedMaterialLabel,
                      })
                    : t("materialRequests:state.resolvedMaterialDeleted")}
                </p>
              ) : null}
              {entry.status === "declined" && entry.declinedNote != null ? (
                <p className={NOTE_CLASSES} data-testid="material-request-declined-note">
                  {t("materialRequests:state.declinedNote", { note: entry.declinedNote })}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {view.materialDeclarations != null && view.materialDeclarations.length > 0 ? (
        // The employer's own ask schedule: declarations the pair
        // has not reached — and, when the candidate's standing settings
        // already cover one, the ADR-0163 opening forecast as a note.
        <ul className="m-0 list-none p-0" data-testid="room-material-declaration-rows">
          {view.materialDeclarations.map((declaration) => (
            <li
              key={`${declaration.kind}:${declaration.detail ?? ""}:${declaration.stage}`}
              className="border-border-soft border-b py-2"
              data-testid={`room-material-declaration-${declaration.stage}-${declaration.kind}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="wrap-anywhere text-fg text-meta"
                  data-testid="room-material-declaration-name"
                >
                  {materialKindRoomLabel(t, declaration.kind)}
                  {declaration.detail !== null ? ` — ${declaration.detail}` : null}
                </span>
                <Chip tier="quiet" wrap data-testid="room-material-declaration-planned">
                  {t("materialRequests:declaration.scheduledChip", {
                    stage: materialStageRoomLabel(t, declaration.stage),
                  })}
                </Chip>
              </div>
              {declaration.autoOpen ? (
                <p className={NOTE_CLASSES} data-testid="material-declaration-auto-open">
                  {t("materialRequests:declaration.autoOpenNote", {
                    stage: materialStageRoomLabel(t, declaration.stage),
                  })}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <Disclosure open={open} onOpenChange={setOpen} className="flex flex-col gap-2">
        <DisclosureTrigger asChild>
          <Button type="button" data-testid="material-request-toggle">
            {t("materialRequests:hand.toggle")}
          </Button>
        </DisclosureTrigger>
        <DisclosureContent className="flex flex-col gap-2">
          {!open ? null : (
            <Form
              method="post"
              {...(action !== undefined && { action })}
              className="flex flex-col gap-3"
              noValidate
              onSubmit={(event) => {
                if (kind !== "other" || (detailRef.current?.value ?? "").trim() !== "") return;
                event.preventDefault();
                setDetailError(t("materialRequests:hand.detailRequired"));
                detailRef.current?.focus();
              }}
              data-testid="material-request-form"
            >
              <RoomHiddenFields />
              <input type="hidden" name="_action" value="file-material-request" />
              <input type="hidden" name="jobId" value={job.jobId} />
              <Field label={t("materialRequests:hand.kindLabel")}>
                <Select
                  name="kind"
                  value={kind}
                  onChange={(event) => {
                    setKind(event.target.value as MaterialRequestKind);
                    setDetailError(null);
                  }}
                  data-testid="material-request-kind"
                >
                  {MATERIAL_REQUEST_KINDS.map((option) => (
                    <option key={option} value={option}>
                      {materialKindRoomLabel(t, option)}
                    </option>
                  ))}
                </Select>
              </Field>
              {subjectKind ? null : (
                <Field
                  label={t("materialRequests:hand.detailLabel")}
                  required={kind === "other"}
                  error={detailError}
                  errorTestId="material-request-detail-error"
                >
                  <Input
                    ref={detailRef}
                    name="detail"
                    data-testid="material-request-detail"
                    onChange={() => setDetailError(null)}
                  />
                </Field>
              )}
              <Field label={t("materialRequests:hand.noteLabel")}>
                <Textarea
                  name="note"
                  rows={2}
                  maxLength={MATERIAL_REQUEST_NOTE_MAX_LENGTH}
                  data-testid="material-request-note"
                />
              </Field>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" variant="solid" data-testid="material-request-submit">
                  {t("materialRequests:hand.submit")}
                </Button>
                <Button
                  type="button"
                  onClick={() => setOpen(false)}
                  data-testid="material-request-cancel"
                >
                  {t("common:action.cancel")}
                </Button>
              </div>
            </Form>
          )}
        </DisclosureContent>
      </Disclosure>
    </section>
  );
}
