import { loadInterestPreviews } from "../interest-preview.server";
import { getDb, getOrgMembership } from "@matchwire/db";
import { decisionsMatchedPausedPoint } from "@matchwire/edition";
import {
  CANDIDACY_DECISION_NOTE_MAX_LENGTH,
  type DecidedRecord,
  type DocDecisionInput,
  EMPLOYER_DECIDE_KINDS,
  EMPLOYER_DECISION_KINDS,
  EMPLOYER_DECISION_UNDOABLE,
  type EmployerDecidedRecord,
  type EmployerDecision,
  type EmployerDecisionKind,
  INTEREST_NOTE_MAX_LENGTH,
  MESSAGE_BODY_MAX_LENGTH,
  UNANSWERED_PROFICIENCY_REF_PREFIX,
  unansweredQuestionSectionSchema,
} from "@matchwire/schema";
import {
  INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH,
  candidacyStateSchema,
  interviewSlotCandidateVerdictSchema,
  interviewSlotEmployerVerdictSchema,
  interviewSlotResponseSchema,
  matchDeclineReasonKindSchema,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  data,
  Link,
  redirect,
  type ShouldRevalidateFunction,
  useNavigate,
  useSearchParams,
} from "react-router";
import { z } from "zod";
import { candidateOnboardingLocation } from "../auth/return-to.server";
import { sectionLabels } from "../components/candidate-suggestions";
import { candidacyStateLabel } from "../components/candidacy-labels";
import { candidateErasedLabel } from "../components/message-labels";
import {
  DECISION_KIND_ORDER,
  type DecisionTab,
  decisionKindLabels,
  isDecisionKindTab,
} from "../components/candidate-journey-labels";
import { CANDIDATE_DECISIONS_PANEL_HOST } from "../components/candidate-decision-panel-host";
import {
  DecisionCard,
  type FactAnswerMaterial,
  useSettledFacts,
  useSettledProposals,
} from "../components/decision-card";
import { type DecisionUndoFields, requestDecisionUndo } from "../components/decision-undo";
import { InterviewCancelConfirm } from "../components/interview-cancel-confirm";
import { candidateDecisionDetailHref, candidateDecisionsHref } from "../lib/candidate-home";
import { type InPageTabMove, inPageMoveOptions, useInPageTabMove } from "../lib/in-page-move";
import { InPagePending } from "../components/in-page-lens";
import { clampPage, pageCountOf } from "../lib/page-param";
import { pageRailHeight } from "../lib/page-rail-height";
import { STAFF_DECISIONS_HREF, STAFF_HOME_HREF } from "../lib/staff-home";
import { decisionKey } from "../lib/decision-key";
import {
  IMPORT_FILE_FIELD,
  IMPORT_FILE_NAMES_FIELD,
  readImportFileNames,
} from "../lib/import-documents";
import { EmployerDecisionCard } from "../components/employer-decision-card";
import { getStaffTimeZone } from "../staff-availability.server";
import { FragmentPoint } from "../components/fragment-point";
import { DecisionCalendarHost } from "../components/decision-calendar-panel";
import { DecisionChatHost } from "../components/decision-chat-panel";
import { JobReferenceListHost } from "../components/job-reference-panel";
import { ListDetailPanel } from "../components/list-detail-panel";
import { panelOpenHref } from "../components/panel-params";
import { AppShell } from "../components/shell/app-shell";
import { ErrorFace } from "../components/shell/route-error";
import { Button } from "../components/ui/button";
import { Confirm } from "../components/ui/confirm";
import { EmptyState } from "../components/ui/empty-state";
import { PageHeader } from "../components/ui/page-header";
import { Pagination, PaginationRange } from "../components/ui/pagination";
import { StateChip } from "../components/ui/state-chip";
import { cn, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import { loadAvailabilityForDetail } from "../availability.server";
import { formatDate } from "../lib/intl-format";
import { formatZonedDateTime } from "../lib/zoned-time";
import { interestThreadDoors } from "../lib/interest-thread-doors";
import { shouldRevalidateIgnoringSelection } from "../lib/selection-revalidate";
import {
  LEAVING_CLASSES,
  STANDING_CLASSES,
  useVanishingEntries,
  useVisibleRefresh,
} from "../lib/vanishing";
import { isSettingsOnlyChange } from "../lib/settings-revalidate";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import {
  type CandidateDecisionResult,
  decideCandidateDecision,
  listOwnDecidedRecordsPage,
  type OwnDecidedRecord,
  listOwnDecisionsPage,
  listOwnDecisionsTop,
  loadMaterialAnswerMaterial,
  redraftMatchNote,
} from "../decisions.server";
import {
  type AdvanceVerdict,
  decideEmployerDecision,
  type EmployerDecisionInput,
  type EmployerDecisionResult,
  listStaffDecidedRecords,
  listStaffDecisionsPage,
  listStaffDecisionsTop,
  listStaffMatchedDecisions,
  loadDocDecisionAspects,
  loadStaffAdvanceVerdicts,
  type StaffDecidedRecord,
  type StaffDecidedRecordsPage,
} from "../employer-decisions.server";
import { employerDecisionKindLabels } from "../components/employer-journey-labels";
import { getInstance } from "../i18n/i18next.server";
import { parseAspectAnswerFields } from "../lib/aspect-answer-form";
import { requireFullStaff } from "../org.server";
import { handleRewriteField } from "../rewrite-action.server";
import { loadProfile } from "../profile.server";
import { loadConversationInbox } from "../conversations.server";
import { hasUnresolvedSummaryDraft } from "../import-tray.server";
import { resolveSuggestionSourceNames } from "../suggestions.server";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import { loadCandidateShellData, loadStaffShellData } from "../shell.server";
import { isStaffDecisionsRequest, rescueLegacyDecisionsUrl } from "../staff-decisions-path.server";
import { readRecordAsStaff } from "../staff-record-visibility.server";
import { requireStaffSession } from "../staff-session.server";
import { useSendFailed } from "../lib/use-send-failed";
import { keepThroughTimedReread } from "../lib/timed-reread";
import type { Route } from "./+types/decisions";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { isTransportFailed, guardTransport } from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * `?panel=` open/walk/close moves re-run no loader — the queue's
 * list stays as served while the panel walks it; submissions and every other
 * search change (tab, page, logPage) keep the default. The candidate branch
 * additionally hosts the settings modal (AppShell renders it for the
 * candidate realm), so a `?settings=`-only move re-runs no loader either — composed AFTER the
 * selection predicate so the ack-refresh
 * latch's identical-URL pass keeps its deferral.
 */
export const shouldRevalidate: ShouldRevalidateFunction = (args) => {
  // A send cut off before the verdict changed nothing on the server, and in
  // an outage the re-read would fail and replace the face (D-248).
  if (args.formMethod !== undefined && isTransportFailed(args.actionResult)) return false;
  const selectionVerdict = shouldRevalidateIgnoringSelection(args);
  if (selectionVerdict === false) return false;
  const isSettingsOnlyMove =
    args.formMethod === undefined &&
    args.currentUrl.href !== args.nextUrl.href &&
    isSettingsOnlyChange(args.currentUrl, args.nextUrl);
  if (isSettingsOnlyMove) {
    return false;
  }
  return selectionVerdict;
};

/**
 * The decisions surface of both realms, registered twice: the path names the
 * realm (ADR-0240, D-126) — `/decisions` is the candidate's and
 * `/org/decisions` is staff's, whatever sessions the browser holds. A browser
 * with only a staff session that opens `/decisions` is sent to `/org/decisions`.
 * Because the route sits outside realm layouts, it composes its shell and
 * candidate onboarding gate itself.
 *
 * Staff queue is flat, newest-first, ten per page. Logs are newest-first and
 * null actors remain unnamed. Undo appears only where a faithful inverse exists:
 * cancelling a confirmed schedule.
 *
 * All decision cards, including home and detail fetchers, POST to their own
 * realm's path, and the path selects the dispatcher. The kind vocabularies are
 * disjoint, so the other realm's kind is an invalid submission on either path;
 * existing domain writers remain the only writers.
 */

const PAGE_SIZE = 10;
/** Candidate page cap: a page reads every row up to its own last one. */
const MAX_PAGES = 10;
/** Decided records on the candidate right rail. */
const RAIL_RECORD_COUNT = 3;
/** One kind's tab on the candidate page — a standing kind of the canonical order. */
type DecisionKindTab = (typeof DECISION_KIND_ORDER)[number];
/** Staff read-model cap displayed ten records at a time. */
const STAFF_MAX_PAGES = 5;
/** Decided records on the staff right rail. */
const STAFF_RAIL_RECORD_COUNT = 5;
/** `YYYY-MM-DD` from a date input. */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const uuid = z.uuid();

/** Candidate decision boundary; invalid input returns 400 before dispatch. */
const decideSchema = z.union([
  // The proposal answer: one company's item is its terms row
  // (agreementId). A proposal on a job is answered on its match card.
  z.object({
    kind: z.literal("proposal"),
    organizationId: uuid,
    agreementId: uuid,
    answer: z.enum(["interested", "pass"]),
  }),
  z.object({
    kind: z.literal("agreement"),
    agreementId: uuid,
    answer: z.enum(["proceed", "decline"]),
  }),
  z.object({
    kind: z.literal("slot"),
    slotOp: z.literal("choose"),
    chooseSlotId: uuid,
    declineSlotIds: z.array(uuid),
  }),
  z.object({
    kind: z.literal("slot"),
    slotOp: z.literal("respond"),
    respondSlotId: uuid,
    response: interviewSlotResponseSchema,
  }),
  z.object({
    kind: z.literal("slot"),
    slotOp: z.literal("declineAll"),
    declineSlotIds: z.array(uuid).min(1),
    /** The time bands that suit the person (D-139): written with the FIRST slot's decline alone. */
    availabilityNote: z.string().max(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH).optional(),
  }),
  // The person's cancel of a confirmed interview (D-139): the room's
  // rail and the history row send it here as the terminal hand, with the
  // optional line of the time bands that suit them.
  z.object({
    kind: z.literal("slot"),
    slotOp: z.literal("cancel"),
    cancelSlotId: uuid,
    availabilityNote: z.string().max(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH).optional(),
  }),
  z.object({
    kind: z.literal("continue"),
    slotId: uuid,
    verdict: interviewSlotCandidateVerdictSchema,
  }),
  // The material answer: approve shares an existing shelf material
  // (`sourceId`) or the multipart `file` the action stages separately (the
  // file is not a text field). A subject's answer names
  // no material at all — the server reads the request row's own kind and
  // picks the share verb from it, so the boundary cannot tell the two apart
  // and requires nothing here; a material row missing its material is the
  // server's refusal.
  z.object({
    kind: z.literal("material"),
    requestId: uuid,
    decision: z.literal("approved"),
    sourceId: uuid.optional(),
  }),
  z.object({
    kind: z.literal("material"),
    requestId: uuid,
    decision: z.literal("rejected"),
  }),
  // The match card's answers (ADR-0235 §2): interested carries the person's
  // note (a blank box sends none — the action drops the empty string before
  // the choke's min(1)); passed carries only the job; undo names the answer
  // its toast is undoing, so a stale card (passed elsewhere, then interested
  // from this tab) never reopens the other answer.
  z.object({
    kind: z.literal("match"),
    jobId: uuid,
    answer: z.literal("interested"),
    note: z.string().trim().max(INTEREST_NOTE_MAX_LENGTH).optional(),
  }),
  z.object({
    kind: z.literal("match"),
    jobId: uuid,
    answer: z.literal("passed"),
  }),
  z.object({
    kind: z.literal("match"),
    jobId: uuid,
    answer: z.literal("undo"),
    undone: z.enum(["interested", "passed"]),
  }),
]);

/** `YYYY-MM-DD` from the timing decline's date input, resolved to a real Date at the boundary. */
const declineResumeAtSchema = z
  .string()
  .regex(DATE_PATTERN)
  .refine((value) => !Number.isNaN(new Date(value).getTime()));

/** The reasoned-decline acceptance fields both advance arms carry. */
const declineReasonShape = {
  declineKind: matchDeclineReasonKindSchema.optional(),
  declineNote: z.string().optional(),
  declineResumeAt: declineResumeAtSchema.optional(),
};

function isRealDate(value: string) {
  return !Number.isNaN(new Date(value).getTime());
}

/** Staff decision boundary used to dispatch existing domain verbs. */
const staffDecideSchema = z.union([
  z.object({
    kind: z.literal("advance"),
    candidacyId: uuid,
    to: candidacyStateSchema,
    ...declineReasonShape,
  }),
  z.object({
    kind: z.literal("advance"),
    verdictOp: z.literal("record"),
    slotId: uuid,
    verdict: interviewSlotEmployerVerdictSchema,
    ...declineReasonShape,
  }),
  // Hire registration: converted requires its date input, so the
  // boundary refuses a malformed date before the seam is reached.
  z.object({
    kind: z.literal("advance"),
    hireOp: z.literal("register"),
    candidacyId: uuid,
    startDate: z
      .string()
      .regex(DATE_PATTERN)
      .refine((value) => isRealDate(value)),
  }),
  z.object({
    kind: z.literal("schedule"),
    scheduleOp: z.enum(["confirm", "cancel"]),
    slotId: uuid,
  }),
  // Reproposal is candidacy-scoped because it cancels all proposed slots as one decision.
  z.object({
    kind: z.literal("schedule"),
    scheduleOp: z.literal("repropose"),
    candidacyId: uuid,
  }),
  // The no-schedule shape's Decline (D-139): the same reasoned decline
  // the advance card posts, under the schedule kind's own op so the wire says
  // which card decided; the seam composes the same terminal transition.
  z.object({
    kind: z.literal("schedule"),
    scheduleOp: z.literal("decline"),
    candidacyId: uuid,
    ...declineReasonShape,
  }),
  // The inline reply: the body's emptiness and ceiling are
  // judged below with the thread page's own wording (trim first, then the
  // typed `reply_body_too_long`). The boundary ceiling here is only the
  // raw body's: twice the message ceiling leaves room for the whitespace
  // trim removes, and anything past it is a forged submission, never the
  // form's (its textarea caps at the message ceiling).
  z.object({
    kind: z.literal("reply"),
    threadId: uuid,
    body: z.string().max(MESSAGE_BODY_MAX_LENGTH * 2),
  }),
  // The matched candidate's Decline action and its undo: the ref is
  // the card's row (a match card or an interest row); the seam resolves it.
  z.object({
    kind: z.literal("matched"),
    op: z.enum(["pass", "undo-pass"]),
    ref: uuid,
  }),
]);

/** The staff realm's decide words — pinned disjoint from the candidate realm's in `packages/schema`. */
const STAFF_DECIDE_KINDS = new Set<string>(EMPLOYER_DECIDE_KINDS);

type StaffDecide = z.infer<typeof staffDecideSchema>;

/** The arms that MAY carry the reasoned-decline fields: advance, and the schedule kind's decline. */
type StaffAdvanceWithDecline = Extract<StaffDecide, { declineKind?: unknown }>;

function hasDeclineFields(input: StaffAdvanceWithDecline) {
  return (
    input.declineKind !== undefined ||
    input.declineNote !== undefined ||
    input.declineResumeAt !== undefined
  );
}

/**
 * The kind-specific decline requirements, enforced at the HTTP boundary while the choke
 * re-validates as the backstop: a declining
 * submission needs its reason kind, `company_unfit` its non-blank note,
 * `timing_not_now` its resume date — and decline fields on a NON-declining
 * submission are a caller bug, never silently ignored (the seam's
 * DeclineInputError posture). Returns the typed refusal, or null when valid.
 */
function declineReasonRefusal(
  input: StaffAdvanceWithDecline,
  declining: boolean,
):
  | "decline_reason_required"
  | "decline_note_required"
  | "decline_resume_at_required"
  | "invalid_submission"
  | null {
  if (!declining) {
    return hasDeclineFields(input) ? "invalid_submission" : null;
  }
  if (input.declineKind === undefined) return "decline_reason_required";
  if (input.declineKind === "company_unfit" && (input.declineNote ?? "").trim() === "") {
    return "decline_note_required";
  }
  if (input.declineKind === "timing_not_now" && input.declineResumeAt === undefined) {
    return "decline_resume_at_required";
  }
  if (input.declineKind !== "timing_not_now" && input.declineResumeAt !== undefined) {
    return "invalid_submission";
  }
  return null;
}

async function runDecide(
  request: Request,
  input: z.infer<typeof decideSchema>,
  file: { name: string; content: File } | null,
): Promise<CandidateDecisionResult> {
  if (input.kind === "material") {
    if (input.decision === "rejected") {
      return await decideCandidateDecision(request, {
        kind: "material",
        requestId: input.requestId,
        decision: "rejected",
      });
    }
    return await decideCandidateDecision(request, {
      kind: "material",
      requestId: input.requestId,
      decision: "approved",
      ...(input.sourceId !== undefined && { sourceId: input.sourceId }),
      // The profile route's register-imports transport: the registration
      // reads the file when it stores it.
      ...(file !== null && {
        file: {
          name: file.name,
          size: file.content.size,
          read: async () => new Uint8Array(await file.content.arrayBuffer()),
        },
      }),
    });
  }
  if (input.kind === "proposal") {
    return await decideCandidateDecision(request, {
      kind: "proposal",
      organizationId: input.organizationId,
      agreementId: input.agreementId,
      answer: input.answer,
    });
  }
  if (input.kind === "agreement") {
    return await decideCandidateDecision(request, {
      kind: "agreement",
      agreementId: input.agreementId,
      answer: input.answer,
    });
  }
  if (input.kind === "continue") {
    return await decideCandidateDecision(request, {
      kind: "continue",
      slotId: input.slotId,
      verdict: input.verdict,
    });
  }
  if (input.kind === "match") {
    return await decideCandidateDecision(
      request,
      input.answer === "interested"
        ? {
            kind: "match",
            jobId: input.jobId,
            answer: "interested",
            ...(input.note !== undefined && input.note !== "" && { note: input.note }),
          }
        : input.answer === "passed"
          ? { kind: "match", jobId: input.jobId, answer: "passed" }
          : { kind: "match", jobId: input.jobId, answer: "undo", undone: input.undone },
    );
  }
  // Slot choice is candidacy-scoped: accept one and decline every unanswered
  // alternative. Responses are independent latest-wins records, so a partial
  // refusal does not invalidate already recorded responses.
  if (input.slotOp === "respond") {
    return await decideCandidateDecision(request, {
      kind: "slot",
      slotId: input.respondSlotId,
      response: input.response,
    });
  }
  if (input.slotOp === "cancel") {
    return await decideCandidateDecision(request, {
      kind: "interviewCancel",
      slotId: input.cancelSlotId,
      ...(input.availabilityNote !== undefined && { availabilityNote: input.availabilityNote }),
    });
  }
  if (input.slotOp === "choose") {
    const accepted = await decideCandidateDecision(request, {
      kind: "slot",
      slotId: input.chooseSlotId,
      response: "accepted",
    });
    if ("refused" in accepted) return accepted;
    for (const slotId of input.declineSlotIds) {
      if (slotId === input.chooseSlotId) continue;
      const declined = await decideCandidateDecision(request, {
        kind: "slot",
        slotId,
        response: "declined",
      });
      // A concurrently cancelled alternative may refuse decline with zero writes.
      // The selected acceptance remains authoritative; alternatives are cleanup.
      void declined;
    }
    return { ok: true };
  }
  // If no time works, decline every proposed slot. Attach the reply to the first
  // slot's decline alone (the card lists them by start) — one conversion,
  // one quote in the company's room (D-139).
  for (const [index, slotId] of input.declineSlotIds.entries()) {
    const declined = await decideCandidateDecision(request, {
      kind: "slot",
      slotId,
      response: "declined",
      ...(index === 0 &&
        input.availabilityNote !== undefined && { availabilityNote: input.availabilityNote }),
    });
    if ("refused" in declined) return declined;
  }
  return { ok: true };
}

function trimmedDecidingNote(form: FormData) {
  const raw = form.get("decidingNote");
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed;
}

/**
 * Staff kinds dispatch only after boundary validation. Full-staff
 * authorization protects advance and schedule. Server authorization, not link
 * visibility, is the access-control boundary.
 */
async function staffAction(
  request: Request,
  form: FormData,
  routerContext: Route.ActionArgs["context"],
) {
  const session = await requireFullStaff(request, routerContext);
  const parsed = staffDecideSchema.safeParse({
    kind: form.get("kind"),
    candidacyId: form.get("candidacyId") ?? undefined,
    to: form.get("to") ?? undefined,
    verdictOp: form.get("verdictOp") ?? undefined,
    verdict: form.get("verdict") ?? undefined,
    hireOp: form.get("hireOp") ?? undefined,
    startDate: form.get("startDate") ?? undefined,
    scheduleOp: form.get("scheduleOp") ?? undefined,
    slotId: form.get("slotId") ?? undefined,
    declineKind: form.get("declineKind") ?? undefined,
    declineNote: form.get("declineNote") ?? undefined,
    declineResumeAt: form.get("declineResumeAt") ?? undefined,
    threadId: form.get("threadId") ?? undefined,
    body: form.get("body") ?? undefined,
    op: form.get("op") ?? undefined,
    ref: form.get("ref") ?? undefined,
  });
  if (!parsed.success) {
    return data({ refused: "invalid_submission" as const }, { status: 400 });
  }
  let input: EmployerDecisionInput = parsed.data;
  if (parsed.data.kind === "reply") {
    // The thread page's boundary, verbatim (message-thread.tsx): a
    // whitespace-only body never reaches the write seam, and an over-ceiling
    // body is rejected, never truncated (ADR-0153).
    const trimmed = parsed.data.body.trim();
    if (trimmed === "") {
      return data({ refused: "reply_body_required" as const }, { status: 400 });
    }
    if (trimmed.length > MESSAGE_BODY_MAX_LENGTH) {
      return data({ refused: "reply_body_too_long" as const }, { status: 400 });
    }
    input = { kind: "reply", threadId: parsed.data.threadId, body: trimmed };
  }
  if (
    (parsed.data.kind === "advance" && !("hireOp" in parsed.data)) ||
    (parsed.data.kind === "schedule" && parsed.data.scheduleOp === "decline")
  ) {
    // The reasoned decline: kind-required fields at the boundary,
    // resolved into the ONE decline input shape the seam composes atomically.
    // The schedule kind's decline always declines.
    const declining =
      parsed.data.kind === "schedule"
        ? true
        : "verdictOp" in parsed.data
          ? parsed.data.verdict === "declined"
          : parsed.data.to === "declined";
    const refusal = declineReasonRefusal(parsed.data, declining);
    if (refusal !== null) {
      return data({ refused: refusal }, { status: 400 });
    }
    const { declineKind, declineNote, declineResumeAt, ...rest } = parsed.data;
    const note = declineNote?.trim() ?? "";
    input = {
      ...rest,
      ...(declineKind !== undefined && {
        decline: {
          kind: declineKind,
          ...(note !== "" && { note }),
          ...(declineResumeAt !== undefined && { resumeAt: new Date(declineResumeAt) }),
        },
      }),
    };
  }
  if (
    input.kind === "advance" &&
    !("verdictOp" in input) &&
    !("hireOp" in input) &&
    (input.to === "screening_passed" || input.to === "declined") &&
    form.get("docStage") === "1"
  ) {
    // The doc-stage recording: the SERVER's own doc-lane
    // definitions drive the parse — the client never declares the form's
    // shape — and the parsed wire rides the decision into the choke, where
    // the required block and the snapshot write live. The `docStage` marker
    // is the judgment card's; without it nothing is attached, and the choke
    // still fails closed on a required lane.
    // The record is read as the session person (ADR-0149): a record on a job
    // they cannot see defines no form here, exactly as a reference nothing holds.
    const record = await readRecordAsStaff(
      { organizationId: session.organizationId },
      session.personId,
      { candidacyId: input.candidacyId },
    );
    const jobId = record?.jobId ?? null;
    const aspects = jobId === null ? [] : await loadDocDecisionAspects(session, jobId);
    const answered = parseAspectAnswerFields(form, aspects);
    if (answered === null) {
      return data({ refused: "invalid_submission" as const }, { status: 400 });
    }
    const notes: Pick<DocDecisionInput, "decidingNote" | "handoffNote"> = {};
    for (const key of ["decidingNote", "handoffNote"] as const) {
      const raw = form.get(key);
      const trimmed = typeof raw === "string" ? raw.trim() : "";
      // The textarea caps at the ceiling; anything past it is a forged post.
      if (trimmed.length > CANDIDACY_DECISION_NOTE_MAX_LENGTH) {
        return data({ refused: "invalid_submission" as const }, { status: 400 });
      }
      if (trimmed !== "") notes[key] = trimmed;
    }
    input = { ...input, docDecision: { ...answered, ...notes } };
  }
  if (input.kind === "advance" && "verdictOp" in input && form.get("interviewStage") === "1") {
    // The interview-stage recording: the deciding factor rides BOTH verdict
    // verbs into the choke, where the trim/ceiling rules and the ledger
    // write live. The `interviewStage` marker is the judgment card's;
    // without it nothing is attached — a blank note attaches nothing either
    // (the ledger stores no blank entries).
    const trimmed = trimmedDecidingNote(form);
    // The textarea caps at the ceiling; anything past it is a forged post.
    if (trimmed.length > CANDIDACY_DECISION_NOTE_MAX_LENGTH) {
      return data({ refused: "invalid_submission" as const }, { status: 400 });
    }
    if (trimmed !== "") {
      input = { ...input, interviewDecision: { decidingNote: trimmed } };
    }
  }
  const result: EmployerDecisionResult = await decideEmployerDecision(session, input);
  if ("refused" in result) {
    return data(result, { status: 400 });
  }
  return result;
}

function parseDecideForm(form: FormData) {
  const rawNote = form.get("note");
  const rawAvailabilityNote = form.get("availabilityNote");
  const parsed = decideSchema.safeParse({
    kind: form.get("kind"),
    slotOp: form.get("slotOp") ?? undefined,
    chooseSlotId: form.get("chooseSlotId") ?? undefined,
    cancelSlotId: form.get("cancelSlotId") ?? undefined,
    // The time bands that suit the person: a blank line is nothing said.
    availabilityNote:
      typeof rawAvailabilityNote === "string" && rawAvailabilityNote.trim() !== ""
        ? rawAvailabilityNote
        : undefined,
    respondSlotId: form.get("respondSlotId") ?? undefined,
    response: form.get("response") ?? undefined,
    declineSlotIds: form.getAll("declineSlotIds"),
    slotId: form.get("slotId") ?? undefined,
    verdict: form.get("verdict") ?? undefined,
    organizationId: form.get("organizationId") ?? undefined,
    jobId: form.get("jobId") ?? undefined,
    agreementId: form.get("agreementId") ?? undefined,
    answer: form.get("answer") ?? undefined,
    // The match card's note: a blank box is no note at all (the choke's min(1)).
    note: typeof rawNote === "string" && rawNote.trim() !== "" ? rawNote : undefined,
    undone: form.get("undone") ?? undefined,
    requestId: form.get("requestId") ?? undefined,
    decision: form.get("decision") ?? undefined,
    sourceId: form.get("sourceId") ?? undefined,
  });
  return parsed;
}

export async function action({ request, context }: Route.ActionArgs) {
  // `/org/decisions` names its realm by path (D-126): the staff
  // gate, the staff verbs and the staff kinds only. The candidate realm's
  // verbs (`redraft`, a candidate-kind `decide`) are refused, never forked on.
  // `/decisions` is the candidate's the same way: a staff-only
  // browser's stale POST is sent to the staff surface before any gate.
  const staffPath = isStaffDecisionsRequest(request);
  if (!staffPath) {
    await rescueLegacyDecisionsUrl(request);
    // Before the body is read: this route takes a document, and only a
    // signed-in person's upload is read into memory at all. Every candidate
    // verb below asks for this same session again.
    await requireCandidateSession(request);
  }
  const form = await request.formData();
  if (staffPath) {
    const op = form.get("_action");
    const kind = form.get("kind");
    const staffDecide = op === "decide" && typeof kind === "string" && STAFF_DECIDE_KINDS.has(kind);
    if (op !== "rewrite-field" && !staffDecide) {
      return data({ refused: "invalid_submission" as const }, { status: 400 });
    }
  }
  if (form.get("_action") === "rewrite-field") {
    const { t } = getInstance(context);
    if (staffPath) {
      // The reply composer's Polish — behind the staff gate this
      // route already owns, like every other consuming route (ADR-0098: the
      // handler runs only after a realm gate). Persists nothing.
      const session = await requireFullStaff(request, context);
      return handleRewriteField(form, {
        rateLimitKey: `${session.organizationId}:${session.personId}`,
        t,
      });
    }
    // The match card's note (ADR-0235 §2): the person's own Polish, the
    // profile's seam and words, under the candidate gate. Persists nothing.
    const session = await requireCandidateSession(request);
    return handleRewriteField(form, { rateLimitKey: `candidate:${session.personId}`, t });
  }
  if (form.get("_action") === "redraft") {
    // Create draft (ADR-0235 §2, D-115): write the card's draft as the person,
    // under the rewrite seam's rate limit; the box takes the answer, and the
    // card's draft column keeps it for the next visit.
    const { t } = getInstance(context);
    const session = await requireCandidateSession(request);
    const jobId = form.get("jobId");
    if (typeof jobId !== "string" || !uuid.safeParse(jobId).success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await redraftMatchNote(session, { jobId });
    if ("refused" in result) {
      return result.refused === "rate_limited"
        ? data({ error: t("rewrite:rateLimited") }, { status: 429 })
        : data({ error: t("decisions:refusal.no_open_card") }, { status: 400 });
    }
    return { ok: true as const, draft: result.draft };
  }
  if (form.get("_action") !== "decide") {
    return data({ refused: "invalid_submission" as const }, { status: 400 });
  }
  // The path selects the dispatcher. A staff kind posted to `/decisions` is
  // outside the candidate vocabulary, so the parse below answers it with 400.
  if (staffPath) return await staffAction(request, form, context);
  const parsed = parseDecideForm(form);
  if (!parsed.success) {
    return data({ refused: "invalid_submission" as const }, { status: 400 });
  }
  // A file's name is the one the `fileNames` field states for it; the part's
  // header name only tells a file from an empty input. A submission whose
  // names do not pair with its files — or that carries more than the one file
  // a card sends — is refused, never guessed at.
  const files = form
    .getAll(IMPORT_FILE_FIELD)
    .filter((value): value is File => value instanceof File && value.name !== "");
  const stated = form.getAll(IMPORT_FILE_NAMES_FIELD);
  const [onlyStated] = stated;
  const names =
    stated.length > 1 || files.length > 1 || onlyStated instanceof File
      ? null
      : readImportFileNames(onlyStated, files.length);
  if (names === null) {
    return data({ refused: "invalid_submission" as const }, { status: 400 });
  }
  const [content] = files;
  const [name] = names;
  const file = content !== undefined && name !== undefined ? { name, content } : null;
  const result = await runDecide(request, parsed.data, file);
  if ("refused" in result) {
    return data(result, { status: 400 });
  }
  return result;
}

/** The staff page's kind tabs are the kind vocabulary itself; a stray `?tab=` value falls to the default tab. */
function isStaffKindTab(value: string | null): value is EmployerDecisionKind {
  return value !== null && (EMPLOYER_DECISION_KINDS as readonly string[]).includes(value);
}

/**
 * Pages one kind's tab (D-087 — the candidate page's shape): the
 * counts come from the per-kind top read, whose predicates the shell badge
 * shares, so the tabs' numbers sum to the badge by construction.
 */
async function staffLoader(request: Request, url: URL, routerContext: Route.LoaderArgs["context"]) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(routerContext);
  // The session gate asks the session only, and this page hands out hiring
  // data, so the roster row is read before any decision is (ADR-0185). Any
  // role on the roster passes — an evaluator's requests are their decisions.
  const membership = await getOrgMembership(
    getDb(),
    { organizationId: session.organizationId },
    { personId: session.personId },
  );
  const shell = await loadStaffShellData(session);
  if (membership === null) {
    // Answered, not thrown: the route sits outside the staff layout and
    // draws its own shell, so a thrown 403 would land on the root boundary
    // without one. The answer carries the shell and the refusal alone.
    return data(
      {
        realm: "staff-refused" as const,
        metaTitle: t("common:forbidden.metaTitle"),
        shell,
        message: t("org:forbidden.notOrgMember"),
      },
      { status: 403 },
    );
  }
  const requestedTab = url.searchParams.get("tab");

  // The canonical kind order is also the exhaustive count registry; the
  // counts are the tabs' own numbers (D-087: the page says no total). A
  // count-only read — the matched tab records its exposure on its own page.
  // At zero credit (ADR-0133, D-136 (2)) the matched kind is not read: its
  // tab stands without a count and holds the paused sentence.
  const top = await listStaffDecisionsTop(session, {
    perKind: 1,
    exposure: false,
    matchingPaused: shell.matchingPaused,
  });
  const counts = Object.fromEntries(
    EMPLOYER_DECISION_KINDS.map((kind) => [kind, top[kind].totalCount]),
  ) as Record<EmployerDecisionKind, number>;
  const standingKinds = EMPLOYER_DECISION_KINDS.filter(
    (kind) => counts[kind] > 0 || (kind === "matched" && shell.matchingPaused),
  );
  // The open tab (R2): the URL's kind — kept even at zero, so a tab the
  // person just emptied stays until they leave — else the first standing
  // kind (`?tab=queue`, the retired mixed queue's address, lands there too),
  // else the history when asked for, else nothing (the empty state). An
  // evaluator has no history face (D-191): for them `?tab=log` is a stray
  // value and falls to the default like any unknown `?tab=`.
  const tab: EmployerDecisionKind | "log" | null =
    requestedTab === "log" && !shell.isEvaluator
      ? "log"
      : isStaffKindTab(requestedTab)
        ? requestedTab
        : (standingKinds[0] ?? null);
  const kind = tab === null || tab === "log" ? null : tab;
  const kindTotal = kind === null ? 0 : counts[kind];
  const pageCount = pageCountOf(kindTotal, PAGE_SIZE, STAFF_MAX_PAGES);
  const page = clampPage(url.searchParams.get("page"), pageCount);
  const start = (page - 1) * PAGE_SIZE;

  // The tab's window: the supplied kinds read every row up to the page's
  // last one and show the end; the matched kind has no arrival order and
  // pages by offset, its shown slice recording exposure (R8).
  let entries: EmployerDecision[] = [];
  if (kind === "matched" && !shell.matchingPaused && kindTotal > 0) {
    entries = (await listStaffMatchedDecisions(session, { offset: start, limit: PAGE_SIZE }))
      .entries;
  } else if (kind !== null && kindTotal > 0) {
    const queuePage = await listStaffDecisionsPage(session, { limit: page * PAGE_SIZE, kind });
    // Defensively deduplicate each page by kind and reference.
    const seen = new Set<string>();
    entries = queuePage.entries.slice(start, start + PAGE_SIZE).filter((entry) => {
      const key = `${entry.kind}:${entry.ref}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  // The advance cards' verdict material — computed for the SHOWN
  // page only, server-folded, verdict words only on the wire.
  const advanceVerdicts = await loadStaffAdvanceVerdicts(session, entries);

  // The log overfetches up to the requested page, then lands on the last page
  // the read's own total implies. The rail reuses the first five records from
  // the same source.
  const requestedLogPage =
    tab === "log" ? clampPage(url.searchParams.get("logPage"), STAFF_MAX_PAGES) : 1;
  // The record surface is the team's (ADR-0091, D-191): an evaluator's page
  // never reads it — neither for the log nor for the rail.
  const decided: StaffDecidedRecordsPage = shell.isEvaluator
    ? { entries: [], total: 0 }
    : await listStaffDecidedRecords(session, {
        limit: tab === "log" ? requestedLogPage * PAGE_SIZE : STAFF_RAIL_RECORD_COUNT,
      });
  const logPageCount = pageCountOf(decided.total, PAGE_SIZE, STAFF_MAX_PAGES);
  const logPage = Math.min(requestedLogPage, logPageCount);
  const logStart = (logPage - 1) * PAGE_SIZE;
  const logEntries = tab === "log" ? decided.entries.slice(logStart, logStart + PAGE_SIZE) : [];
  const railRecords = decided.entries.slice(0, STAFF_RAIL_RECORD_COUNT);
  // The person's saved zone (null = the device's): the schedule cards read
  // their slots in the same zone the candidacy room and the thread do.
  const timeZone = await getStaffTimeZone(session.personId);

  return {
    realm: "staff" as const,
    metaTitle: t("staffDecisions:metaTitle"),
    shell,
    tab,
    timeZone,
    // The tabs that stand, in the canonical order, plus the open one when
    // the person emptied it on this visit (R2: it stays until they leave).
    tabs:
      kind === null || standingKinds.includes(kind)
        ? standingKinds
        : EMPLOYER_DECISION_KINDS.filter((each) => each === kind || standingKinds.includes(each)),
    counts,
    matchingPaused: shell.matchingPaused,
    kindTotal,
    page,
    pageCount,
    entries,
    advanceVerdicts,
    logEntries,
    logPage,
    logPageCount,
    logTotal: decided.total,
    railRecords,
  };
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const url = new URL(request.url);
  // The path names the realm: `/org/decisions` is the staff arm, `/decisions` the candidate's.
  if (isStaffDecisionsRequest(request)) return await staffLoader(request, url, context);
  await rescueLegacyDecisionsUrl(request);

  const session = await requireCandidateSession(request);
  // This route sits outside the candidate layout, so repeat its erased-person
  // sign-out and incomplete-onboarding gates.
  const shell = await loadCandidateShellData(session);
  if (shell === null) {
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  if (!shell.onboarded) {
    throw redirect(candidateOnboardingLocation(request));
  }
  const { t } = getInstance(context);
  const requestedTab = url.searchParams.get("tab");

  // The canonical kind order is also the exhaustive count registry; adding a
  // kind cannot silently omit it from a tab as `continue` once was. The
  // counts are the tabs' own numbers (D-087: the page says no total).
  const top = await listOwnDecisionsTop(request, { perKind: 1 });
  const counts = Object.fromEntries(
    DECISION_KIND_ORDER.map((kind) => [kind, top[kind].totalCount]),
  ) as Record<DecisionKindTab, number>;
  const standingKinds = DECISION_KIND_ORDER.filter((kind) => counts[kind] > 0);
  // The open tab (R2): the URL's kind — kept even at zero, so a tab the
  // person just emptied stays until they leave — else the first standing
  // kind, else the history when asked for, else nothing (the empty state).
  const tab: DecisionTab | null =
    requestedTab === "log"
      ? "log"
      : isDecisionKindTab(requestedTab)
        ? requestedTab
        : (standingKinds[0] ?? null);
  const kind = tab === null || tab === "log" ? null : tab;
  const kindTotal = kind === null ? 0 : counts[kind];
  const pageCount = Math.max(1, Math.min(Math.ceil(kindTotal / PAGE_SIZE), MAX_PAGES));
  const page = clampPage(url.searchParams.get("page"), pageCount);

  const queuePage =
    kind === null || kindTotal === 0
      ? { entries: [] }
      : await listOwnDecisionsPage(request, { limit: page * PAGE_SIZE, kind });
  const start = (page - 1) * PAGE_SIZE;
  // Defensively deduplicate page entries by (kind, ref).
  const seen = new Set<string>();
  const entries = queuePage.entries.slice(start, start + PAGE_SIZE).filter((entry) => {
    const key = `${entry.kind}:${entry.ref}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // The candidate log reads page × size rows in one overfetch (the cap keeps
  // the read inside the limit's range) and that same read carries the log's
  // total, so the requested page is rounded twice: by the cap before the read,
  // by the total after it (past the end → the last page, the one rule of every
  // numbered pager). The rail reuses the first three records.
  const requestedLogPage =
    tab === "log" ? clampPage(url.searchParams.get("logPage"), MAX_PAGES) : 1;
  const decided = await listOwnDecidedRecordsPage(request, {
    limit: tab === "log" ? requestedLogPage * PAGE_SIZE : RAIL_RECORD_COUNT,
  });
  const logPageCount = pageCountOf(decided.total, PAGE_SIZE, MAX_PAGES);
  const logPage = Math.min(requestedLogPage, logPageCount);
  const logStart = (logPage - 1) * PAGE_SIZE;
  const logEntries = tab === "log" ? decided.entries.slice(logStart, logStart + PAGE_SIZE) : [];
  const railRecords = decided.entries.slice(0, RAIL_RECORD_COUNT);

  const availability = entries.some((entry) => entry.kind === "slot")
    ? await loadAvailabilityForDetail(session.personId)
    : { slots: [], timeZone: null, leadTime: null };

  // The material cards' picker shelf + delegation boundary —
  // one read, only when a material card is on the page.
  const materialAnswer = entries.some((entry) => entry.kind === "material")
    ? await loadMaterialAnswerMaterial(request)
    : null;

  const { mutualOpensByOrganization, interestPreviews } = await loadInterestPreviews(
    session.personId,
    entries.flatMap((entry) => (entry.kind === "match" ? [entry.organizationId] : [])),
    entries.flatMap((entry) => (entry.kind === "proposal" ? [entry.ref] : [])),
  );

  // An interest record's door is the pair's chat, when one stands (it opens
  // on the mutual transition). Synthesized application-interest rows and
  // pairs that never became mutual have no chat and show no door.
  let interestThreadByJob: Record<string, string> = {};
  if (tab === "log" && logEntries.some((entry) => entry.recordType === "interest")) {
    const inbox = await loadConversationInbox(session.personId);
    // One chat per company: every job the chat has had as a topic points at
    // the same thread, so a record on an earlier topic keeps its door.
    interestThreadByJob = interestThreadDoors(inbox);
  }

  // The fact cards' material: the source line's names, and the
  // inline-append inputs read off the profile — loaded only when a fact
  // card is on the page.
  const factSuggestions = entries.flatMap((entry) =>
    entry.kind === "fact" ? [entry.suggestion] : [],
  );
  const [profile, factSourceNames] = await Promise.all([
    factSuggestions.length > 0 ? loadProfile(session.personId) : Promise.resolve(null),
    resolveSuggestionSourceNames(session.personId, factSuggestions),
  ]);
  const hasSummaryDraft =
    profile !== null &&
    factSuggestions.some((suggestion) => suggestion.target.sectionId === "basics")
      ? await hasUnresolvedSummaryDraft(session.personId, profile.resume)
      : false;

  return {
    realm: "candidate" as const,
    metaTitle: t("decisions:metaTitle"),
    shell,
    tab,
    // The match round's one line (R3): only the read that closed a round
    // carries it — this loader, revalidated by the last answer.
    matchRoundNote: top.matchRoundNote,
    // The tabs that stand, in the canonical order, plus the open one when
    // the person emptied it on this visit (R2: it stays until they leave).
    tabs:
      kind === null || standingKinds.includes(kind)
        ? standingKinds
        : DECISION_KIND_ORDER.filter((each) => each === kind || counts[each] > 0),
    counts,
    kindTotal,
    page,
    pageCount,
    entries,
    logEntries,
    logPage,
    logPageCount,
    logTotal: decided.total,
    railRecords,
    availabilitySlots: availability.slots,
    timeZone: availability.timeZone,
    leadTime: availability.leadTime,
    materialAnswer,
    mutualOpensByOrganization,
    interestPreviews,
    interestThreadByJob,
    factSourceNames,
    hasWorkEntry: (profile?.resume.work?.length ?? 0) > 0,
    hasSummaryDraft,
  };
}

const LINK_CLASSES = STANDALONE_LINK_CLASSES;

/**
 * Builds compensating action input and copy: a slot reselects. An interest
 * record carries none — its chat stands only after the pair became
 * mutual, and a mutual pair is fixed (D-059), so the hand could never succeed;
 * the match card's few seconds of undo is its own path. Literal translation
 * keys keep extraction complete.
 */
function compensationFor(
  t: TFunction,
  record: OwnDecidedRecord,
): { fields: DecisionUndoFields; label: string } | null {
  // The re-response is the PROPOSED slot's hand alone (D-139): a confirmed
  // slot takes no response — its hand is the person's cancel, drawn by
  // `DecidedRecordRow` itself — and a cancelled one keeps its line as a fact.
  if (record.recordType !== "slot" || record.slotStatus !== "proposed") {
    return null;
  }
  return {
    fields: {
      kind: "slot",
      slotOp: "respond",
      respondSlotId: record.ref,
      response: record.outcome === "accepted" ? "declined" : "accepted",
    },
    label:
      record.outcome === "accepted" ? t("decisions:log.slotUndo") : t("decisions:log.slotRechoose"),
  };
}

// Describe what was decided instead of rendering a status chip. The sentence
// vocabulary is closed over recordType × outcome; enumerate each t() call
// because the i18n extractor cannot discover dynamic keys.
function recordSentence(
  t: TFunction,
  record: DecidedRecord,
  slotLabel: (startsAt: Date) => string,
): string {
  // When the organization record is gone, use honest fallback copy rather than
  // interpolating an empty company name.
  const company = record.subject.companyName || t("decisions:log.companyGone");
  switch (record.recordType) {
    case "slot":
      return record.outcome === "accepted"
        ? t("decisions:log.sentenceSlotAccepted", { company })
        : t("decisions:log.sentenceSlotDeclined", { company });
    case "interview":
      // The person's own cancellation of a confirmed interview (D-139): the
      // line names the slot it cancelled, beside the confirmation's own line.
      return t("decisions:log.sentenceInterviewCancelled", {
        company,
        slot: slotLabel(new Date(record.interviewStartsAt)),
      });
    case "interest":
      // The person's interested that answered a company's proposal names
      // the proposal; a pass never enters the log at all.
      return record.outcome === "interested"
        ? record.via === "proposal"
          ? t("decisions:log.sentenceProposalInterested", { company })
          : t("decisions:log.sentenceInterested", { company })
        : t("decisions:log.sentenceWithdrawn", { company });
    case "apply":
      // The company's first interview proposal starts selection. Older rows
      // can record a direct application. A candidacy opened only to end the
      // relationship has no `apply` row. Withdrawal has its own `continue` row.
      return t("decisions:log.sentenceApplied", { company });
    case "continue":
      // The person's own withdrawal from the selection — the terminal
      // decision (ADR-0138), one sentence, paired with the apply line.
      return t("decisions:log.sentenceCandidacyWithdrawn", { company });
    case "mutual":
      // A company's proposal completed the pair the person had already said
      // interested to: the mutual fact's own line.
      return t("decisions:log.sentenceMutual", { company });
    case "agreement":
      // The one sentence history keeps of an agreement (ADR-0229): the
      // person proceeded, and the agreement is independent of any posting —
      // recorded in the chat, or proposed as terms independent of any job
      // posting and answered interested.
      return record.via === "proposal"
        ? t("decisions:log.sentenceTermsProposalInterested", { company })
        : t("decisions:log.sentenceAgreementProceed", { company });
    case "fact": {
      // A profile fact request's answer: the fact is named by its
      // kind (the proficiency fact by the skill's normalized name, which is
      // all the row carries); written / none / later are the three faces.
      const fact = factRecordName(t, record);
      return record.outcome === "written"
        ? t("decisions:log.sentenceFactWritten", { fact })
        : record.outcome === "none"
          ? t("decisions:log.sentenceFactNone", { fact })
          : t("decisions:log.sentenceFactLater", { fact });
    }
  }
}

/** The fact a log row names — one catalog line per fact kind; enumerated so the extractor sees every key. */
function factRecordName(
  t: TFunction,
  record: Extract<DecidedRecord, { recordType: "fact" }>,
): string {
  switch (record.ruleKey) {
    case "skills_empty":
      return t("decisions:log.fact.skills_empty");
    case "desired_salary_empty":
      return t("decisions:log.fact.desired_salary_empty");
    case "skill_proficiency_missing":
      return t("decisions:log.fact.skill_proficiency_missing", {
        name: record.sourceRef.startsWith(UNANSWERED_PROFICIENCY_REF_PREFIX)
          ? record.sourceRef.slice(UNANSWERED_PROFICIENCY_REF_PREFIX.length)
          : record.sourceRef,
      });
    case "languages_empty":
      return t("decisions:log.fact.languages_empty");
    case "education_empty":
      return t("decisions:log.fact.education_empty");
    case "certificates_empty":
      return t("decisions:log.fact.certificates_empty");
    // A fact a company asked for is keyed on its section, and the row names that section. A row of
    // the per-message era (`question:<messageId>`) names no section, and keeps the general name.
    case "question_unanswered": {
      const section = unansweredQuestionSectionSchema.safeParse(record.sourceRef);
      return section.success
        ? sectionLabels(t)[section.data]
        : t("decisions:log.fact.question_unanswered");
    }
  }
}

/** The history's row key: the interview line shares its slot's `ref` with the response line, so it keys apart. */
function decidedRecordKey(record: DecidedRecord): string {
  return record.recordType === "interview" ? `${record.ref}:cancelled` : record.ref;
}

function DecidedRecordRow({
  record,
  interestThreadByJob,
  timeZone,
}: {
  record: OwnDecidedRecord;
  interestThreadByJob: Record<string, string>;
  timeZone: string;
}) {
  const { t, i18n } = useTranslation("decisions");
  const compensation = compensationFor(t, record);
  const slotLabel = (startsAt: Date) => formatZonedDateTime(startsAt, timeZone, i18n.language);
  // Link interest history when its thread is resolvable. Missing counterparts and
  // synthesized application rows remain readable without a dead link.
  const threadId = record.recordType === "interest" ? interestThreadByJob[record.jobId] : undefined;
  // The confirmed slot's line (D-139): the person's cancel until the
  // interview starts, one sentence after it, nothing once cancelled — the
  // confirmation stays as the fact it was, beside the cancellation's own line.
  const confirmedHand =
    record.recordType === "slot" && record.slotStatus === "confirmed"
      ? record.started
        ? "started"
        : "cancel"
      : null;
  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-border-soft border-b py-2.5"
      data-testid={`decided-record-${decidedRecordKey(record)}`}
    >
      <span className="text-fg-faint text-sub">
        {formatDate(new Date(record.decidedAt), timeZone, i18n.language)}
      </span>
      <span
        className="min-w-0 text-fg text-meta"
        data-testid={`record-sentence-${decidedRecordKey(record)}`}
      >
        {recordSentence(t, record, slotLabel)}
        {record.subject.jobTitle !== null ? (
          <span className="block wrap-anywhere text-fg-muted">{record.subject.jobTitle}</span>
        ) : null}
      </span>
      {threadId !== undefined ? (
        <Link
          to={`/conversations/${threadId}`}
          className={cn(LINK_CLASSES, "text-meta")}
          data-testid={`record-thread-link-${record.ref}`}
        >
          {t("log.threadLink")}
        </Link>
      ) : null}
      {compensation !== null ? (
        <span className="ml-auto">
          <Button
            size="sm"
            data-testid={`record-compensate-${record.ref}`}
            onClick={() => requestDecisionUndo({ realm: "candidate", fields: compensation.fields })}
          >
            {compensation.label}
          </Button>
        </span>
      ) : null}
      {confirmedHand === "cancel" && record.recordType === "slot" ? (
        <span className="ml-auto basis-full sm:basis-auto">
          <InterviewCancelConfirm
            slotId={record.ref}
            triggerSize="sm"
            question={
              <span data-testid={`record-cancel-question-${record.ref}`}>
                {t("log.interviewCancelQuestion", {
                  slot: slotLabel(new Date(record.interviewStartsAt)),
                  company: record.subject.companyName || t("log.companyGone"),
                })}
              </span>
            }
            labels={{
              trigger: t("log.interviewCancel"),
              noteLabel: t("log.availabilityNoteLabel"),
              notePlaceholder: t("log.availabilityNotePlaceholder"),
              noteHelp: t("log.availabilityNoteHelp"),
              confirm: t("log.interviewCancelConfirm"),
              dismiss: t("log.interviewCancelDismiss"),
            }}
            testIds={{
              open: `record-cancel-${record.ref}`,
              note: `record-cancel-note-${record.ref}`,
              confirm: `record-cancel-confirm-${record.ref}`,
            }}
          />
        </span>
      ) : null}
      {confirmedHand === "started" ? (
        <span
          className="ml-auto text-fg-muted text-sub"
          data-testid={`record-started-${record.ref}`}
        >
          {t("log.interviewStarted")}
        </span>
      ) : null}
    </li>
  );
}

type CandidateLoaderData = Extract<Route.ComponentProps["loaderData"], { realm: "candidate" }>;
type StaffLoaderData = Extract<Route.ComponentProps["loaderData"], { realm: "staff" }>;

/**
 * The one tab panel the page draws. A tab switch is an in-page
 * move: the root scrim stays away, the pressed tab's underline moves at once,
 * and this panel — still showing the previous list — says `aria-busy` while
 * the loader runs and, only past the panel budget, wears the inline progress
 * (README §8 inline progress, `InPagePending`) as an overlay at its head so the list
 * never shifts. A page turn of the panel's pager is the same move within the
 * same tab (`Pagination inPageMove`): the underline stays, the panel waits.
 * Its `value` follows the pressed tab so Radix keeps it mounted during the
 * move; the read's return swaps the list in one commit, as today.
 */
function DecisionsTabPanel({
  value,
  move,
  children,
}: {
  value: string;
  move: InPageTabMove;
  children: ReactNode;
}) {
  return (
    <TabsContent
      value={move.pendingTab ?? value}
      aria-busy={move.busy ? "true" : "false"}
      className="relative"
      data-testid="decisions-tab-panel"
    >
      {move.overdue ? <InPagePending /> : null}
      {children}
    </TabsContent>
  );
}

/** The tab a decisions `?tab=` destination names, for the arm's own vocabulary. */
function tabOfSearch(search: string, isKind: (value: string | null) => boolean): string | null {
  const requested = new URLSearchParams(search).get("tab");
  return requested === "log" || isKind(requested) ? requested : null;
}

function CandidateDecisionsPage({ loaderData }: { loaderData: CandidateLoaderData }) {
  const { t, i18n } = useTranslation("decisions");
  const deviceTimeZone = useDeviceTimeZone();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const {
    tab: loaderTab,
    tabs: loaderTabs,
    counts,
    kindTotal,
    matchRoundNote,
    page,
    pageCount,
    entries: loaderEntries,
    logEntries,
    logPage,
    logPageCount,
    logTotal,
    railRecords,
    availabilitySlots,
    timeZone,
    leadTime,
    materialAnswer,
    mutualOpensByOrganization,
    interestPreviews,
    interestThreadByJob,
    factSourceNames,
    hasWorkEntry,
    hasSummaryDraft,
  } = loaderData;
  const kindLabels = decisionKindLabels(t);
  // A tab the person emptied on this visit stays until they leave (R2). The
  // loader keeps a tab the URL names; a tab opened by default (no `?tab=`)
  // is held here: once shown, it stays the open tab across the revalidation
  // that drops its last card, showing its own empty face, until a tab is
  // chosen or the page is left.
  const explicitKind = isDecisionKindTab(searchParams.get("tab"))
    ? (searchParams.get("tab") as DecisionKindTab)
    : null;
  const shownKind = useRef<DecisionKindTab | null>(null);
  const held =
    explicitKind === null &&
    loaderTab !== "log" &&
    shownKind.current !== null &&
    shownKind.current !== loaderTab &&
    counts[shownKind.current] === 0
      ? shownKind.current
      : null;
  const tab: DecisionTab | null = held ?? loaderTab;
  if (tab !== null && tab !== "log") shownKind.current = tab;
  const tabs =
    held === null
      ? loaderTabs
      : DECISION_KIND_ORDER.filter((each) => each === held || loaderTabs.includes(each));
  const entries = held === null ? loaderEntries : [];
  // A proposal item whose last row was answered interested stays on this
  // visit with its chat door after the revalidation drops the seat (D-059). A fact request
  // answered on this visit keeps its settled face
  // the same way.
  const proposals = useSettledProposals(entries);
  const facts = useSettledFacts(proposals.entries);
  // The match tab re-reads every 15 seconds while visible (R6), and a card
  // the read dropped — the company passed, the person answered elsewhere —
  // fades out before it leaves the list.
  useVisibleRefresh(tab === "match" && counts.match > 0);
  const shownCards = useVanishingEntries(facts.entries, decisionKey);
  const factMaterial = (ref: string): FactAnswerMaterial => ({
    sourceNames: factSourceNames ?? {},
    hasWorkEntry: hasWorkEntry ?? false,
    hasSummaryDraft: hasSummaryDraft ?? false,
    outcome: facts.outcomeOf(ref),
    onResolve: facts.resolve,
  });

  const pageOffset = (page - 1) * PAGE_SIZE;
  const from = pageOffset + 1;
  const to = Math.min(page * PAGE_SIZE, kindTotal);
  const isPageEmptyState = tab === null;
  const kindTab = isPageEmptyState || tab === "log" ? null : tab;
  // A tab switch is an in-page move: no scrim, the underline moves
  // at once, and the drawn panel carries the wait.
  const move = useInPageTabMove((search) => tabOfSearch(search, isDecisionKindTab));

  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-3">
        {/* No total and no "N waiting" line: the tabs carry the numbers (D-087). */}
        <PageHeader title={t("title")} />
        <DecisionsSendFailed />
        {/* Queue or log leads; the accepted mock fixes the record rail at 340px. */}
        <div
          className="grid grid-cols-1 items-start gap-5 min-[981px]:grid-cols-(--decisions-cols)"
          style={{ "--decisions-cols": "minmax(0,1fr) 340px" } as CSSProperties}
        >
          <section aria-label={t("title")} className="min-w-0">
            {/* One tab per standing kind, the home's names and order, each with
              its own count; the history closes the rail (R2). A tab the person
              emptied stays until they leave; a kind with nothing standing has
              no tab. */}
            <Tabs
              value={move.pendingTab ?? tab ?? "none"}
              onValueChange={(next) =>
                navigate(candidateDecisionsHref({ tab: next }), inPageMoveOptions())
              }
            >
              <TabsList>
                {tabs.map((kind) => (
                  <TabsTrigger
                    key={kind}
                    value={kind}
                    count={counts[kind]}
                    data-testid={`decisions-tab-${kind}`}
                  >
                    {kindLabels[kind]}
                  </TabsTrigger>
                ))}
                <TabsTrigger value="log" data-testid="decisions-tab-log">
                  {t("tab.log")}
                </TabsTrigger>
              </TabsList>
              {isPageEmptyState ? (
                <EmptyState
                  className="mt-4"
                  title={t("queue.emptyTitle")}
                  description={t("queue.emptyNote")}
                  action={
                    <Link
                      to="/search"
                      className={LINK_CLASSES}
                      data-testid="decisions-empty-search-link"
                    >
                      {t("queue.emptyAction")}
                    </Link>
                  }
                  data-testid="decisions-empty"
                />
              ) : null}
              {kindTab !== null ? (
                <DecisionsTabPanel value={kindTab} move={move}>
                  {kindTab === "match" && matchRoundNote !== null && matchRoundNote.answered > 0 ? (
                    // The round line (R3): printed by the read that closed
                    // the round, gone on the next navigation.
                    <p
                      className="m-0 mb-3 text-fg-muted text-sub"
                      data-testid="decisions-match-round-note"
                    >
                      {matchRoundNote.drawn > 0
                        ? t("match.roundNext", {
                            answered: String(matchRoundNote.answered),
                            next: String(matchRoundNote.drawn),
                          })
                        : t("match.roundDry", { answered: String(matchRoundNote.answered) })}
                    </p>
                  ) : null}
                  {proposals.entries.length === 0 &&
                  !(
                    kindTab === "match" &&
                    matchRoundNote !== null &&
                    matchRoundNote.answered > 0
                  ) ? (
                    // The tab the person just emptied (R2): its own quiet face,
                    // never the page's empty state, until they leave.
                    <EmptyState
                      title={t("tab.kindEmpty")}
                      // empty-action-none: The newly cleared tab disappears when the viewer leaves it (D-087).
                      action={null}
                      data-testid="decisions-tab-empty"
                    />
                  ) : (
                    <>
                      {/* A held proposal alone (nothing left to decide) prints no range: the
                          range line draws nothing at zero. */}
                      <PaginationRange
                        total={kindTotal}
                        pageSize={PAGE_SIZE}
                        page={page}
                        shownCount={to - from + 1}
                        className="mb-3"
                      />
                      <div className="flex flex-col gap-3" data-testid="decisions-queue">
                        {shownCards.map(({ entry, leaving }) => (
                          <div
                            key={decisionKey(entry)}
                            className={leaving ? LEAVING_CLASSES : STANDING_CLASSES}
                            data-leaving={leaving ? "true" : undefined}
                          >
                            <DecisionCard
                              decision={entry}
                              availabilitySlots={availabilitySlots}
                              timeZone={timeZone}
                              leadTime={leadTime}
                              materialAnswer={materialAnswer ?? undefined}
                              {...(entry.kind === "fact" && {
                                factAnswer: factMaterial(entry.ref),
                              })}
                              {...(entry.kind === "match" && {
                                interestPreview: interestPreviews?.[entry.organizationId],
                                mutualOpensName:
                                  mutualOpensByOrganization?.[entry.organizationId] ?? false,
                              })}
                              {...(entry.kind === "proposal" && {
                                mutualOpensName: mutualOpensByOrganization?.[entry.ref] ?? false,
                              })}
                              onProposalSettled={proposals.settle}
                              // Keep the standalone destination available from the
                              // decision panel. Frame and fact suggestions are derived at
                              // read time and use dedicated answer actions.
                              detailHref={
                                entry.kind === "frame"
                                  ? candidateDecisionDetailHref("frame", entry.ref)
                                  : entry.kind === "fact"
                                    ? candidateDecisionDetailHref("fact", entry.ref)
                                    : panelOpenHref(
                                        "/decisions",
                                        searchParams,
                                        `${entry.kind}:${entry.ref}`,
                                      )
                              }
                              detailPreventScrollReset
                            />
                          </div>
                        ))}
                      </div>
                      <Pagination
                        page={page}
                        pageCount={pageCount}
                        hrefFor={(target) => candidateDecisionsHref({ tab: kindTab, page: target })}
                        inPageMove
                        className="mt-4"
                      />
                    </>
                  )}
                </DecisionsTabPanel>
              ) : null}
              {tab !== "log" ? null : (
                <DecisionsTabPanel value="log" move={move}>
                  {logEntries.length === 0 ? (
                    <EmptyState
                      title={t("log.emptyTitle")}
                      // empty-action-none: The log fills as decisions are made.
                      action={null}
                      data-testid="decisions-log-empty"
                    />
                  ) : (
                    <>
                      <PaginationRange
                        total={logTotal}
                        pageSize={PAGE_SIZE}
                        page={logPage}
                        shownCount={logEntries.length}
                        className="mb-3"
                      />
                      <ul className="m-0 list-none p-0" data-testid="decisions-log">
                        {logEntries.map((record) => (
                          <DecidedRecordRow
                            key={decidedRecordKey(record)}
                            record={record}
                            interestThreadByJob={interestThreadByJob}
                            timeZone={timeZone ?? deviceTimeZone}
                          />
                        ))}
                      </ul>
                      <p className="m-0 mt-2 text-fg-faint text-sub">{t("log.note")}</p>
                      <Pagination
                        page={logPage}
                        pageCount={logPageCount}
                        hrefFor={(target) =>
                          candidateDecisionsHref({ tab: "log", logPage: target })
                        }
                        inPageMove
                        className="mt-4"
                      />
                    </>
                  )}
                </DecisionsTabPanel>
              )}
            </Tabs>
          </section>
          <aside
            ref={pageRailHeight}
            aria-label={t("rail.heading")}
            className="rounded-card border border-border-soft bg-surface p-4 shadow-card min-[981px]:page-rail"
            data-testid="decisions-rail"
          >
            <h2 className="m-0 font-semibold text-fg text-title">{t("rail.heading")}</h2>
            {railRecords.length === 0 ? (
              <p className="m-0 mt-3 text-fg-muted text-sub">{t("rail.empty")}</p>
            ) : (
              <ul className="m-0 mt-3 list-none p-0">
                {railRecords.map((record) => (
                  <li
                    key={decidedRecordKey(record)}
                    className="flex flex-wrap items-center gap-x-2 gap-y-1 border-border-soft border-b py-2"
                  >
                    <span className="text-fg-faint text-sub">
                      {formatDate(
                        new Date(record.decidedAt),
                        timeZone ?? deviceTimeZone,
                        i18n.language,
                      )}
                    </span>
                    <span className="min-w-0 text-fg text-sub">
                      {recordSentence(t, record, (startsAt) =>
                        formatZonedDateTime(startsAt, timeZone ?? deviceTimeZone, i18n.language),
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="m-0 mt-3">
              <Link
                to={candidateDecisionsHref({ tab: "log" })}
                className={cn(LINK_CLASSES, "text-meta")}
                data-testid="rail-see-all"
              >
                {t("rail.seeAll")}
              </Link>
            </p>
          </aside>
        </div>
        {/* The decision panel over this queue: rows = the CURRENT page window
          in display order (kinds mixed, as shown). Deciding in the panel
          auto-advances along this window; the post-decide revalidation
          shrinks the list as usual. */}
        <ListDetailPanel
          accept={["decision"]}
          rows={{
            // Material cards are self-contained (no detail face) — the walk
            // skips them. A match card walks like the rest: its panel draws
            // the job page's body (`match:<jobId>` — the ref is the job id).
            decision: entries.flatMap((entry) =>
              entry.kind === "material" ? [] : [`${entry.kind}:${entry.ref}`],
            ),
          }}
          host={CANDIDATE_DECISIONS_PANEL_HOST}
          onProposalSettled={proposals.settle}
        />
      </div>
    </main>
  );
}

/** Staff log outcomes receive decision emphasis only through the recorded StateChip. */
function StaffRecordOutcomeChip({ record }: { record: EmployerDecidedRecord }) {
  const { t } = useTranslation("staffDecisions");
  const label =
    record.recordType === "advance"
      ? candidacyStateLabel(t, record.outcome)
      : record.outcome === "confirmed"
        ? t("record.confirmed")
        : record.outcome === "cancelled"
          ? t("record.cancelled")
          : t("record.reproposed");
  return (
    <StateChip tone="record" data-testid={`record-outcome-${staffRecordKey(record)}`}>
      {label}
    </StateChip>
  );
}

/**
 * A confirmation and its cancellation share the slot id (`ref`), so the row
 * key carries the outcome for the cancellation; the confirmation keeps the
 * bare ref every earlier reader keys on.
 */
function staffRecordKey(record: EmployerDecidedRecord): string {
  return record.recordType === "schedule" && record.outcome === "cancelled"
    ? `${record.ref}:cancelled`
    : record.ref;
}

/** The undo hand stands on a confirmation whose slot is still confirmed and not started (ADR-0138, D-139). */
function staffRecordUndoable(record: StaffDecidedRecord): boolean {
  return (
    EMPLOYER_DECISION_UNDOABLE[record.recordType] &&
    record.recordType === "schedule" &&
    record.outcome === "confirmed" &&
    record.slotStatus === "confirmed" &&
    !record.started
  );
}

/**
 * Staff records show date, actor when known, outcome, and subject. Undo
 * renders from `EMPLOYER_DECISION_UNDOABLE` (the docs/decisions/0138 policy
 * table), narrowed to the `confirmed` outcome whose slot is still confirmed
 * — cancellation is the one faithful inverse; a repropose cannot restore
 * every prior slot response, and once cancelled the confirmation's row
 * stays as history beside the cancellation's own row (D-139).
 */
function StaffDecidedRecordRow({
  record,
  timeZone,
}: {
  record: StaffDecidedRecord;
  /** The page's effective zone (saved ?? device) — the same one the schedule cards name. */
  timeZone: string;
}) {
  const { t, i18n } = useTranslation("staffDecisions");
  const key = staffRecordKey(record);
  // The row's cancel is one confirmation in place (D-139): the question names
  // the interview and the candidate, no reason, and the hand is terminal.
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-border-soft border-b py-2.5"
      data-testid={`decided-record-${key}`}
    >
      <span className="text-fg-faint text-sub">
        {formatDate(new Date(record.decidedAt), timeZone, i18n.language)}
      </span>
      {record.decidedByName !== null ? (
        <span className="text-fg-muted text-sub" data-testid={`record-decided-by-${key}`}>
          {t("log.decidedBy", { name: record.decidedByName })}
        </span>
      ) : null}
      <StaffRecordOutcomeChip record={record} />
      <span className="min-w-0 text-fg text-meta">
        {record.subject.candidateName}
        {record.subject.jobTitle !== null ? (
          <span className="text-fg-muted"> — {record.subject.jobTitle}</span>
        ) : record.agreementId !== null ? (
          // A record made on the agreed terms (ADR-0229): the topic word
          // stands where the job title would (D-061's reuse, never a literal).
          // A settled record opens no door, so no chat link stands here either.
          <span className="text-fg-muted" data-testid={`record-agreed-terms-${record.ref}`}>
            {" "}
            — {t("messages:thread.topicAgreedTerms")}
          </span>
        ) : null}
      </span>
      {/* The undo classification (ADR-0138) does not change once the interview
        has started; the hand is simply gone and one sentence stands in its
        place (D-139). A confirmation whose slot was since cancelled
        keeps its row and carries neither. */}
      {EMPLOYER_DECISION_UNDOABLE[record.recordType] &&
      record.recordType === "schedule" &&
      record.outcome === "confirmed" &&
      record.slotStatus === "confirmed" ? (
        record.started ? (
          <span
            className="ml-auto text-fg-muted text-meta"
            data-testid={`record-started-${record.ref}`}
          >
            {t("log.scheduleStarted")}
          </span>
        ) : (
          <span className={cn("ml-auto flex justify-end", confirmingCancel && "basis-full")}>
            <Confirm
              variant="danger"
              armed={confirmingCancel}
              onArmedChange={setConfirmingCancel}
              cancelLabel={t("log.scheduleCancelDismiss")}
              question={
                <span data-testid={`record-undo-question-${record.ref}`}>
                  {t("log.scheduleCancelQuestion", {
                    slot:
                      record.interviewStartsAt === null
                        ? ""
                        : formatZonedDateTime(record.interviewStartsAt, timeZone, i18n.language),
                    // An erased candidate reads as the neutral placeholder — never an empty name.
                    name: record.subject.candidateName ?? candidateErasedLabel(t),
                  })}
                </span>
              }
              trigger={
                <Button size="sm" data-testid={`record-undo-${record.ref}`}>
                  {t("log.scheduleUndo")}
                </Button>
              }
            >
              <Button
                size="sm"
                variant="danger"
                data-testid={`record-undo-confirm-${record.ref}`}
                onClick={() => {
                  setConfirmingCancel(false);
                  requestDecisionUndo({
                    realm: "staff",
                    fields: { kind: "schedule", scheduleOp: "cancel", slotId: record.ref },
                    report: "terminal",
                  });
                }}
              >
                {t("log.scheduleCancelConfirm")}
              </Button>
            </Confirm>
          </span>
        )
      ) : null}
    </li>
  );
}

/** The held tab's empty list — one instance, so the fade fold sees no new list per render. */
const NO_STAFF_ENTRIES: readonly EmployerDecision[] = [];

function StaffDecisionsPage({ loaderData }: { loaderData: StaffLoaderData }) {
  const { t, i18n } = useTranslation("staffDecisions");
  const deviceTimeZone = useDeviceTimeZone();
  // One effective zone (saved ?? device) for every slot and date on the face.
  const timeZone = loaderData.timeZone ?? deviceTimeZone;
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const {
    tab: loaderTab,
    tabs: loaderTabs,
    counts,
    kindTotal,
    page,
    pageCount,
    entries: loaderEntries,
    advanceVerdicts,
    logEntries,
    logPage,
    logPageCount,
    logTotal,
    matchingPaused,
  } = loaderData;
  const railRecords = loaderData.railRecords;
  // The evaluator's page has no history face (D-191): no log tab, no rail,
  // one column — the record surface is the team's, not the evaluator's seat.
  const isEvaluator = loaderData.shell.isEvaluator;
  const kindLabels = employerDecisionKindLabels(t);
  // A tab the person emptied on this visit stays until they leave (R2, the
  // candidate page's rule): the loader keeps a tab the URL names; a tab
  // opened by default (no `?tab=`) is held here across the revalidation that
  // drops its last card, showing its own empty face, until a tab is chosen
  // or the page is left.
  const explicitKind = isStaffKindTab(searchParams.get("tab"))
    ? (searchParams.get("tab") as EmployerDecisionKind)
    : null;
  const shownKind = useRef<EmployerDecisionKind | null>(null);
  const held =
    explicitKind === null &&
    loaderTab !== "log" &&
    shownKind.current !== null &&
    shownKind.current !== loaderTab &&
    counts[shownKind.current] === 0
      ? shownKind.current
      : null;
  const tab: EmployerDecisionKind | "log" | null = held ?? loaderTab;
  useEffect(() => {
    if (tab !== null && tab !== "log") shownKind.current = tab;
  }, [tab]);
  const tabs =
    held === null
      ? loaderTabs
      : EMPLOYER_DECISION_KINDS.filter((each) => each === held || loaderTabs.includes(each));
  const entries = held === null ? loaderEntries : NO_STAFF_ENTRIES;
  const isPageEmptyState = tab === null;
  const kindTab = isPageEmptyState || tab === "log" ? null : tab;
  // A tab switch is an in-page move: no scrim, the underline moves
  // at once, and the drawn panel carries the wait.
  const move = useInPageTabMove((search) => tabOfSearch(search, isStaffKindTab));
  // The matched tab re-reads every 15 seconds while visible (R5/R9), and a
  // card the read dropped — the candidate passed, or answered elsewhere —
  // fades out before it leaves the list; a card whose interest arrived
  // keeps its key and simply re-renders with the new row.
  useVisibleRefresh(kindTab === "matched" && counts.matched > 0);
  const shownCards = useVanishingEntries(entries, decisionKey);
  // A started interview's confirmation has no undo any more, so
  // the rail mentions undo only while a not-yet-started confirmation stands.
  const railHasUndoable = railRecords.some(staffRecordUndoable);

  return (
    <main className="mx-auto w-full max-w-shell p-6">
      {/* One canvas for the whole page — the header repeated it before, which
          let the two halves drift. Both realms share the one page canvas. */}
      <div className="mx-auto w-full max-w-shell space-y-3">
        {/* No total and no "N waiting" line: the tabs carry the numbers (D-087). */}
        <PageHeader title={t("title")} />
        <DecisionsSendFailed />
        {/* Main queue or log leads; the rail is a fixed 340px column at `lg`. */}
        <div
          // The evaluator's page raises no rail column (D-191): the bridge
          // variable stays, the class that reads it does not.
          className={cn(
            "grid grid-cols-1 items-start gap-6",
            !isEvaluator && "min-[1001px]:grid-cols-(--decisions-cols)",
          )}
          style={{ "--decisions-cols": "minmax(0,1fr) 340px" } as CSSProperties}
        >
          <section aria-label={t("title")} className="min-w-0">
            {/* One tab per standing kind, the home's names and order, each with
              its own count; the history closes the rail (R2). A tab the person
              emptied stays until they leave; a kind with nothing standing has
              no tab. */}
            <Tabs
              value={move.pendingTab ?? tab ?? "none"}
              onValueChange={(next) =>
                navigate(next === "log" ? "?tab=log" : `?tab=${next}`, inPageMoveOptions())
              }
            >
              <TabsList>
                {tabs.map((each) => (
                  <TabsTrigger
                    key={each}
                    value={each}
                    // The folded matched tab says no number (D-136 (2)).
                    count={each === "matched" && matchingPaused ? undefined : counts[each]}
                    data-testid={`decisions-tab-${each}`}
                  >
                    {kindLabels[each]}
                  </TabsTrigger>
                ))}
                {isEvaluator ? null : (
                  <TabsTrigger value="log" data-testid="decisions-tab-log">
                    {t("tab.log")}
                  </TabsTrigger>
                )}
              </TabsList>
              {isPageEmptyState ? (
                <EmptyState
                  className="mt-4"
                  title={t("queue.emptyTitle")}
                  description={isEvaluator ? t("queue.evaluatorEmptyNote") : t("queue.emptyNote")}
                  // Each job groups decisions about matches, mutual interest and selection.
                  // The evaluator's decisions arrive as evaluation requests, and
                  // the jobs ledger is not theirs to open (D-191).
                  action={
                    isEvaluator ? (
                      <Link
                        to="/evaluation-requests"
                        className={LINK_CLASSES}
                        data-testid="decisions-empty-requests-link"
                      >
                        {t("queue.evaluatorEmptyAction")}
                      </Link>
                    ) : (
                      <Link
                        to="/jobs"
                        className={LINK_CLASSES}
                        data-testid="decisions-empty-jobs-link"
                      >
                        {t("queue.emptyAction")}
                      </Link>
                    )
                  }
                  data-testid="decisions-empty"
                />
              ) : null}
              {kindTab !== null ? (
                <DecisionsTabPanel value={kindTab} move={move}>
                  {kindTab === "matched" && matchingPaused ? (
                    // The folded tab at zero credit (D-136 (2)): the paused
                    // sentence in place of the cards, never the emptied face.
                    <div className="mt-4">
                      <FragmentPoint
                        point={decisionsMatchedPausedPoint}
                        testId="decisions-matched-paused"
                      />
                    </div>
                  ) : entries.length === 0 ? (
                    // The tab the person just emptied (R2): its own quiet face,
                    // never the page's empty state, until they leave.
                    <EmptyState
                      title={t("tab.kindEmpty")}
                      // empty-action-none: The newly cleared tab disappears when the viewer leaves it (D-087).
                      action={null}
                      data-testid="decisions-tab-empty"
                    />
                  ) : (
                    <>
                      <PaginationRange
                        total={kindTotal}
                        pageSize={PAGE_SIZE}
                        page={page}
                        shownCount={entries.length}
                        className="mb-3"
                      />
                      <QueueVerdictSkipsNote advanceVerdicts={advanceVerdicts} />
                      {/* The tab names the kind; the cards wear no chip. */}
                      <div className="flex flex-col gap-3" data-testid="decisions-queue">
                        {shownCards.map(({ entry, leaving }) => (
                          <div
                            key={decisionKey(entry)}
                            className={leaving ? LEAVING_CLASSES : STANDING_CLASSES}
                            data-leaving={leaving ? "true" : undefined}
                          >
                            <EmployerDecisionCard
                              decision={entry}
                              advanceVerdict={advanceVerdicts[entry.ref]}
                              timeZone={timeZone}
                              // The person chip and candidate details link open the
                              // candidate panel over this queue; the decision
                              // panel stays deep-linkable (`?panel=<kind>:<ref>`).
                              {...(entry.subject.personId !== null && {
                                personPanelHref: panelOpenHref(
                                  STAFF_DECISIONS_HREF,
                                  searchParams,
                                  entry.subject.personId,
                                ),
                              })}
                            />
                          </div>
                        ))}
                      </div>
                      <Pagination
                        page={page}
                        pageCount={pageCount}
                        hrefFor={(target) =>
                          `${STAFF_DECISIONS_HREF}?tab=${kindTab}&page=${target}`
                        }
                        inPageMove
                        className="mt-4"
                      />
                    </>
                  )}
                </DecisionsTabPanel>
              ) : null}
              {isEvaluator || tab !== "log" ? null : (
                <DecisionsTabPanel value="log" move={move}>
                  {logEntries.length === 0 ? (
                    <EmptyState
                      title={t("log.emptyTitle")}
                      // empty-action-none: The log fills as decisions are made.
                      action={null}
                      data-testid="decisions-log-empty"
                    />
                  ) : (
                    <>
                      <PaginationRange
                        total={logTotal}
                        pageSize={PAGE_SIZE}
                        page={logPage}
                        shownCount={logEntries.length}
                        className="mb-3"
                      />
                      <ul className="m-0 list-none p-0" data-testid="decisions-log">
                        {logEntries.map((record) => (
                          <StaffDecidedRecordRow
                            key={staffRecordKey(record)}
                            record={record}
                            timeZone={timeZone}
                          />
                        ))}
                      </ul>
                      <Pagination
                        page={logPage}
                        pageCount={logPageCount}
                        hrefFor={(target) => `${STAFF_DECISIONS_HREF}?tab=log&logPage=${target}`}
                        inPageMove
                        className="mt-4"
                      />
                    </>
                  )}
                </DecisionsTabPanel>
              )}
            </Tabs>
          </section>
          {isEvaluator ? null : (
            <aside
              ref={pageRailHeight}
              aria-label={t("rail.heading")}
              className="rounded-card border border-border-soft bg-surface p-5 shadow-card min-[1001px]:page-rail"
              data-testid="decisions-rail"
            >
              <h2 className="m-0 font-semibold text-fg text-title">{t("rail.heading")}</h2>
              {railRecords.length === 0 ? (
                <p className="m-0 mt-3 text-fg-muted text-sub">{t("rail.empty")}</p>
              ) : (
                <ul className="m-0 mt-3 list-none p-0">
                  {railRecords.map((record) => (
                    <li
                      key={staffRecordKey(record)}
                      className="flex flex-wrap items-center gap-x-2 gap-y-1 border-border-soft border-b py-2"
                    >
                      <span className="text-fg-faint text-sub">
                        {formatDate(new Date(record.decidedAt), timeZone, i18n.language)}
                      </span>
                      {/* Omit a missing actor name rather than inferring one. */}
                      {record.decidedByName !== null ? (
                        <span
                          className="text-fg-muted text-sub"
                          data-testid={`rail-decided-by-${record.ref}`}
                        >
                          {t("log.decidedBy", { name: record.decidedByName })}
                        </span>
                      ) : null}
                      <StaffRecordOutcomeChip record={record} />
                      <span className="min-w-0 text-fg text-sub">
                        {record.subject.candidateName ?? record.subject.jobTitle}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {/* Mention undo only when the rail contains a cancellable schedule. */}
              <p className="m-0 mt-3 text-fg-faint text-sub" data-testid="rail-note">
                {t("rail.note")}
                {railHasUndoable ? ` ${t("rail.undoNote")}` : null}
              </p>
              <p className="m-0 mt-3">
                <Link
                  to={`${STAFF_DECISIONS_HREF}?tab=log`}
                  className={cn(LINK_CLASSES, "text-meta")}
                  data-testid="rail-see-all"
                >
                  {t("rail.seeAll")}
                </Link>
              </p>
            </aside>
          )}
        </div>
        {/* The decision panel over this queue: rows = the CURRENT
          page window (crossing pages is the pager's real navigation).
          Each realm's arm renders its own host, so a value resolves against
          the surface's own grammar. Deciding in the panel auto-advances
          along this window; the post-decide revalidation shrinks the list
          as usual. */}
        <ListDetailPanel
          accept={["candidate", "decision"]}
          rows={{
            candidate: [
              ...new Set(
                entries.flatMap((entry) =>
                  entry.subject.personId === null ? [] : [entry.subject.personId],
                ),
              ),
            ],
            decision: entries.map((entry) => `${entry.kind}:${entry.ref}`),
          }}
          advanceVerdicts={advanceVerdicts}
        />
      </div>
    </main>
  );
}

/**
 * The page's Banner for a send cut off before the server's verdict (D-248):
 * a card's decide speaks for itself in its error toast and restores its face,
 * so this carries the remaining hands (the panels' writes); the pressed hand
 * is the retry.
 */
function DecisionsSendFailed() {
  return useSendFailed(undefined) !== null ? <SendFailedBanner /> : null;
}

/**
 * The clock's re-read of this page, cut off before the server's answer,
 * leaves the page as it is (D-295): the answer is the data the router
 * already holds. Every other failed read is thrown on as it came. The module
 * is mounted twice — the candidate's queue and the staff's.
 */
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return keepThroughTimedReread(
    ["routes/decisions", "routes/org-decisions"],
    request,
    serverLoader,
  );
}

/**
 * The staff arm's refusal of a session whose person is not on the roster
 * (ADR-0185): the face the staff home draws for the same person — what
 * cannot be opened, who to ask, the way home — inside this route's own shell.
 */
function StaffDecisionsRefused({ message }: { message: string }) {
  const { t } = useTranslation("common");
  return (
    <ErrorFace
      testId="staff-decisions-refused"
      heading={t("forbidden.title")}
      message={message}
      ask={t("forbidden.askAdmin")}
      links={[{ to: STAFF_HOME_HREF, label: t("error.backHome") }]}
    />
  );
}

export default function DecisionsPage({ loaderData }: Route.ComponentProps) {
  if (loaderData.realm === "staff-refused") {
    return (
      <AppShell identity={{ realm: "staff", ...loaderData.shell }}>
        <StaffDecisionsRefused message={loaderData.message} />
      </AppShell>
    );
  }
  if (loaderData.realm === "staff") {
    return (
      <AppShell identity={{ realm: "staff", ...loaderData.shell }}>
        {/* The job reference any card's job ref-chip opens. */}
        <JobReferenceListHost>
          <DecisionCalendarHost>
            <DecisionChatHost>
              <StaffDecisionsPage loaderData={loaderData} />
            </DecisionChatHost>
          </DecisionCalendarHost>
        </JobReferenceListHost>
      </AppShell>
    );
  }
  return (
    <AppShell
      identity={{
        realm: "candidate",
        name: loaderData.shell?.name ?? null,
        email: loaderData.shell?.email ?? null,
        // The loader redirects incomplete onboarding before rendering.
        onboarded: loaderData.shell?.onboarded ?? true,
        avatarUrl: loaderData.shell?.avatarUrl ?? null,
      }}
    >
      <CandidateDecisionsPage loaderData={loaderData} />
    </AppShell>
  );
}

/**
 * Missing comparisons: how many of the SHOWN PAGE's judged
 * seats the verdict loader skipped (undisclosed interest or missing job) — the
 * per-card reasons summed into one `fg-faint` line above the queue (the
 * verdict map is page-scoped, so the number is too). Zero skips = no line.
 */
export function QueueVerdictSkipsNote({
  advanceVerdicts,
}: {
  advanceVerdicts: Record<string, AdvanceVerdict>;
}) {
  const { t } = useTranslation("staffDecisions");
  const skipCount = Object.values(advanceVerdicts).filter(
    (verdict) => verdict.absent !== undefined,
  ).length;
  if (skipCount === 0) return null;
  return (
    <p className="m-0 mb-3 text-fg-faint text-sub" data-testid="decisions-verdict-skips">
      {t("queue.verdictSkips", { total: String(skipCount) })}
    </p>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
