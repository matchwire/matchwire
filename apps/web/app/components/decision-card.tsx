import { InterestPreview } from "./interest-preview";
import type { InterestPreview as Preview } from "../interest-preview.server";
import type {
  AvailabilitySlotOutput,
  CandidateAgreementDecision,
  CandidateContinueDecision,
  CandidateDecision,
  CandidateFactDecision,
  CandidateMatchDecision,
  CandidateMaterialDecision,
  CandidateProposalDecision,
  CandidateSlotDecision,
  DisclosurePolicy,
  DisclosureSubject,
  JobFacts,
  MaterialRequestKind,
} from "@matchwire/schema";
import {
  INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH,
  DEFAULT_INTERVIEW_LEAD_TIME,
  DISCLOSURE_POLICY_DEFAULTS,
  type InterviewLeadTime,
  interviewSlotWithinAvailability,
  isMaterialRequestSubjectKind,
  leadTimeBoundary,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useFetcher, useLocation } from "react-router";
import type {
  CandidateDecisionRefusalReason,
  ContactAnswerMaterial,
  MaterialAnswerMaterial,
} from "../decisions.server";
import type { AnswerFileRefusal } from "../import-tray.server";
import { CANDIDATE_DECISIONS_HREF, candidateDecisionDetailHref } from "../lib/candidate-home";
import { appendImportFiles } from "../lib/import-documents";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { formatSlotLabel, formatZonedShortDate } from "../lib/zoned-time";
import { inFlightPollReadSerial, replaceStalePollRead } from "../lib/vanishing";
import { comparisonItemLabels, decisionChipLabel } from "./candidate-journey-labels";
import { decideRefusalText } from "./decision-refusal-text";
import { materialUploadRefusalText } from "./material-upload-refusal-text";
import {
  inlineAppendTarget,
  SourceLine,
  SuggestionActions,
  type SuggestionOutcome,
  type SuggestionSourceNames,
  suggestionReason,
  suggestionTitle,
} from "./candidate-suggestions";
import { CANDIDATE_ANSWER_ENTERS_LOG } from "./decision-toast-copy";
import { Input } from "./ui/input";
import { type DecisionUndoFields, requestDecisionUndo } from "./decision-undo";
import { employmentTypeLabel, remoteWorkOptions, salaryLabel } from "./job-labels";
import { jobLocationsLabel } from "./location-labels";
import { MaterialSourcePicker } from "./material-source-picker";
import { searchWithSettings } from "./settings-params";
import { MatchFitChips } from "./match-fit-chips";
import { MatchNoteBox } from "./match-note-box";
import { StateChip } from "./ui/state-chip";
import { Button } from "./ui/button";
import { Confirm } from "./ui/confirm";
import { Chip } from "./ui/chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "./ui/cn";
import { StarMark } from "./ui/star-mark";
import { useAnswerInPlace } from "./ui/answer-in-place-focus";
import { watchAnswerPressed } from "./ui/answer-leave-focus";
import { toast, UNDO_TOAST_MS } from "./ui/toast";
import { isTransportFailed, sendFailedText } from "../lib/transport-failure";
import { useSendFailedInPlace } from "../lib/use-send-failed";
import { useHeldDraft } from "../lib/held-draft";

/**
 * Candidate decision card shared by Home and the flat `/decisions` surface.
 * Home omits the kind chip. Every decision posts through the `/decisions` action.
 *
 * Submission hides the card optimistically and emits a non-blocking toast;
 * fetcher revalidation advances the queue without a progress bar. Refusal
 * restores the card and shows an error. Slot and match answers are undoable. Undo
 * submits the opposite real verb, recording compensation rather than inventing
 * a return-to-pending state (ADR-0108 appendix).
 */

/**
 * Stable `/decisions` action result, including boundary-validation failure.
 * A proposal row answered interested acks with the pair's chat (`threadId`) — the door the
 * card keeps when that answer settles the item.
 */
export type DecideActionData =
  | { ok: true; threadId?: string; mutual?: true; final?: true }
  | {
      refused: CandidateDecisionRefusalReason | "invalid_submission";
      /** With `material_upload_failed`: why the file was turned away. An older server states none. */
      uploadRefusal?: AnswerFileRefusal;
    };

/** The ok branch of {@link DecideActionData} — what `onOk` receives. */
type DecideAck = Extract<DecideActionData, { ok: true }>;

/**
 * Decision form fields; sender adds `_action=decide`. A `File` value makes the
 * post multipart and rides as the submission's one file, whatever its key.
 */
type DecideFields = Record<string, string | readonly string[] | File>;

function toFormData(fields: DecideFields): FormData {
  const form = new FormData();
  form.set("_action", "decide");
  const files: File[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") form.set(key, value);
    else if (value instanceof File) files.push(value);
    else for (const entry of value) form.append(key, entry);
  }
  // The file's name travels in a text field, never in its part's header: the
  // router reads the body back in the browser and a backslash does not
  // survive that reading.
  if (files.length > 0) appendImportFiles(form, files);
  return form;
}

function hasFileField(fields: DecideFields): boolean {
  return Object.values(fields).some((value) => value instanceof File);
}

interface PendingDecision {
  decidedLabel: string;
  /** Runs once the server's verdict says the send went (a held draft lets go). */
  onSent?: () => void;
  /**
   * Include the history note in the toast only for answers that appear in the
   * candidate's history (`CANDIDATE_ANSWER_ENTERS_LOG`).
   */
  entersLog: boolean;
  /** The toast's title when the ack says the answer completed mutual interest (`mutual`). */
  mutualLabel?: string;
  /**
   * Undo re-posts through the resident sender — plain fields only, never a
   * file. Dropped when the ack says the answer is `final` (mutual interest, a
   * pass on a proposal — D-059).
   */
  undoFields?: DecisionUndoFields;
}

export type DecideSubmit = (fields: DecideFields, pending: PendingDecision) => void;

interface DecideHandlers {
  onOptimistic?: () => void;
  onOk?: (ack: DecideAck) => void;
  onRefused?: () => void;
}

/**
 * Shared decision submission. Cards hide optimistically; detail pages return
 * to the list on success. Centralizes `/decisions` posting, success toasts,
 * undo actions where supported, and refusal errors.
 */
export function useDecideSubmission(handlers: DecideHandlers): DecideSubmit {
  return useDecideSend(handlers).decide;
}

/**
 * The submission with its window: `sending` is true from the press until the
 * fetcher is back to idle carrying THIS answer — the answer returned and the
 * re-read that follows it landed. Both ends hang on the pressing hand and the
 * data the fetcher returns, never on a render of the in-flight state: the
 * router updates inside a transition and may drop the `submitting` render,
 * while idle is the terminal state and always arrives (the employer twin:
 * `useEmployerDecideSend`).
 */
