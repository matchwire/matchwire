import type {
  EmployerDecision,
  EmployerMatchedDecision,
  EmployerScheduleDecision,
} from "@matchwire/schema";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher, useLocation, useNavigate } from "react-router";
import type { RoomProposalOption, RoomProposalTermsOption } from "../intent.server";
import { RoomFormEnvProvider } from "./candidate-room/form-env";
import { RoomProposeCard } from "./candidate-room/hands-card";
import { MatchFitChips } from "./match-fit-chips";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./ui/disclosure";
import { StateChip } from "./ui/state-chip";
import type {
  AdvanceVerdict,
  AdvanceVerdictAbsence,
  EmployerDecisionRefusalReason,
} from "../employer-decisions.server";
import { MESSAGE_BODY_MAX_LENGTH } from "@matchwire/schema";
import {
  ASSESSMENT_AXES,
  ASSESSMENT_VERDICT_KEYS,
  type AssessmentAxis,
  assessmentAxisLabels,
  assessmentVerdictLabels,
} from "./assessment-labels";
import { todayDateInputValue } from "../lib/intl-format";
import { fitLineOf } from "../lib/job-fit-view";
import { panelDoorTaken } from "../lib/panel-door";
import { panelHandMoveState } from "../lib/panel-hand-move";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { waitingDaysOf } from "../lib/waiting-days";
import { waitingLine } from "../lib/waiting-line";
import { formatSlotLabel, formatZonedShortDate } from "../lib/zoned-time";
import { inFlightPollReadSerial, replaceStalePollRead } from "../lib/vanishing";
import { candidacyStateLabel } from "./candidacy-labels";
import { DecisionEvidence } from "./decision-evidence";
import { employerDecideRefusalText } from "./decision-refusal-text";
import { EMPLOYER_ANSWER_ENTERS_LOG } from "./decision-toast-copy";
import { requestDecisionUndo } from "./decision-undo";
import {
  DeclineReasonFields,
  type DeclineReasonValue,
  declineReasonComplete,
  EMPTY_DECLINE_REASON,
} from "./decline-reason-fields";
import { employerDecisionKindLabels } from "./employer-journey-labels";
import { RewriteButton, useRewriteField } from "./rewrite-parts";
import { useDecisionCalendar } from "./decision-calendar-panel";
import { useDecisionChat } from "./decision-chat-panel";
import { useJobReferenceOpener } from "./job-reference-env";
import { Button, ButtonLink } from "./ui/button";
import { Confirm } from "./ui/confirm";
import { ConfirmPopover } from "./ui/confirm-popover";
import { STAFF_DECISIONS_HREF, staffDecisionDetailHref } from "../lib/staff-home";
import { Chip } from "./ui/chip";
import { Field } from "./ui/field";
import { Input, Textarea } from "./ui/input";
import { JobRefChip, PersonRefChip } from "./ui/ref-chip";
import { watchAnswerPressed } from "./ui/answer-leave-focus";
import { toast, UNDO_TOAST_MS } from "./ui/toast";
import { isTransportFailed, type ReadFailed, sendFailedText } from "../lib/transport-failure";
import { EVALUATION_DETAIL_PARAM } from "../lib/overlay-revalidate";
import { useKeptRead } from "../lib/use-kept-read";
import { resolveOverlayOpenFocusTarget } from "./ui/overlay-open-focus";
import { ReadFailedBanner } from "./ui/read-failed-banner";
import { useSendFailedInPlace } from "../lib/use-send-failed";
import { useHeldDraft } from "../lib/held-draft";

/**
 * Employer decision card shared by staff Home, the job room's overview and
 * the flat `/org/decisions` surface — ONE grammar: the heading is
 * [kind chip][person ref-chip][job ref-chip][addressee chip] with the
 * kind's outlined link at the right edge, the meta line says how
 * long it has waited in plain words, and the action row carries deciding
 * verbs only. Like the candidate counterpart, every decision posts through
 * the `/org/decisions` action.
 *
 * Advance offers neutral progress and two-step decline. Schedule confirms a
 * slot neutrally and can undo only through real slot cancellation. Evaluate
 * keeps its door to the evaluation workspace. Submission hides
 * optimistically; refusal restores the card and reports the error.
 */

/** Stable staff `/org/decisions` result, including boundary-validation failure. */
export type EmployerDecideActionData =
  | { ok: true }
  | {
      refused:
        | EmployerDecisionRefusalReason
        | "invalid_submission"
        | "decline_reason_required"
        | "decline_note_required"
        | "decline_resume_at_required"
        | "reply_body_required"
        | "reply_body_too_long";
      /** `required_unanswered` only: the unanswered required aspects' form indices. */
      missingIndices?: readonly number[];
    };

/** The refusal branch of {@link EmployerDecideActionData} — what `onRefused` receives. */
type EmployerDecideRefusal = Extract<EmployerDecideActionData, { refused: string }>;

/**
 * Decision form fields; sender adds `_action=decide`. An array value posts
 * every entry under its key (the multi aspect's checkbox grammar).
 */
export type EmployerDecideFields = Record<string, string | string[]>;

function toFormData(fields: EmployerDecideFields): FormData {
  const form = new FormData();
  form.set("_action", "decide");
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) {
      for (const entry of value) form.append(key, entry);
    } else {
      form.set(key, value);
    }
  }
  return form;
}

interface EmployerPendingDecision {
  decidedLabel: string;
  /** Runs once the server's verdict says the send went (a held draft lets go). */
  onSent?: () => void;
  /**
   * Whether this answer puts a line on the staff member's history tab — the
   * toast's history note rides only then. Read it from
   * `EMPLOYER_ANSWER_ENTERS_LOG`.
   */
  entersLog: boolean;
  /**
   * Optional success detail replacing the history note. Rescheduling uses it
   * to explain that the candidate receives an update.
   */
  decidedNote?: string;
  undoFields?: EmployerDecideFields;
}

export type EmployerDecideSubmit = (
  fields: EmployerDecideFields,
  pending: EmployerPendingDecision,
) => void;

interface EmployerDecideHandlers {
  onOptimistic?: () => void;
  onOk?: () => void;
  /** Return `true` to claim the refusal (e.g. mapped onto inline field errors) — the toast is skipped. */
  onRefused?: (refusal: EmployerDecideRefusal) => boolean | undefined;
  /** The send was cut off before the server's verdict (D-248): undo the optimistic face. */
  onSendFailed?: () => void;
}

/**
 * Shared decision submission. Cards hide optimistically; detail pages return
 * to the list on success. Centralizes `/org/decisions` posting, success toasts,
 * schedule undo, and refusal errors.
 */
export function useEmployerDecideSubmission(
  handlers: EmployerDecideHandlers,
): EmployerDecideSubmit {
  return useEmployerDecideSend(handlers).decide;
}

/**
 * The submission with its window: `sending` is true from the press until the
 * fetcher is back to idle carrying THIS answer — the answer returned and the
 * re-read that follows it landed. Both ends hang on the pressing hand and the
 * data the fetcher returns, never on a render of the in-flight state: the
 * router updates inside a transition and may drop the `submitting` render,
 * while idle is the terminal state and always arrives (the candidate twin:
 * `useDecideSend`).
 */
