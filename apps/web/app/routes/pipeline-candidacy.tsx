import {
  type CandidacyState,
  candidacyStateSchema,
  endPriorEmploymentSchema,
  validHireDates,
  type InterviewSlotEmployerVerdict,
  interviewSlotEmployerVerdictSchema,
  type InterviewSlotResponse,
  type InterviewSlotStatus,
  PRE_OFFER_CANDIDACY_STATES,
  timeZoneSchema,
} from "@matchwire/schema";
import { type CSSProperties, type FormEvent, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link } from "react-router";
import { requestDecisionUndo } from "../components/decision-undo";
import { candidacyStateLabel, isActiveCandidacyState } from "../components/candidacy-labels";
import {
  employerTransitions,
  pipelineRefusalLabel,
  requisitionStateLabel,
  slotResponseStateLabel,
  slotStatusLabel,
} from "../components/pipeline-labels";
import {
  EMPTY_SLOT_FIELDS,
  type SlotFields,
  SlotFitNote,
  SlotOverlapList,
  useSlotFitNote,
} from "../components/slot-proposal-overlap";
import { LIST_FRAME_PROPS, watchHandPressedOnPage } from "../components/ui/answer-leave-focus";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Confirm } from "../components/ui/confirm";
import { Chip } from "../components/ui/chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Field } from "../components/ui/field";
import {
  INTERVIEW_SLOT_CONTACT_FIELDS,
  interviewSlotContactFromForm,
} from "../interview-slot-contact-form";
import { JobContactLine } from "../components/job-contact-line";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { useFieldRefusal } from "../components/ui/use-field-refusal";
import { PageHeader } from "../components/ui/page-header";
import { StateChip } from "../components/ui/state-chip";
import { UNDO_TOAST_MS } from "../components/ui/toast";
import { VerdictDeclineSection } from "../components/verdict-decline-section";
import { getInstance } from "../i18n/i18next.server";
import { availabilityFitAnnotations } from "../lib/availability-fit";
import { todayDateInputValue } from "../lib/intl-format";
import { pageRailHeight } from "../lib/page-rail-height";
import { useInPageSave, usePressedHand } from "../lib/use-in-page-save";
import { useSendFailed } from "../lib/use-send-failed";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { declineReasonFrom, hasStrayDeclineFields } from "../lib/verdict-decline-form";
import {
  formatSlotLabel,
  formatZonedDateTime,
  isCalendarDate,
  zonedCalendarDate,
  zonedDateTimeToUtc,
} from "../lib/zoned-time";
import { requireFullStaff } from "../org.server";
import {
  cancelSlot,
  confirmSlot,
  loadPipelineCandidacy,
  type PipelineRefusalReason,
  proposeSlotForCandidacy,
  recordVerdictForEmployer,
  registerHireForEmployer,
  transitionCandidacyForEmployer,
} from "../pipeline.server";
import { loadSlotProposalForCandidacy } from "../slot-proposal.server";
import { getStaffTimeZone, listStaffAvailabilitySlots } from "../staff-availability.server";
import type { Route } from "./+types/pipeline-candidacy";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { isTransportFailed, type TransportFailed, guardTransport } from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * The employer's room for ONE candidacy: the body folds the application,
 * transitions (with actor names), and slot events into one oldest-first
 * timeline; the right rail shows where things stand and offers only the
 * machine-legal next moves. Scheduling permits one confirmed
 * slot at a time.
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const view = await loadPipelineCandidacy(
    { organizationId: session.organizationId },
    session.personId,
    params.candidacyId,
  );
  if (view === null || view.detail.jobId !== params.jobId) {
    throw data(t("pipeline:candidacy.notFound"), { status: 404 });
  }
  // Compare viewer availability only with responded, non-cancelled slots. The
  // result is advisory, never filtering or blocking; no availability yields no chip.
  const [viewerSlots, timeZone, slotProposal] = await Promise.all([
    listStaffAvailabilitySlots(session.personId),
    // Load the viewer's saved zone; the component falls back to the device zone.
    getStaffTimeZone(session.personId),
    // The propose form's first offer (D-139): the overlap of the
    // candidate's registered availability and the interviewer side's —
    // never the candidate's list.
    loadSlotProposalForCandidacy({ organizationId: session.organizationId }, session.personId, {
      personId: view.detail.personId,
      jobId: view.detail.jobId,
    }),
  ]);
  const availabilityFit = availabilityFitAnnotations(view.detail.slots, viewerSlots);
  return {
    metaTitle: t("pipeline:candidacy.metaTitle"),
    view,
    availabilityFit,
    slotProposal,
    timeZone,
  };
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const form = await request.formData();
  const intent = form.get("_action");
  const endFields = {
    id: form.get("id"),
    reason: form.get("reason"),
    endDate: form.get("endDate"),
  };
  // A partial or an empty set still counts, so it is refused below and never
  // becomes an ordinary hire.
  const endsEmployment = Object.values(endFields).some((value) => value !== null);
  if (endsEmployment && intent !== "register-hire") {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }

  // The ok leg echoes its verb (and the toast-relevant discriminators) so the
  // page's fetcher rail can pick the verb-specific completion toast — an
  // additive field on the same response; errors and status stay unchanged.
  // The refused leg echoes its typed reason beside the sentence (additive
  // too): the Banner opens the decision face's door on `required_unanswered`
  // and reads nothing else from it.
  const refusedOr = <Extra extends Record<string, unknown>>(
    result: { ok: true; interview?: boolean } | { refused: PipelineRefusalReason },
    extra: Extra,
  ) =>
    "refused" in result
      ? data(
          {
            error:
              endsEmployment && result.refused === "employment_conflict"
                ? t("pipeline:candidacy.cannotEnd")
                : pipelineRefusalLabel(t, result.refused),
            refused: result.refused,
          },
          { status: 400 },
        )
      : // The cancel's answer (`interview`) rides along for the terminal report.
        { ...result, ok: true as const, ...extra };

  if (intent === "transition") {
    const to = candidacyStateSchema.safeParse(form.get("to"));
    if (!to.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    // A declined transition must carry its reason (ADR-0137) — the
    // boundary wall matching /org/decisions'; decline fields on a NON-declined
    // move are a caller bug, never silently ignored (the seam's posture).
    if (to.data !== "declined" && hasStrayDeclineFields(form)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const decline = to.data === "declined" ? declineReasonFrom(form, t) : undefined;
    if (decline !== undefined && "error" in decline) {
      return data({ error: decline.error }, { status: 400 });
    }
    return refusedOr(
      await transitionCandidacyForEmployer(orgContext, {
        personId: session.personId,
        candidacyId: params.candidacyId,
        to: to.data,
        ...(decline !== undefined && { decline: decline.decline }),
      }),
      { intent: "transition" as const, to: to.data },
    );
  }

  if (intent === "propose-slot") {
    // Interpret date and time parts in the posted effective zone via
    // `zonedDateTimeToUtc`, never a bare
    // `new Date(string)` (which the Node server would read in ITS OWN zone).
    const date = form.get("date");
    const start = form.get("start");
    const end = form.get("end");
    const timeZone = timeZoneSchema.safeParse(form.get("timeZone"));
    // An empty or shapeless date (impossible calendar days refused before
    // Date.UTC rolls them over), then an empty or shapeless start, each the
    // FIELD's refusal (D-216); a bad zone is the hidden carrier's, Banner.
    if (typeof date !== "string" || !DATE_PATTERN.test(date) || !isCalendarDate(date)) {
      return data(
        { error: t("pipeline:candidacy.startsAtRequired"), field: "date" as const },
        { status: 400 },
      );
    }
    if (typeof start !== "string" || !TIME_PATTERN.test(start)) {
      return data(
        { error: t("pipeline:candidacy.startsAtRequired"), field: "start" as const },
        { status: 400 },
      );
    }
    if (!timeZone.success) {
      return data({ error: t("pipeline:candidacy.startsAtRequired") }, { status: 400 });
    }
    if (typeof end === "string" && end !== "" && !TIME_PATTERN.test(end)) {
      return data({ error: t("pipeline:candidacy.endsAtInvalid") }, { status: 400 });
    }
    const startsAt = zonedDateTimeToUtc(date, start, timeZone.data);
    const endsAt =
      typeof end === "string" && end !== ""
        ? zonedDateTimeToUtc(date, end, timeZone.data)
        : undefined;
    // Refuse end <= start here with zero writes; the DB choke point's
    // InterviewSlotDateOrderError stays the backstop, never the messenger.
    if (endsAt !== undefined && endsAt.getTime() <= startsAt.getTime()) {
      return data({ error: t("pipeline:candidacy.endsAtInvalid") }, { status: 400 });
    }
    // A start at or before now (the posted zone's instant, not its calendar
    // day): refused here with zero writes and bound to the date field, the
    // choke's InterviewSlotInPastError again the backstop. The date input's
    // `min` stops earlier days in the browser; today's past hours reach here.
    if (startsAt.getTime() <= Date.now()) {
      return data(
        { error: t("pipeline:candidacy.slotInPast"), field: "date" as const },
        { status: 400 },
      );
    }
    // The day-of contact row (ADR-0217): validated here with zero writes.
    const slotContact = interviewSlotContactFromForm(form);
    if ("error" in slotContact) {
      return data(
        {
          error:
            slotContact.error === "contactChannelRequired"
              ? t("pipeline:candidacy.contactChannelRequired")
              : t("pipeline:candidacy.contactInvalid"),
        },
        { status: 400 },
      );
    }
    return refusedOr(
      await proposeSlotForCandidacy(orgContext, {
        candidacyId: params.candidacyId,
        actorPersonId: session.personId,
        startsAt,
        endsAt,
        ...(slotContact.contact !== undefined && { contact: slotContact.contact }),
      }),
      { intent: "propose-slot" as const },
    );
  }

  if (intent === "record-verdict") {
    // Record a pass or decline on a completed interview through the ONE
    // verdict verb (declined composes the terminal transition in the seam,
    // now with its mandatory reason record).
    const slotId = form.get("slotId");
    const verdict = interviewSlotEmployerVerdictSchema.safeParse(form.get("verdict"));
    if (typeof slotId !== "string" || !verdict.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    if (verdict.data !== "declined" && hasStrayDeclineFields(form)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const decline = verdict.data === "declined" ? declineReasonFrom(form, t) : undefined;
    if (decline !== undefined && "error" in decline) {
      return data({ error: decline.error }, { status: 400 });
    }
    return refusedOr(
      await recordVerdictForEmployer(orgContext, {
        personId: session.personId,
        slotId,
        verdict: verdict.data,
        ...(decline !== undefined && { decline: decline.decline }),
      }),
      { intent: "record-verdict" as const, verdict: verdict.data },
    );
  }

  if (intent === "confirm-slot" || intent === "cancel-slot") {
    const slotId = form.get("slotId");
    if (typeof slotId !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return intent === "confirm-slot"
      ? refusedOr(
          // The session person is the recorded confirmer.
          await confirmSlot(orgContext, { slotId, actorPersonId: session.personId }),
          { intent: "confirm-slot" as const },
        )
      : refusedOr(await cancelSlot(orgContext, { slotId, actorPersonId: session.personId }), {
          intent: "cancel-slot" as const,
        });
  }

  if (intent === "register-hire") {
    // Hire registration is the sole path to `converted` and requires a start date.
    const startDateRaw = form.get("startDate");
    const startDate = typeof startDateRaw === "string" ? startDateRaw : "";
    // An empty, malformed or non-existent date is THIS field's refusal
    // (D-216 (g), D-227): the screen puts the one sentence under the field,
    // never in the Banner — a `type="date"` input sends no malformed value,
    // so a direct post is the only way a shape reaches here.
    if (!DATE_PATTERN.test(startDate) || !isCalendarDate(startDate)) {
      return data(
        { error: t("pipeline:candidacy.startDateRequired"), field: "startDate" as const },
        { status: 400 },
      );
    }
    const end = endsEmployment ? endPriorEmploymentSchema.safeParse(endFields) : undefined;
    if (end && (!end.success || !validHireDates(end.data, startDate))) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return refusedOr(
      await registerHireForEmployer(orgContext, {
        personId: session.personId,
        candidacyId: params.candidacyId,
        startDate,
        ...(end?.success && { endPriorEmployment: end.data }),
      }),
      { intent: "register-hire" as const },
    );
  }

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

// The bare face for the one link that ends a sentence (the decision-face
// door inside the refusal banner): running text keeps WCAG 2.5.8's own
// exception. Every link standing alone on its line wears the coarse box.
const INLINE_LINK_CLASSES = cn("inline-link rounded-input", FOCUS_RING);
const LINK_CLASSES = STANDALONE_LINK_CLASSES;
const RAIL_SECTION_CLASSES = "rounded-card border border-border-soft bg-surface p-5 shadow-card";
const RAIL_HEADING_CLASSES = "m-0 mb-2 font-semibold text-fg text-meta";

/** The slot fields the timeline reads, as the loader delivers them. */
interface SlotRow {
  id: string;
  startsAt: string | Date;
  endsAt: string | Date | null;
  status: InterviewSlotStatus;
  candidateResponse: InterviewSlotResponse | null;
  respondedAt: string | Date | null;
  confirmedAt: string | Date | null;
  cancelledAt: string | Date | null;
  createdAt: string | Date;
  /** The confirmed interview's start has passed — the loader's serve-time INTERVIEW_STARTED judgement. */
  started: boolean;
}

/** One body-timeline entry: the start of the selection, a transition, or a slot event. */
type TimelineEvent =
  | { key: string; occurredAt: Date; kind: "applied" }
  | { key: string; occurredAt: Date; kind: "transition"; toState: string; actorName: string | null }
  | { key: string; occurredAt: Date; kind: "slot-proposed"; slot: SlotRow }
  | { key: string; occurredAt: Date; kind: "slot-responded"; slot: SlotRow }
  | { key: string; occurredAt: Date; kind: "slot-confirmed"; slot: SlotRow }
  | { key: string; occurredAt: Date; kind: "slot-cancelled"; slot: SlotRow };

/**
 * Fold the selection's start, transitions, and slot events into one oldest-first
 * sequence. Slot event times derive from the rows' own columns; a missing
 * column simply yields no event (facts only, nothing invented). A record that
 * was opened only to be ended has no start: no selection took place on it.
 */
function buildTimeline(detail: {
  appliedAt: string | Date;
  openedOnlyToBeEnded: boolean;
  transitions: {
    id: string;
    toState: string;
    occurredAt: string | Date;
    actorName?: string | null;
  }[];
  slots: SlotRow[];
}): TimelineEvent[] {
  const events: TimelineEvent[] = detail.openedOnlyToBeEnded
    ? []
    : [{ key: "applied", occurredAt: new Date(detail.appliedAt), kind: "applied" }];
  for (const transition of detail.transitions) {
    events.push({
      key: `transition-${transition.id}`,
      occurredAt: new Date(transition.occurredAt),
      kind: "transition",
      toState: transition.toState,
      actorName: transition.actorName ?? null,
    });
  }
  for (const slot of detail.slots) {
    events.push({
      key: `slot-proposed-${slot.id}`,
      occurredAt: new Date(slot.createdAt),
      kind: "slot-proposed",
      slot,
    });
    if (slot.respondedAt !== null && slot.candidateResponse !== null) {
      events.push({
        key: `slot-responded-${slot.id}`,
        occurredAt: new Date(slot.respondedAt),
        kind: "slot-responded",
        slot,
      });
    }
    if (slot.confirmedAt !== null) {
      events.push({
        key: `slot-confirmed-${slot.id}`,
        occurredAt: new Date(slot.confirmedAt),
        kind: "slot-confirmed",
        slot,
      });
    }
    if (slot.cancelledAt !== null) {
      events.push({
        key: `slot-cancelled-${slot.id}`,
        occurredAt: new Date(slot.cancelledAt),
        kind: "slot-cancelled",
        slot,
      });
    }
  }
  // Array.prototype.sort is stable: same-instant events keep insertion order.
  return events.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
}

/**
 * The rail's conversion move — offered on `accepted` only. It requires an
 * employment start date and two-step confirmation because conversion is
 * terminal.
 */
function HireSection({
  prior,
  submitSave,
  busy,
  sending,
  refusal,
  answer,
}: {
  prior: { id: string; startDate: string } | undefined;
  submitSave: (event: FormEvent<HTMLFormElement>) => boolean;
  /** The rail's in-flight face (§8): every hand and the date disable while any send runs. */
  busy: boolean;
  /** Whether the in-flight send is the hire's: the trigger the folded face returned to spins. */
  sending: boolean;
  /** The action's `field: "startDate"` refusal carried by `answer`, or null. */
  refusal: string | null;
  /** The rail's latest answer by either leg: its identity marks an arrival. */
  answer: unknown;
}) {
  const { t } = useTranslation("pipeline");
  const [confirming, setConfirming] = useState(false);
  const [startDate, setStartDate] = useState(todayDateInputValue);
  const [reason, setReason] = useState("");
  const [departure, setDeparture] = useState("");
  const transfer = reason === "internal_move";
  const endDate = transfer ? startDate : departure;
  const [reasonError, setReasonError] = useFieldRefusal(null, answer);
  const [endError, setEndError] = useFieldRefusal(null, answer);
  const reasonRef = useRef<HTMLSelectElement>(null);
  const endRef = useRef<HTMLInputElement>(null);
  // The empty check before the send (D-216 (g), D-227): the browser's bubble
  // never speaks (`noValidate`, no native `required` — the required badge is the
  // `Field`'s); a date the person cleared gets the catalog's sentence under
  // the field and focus, and the armed confirmation never reaches the rail.
  const [startDateError, setStartDateError] = useFieldRefusal(refusal, answer);
  const startDateRef = useRef<HTMLInputElement>(null);
  return (
    <section className={RAIL_SECTION_CLASSES} data-testid="hire-section" id="hire">
      <h2 className={RAIL_HEADING_CLASSES}>{t("candidacy.hireHeading")}</h2>
      <Form
        method="post"
        className="flex flex-col gap-3"
        noValidate
        onChange={() => {
          setConfirming(false);
          setEndError(null);
          setReasonError(null);
          setStartDateError(null);
        }}
        onSubmit={(event) => {
          // Prevent implicit Enter submission from bypassing terminal confirmation.
          if (!confirming) {
            event.preventDefault();
            return;
          }
          if ((startDateRef.current?.value ?? "").trim() === "") {
            event.preventDefault();
            setStartDateError(t("candidacy.startDateRequired"));
            startDateRef.current?.focus();
            return;
          }
          // Only the armed second step reaches the fetcher rail. An ACCEPTED
          // dispatch folds the face (the returned trigger wears the in-flight
          // face, D-253); an ignored one keeps the question so the press is
          // not lost — the forward verbs' rule (D-196).
          // Enter on the date keeps focus outside the face: when the section
          // leaves, the heading takes it, as after the pressed confirm.
          const onTheDate =
            document.activeElement === startDateRef.current ||
            document.activeElement === endRef.current;
          if (!submitSave(event)) return;
          if (onTheDate) watchHandPressedOnPage();
          setConfirming(false);
        }}
      >
        <input type="hidden" name="_action" value="register-hire" />
        <Field
          label={t("candidacy.startDateLabel")}
          required
          error={startDateError}
          errorTestId="hire-start-date-error"
        >
          <Input
            ref={startDateRef}
            type="date"
            name="startDate"
            data-testid="hire-start-date"
            value={startDate}
            disabled={busy}
            onChange={(event) => setStartDate(event.target.value)}
          />
        </Field>
        {prior && (
          <>
            <input type="hidden" name="id" value={prior.id} />
            <Field
              label={t("candidacy.prior", { date: prior.startDate })}
              required
              error={reasonError}
            >
              <Select
                ref={reasonRef}
                name="reason"
                disabled={busy}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              >
                <option value="">{t("candidacy.choose")}</option>
                <option value="resignation">{t("candidacy.resignation")}</option>
                <option value="termination">{t("candidacy.termination")}</option>
                <option value="internal_move">{t("candidacy.transfer")}</option>
              </Select>
            </Field>
            {transfer ? (
              <input type="hidden" name="endDate" value={startDate} />
            ) : (
              reason && (
                <Field label={t("candidacy.departure")} required error={endError}>
                  <Input
                    ref={endRef}
                    type="date"
                    name="endDate"
                    value={departure}
                    disabled={busy}
                    onChange={(event) => setDeparture(event.target.value)}
                  />
                </Field>
              )
            )}
          </>
        )}
        <Confirm
          armed={confirming}
          question={prior && t("candidacy.replace", { endDate, startDate })}
          onArmedChange={(armed) => {
            if (armed && prior) {
              if (!startDate || (transfer && startDate < prior.startDate)) {
                setStartDateError(t("candidacy.validStart", { date: prior.startDate }));
                return startDateRef.current?.focus();
              }
              if (!reason) {
                setReasonError(t("candidacy.choose"));
                return reasonRef.current?.focus();
              }
              if (!transfer && (endDate < prior.startDate || endDate >= startDate)) {
                setEndError(t("candidacy.validEnd", { date: prior.startDate, startDate }));
                return endRef.current?.focus();
              }
            }
            setConfirming(armed);
          }}
          cancelLabel={t("candidacy.cancel")}
          trigger={
            <Button disabled={busy} busy={sending} data-testid="hire-open">
              {t("candidacy.hireOpen")}
            </Button>
          }
        >
          <Button type="submit" disabled={busy} data-testid="hire-confirm">
            {t("candidacy.hireConfirm")}
          </Button>
        </Confirm>
      </Form>
    </section>
  );
}

/** The action's response shapes — the page's one fetcher rail is typed on it. */
type SaveData =
  | {
      error: string;
      /** Present when the refusal belongs to one field: it renders at that field, not in the Banner. */
      field?: "date" | "start" | "startDate";
      /** The choke's typed reason behind `error` (the pipeline refusals only): the Banner's door reads it. */
      refused?: PipelineRefusalReason;
    }
  | { ok: true; intent: "transition"; to: CandidacyState }
  | { ok: true; intent: "record-verdict"; verdict: InterviewSlotEmployerVerdict }
  | {
      ok: true;
      intent: "propose-slot" | "confirm-slot" | "cancel-slot" | "register-hire";
      /** `cancel-slot`: true when a confirmed interview was cancelled — the terminal report's key. */
      interview?: boolean;
    };

export default function PipelineCandidacyPage({ loaderData, actionData }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("pipeline");
  const movesHeadingId = useId();
  const { detail, sharedContacts } = loaderData.view;
  // The slot the LAST dispatched confirm rode (dispatches serialize on the
  // rail's in-flight guard), read at completion to arm the undo action —
  // the response stays the minimal verb echo.
  const confirmSlotIdRef = useRef<string | null>(null);
  // With JS every form on this room submits on the page's one fetcher rail
  // (§1-6): each verb confirms with one verb-specific completion toast, the
  // router's default revalidation refreshes the timeline and rail, and the
  // plain form post stays as the no-JS leg (whose responses arrive through
  // actionData below). confirm-slot is the /org/decisions "schedule confirm"
  // verb (ADR-0138 rule 2): its toast carries the undo action publishing
  // into the decision-undo channel, on a per-verb dedupeKey so later rail
  // toasts cannot evict the undo window.
  // The one armed cancel confirmation at a time (D-139): a confirmed
  // interview's Cancel button asks for confirmation in place. A proposed slot's
  // withdrawal stays one press.
  const [armedCancelSlotId, setArmedCancelSlotId] = useState<string | null>(null);
  const {
    data: saveData,
    busy,
    submitSave,
    retry,
  } = useInPageSave<SaveData | TransportFailed>((saved) => {
    // A refusal, or a send cut off before the verdict (D-248): no completion toast.
    if ("error" in saved || isTransportFailed(saved)) return null;
    if (saved.intent === "transition" || saved.intent === "record-verdict") {
      // Declining reads the same whether it rode the plain transition or the
      // verdict verb — one gesture, one wording.
      const declined =
        saved.intent === "transition" ? saved.to === "declined" : saved.verdict === "declined";
      return {
        title: declined
          ? t("candidacy.declinedNote")
          : saved.intent === "transition"
            ? t("candidacy.movedNote", { state: candidacyStateLabel(t, saved.to) })
            : t("candidacy.verdictPassedNote"),
        dedupeKey: "pipeline-candidacy-state-saved",
      };
    }
    if (saved.intent === "confirm-slot") {
      const slotId = confirmSlotIdRef.current;
      return {
        title: t("candidacy.slotConfirmedNote"),
        dedupeKey: "pipeline-candidacy-slot-confirmed",
        ...(slotId !== null && {
          durationMs: UNDO_TOAST_MS,
          action: {
            label: t("common:action.undo"),
            // The resident sender delivers to /org/decisions — it keeps working
            // after revalidation re-renders this room (ADR-0138 rule 3).
            onClick: () =>
              requestDecisionUndo({
                realm: "staff",
                fields: { kind: "schedule", scheduleOp: "cancel", slotId },
              }),
          },
        }),
      };
    }
    if (saved.intent === "register-hire") {
      return { title: t("candidacy.hiredNote"), dedupeKey: "pipeline-candidacy-hire-saved" };
    }
    return {
      title:
        saved.intent === "propose-slot"
          ? t("candidacy.slotProposedNote")
          : saved.interview === true
            ? // A confirmed interview's cancellation is terminal: the fact
              // alone, no undo (D-139, ADR-0138).
              t("candidacy.interviewCancelledNote")
            : t("candidacy.slotCancelledNote"),
      dedupeKey: "pipeline-candidacy-slots-saved",
    };
  });
  // The in-flight face (§8, D-253) of the room's eight hands on the one rail:
  // while a send runs every hand is disabled (the rail ignores a second send
  // anyway; the face says so) and the ONE hand whose send it is wears `busy`.
  // Which hand was pressed is remembered from the rail's acceptance — an
  // ignored dispatch changes nothing — and forgotten once the rail idles. A
  // face that folds on acceptance (the forward verbs, the decline, a
  // confirmed interview's cancel, the hire) hands the spinner to the trigger
  // it returned to; a one-press hand spins itself. The Banner's resend is
  // nobody's press: while it runs only the Banner's own hand spins (D-360).
  const { pressed, press } = usePressedHand(busy);
  const submitHand = (hand: string) => (event: FormEvent<HTMLFormElement>) => {
    const accepted = submitSave(event);
    if (accepted) press(hand);
    return accepted;
  };
  // The fetcher response outranks actionData in BOTH directions: a later
  // rail save must clear a banner left by an earlier no-JS post.
  const source = saveData ?? actionData;
  // A field-bound refusal (the past start, an empty date or start) renders at
  // its field, never in the Banner.
  const fieldError =
    source !== undefined && "error" in source && "field" in source && source.field !== undefined
      ? source
      : null;
  const errored = source !== undefined && "error" in source && fieldError === null;
  // A send cut off before the verdict keeps the room's forms as typed (D-248).
  const sendFailed = useSendFailed(source);
  // The two empty checks before the send (D-216): the browser's bubble never
  // speaks (`noValidate`); the catalog's sentence goes under the empty field.
  const [dateError, setDateError] = useFieldRefusal(
    fieldError?.field === "date" ? fieldError.error : null,
    source,
  );
  const [startError, setStartError] = useFieldRefusal(
    fieldError?.field === "start" ? fieldError.error : null,
    source,
  );
  // The one refusal whose next move lives on another face (the job's required
  // document aspects, answered on the decision face): the Banner ends in that
  // door. Read from the typed reason, never from the sentence.
  const refusedForUnansweredAspects =
    errored &&
    source !== undefined &&
    "refused" in source &&
    source.refused === "required_unanswered";
  const active = isActiveCandidacyState(detail.state);
  const moves = employerTransitions(detail.state);
  // The one armed advance confirmation at a time (D-196, the D-139 shape): a
  // forward verb opens its question in place, and arming another closes it.
  const [armedMove, setArmedMove] = useState<CandidacyState | null>(null);
  // What the verb asks before it moves: the person, the job the offer and the
  // decision name, and what reaches the candidate (the stage notification —
  // mail and push too for the offer, plus the name share request when the
  // name is still closed). The machine only ever offers these four forward
  // verbs; the literal keys keep the catalog extractable.
  const moveQuestion = (to: CandidacyState): string | null => {
    const vars = {
      name: detail.personName,
      job: detail.jobTitle,
      state: candidacyStateLabel(t, to),
    };
    switch (to) {
      case "screening_passed":
        return t("candidacy.moveQuestion.screening_passed", vars);
      case "interviewing":
        return t("candidacy.moveQuestion.interviewing", vars);
      case "offered":
        return t("candidacy.moveQuestion.offered", vars);
      case "accepted":
        return t("candidacy.moveQuestion.accepted", vars);
      default:
        return null;
    }
  };
  // Use one effective saved-or-device zone for slots, fit chips, timeline, and application time.
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = loaderData.timeZone ?? deviceTimeZone;
  const dateTimeLabel = (value: string | Date) =>
    formatZonedDateTime(new Date(value), effectiveTimeZone, i18n.language);
  // The propose fields stay uncontrolled; this mirror feeds the per-slot
  // word and lets a pressed overlap write the three values.
  const [proposeFields, setProposeFields] = useState<SlotFields>(EMPTY_SLOT_FIELDS);
  const proposeDateRef = useRef<HTMLInputElement>(null);
  const proposeStartRef = useRef<HTMLInputElement>(null);
  const proposeEndRef = useRef<HTMLInputElement>(null);
  const fitFace = useSlotFitNote({
    record: { candidacyId: detail.candidacyId },
    fields: proposeFields,
    timeZone: effectiveTimeZone,
    locale: i18n.language,
    separator: t("profile:editor.period.rangeSeparator"),
  });
  const pickOverlap = (picked: SlotFields) => {
    if (proposeDateRef.current) proposeDateRef.current.value = picked.date;
    if (proposeStartRef.current) proposeStartRef.current.value = picked.start;
    if (proposeEndRef.current) proposeEndRef.current.value = picked.end;
    setProposeFields(picked);
  };
  const slotProposal = loaderData.slotProposal ?? null;
  const slotLabel = (slot: SlotRow) =>
    formatSlotLabel(
      new Date(slot.startsAt),
      slot.endsAt === null ? null : new Date(slot.endsAt),
      effectiveTimeZone,
      i18n.language,
      t("profile:editor.period.rangeSeparator"),
    );
  const timeline = buildTimeline(detail);
  // The pair anchor: the LATEST confirmed slot whose start already
  // passed (`detail.slots` is starts_at ASC, so the last match — the same
  // rule as the backend's advance arm, keeping the verdict form's slotId
  // aligned with it). Several confirmed slots may exist per candidacy;
  // decided past ones are the interviews' record (ADR-0122).
  const doneSlot = [...detail.slots]
    .reverse()
    .find((slot) => slot.status === "confirmed" && new Date(slot.startsAt).getTime() <= Date.now());
  // The post-interview verdict is keyed on the slot fact and the pre-offer
  // state gate — the first interview runs on the record the room
  // opened at `applied`; after the offer the seat is no longer post-interview.
  const awaitingVerdict =
    (PRE_OFFER_CANDIDACY_STATES as readonly string[]).includes(detail.state) &&
    doneSlot !== undefined &&
    doneSlot.employerVerdict === null;
  const handedOff =
    doneSlot !== undefined &&
    doneSlot.employerVerdict === "passed" &&
    doneSlot.candidateVerdict === "continue";

  return (
    <main className="mx-auto w-full max-w-shell p-6">
      {/* One candidacy uses the same layout as other detail pages. */}
      <div className="mx-auto w-full max-w-shell space-y-5">
        <PageHeader
          breadcrumbs={[
            { label: t("links.jobList"), href: "/jobs" },
            {
              // The candidacy's home is the job room; the board keeps its own doors.
              label: detail.jobTitle,
              href: `/jobs/${detail.jobId}`,
              testId: "back-to-room",
            },
            { label: detail.personName },
          ]}
          title={<span data-testid="candidacy-person-name">{detail.personName}</span>}
        />
        {errored ? (
          <Banner variant="error" data-testid="candidacy-error">
            {(source as { error: string }).error}
            {refusedForUnansweredAspects ? (
              // The one refusal with a next move on another face: the job's
              // required document aspects are answered on the decision face,
              // so the sentence ends in its door. Every other refusal stays a
              // sentence (the negative pin lives in the interaction test).
              <>
                {" "}
                <Link
                  to={`/org/decisions/advance/${detail.candidacyId}`}
                  className={INLINE_LINK_CLASSES}
                  data-testid="candidacy-decision-face-link"
                >
                  {t("candidacy.decisionFaceLink")}
                </Link>
              </>
            ) : null}
          </Banner>
        ) : null}
        {sendFailed !== null ? (
          <SendFailedBanner retry={sendFailed === "own" ? { send: retry, busy } : undefined} />
        ) : null}

        {/* The rail leads the single column (the DecisionFrame narrow order,
          D-196): the DOM puts it first so the reading and tab order agree
          with the eye at 390px, and the two-column layout from 901px moves it
          back to the right 360px column with `order-last`. */}
        <div
          className="grid grid-cols-1 items-start gap-5 min-[901px]:grid-cols-(--candidacy-cols)"
          style={{ "--candidacy-cols": "minmax(0,1fr) 360px" } as CSSProperties}
        >
          <aside
            ref={pageRailHeight}
            className="order-first space-y-4 min-[901px]:order-last min-[901px]:page-rail"
            aria-label={t("candidacy.nowHeading")}
          >
            <section className={RAIL_SECTION_CLASSES}>
              <h2 className={RAIL_HEADING_CLASSES}>{t("candidacy.nowHeading")}</h2>
              <p className="m-0">
                <span data-testid="candidacy-state">
                  <StateChip state={detail.state} />
                </span>
              </p>
              <dl className="m-0 mt-3 space-y-2 text-body">
                <div>
                  <dt className="text-fg-muted text-sub">{t("candidacy.jobLabel")}</dt>
                  <dd
                    className="wrap-anywhere m-0 flex flex-wrap items-center gap-2"
                    data-testid="candidacy-job-title"
                  >
                    {detail.jobTitle}
                    {detail.jobPublished ? null : (
                      <Chip tier={2} data-testid="candidacy-unpublished">
                        {t("candidacy.unpublished")}
                      </Chip>
                    )}{" "}
                    <Chip tier={2} data-testid="candidacy-requisition-state">
                      {requisitionStateLabel(t, detail.requisitionState)}
                    </Chip>
                  </dd>
                </div>
                {detail.openedOnlyToBeEnded ? null : (
                  <div>
                    <dt className="text-fg-muted text-sub">{t("candidacy.appliedAtLabel")}</dt>
                    <dd className="m-0">{dateTimeLabel(detail.appliedAt)}</dd>
                  </div>
                )}
                {detail.employment !== null ? (
                  <div>
                    <dt className="text-fg-muted text-sub">{t("candidacy.startDateLabel")}</dt>
                    <dd className="m-0" data-testid="candidacy-employment-start">
                      {detail.employment.startDate}
                    </dd>
                  </div>
                ) : null}
                {/* The contact values the candidate shared with this
                  organization (D-045): the values alone, as tel:/mailto:
                  links — no chip, no verb, no word about what is not shared. */}
                {sharedContacts !== null ? (
                  <div>
                    <dt className="text-fg-muted text-sub">{t("candidacy.sharedContactsLabel")}</dt>
                    <dd className="m-0" data-testid="candidacy-shared-contacts">
                      <JobContactLine
                        contact={sharedContacts}
                        testId="candidacy-shared-contacts-line"
                      />
                    </dd>
                  </div>
                ) : null}
              </dl>
              {detail.state === "converted" ? (
                <p className="m-0 mt-2 text-fg-muted text-sub" data-testid="hire-seat-hint">
                  {/* Filling a seat is an explicit board action; conversion does not move it. */}
                  {t("candidacy.seatHint")}
                </p>
              ) : null}
              {/* The judgment material's full volume: the candidate's room,
                anchored on this job. A neutral door — deciding
                stays here; the room gates what it shows. */}
              <p className="m-0 mt-3">
                <Link
                  to={`/candidates/${detail.personId}?job=${detail.jobId}`}
                  className={cn(LINK_CLASSES, "text-meta")}
                  data-testid="candidate-room-door"
                >
                  {t("links.candidateRoom")}
                </Link>
              </p>
            </section>

            {/* Only machine-legal moves exist in the DOM: the allowlist derives
              from the state machine, so an impossible move has no button. */}
            {moves.length > 0 ? (
              // A frame (D-410): a replaced move's focus lands on this section.
              <section
                className={cn(RAIL_SECTION_CLASSES, "outline-none")}
                data-testid="candidacy-moves"
                aria-labelledby={movesHeadingId}
                {...LIST_FRAME_PROPS}
              >
                <h2 id={movesHeadingId} className={RAIL_HEADING_CLASSES}>
                  {t("candidacy.movesHeading")}
                </h2>
                <div className="flex flex-wrap items-center gap-2">
                  {awaitingVerdict && doneSlot !== undefined ? (
                    // Three choices after an interview: passing records the
                    // result without changing the stage. Making an offer uses the normal
                    // transition (which records a pass itself). Declining records the
                    // declined verdict below.
                    <Form
                      method="post"
                      className="inline-flex"
                      onSubmit={submitHand("record-verdict:passed")}
                    >
                      <input type="hidden" name="_action" value="record-verdict" />
                      <input type="hidden" name="slotId" value={doneSlot.id} />
                      <input type="hidden" name="verdict" value="passed" />
                      <Button
                        type="submit"
                        size="sm"
                        disabled={busy}
                        busy={pressed === "record-verdict:passed"}
                        data-testid="record-verdict-passed"
                      >
                        {t("candidacy.verdictPass")}
                      </Button>{" "}
                    </Form>
                  ) : null}
                  {moves
                    .filter((to) => to !== "declined")
                    .map((to) => {
                      const armed = armedMove === to;
                      const question = moveQuestion(to);
                      return (
                        // Every forward verb asks once in place before it
                        // moves (D-196 — the hire's armed-form shape, no
                        // modal): the idle face is the verb, the armed face
                        // names the person and what reaches the candidate.
                        // The form submits only from the armed step, and an
                        // ACCEPTED dispatch disarms it (an ignored one keeps
                        // the question so the press is not lost).
                        <Form
                          key={to}
                          method="post"
                          className={cn("inline-flex", armed && "basis-full")}
                          onSubmit={(formEvent) => {
                            if (!armed) {
                              formEvent.preventDefault();
                              return;
                            }
                            if (submitHand(`transition:${to}`)(formEvent)) setArmedMove(null);
                          }}
                        >
                          <input type="hidden" name="_action" value="transition" />
                          <input type="hidden" name="to" value={to} />
                          <Confirm
                            armed={armed}
                            onArmedChange={(next) => setArmedMove(next ? to : null)}
                            cancelLabel={t("board.cancel")}
                            className="w-full"
                            {...(question === null
                              ? {}
                              : {
                                  question: (
                                    <span data-testid={`transition-question-${to}`}>
                                      {question}
                                    </span>
                                  ),
                                })}
                            trigger={
                              <Button
                                size="sm"
                                disabled={busy}
                                busy={pressed === `transition:${to}`}
                                data-testid={`transition-${to}`}
                              >
                                {t("board.transitionTo", { state: candidacyStateLabel(t, to) })}
                              </Button>
                            }
                          >
                            <Button
                              type="submit"
                              size="sm"
                              disabled={busy}
                              data-testid={`transition-confirm-${to}`}
                            >
                              {t("candidacy.moveConfirm", { state: candidacyStateLabel(t, to) })}
                            </Button>
                          </Confirm>
                        </Form>
                      );
                    })}
                  {moves.includes("declined") ? (
                    <VerdictDeclineSection
                      submitSave={submitHand("decline")}
                      disabled={busy}
                      sending={pressed === "decline"}
                      {...(awaitingVerdict && doneSlot !== undefined
                        ? { verdictSlotId: doneSlot.id }
                        : {})}
                    />
                  ) : null}
                </div>
              </section>
            ) : null}

            {doneSlot !== undefined ? (
              <section className={RAIL_SECTION_CLASSES} data-testid="candidacy-result-pair">
                <h2 className={RAIL_HEADING_CLASSES}>{t("candidacy.resultPairHeading")}</h2>
                <dl className="m-0 space-y-2 text-body">
                  <div>
                    <dt className="text-fg-muted text-sub">{t("candidacy.resultPairOwn")}</dt>
                    <dd className="m-0" data-testid="result-pair-own">
                      {doneSlot.employerVerdict === null ? (
                        <Chip tier="quiet" wrap>
                          {t("candidacy.resultPairPending")}
                        </Chip>
                      ) : (
                        <Chip tier={2} wrap>
                          {doneSlot.employerVerdict === "passed"
                            ? t("candidacy.resultPairPassed", {
                                date: dateTimeLabel(
                                  doneSlot.employerVerdictAt ?? doneSlot.startsAt,
                                ),
                              })
                            : t("candidacy.resultPairDeclined")}
                        </Chip>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-fg-muted text-sub">{t("candidacy.resultPairCandidate")}</dt>
                    <dd className="m-0" data-testid="result-pair-candidate">
                      {doneSlot.candidateVerdict === "continue" &&
                      doneSlot.candidateVerdictAt !== null ? (
                        <Chip tier={2} wrap>
                          {t("candidacy.resultPairContinue", {
                            date: dateTimeLabel(doneSlot.candidateVerdictAt),
                          })}
                        </Chip>
                      ) : (
                        <Chip tier="quiet" wrap>
                          {t("candidacy.resultPairPending")}
                        </Chip>
                      )}
                    </dd>
                  </div>
                </dl>
                {handedOff ? (
                  <p
                    className="m-0 mt-3 border-border border-l-2 py-1 pl-3 text-fg-muted text-sub"
                    data-testid="candidacy-handoff-note"
                  >
                    {t("candidacy.handoffNote")}
                  </p>
                ) : null}
              </section>
            ) : null}

            {detail.state === "accepted" ? (
              <HireSection
                key={detail.candidacyId + (detail.priorEmployment?.id ?? "")}
                prior={detail.priorEmployment}
                submitSave={submitHand("hire")}
                busy={busy}
                sending={pressed === "hire"}
                refusal={fieldError?.field === "startDate" ? fieldError.error : null}
                answer={source}
              />
            ) : null}
          </aside>

          <section aria-label={t("candidacy.timelineHeading")} className="space-y-4">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h2 className="font-semibold text-fg text-section">
                {t("candidacy.timelineHeading")}
              </h2>
              {/* The one zone every slot, chip and time on this face is read in (one zone per page) — named once, where the slots are. */}
              <p className="m-0 text-fg-muted text-sub" data-testid="time-zone-note">
                {t("common:ui.timeZoneNote", { zone: effectiveTimeZone })}
              </p>
            </div>
            <ol className="flex list-none flex-col gap-4 p-0" data-testid="candidacy-timeline">
              {timeline.map((event) => (
                <li
                  key={event.key}
                  className="border-border-soft border-l pb-1 pl-4"
                  data-testid={`timeline-${event.key}`}
                >
                  <p className="m-0 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="text-fg-faint text-sub">
                      {dateTimeLabel(event.occurredAt)}
                    </span>
                    {event.kind === "transition" && event.actorName !== null ? (
                      // The resolved actor name; unresolved rows state the fact alone.
                      <span
                        className="font-semibold text-fg text-meta"
                        data-testid={`timeline-actor-${event.key}`}
                      >
                        {event.actorName}
                      </span>
                    ) : null}
                  </p>
                  {event.kind === "applied" ? (
                    <p className="m-0 mt-0.5 text-body text-fg">
                      {candidacyStateLabel(t, "applied")}
                    </p>
                  ) : null}
                  {event.kind === "transition" ? (
                    <p className="m-0 mt-0.5 text-body text-fg">
                      {candidacyStateLabel(
                        t,
                        event.toState as Parameters<typeof candidacyStateLabel>[1],
                      )}
                    </p>
                  ) : null}
                  {event.kind === "slot-proposed" ? (
                    <div data-testid={`slot-${event.slot.id}`}>
                      <p className="m-0 mt-0.5 text-body text-fg">
                        {t("candidacy.timelineSlotProposed", { slot: slotLabel(event.slot) })}
                      </p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-2">
                        <Chip tier={2} data-testid={`slot-status-${event.slot.id}`}>
                          {slotStatusLabel(t, event.slot.status)}
                        </Chip>{" "}
                        <Chip tier={2} data-testid={`slot-response-${event.slot.id}`}>
                          {slotResponseStateLabel(t, event.slot.candidateResponse)}
                        </Chip>{" "}
                        {/* A proposed slot whose start passed keeps its row and its
                          hands (the sweep retires it) and gains only this chip. A
                          confirmed slot whose start passed keeps the chip too, but
                          its cancel hand is gone for one sentence (D-139). */}
                        {new Date(event.slot.startsAt).getTime() <= Date.now() ? (
                          <Chip tier={2} data-testid={`slot-past-${event.slot.id}`}>
                            {t("candidacy.slotPast")}
                          </Chip>
                        ) : null}{" "}
                        {/* Fit appears only for responded, non-cancelled slots with viewer availability data. */}
                        {loaderData.availabilityFit[event.slot.id] !== undefined ? (
                          <Chip tier={2} data-testid={`slot-availability-fit-${event.slot.id}`}>
                            {loaderData.availabilityFit[event.slot.id]
                              ? t("availabilityFit.within")
                              : t("availabilityFit.outside")}
                          </Chip>
                        ) : null}{" "}
                        {/* The slot's moves ride its own row: confirm on proposed,
                          cancel until cancelled or started, nothing after that. */}
                        {event.slot.status === "proposed" ? (
                          <Form
                            method="post"
                            className="inline-flex"
                            onSubmit={(submitEvent) => {
                              // Record the slot only for an ACCEPTED dispatch so
                              // the completion toast's undo targets it.
                              if (submitHand(`confirm-slot:${event.slot.id}`)(submitEvent))
                                confirmSlotIdRef.current = event.slot.id;
                            }}
                          >
                            <input type="hidden" name="_action" value="confirm-slot" />
                            <input type="hidden" name="slotId" value={event.slot.id} />
                            <Button
                              type="submit"
                              size="sm"
                              disabled={busy}
                              busy={pressed === `confirm-slot:${event.slot.id}`}
                              data-testid={`slot-confirm-${event.slot.id}`}
                            >
                              {t("candidacy.slotConfirm")}
                            </Button>
                          </Form>
                        ) : null}{" "}
                        {event.slot.status === "proposed" ? (
                          <Form
                            method="post"
                            className="inline-flex"
                            onSubmit={submitHand(`cancel-slot:${event.slot.id}`)}
                          >
                            <input type="hidden" name="_action" value="cancel-slot" />
                            <input type="hidden" name="slotId" value={event.slot.id} />
                            <Button
                              type="submit"
                              size="sm"
                              disabled={busy}
                              busy={pressed === `cancel-slot:${event.slot.id}`}
                              data-testid={`slot-cancel-${event.slot.id}`}
                            >
                              {t("candidacy.slotCancel")}
                            </Button>
                          </Form>
                        ) : null}
                        {event.slot.status === "confirmed" && !event.slot.started ? (
                          // A confirmed interview is the pair's promise: one
                          // confirmation in place before it goes (D-139 — the
                          // hire's armed-form shape; no modal, no reason,
                          // terminal). The form submits only from the armed
                          // step, and an ACCEPTED dispatch disarms it (an
                          // ignored one keeps the question so the press is
                          // not lost — the forward verbs' rule).
                          <Form
                            method="post"
                            className="inline-flex basis-full"
                            onSubmit={(formEvent) => {
                              if (armedCancelSlotId !== event.slot.id) {
                                formEvent.preventDefault();
                                return;
                              }
                              if (submitHand(`cancel-slot:${event.slot.id}`)(formEvent))
                                setArmedCancelSlotId(null);
                            }}
                          >
                            <input type="hidden" name="_action" value="cancel-slot" />
                            <input type="hidden" name="slotId" value={event.slot.id} />
                            <Confirm
                              variant="danger"
                              armed={armedCancelSlotId === event.slot.id}
                              onArmedChange={(armed) =>
                                setArmedCancelSlotId(armed ? event.slot.id : null)
                              }
                              cancelLabel={t("candidacy.slotCancelDismiss")}
                              question={
                                <span data-testid={`slot-cancel-question-${event.slot.id}`}>
                                  {t("candidacy.slotCancelQuestion", {
                                    slot: slotLabel(event.slot),
                                    name: detail.personName,
                                  })}
                                </span>
                              }
                              trigger={
                                <Button
                                  size="sm"
                                  disabled={busy}
                                  busy={pressed === `cancel-slot:${event.slot.id}`}
                                  data-testid={`slot-cancel-${event.slot.id}`}
                                >
                                  {t("candidacy.slotCancel")}
                                </Button>
                              }
                            >
                              <Button
                                type="submit"
                                size="sm"
                                variant="danger"
                                disabled={busy}
                                data-testid={`slot-cancel-confirm-${event.slot.id}`}
                              >
                                {t("candidacy.slotCancelConfirm")}
                              </Button>
                            </Confirm>
                          </Form>
                        ) : null}
                        {event.slot.started ? (
                          <p
                            className="m-0 basis-full text-fg-muted text-meta"
                            data-testid={`slot-started-${event.slot.id}`}
                          >
                            {t("candidacy.slotStarted")}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  {event.kind === "slot-responded" ? (
                    <p className="m-0 mt-0.5 text-body text-fg">
                      {t("candidacy.timelineSlotResponded", {
                        response: slotResponseStateLabel(t, event.slot.candidateResponse),
                        slot: slotLabel(event.slot),
                      })}
                    </p>
                  ) : null}
                  {event.kind === "slot-confirmed" ? (
                    <p className="m-0 mt-0.5 text-body text-fg">
                      {t("candidacy.timelineSlotConfirmed", { slot: slotLabel(event.slot) })}
                    </p>
                  ) : null}
                  {event.kind === "slot-confirmed" && event.slot.status === "confirmed" ? (
                    // Resource-route download — document nav (<a>), never a client <Link>.
                    // A since-cancelled slot keeps its history row but loses the link.
                    <a
                      href={`/interview-slots/${event.slot.id}/calendar.ics`}
                      className={LINK_CLASSES}
                      data-testid={`slot-ics-${event.slot.id}`}
                    >
                      {t("candidacy.timelineSlotIcs")}
                    </a>
                  ) : null}
                  {event.kind === "slot-cancelled" ? (
                    // A confirmed interview's cancellation is the interview's
                    // (D-139); a proposed slot's withdrawal stays the slot's.
                    <p className="m-0 mt-0.5 text-body text-fg">
                      {event.slot.confirmedAt !== null
                        ? t("candidacy.timelineInterviewCancelled", { slot: slotLabel(event.slot) })
                        : t("candidacy.timelineSlotCancelled", { slot: slotLabel(event.slot) })}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>
            {/* The proposal form is the timeline's foot — the room's one writing seat
              for scheduling; terminal candidacies do not schedule. */}
            {active ? (
              // `id`: when no time is set, the link to propose dates lands here by
              // fragment (`#propose-slot`) — the overlap is the
              // first thing in view.
              <Form
                id="propose-slot"
                method="post"
                className="flex flex-wrap items-end gap-3 rounded-card border border-border bg-surface p-5"
                noValidate
                onSubmit={(event) => {
                  if ((proposeDateRef.current?.value ?? "") === "") {
                    event.preventDefault();
                    setDateError(t("candidacy.startsAtRequired"));
                    proposeDateRef.current?.focus();
                    return;
                  }
                  if ((proposeStartRef.current?.value ?? "") === "") {
                    event.preventDefault();
                    setStartError(t("candidacy.startsAtRequired"));
                    proposeStartRef.current?.focus();
                    return;
                  }
                  submitHand("propose-slot")(event);
                }}
              >
                {/* Send the effective IANA zone because the server cannot infer the device zone. */}
                <input type="hidden" name="_action" value="propose-slot" />
                <input type="hidden" name="timeZone" value={effectiveTimeZone} />
                <SlotOverlapList
                  slotProposal={slotProposal}
                  timeZone={effectiveTimeZone}
                  locale={i18n.language}
                  separator={t("profile:editor.period.rangeSeparator")}
                  heading={t("candidacy.overlapHeading")}
                  note={
                    slotProposal?.basis === "interviewer"
                      ? t("candidacy.overlapNoteInterviewer", {
                          names: slotProposal.basisNames.join(", "),
                        })
                      : t("candidacy.overlapNoteViewer")
                  }
                  testIdPrefix="slot-"
                  onPick={pickOverlap}
                />
                <Field
                  label={t("candidacy.dateLabel")}
                  className="w-40"
                  error={dateError}
                  errorTestId="slot-propose-date-error"
                >
                  <Input
                    ref={proposeDateRef}
                    type="date"
                    name="date"
                    // Today in the effective zone, read at render: earlier days never leave the
                    // browser; a past hour of today — or a page left open across local midnight,
                    // whose `min` still says yesterday — is the action's refusal.
                    min={zonedCalendarDate(new Date(), effectiveTimeZone)}
                    data-testid="slot-propose-date"
                    disabled={busy}
                    invalid={dateError !== null}
                    onChange={(event) => {
                      setDateError(null);
                      setProposeFields((current) => ({ ...current, date: event.target.value }));
                    }}
                  />
                </Field>{" "}
                <Field
                  label={t("candidacy.startLabel")}
                  className="w-28"
                  error={startError}
                  errorTestId="slot-propose-start-error"
                >
                  <Input
                    ref={proposeStartRef}
                    type="time"
                    name="start"
                    step={900}
                    data-testid="slot-propose-start"
                    disabled={busy}
                    invalid={startError !== null}
                    onChange={(event) => {
                      setStartError(null);
                      setProposeFields((current) => ({ ...current, start: event.target.value }));
                    }}
                  />
                </Field>{" "}
                <span aria-hidden="true" className="pb-2 text-fg-faint">
                  {t("profile:editor.period.rangeSeparator")}
                </span>{" "}
                <Field label={t("candidacy.endLabel")} className="w-28">
                  <Input
                    ref={proposeEndRef}
                    type="time"
                    name="end"
                    step={900}
                    data-testid="slot-propose-end"
                    disabled={busy}
                    onChange={(event) =>
                      setProposeFields((current) => ({ ...current, end: event.target.value }))
                    }
                  />
                </Field>{" "}
                {/* The per-slot word (D-139): a fact beside the fields; the submit
                  stays live. A word that could not be read says so here (D-295). */}
                <SlotFitNote
                  face={fitFace}
                  outside={(slot) => t("candidacy.slotFitOutside", { slot })}
                  unchecked={t("candidacy.slotFitUnchecked", {
                    defaultValue:
                      "Could not check whether this time is outside the availability the candidate registered. You can still propose it.",
                  })}
                  testId="slot-fit-note"
                />
                {/* The day-of contact row (D-044): three optional fields, one
                  JobContact; empty = the posting's contact resolves. */}
                <div className="flex w-full flex-wrap items-end gap-3">
                  <Field label={t("candidacy.contactPhoneLabel")} className="w-40">
                    <Input
                      type="tel"
                      name={INTERVIEW_SLOT_CONTACT_FIELDS.phone}
                      autoComplete="off"
                      disabled={busy}
                      data-testid="slot-propose-contact-phone"
                    />
                  </Field>{" "}
                  <Field label={t("candidacy.contactEmailLabel")} className="w-56">
                    <Input
                      type="email"
                      name={INTERVIEW_SLOT_CONTACT_FIELDS.email}
                      autoComplete="off"
                      disabled={busy}
                      data-testid="slot-propose-contact-email"
                    />
                  </Field>{" "}
                  <Field label={t("candidacy.contactNoteLabel")} className="min-w-40 flex-1">
                    <Input
                      type="text"
                      name={INTERVIEW_SLOT_CONTACT_FIELDS.note}
                      disabled={busy}
                      data-testid="slot-propose-contact-note"
                    />
                  </Field>
                  <p
                    className="w-full text-fg-faint text-sub"
                    data-testid="slot-propose-contact-hint"
                  >
                    {t("candidacy.contactHint")}
                  </p>
                </div>
                <Button
                  type="submit"
                  variant="solid"
                  disabled={busy}
                  busy={pressed === "propose-slot"}
                  data-testid="slot-propose"
                >
                  {t("candidacy.slotPropose")}
                </Button>
              </Form>
            ) : null}
          </section>
        </div>
      </div>
    </main>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