function useDecideSend(handlers: DecideHandlers): { decide: DecideSubmit; sending: boolean } {
  const { t } = useTranslation("decisions");
  const fetcher = useFetcher<DecideActionData>();
  // `before` is what the fetcher showed at the press — the previous send's
  // answer, which the fetcher keeps showing until this one returns.
  const pendingRef = useRef<{
    pending: PendingDecision;
    before: DecideActionData | undefined;
  } | null>(null);
  const [sent, setSent] = useState<{ before: DecideActionData | undefined } | null>(null);
  // The poll read in flight when the answer showed: it started before this
  // write, and if it is still out when the send settles it would land the
  // list as it was before the answer (`replaceStalePollRead`).
  const staleReadRef = useRef<number | null>(null);
  const { onOk, onRefused, onOptimistic } = handlers;
  // The cut-off send is this hook's toast, so the page's Banner leaves it out.
  useSendFailedInPlace(fetcher.data);

  useEffect(() => {
    // Consume the answer as soon as it shows (during loading): waiting for
    // idle lets revalidation unmount the card before the toast. The press
    // itself renders before the router moves, with the previous answer still
    // showing — that one is not this send's.
    const held = pendingRef.current;
    if (held === null || fetcher.data === undefined || fetcher.data === held.before) return;
    const pending = held.pending;
    pendingRef.current = null;
    // A send cut off before the verdict restores the optimistic face like a
    // refusal and says so in this hook's own error toast (D-248).
    if (isTransportFailed(fetcher.data)) {
      onRefused?.();
      toast({ title: sendFailedText(t, fetcher.data), variant: "error" });
      return;
    }
    if ("refused" in fetcher.data) {
      // A refusal restores optimistic UI and reports the typed, zero-write failure.
      onRefused?.();
      // A refused file says why on the toast's second line: the card that
      // sent it may have been redrawn by now, and the shelf holds no row.
      const reason =
        fetcher.data.refused === "material_upload_failed"
          ? materialUploadRefusalText(t, fetcher.data.uploadRefusal)
          : undefined;
      toast({
        title: decideRefusalText(t, fetcher.data.refused),
        ...(reason !== undefined && { description: reason }),
        variant: "error",
      });
      return;
    }
    staleReadRef.current = inFlightPollReadSerial();
    const ack = fetcher.data;
    const undoFields = ack.final === true ? undefined : pending.undoFields;
    toast({
      title:
        ack.mutual === true ? (pending.mutualLabel ?? pending.decidedLabel) : pending.decidedLabel,
      ...(pending.entersLog && { description: t("toast.recordNote") }),
      ...(undoFields !== undefined && {
        durationMs: UNDO_TOAST_MS,
        action: {
          label: t("common:action.undo"),
          // The resident sender delivers — this card is typically unmounted
          // (optimistic hide, revalidation) before undo is pressed.
          onClick: () => requestDecisionUndo({ realm: "candidate", fields: undoFields }),
        },
      }),
    });
    pending.onSent?.();
    onOk?.(fetcher.data);
  }, [fetcher.data, t, onOk, onRefused]);

  const decide: DecideSubmit = (fields, pending) => {
    pendingRef.current = { pending, before: fetcher.data };
    setSent({ before: fetcher.data });
    // Before the card hides: the hand that holds focus is still on the page.
    watchAnswerPressed();
    onOptimistic?.();
    fetcher.submit(toFormData(fields), {
      method: "post",
      action: CANDIDATE_DECISIONS_HREF,
      // A file ride (the material card's upload-and-share) needs the
      // multipart transport; every other decide stays urlencoded.
      ...(hasFileField(fields) && { encType: "multipart/form-data" as const }),
    });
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

/**
 * The fact card's material: the source line's display names and
 * the inline-append inputs the three hands need. `outcome` / `onResolve`
 * let a host keep a settled card on screen past the revalidation that drops
 * the decision; without
 * them the card keeps its settled face for as long as it stays mounted.
 */
export interface FactAnswerMaterial {
  sourceNames?: SuggestionSourceNames;
  hasWorkEntry?: boolean;
  /** An unresolved imported summary draft stands. */
  hasSummaryDraft?: boolean;
  outcome?: SuggestionOutcome | null;
  onResolve?: (suggestion: CandidateFactDecision["suggestion"], outcome: SuggestionOutcome) => void;
  /** Return to the queue after recording that the candidate has nothing to add or wants to answer later. */
  onAnswered?: () => void;
  /** The panel's hand-typed face: the card without its hands (the seat door is the header's). */
  readOnly?: boolean;
}

export interface DecisionCardProps {
  decision: CandidateDecision;
  /** Kind chips appear only on the flat `/decisions` surface. */
  showKindChip?: boolean;
  /** Availability intersection used by slot cards. */
  availabilitySlots: readonly AvailabilitySlotOutput[];
  timeZone: string | null;
  /** Minimum notice for interviews. Null uses the product default. */
  leadTime: InterviewLeadTime | null;
  /** Material-card picker material; absent = an empty shelf beside the file input. */
  materialAnswer?: MaterialAnswerMaterial;
  /** Fact-card material; absent = generic source line, deep-link hands. */
  factAnswer?: FactAnswerMaterial;
  /**
   * The detail door: `undefined` keeps the standalone-page default, a string
   * redirects the door (the queue's panel door), `null` removes it — inside
   * the panel the header's Expand link is the only way to open the page (the
   * `EmployerDecisionCard` contract).
   */
  detailHref?: string | null;
  detailPreventScrollReset?: boolean;
  /** Called at a decide ack (never on a refusal) — the panel auto-advances. */
  onDecided?: (decision: CandidateDecision) => void;
  /**
   * Called IN PLACE OF `onDecided` when a proposal item's LAST open row is
   * answered interested: the item as answered, with the chat door. The host
   * owns what follows — the list keeps it on screen past the revalidation
   * that drops the seat ({@link useSettledProposals}), the panel advances
   * after handing it down, the seat page stays (it IS the answered fold).
   */
  onProposalSettled?: (decision: CandidateProposalDecision) => void;
  /**
   * The cards whose interested completes a mutual — the match card
   * and the proposal card's terms row: true when the person's own
   * interested, on completing a mutual with this card's company, would open
   * their name to it — the loader's `mutualOpensName` verdict over the
   * person's identity policy and the pair's record. The card then names the
   * disclosure under its hands, as the job page does; absent or false,
   * nothing is said.
   */
  mutualOpensName?: boolean;
  interestPreview?: Preview | undefined;
}

export function DecisionCard({
  decision,
  showKindChip = false,
  availabilitySlots,
  timeZone,
  leadTime,
  materialAnswer,
  factAnswer,
  detailHref,
  detailPreventScrollReset = false,
  onDecided,
  onProposalSettled,
  mutualOpensName = false,
  interestPreview,
}: DecisionCardProps) {
  const { t, i18n } = useTranslation("decisions");
  // The optimistic hide belongs to the ENTRY it hid, not to the seat (the
  // `EmployerDecisionCard` contract). While a card fades out of a list the fold
  // hands back the SAME decision object (`useVanishingEntries`), so the hide
  // stands; a read that carries the same key AGAIN hands a new object, and the
  // card standing again shows it. Keying the hide on the seat instead would
  // outlive an entry the list never unmounted. For the length of the send the
  // hide holds whatever a read hands in — a page re-read landing mid-send
  // brings a fresh object under the key — and follows the row, so the fade
  // that comes after the answer still finds the entry it hid.
  const [hiddenFor, setHiddenFor] = useState<CandidateDecision | null>(null);
  // The fact card's settled face when no host holds it.
  const [localFactOutcome, setLocalFactOutcome] = useState<SuggestionOutcome | null>(null);
  // Waiting dates and slot buttons share saved-zone then device-zone resolution.
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = timeZone ?? deviceTimeZone;
  const { decide, sending } = useDecideSend({
    onOptimistic: () => setHiddenFor(decision),
    onRefused: () => setHiddenFor(null),
    onOk: onDecided === undefined ? undefined : () => onDecided(decision),
  });

  const isFreshReadMidSend = sending && hiddenFor !== null && hiddenFor !== decision;
  if (isFreshReadMidSend) setHiddenFor(decision);
  if (hiddenFor !== null && (sending || hiddenFor === decision)) return null;

  const kindLabel = decisionChipLabel(t, decision);
  // A frame card has no counterpart company — the subject is the
  // person's own search frame, so the header names the blocking CONDITION.
  // A fact card likewise: the header is the request's own title.
  const derivedHeading =
    decision.kind === "frame"
      ? comparisonItemLabels(t)[decision.ref]
      : decision.kind === "fact"
        ? suggestionTitle(t, decision.suggestion, factAnswer?.sourceNames)
        : null;
  const factMaterial: FactAnswerMaterial | undefined =
    decision.kind !== "fact"
      ? undefined
      : {
          ...factAnswer,
          outcome: factAnswer?.outcome ?? localFactOutcome,
          onResolve:
            factAnswer?.onResolve ?? ((_suggestion, outcome) => setLocalFactOutcome(outcome)),
        };

  return (
    <article
      className="rounded-card border border-border-soft bg-surface p-4 shadow-card"
      data-testid={`decision-card-${decision.kind}-${decision.ref}`}
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        {showKindChip ? (
          <Chip tier={1} data-testid="decision-kind-chip">
            {kindLabel}
          </Chip>
        ) : null}
        <span
          className="wrap-anywhere font-semibold text-body text-fg"
          data-testid="decision-heading"
        >
          {derivedHeading ?? decision.subject.companyName}
        </span>
        {decision.kind === "match" ? (
          // The match card's job name is the door to the job page (ADR-0235
          // §2: the job page is the match's own page), and the star with its
          // word at the row's right end is the person's private mark — never
          // in the row of hands (D-153).
          <>
            <Link
              to={`/search/${decision.jobId}`}
              className={cn(STANDALONE_LINK_CLASSES, "wrap-anywhere text-meta")}
              data-testid="decision-match-job-link"
            >
              {decision.subject.jobTitle}
            </Link>
            <StarMark
              jobId={decision.jobId}
              saved={decision.saved}
              testId={`decision-card-match-${decision.jobId}-star`}
              className="ml-auto self-center"
            />
          </>
        ) : decision.subject.jobTitle !== null ? (
          <span className="wrap-anywhere text-fg-muted text-meta" data-testid="decision-job-title">
            {decision.subject.jobTitle}
          </span>
        ) : (decision.kind === "slot" ||
            decision.kind === "continue" ||
            decision.kind === "material") &&
          decision.agreementId !== null ? (
          // The slots (or the interview they became, or the ask the offer
          // filed) refer to the agreed terms, not a job (ADR-0229): the word
          // stands where the title would, from the one label module.
          <span className="text-fg-muted text-meta" data-testid="decision-agreed-terms">
            {t("messages:thread.topicAgreedTerms")}
          </span>
        ) : null}
      </div>
      <p className="m-0 mt-1 text-fg-faint text-sub" data-testid="decision-card-waiting-since">
        {/*
         * This shared point is the sole waiting-date renderer. Same-year dates
         * omit year and time; cross-year dates include the year.
         */}
        {t("card.waitingSince", {
          date: formatZonedShortDate(
            new Date(decision.waitingSince),
            effectiveTimeZone,
            i18n.language,
          ),
        })}
      </p>
      <DecisionCardBody
        decision={decision}
        materialAnswer={materialAnswer}
        {...(factMaterial !== undefined && { factAnswer: factMaterial })}
        {...(onDecided !== undefined && { onDecided: () => onDecided(decision) })}
        {...(onProposalSettled !== undefined && { onProposalSettled })}
        // The match card's hands ride its body (the box and the two hands
        // share the note's state). Its door follows the `detailHref` contract
        // like every other kind's: undefined = the job page (the standalone
        // default), a string = the surface's door (the match panel over the
        // list), null = no link (inside the panel, only Expand opens the page).
        matchHands={{
          decide,
          detailHref:
            decision.kind === "match"
              ? detailHref === undefined
                ? `/search/${decision.jobId}`
                : detailHref
              : null,
          detailPreventScrollReset,
          mutualOpensName,
          interestPreview,
        }}
      />
      <DecisionActions
        decision={decision}
        availabilitySlots={availabilitySlots}
        timeZone={timeZone}
        leadTime={leadTime}
        locale={i18n.language}
        decide={decide}
        materialAnswer={materialAnswer}
        {...(factMaterial !== undefined && { factAnswer: factMaterial })}
        detailHref={
          // The material card is self-contained (picker + warnings + verbs
          // all ride the card face) — no detail door exists for it.
          // The ref is URL-encoded: a fact's identifier may carry a colon or
          // non-ASCII; row ids and axis tokens pass through unchanged.
          decision.kind === "material" || detailHref === null
            ? undefined
            : (detailHref ?? candidateDecisionDetailHref(decision.kind, decision.ref))
        }
        detailPreventScrollReset={detailPreventScrollReset}
      />
    </article>
  );
}

/** The delegation boundary's policy face — the "why are you asked" line's {policy} label. */
const POLICY_OF_MILESTONE = {
  match: "on_match",
  scheduling: "on_scheduling",
  interview_passed: "on_interview_passed",
} as const;

/** Use the Decisions labels for both material kinds and disclosure subjects. */
function materialKindLabel(t: TFunction, decision: CandidateMaterialDecision): string {
  const kindLabel =
    decision.materialKind === "work_history"
      ? t("decisions:materialKind.work_history")
      : decision.materialKind === "resume"
        ? t("decisions:materialKind.resume")
        : decision.materialKind === "portfolio"
          ? t("decisions:materialKind.portfolio")
          : decision.materialKind === "identity"
            ? t("decisions:materialKind.identity")
            : decision.materialKind === "email"
              ? t("decisions:materialKind.email")
              : decision.materialKind === "phone"
                ? t("decisions:materialKind.phone")
                : t("decisions:materialKind.other");
  return decision.detail === null ? kindLabel : `${kindLabel} — ${decision.detail}`;
}

/**
 * The contact ask's answer face (D-011/D-014): the value that
 * would cross, or the registration the person still has to do — a number's
 * home is the account settings, never the card. `share` = the ordinary
 * verbs; `add_phone` = no number yet; `register_contact` = an auth-only
 * number awaiting its contact-use promotion. An email always shares (the
 * sign-in email doubles as the contact email, D-005).
 */
export function contactAnswerFace(
  kind: MaterialRequestKind,
  contact: ContactAnswerMaterial | undefined,
): { face: "share" | "add_phone" | "register_contact"; value: string | null } {
  if (kind === "email") return { face: "share", value: contact?.email ?? null };
  if (kind !== "phone" || contact === undefined) return { face: "share", value: null };
  if (contact.phone === null) return { face: "add_phone", value: null };
  if (!contact.phone.contactUse) return { face: "register_contact", value: null };
  return { face: "share", value: contact.phone.display };
}

/**
 * The material card's context body: what is asked, WHY the
 * person is asked, where the ask came from (declared materials vs the
 * requester's own note), and the two file-reality warnings — shown as
 * standing decision context, never behind a confirm step (the file's
 * contents are the decision's whole subject).
 */
function MaterialCardBody({
  decision,
  materialAnswer,
}: {
  decision: CandidateMaterialDecision;
  materialAnswer?: MaterialAnswerMaterial;
}) {
  const { t } = useTranslation(["decisions", "profile", "settings"]);
  const boundary = materialAnswer?.boundary ?? null;
  const subjectKind = isMaterialRequestSubjectKind(decision.materialKind);
  const identity = decision.materialKind === "identity";
  const contactValue = contactAnswerFace(decision.materialKind, materialAnswer?.contact).value;
  return (
    <div className="mt-2 space-y-1 text-body text-fg-muted">
      <p className="font-semibold text-fg" data-testid="decision-material-kind">
        {materialKindLabel(t, decision)}
      </p>
      {contactValue !== null ? (
        // What crosses is the account's current value (ADR-0214 — the ledger
        // is value-free); the row names it so the person answers about a
        // concrete thing (the mock's "+81 …" line).
        <p className="text-meta text-fg" data-testid="decision-material-value">
          {contactValue}
        </p>
      ) : null}
      <p className="text-meta" data-testid="decision-material-why">
        {subjectKind
          ? subjectWhyLine(t, decision, materialAnswer?.policies)
          : boundary === null
            ? t("decisions:card.materialWhyPrivate")
            : t("decisions:card.materialWhyDelegated", {
                policy: t(`profile:materials.policy.${POLICY_OF_MILESTONE[boundary]}`),
              })}
      </p>
      {decision.origin === "declaration" ? (
        <p className="text-meta" data-testid="decision-material-declared">
          {t("decisions:card.materialDeclared")}
        </p>
      ) : decision.note !== null ? (
        <p className="text-meta" data-testid="decision-material-note">
          {t("decisions:card.materialNote", { note: decision.note })}
        </p>
      ) : null}
      {identity ? (
        // What crosses is the profile document, not a file: the application
        // confirmation's one sentence, never the two file-reality warnings.
        <p className="text-sub" data-testid="decision-material-consequence">
          {t("decisions:card.identityConsequence")}
        </p>
      ) : subjectKind ? null : ( // A contact channel needs no warning and no lecture: the value line above says what crosses.
        <p className="flex flex-col gap-1 text-sub" data-testid="decision-material-warnings">
          <span className="text-error-text">{t("profile:materials.confirm.piiWarning")}</span>
          <span className="text-error-text">{t("profile:materials.confirm.downloadWarning")}</span>
        </p>
      )}
    </div>
  );
}

/**
 * A subject card's "why are you asked" line, by the
 * ask's origin and the person's policy for that subject: an offer names the
 * offer and the floor; an interview confirmation names the confirmation
 * (the event says why now — no lecture on purpose); the organization's stage
 * names the company and the stage of selection, never the person's setting
 * (the ask comes from the company's side, ADR-0163); `private` keeps the
 * existing wording; any other policy says the subject is simply not open to
 * this company yet — before its stage, after a non-retroactive loosening, a
 * number registered after the reach, or the person's own withdrawal alike
 * (the ask does not know which, and the person does).
 */
export function subjectWhyLine(
  t: TFunction,
  decision: Pick<CandidateMaterialDecision, "origin" | "subject" | "materialKind">,
  policies: Record<DisclosureSubject, DisclosurePolicy> = DISCLOSURE_POLICY_DEFAULTS,
): string {
  const contact = decision.materialKind !== "identity";
  if (decision.origin === "offer") {
    return t("decisions:card.identityWhyOffer", { companyName: decision.subject.companyName });
  }
  if (decision.origin === "interview") {
    return t("decisions:card.contactWhyInterview", { companyName: decision.subject.companyName });
  }
  if (decision.origin === "company_stage") {
    return t(
      contact ? "decisions:card.contactWhyCompanyStage" : "decisions:card.identityWhyCompanyStage",
      { companyName: decision.subject.companyName },
    );
  }
  const policy = isMaterialRequestSubjectKind(decision.materialKind)
    ? policies[decision.materialKind]
    : policies.identity;
  if (policy === "private") return t("decisions:card.materialWhyPrivate");
  return t(contact ? "decisions:card.contactWhyClosed" : "decisions:card.identityWhyClosed", {
    policy: t(`settings:privacy.rail.stage.${policy}`),
  });
}

const NEUTRAL_ACTION_ROW = "mt-3 flex flex-wrap items-center gap-2";
export const DETAIL_LINK_CLASSES = cn(STANDALONE_LINK_CLASSES, "px-1 text-meta");

/**
 * One proposed job's facts row — the same label helpers `JobFactsCard`
 * uses, folded to one line (salary · workstyle · location · employment).
 */
function proposalFactsLine(t: TFunction, locale: string, facts: JobFacts): string | null {
  const remoteLabels = new Map<string, string>(remoteWorkOptions(t));
  const parts = [
    salaryLabel(t, facts.baseSalary, locale),
    facts.remote === undefined ? null : (remoteLabels.get(facts.remote) ?? null),
    jobLocationsLabel(t, locale, facts),
    facts.employmentType === undefined ? null : employmentTypeLabel(t, facts.employmentType),
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : parts.join(t("jobs:brief.listSeparator"));
}

/**
 * The company's proposal on a match card (ADR-0235 §2): one chip under the
 * fit chips, on the card and in the job page's action box alike. A round
 * card says the proposal arrived on it; a card that stands because of the
 * proposal says what it is. The date is the proposal's instant, in the
 * format used for incoming interest on the company side.
 */
export function MatchProposalChip({
  origin,
  offeredAt,
  testId,
}: {
  origin: CandidateMatchDecision["origin"];
  offeredAt: Date;
  testId: string;
}) {
  const { t, i18n } = useTranslation("decisions");
  const timeZone = useDeviceTimeZone();
  return (
    <StateChip tone="active" data-testid={testId}>
      {t(origin === "proposal" ? "card.matchProposalCard" : "card.matchProposalArrived", {
        date: formatZonedShortDate(new Date(offeredAt), timeZone, i18n.language),
      })}
    </StateChip>
  );
}

/**
 * The match card's face (D-087, ADR-0235 §2): the condition line — the same
 * fold as a proposed job's row — the fit line, one chip per axis that the
 * posting discloses (matches in green, near and outside results outlined, an
 * undisclosed axis no chip), the company's proposal when one stands open on
 * the job ({@link MatchProposalChip}), then the note to the company as an input box
 * already holding matchwire's draft (empty when none is prepared), ONE pill
 * under it (generate a draft for an empty box or
 * refine the existing text — D-115), and actions to express interest
 * (the human decision), pass or open the job page. If mutual interest would
 * reveal the candidate’s name, explain that below the actions.
 * Expressing interest sends the current note and closes the card.
 */
function MatchCardBody({
  decision,
  hands,
}: {
  decision: CandidateMatchDecision;
  hands?: MatchHands;
}) {
  const { t, i18n } = useTranslation("decisions");
  const [note, setNote] = useState(decision.draft ?? "");
  const line = proposalFactsLine(t, i18n.language, decision.facts);
  const testId = `decision-card-match-${decision.jobId}`;
  const undoFields = (undone: "interested" | "passed") =>
    ({ kind: "match", jobId: decision.jobId, answer: "undo", undone }) as const;
  return (
    <div className="mt-2">
      {line !== null ? (
        <p className="m-0 text-fg-muted text-meta" data-testid={`${testId}-facts`}>
          {line}
        </p>
      ) : null}
      {/* The four fit chips — the same renderer the company's matched card wears. */}
      <MatchFitChips fit={decision.fit} testId={testId} />
      {decision.proposal !== null ? (
        // The row, not the chip, is what the VRT mask covers: the chip's width
        // moves with the date's digit count, the row's does not.
        <p className="m-0 mt-2" data-testid={`${testId}-proposal-row`}>
          <MatchProposalChip
            origin={decision.origin}
            offeredAt={decision.proposal.offeredAt}
            testId={`${testId}-proposal`}
          />
        </p>
      ) : null}
      {hands && (
        <InterestPreview
          company={decision.subject.companyName}
          proposal={decision.proposal !== null}
          preview={hands.interestPreview}
        />
      )}
      <MatchNoteBox
        jobId={decision.jobId}
        companyName={decision.subject.companyName}
        note={note}
        setNote={setNote}
        action={CANDIDATE_DECISIONS_HREF}
        testId={testId}
      />
      {hands !== undefined ? (
        <div className={NEUTRAL_ACTION_ROW}>
          <Button
            size="sm"
            intent="human-decision"
            data-testid="decision-match-interest"
            onClick={() =>
              hands.decide(
                {
                  kind: "match",
                  jobId: decision.jobId,
                  answer: "interested",
                  ...(note.trim() !== "" && { note: note.trim() }),
                },
                {
                  decidedLabel: t("decided.matchInterested", {
                    companyName: decision.subject.companyName,
                  }),
                  mutualLabel: t("decided.matchMutual", {
                    companyName: decision.subject.companyName,
                  }),
                  undoFields: undoFields("interested"),
                  entersLog: CANDIDATE_ANSWER_ENTERS_LOG.matchInterested,
                },
              )
            }
          >
            {t("action.matchInterest")}
          </Button>
          <Button
            size="sm"
            data-testid="decision-match-pass"
            onClick={() =>
              hands.decide(
                { kind: "match", jobId: decision.jobId, answer: "passed" },
                {
                  decidedLabel: t("decided.matchPass", {
                    companyName: decision.subject.companyName,
                  }),
                  undoFields: undoFields("passed"),
                  entersLog: CANDIDATE_ANSWER_ENTERS_LOG.matchPass,
                },
              )
            }
          >
            {t("action.matchPass")}
          </Button>
          {hands.detailHref !== null ? (
            <Link
              to={hands.detailHref}
              preventScrollReset={hands.detailPreventScrollReset}
              className={DETAIL_LINK_CLASSES}
              data-testid="decision-detail-link"
            >
              {t("card.detail")}
            </Link>
          ) : null}
        </div>
      ) : null}
      {/* Warn before expressing interest. It may become mutual immediately or later without another action by the candidate (D-040). */}
      {hands?.mutualOpensName === true ? (
        <p className="m-0 mt-2 text-fg-faint text-sub" data-testid={`${testId}-mutual-opens`}>
          {t("match.interestConsequenceMutualOpens")}
        </p>
      ) : null}
    </div>
  );
}

/** The answer that settles a proposal's terms row: interested carries the pair's chat, a pass carries nothing. */
export type ProposalTermsAnswer = { kind: "interested"; threadId: string } | { kind: "passed" };

/**
 * The proposal item as it reads once its terms row is answered — interested
 * with the pair's chat `threadId`, or passed — the answered fold the seat's
 * read model returns, built on the client for the answer that settles the
 * item, when no later read carries it.
 */
export function settleProposal(
  decision: CandidateProposalDecision,
  row: { agreementId: string },
  answer: ProposalTermsAnswer,
): CandidateProposalDecision {
  if (decision.terms.agreementId !== row.agreementId) return decision;
  const threadId = answer.kind === "interested" ? answer.threadId : null;
  return {
    ...decision,
    terms: { ...decision.terms, answer: { kind: answer.kind, at: new Date(), threadId } },
  };
}

/**
 * The loader's entries plus the proposal items settled on this page visit
 * (D-059: the answer stays in the item with the chat door; the seat leaves
 * the queue on the next read). A settled item survives the revalidation that
 * drops its seat and disappears on the next navigation or full load. An entry
 * the loader still carries wins.
 */
export function withSettledProposals(
  entries: readonly CandidateDecision[],
  settled: readonly CandidateProposalDecision[],
): readonly CandidateDecision[] {
  const dropped = settled.filter(
    (item) => !entries.some((entry) => entry.kind === "proposal" && entry.ref === item.ref),
  );
  return dropped.length === 0 ? entries : [...entries, ...dropped];
}

/** A fact decision answered on this page visit, with the face it settled to. */
interface SettledFact {
  decision: CandidateFactDecision;
  outcome: SuggestionOutcome;
}

/**
 * The loader's entries plus the fact decisions settled on this page visit:
 * Keep answered requests visible as added or recorded absent after revalidation
 * removes them. Navigation or a full reload clears these local results. Prefer entries
 * still present in the loader.
 */
function withSettledFacts(
  entries: readonly CandidateDecision[],
  settled: readonly SettledFact[],
): readonly CandidateDecision[] {
  const dropped = settled
    .filter(
      (item) => !entries.some((entry) => entry.kind === "fact" && entry.ref === item.decision.ref),
    )
    .map((item) => item.decision);
  return dropped.length === 0 ? entries : [...entries, ...dropped];
}

/**
 * Host-side state for {@link withSettledFacts}: `resolve` is the card's
 * `factAnswer.onResolve`, `outcomeOf` feeds its `factAnswer.outcome`.
 */
export function useSettledFacts(entries: readonly CandidateDecision[]): {
  entries: readonly CandidateDecision[];
  outcomeOf: (ref: string) => SuggestionOutcome | null;
  resolve: (suggestion: CandidateFactDecision["suggestion"], outcome: SuggestionOutcome) => void;
} {
  const [settled, setSettled] = useState<readonly SettledFact[]>([]);
  const resolve = useCallback(
    (suggestion: CandidateFactDecision["suggestion"], outcome: SuggestionOutcome) =>
      setSettled((previous) => [
        ...previous.filter((item) => item.decision.ref !== suggestion.sourceRef),
        {
          decision: {
            kind: "fact",
            ref: suggestion.sourceRef,
            waitingSince: suggestion.sourceEvent.occurredAt,
            subject: { companyName: "", jobTitle: null },
            suggestion,
          },
          outcome,
        },
      ]),
    [],
  );
  const outcomeOf = useCallback(
    (ref: string) => settled.find((item) => item.decision.ref === ref)?.outcome ?? null,
    [settled],
  );
  return { entries: withSettledFacts(entries, settled), outcomeOf, resolve };
}

/** Host-side state for {@link withSettledProposals}: `settle` is the card's `onProposalSettled`. */
export function useSettledProposals(entries: readonly CandidateDecision[]): {
  entries: readonly CandidateDecision[];
  settle: (decision: CandidateProposalDecision) => void;
} {
  const [settled, setSettled] = useState<readonly CandidateProposalDecision[]>([]);
  const settle = useCallback(
    (decision: CandidateProposalDecision) =>
      setSettled((previous) => [...previous.filter((item) => item.ref !== decision.ref), decision]),
    [],
  );
  return { entries: withSettledProposals(entries, settled), settle };
}

/**
 * The proposal card's body (D-059, D-125): one company's item, which
 * is its terms row (D-062) — terms independent of any job posting —
 * and the person's answer to it: the two verbs while it waits, the answer's
 * line afterwards (interested → mutual + the chat door; pass → a line). A
 * proposal on a job is not here: it rides that pair's match card (ADR-0235
 * §2). No undo (docs/decisions/0138). The row answers
 * through its OWN decide submission, and the host's advance fires on its ack.
 * When the answer is interested, the card hands the host the item as answered
 * ({@link settleProposal}) so the chat door outlives the seat.
 */
function ProposalCardBody({
  decision,
  onDecided,
  onProposalSettled,
  mutualOpensName,
}: {
  decision: CandidateProposalDecision;
  onDecided?: () => void;
  onProposalSettled?: (decision: CandidateProposalDecision) => void;
  /** The interested's disclosure consequence stands under the hands. */
  mutualOpensName: boolean;
}) {
  const { t, i18n } = useTranslation("decisions");
  const deviceTimeZone = useDeviceTimeZone();
  // The pressed verb: its hand turns for the length of the send and keeps
  // the focus (§8), the other only stops taking presses.
  const [pressedVerb, setPressedVerb] = useState<"interested" | "pass" | null>(null);
  // The answered row is with the host, which draws it on its next read: the
  // hands stay held until then, so no second answer leaves in between. It is
  // the row that is held — another row under this same component stands free.
  const [handedRow, setHandedRow] = useState<string | null>(null);
  const answerInPlace = useAnswerInPlace();
  // The answer in flight: which row and which verb — decided at the click,
  // consumed only once the server has said ok (a refusal must leave the
  // person on the card to read it).
  const inFlightRef = useRef<{
    row: { agreementId: string };
    verb: "interested" | "pass";
  } | null>(null);
  const { decide, sending } = useDecideSend({
    onRefused: () => {
      inFlightRef.current = null;
    },
    onOk: (ack) => {
      const inFlight = inFlightRef.current;
      inFlightRef.current = null;
      if (inFlight === null) return;
      // Answered interested: the seat leaves the queue on the next read
      // (D-059), so the host keeps THIS item — as answered, with the chat
      // door the ack carries — until the person moves on.
      if (
        inFlight.verb === "interested" &&
        ack.threadId !== undefined &&
        onProposalSettled !== undefined
      ) {
        setHandedRow(inFlight.row.agreementId);
        onProposalSettled(
          settleProposal(decision, inFlight.row, { kind: "interested", threadId: ack.threadId }),
        );
        return;
      }
      onDecided?.();
    },
  });
  const terms = decision.terms;
  const held = sending || handedRow === terms.agreementId;
  // The terms row's answer: keyed on the proposal-born agreement
  // record; interested is mutual interest that holds no job, pass adds nothing.
  const answerTerms = (verb: "interested" | "pass", hand: HTMLElement) => {
    setPressedVerb(verb);
    answerInPlace.pressed(hand);
    inFlightRef.current = { row: { agreementId: terms.agreementId }, verb };
    decide(
      {
        kind: "proposal",
        organizationId: decision.ref,
        agreementId: terms.agreementId,
        answer: verb,
      },
      {
        decidedLabel:
          verb === "interested"
            ? t("decisions:decided.termsInterested", {
                companyName: decision.subject.companyName,
              })
            : t("decisions:decided.termsPass", { companyName: decision.subject.companyName }),
        entersLog:
          CANDIDATE_ANSWER_ENTERS_LOG[verb === "interested" ? "termsInterested" : "termsPass"],
      },
    );
  };
  return (
    <div className="mt-2 space-y-3" data-testid="decision-proposal-body">
      <ul className="flex list-none flex-col gap-3 p-0">
        {/* Terms independent of a job have two actions and no job comparison or
            summary (D-062). */}
        <li data-testid="decision-proposal-terms">
          <p className="m-0 font-semibold text-body text-fg">{t("decisions:card.termsTitle")}</p>
          <p className="m-0 mt-0.5 text-fg-muted text-meta">{t("decisions:card.termsBrief")}</p>
          {terms.answer === null ? (
            <>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  intent="human-decision"
                  busy={held && pressedVerb === "interested"}
                  disabled={held}
                  data-testid="decision-proposal-interested-terms"
                  onClick={(event) => answerTerms("interested", event.currentTarget)}
                >
                  {t("decisions:action.proposalInterested")}
                </Button>
                <Button
                  size="sm"
                  busy={held && pressedVerb === "pass"}
                  disabled={held}
                  data-testid="decision-proposal-pass-terms"
                  onClick={(event) => answerTerms("pass", event.currentTarget)}
                >
                  {t("decisions:action.proposalPass")}
                </Button>
              </div>
              {/* Ruling 1, the terms road (D-131): interested
                  here is mutual interest that holds no job, and the mutual
                  opens the name under the same rule as over a job — so the
                  line stands under the two hands in the match card's wording
                  and face, judged by the loader (D-040: the record first);
                  a pair the rule does not reach says nothing. */}
              {mutualOpensName ? (
                <p
                  className="m-0 mt-2 text-fg-faint text-sub"
                  data-testid="decision-proposal-mutual-opens"
                >
                  {t("decisions:match.interestConsequenceMutualOpens")}
                </p>
              ) : null}
            </>
          ) : terms.answer.kind === "interested" ? (
            <p
              className="m-0 mt-2 flex flex-wrap items-center gap-2 text-fg text-meta"
              data-testid="decision-proposal-answered-terms"
            >
              <span
                ref={answerInPlace.sentence}
                tabIndex={-1}
                className="outline-none"
                data-testid="decision-proposal-answer-sentence"
              >
                {t("decisions:card.termsAnsweredInterested", {
                  companyName: decision.subject.companyName,
                })}
              </span>
              {terms.answer.threadId !== null ? (
                <Link
                  to={`/conversations/${terms.answer.threadId}`}
                  className={DETAIL_LINK_CLASSES}
                  data-testid="decision-proposal-chat-terms"
                >
                  {t("decisions:card.proposalOpenChat")}
                </Link>
              ) : null}
            </p>
          ) : (
            <p
              ref={answerInPlace.sentence}
              tabIndex={-1}
              className="m-0 mt-2 text-fg-muted text-meta outline-none"
              data-testid="decision-proposal-answered-terms"
            >
              {t("decisions:card.proposalAnsweredPass", {
                date: formatZonedShortDate(
                  new Date(terms.answer.at),
                  deviceTimeZone,
                  i18n.language,
                ),
              })}
            </p>
          )}
        </li>
      </ul>
      {terms.answer !== null ? (
        <p className="text-fg-muted text-meta" data-testid="decision-proposal-answered-all">
          {t("decisions:card.proposalAnswered")}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The agreement card's face (ADR-0229): the company recorded
 * an agreement independent of a job in the pair's chat. The card says so, says
 * the terms live in the chat, and rings the chat — it carries NOTHING of the
 * terms (product canon §3 6.: matchwire reads nothing) and no fit chip. The
 * shared waiting line above is the sole date renderer, so this face prints
 * no second date (D-046). Shared by the queue card and the detail seat.
 */
function AgreementCardBody({ decision }: { decision: CandidateAgreementDecision }) {
  const { t } = useTranslation("decisions");
  return (
    <div className="mt-2 space-y-1" data-testid="decision-agreement-body">
      <p className="text-body text-fg" data-testid="decision-agreement-recorded">
        {t("card.agreementRecordedLine")}
      </p>
      <p className="flex flex-wrap items-center gap-2 text-fg-muted text-meta">
        <span>{t("card.agreementBrief")}</span>
        <Link
          to={`/conversations/${decision.threadId}`}
          className={DETAIL_LINK_CLASSES}
          data-testid="decision-agreement-chat"
        >
          {t("card.agreementOpenChat")}
        </Link>
      </p>
    </div>
  );
}

/** The match card's hands, handed into its body — the decide rail and the job page's door. */
interface MatchHands {
  interestPreview: Preview | undefined;
  decide: DecideSubmit;
  detailHref: string | null;
  detailPreventScrollReset: boolean;
  /** The interested's disclosure consequence stands under the hands. */
  mutualOpensName: boolean;
}

function DecisionCardBody({
  decision,
  materialAnswer,
  factAnswer,
  onDecided,
  onProposalSettled,
  matchHands,
}: {
  decision: CandidateDecision;
  materialAnswer?: MaterialAnswerMaterial;
  factAnswer?: FactAnswerMaterial;
  onDecided?: () => void;
  onProposalSettled?: (decision: CandidateProposalDecision) => void;
  matchHands?: MatchHands;
}) {
  const { t } = useTranslation("decisions");
  if (decision.kind === "fact") {
    // The request card's body: the source line (which posting asked,
    // when, and how many others did) and the one catalog reason. The title
    // sits in the header; the three hands ride the action row.
    const testId = `decision-card-fact-${decision.ref}`;
    return (
      <div className="mt-2">
        <SourceLine
          suggestion={decision.suggestion}
          testId={testId}
          sourceNames={factAnswer?.sourceNames}
        />
        <p className="m-0 mt-1 text-fg-muted text-meta" data-testid={`${testId}-reason`}>
          {suggestionReason(t, decision.suggestion)}
        </p>
      </div>
    );
  }
  if (decision.kind === "agreement") {
    return <AgreementCardBody decision={decision} />;
  }
  if (decision.kind === "proposal") {
    return (
      <ProposalCardBody
        decision={decision}
        {...(onDecided !== undefined && { onDecided })}
        {...(onProposalSettled !== undefined && { onProposalSettled })}
        mutualOpensName={matchHands?.mutualOpensName === true}
      />
    );
  }
  if (decision.kind === "match") {
    return <MatchCardBody decision={decision} hands={matchHands} />;
  }
  if (decision.kind === "frame") {
    // The card face carries only the honest claim (axis + admitted count);
    // the evidence and the exits live on the detail seat.
    return (
      <p className="m-0 mt-2 text-body text-fg-muted" data-testid="decision-frame-brief">
        {t("card.frameBrief", {
          condition: comparisonItemLabels(t)[decision.ref],
          admitted: decision.admittedCount,
        })}
      </p>
    );
  }
  if (decision.kind === "material") {
    return <MaterialCardBody decision={decision} materialAnswer={materialAnswer} />;
  }
  if (decision.kind === "continue") {
    // The continue seat: lead + the disclosure note (the intent reaches
    // the counterpart; their verdict arrives from THEIR input, ADR-0084).
    return (
      <div className="mt-2 text-body text-fg-muted">
        <p className="m-0">{t("card.continueBrief")}</p>
        <p className="m-0 mt-1 text-sub">{t("card.continueNote")}</p>
      </div>
    );
  }
  return null;
}

/**
 * Kind-specific decision actions shared by cards and detail pages. Only the
 * actual primary decision uses `intent="human-decision"`. Cards alone receive
 * `detailHref`.
 */
export function DecisionActions({
  decision,
  availabilitySlots,
  timeZone,
  leadTime,
  locale,
  decide,
  materialAnswer,
  factAnswer,
  detailHref,
  detailPreventScrollReset = false,
}: {
  decision: CandidateDecision;
  availabilitySlots: readonly AvailabilitySlotOutput[];
  timeZone: string | null;
  leadTime: InterviewLeadTime | null;
  locale: string;
  decide: DecideSubmit;
  materialAnswer?: MaterialAnswerMaterial;
  factAnswer?: FactAnswerMaterial;
  detailHref?: string;
  detailPreventScrollReset?: boolean;
}) {
  const { t } = useTranslation("decisions");
  const detailLink =
    detailHref === undefined ? null : (
      <Link
        to={detailHref}
        preventScrollReset={detailPreventScrollReset}
        className={DETAIL_LINK_CLASSES}
        data-testid="decision-detail-link"
      >
        {t("card.detail")}
      </Link>
    );

  if (decision.kind === "slot") {
    return (
      <SlotActions
        decision={decision}
        availabilitySlots={availabilitySlots}
        timeZone={timeZone}
        leadTime={leadTime}
        locale={locale}
        decide={decide}
        detailLink={detailLink}
      />
    );
  }

  if (decision.kind === "continue") {
    return <ContinueActions decision={decision} decide={decide} detailLink={detailLink} />;
  }

  if (decision.kind === "material") {
    return <MaterialActions decision={decision} decide={decide} materialAnswer={materialAnswer} />;
  }

  if (decision.kind === "agreement") {
    return <AgreementActions decision={decision} decide={decide} detailLink={detailLink} />;
  }

  if (decision.kind === "fact") {
    // The request's three hands: have (a deep link, or write it
    // here), none, later — neutral input verbs, not a human decision — then
    // the seat door. The settled faces (added / none) replace the hands on
    // this visit. The panel's hand-typed face carries no hands at all.
    if (factAnswer?.readOnly === true) return null;
    return (
      <div className={NEUTRAL_ACTION_ROW}>
        <SuggestionActions
          suggestion={decision.suggestion}
          testId={`decision-card-fact-${decision.ref}`}
          inlineTarget={inlineAppendTarget(decision.suggestion, factAnswer?.hasWorkEntry ?? false)}
          hasSummaryDraft={factAnswer?.hasSummaryDraft ?? false}
          outcome={factAnswer?.outcome ?? null}
          {...(factAnswer?.onResolve !== undefined && { onResolve: factAnswer.onResolve })}
          {...(factAnswer?.onAnswered !== undefined && { onAnswered: factAnswer.onAnswered })}
        />
        {detailLink}
      </div>
    );
  }

  // The match card's hands and its door ride its body (the note box and the
  // two hands share one state) — no action row here.
  if (decision.kind === "match") return null;

  // The proposal's answer rides its terms row (the pair of verbs, in the
  // body) — the action row carries only the seat door. The frame card's own
  // action vocabulary (exits + dismiss) renders on its
  // detail seat — no generic approve/decline applies to a derived
  // consultation, so the queue card carries only its face and detail door.
  return <div className={NEUTRAL_ACTION_ROW}>{detailLink}</div>;
}

/**
 * The material answer's verbs: pick one shelf material (radio)
 * or stage a new file — upload-and-share is ONE operation through the
 * `/decisions` decide post (multipart when a file rides). The picker itself
 * is `MaterialSourcePicker`; where the deployment keeps no originals
 * (`canAnswerWithFile` false) it offers no file and the shelf pick is the
 * only way to share. Sharing is the
 * true affirmative (`intent="human-decision"`). Declining stays neutral and
 * needs no confirm (declining closes nothing — a company can re-ask).
 * Sharing offers no undo: the company can read the material at once, and taking
 * a share back is the shelf's withdraw verb.
 */
export function MaterialActions({
  decision,
  decide,
  materialAnswer,
}: {
  decision: CandidateMaterialDecision;
  decide: DecideSubmit;
  materialAnswer?: MaterialAnswerMaterial;
}) {
  const { t } = useTranslation(["decisions", "settings"]);
  const location = useLocation();
  const shelf = materialAnswer?.shelf ?? [];
  const subjectKind = isMaterialRequestSubjectKind(decision.materialKind);
  const identity = decision.materialKind === "identity";
  const contactFace = contactAnswerFace(decision.materialKind, materialAnswer?.contact).face;
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const shareFields = (): DecideFields | null => {
    // A subject row (the name, a contact channel) names no material: the
    // server reads the row's own kind and picks the share verb from it.
    if (subjectKind) {
      return { kind: "material", requestId: decision.ref, decision: "approved" };
    }
    if (sourceId !== null) {
      return { kind: "material", requestId: decision.ref, decision: "approved", sourceId };
    }
    if (file !== null) {
      return { kind: "material", requestId: decision.ref, decision: "approved", file };
    }
    return null;
  };
  // The registration's home is the settings modal over THIS page (D-011,
  // D-014): the person leaves nothing, and the loader's revalidation turns
  // this same row into the share verb once the number is registered.
  const settingsHref = `?${searchWithSettings(new URLSearchParams(location.search), "account")}`;
  return (
    <div className="mt-3 space-y-3">
      {subjectKind ? null : (
        <MaterialSourcePicker
          shelf={shelf}
          radioName={`material-source-${decision.ref}`}
          sourceId={sourceId}
          file={file}
          onPickSource={(picked) => {
            setSourceId(picked);
            setFile(null);
          }}
          onPickFile={(picked) => {
            setFile(picked);
            if (picked !== null) setSourceId(null);
          }}
          testIdPrefix="decision-material"
          canUploadFile={materialAnswer?.canAnswerWithFile !== false}
        />
      )}
      {decision.materialKind === "email" || decision.materialKind === "phone" ? (
        <p className="text-fg-muted text-sub">
          {contactFace === "share"
            ? t("decisions:card.contactConsequence")
            : t("decisions:card.contactRegistration")}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {contactFace === "share" ? (
          <Button
            size="sm"
            intent="human-decision"
            disabled={!subjectKind && sourceId === null && file === null}
            data-testid="decision-material-share"
            onClick={() => {
              const fields = shareFields();
              if (fields === null) return;
              decide(fields, {
                decidedLabel: identity
                  ? t("decisions:decided.identityShare", {
                      companyName: decision.subject.companyName,
                    })
                  : subjectKind
                    ? t("decisions:decided.contactShare", {
                        companyName: decision.subject.companyName,
                        subject: materialKindLabel(t, decision),
                      })
                    : t("decisions:decided.materialShare", {
                        companyName: decision.subject.companyName,
                      }),
                entersLog: CANDIDATE_ANSWER_ENTERS_LOG.materialShare,
              });
            }}
          >
            {t("decisions:action.materialShare")}
          </Button>
        ) : (
          <Link
            to={settingsHref}
            preventScrollReset
            className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
            data-testid="decision-material-register-phone"
          >
            {contactFace === "add_phone"
              ? t("decisions:action.phoneAdd")
              : t("settings:phone.registerContact")}
          </Link>
        )}
        <Button
          size="sm"
          data-testid="decision-material-decline"
          onClick={() =>
            decide(
              { kind: "material", requestId: decision.ref, decision: "rejected" },
              {
                decidedLabel: t("decisions:decided.materialDecline", {
                  companyName: decision.subject.companyName,
                }),
                entersLog: CANDIDATE_ANSWER_ENTERS_LOG.materialDecline,
              },
            )
          }
        >
          {t("decisions:action.materialDecline")}
        </Button>
      </div>
    </div>
  );
}

/**
 * The continue decision's pair of verbs: continuing records the
 * affirmative intent. Withdrawal is terminal, so it takes a two-step inline
 * confirmation (the engagement rail's withdraw posture) and neither verb
 * offers an undo (docs/decisions/0138 — the
 * opposite of continue is the terminal withdraw, not a re-answer).
 */
function ContinueActions({
  decision,
  decide,
  detailLink,
}: {
  decision: CandidateContinueDecision;
  decide: DecideSubmit;
  detailLink: React.ReactNode;
}) {
  const { t } = useTranslation("decisions");
  return (
    <div className={NEUTRAL_ACTION_ROW}>
      <Button
        size="sm"
        intent="human-decision"
        data-testid="decision-continue-accept"
        onClick={() =>
          decide(
            { kind: "continue", slotId: decision.slotId, verdict: "continue" },
            {
              decidedLabel:
                decision.subject.companyName === ""
                  ? t("decided.continueAcceptNoName")
                  : t("decided.continueAccept", {
                      companyName: decision.subject.companyName,
                    }),
              entersLog: CANDIDATE_ANSWER_ENTERS_LOG.continueAccept,
            },
          )
        }
      >
        {t("action.continueAccept")}
      </Button>
      <Confirm
        className="w-full"
        trigger={
          <Button size="sm" data-testid="decision-continue-withdraw">
            {t("action.continueWithdraw")}
          </Button>
        }
        question={t("continueSeat.withdrawConfirmNote")}
      >
        <Button
          size="sm"
          data-testid="decision-continue-withdraw-confirm"
          onClick={() =>
            decide(
              { kind: "continue", slotId: decision.slotId, verdict: "withdraw" },
              {
                // A gone organization row reads as an empty name — fall back
                // honestly instead of interpolating an empty string.
                decidedLabel:
                  decision.subject.companyName === ""
                    ? t("decided.continueWithdrawNoName")
                    : t("decided.continueWithdraw", {
                        companyName: decision.subject.companyName,
                      }),
                entersLog: CANDIDATE_ANSWER_ENTERS_LOG.continueWithdraw,
              },
            )
          }
        >
          {t("continueSeat.withdrawConfirm")}
        </Button>
      </Confirm>
      {detailLink}
    </div>
  );
}

/**
 * The agreement answer (ADR-0229): proceeding is the
 * person's decision (`intent="human-decision"`) — the chat's topic becomes
 * the agreed terms and history keeps one sentence. Declining stays neutral
 * — it enters no record and the company may record again. Written once: no
 * undo (the compensation for a proceed is withdrawing in the chat's own flow,
 * ADR-0108 appendix). No box for terms.
 */
function AgreementActions({
  decision,
  decide,
  detailLink,
}: {
  decision: CandidateAgreementDecision;
  decide: DecideSubmit;
  detailLink: React.ReactNode;
}) {
  const { t } = useTranslation("decisions");
  const answer = (verb: "proceed" | "decline") =>
    decide(
      { kind: "agreement", agreementId: decision.ref, answer: verb },
      {
        decidedLabel:
          verb === "proceed"
            ? t("decided.agreementProceed", { companyName: decision.subject.companyName })
            : t("decided.agreementDecline", { companyName: decision.subject.companyName }),
        entersLog:
          CANDIDATE_ANSWER_ENTERS_LOG[verb === "proceed" ? "agreementProceed" : "agreementDecline"],
      },
    );
  return (
    <div className={NEUTRAL_ACTION_ROW}>
      <Button
        size="sm"
        intent="human-decision"
        data-testid="decision-agreement-proceed"
        onClick={() => answer("proceed")}
      >
        {t("action.agreementProceed")}
      </Button>
      <Button size="sm" data-testid="decision-agreement-decline" onClick={() => answer("decline")}>
        {t("action.agreementDecline")}
      </Button>
      {detailLink}
    </div>
  );
}

/**
 * Slot actions expose the availability intersection. Without saved
 * availability, show every slot with an explanatory line. Choosing one accepts
 * it and declines remaining unanswered slots, completing the candidacy-level
 * decision. No matching slot declines all unanswered slots. Undo submits the
 * opposite response; there is no synthetic undecided state.
 */
function SlotActions({
  decision,
  availabilitySlots,
  timeZone,
  leadTime,
  locale,
  decide,
  detailLink,
}: {
  decision: CandidateSlotDecision;
  availabilitySlots: readonly AvailabilitySlotOutput[];
  timeZone: string | null;
  leadTime: InterviewLeadTime | null;
  locale: string;
  decide: DecideSubmit;
  detailLink: React.ReactNode;
}) {
  const { t } = useTranslation("decisions");
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = timeZone ?? deviceTimeZone;
  // Candidates can suggest suitable times before reporting that no slot fits (D-139). Submit the
  // note with the answer in one step. If transmission fails,
  // restore the hidden card with the note intact (D-248).
  const noteDraft = useHeldDraft(`decision-slot-note:${decision.ref}`);
  const { value: availabilityNote, setValue: setAvailabilityNote } = noteDraft;
  const availabilityNoteId = useId();
  const intervals = availabilitySlots.map((slot) => ({
    startsAt: new Date(slot.startsAt),
    endsAt: new Date(slot.endsAt),
  }));
  const unfiltered = intervals.length === 0;
  // Only the availability filter hides slots that fall inside the minimum notice
  // period. Without availability slots, show every proposal.
  const boundary = leadTimeBoundary(
    new Date(),
    leadTime ?? DEFAULT_INTERVIEW_LEAD_TIME,
    effectiveTimeZone,
  );
  const fits = (slot: CandidateSlotDecision["slots"][number]) =>
    new Date(slot.startsAt).getTime() >= boundary.getTime() &&
    interviewSlotWithinAvailability(
      {
        startsAt: new Date(slot.startsAt),
        endsAt: slot.endsAt === null ? null : new Date(slot.endsAt),
      },
      intervals,
    );
  const shown = unfiltered ? [...decision.slots] : decision.slots.filter(fits);
  const heldCount = decision.slots.length - shown.length;
  const allSlotIds = decision.slots.map((slot) => slot.slotId);
  const slotLabel = (slot: CandidateSlotDecision["slots"][number]) =>
    formatSlotLabel(
      new Date(slot.startsAt),
      slot.endsAt === null ? null : new Date(slot.endsAt),
      effectiveTimeZone,
      locale,
      t("profile:editor.period.rangeSeparator"),
    );

  return (
    <div className="mt-3 space-y-2">
      {shown.length === 0 ? (
        <p className="text-body text-fg-muted" data-testid="decision-slots-none-fit">
          {t("card.slotsNoneFit")}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2" data-testid="decision-slot-options">
        {shown.map((slot) => (
          <Button
            key={slot.slotId}
            size="sm"
            intent="human-decision"
            className="wrap-anywhere"
            data-testid={`decision-slot-choose-${slot.slotId}`}
            onClick={() =>
              decide(
                {
                  kind: "slot",
                  slotOp: "choose",
                  chooseSlotId: slot.slotId,
                  declineSlotIds: allSlotIds.filter((id) => id !== slot.slotId),
                },
                {
                  decidedLabel: t("decided.slotChoose", { slot: slotLabel(slot) }),
                  undoFields: {
                    kind: "slot",
                    slotOp: "respond",
                    respondSlotId: slot.slotId,
                    response: "declined",
                  },
                  entersLog: CANDIDATE_ANSWER_ENTERS_LOG.slotChoose,
                },
              )
            }
          >
            {slotLabel(slot)}
          </Button>
        ))}
        {detailLink}
      </div>
      <div className="flex flex-col gap-2" data-testid="decision-slot-none-row">
        <label htmlFor={availabilityNoteId} className="text-fg text-sub">
          {t("card.availabilityNoteLabel")}
        </label>
        <Input
          id={availabilityNoteId}
          value={availabilityNote}
          maxLength={INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH}
          placeholder={t("card.availabilityNotePlaceholder")}
          data-testid="decision-slot-none-note"
          onChange={(event) => setAvailabilityNote(event.target.value)}
        />
        <p className="m-0 text-fg-faint text-sub">{t("card.availabilityNoteHelp")}</p>
        <div>
          <Button
            size="sm"
            data-testid="decision-slot-none"
            onClick={() => {
              const words = availabilityNote.trim();
              noteDraft.hold();
              decide(
                {
                  kind: "slot",
                  slotOp: "declineAll",
                  declineSlotIds: allSlotIds,
                  ...(words === "" ? {} : { availabilityNote: words }),
                },
                {
                  decidedLabel: t("decided.slotDeclineAll"),
                  entersLog: CANDIDATE_ANSWER_ENTERS_LOG.slotDeclineAll,
                  onSent: noteDraft.release,
                },
              );
            }}
          >
            {t("action.slotNoneFit")}
          </Button>
        </div>
      </div>
      {unfiltered ? (
        <p className="text-fg-faint text-sub" data-testid="decision-slots-unfiltered">
          {t("card.slotsUnfilteredNote")}{" "}
          <Link
            to="/calendar"
            // In the sentence, so it wraps with it: never the standalone box.
            className={cn("inline-link rounded-input px-1 text-sub", FOCUS_RING)}
          >
            {t("card.slotsAvailabilityLink")}
          </Link>
        </p>
      ) : heldCount > 0 ? (
        <p className="text-fg-faint text-sub" data-testid="decision-slots-held">
          {t("card.slotsHeldNote", { heldCount })}
        </p>
      ) : null}
    </div>
  );
}