export function useEmployerDecideSend(handlers: EmployerDecideHandlers): {
  decide: EmployerDecideSubmit;
  sending: boolean;
} {
  const { t } = useTranslation("staffDecisions");
  const fetcher = useFetcher<EmployerDecideActionData>();
  // `before` is what the fetcher showed at the press — the previous send's
  // answer, which the fetcher keeps showing until this one returns.
  const pendingRef = useRef<{
    pending: EmployerPendingDecision;
    before: EmployerDecideActionData | undefined;
  } | null>(null);
  const [sent, setSent] = useState<{ before: EmployerDecideActionData | undefined } | null>(null);
  // The poll read in flight when the answer showed: it started before this
  // write, and if it is still out when the send settles it would land the
  // list as it was before the answer (`replaceStalePollRead`).
  const staleReadRef = useRef<number | null>(null);
  const { onOk, onRefused, onOptimistic, onSendFailed } = handlers;
  // A send cut off before the verdict is this hook's to say, in its own error
  // toast the way its refusals speak — the page's Banner leaves it out.
  useSendFailedInPlace(fetcher.data);

  useEffect(() => {
    // Consume the answer as soon as it shows (during loading): waiting for
    // idle races with revalidation unmount. The press itself renders before
    // the router moves, with the previous answer still showing — that one is
    // not this send's.
    const held = pendingRef.current;
    if (held === null || fetcher.data === undefined || fetcher.data === held.before) return;
    const pending = held.pending;
    pendingRef.current = null;
    if (isTransportFailed(fetcher.data)) {
      onSendFailed?.();
      toast({ title: sendFailedText(t, fetcher.data), variant: "error" });
      return;
    }
    if ("refused" in fetcher.data) {
      if (onRefused?.(fetcher.data) === true) return;
      toast({ title: employerDecideRefusalText(t, fetcher.data.refused), variant: "error" });
      return;
    }
    staleReadRef.current = inFlightPollReadSerial();
    const undoFields = pending.undoFields;
    toast({
      title: pending.decidedLabel,
      ...(pending.decidedNote !== undefined
        ? { description: pending.decidedNote }
        : pending.entersLog && { description: t("toast.recordNote") }),
      ...(undoFields !== undefined && {
        durationMs: UNDO_TOAST_MS,
        action: {
          label: t("common:action.undo"),
          // The resident sender delivers — this card is typically unmounted
          // (optimistic hide, revalidation) before undo is pressed.
          onClick: () => requestDecisionUndo({ realm: "staff", fields: undoFields }),
        },
      }),
    });
    pending.onSent?.();
    onOk?.();
  }, [fetcher.data, t, onOk, onRefused, onSendFailed]);

  const decide: EmployerDecideSubmit = (fields, pending) => {
    pendingRef.current = { pending, before: fetcher.data };
    setSent({ before: fetcher.data });
    // Before the card hides: the hand that holds focus is still on the page.
    watchAnswerPressed();
    onOptimistic?.();
    fetcher.submit(toFormData(fields), { method: "post", action: STAFF_DECISIONS_HREF });
  };
  const sending = sent !== null && !(fetcher.state === "idle" && fetcher.data !== sent.before);
  useEffect(() => {
    // The send settled: a poll read seen in flight at the answer and still
    // out now would land the pre-answer list last — have the host replace it.
    if (sending || staleReadRef.current === null) return;
    const serial = staleReadRef.current;
    staleReadRef.current = null;
    replaceStalePollRead(serial);
  }, [sending]);
  return { decide, sending };
}

const NEUTRAL_ACTION_ROW = "mt-3 flex flex-wrap items-center gap-2";

/**
 * The subject's full-information door: the host's candidate
 * panel (`?panel=<personId>`) when it supplies one, else the standalone
 * room anchored on the decision's job.
 */
function personHrefOf(
  decision: EmployerDecision,
  personPanelHref: string | undefined,
): string | null {
  const personId = decision.subject.personId;
  if (personId === null) return null;
  if (personPanelHref !== undefined) return personPanelHref;
  return decision.jobId === null
    ? `/candidates/${personId}`
    : `/candidates/${personId}?job=${decision.jobId}`;
}

/**
 * The matched card's origin chip (R3, D-066's two words and tones): the
 * engine match uses the active tone and interest from a search uses the
 * progress tone. Both include the date and use the keys the job room's band
 * wears, so the two faces never spell one origin two ways.
 */
function MatchedOriginChip({ decision }: { decision: EmployerMatchedDecision }) {
  const { t, i18n } = useTranslation("jobs");
  const timeZone = useDeviceTimeZone();
  const date = formatZonedShortDate(decision.origin.at, timeZone, i18n.language);
  return (
    <StateChip
      tone={decision.origin.kind === "matched" ? "active" : "progress"}
      marker={false}
      data-testid={`decision-card-matched-${decision.ref}-origin`}
    >
      {decision.origin.kind === "matched"
        ? t("room.people.originMatched", { date })
        : t("room.people.originInterested", { date })}
    </StateChip>
  );
}

/**
 * The matched card's body (R3): the four fit chips the candidate's card
 * wears, then — on a pair the engine drew whose candidate has since said
 * interested — the row showing the date interest arrived and the note the
 * candidate sent, quoted as the candidate detail page quotes it. The body
 * carries no tone of the human decision: the company's move is a proposal,
 * never that decision (D-058, D-041).
 */
function MatchedBody({ decision }: { decision: EmployerMatchedDecision }) {
  const { t, i18n } = useTranslation("staffDecisions");
  const timeZone = useDeviceTimeZone();
  const testId = `decision-card-matched-${decision.ref}`;
  return (
    <>
      <MatchFitChips fit={decision.fit} testId={testId} />
      {decision.interestArrivedAt !== null ? (
        <p className="m-0 mt-2">
          <StateChip tone="progress" marker={false} data-testid={`${testId}-interest`}>
            {t("card.interestArrived", {
              date: formatZonedShortDate(decision.interestArrivedAt, timeZone, i18n.language),
            })}
          </StateChip>
        </p>
      ) : null}
      {decision.note !== null ? (
        <p className="m-0 mt-2 text-body text-fg-muted" data-testid={`${testId}-note`}>
          {t("candidates:room.propose.noteFromCandidate", { note: decision.note })}
        </p>
      ) : null}
    </>
  );
}

/** The picker resource's answer — the candidate detail page's picker rows, read once when the picker opens (R4). */
interface ProposalOptionsPayload {
  options: RoomProposalOption[];
  terms: RoomProposalTermsOption | null;
}

/** The candidate detail page's `_action=propose` answer under `_panel=1`. */
type ProposeActionData =
  | {
      ok: true;
      proposed: Array<{ jobId: string; state: "waiting" | "mutual" }>;
      proposedTerms?: true;
    }
  | { error: string };

/** The matched card's action row from its decision (R4/R5) — the hands themselves are {@link MatchedHands}. */
function MatchedActions({
  decision,
  decide,
  disabled,
  onSettled,
}: {
  decision: EmployerMatchedDecision;
  decide: EmployerDecideSubmit;
  disabled: boolean;
  onSettled?: () => void;
}) {
  if (decision.subject.personId === null || decision.jobId === null) return null;
  return (
    <MatchedHands
      matchedRef={decision.ref}
      personId={decision.subject.personId}
      jobId={decision.jobId}
      candidateName={decision.subject.candidateName ?? ""}
      decide={decide}
      disabled={disabled}
      {...(onSettled !== undefined && { onSettled })}
    />
  );
}

/**
 * The card and job room share two actions. Propose opens the
 * candidate detail page's job picker with the matched job preselected
 * and marked. It loads rows once and sends `_action=propose` with
 * `matchedJobId` to that page so all three outcomes share a transaction.
 * Pass immediately posts to `/org/decisions` without a reason and allows
 * undo. Both actions use neutral styling. The company acts here before
 * the human decision. `matchedRef` identifies the card or interest row.
 *
 * While a pass is pending, `useEmployerDecideSend` supplies `sending` to
 * rows that stay visible. This disables both actions to prevent duplicate
 * answers. Only Pass shows progress. The card hides its row
 * immediately and omits this prop.
 *
 * A picker read that never reached the server's answer arrives as
 * `ReadFailed` (the resource's `clientLoader`) and is said where the rows go,
 * with the one hand that reads again (D-295): the picker stays open under
 * the card, and the loading sentence does not stand in for it. Rows already
 * shown stay, with what was checked, under the Banner, and the toast after a
 * send names the jobs from the last rows that arrived (`useKeptRead`).
 */
export function MatchedHands({
  matchedRef,
  personId,
  jobId,
  candidateName,
  decide,
  disabled = false,
  sending = false,
  onSettled,
  testIdSuffix = "",
}: {
  matchedRef: string;
  personId: string;
  jobId: string;
  candidateName: string;
  decide: EmployerDecideSubmit;
  disabled?: boolean;
  /** While a pass is pending, disable both actions and show progress on Pass. */
  sending?: boolean;
  /** The proposal landed: the host hides its row the way a decide would. */
  onSettled?: () => void;
  /** The band's rows repeat the hands per person: a suffix keeps their testids apart. */
  testIdSuffix?: string;
}) {
  const { t } = useTranslation("staffDecisions");
  const [pickerOpen, setPickerOpen] = useState(false);
  const options = useFetcher<ProposalOptionsPayload | ReadFailed>();
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const proposeDoorRef = useRef<HTMLButtonElement | null>(null);
  const picker = useKeptRead<ProposalOptionsPayload>(options, {
    readKey: personId,
    open: pickerOpen,
    read: () => void options.load(`/candidates/${personId}/proposal-options`),
    // The picker's first control — the first row that can be checked — or,
    // with none, the door. The pressed button left with the Banner, so the
    // focus fell back to the page, or to the panel around the card (a focus
    // trap parks it on the dialog's own box): a focus the person, or the
    // page, placed anywhere else is left alone.
    onReadAgain: () => {
      const face = pickerRef.current;
      const focused = document.activeElement;
      const fellBack =
        focused === null ||
        focused === document.body ||
        (face !== null && focused.getAttribute("role") === "dialog" && focused.contains(face));
      if (!fellBack) return;
      const first = face === null ? null : resolveOverlayOpenFocusTarget(face);
      (first !== null && first !== face ? first : proposeDoorRef.current)?.focus({
        preventScroll: true,
      });
    },
  });
  const rows = picker.data;
  const propose = useFetcher<ProposeActionData>();
  useSendFailedInPlace(propose.data);
  // The answer already told: every send decodes a fresh object, so a new
  // answer is a new identity, and the same one re-read stays silent. The
  // `submitting` render is not a step of it — it can be skipped when the
  // answer lands before React commits the send (`useProposalToast`'s form).
  const announcedRef = useRef<ProposeActionData | undefined>(undefined);
  useEffect(() => {
    if (
      propose.state !== "idle" ||
      propose.data === undefined ||
      propose.data === announcedRef.current
    )
      return;
    announcedRef.current = propose.data;
    if (isTransportFailed(propose.data)) {
      toast({ title: sendFailedText(t, propose.data), variant: "error" });
      return;
    }
    if ("error" in propose.data) {
      toast({ title: propose.data.error, variant: "error" });
      return;
    }
    const titleOf = new Map((rows?.options ?? []).map((row) => [row.jobId, row.title]));
    const titles = [
      ...propose.data.proposed.map((job) => titleOf.get(job.jobId) ?? "").filter((v) => v !== ""),
      ...(propose.data.proposedTerms === true ? [t("candidates:room.propose.termsTitle")] : []),
    ].join(t("common:separator.list"));
    const allMutual =
      propose.data.proposedTerms !== true &&
      propose.data.proposed.every((job) => job.state === "mutual");
    toast({
      title: allMutual
        ? t("candidates:room.propose.toastMutual", { titles })
        : t("candidates:room.propose.toast", { titles, name: candidateName }),
    });
    onSettled?.();
  }, [propose.state, propose.data, rows, t, candidateName, onSettled]);
  return (
    <Disclosure open={pickerOpen} onOpenChange={setPickerOpen}>
      <div className={NEUTRAL_ACTION_ROW}>
        <DisclosureTrigger asChild>
          <Button
            ref={proposeDoorRef}
            size="sm"
            variant="solid"
            disabled={disabled || sending}
            data-testid={`decision-matched-propose${testIdSuffix}`}
          >
            {t("action.propose")}
          </Button>
        </DisclosureTrigger>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || sending}
          busy={sending}
          data-testid={`decision-matched-pass${testIdSuffix}`}
          onClick={() =>
            decide(
              { kind: "matched", op: "pass", ref: matchedRef },
              {
                decidedLabel: t("decided.matchedPass", { name: candidateName }),
                entersLog: EMPLOYER_ANSWER_ENTERS_LOG.matchedPass,
                undoFields: { kind: "matched", op: "undo-pass", ref: matchedRef },
              },
            )
          }
        >
          {t("action.pass")}
        </Button>
      </div>
      <DisclosureContent>
        {pickerOpen ? (
          <div
            ref={pickerRef}
            className="mt-3 flex flex-col gap-3"
            data-testid={`decision-matched-picker${testIdSuffix}`}
            // The proposal is this pair's other answer: its row leaves too.
            onSubmit={watchAnswerPressed}
          >
            {picker.failure !== null ? (
              <ReadFailedBanner
                failure={picker.failure}
                retry={picker.retry}
                busy={picker.reading}
                data-testid={`decision-matched-read-failed${testIdSuffix}`}
              />
            ) : null}
            {rows === undefined ? (
              picker.pending ? (
                <p className="m-0 text-fg-faint text-sub" aria-busy="true">
                  {t("card.pickerLoading")}
                </p>
              ) : null
            ) : (
              <RoomFormEnvProvider
                value={{
                  Form: propose.Form,
                  action: `/candidates/${personId}?job=${jobId}`,
                  hiddenFields: [{ name: "_panel", value: "1" }],
                }}
              >
                <RoomProposeCard
                  isSelf={false}
                  options={rows.options}
                  terms={rows.terms}
                  matchedJobId={jobId}
                  onClose={() => setPickerOpen(false)}
                />
              </RoomFormEnvProvider>
            )}
          </div>
        ) : null}
      </DisclosureContent>
    </Disclosure>
  );
}

/**
 * `preventScrollReset` belongs to the `?panel=` doors only: a door that
 * stays on the page (the candidate panel, the decision panel) keeps the
 * list where it is, while a full-page move (the thread page, the calendar
 * page, the candidate room) wants the new page's top. `to` is always an
 * absolute path here, so the comparison is the part before `?`. A door
 * pressed INSIDE the panel that steps that panel over (`panelHand`) is the
 * panel hand's move (`panel-hand-move.ts`): the panel draws where it leads
 * at the press. A card on the list opens the panel as it always did.
 */
function doorMoveOptions(
  to: string,
  pathname: string,
  panelHand: boolean,
): { preventScrollReset: boolean; state?: Record<string, true> } {
  const query = to.indexOf("?");
  const path = query === -1 ? to : to.slice(0, query);
  if (path !== pathname) return { preventScrollReset: false };
  return panelHand
    ? { preventScrollReset: true, state: panelHandMoveState() }
    : { preventScrollReset: true };
}

export interface EmployerDecisionCardProps {
  decision: EmployerDecision;
  /** Kind chips appear only on the flat `/org/decisions` surface. */
  showKindChip?: boolean;
  /**
   * The advance card's server-folded verdict material. Absent when
   * the leg computes none (nudge legs, openToWork undisclosed, missing
   * profile/posting, personId null) — the card renders without the line.
   */
  advanceVerdict?: AdvanceVerdict;
  /**
   * Out-of-turn viewers see facts only. Pass this through to disabled actions;
   * no operation fires and optimistic hiding cannot occur.
   */
  disabled?: boolean;
  /** The addressee chip's text (the job room: whose turn it is). */
  addresseeNote?: string;
  /**
   * Both controls should open the same person. Preserve the host's panel selection when
   * following either link.
   */
  personPanelHref?: string;
  /**
   * The card is drawn INSIDE the host's panel, and `personPanelHref` steps
   * that same panel over to the person: the door's move is the panel's own
   * hand. Omitted on a list's card, whose door opens the panel.
   */
  personPanelHand?: boolean;
  /** Session-local room echo after the action accepts a decision. */
  onDecided?: (decision: EmployerDecision) => void;
  /**
   * The zone the card's slot times are read in — the host's effective zone
   * (the staff member's saved zone, else the device's); a host
   * without a saved zone leaves it out and the device zone applies. The
   * schedule card names the zone it used beside its slots.
   */
  timeZone?: string;
}

export function EmployerDecisionCard({
  decision,
  showKindChip = false,
  advanceVerdict,
  disabled = false,
  addresseeNote,
  personPanelHref,
  personPanelHand = false,
  onDecided,
  timeZone,
}: EmployerDecisionCardProps) {
  const { t } = useTranslation("staffDecisions");
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const openJobReference = useJobReferenceOpener();
  // The optimistic hide belongs to the ENTRY it hid, not to the seat. While
  // the card fades out of a list the fold hands back the SAME decision object
  // (`useVanishingEntries`), so the hide stands; a read that carries the pair
  // AGAIN — an undo landing inside the 300ms fade (R5) — hands a new object,
  // and the card standing again shows it. Keying the hide on the seat instead
  // would outlive the entry the fold never unmounted, and the undone card
  // would never come back. For the length of the send the hide holds whatever
  // a read hands in — a page re-read landing mid-send brings a fresh object
  // under the key — and follows the row, so the fade that comes after the
  // answer still finds the entry it hid.
  const [hiddenFor, setHiddenFor] = useState<EmployerDecision | null>(null);
  const { decide, sending } = useEmployerDecideSend({
    onOptimistic: () => setHiddenFor(decision),
    onRefused: () => {
      setHiddenFor(null);
      return undefined;
    },
    onSendFailed: () => setHiddenFor(null),
    onOk: onDecided === undefined ? undefined : () => onDecided(decision),
  });

  const hasReadLandedMidSend = sending && hiddenFor !== null && hiddenFor !== decision;
  if (hasReadLandedMidSend) setHiddenFor(decision);
  if (hiddenFor !== null && (sending || hiddenFor === decision)) return null;

  const kindLabel = employerDecisionKindLabels(t)[decision.kind];
  const personHref = personHrefOf(decision, personPanelHref);
  // The matched card names the person according to consent: the name
  // under a full grant, else the band's anonymous label with the candidate handle.
  const candidateName =
    decision.kind === "matched" && !decision.identified && decision.subject.candidateName !== null
      ? t("jobs:room.matches.anonymousName", { handle: decision.subject.candidateName })
      : decision.subject.candidateName;
  // The present verdict's material feeds the headline and the
  // progressive disclosure below; an absent verdict or a verdict-free kind gets neither.
  const presentVerdict =
    advanceVerdict !== undefined && advanceVerdict.absent === undefined
      ? advanceVerdict
      : undefined;

  return (
    <article
      className="rounded-card border border-border-soft bg-surface p-4 shadow-card"
      data-testid={`decision-card-${decision.kind}-${decision.ref}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        {showKindChip ? (
          <Chip tier={1} data-testid="decision-kind-chip">
            {kindLabel}
          </Chip>
        ) : null}
        {candidateName !== null ? (
          personHref !== null && decision.kind !== "evaluate" ? (
            <PersonRefChip
              name={candidateName}
              avatarUrl={null}
              onClick={() => {
                // On a list, the page's panel may take the door and draw it
                // at once; inside the panel the door is a hand already.
                if (!personPanelHand && panelDoorTaken(personHref)) return;
                navigate(personHref, doorMoveOptions(personHref, pathname, personPanelHand));
              }}
            />
          ) : (
            // No single person behind the name (a bundled evaluate), or a
            // blind surface's subject (evaluate: the door is the evaluation
            // page's panel, never the candidate room) — inert text, and it
            // looks inert: nothing to open here.
            <span
              className="wrap-anywhere font-semibold text-body text-fg"
              data-testid="decision-candidate-name"
            >
              {candidateName}
            </span>
          )
        ) : null}
        {/* The profile headline after the name — silent degrade
            (no node) while the projection carries none. */}
        {presentVerdict !== undefined && presentVerdict.profile.label !== null ? (
          <span className="text-fg-muted text-meta" data-testid="decision-headline">
            {presentVerdict.profile.label}
          </span>
        ) : null}
        {decision.subject.jobTitle !== null ? (
          decision.jobId !== null && openJobReference !== null ? (
            <JobRefChip
              title={decision.subject.jobTitle}
              onClick={() => openJobReference(decision.jobId as string)}
            />
          ) : (
            <span
              className="wrap-anywhere text-fg-muted text-meta"
              data-testid="decision-job-title"
            >
              {decision.subject.jobTitle}
            </span>
          )
        ) : null}
        {decision.kind === "matched" ? <MatchedOriginChip decision={decision} /> : null}
        {addresseeNote !== undefined ? (
          <Chip tier="quiet" wrap className="wrap-anywhere" data-testid="decision-addressee-note">
            {addresseeNote}
          </Chip>
        ) : null}
        <DecisionOpenDoor
          decision={decision}
          personHref={personHref}
          panelHand={personPanelHand}
          disabled={disabled}
          onDecided={onDecided === undefined ? undefined : () => onDecided(decision)}
        />
      </div>
      {/* The wait in plain words, on the shared completed-day derivation;
          never an absolute instant. */}
      <p className="m-0 mt-1 text-fg-muted text-sub" data-testid="decision-waiting-line">
        {waitingLine(t, decision.waitingSince)}
      </p>
      <EmployerDecisionCardBody
        decision={decision}
        advanceVerdict={advanceVerdict}
        decide={decide}
        disabled={disabled}
        timeZone={timeZone}
      />
      <EmployerDecisionActions
        decision={decision}
        decide={decide}
        disabled={disabled}
        onSettled={() => setHiddenFor(decision)}
        timeZone={timeZone}
      />
      {/* The progressive disclosure sits AFTER the decision actions in DOM
          order — opening it can never move a decision button. */}
      {presentVerdict !== undefined ? <DecisionEvidence verdict={presentVerdict} /> : null}
    </article>
  );
}

/**
 * The link at the right of the heading, fixed per kind — the
 * mock's `OPEN_BTNS`: schedule → the calendar, reply → the chat (the thread
 * page), advance → the person's full information (the candidate
 * panel), evaluate → the evaluation page's blind candidate details panel
 * (`?open=<personId>`) when the request has ONE candidate and
 * the reader is in turn; a bundled evaluate still carries no door. An
 * outline face, never the decision color: opening is not deciding.
 */
function DecisionOpenDoor({
  decision,
  personHref,
  panelHand,
  disabled,
  onDecided,
}: {
  decision: EmployerDecision;
  personHref: string | null;
  /** The person door steps the hosting panel over (`personPanelHand`). */
  panelHand: boolean;
  /**
   * The card's out-of-turn state, carried to the stacked host: opening stays
   * free, deciding inside it does not. Evaluate's door is the exception — its
   * page is closed to an out-of-turn reader, so the door is not rendered.
   */
  disabled: boolean;
  /** The card's completion echo, handed to the stacked chat so its send counts as this card's. */
  onDecided?: () => void;
}) {
  const { t } = useTranslation("staffDecisions");
  const { pathname } = useLocation();
  const openCalendar = useDecisionCalendar();
  const openChat = useDecisionChat();
  if (decision.kind === "reply" && openChat !== null) {
    // The stacked chat where a host supplies it; elsewhere the
    // thread page itself. Same door rule as the calendar below: the door
    // never disables — looking is free; the host hides the form inside.
    return (
      <Button
        size="sm"
        className="ml-auto"
        data-testid="decision-open"
        onClick={() => openChat(decision, { disabled, onDecided })}
      >
        {t("action.open.reply")}
      </Button>
    );
  }
  if (decision.kind === "schedule" && decision.cancelled != null) {
    // The no-schedule shape (D-139) has no slot to anchor the calendar on;
    // its door is the person's full information, the advance card's door.
    return personHref === null ? null : (
      <ButtonLink
        to={personHref}
        size="sm"
        {...doorMoveOptions(personHref, pathname, panelHand)}
        className="ml-auto"
        data-testid="decision-open"
      >
        {t("action.open.advance")}
      </ButtonLink>
    );
  }
  if (decision.kind === "schedule" && openCalendar !== null) {
    // The stacked 3-day calendar (R5) where a host supplies it; elsewhere
    // the calendar page itself. The door itself never disables — looking is
    // free; the host disables the deciding verbs inside.
    return (
      <Button
        size="sm"
        className="ml-auto"
        data-testid="decision-open"
        onClick={() => openCalendar(decision, { disabled })}
      >
        {t("action.open.schedule")}
      </Button>
    );
  }
  // Enumerate each t() call — the i18n extractor cannot discover dynamic keys.
  let door: { to: string; label: string } | null = null;
  switch (decision.kind) {
    case "schedule":
      door = { to: "/org/calendar", label: t("action.open.schedule") };
      break;
    case "reply":
      door = { to: `/messages/${decision.ref}`, label: t("action.open.reply") };
      break;
    case "advance":
      door = personHref === null ? null : { to: personHref, label: t("action.open.advance") };
      break;
    case "matched":
      // The matched candidate's door is the person's full information (the
      // candidate panel on the home and Decisions hosts, the detail page
      // elsewhere) — the same door the advance card opens.
      door = personHref === null ? null : { to: personHref, label: t("action.open.matched") };
      break;
    case "evaluate":
      // Unlike the other kinds' doors, this one opens a page an out-of-turn
      // reader cannot read, so it is not rendered for them.
      door =
        decision.subject.personId === null || disabled
          ? null
          : {
              to: `/evaluation-requests/${decision.ref}?${EVALUATION_DETAIL_PARAM}=${decision.subject.personId}`,
              label: t("action.open.evaluate"),
            };
      break;
  }
  if (door === null) return null;
  return (
    <ButtonLink
      to={door.to}
      size="sm"
      {...doorMoveOptions(door.to, pathname, panelHand && door.to === personHref)}
      className="ml-auto"
      data-testid="decision-open"
    >
      {door.label}
    </ButtonLink>
  );
}

/**
 * The two verdict lines: band B — the four axis
 * verdicts in the candidate room's comparison table order plus the summary — and, when a
 * stored fit report stands, band A — the criteria-fit counts + reading —
 * as a second plain-text sentence beside it. Axis and verdict WORDS come
 * from the shared assessment-labels mapping the room's table renders, so
 * the card and the room can never wear different words for one judgment.
 * Plain `text-fg-muted` — the state lives in the words, never in color
 * (design §13 excludes both semantic and decision colors).
 *
 * An ABSENT verdict renders its reason in one sentence
 * instead of a silent hole: the intent case wears the room's `matchClosed`
 * wording verbatim (the general rule — never a claim about this person's
 * state), the vanished-posting case its own line.
 *
 * The prop is the structural subset the two lines actually read — a full
 * `AdvanceVerdict` fits, and a host with the same material but no card
 * projection (the panel's candidate band over the room's view) fits too.
 */
export type AdvanceVerdictLineMaterial =
  | { absent: AdvanceVerdictAbsence }
  | (Pick<Extract<AdvanceVerdict, { absent?: undefined }>, "assessment" | "reading" | "fit"> & {
      absent?: undefined;
    });

export function AdvanceVerdictLine({ verdict }: { verdict: AdvanceVerdictLineMaterial }) {
  const { t } = useTranslation("staffDecisions");
  if (verdict.absent !== undefined) {
    const absenceSentence =
      verdict.absent === "intent_undisclosed"
        ? t("candidates:room.matchClosed")
        : t("card.verdictAbsentJobGone");
    return (
      <p className="m-0 mt-2 text-fg-faint text-sub" data-testid="decision-verdict-absent">
        {absenceSentence}
      </p>
    );
  }
  const axisLabels = assessmentAxisLabels(t);
  const verdictLabels = assessmentVerdictLabels(t);
  const wordOf = <Axis extends AssessmentAxis>(axis: Axis): string =>
    verdictLabels[ASSESSMENT_VERDICT_KEYS[axis][verdict.assessment[axis]]];
  const parts = ASSESSMENT_AXES.map((axis) =>
    t("card.advanceVerdictPart", { item: axisLabels[axis], verdict: wordOf(axis) }),
  ).join(t("card.advanceVerdictSeparator"));
  // Enumerate each t() call — the i18n extractor cannot discover dynamic keys.
  const reading =
    verdict.reading === "weak"
      ? t("card.advanceReadingWeak")
      : verdict.reading === "even"
        ? t("card.advanceReadingEven")
        : t("card.advanceReadingPositive");
  // The wire now carries the whole criteria view state; the band A
  // line keeps deriving its three display values through the same fold.
  const fit = fitLineOf(verdict.fit);
  const fitReading =
    fit === null
      ? null
      : fit.reading === "weak"
        ? t("card.advanceReadingWeak")
        : fit.reading === "even"
          ? t("card.advanceReadingEven")
          : t("card.advanceReadingPositive");
  return (
    <>
      {fit !== null && fitReading !== null ? (
        <p className="m-0 mt-2 text-fg-muted text-meta" data-testid="decision-fit-line">
          {t("card.fitLine", {
            supports: String(fit.supports),
            unknown: String(fit.unknown),
            reading: fitReading,
          })}
        </p>
      ) : null}
      <p className="m-0 mt-2 text-fg-muted text-meta" data-testid="decision-advance-verdict-line">
        {t("card.advanceVerdictLine", { parts, reading })}
      </p>
    </>
  );
}

function EmployerDecisionCardBody({
  decision,
  advanceVerdict,
  decide,
  disabled,
  timeZone,
}: {
  decision: EmployerDecision;
  advanceVerdict?: AdvanceVerdict;
  decide: EmployerDecideSubmit;
  disabled: boolean;
  timeZone?: string;
}) {
  const { t } = useTranslation("staffDecisions");
  if (decision.kind === "reply") {
    return (
      <>
        {decision.preview !== null ? (
          <p className="m-0 mt-2 text-body text-fg-muted" data-testid="decision-preview">
            {decision.preview}
          </p>
        ) : null}
        {disabled ? (
          <p className="m-0 mt-2 text-fg-faint text-sub" data-testid="decision-reply-not-mine">
            {t("card.notMine")}
          </p>
        ) : (
          <ReplyComposer decision={decision} decide={decide} />
        )}
      </>
    );
  }
  if (decision.kind === "evaluate") {
    return (
      <p className="m-0 mt-2 text-body text-fg-muted" data-testid="decision-evaluate-progress">
        {t("card.evaluateProgress", {
          evaluatedCount: String(decision.evaluatedCount),
          itemCount: String(decision.itemCount),
        })}
      </p>
    );
  }
  if (decision.kind === "matched") return <MatchedBody decision={decision} />;
  if (decision.kind === "schedule" && decision.cancelled != null) {
    return (
      <NoScheduleLines decision={decision} cancelled={decision.cancelled} timeZone={timeZone} />
    );
  }
  if (decision.kind === "advance") {
    if (decision.state === "offered" || decision.state === "accepted") {
      // The conversion-nudge legs: a factual note that the ledger
      // milestone is unrecorded — the tone is completion, not pressure.
      const days = String(waitingDaysOf(decision.waitingSince));
      const conversionNudge =
        decision.state === "offered"
          ? t("card.advanceOfferedBrief", { days })
          : t("card.advanceAcceptedBrief", { days });
      return (
        <p className="m-0 mt-2 text-body text-fg-muted" data-testid="decision-advance-brief">
          {conversionNudge}
        </p>
      );
    }
    if (decision.doneSlot != null) {
      // After an interview, the
      // card carries the ledger-derived collection summary and the door —
      // the intent chip and the interview brief moved to the decision
      // detail page, where the employer makes the decision.
      // Omit the summary when there are no requests. Never show "0/0".
      const progress = decision.evaluationProgress ?? null;
      if (progress === null) return null;
      return (
        <p className="m-0 mt-2 text-body text-fg-muted" data-testid="decision-evaluation-progress">
          {t("card.evaluationProgress", {
            evaluated: String(progress.evaluated),
            total: String(progress.total),
          })}
        </p>
      );
    }
    // Use the same next-state mapping as AdvanceActions. The verdict line is
    // the ONLY evidence the wire carries (verdict words) — absent
    // material renders the card exactly as before, never a fabricated row.
    return (
      <>
        <p className="m-0 mt-2 text-body text-fg-muted" data-testid="decision-advance-brief">
          {t("card.advanceBrief", {
            from: candidacyStateLabel(t, decision.state),
            next: candidacyStateLabel(t, advanceNextState(decision.state)),
          })}
        </p>
        {advanceVerdict !== undefined ? <AdvanceVerdictLine verdict={advanceVerdict} /> : null}
      </>
    );
  }
  return null;
}

/**
 * The no-schedule shape's three lines (D-139), shared by the card and the
 * decision detail's context so the two faces never word one fact two ways:
 * the body sentence, the fact line — which side cancelled which interview
 * and when, in the room's own vocabulary (`thread.sys.slotCancelledBy*`) —
 * and, only when the candidate wrote one, their words about the times that
 * suit them, quoted as material for the next proposal (never a reason, the
 * canon asks none). The staff actor's name is the db's resolution; the
 * candidate's is the subject's, so nothing is spelled outside the label
 * modules (§11).
 */
export function NoScheduleLines({
  decision,
  cancelled,
  timeZone,
}: {
  decision: EmployerScheduleDecision;
  cancelled: NonNullable<EmployerScheduleDecision["cancelled"]>;
  /** The host's effective zone; the device zone when the host has none. */
  timeZone?: string;
}) {
  const { t, i18n } = useTranslation("staffDecisions");
  const deviceTimeZone = useDeviceTimeZone();
  const zone = timeZone ?? deviceTimeZone;
  const name = decision.subject.candidateName ?? "";
  const slot = formatSlotLabel(
    new Date(cancelled.startsAt),
    null,
    zone,
    i18n.language,
    t("profile:editor.period.rangeSeparator"),
  );
  const date = formatZonedShortDate(new Date(cancelled.cancelledAt), zone, i18n.language);
  const fact =
    cancelled.cancelledBy === "candidate"
      ? t("card.noScheduleByCandidate", { slot, name, date })
      : cancelled.actorName !== null
        ? t("card.noScheduleByStaff", { slot, actor: cancelled.actorName, date })
        : t("card.noScheduleNoActor", { slot, date });
  return (
    <>
      <p className="m-0 mt-2 text-body text-fg-muted" data-testid="decision-no-schedule-brief">
        {t("card.noSchedule", { name })}
      </p>
      <p className="m-0 mt-1 text-fg-muted text-sub" data-testid="decision-schedule-cancelled-fact">
        {fact}
      </p>
      {cancelled.candidateAvailabilityNote !== null ? (
        <p
          className="m-0 mt-1 text-fg-muted text-sub"
          data-testid="decision-schedule-availability-note"
        >
          {t("card.noScheduleNote", { name, note: cancelled.candidateAvailabilityNote })}
        </p>
      ) : null}
    </>
  );
}

/**
 * The reply card's inline form: the candidate's latest message
 * above, then a reply label row with Rewrite at its right, a three-row
 * textarea that starts empty, and Send — the one deciding verb, in the decision color. The
 * send posts through the SAME `/org/decisions` channel every card decides on
 * (`kind=reply`), and Rewrite through this route's `rewrite-field` arm with
 * the `message.reply` field context. Success hides the card optimistically
 * and toasts only the title: a sent message is not a decision record, and there
 * is no undo for it. Exported for the chat SlideOver, which
 * renders the SAME form under the thread's latest messages; `idPrefix`
 * keeps the two textareas' ids apart when both are mounted.
 */
export function ReplyComposer({
  decision,
  decide,
  idPrefix = "decision-reply-body",
}: {
  decision: EmployerDecision & { kind: "reply" };
  decide: EmployerDecideSubmit;
  idPrefix?: string;
}) {
  const { t } = useTranslation("staffDecisions");
  // The card hides while the send is in flight: a cut-off send brings it back
  // with the body as it was (D-248).
  // Keyed by the thread's latest message (the chat panel's key): a later reply
  // card for the same thread is a new card, never the held draft's.
  const draft = useHeldDraft(
    `decision-reply:${decision.ref}:${new Date(decision.latestMessageAt).toISOString()}`,
  );
  const { value: body, setValue: setBody } = draft;
  const rewrite = useRewriteField({
    field: "message.reply",
    value: body,
    onReplace: setBody,
    action: STAFF_DECISIONS_HREF,
  });
  const fieldId = `${idPrefix}-${decision.ref}`;
  return (
    <div className="mt-3 flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={fieldId} className="font-semibold text-fg text-meta">
          {t("reply.label")}
        </label>
        <RewriteButton control={rewrite} testId="rewrite-button" />
      </div>
      <Textarea
        id={fieldId}
        name="body"
        rows={3}
        value={body}
        maxLength={MESSAGE_BODY_MAX_LENGTH}
        onChange={(event) => setBody(event.target.value)}
        data-testid="decision-reply-body"
        data-rewrite-field="message.reply"
      />
      <div className={NEUTRAL_ACTION_ROW.replace("mt-3", "mt-1")}>
        <Button
          size="sm"
          variant="solid"
          intent="human-decision"
          disabled={body.trim() === ""}
          data-testid="decision-reply-send"
          onClick={() => {
            draft.hold();
            decide(
              { kind: "reply", threadId: decision.ref, body },
              {
                decidedLabel: t("decided.reply"),
                entersLog: EMPLOYER_ANSWER_ENTERS_LOG.reply,
                onSent: draft.release,
              },
            );
          }}
        >
          {t("action.send")}
        </Button>
      </div>
    </div>
  );
}

/**
 * The candidate's intent half of the result pair: a wish to continue with
 * its recorded time, or no response. Neutral tone with text — the intent is
 * information, not a decision marker (the §9 decision color stays out); a
 * negative intent never reaches this surface (the terminal transition owns
 * that display).
 */
export function CandidateIntentChip({
  doneSlot,
}: {
  doneSlot: { candidateVerdict: "continue" | "withdraw" | null; candidateVerdictAt: Date | null };
}) {
  const { t, i18n } = useTranslation("staffDecisions");
  const deviceTimeZone = useDeviceTimeZone();
  if (doneSlot.candidateVerdict === "continue" && doneSlot.candidateVerdictAt !== null) {
    return (
      <Chip tier={2} wrap data-testid="candidate-intent-chip">
        {t("card.candidateIntentContinue", {
          date: formatZonedShortDate(doneSlot.candidateVerdictAt, deviceTimeZone, i18n.language),
        })}
      </Chip>
    );
  }
  return (
    <Chip tier="quiet" wrap data-testid="candidate-intent-chip">
      {t("card.candidateIntentPending")}
    </Chip>
  );
}

/**
 * Card copy, AdvanceActions, and the list-detail panel's header sentence
 * share this derivation.
 */
export function advanceNextState(
  state: (EmployerDecision & { kind: "advance" })["state"],
): "screening_passed" | "offered" {
  return state === "applied" ? "screening_passed" : "offered";
}

/**
 * Kind-specific actions shared by cards and detail pages — deciding verbs
 * only: the faces are `Button`'s solid (the deciding primary,
 * the decision color through `intent="human-decision"`) and outline; the one link face,
 * evaluate's door to its workspace, wears `ButtonLink`. Out-of-turn views
 * pass `disabled`, and evaluate's door then renders as a disabled `Button`.
 */
export function EmployerDecisionActions({
  decision,
  decide,
  disabled = false,
  onSettled,
  timeZone,
}: {
  decision: EmployerDecision;
  decide: EmployerDecideSubmit;
  disabled?: boolean;
  /** The matched card's proposal landed (R4): the host hides the card the way a decide would. */
  onSettled?: () => void;
  /** The host's effective zone for the schedule card's slot labels; the device zone when the host has none. */
  timeZone?: string;
}) {
  const { t } = useTranslation("staffDecisions");

  switch (decision.kind) {
    case "advance":
      return <AdvanceActions decision={decision} decide={decide} disabled={disabled} />;
    case "schedule":
      return (
        <ScheduleActions
          decision={decision}
          decide={decide}
          disabled={disabled}
          timeZone={timeZone}
        />
      );
    case "reply":
      // Open chat from the heading. Keep thread actions in the thread.
      return null;
    case "evaluate":
      // Out of turn the verb keeps its place and words but goes nowhere: the
      // workspace answers only the evaluator, the requester and an admin.
      return (
        <div className={NEUTRAL_ACTION_ROW}>
          {disabled ? (
            <Button variant="solid" size="sm" disabled data-testid="decision-evaluate-open">
              {t("action.writeEvaluation")}
            </Button>
          ) : (
            <ButtonLink
              to={`/evaluation-requests/${decision.ref}`}
              variant="solid"
              size="sm"
              data-testid="decision-evaluate-open"
            >
              {t("action.writeEvaluation")}
            </ButtonLink>
          )}
        </div>
      );
    case "matched":
      return (
        <MatchedActions
          decision={decision}
          decide={decide}
          disabled={disabled}
          {...(onSettled !== undefined && { onSettled })}
        />
      );
  }
}

/**
 * Selection actions, by where the candidacy stands. Before an offer, the card
 * advances it in one press or declines it in two steps. Two cards offer only
 * the link to the decision detail: an `applied` candidacy whose job has
 * document-screening aspects, and a candidacy with a done interview slot.
 * For a stalled offer, record acceptance in one press or decline in two steps.
 * For a stalled `accepted` candidacy, register a hire with its start date
 * (default today). This ends the process, so confirm in two steps through
 * the same `registerHireForEmployer` path as HireSection. Forward moves, the
 * acceptance record and the hire have no real inverse, so no undo is offered.
 */
function AdvanceActions({
  decision,
  decide,
  disabled,
}: {
  decision: EmployerDecision & { kind: "advance" };
  decide: EmployerDecideSubmit;
  disabled: boolean;
}) {
  const { t } = useTranslation("staffDecisions");
  const doneSlot = decision.doneSlot ?? null;

  const declineControls = (fields: EmployerDecideFields) => (
    <DeclineControls fields={fields} decide={decide} disabled={disabled} />
  );

  if (decision.state === "offered") {
    return (
      <div className={NEUTRAL_ACTION_ROW}>
        <Button
          size="sm"
          variant="solid"
          intent="human-decision"
          disabled={disabled}
          data-testid="decision-advance-record-decision"
          onClick={() =>
            decide(
              { kind: "advance", candidacyId: decision.ref, to: "accepted" },
              {
                decidedLabel: t("decided.advance", { state: candidacyStateLabel(t, "accepted") }),
                entersLog: EMPLOYER_ANSWER_ENTERS_LOG.advance,
              },
            )
          }
        >
          {t("action.recordDecision")}
        </Button>
        {declineControls({ kind: "advance", candidacyId: decision.ref, to: "declined" })}
      </div>
    );
  }

  if (decision.state === "accepted") {
    return <HireRecordActions decision={decision} decide={decide} disabled={disabled} />;
  }

  if (doneSlot !== null) {
    // The post-interview leg carries NO inline verbs: the
    // decision reads the attendees' evaluations first, and those render
    // only on the decision detail — so the card is the door.
    return (
      <div className={NEUTRAL_ACTION_ROW}>
        <ButtonLink
          to={staffDecisionDetailHref("advance", decision.ref)}
          variant="solid"
          size="sm"
          data-testid="decision-advance-see-evaluations"
        >
          {t("action.seeEvaluationsAndDecide")}
        </ButtonLink>
      </div>
    );
  }

  // The doc-aspect steer: a job whose document screening
  // defines aspects cannot be decided from the card — the aspects can only
  // be answered where they render — so the inline verb pair yields to a
  // note + the door to the decision detail. `?? 0` keeps older wire green.
  const docAspectCount = decision.docAspectCount ?? 0;
  if (decision.state === "applied" && docAspectCount > 0) {
    return (
      <div className="mt-3 space-y-2">
        <p className="text-fg-muted text-meta" data-testid="decision-advance-doc-note">
          {t("card.docAspectsNote", { total: docAspectCount })}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <ButtonLink
            to={staffDecisionDetailHref("advance", decision.ref)}
            variant="solid"
            size="sm"
            data-testid="decision-advance-open-detail"
          >
            {t("card.answerAndDecide")}
          </ButtonLink>
        </div>
      </div>
    );
  }

  const nextState = advanceNextState(decision.state);
  const nextLabel = candidacyStateLabel(t, nextState);
  return (
    <div className={NEUTRAL_ACTION_ROW}>
      <Button
        size="sm"
        variant="solid"
        intent="human-decision"
        disabled={disabled}
        data-testid="decision-advance-pass"
        onClick={() =>
          decide(
            { kind: "advance", candidacyId: decision.ref, to: nextState },
            {
              decidedLabel: t("decided.advance", { state: nextLabel }),
              entersLog: EMPLOYER_ANSWER_ENTERS_LOG.advance,
            },
          )
        }
      >
        {t("action.advanceTo", { state: nextLabel })}
      </Button>
      {declineControls({ kind: "advance", candidacyId: decision.ref, to: "declined" })}
    </div>
  );
}

/**
 * The two-step decline with its reason acceptance, on the
 * ConfirmPopover face: the second stage carries the kind-required reason
 * fields, so BOTH decline paths — the direct candidacy transition and the
 * post-interview declined verdict — register a reasoned suppression
 * (ADR-0137) from every surface the card is mounted on (queue/panel/home/
 * room). The portal face never moves the card's layout, and confirming
 * closes the face BEFORE submitting — the optimistic hide removes the
 * trigger, and a floating face must not outlive it. The confirm stays
 * disabled until the kind-specific requirements are met; the `/org/decisions`
 * boundary re-refuses incompleteness with typed 400s as the authoritative
 * wall. Release is a compensating verb on the candidate room's rail — no
 * undo toast here (decline is compensating + prevention in the
 * docs/decisions/0138 policy table).
 */
export function DeclineControls({
  fields,
  decide,
  disabled,
  prepare,
  triggerLabel,
  testId = "decision-advance-decline",
}: {
  fields: EmployerDecideFields;
  decide: EmployerDecideSubmit;
  disabled: boolean;
  /**
   * Extra fields collected at confirm time (the judgment card's aspect
   * answers and notes). `null` blocks the submit — the caller has
   * flagged its own inline errors — and closes the face so they are visible.
   */
  prepare?: () => EmployerDecideFields | null;
  /** The trigger's word; the advance card's Decline unless the caller says otherwise. */
  triggerLabel?: string;
  /** The trigger's test id; the confirm inside carries `${testId}-confirm`. */
  testId?: string;
}) {
  const { t } = useTranslation("staffDecisions");
  const [reason, setReason] = useState<DeclineReasonValue>(EMPTY_DECLINE_REASON);
  const [open, setOpen] = useState(false);
  const incomplete = !declineReasonComplete(reason);
  return (
    <ConfirmPopover
      variant="danger"
      open={open}
      onOpenChange={setOpen}
      label={triggerLabel ?? t("action.decline")}
      cancelLabel={t("action.declineCancel")}
      trigger={
        <Button size="sm" disabled={disabled} data-testid={testId}>
          {triggerLabel ?? t("action.decline")}
        </Button>
      }
    >
      <DeclineReasonFields value={reason} onChange={setReason} disabled={disabled} />
      <Button
        size="sm"
        variant="danger"
        disabled={disabled || incomplete}
        data-testid={`${testId}-confirm`}
        onClick={() => {
          const extra = prepare?.();
          setOpen(false);
          if (extra === null) return;
          decide(
            {
              ...fields,
              ...extra,
              declineKind: reason.kind,
              ...(reason.note.trim() !== "" && { declineNote: reason.note.trim() }),
              ...(reason.kind === "timing_not_now" && { declineResumeAt: reason.resumeAt }),
            },
            { decidedLabel: t("decided.decline"), entersLog: EMPLOYER_ANSWER_ENTERS_LOG.decline },
          );
        }}
      >
        {t("action.declineConfirm")}
      </Button>
    </ConfirmPopover>
  );
}

/**
 * The stalled-`accepted` seat's conversion record: hire and its start
 * date, the HireSection grammar carried into the queue card — date default
 * today, two-step confirmation because conversion is terminal, no undo. The
 * exceptional paths (candidate declined after acceptance, …) stay in the
 * candidacy room; the detail link is the door.
 */
function HireRecordActions({
  decision,
  decide,
  disabled,
}: {
  decision: EmployerDecision & { kind: "advance" };
  decide: EmployerDecideSubmit;
  disabled: boolean;
}) {
  const { t } = useTranslation("staffDecisions");
  // The device-local calendar date, the same derivation as the room's HireSection.
  const [startDate, setStartDate] = useState(todayDateInputValue);
  return (
    <div className="mt-3 space-y-2">
      <Field label={t("pipeline:candidacy.startDateLabel")}>
        <Input
          type="date"
          value={startDate}
          required
          disabled={disabled}
          data-testid="decision-advance-hire-date"
          onChange={(event) => setStartDate(event.target.value)}
        />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Confirm
          cancelLabel={t("action.declineCancel")}
          trigger={
            <Button
              size="sm"
              variant="solid"
              intent="human-decision"
              disabled={disabled}
              data-testid="decision-advance-hire-open"
            >
              {t("action.recordHire")}
            </Button>
          }
        >
          <Button
            size="sm"
            variant="solid"
            intent="human-decision"
            disabled={disabled}
            data-testid="decision-advance-hire-confirm"
            onClick={() =>
              decide(
                {
                  kind: "advance",
                  hireOp: "register",
                  candidacyId: decision.ref,
                  startDate,
                },
                { decidedLabel: t("decided.hire"), entersLog: EMPLOYER_ANSWER_ENTERS_LOG.hire },
              )
            }
          >
            {t("action.recordHireConfirm")}
          </Button>
        </Confirm>
        {decision.jobId !== null && (
          <ButtonLink size="sm" to={`/jobs/${decision.jobId}/pipeline/${decision.ref}#hire`}>
            {t("pipeline:candidacy.repeatHire")}
          </ButtonLink>
        )}
      </div>
    </div>
  );
}

/**
 * Schedule actions confirm one candidate-agreed slot or reschedule. Confirmation
 * is neutral and `confirmInterviewSlot` enforces one active slot. Rescheduling
 * cancels every proposed slot and records the actor in one transaction, then
 * notifies the candidate. Confirmation can undo through real cancellation;
 * rescheduling cannot, and the pipeline is the path to propose again
 * (ADR-0108 appendix).
 *
 * The no-schedule shape (D-139) offers the two moves the company has after
 * a cancelled interview: suggest dates — a link on the brand solid face, never
 * the decision color, since it is a transition to the pipeline room's
 * proposal form (the evaluate door's precedent), which shows the overlap
 * first (`#propose-slot`) — and decline, the same reasoned two-step decline the
 * advance card wears, posted as the schedule kind's own `decline` op so the
 * wire says what it is. Neither has an undo: a proposal is compensated by
 * cancelling the slot, a decline is terminal (docs/decisions/0138).
 */
function ScheduleActions({
  decision,
  decide,
  disabled,
  timeZone,
}: {
  decision: EmployerScheduleDecision;
  decide: EmployerDecideSubmit;
  disabled: boolean;
  timeZone?: string;
}) {
  const { t, i18n } = useTranslation("staffDecisions");
  const deviceTimeZone = useDeviceTimeZone();
  // The slots' zone — the host's saved-or-device zone, the same line the
  // candidacy room and the thread read their slots in.
  const zone = timeZone ?? deviceTimeZone;
  // Named once per card, right above the slots it applies to — the value
  // the labels were formatted with, never a second derivation.
  const zoneNote = (
    <p className="m-0 mt-2 text-fg-muted text-sub" data-testid="time-zone-note">
      {t("common:ui.timeZoneNote", { zone })}
    </p>
  );
  if (decision.cancelled != null) {
    return (
      <>
        {zoneNote}
        <div className={NEUTRAL_ACTION_ROW}>
          {decision.jobId !== null ? (
            <ButtonLink
              to={`/jobs/${decision.jobId}/pipeline/${decision.ref}#propose-slot`}
              variant="solid"
              size="sm"
              data-testid="decision-schedule-propose"
            >
              {t("action.proposeSlots")}
            </ButtonLink>
          ) : null}
          <DeclineControls
            fields={{ kind: "schedule", scheduleOp: "decline", candidacyId: decision.ref }}
            decide={decide}
            disabled={disabled}
            triggerLabel={t("action.pass")}
            testId="decision-schedule-pass"
          />
        </div>
      </>
    );
  }
  const slotLabel = (slot: EmployerScheduleDecision["slots"][number]) =>
    formatSlotLabel(
      new Date(slot.startsAt),
      slot.endsAt === null ? null : new Date(slot.endsAt),
      zone,
      i18n.language,
      t("profile:editor.period.rangeSeparator"),
    );
  return (
    <>
      {zoneNote}
      <div className={NEUTRAL_ACTION_ROW}>
        {decision.slots.map((slot) => (
          <Button
            key={slot.slotId}
            size="sm"
            variant="solid"
            intent="human-decision"
            disabled={disabled}
            className="wrap-anywhere"
            data-testid={`decision-schedule-confirm-${slot.slotId}`}
            onClick={() =>
              decide(
                { kind: "schedule", scheduleOp: "confirm", slotId: slot.slotId },
                {
                  decidedLabel: t("decided.scheduleConfirm", { slot: slotLabel(slot) }),
                  undoFields: { kind: "schedule", scheduleOp: "cancel", slotId: slot.slotId },
                  entersLog: EMPLOYER_ANSWER_ENTERS_LOG.scheduleConfirm,
                },
              )
            }
          >
            {t("action.confirmSlot", { slot: slotLabel(slot) })}
          </Button>
        ))}
        <Button
          size="sm"
          disabled={disabled}
          data-testid="decision-schedule-repropose"
          onClick={() =>
            decide(
              { kind: "schedule", scheduleOp: "repropose", candidacyId: decision.ref },
              {
                decidedLabel: t("decided.scheduleRepropose"),
                decidedNote: t("decided.scheduleReproposeNote"),
                entersLog: EMPLOYER_ANSWER_ENTERS_LOG.scheduleRepropose,
              },
            )
          }
        >
          {t("action.reproposeSlot")}
        </Button>
      </div>
    </>
  );
}
