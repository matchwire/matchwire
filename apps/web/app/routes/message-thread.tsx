import { getDb, getInterviewDraft } from "@matchwire/db";
import { messageThreadSlotsAsidePoint } from "@matchwire/edition";
import {
  type CandidacyState,
  type InterviewSlotCandidateVerdict,
  type InterviewSlotCancelledBy,
  type InterviewSlotEmployerVerdict,
  type InterviewSlotResponse,
  type InterviewSlotStatus,
  interviewSlotEmployerVerdictSchema,
  MESSAGE_BODY_MAX_LENGTH,
  PRE_OFFER_CANDIDACY_STATES,
  STRICT_UUID_PATTERN,
  type SupportedLocale,
  THREAD_WORK_STATUSES,
  type ThreadWorkStatus,
  timeZoneSchema,
  type SlotProposalOutput,
} from "@matchwire/schema";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link, useFetcher } from "react-router";
import {
  agreementRefusalLabel,
  candidateErasedLabel,
  jobGoneLabel,
  messageActorLabel,
  messageRefusalLabel,
  conversationSlotRefusalLabel,
  slotResponseLabel,
  slotStatusLabels,
  unassignedLabel,
  workStatusLabel,
} from "../components/message-labels";
import { RoomFormEnvProvider } from "../components/candidate-room/form-env";
import { entryFormFrame, returnToEntryFormDoor } from "../components/entry-form-door";
import {
  type RoomPostData,
  RoomProposeCard,
  useProposalToast,
} from "../components/candidate-room/hands-card";
import { proposalRefusalMessage } from "../proposal-refusal.server";
import { pipelineRefusalLabel } from "../components/pipeline-labels";
import { VerdictDeclineSection } from "../components/verdict-decline-section";
import { JobContactLine } from "../components/job-contact-line";
import { AgentRunFold, MessageBubble, SystemRow } from "../components/message-bubbles";
import { jobTopicOf } from "../components/thread-topic-labels";
import { TopicRow } from "../components/thread-topic-row";
import {
  type ConversationRoomSysEvent,
  interleaveConversationRoom,
  mutualOpeningRow,
  proposalRequestRows,
  proposalRows,
  topicChanges,
} from "../lib/conversation-room-events";
import {
  RouteErrorContent,
  type ShellErrorTitles,
  shellErrorTitle,
} from "../components/shell/route-error";
import {
  EMPTY_SLOT_FIELDS,
  type SlotFields,
  SlotFitNote,
  SlotOverlapList,
  useSlotFitNote,
} from "../components/slot-proposal-overlap";
import { LIST_FRAME_PROPS } from "../components/ui/answer-leave-focus";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { FragmentPoint, webFragmentData } from "../components/fragment-point";
import { Confirm } from "../components/ui/confirm";
import { Chip } from "../components/ui/chip";
import { STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Field } from "../components/ui/field";
import {
  INTERVIEW_SLOT_CONTACT_FIELDS,
  interviewSlotContactFromForm,
} from "../interview-slot-contact-form";
import { Input, Textarea } from "../components/ui/input";
import { useKeptHand } from "../components/ui/kept-hand";
import { useFieldRefusal } from "../components/ui/use-field-refusal";
import { PersonChip } from "../components/ui/person-chip";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { useSendAnnouncer } from "../components/ui/send-status";
import { StateChip } from "../components/ui/state-chip";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { formatDate } from "../lib/intl-format";
import { STAFF_HOME_HREF } from "../lib/staff-home";
import { loadSlotProposalForThread } from "../slot-proposal.server";
import {
  guardTransport,
  isTransportFailed,
  sendFailedText,
  type TransportFailed,
} from "../lib/transport-failure";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import {
  formatSlotLabel,
  formatZonedDateTime,
  formatZonedShortDate,
  isCalendarDate,
  zonedCalendarDate,
  zonedDateTimeToUtc,
} from "../lib/zoned-time";
import { useInPageSave, usePressedHand } from "../lib/use-in-page-save";
import { declineReasonFrom, hasStrayDeclineFields } from "../lib/verdict-decline-form";
import { loadCandidateRoom } from "../candidates.server";
import {
  loadProposalOptionsForPerson,
  loadProposalTermsOptionForPerson,
  proposeJobsForPerson,
  selectionGpc,
  type RoomProposalOption,
  type RoomProposalTermsOption,
} from "../intent.server";
import { requireFullStaff } from "../org.server";
import { endSelectionForEmployer, recordVerdictForEmployer } from "../pipeline.server";
import {
  cancelConversationSlot,
  confirmConversationSlot,
  loadMessageThread,
  loadMessageThreadRecord,
  proposeConversationSlotForThread,
  recordAgreementForThread,
  replyToThread,
  saveWorkstate,
} from "../messages.server";
import { loadWebFragment } from "../edition-web-fragment.server";
import { loadSharedContactsView } from "../shared-contacts.server";
import { getStaffTimeZone } from "../staff-availability.server";
import type { Route } from "./+types/message-thread";

/**
 * A thrown response binds to this module's own boundary (the right pane), so
 * `<Meta>` reads the title from here and the staff shell's `meta` never shows.
 * The face names itself as the shell's faces do (D-345): the titles are the
 * ones the shell's loader carries — this loader threw, so it carries none.
 */
export function meta({ loaderData, error, matches }: Route.MetaArgs) {
  if (error !== null && error !== undefined) {
    const titles = matches.find((match) => match?.id === "layouts/staff-shell")?.loaderData;
    return [
      {
        title:
          titles === undefined || titles === null
            ? "matchwire"
            : shellErrorTitle(error, (titles as { errorTitles: ShellErrorTitles }).errorTitles),
      },
    ];
  }
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Thread detail rendered inside the parent inbox. It shows candidate and job
 * context, orders messages oldest-first, and permits replies only from employer
 * participants. Status and assignment changes are distinct intents through
 * `saveThreadWorkstate`; default revalidation refreshes the parent list as well.
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const [record, timeZone] = await Promise.all([
    loadMessageThreadRecord(
      { organizationId: session.organizationId },
      session.personId,
      params.threadId,
    ),
    // Load the saved zone; the component falls back to the device zone.
    getStaffTimeZone(session.personId),
  ]);
  if (record === null) {
    throw data(t("messages:thread.notFound"), { status: 404 });
  }
  const { detail } = record;
  // A chat the viewer holds as a record (ADR-0149): the exchange they read,
  // and no hand — nothing below loads what only a hand would use.
  const recordOnly = !record.readsCurrentTopic;
  // The contact values the candidate shared with this organization — read
  // once the thread resolved, since the candidate axis is the thread's; an
  // erased candidate has none.
  const sharedContacts =
    detail.candidatePersonId === null
      ? null
      : await loadSharedContactsView(
          { organizationId: session.organizationId },
          detail.candidatePersonId,
        );
  // The proposal picker from the chat (product canon §7 Proposal:
  // available from candidate details AND chat): the candidate detail page's
  // rows exactly, while the chat is open and the candidate stands. Null =
  // no hand (a closed chat, an erased candidate).
  const proposal =
    detail.candidatePersonId === null || detail.closedAt !== null || recordOnly
      ? null
      : await loadProposalPicker(
          { organizationId: session.organizationId },
          session.personId,
          detail.candidatePersonId,
          getLocale(context),
        );
  // The propose form's first offer (D-139): the overlap of the
  // candidate's registered availability and the interviewer side's — read
  // while the room is open, never the candidate's list.
  const slotProposal =
    detail.closedAt !== null || recordOnly
      ? null
      : await loadSlotProposalForThread(
          { organizationId: session.organizationId },
          session.personId,
          detail,
        );
  // The seat is the topic's — a job or the agreed terms — so a proposed
  // slot is confirmable on either (the commercial edition's canon says nothing
  // is charged at confirmation).
  const hasConfirmableProposedSlot =
    !recordOnly &&
    detail.candidatePersonId !== null &&
    detail.interviewSlots.some((slot) => slot.status === "proposed");
  const interviewDraft =
    !recordOnly && detail.viewerCanReply && detail.closedAt === null
      ? await getInterviewDraft(
          getDb(),
          { organizationId: session.organizationId },
          session,
          params.threadId,
          getLocale(context),
        )
      : undefined;
  return {
    ...(interviewDraft && { interviewDraft }),
    metaTitle: t("messages:thread.metaTitle"),
    detail,
    recordOnly,
    sharedContacts,
    proposal,
    slotProposal,
    timeZone,
    viewerPersonId: session.personId,
    // What a module's fragment beside the slot section renders from — nothing
    // in a build without one. The `load` gets the room's facts and nothing
    // of the room's own reads: a fragment's exception is the room's.
    ...(await loadWebFragment(messageThreadSlotsAsidePoint, {
      organizationId: session.organizationId,
      url: request.url,
      hasConfirmableProposedSlot,
    })),
  };
}

/** The chat's proposal picker: the candidate detail page's rows and terms row. */
interface ThreadProposalPicker {
  options: RoomProposalOption[];
  terms: RoomProposalTermsOption | null;
}

/**
 * The SAME reads the candidate detail page makes for its picker (D-058,
 * D-062): the organization's published jobs with the write's gates
 * mirrored, the comparison derived from the profile as this organization may
 * see it (the consent fold's answer, null while the candidate is closed),
 * and the terms row. One picker, two hosts.
 */
async function loadProposalPicker(
  context: { organizationId: string },
  viewerPersonId: string,
  candidatePersonId: string,
  locale: SupportedLocale,
): Promise<ThreadProposalPicker | null> {
  const room = await loadCandidateRoom(context, candidatePersonId, locale);
  if (room === null) return null;
  const [options, terms] = await Promise.all([
    loadProposalOptionsForPerson(context, viewerPersonId, {
      personId: candidatePersonId,
      profile:
        room.view.preferences === undefined
          ? null
          : "basics" in room.profile
            ? room.profile
            : { ...room.profile, basics: {} },
    }),
    loadProposalTermsOptionForPerson(context, viewerPersonId, { personId: candidatePersonId }),
  ]);
  return { options, terms };
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const form = await request.formData();
  const intent = form.get("_action");

  if (intent === "reply") {
    const body = form.get("body");
    const trimmed = typeof body === "string" ? body.trim() : "";
    if (trimmed === "") {
      // Whitespace-only bodies never reach the write seam. The refusal
      // belongs to the body field: it renders under the composer, not in
      // the Banner (the slot's past-date shape).
      return data(
        { error: t("messages:thread.bodyRequired"), field: "body" as const },
        { status: 400 },
      );
    }
    if (trimmed.length > MESSAGE_BODY_MAX_LENGTH) {
      // Same ceiling as the MCP reply tool (ADR-0153) — reject, never truncate.
      return data(
        {
          error: t("messages:thread.bodyTooLong", { max: MESSAGE_BODY_MAX_LENGTH }),
          field: "body" as const,
        },
        { status: 400 },
      );
    }
    const result = await replyToThread(orgContext, {
      personId: session.personId,
      threadId: params.threadId,
      body: trimmed,
    });
    if ("refused" in result) {
      return data({ error: messageRefusalLabel(t, result.refused) }, { status: 400 });
    }
    // The ok leg echoes its verb (additive — the page rail picks the
    // verb-specific completion behavior; errors and status stay unchanged).
    return { ok: true as const, intent: "reply" as const };
  }

  if (intent === "set-status") {
    const status = form.get("status");
    if (
      typeof status !== "string" ||
      !(THREAD_WORK_STATUSES as readonly string[]).includes(status)
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await saveWorkstate(orgContext, {
      threadId: params.threadId,
      viewerPersonId: session.personId,
      status: status as ThreadWorkStatus,
    });
    if ("refused" in result) {
      return data({ error: messageRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return { ok: true as const, intent: "set-status" as const, status: status as ThreadWorkStatus };
  }

  // Assignment is self-only. A generic person picker could expose candidates
  // because staff and candidates share the person model.
  if (intent === "assign" || intent === "unassign") {
    const result = await saveWorkstate(orgContext, {
      threadId: params.threadId,
      viewerPersonId: session.personId,
      assigneePersonId: intent === "assign" ? session.personId : null,
    });
    if ("refused" in result) {
      return data({ error: messageRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return { ok: true as const, intent };
  }

  // The company records an agreement independent of a job (ADR-0229): the fact only — no terms,
  // no message. The actor is the
  // session person; the seam re-resolves the chat and the pair and refuses
  // with zero writes (thread_not_found / thread_closed / not_thread_staff /
  // already_recorded / already_agreed).
  if (intent === "record-agreement") {
    const result = await recordAgreementForThread(orgContext, {
      actorPersonId: session.personId,
      threadId: params.threadId,
    });
    if ("refused" in result) {
      return data({ error: agreementRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return { ok: true as const, intent: "record-agreement" as const };
  }

  // The room's interview slot verbs (the first proposal opens the
  // selection record). The pair axis —
  // (jobId, personId) — is re-resolved SERVER-SIDE from the thread's subject
  // and candidate participant, never trusted from the form; the DB choke
  // points re-check engagement, mutuality, candidacy absence, the slot
  // machine, and the declined gate with typed zero-write refusals.
  if (intent === "propose-slot") {
    const detail = await loadMessageThread(orgContext, session.personId, params.threadId);
    // The slot refers to the chat's CURRENT topic — the job, or the agreed
    // terms (ADR-0229) — resolved here from the thread, never from the form.
    const topic =
      detail === null
        ? null
        : detail.jobId !== null
          ? { kind: "job" as const, jobId: detail.jobId }
          : detail.topic?.kind === "agreement"
            ? { kind: "agreement" as const, agreementId: detail.topic.agreementId }
            : null;
    if (detail === null || topic === null || detail.candidatePersonId === null) {
      return data({ error: messageRefusalLabel(t, "thread_not_found") }, { status: 400 });
    }
    const date = form.get("date");
    const start = form.get("start");
    const end = form.get("end");
    const timeZone = timeZoneSchema.safeParse(form.get("timeZone"));
    // An empty or shapeless date, then an empty or shapeless start, each the
    // FIELD's refusal (D-216): it renders under that field, not in the
    // Banner. A bad zone is the hidden carrier's, so it stays in the Banner.
    if (typeof date !== "string" || !DATE_PATTERN.test(date) || !isCalendarDate(date)) {
      return data(
        { error: t("messages:slots.startsAtRequired"), field: "date" as const },
        { status: 400 },
      );
    }
    if (typeof start !== "string" || !TIME_PATTERN.test(start)) {
      return data(
        { error: t("messages:slots.startsAtRequired"), field: "start" as const },
        { status: 400 },
      );
    }
    if (!timeZone.success) {
      return data({ error: t("messages:slots.startsAtRequired") }, { status: 400 });
    }
    if (typeof end === "string" && end !== "" && !TIME_PATTERN.test(end)) {
      return data({ error: t("messages:slots.endsAtInvalid") }, { status: 400 });
    }
    const startsAt = zonedDateTimeToUtc(date, start, timeZone.data);
    const endsAt =
      typeof end === "string" && end !== ""
        ? zonedDateTimeToUtc(date, end, timeZone.data)
        : undefined;
    // Refuse end <= start here with zero writes; the DB choke point's
    // InterviewSlotDateOrderError stays the backstop, never the messenger.
    if (endsAt !== undefined && endsAt.getTime() <= startsAt.getTime()) {
      return data({ error: t("messages:slots.endsAtInvalid") }, { status: 400 });
    }
    // A start at or before now (the posted zone's instant): refused here with
    // zero writes and bound to the date field; the choke's
    // InterviewSlotInPastError stays the backstop. The date input's `min`
    // stops earlier days in the browser; today's past hours reach here.
    if (startsAt.getTime() <= Date.now()) {
      return data(
        { error: t("messages:slots.slotInPast"), field: "date" as const },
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
              ? t("messages:slots.contactChannelRequired")
              : t("messages:slots.contactInvalid"),
        },
        { status: 400 },
      );
    }
    const result = await proposeConversationSlotForThread(orgContext, {
      topic,
      personId: detail.candidatePersonId,
      startsAt,
      ...(endsAt !== undefined && { endsAt }),
      ...(slotContact.contact !== undefined && { contact: slotContact.contact }),
    });
    if ("refused" in result) {
      // Agreed terms never reopen, so the job's "once they express interest
      // again" would be untrue of them.
      const error =
        result.refused === "candidate_withdrawn" && topic.kind === "agreement"
          ? t("messages:slots.withdrawnTermsNote")
          : conversationSlotRefusalLabel(t, result.refused);
      return data({ error }, { status: 400 });
    }
    return { ok: true as const, intent: "propose-slot" as const };
  }

  if (intent === "confirm-slot" || intent === "cancel-slot") {
    const slotId = form.get("slotId");
    // A tampered (non-UUID) hidden-field id 400s here, never a raw cast error.
    if (typeof slotId !== "string" || !STRICT_UUID_PATTERN.test(slotId)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result =
      intent === "confirm-slot"
        ? // The session person is the recorded confirmer (decision-log actor).
          await confirmConversationSlot(orgContext, { slotId, actorPersonId: session.personId })
        : await cancelConversationSlot(orgContext, { slotId, actorPersonId: session.personId });
    if ("refused" in result) {
      return data({ error: conversationSlotRefusalLabel(t, result.refused) }, { status: 400 });
    }
    // The cancel's answer rides along so the rail can pick the terminal report.
    return {
      ok: true as const,
      intent,
      ...(result.interview !== undefined && { interview: result.interview }),
    };
  }

  // The employer's one move inside a match, from the chat (product
  // canon §3 4.): the same choke and the same gates as the candidate detail
  // page — the checked rows name the jobs, the thread names the person
  // (server-side, never from the form), and a closed chat refuses before
  // any read of the picker.
  if (intent === "propose") {
    const detail = await loadMessageThread(orgContext, session.personId, params.threadId);
    if (detail === null || detail.candidatePersonId === null) {
      return data({ error: messageRefusalLabel(t, "thread_not_found") }, { status: 400 });
    }
    if (detail.closedAt !== null) {
      return data({ error: messageRefusalLabel(t, "thread_closed") }, { status: 400 });
    }
    const jobIds = form
      .getAll("jobIds")
      .filter((value): value is string => typeof value === "string");
    const terms = form.get("terms") === "1";
    if (
      (jobIds.length === 0 && !terms) ||
      new Set(jobIds).size !== jobIds.length ||
      jobIds.some((jobId) => !STRICT_UUID_PATTERN.test(jobId))
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await proposeJobsForPerson(orgContext, {
      gpc: selectionGpc(request),
      actorPersonId: session.personId,
      personId: detail.candidatePersonId,
      jobIds,
      terms,
    });
    if ("refused" in result) {
      // A refusal the one question relayed is 409, its sentence the module's
      // to say through the text point; the core's own refusals are 400.
      return data(
        { error: proposalRefusalMessage(t, result) },
        { status: result.relayed === true ? 409 : 400 },
      );
    }
    return {
      ok: true as const,
      intent: "propose" as const,
      proposed: result.jobs,
      ...(result.terms !== null && { proposedTerms: true as const }),
    };
  }

  // The post-interview verdict on the agreed-terms seat (D-069): the chat's
  // slot section owns the outcome, so passing and declining go through the
  // SAME verdict seam the pipeline page uses (declined composes the terminal
  // transition with its mandatory reason). The slot must be one of
  // THIS chat's, on the agreement topic — a job topic's home is the pipeline
  // page — and the choke re-checks INTERVIEW_DONE and the active state.
  if (intent === "record-verdict") {
    const detail = await loadMessageThread(orgContext, session.personId, params.threadId);
    if (detail === null || detail.candidatePersonId === null) {
      return data({ error: messageRefusalLabel(t, "thread_not_found") }, { status: 400 });
    }
    const slotId = form.get("slotId");
    const verdict = interviewSlotEmployerVerdictSchema.safeParse(form.get("verdict"));
    if (
      detail.topic?.kind !== "agreement" ||
      typeof slotId !== "string" ||
      !STRICT_UUID_PATTERN.test(slotId) ||
      !detail.interviewSlots.some((slot) => slot.id === slotId) ||
      !verdict.success
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    if (verdict.data !== "declined" && hasStrayDeclineFields(form)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const decline = verdict.data === "declined" ? declineReasonFrom(form, t) : undefined;
    if (decline !== undefined && "error" in decline) {
      return data({ error: decline.error }, { status: 400 });
    }
    const result = await recordVerdictForEmployer(orgContext, {
      personId: session.personId,
      slotId,
      verdict: verdict.data,
      ...(decline !== undefined && { decline: decline.decline }),
    });
    if ("refused" in result) {
      return data({ error: pipelineRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return { ok: true as const, intent: "record-verdict" as const, verdict: verdict.data };
  }

  // The company passes on agreed terms of THIS chat — the current topic's or
  // an earlier one's — also before any interview was proposed. The terms must
  // be among the chat's own as this staff member reads them, their selection
  // still running and before an offer; while a completed interview waits for
  // its result, the interview's own pass records both, so this hand is gone.
  if (intent === "end-agreed-terms") {
    const detail = await loadMessageThread(orgContext, session.personId, params.threadId);
    if (detail === null || detail.candidatePersonId === null) {
      return data({ error: messageRefusalLabel(t, "thread_not_found") }, { status: 400 });
    }
    const agreementId = form.get("agreementId");
    const terms = detail.agreedTerms.find((entry) => entry.agreementId === agreementId);
    if (
      typeof agreementId !== "string" ||
      terms === undefined ||
      detail.closedAt !== null ||
      !agreedTermsTakePass(terms)
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const decline = declineReasonFrom(form, t);
    if ("error" in decline) {
      return data({ error: decline.error }, { status: 400 });
    }
    const result = await endSelectionForEmployer(orgContext, {
      personId: session.personId,
      seat: { kind: "agreement", agreementId },
      decline: decline.decline,
    });
    if ("refused" in result) {
      return data({ error: pipelineRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return { ok: true as const, intent: "end-agreed-terms" as const };
  }

  // The company passes on a job of THIS chat — the current topic's or an
  // earlier one's — that both sides want to talk about, before any interview
  // was proposed. The job must stand in the chat's own list as this staff
  // member reads it; the write refuses a selection that has already ended.
  if (intent === "end-job-selection") {
    const detail = await loadMessageThread(orgContext, session.personId, params.threadId);
    if (detail === null || detail.candidatePersonId === null) {
      return data({ error: messageRefusalLabel(t, "thread_not_found") }, { status: 400 });
    }
    const jobId = form.get("jobId");
    const job = detail.mutualJobs.find((entry) => entry.jobId === jobId);
    if (job === undefined || detail.closedAt !== null) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const decline = declineReasonFrom(form, t);
    if ("error" in decline) {
      return data({ error: decline.error }, { status: 400 });
    }
    const result = await endSelectionForEmployer(orgContext, {
      personId: session.personId,
      seat: { kind: "job", jobId: job.jobId, personId: detail.candidatePersonId },
      decline: decline.decline,
    });
    if ("refused" in result) {
      return data({ error: pipelineRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return { ok: true as const, intent: "end-job-selection" as const };
  }

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

/** One agreed terms of the chat as the loader serializes it (dates → ISO strings). */
interface ThreadAgreedTerms {
  agreementId: string;
  agreedAt: string | Date;
  state: CandidacyState | null;
  running: boolean;
  awaitsResult: boolean;
}

/** One job of the chat with mutual interest and no interview proposed, as the loader serializes it. */
interface ThreadMutualJob {
  jobId: string;
  jobTitle: string;
  mutualSince: string | Date;
  /** How the selection ended before an interview; null while nobody ended it. */
  state: "declined" | "withdrawn" | null;
}

/**
 * Whether the terms' row takes the company's pass: their selection still
 * runs, no offer was made, and no completed interview waits for its result
 * (that interview's own pass records the result and the end together).
 */
function agreedTermsTakePass(terms: {
  state: CandidacyState | null;
  running: boolean;
  awaitsResult: boolean;
}): boolean {
  return (
    terms.running &&
    !terms.awaitsResult &&
    (terms.state === null ||
      (PRE_OFFER_CANDIDACY_STATES as readonly string[]).includes(terms.state))
  );
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

const LINK_CLASSES = STANDALONE_LINK_CLASSES;
const SECTION_HEADING_CLASSES = "mb-2.5 font-bold text-fg text-title";

/** One interview slot of the pair's selection record as the loader serializes it (dates → ISO strings). */
interface ThreadInterviewSlot {
  id: string;
  status: InterviewSlotStatus;
  startsAt: string | Date;
  endsAt: string | Date | null;
  candidateResponse: InterviewSlotResponse | null;
  respondedAt: string | Date | null;
  confirmedAt: string | Date | null;
  employerVerdict: InterviewSlotEmployerVerdict | null;
  employerVerdictAt: string | Date | null;
  candidateVerdict: InterviewSlotCandidateVerdict | null;
  candidateVerdictAt: string | Date | null;
  /** A confirmed interview's cancellation record (product canon §3 8); nulls on a proposed slot's withdrawal. */
  cancelledAt: string | Date | null;
  cancelledBy: InterviewSlotCancelledBy | null;
  /** The staff member who cancelled; null for the candidate's cancellation, a credential's, or an erased person. */
  cancelledByName: string | null;
  /** The candidate's own words about the times that suit them; null when none. */
  candidateAvailabilityNote: string | null;
  /** The interview happened — the loader's serve-time INTERVIEW_DONE judgement. */
  done: boolean;
  /** The confirmed interview's start has passed — the loader's serve-time INTERVIEW_STARTED judgement. */
  started: boolean;
}

/** The seat's candidacy as the loader delivers it — its stance is the chat's to say on the agreed terms (D-069). */
interface ThreadCandidacy {
  id: string;
  state: CandidacyState;
}

/** Status chip tones follow the shared StateChip vocabulary (progress/record/closed). */
const SLOT_STATUS_TONES: Record<InterviewSlotStatus, "progress" | "record" | "closed"> = {
  proposed: "progress",
  confirmed: "record",
  cancelled: "closed",
};

function hasResultPair(stanceHome: boolean, slot: ThreadInterviewSlot) {
  return (
    stanceHome && slot.done && (slot.employerVerdict !== null || slot.candidateVerdict !== null)
  );
}

/**
 * The room's interview slot section (the first proposal opens the
 * selection record): the pair's slot rows with
 * status + the candidate's response, per-row confirm/cancel, and the propose
 * form (the `pipeline-candidacy` slot form's shape — date + 15-minute-step
 * times in the effective zone). A job subject or an agreed-terms topic opens
 * it (the call site has the exact condition). The propose form also requires
 * an open room, no standing withdrawal and, on a job subject, the MUTUAL pair
 * (the DB precondition); the slot rows show without it.
 */
function InterviewSlotSection({
  slots,
  candidacy,
  candidateName,
  pairMutual,
  awaitsRenewedInterest,
  topicKind,
  roomClosed,
  effectiveTimeZone,
  locale,
  threadId,
  slotProposal,
  dateError,
  startError,
  answer,
  onSubmit,
}: {
  slots: ThreadInterviewSlot[];
  threadId: string;
  /** The overlap offered first; null while the room is closed or has no candidate. */
  slotProposal: SlotProposalOutput | null;
  /** The candidate's display name for the cancellation and quote lines (the sys rows' `name`). */
  candidateName: string;
  /** The seat's candidacy — null before the first proposal, or once the candidate is erased. */
  candidacy: ThreadCandidacy | null;
  pairMutual: boolean;
  /** The person withdrew from the topic's job and has not said they are interested again. */
  awaitsRenewedInterest: boolean;
  /** The seat the slots refer to (ADR-0229): the agreed terms are mutual by their proceed answer. */
  topicKind: "job" | "agreement";
  /** The sharing-end clock closed the room — the propose arm goes. */
  roomClosed: boolean;
  effectiveTimeZone: string;
  locale: string;
  /** The action's date-bound refusal — a past start, an empty date (null = none). */
  dateError: string | null;
  /** The action's start-bound refusal — an empty start (null = none). */
  startError: string | null;
  /** The rail's latest answer, whose identity marks an arrival for the field refusals. */
  answer: unknown;
  onSubmit: (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation("messages");
  const slotsHeadingId = useId();
  const statusLabels = slotStatusLabels(t);
  // The two empty checks before the send (D-216): the browser's bubble never
  // speaks (`noValidate`); the catalog's sentence goes under the empty field.
  const [dateRefusal, setDateRefusal] = useFieldRefusal(dateError, answer);
  const [startRefusal, setStartRefusal] = useFieldRefusal(startError, answer);
  // The propose fields stay uncontrolled; this mirror feeds the per-slot
  // word and lets a pressed overlap write the three values.
  const [fields, setFields] = useState<SlotFields>(EMPTY_SLOT_FIELDS);
  const dateRef = useRef<HTMLInputElement>(null);
  const startRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLInputElement>(null);
  const fitFace = useSlotFitNote({
    record: { threadId },
    fields,
    timeZone: effectiveTimeZone,
    locale,
    separator: t("profile:editor.period.rangeSeparator"),
  });
  const pickOverlap = (picked: SlotFields) => {
    if (dateRef.current) dateRef.current.value = picked.date;
    if (startRef.current) startRef.current.value = picked.start;
    if (endRef.current) endRef.current.value = picked.end;
    setFields(picked);
  };
  // The one armed cancel confirmation at a time (D-139): a confirmed
  // interview's Cancel button asks for confirmation in place. A proposed slot's
  // withdrawal stays one press.
  const [armedCancelSlotId, setArmedCancelSlotId] = useState<string | null>(null);
  const dateTimeLabel = (value: string | Date) =>
    formatZonedDateTime(new Date(value), effectiveTimeZone, locale);
  // The agreed-terms seat's stance home (D-069): the stance line and the
  // completed slot's pass and decline actions live here. A job topic's home stays the
  // pipeline page. The hands stand while the interview happened, no verdict
  // is recorded yet and the seat is still post-interview (pre-offer) — the
  // verdict verb refuses the rest. A closed room keeps them: the record of
  // an interview that happened sits outside the sharing clock's closure.
  const stanceHome = topicKind === "agreement" && candidacy !== null;
  const awaitsVerdict = (slot: ThreadInterviewSlot) =>
    stanceHome &&
    slot.done &&
    slot.employerVerdict === null &&
    (PRE_OFFER_CANDIDACY_STATES as readonly string[]).includes(candidacy.state);
  const resultPair = (slot: ThreadInterviewSlot) =>
    `${t("pipeline:candidacy.resultPairOwn")}: ${
      slot.employerVerdict === null
        ? t("pipeline:candidacy.resultPairPending")
        : slot.employerVerdict === "passed"
          ? t("pipeline:candidacy.resultPairPassed", {
              date: dateTimeLabel(slot.employerVerdictAt ?? slot.startsAt),
            })
          : t("pipeline:candidacy.resultPairDeclined")
    } / ${t("pipeline:candidacy.resultPairCandidate")}: ${
      slot.candidateVerdict === "continue" && slot.candidateVerdictAt !== null
        ? t("pipeline:candidacy.resultPairContinue", {
            date: dateTimeLabel(slot.candidateVerdictAt),
          })
        : t("pipeline:candidacy.resultPairPending")
    }`;
  const slotLabel = (slot: ThreadInterviewSlot) =>
    formatSlotLabel(
      new Date(slot.startsAt),
      slot.endsAt === null ? null : new Date(slot.endsAt),
      effectiveTimeZone,
      locale,
      t("profile:editor.period.rangeSeparator"),
    );
  return (
    // A frame (§12): a cancelled interview's hand leaves, and the page's
    // heading is dozens of Tabs above the slots (D-420).
    <section
      aria-labelledby={slotsHeadingId}
      {...LIST_FRAME_PROPS}
      className="space-y-3 outline-none"
      data-testid="thread-slot-section"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 id={slotsHeadingId} className={SECTION_HEADING_CLASSES}>
          {t("slots.heading")}
        </h3>
        {/* The one zone every slot and time on this face is read in (one zone per page) — named once, where the slots are. */}
        <p className="m-0 text-fg-muted text-sub" data-testid="time-zone-note">
          {t("common:ui.timeZoneNote", { zone: effectiveTimeZone })}
        </p>
      </div>
      {stanceHome ? (
        // The stance line: the candidacy's state in the shared chip — a
        // current position, not a decision, so the progress tones stand and
        // only the hire decision's `accepted` reads as a record (§9 ①).
        <p className="flex flex-wrap items-center gap-2" data-testid="thread-slot-stance">
          <span className="text-fg-muted text-sub">{t("pipeline:candidacy.nowHeading")}</span>
          <StateChip state={candidacy.state} />
        </p>
      ) : null}
      <div className="space-y-3">
        {slots.length === 0 ? (
          <p className="text-fg-faint text-sub" data-testid="thread-slots-empty">
            {t("slots.empty")}
          </p>
        ) : (
          <ul className="flex list-none flex-col gap-2 p-0" data-testid="thread-slots">
            {slots.map((slot) => (
              <li key={slot.id} className="flex flex-wrap items-center gap-2">
                {/* A child of a wrapping row, as wide as its label: it folds itself. */}
                <span
                  className="wrap-anywhere text-body text-fg"
                  data-testid={`thread-slot-${slot.id}`}
                >
                  {slotLabel(slot)}
                </span>
                <StateChip
                  tone={SLOT_STATUS_TONES[slot.status]}
                  data-testid={`thread-slot-status-${slot.id}`}
                >
                  {statusLabels[slot.status]}
                </StateChip>
                {slot.status !== "cancelled" ? (
                  <span
                    className="text-fg-muted text-meta"
                    data-testid={`thread-slot-response-${slot.id}`}
                  >
                    {slotResponseLabel(t, slot.candidateResponse)}
                  </span>
                ) : null}
                {/* A confirmed interview's cancellation: who and when, beside
                  the chip (D-139); a proposed slot's withdrawal — and a
                  recorded reproposal, which also stamps the instant — say
                  nothing here: the record is the interview's. */}
                {slot.status === "cancelled" &&
                slot.cancelledAt !== null &&
                slot.confirmedAt !== null ? (
                  <span
                    className="text-fg-muted text-meta"
                    data-testid={`thread-slot-cancelled-${slot.id}`}
                  >
                    {slot.cancelledBy === "candidate"
                      ? t("slots.cancelledBy", {
                          actor: candidateName,
                          date: formatZonedShortDate(
                            new Date(slot.cancelledAt),
                            effectiveTimeZone,
                            locale,
                          ),
                        })
                      : slot.cancelledByName !== null
                        ? t("slots.cancelledBy", {
                            actor: slot.cancelledByName,
                            date: formatZonedShortDate(
                              new Date(slot.cancelledAt),
                              effectiveTimeZone,
                              locale,
                            ),
                          })
                        : t("slots.cancelledNoActor", {
                            date: formatZonedShortDate(
                              new Date(slot.cancelledAt),
                              effectiveTimeZone,
                              locale,
                            ),
                          })}
                  </span>
                ) : null}
                {/* The candidate's own words about the times that suit them,
                  under the decline or the cancellation (D-139): quoted as
                  theirs, material for the next proposal, never a reason. */}
                {slot.candidateAvailabilityNote !== null ? (
                  <p
                    className="m-0 basis-full text-fg-muted text-meta"
                    data-testid={`thread-slot-note-${slot.id}`}
                  >
                    {t("slots.availabilityNote", {
                      name: candidateName,
                      note: slot.candidateAvailabilityNote,
                    })}
                  </p>
                ) : null}
                {slot.status === "confirmed" ? (
                  // Resource-route download — document nav (<a>), never a client <Link>.
                  <a
                    href={`/interview-slots/${slot.id}/calendar.ics`}
                    className={LINK_CLASSES}
                    data-testid={`thread-slot-ics-${slot.id}`}
                  >
                    {t("slots.downloadIcs")}
                  </a>
                ) : null}
                {hasResultPair(stanceHome, slot) ? (
                  <span
                    className="text-fg-muted text-meta"
                    data-testid={`thread-slot-verdict-${slot.id}`}
                  >
                    {resultPair(slot)}
                  </span>
                ) : null}
                {awaitsVerdict(slot) ? (
                  <>
                    <Form method="post" className="inline-flex" onSubmit={onSubmit}>
                      <input type="hidden" name="_action" value="record-verdict" />
                      <input type="hidden" name="slotId" value={slot.id} />
                      <input type="hidden" name="verdict" value="passed" />
                      <Button
                        type="submit"
                        size="sm"
                        data-testid={`thread-slot-verdict-passed-${slot.id}`}
                      >
                        {t("pipeline:candidacy.verdictPass")}
                      </Button>
                    </Form>
                    <VerdictDeclineSection
                      verdictSlotId={slot.id}
                      submitSave={onSubmit}
                      testIds={{
                        open: `thread-slot-decline-open-${slot.id}`,
                        confirm: `thread-slot-decline-confirm-${slot.id}`,
                      }}
                    />
                  </>
                ) : null}
                {slot.status === "proposed" ? (
                  <Form method="post" className="inline-flex" onSubmit={onSubmit}>
                    <input type="hidden" name="_action" value="confirm-slot" />
                    <input type="hidden" name="slotId" value={slot.id} />
                    <Button type="submit" size="sm" data-testid={`thread-slot-confirm-${slot.id}`}>
                      {t("slots.confirm")}
                    </Button>
                  </Form>
                ) : null}
                {/* Once the confirmed interview has started the cancel hand is
                  gone and one sentence stands in its place (D-139);
                  the calendar link above stays. */}
                {slot.status === "proposed" ? (
                  <Form method="post" className="inline-flex" onSubmit={onSubmit}>
                    <input type="hidden" name="_action" value="cancel-slot" />
                    <input type="hidden" name="slotId" value={slot.id} />
                    <Button type="submit" size="sm" data-testid={`thread-slot-cancel-${slot.id}`}>
                      {t("slots.cancel")}
                    </Button>
                  </Form>
                ) : null}
                {slot.status === "confirmed" && !slot.started ? (
                  // A confirmed interview is the pair's promise: one confirmation
                  // in place before it goes (D-139 — the withdraw's shape, no
                  // modal, no reason, terminal). Enter never skips it: the form
                  // submits only from the armed second step.
                  <Form
                    method="post"
                    className="inline-flex basis-full"
                    onSubmit={(event) => {
                      if (armedCancelSlotId !== slot.id) {
                        event.preventDefault();
                        return;
                      }
                      setArmedCancelSlotId(null);
                      onSubmit(event);
                    }}
                  >
                    <input type="hidden" name="_action" value="cancel-slot" />
                    <input type="hidden" name="slotId" value={slot.id} />
                    <Confirm
                      variant="danger"
                      armed={armedCancelSlotId === slot.id}
                      onArmedChange={(armed) => setArmedCancelSlotId(armed ? slot.id : null)}
                      cancelLabel={t("slots.cancelDismiss")}
                      question={
                        <span data-testid={`thread-slot-cancel-question-${slot.id}`}>
                          {t("slots.cancelConfirmQuestion", {
                            slot: slotLabel(slot),
                            name: candidateName,
                          })}
                        </span>
                      }
                      trigger={
                        <Button size="sm" data-testid={`thread-slot-cancel-${slot.id}`}>
                          {t("slots.cancel")}
                        </Button>
                      }
                    >
                      <Button
                        type="submit"
                        size="sm"
                        variant="danger"
                        data-testid={`thread-slot-cancel-confirm-${slot.id}`}
                      >
                        {t("slots.cancelConfirm")}
                      </Button>
                    </Confirm>
                  </Form>
                ) : null}
                {slot.started ? (
                  <p
                    className="m-0 basis-full text-fg-muted text-meta"
                    data-testid={`thread-slot-started-${slot.id}`}
                  >
                    {t("slots.started")}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {/* Agreed terms the person withdrew from never reopen (the answer was
            given once), and a job they withdrew from reopens on their
            renewed interest alone: no propose form is drawn rather than one
            that always refuses (README §13). */}
        {(pairMutual || topicKind === "agreement") &&
        !roomClosed &&
        !awaitsRenewedInterest &&
        !(topicKind === "agreement" && candidacy?.state === "withdrawn") ? (
          <Form
            method="post"
            className="flex flex-wrap items-end gap-3 border-border border-t pt-4"
            data-testid="thread-slot-propose-form"
            noValidate
            onSubmit={(event) => {
              if ((dateRef.current?.value ?? "") === "") {
                event.preventDefault();
                setDateRefusal(t("slots.startsAtRequired"));
                dateRef.current?.focus();
                return;
              }
              if ((startRef.current?.value ?? "") === "") {
                event.preventDefault();
                setStartRefusal(t("slots.startsAtRequired"));
                startRef.current?.focus();
                return;
              }
              onSubmit(event);
            }}
          >
            {/* Send the effective IANA zone because the server cannot infer the device zone. */}
            <input type="hidden" name="_action" value="propose-slot" />
            <input type="hidden" name="timeZone" value={effectiveTimeZone} />
            <SlotOverlapList
              slotProposal={slotProposal}
              timeZone={effectiveTimeZone}
              locale={locale}
              separator={t("profile:editor.period.rangeSeparator")}
              heading={t("slots.overlapHeading")}
              note={
                slotProposal?.basis === "interviewer"
                  ? t("slots.overlapNoteInterviewer", {
                      names: slotProposal.basisNames.join(", "),
                    })
                  : t("slots.overlapNoteViewer")
              }
              testIdPrefix="thread-slot-"
              onPick={pickOverlap}
            />
            <Field
              label={t("slots.dateLabel")}
              className="w-40"
              error={dateRefusal}
              errorTestId="thread-slot-propose-date-error"
            >
              <Input
                ref={dateRef}
                type="date"
                name="date"
                // Today in the effective zone, read at render: earlier days never leave the
                // browser; a past hour of today — or a page left open across local midnight,
                // whose `min` still says yesterday — is the action's refusal.
                min={zonedCalendarDate(new Date(), effectiveTimeZone)}
                data-testid="thread-slot-propose-date"
                invalid={dateRefusal !== null}
                onChange={(event) => {
                  setDateRefusal(null);
                  setFields((current) => ({ ...current, date: event.target.value }));
                }}
              />
            </Field>{" "}
            <Field
              label={t("slots.startLabel")}
              className="w-28"
              error={startRefusal}
              errorTestId="thread-slot-propose-start-error"
            >
              <Input
                ref={startRef}
                type="time"
                name="start"
                step={900}
                data-testid="thread-slot-propose-start"
                invalid={startRefusal !== null}
                onChange={(event) => {
                  setStartRefusal(null);
                  setFields((current) => ({ ...current, start: event.target.value }));
                }}
              />
            </Field>{" "}
            <span aria-hidden="true" className="pb-2 text-fg-faint">
              {t("profile:editor.period.rangeSeparator")}
            </span>{" "}
            <Field label={t("slots.endLabel")} className="w-28">
              <Input
                ref={endRef}
                type="time"
                name="end"
                step={900}
                data-testid="thread-slot-propose-end"
                onChange={(event) =>
                  setFields((current) => ({ ...current, end: event.target.value }))
                }
              />
            </Field>{" "}
            {/* The per-slot word (D-139): a fact beside the fields; the submit
              stays live. A word that could not be read says so here (D-295). */}
            <SlotFitNote
              face={fitFace}
              outside={(slot) => t("slots.fitOutside", { slot })}
              unchecked={t("slots.fitUnchecked", {
                defaultValue:
                  "Could not check whether this time is outside the availability the candidate registered. You can still propose it.",
              })}
              testId="thread-slot-fit-note"
            />
            {/* The day-of contact row (D-044): three optional fields, one
              JobContact; empty = the posting's contact resolves. */}
            <div className="flex w-full flex-wrap items-end gap-3">
              <Field label={t("slots.contactPhoneLabel")} className="w-40">
                <Input
                  type="tel"
                  name={INTERVIEW_SLOT_CONTACT_FIELDS.phone}
                  autoComplete="off"
                  data-testid="thread-slot-propose-contact-phone"
                />
              </Field>{" "}
              <Field label={t("slots.contactEmailLabel")} className="w-56">
                <Input
                  type="email"
                  name={INTERVIEW_SLOT_CONTACT_FIELDS.email}
                  autoComplete="off"
                  data-testid="thread-slot-propose-contact-email"
                />
              </Field>{" "}
              <Field label={t("slots.contactNoteLabel")} className="min-w-40 flex-1">
                <Input
                  type="text"
                  name={INTERVIEW_SLOT_CONTACT_FIELDS.note}
                  data-testid="thread-slot-propose-contact-note"
                />
              </Field>
              <p
                className="w-full text-fg-faint text-sub"
                data-testid="thread-slot-propose-contact-hint"
              >
                {/* An agreement seat has no posting to fall back on (D-061). */}
                {topicKind === "agreement"
                  ? t("slots.contactHintAgreedTerms")
                  : t("slots.contactHint")}
              </p>
            </div>
            <Button type="submit" variant="solid" data-testid="thread-slot-propose">
              {t("slots.propose")}
            </Button>
          </Form>
        ) : roomClosed ? null : topicKind === "agreement" ||
          (pairMutual && awaitsRenewedInterest) ? (
          // The pair is mutual here, so the not-mutual sentence would be a lie:
          // say what did happen — on a job, in the words of the refusal.
          <p className="text-fg-muted text-meta" data-testid="thread-slot-withdrawn-note">
            {topicKind === "agreement"
              ? t("slots.withdrawnTermsNote")
              : conversationSlotRefusalLabel(t, "candidate_withdrawn")}
          </p>
        ) : (
          // Closure is silent here on purpose: the section-level closed note
          // already says why, and the not-mutual sentence would be a lie. Only a genuinely
          // non-mutual pair reads that reason.
          <p className="text-fg-muted text-meta" data-testid="thread-slot-locked-note">
            {t("slots.notMutualNote")}
          </p>
        )}
      </div>
    </section>
  );
}

/** One thread message as the loader serializes it (dates → ISO strings). */
interface ThreadMessage {
  id: string;
  senderPersonId: string;
  origin: "human" | "agent";
  body: string;
  createdAt: string | Date;
  senderName: string | null;
  senderRole: "candidate" | "employer" | null;
}

/**
 * The action's response shapes — the pane's one fetcher rail is typed on
 * it — plus the `clientAction`'s answer when a send never reached a verdict.
 */
type SaveData =
  | TransportFailed
  | {
      error: string;
      /** Present when the refusal belongs to one field: it renders at that field, not in the Banner. */
      field?: "date" | "start" | "body";
    }
  | { ok: true; intent: "set-status"; status: ThreadWorkStatus }
  | { ok: true; intent: "record-verdict"; verdict: InterviewSlotEmployerVerdict }
  | {
      ok: true;
      intent: "propose";
      proposed: Array<{ jobId: string; state: "waiting" | "mutual" }>;
      proposedTerms?: true;
    }
  | {
      ok: true;
      intent:
        | "reply"
        | "assign"
        | "unassign"
        | "propose-slot"
        | "confirm-slot"
        | "cancel-slot"
        | "record-agreement"
        | "end-agreed-terms"
        | "end-job-selection";
      /** `cancel-slot`: true when a confirmed interview was cancelled — the terminal report's key. */
      interview?: boolean;
    };

/**
 * The sys rows the employer room builds by hand: the opening on the birth
 * topic, the topic changes, the proposals after the chat opened, and the
 * pair of rows a confirmed interview leaves — its confirmation and its
 * cancellation (D-139). The ledger and the agent narration are the
 * candidate room's alone.
 */
type EmployerRoomSysEvent =
  | Extract<
      ConversationRoomSysEvent,
      {
        type:
          | "mutualOpened"
          | "agreedTermsOpened"
          | "topicChanged"
          | "agreementReached"
          | "proposed"
          | "proposalRequested";
      }
    >
  | { type: "slotConfirmed"; id: string; occurredAt: Date | string; slot: ThreadInterviewSlot }
  | {
      type: "slotCancelled";
      id: string;
      occurredAt: Date | string;
      slot: ThreadInterviewSlot;
      cancelledBy: InterviewSlotCancelledBy;
    };

/** The pair's latest agreement record as the loader serializes it (`PairAgreementState`, ISO strings). */
interface PairAgreementLike {
  id: string;
  /** `chat` (recorded in this chat) or `proposal` (the jobless proposal from the candidate room). */
  origin?: "chat" | "proposal";
  recordedAt: string | Date;
  answer: "proceed" | "decline" | null;
  answeredAt: string | Date | null;
}

/**
 * The room's agreement record (ADR-0229) between the team's
 * work status and the interview section. The company can record an agreement
 * independent of a job. Show the current state as a line of text, never a
 * chip (D-027), no field for the terms (product canon §3 6.: the record is
 * the fact only, matchwire reads nothing), not amber (a company move, D-060;
 * only the candidate decides whether to proceed with the agreement). The
 * consequence is said before the hand (ADR-0108's prevention side): the
 * record lands in the candidate's Decisions, and their answer moves the topic.
 *
 * - the chat's topic IS the agreement → the date it became the topic, no hand;
 * - a record awaits the answer → the date recorded and whose answer, no hand
 *   (for a proposal, show when it was sent without a job),
 * - the latest record was declined → show the date and let staff record it again
 *   (for a declined proposal, explain that staff can propose again),
 * - otherwise → the hand alone.
 */
function AgreementSection({
  agreement,
  topicOpenedAt,
  candidateLabel,
  dateLabel,
  onSubmit,
}: {
  agreement: PairAgreementLike | null;
  /** When the chat's topic became the agreed terms — non-null iff the topic IS the agreement. */
  topicOpenedAt: string | Date | null;
  candidateLabel: string;
  dateLabel: (value: string | Date) => string;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const { t } = useTranslation("messages");
  const line =
    topicOpenedAt !== null
      ? {
          testId: "thread-agreement-topic-now",
          text: t("thread.agreement.topicNow", { date: dateLabel(topicOpenedAt) }),
        }
      : agreement !== null && agreement.answer === null
        ? {
            testId: "thread-agreement-waiting",
            text: t(
              agreement.origin === "proposal"
                ? "thread.agreement.waitingProposal"
                : "thread.agreement.waiting",
              { date: dateLabel(agreement.recordedAt), name: candidateLabel },
            ),
          }
        : agreement !== null && agreement.answer === "decline"
          ? {
              testId: "thread-agreement-declined",
              text: t(
                agreement.origin === "proposal"
                  ? "thread.agreement.declinedProposal"
                  : "thread.agreement.declined",
                { date: dateLabel(agreement.recordedAt) },
              ),
            }
          : null;
  const handOpen = topicOpenedAt === null && (agreement === null || agreement.answer !== null);
  return (
    <section className="space-y-2" data-testid="thread-agreement">
      <h3 className={SECTION_HEADING_CLASSES}>{t("thread.agreement.heading")}</h3>
      {line === null ? null : (
        <p className="text-body" data-testid={line.testId}>
          {line.text}
        </p>
      )}
      {handOpen ? (
        <Form
          method="post"
          className="space-y-2"
          onSubmit={onSubmit}
          data-testid="thread-agreement-form"
        >
          <input type="hidden" name="_action" value="record-agreement" />
          <div>
            <Button type="submit" data-testid="record-agreement">
              {t("thread.agreement.record")}
            </Button>
          </div>
          <p className="text-fg-muted text-meta" data-testid="thread-agreement-consequence">
            {t("thread.agreement.consequence", { name: candidateLabel })}
          </p>
        </Form>
      ) : null}
    </section>
  );
}

/**
 * The agreed terms of the chat, one row each: the date they were agreed, the
 * state of the selection on them once a record exists, and the company's
 * pass while that selection runs — also before any interview was proposed
 * (ADR-0229 §4). The row is where staff see that the person withdrew: no
 * notice is sent for a withdrawal (ADR-0084), the state stands here. The
 * current topic's state is the slot section's stance line, so its row says
 * the date and offers the hand alone. No hand in a closed chat, on a chat
 * read as a record, from an offer on, or while a completed interview waits
 * for its result (that interview's own pass records both).
 */
function AgreedTermsSection({
  agreedTerms,
  topicAgreementId,
  handsOpen,
  dateLabel,
  busy,
  pressed,
  submitHand,
}: {
  agreedTerms: ThreadAgreedTerms[];
  /** The agreed terms that are the chat's topic now; null on a job topic. */
  topicAgreementId: string | null;
  /** False in a closed chat and on a chat read as a record. */
  handsOpen: boolean;
  dateLabel: (value: string | Date) => string;
  busy: boolean;
  pressed: string | null;
  submitHand: (hand: string) => (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation("messages");
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="space-y-2" data-testid="thread-agreed-terms">
      <h3 id={headingId} className={SECTION_HEADING_CLASSES}>
        {t("thread.topicAgreedTerms")}
      </h3>
      <ul className="flex list-none flex-col gap-2 p-0">
        {agreedTerms.map((terms) => {
          const hand = `end-agreed-terms:${terms.agreementId}`;
          return (
            <li
              key={terms.agreementId}
              className="flex flex-wrap items-center gap-2"
              data-testid={`thread-agreed-terms-${terms.agreementId}`}
            >
              <span className="text-body text-fg">
                {t("thread.agreement.agreedOn", { date: dateLabel(terms.agreedAt) })}
              </span>
              {terms.state !== null && terms.agreementId !== topicAgreementId ? (
                <StateChip
                  state={terms.state}
                  data-testid={`thread-agreed-terms-state-${terms.agreementId}`}
                />
              ) : null}
              {handsOpen && agreedTermsTakePass(terms) ? (
                <VerdictDeclineSection
                  agreementId={terms.agreementId}
                  submitSave={submitHand(hand)}
                  disabled={busy}
                  sending={pressed === hand}
                  testIds={{
                    open: `thread-agreed-terms-pass-open-${terms.agreementId}`,
                    confirm: `thread-agreed-terms-pass-confirm-${terms.agreementId}`,
                  }}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The jobs of the chat that both sides want to talk about and that no
 * interview was proposed on, one row each: since when, and the company's pass
 * on it. A job whose selection ended here keeps its row with its state. From
 * the first proposed interview on, the selection record's own page ends it and
 * the row is gone. No hand in a closed chat or on a chat read as a record.
 */
function MutualJobsSection({
  jobs,
  handsOpen,
  dateLabel,
  busy,
  pressed,
  submitHand,
}: {
  jobs: ThreadMutualJob[];
  /** False in a closed chat and on a chat read as a record. */
  handsOpen: boolean;
  dateLabel: (value: string | Date) => string;
  busy: boolean;
  pressed: string | null;
  submitHand: (hand: string) => (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation("messages");
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="space-y-2" data-testid="thread-mutual-jobs">
      <h3 id={headingId} className={SECTION_HEADING_CLASSES}>
        {t("thread.mutualJobsHeading")}
      </h3>
      <ul className="flex list-none flex-col gap-2 p-0">
        {jobs.map((job) => {
          const hand = `end-job-selection:${job.jobId}`;
          return (
            <li
              key={job.jobId}
              className="flex flex-wrap items-center gap-2"
              data-testid={`thread-mutual-job-${job.jobId}`}
            >
              <span className="text-body text-fg">{job.jobTitle}</span>
              <span className="text-fg-muted text-meta">
                {t("jobs:room.mutualBand.date", { date: dateLabel(job.mutualSince) })}
              </span>
              {job.state !== null ? (
                <StateChip state={job.state} data-testid={`thread-mutual-job-state-${job.jobId}`} />
              ) : handsOpen ? (
                <VerdictDeclineSection
                  jobId={job.jobId}
                  submitSave={submitHand(hand)}
                  disabled={busy}
                  sending={pressed === hand}
                  testIds={{
                    open: `thread-mutual-job-pass-open-${job.jobId}`,
                    confirm: `thread-mutual-job-pass-confirm-${job.jobId}`,
                  }}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The reply composer — controlled so a 400 keeps the body for correction,
 * cleared when its own reply succeeded (no toast: the sender's bubble
 * appearing right below IS the completion surface, and a clean composer is
 * the sent signal). The rail's response identity is the trigger (the
 * company-tell AddRowForm stance); the no-JS post reloads the page, so it
 * needs no effect.
 *
 * While the reply is in flight the box wears the in-flight face (§8): the
 * button busy and disabled, the textarea disabled — the candidate side's
 * mirror. A reply the Banner's hand resends closes the textarea too, since
 * the resend reads it and its success empties it, but the spinner is the
 * Banner's (D-360). An empty body never leaves: no native `required` (a browser
 * bubble is not the §7 inline error, and it lets whitespace through) — the
 * trimmed check puts the action's own sentence under the field, and the
 * action's body refusals (`field: "body"`) land in that same box.
 */
function ReplyComposer({
  draft,
  dateLabel,
  saveData,
  bodyError,
  busy,
  sending,
  replying,
  onSubmit,
}: {
  dateLabel: (value: string) => string;
  draft: Route.ComponentProps["loaderData"]["interviewDraft"];
  saveData: SaveData | undefined;
  /** The action's body-bound refusal (the fetcher's or the no-JS leg's), rendered under the field. */
  bodyError: string | null;
  /** The rail is busy with any send: the button refuses, like the rail's other hands. */
  busy: boolean;
  /** The rail is busy with a reply THIS box's button sent: the spinner. */
  sending: boolean;
  /** The rail is busy with a reply, pressed here or resent by the Banner: the body closed to edits. */
  replying: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation("messages");
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(bodyError);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const replied = saveData !== undefined && "ok" in saveData && saveData.intent === "reply";
  // The ear's copy of the gesture-point change (D-247): the bubble and the
  // emptied box are DOM additions no reader speaks, so the standing status
  // region announces sending at acceptance and success on the
  // reply's own success. Any other answer empties it — a failure's own
  // `role="alert"` (the field's or the Banner's) does the telling.
  const { announce, clear, region: statusRegion } = useSendAnnouncer("reply-status");
  // biome-ignore lint/correctness/useExhaustiveDependencies: saveData identity IS the trigger (the company-tell stance).
  useEffect(() => {
    if (replied) {
      setBody("");
      announce(t("thread.replySentNote"));
    } else clear();
    // Only the reply's own answers touch the box: a body refusal fills it,
    // a sent reply clears it; another hand's answer on the rail leaves the
    // sentence standing until the person types (R3).
    if (bodyError !== null) setError(bodyError);
    else if (replied) setError(null);
  }, [saveData]);
  return (
    <Form
      method="post"
      className="flex flex-col gap-3 border-border-soft border-t pt-4"
      onSubmit={(event) => {
        if (body.trim() === "") {
          event.preventDefault();
          setError(t("thread.bodyRequired"));
          bodyRef.current?.focus();
          return;
        }
        // An accepted send owns the box from here: whatever the rail answers
        // for it (a field refusal fills it again, anything else leaves it
        // empty) — the composer cannot tell whose answer an identity is.
        if (onSubmit(event)) {
          setError(null);
          announce(t("thread.replySending"));
        }
      }}
    >
      <input type="hidden" name="_action" value="reply" />
      {draft && (
        <div id="reply-draft" className="flex flex-col items-start gap-2">
          <p className="text-fg-muted text-meta">
            {t("thread.draftSource", { date: dateLabel(draft.source.occurredAt) })}
          </p>
          <p className="wrap-anywhere">{draft.body}</p>
          <Button
            variant="outline"
            size="sm"
            type="button"
            disabled={busy || body !== ""}
            data-testid="insert-draft"
            onClick={() => {
              setBody(draft.body);
              setError(null);
              bodyRef.current?.focus();
            }}
          >
            {t("thread.insertDraft")}
          </Button>
        </div>
      )}
      <Field label={t("thread.replyLabel")} error={error} errorTestId="reply-body-error">
        <Textarea
          ref={bodyRef}
          name="body"
          data-testid="reply-body"
          rows={3}
          disabled={replying}
          value={body}
          onChange={(event) => {
            setBody(event.target.value);
            setError(null);
          }}
          placeholder={t("thread.replyPlaceholder")}
        />
      </Field>
      <div>
        <Button
          type="submit"
          variant="solid"
          busy={sending}
          disabled={busy}
          data-testid="reply-submit"
        >
          {t("thread.replySubmit")}
        </Button>
        {statusRegion}
      </div>
    </Form>
  );
}

export default function MessageThreadPage(props: Route.ComponentProps) {
  // The reply field and the pending retry belong to the same chat.
  return <MessageThread key={props.loaderData.detail.threadId} {...props} />;
}

function MessageThread({ loaderData, actionData }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("messages");
  const { detail, viewerPersonId, sharedContacts } = loaderData;
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = loaderData.timeZone ?? deviceTimeZone;
  const dateTimeLabel = (value: string | Date) =>
    formatZonedDateTime(new Date(value), effectiveTimeZone, i18n.language);
  // With JS every page-embedded form submits on the pane's one fetcher rail
  // (§1-6): each discrete verb confirms with one verb-specific completion
  // toast, the router's default revalidation refreshes the thread AND the
  // parent inbox list, and the plain form post stays as the no-JS leg (whose
  // responses arrive through actionData below). Reply is the one verb whose
  // result appears at the gesture point — the sender's own bubble — so it
  // fires NO toast; the composer clears instead (its completion surface).
  // A module's fragment's form goes to its own route on the fragment's own
  // submission, off the rail.
  // The scout-slot confirm here is NOT the /org/decisions decided-record verb
  // (ADR-0138 has no row for it), so its toast carries no undo action —
  // cancel stays first-class on the same row as the compensating path.
  const {
    data: saveData,
    busy,
    submitSave,
    retry,
  } = useInPageSave<SaveData>((saved) => {
    // The proposal rides its own fetcher and toast below (the picker's host
    // rail, shared with the candidate detail page).
    if (isTransportFailed(saved) || "error" in saved) return null;
    if (saved.intent === "reply" || saved.intent === "propose") return null;
    if (saved.intent === "set-status" || saved.intent === "assign" || saved.intent === "unassign") {
      return {
        title:
          saved.intent === "set-status"
            ? t("thread.statusSetNote", { status: workStatusLabel(t, saved.status) })
            : saved.intent === "assign"
              ? t("thread.assignedNote")
              : t("thread.unassignedNote"),
        dedupeKey: "message-thread-workstate-saved",
      };
    }
    if (saved.intent === "record-agreement") {
      return {
        title: t("thread.agreement.recordedNote", {
          name: detail.candidateName ?? candidateErasedLabel(t),
        }),
        dedupeKey: "message-thread-agreement-saved",
      };
    }
    if (saved.intent === "end-agreed-terms" || saved.intent === "end-job-selection") {
      // The same end as a declined result, in the same words.
      return {
        title: t("pipeline:candidacy.declinedNote"),
        dedupeKey: "message-thread-verdict-saved",
      };
    }
    if (saved.intent === "record-verdict") {
      // The pipeline page's own completion copy: one verdict, one voice.
      return {
        title:
          saved.verdict === "passed"
            ? t("pipeline:candidacy.verdictPassedNote")
            : t("pipeline:candidacy.declinedNote"),
        dedupeKey: "message-thread-verdict-saved",
      };
    }
    return {
      title:
        saved.intent === "propose-slot"
          ? t("slots.proposedNote")
          : saved.intent === "confirm-slot"
            ? t("slots.confirmedNote")
            : saved.interview === true
              ? // A confirmed interview's cancellation is terminal: the fact
                // alone, no undo (D-139, ADR-0138).
                t("slots.interviewCancelledNote")
              : t("slots.cancelledNote"),
      dedupeKey: "message-thread-slots-saved",
    };
  });
  // The fetcher response outranks actionData in BOTH directions: a later
  // rail save must clear a banner left by an earlier no-JS post.
  const source = saveData ?? actionData;
  // A field-bound refusal renders at its field, never in the Banner: the
  // past start in the slot section, the body's under the reply composer.
  const fieldError =
    source !== undefined && "error" in source && "field" in source && source.field !== undefined
      ? source
      : null;
  const slotDateError = fieldError?.field === "date" ? fieldError.error : null;
  const slotStartError = fieldError?.field === "start" ? fieldError.error : null;
  const replyBodyError = fieldError?.field === "body" ? fieldError.error : null;
  const errored = source !== undefined && "error" in source && fieldError === null;
  // The in-flight face (§8) of the rail's five standing hands — reply, the
  // three statuses, assign/unassign: the one pressed wears `busy`, the rail's
  // other hands are disabled with it (the rail ignores a second send anyway;
  // the face says so). Which hand was pressed is remembered from the rail's
  // acceptance and forgotten once the rail idles, so the Banner's resend
  // spins its own hand and none of these (D-360). EVERY send on the rail
  // passes through here — the slot and agreement sections too, under a key
  // no standing hand wears — so an older hand never spins for a send that is
  // not its own.
  const { pressed, press } = usePressedHand(busy);
  // What the rail's last accepted send is, kept past the idle: `retry`
  // resends that send, so a resent reply closes the box it reads.
  const [lastHand, setLastHand] = useState<string | null>(null);
  const replying = busy && lastHand === "reply";
  const submitHand = (hand: string) => (event: FormEvent<HTMLFormElement>) => {
    const accepted = submitSave(event);
    if (accepted) {
      press(hand);
      setLastHand(hand);
    }
    return accepted;
  };
  // The status hand a person pressed with the focus on it keeps that focus
  // once it is the current status, where the native `disabled` would drop it.
  const { kept, keep, release } = useKeptHand<ThreadWorkStatus>();
  // A send cut off before the server's verdict (the `clientAction` below):
  // the face stays, the Banner says so, and its hand resends the same payload
  // as one more hand on the rail (D-360).
  const sendFailed = isTransportFailed(source);
  const candidateLabel = detail.candidateName ?? candidateErasedLabel(t);
  // The candidate's open request for another job. `?? null` on
  // purpose: a payload predating the field must not render a request.
  const openRequest = detail.proposalRequest ?? null;
  const dateLabel = (value: string | Date) =>
    formatDate(new Date(value), effectiveTimeZone, i18n.language);
  // The proposal picker's own rail: the SAME card the candidate
  // detail page hosts, posting through this fetcher to this thread's URL —
  // the action answers JSON, revalidation refreshes the record's new row and
  // the picker's standing state in place, and the toast is the picker's own.
  // Its answers are the room's, plus this route's `clientAction` saying the
  // post never reached a verdict — a shape the shared toast never sees.
  const proposeFetcher = useFetcher<RoomPostData | TransportFailed>();
  const [proposeOpen, setProposeOpen] = useState(false);
  const proposal = loaderData.proposal ?? null;
  const proposeData = proposeFetcher.data;
  const proposeSendFailed = isTransportFailed(proposeData);
  useProposalToast(
    isTransportFailed(proposeData) ? undefined : proposeData,
    proposal?.options ?? [],
    candidateLabel,
  );
  const proposed =
    proposeFetcher.data !== undefined && "ok" in proposeFetcher.data
      ? proposeFetcher.data
      : undefined;
  // After sending or cancelling, return focus to the job proposal button.
  const closePropose = () => {
    setProposeOpen(false);
    returnToEntryFormDoor(["thread-propose-open"]);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: the answer's identity is the trigger; closePropose is rebuilt per render over stable hands.
  useEffect(() => {
    if (proposed !== undefined) closePropose();
  }, [proposed]);
  const proposeError =
    proposeFetcher.data !== undefined && "error" in proposeFetcher.data
      ? proposeFetcher.data.error
      : null;

  // Whether THIS viewer may write as the company: the routing job's
  // owners and interviewers, and the admins who can see it — the seam's own
  // predicate, read on the detail. The employer participant row is a record of
  // the opening, never the gate.
  const viewerCanReply = detail.viewerCanReply === true;
  // The sharing-end clock's room closure. `!= null` on purpose — an
  // ABSENT field is not a closure, so a payload predating the column can
  // never render a live room as closed.
  const roomClosed = detail.closedAt != null;
  // A chat read as a record (ADR-0149): the exchange, and no hand on it.
  // `=== true` on purpose — a payload predating the field is a live chat.
  const recordOnly = loaderData.recordOnly === true;
  const isAssignee = detail.workstate.assigneePersonId === viewerPersonId;

  /** Actor labels reflect side × origin. Human staff always use their real
   * name, including the viewer's messages; erased senders use a neutral fallback. */
  const senderLabel = (message: ThreadMessage) => messageActorLabel(t, message);

  // Employer and candidate rooms share bubble and fold rendering.
  const messageBubble = (message: ThreadMessage) => (
    <MessageBubble
      key={message.id}
      message={message}
      viewerRole="employer"
      senderLabel={senderLabel(message)}
      meta={t("thread.messageMeta", { dateTime: dateTimeLabel(message.createdAt) })}
    />
  );

  // The chat's own facts as system rows (D-046: one fact, one sentence):
  // the opening on the birth topic and every later topic change, interleaved
  // with the bubbles by time exactly as the candidate room does.
  const topics = [...(detail.topic == null ? [] : [detail.topic]), ...(detail.earlierTopics ?? [])];
  // The birth topic is the read model's (the FIRST row of the history as it
  // was) — never derived from the fold, which keeps a job's later turn
  // (A → B → A), and never an equality with the thread's own clock.
  const birthTopic = detail.birthTopic ?? null;
  // The opening row is a MUTUAL fact, present only with the detail's at-birth
  // fold (`openedByMutualAt`), and stands at the chat's birth above its
  // opening message — the candidate room's own row from the same function. A
  // chat a scout's first message opened has no such row (D-046: one fact, one
  // sentence, and only a fact that exists).
  const opening =
    birthTopic == null
      ? null
      : mutualOpeningRow({
          birthTopic,
          receivedAt: detail.receivedAt,
          openedByMutualAt: detail.openedByMutualAt ?? null,
          mutualOpenedId: "opened",
        });
  const sysEvents: EmployerRoomSysEvent[] = [
    ...(opening === null ? [] : [opening]),
    ...topicChanges(topics, birthTopic),
    // The proposals after the chat opened: one row per proposal,
    // from whichever surface made it; the candidate's answer never lands here.
    ...proposalRows(detail.proposals ?? []),
    // The request lines of this reader's page: one row each,
    // closed ones included — the proposal that closed one is its own row.
    ...proposalRequestRows(detail.proposalRequests ?? []),
    // The pair of rows a confirmed interview leaves (product canon §3 8,
    // D-139): the confirmation, and its cancellation recorded with who and
    // when. Proposals and responses stay in the slot section, not here.
    // `?? []` on purpose: a payload predating the field has no slots to say.
    ...(detail.interviewSlots ?? []).flatMap((slot): EmployerRoomSysEvent[] =>
      slot.confirmedAt === null
        ? []
        : [
            {
              type: "slotConfirmed",
              id: `slot-confirmed-${slot.id}`,
              occurredAt: slot.confirmedAt,
              slot,
            },
            ...(slot.cancelledAt !== null && slot.cancelledBy !== null
              ? [
                  {
                    type: "slotCancelled" as const,
                    id: `slot-cancelled-${slot.id}`,
                    occurredAt: slot.cancelledAt,
                    slot,
                    cancelledBy: slot.cancelledBy,
                  },
                ]
              : []),
          ],
    ),
  ];
  const sysSlotLabel = (slot: ThreadInterviewSlot) =>
    formatSlotLabel(
      new Date(slot.startsAt),
      slot.endsAt === null ? null : new Date(slot.endsAt),
      effectiveTimeZone,
      i18n.language,
      t("profile:editor.period.rangeSeparator"),
    );
  const sysText = (event: EmployerRoomSysEvent): string => {
    const name = detail.candidateName ?? candidateErasedLabel(t);
    switch (event.type) {
      case "mutualOpened":
        return t("thread.sys.opened", {
          name,
          title: jobTopicOf(birthTopic)?.jobTitle ?? jobGoneLabel(t),
        });
      case "topicChanged":
        return t("thread.sys.topicChanged", { name, title: event.title ?? jobGoneLabel(t) });
      case "agreementReached":
        // The one sentence history keeps of an agreement (ADR-0229).
        return t("thread.sys.agreementReached", { name });
      case "agreedTermsOpened":
        // The chat born on the agreed terms: the opening IS the
        // one sentence history keeps of a jobless agreement.
        return t("thread.sys.agreedTermsOpened", { name });
      case "proposed": {
        // One proposal, one sentence (D-046): the titles as the read model
        // orders them. Give the terms row a noun for a title. The option to proceed
        // without a specific job uses wording meant for a checkbox.
        const titles = [
          ...event.jobs.map((job) => job.title ?? jobGoneLabel(t)),
          ...(event.terms ? [t("thread.sys.proposedTerms")] : []),
        ].join(t("thread.topic.joiner"));
        return event.actorName === null
          ? t("thread.sys.proposedNoActor", { titles, name })
          : t("thread.sys.proposed", { actor: event.actorName, titles, name });
      }
      case "proposalRequested":
        // History keeps the request (D-065); the current-state sentence by
        // the propose button says whether it is still open.
        return t("thread.sys.proposalRequested", { name });
      case "slotConfirmed":
        return t("thread.sys.slotConfirmed", { slot: sysSlotLabel(event.slot) });
      case "slotCancelled":
        // Name the candidate or staff member who cancelled in this room's terms, or
        // nobody named when a credential or an erased person cancelled.
        return event.cancelledBy === "candidate"
          ? t("thread.sys.slotCancelledByCandidate", { slot: sysSlotLabel(event.slot), name })
          : event.slot.cancelledByName !== null
            ? t("thread.sys.slotCancelledByStaff", {
                slot: sysSlotLabel(event.slot),
                actor: event.slot.cancelledByName,
              })
            : t("thread.sys.slotCancelledNoActor", { slot: sysSlotLabel(event.slot) });
      default: {
        // Every kind the employer room can hold has its sentence above; a
        // new kind fails here at compile time instead of rendering "".
        event satisfies never;
        return "";
      }
    }
  };
  /** The quote under a cancellation row: the candidate's own words, when written. */
  const sysNote = (event: EmployerRoomSysEvent): string | null =>
    event.type === "slotCancelled" && event.slot.candidateAvailabilityNote !== null
      ? t("thread.sys.availabilityNote", {
          name: detail.candidateName ?? candidateErasedLabel(t),
          note: event.slot.candidateAvailabilityNote,
        })
      : null;
  // The agreement record's seat: the state lines whenever the
  // pair has a record or the topic IS the agreement; the hand once the pair
  // is mutual. `pairMutual` is job-keyed (false on an agreed-terms chat),
  // so the topic and the record open the section on their own.
  const agreementTopic = detail.topic?.kind === "agreement" ? detail.topic : null;
  const pairAgreement = (detail.agreement ?? null) as PairAgreementLike | null;
  const showAgreementSection =
    !roomClosed &&
    viewerCanReply &&
    detail.candidatePersonId !== null &&
    (detail.pairMutual || agreementTopic !== null || pairAgreement !== null);
  const segments = interleaveConversationRoom(detail.messages as ThreadMessage[], sysEvents);

  return (
    <section className="w-full space-y-3" data-testid="message-thread-pane">
      {/* The narrow way back to the list is the parent's (messages.tsx, D-224). */}
      <header className="space-y-2">
        <h2 className="mb-2.5 flex flex-wrap items-baseline gap-x-2 font-bold text-fg text-title">
          <span className="wrap-anywhere" data-testid="thread-candidate">
            {detail.candidateName !== null
              ? t("thread.senderPerson", { name: detail.candidateName })
              : candidateLabel}
          </span>
        </h2>
        <TopicRow ns="messages" entry={detail} testIdPrefix="thread" />
        {detail.jobId !== null ? (
          <div className="flex flex-wrap items-center gap-2 text-body">
            <Link
              to={`/jobs/${detail.jobId}`}
              data-testid="thread-pipeline-link"
              className={LINK_CLASSES}
            >
              {t("thread.pipelineLink")}
            </Link>
            {detail.jobPublished ? null : (
              <Chip tier={2} data-testid="thread-unpublished">
                {t("inbox.unpublished")}
              </Chip>
            )}
          </div>
        ) : null}
        {/* The contact values the candidate shared with this organization
          (D-045): the values alone, as tel:/mailto: links — drawn while the
          room is closed too, since a delivered contact does not come back. */}
        {sharedContacts !== null ? (
          <p className="text-body" data-testid="thread-shared-contacts">
            {t("thread.sharedContacts")}
            <JobContactLine contact={sharedContacts} testId="thread-shared-contacts-line" />
          </p>
        ) : null}
      </header>

      {proposeError !== null || proposeSendFailed || errored ? (
        <Banner variant="error" data-testid="message-error">
          {/* The picker's own send cut off: the same sentence, and the card
              stays open so staff can retry with the same proposal button. */}
          {proposeError !== null
            ? proposeError
            : proposeSendFailed
              ? sendFailedText(t, proposeData)
              : (source as { error: string }).error}
        </Banner>
      ) : sendFailed ? (
        // The rail's own send cut off: the shared face, whose hand is one more
        // hand on the rail. A reply refused for its size is not offered again
        // as it is: the box keeps it, and the send button sends the shortened
        // one (the face draws no hand for it).
        <SendFailedBanner
          failed={source}
          retry={{ send: retry, busy }}
          data-testid="message-error"
        />
      ) : null}

      <section className="space-y-2">
        <h3 className={SECTION_HEADING_CLASSES}>{t("thread.workstateHeading")}</h3>
        <p className="flex flex-wrap items-center gap-2 text-body">
          <Chip tier={2} data-testid="thread-status">
            {workStatusLabel(t, detail.workstate.status)}
          </Chip>{" "}
          {t("thread.assigneeLabel")}
          <span data-testid="thread-assignee">
            {detail.workstate.assigneeName === null ? (
              unassignedLabel(t)
            ) : (
              <PersonChip
                name={detail.workstate.assigneeName}
                avatarUrl={detail.workstate.assigneeAvatarUrl}
              />
            )}
          </span>
        </p>
        {/* The hands on the team's status — none on a chat read as a record. */}
        {recordOnly ? null : (
          <div className="flex flex-wrap items-center gap-2">
            {THREAD_WORK_STATUSES.map((status) => (
              <Form
                key={status}
                method="post"
                className="inline-flex"
                onSubmit={(event) => {
                  if (submitHand(`set-status-${status}`)(event)) keep(status, event.currentTarget);
                }}
              >
                <input type="hidden" name="_action" value="set-status" />
                <input type="hidden" name="status" value={status} />
                <Button
                  type="submit"
                  size="sm"
                  data-testid={`set-status-${status}`}
                  busy={pressed === `set-status-${status}`}
                  disabled={detail.workstate.status === status || busy}
                  keepsFocus={kept === status}
                  onBlur={(event) => release(status, event.currentTarget)}
                >
                  {t("thread.setStatus", { status: workStatusLabel(t, status) })}
                </Button>{" "}
              </Form>
            ))}
            <Form method="post" className="inline-flex" onSubmit={submitHand("assign")}>
              <input type="hidden" name="_action" value={isAssignee ? "unassign" : "assign"} />
              <Button
                type="submit"
                size="sm"
                data-testid={isAssignee ? "unassign-self" : "assign-self"}
                busy={pressed === "assign"}
                disabled={busy}
              >
                {isAssignee ? t("thread.unassignSelf") : t("thread.assignSelf")}
              </Button>
            </Form>
          </div>
        )}
      </section>

      {showAgreementSection ? (
        <AgreementSection
          agreement={pairAgreement}
          topicOpenedAt={agreementTopic?.openedAt ?? null}
          candidateLabel={candidateLabel}
          dateLabel={(value) => formatDate(new Date(value), effectiveTimeZone, i18n.language)}
          onSubmit={submitHand("other")}
        />
      ) : null}

      {/* `?? []` on purpose: a payload predating the field draws no row. */}
      {detail.candidatePersonId !== null && (detail.agreedTerms ?? []).length > 0 ? (
        <AgreedTermsSection
          agreedTerms={detail.agreedTerms as ThreadAgreedTerms[]}
          topicAgreementId={agreementTopic?.agreementId ?? null}
          handsOpen={!roomClosed && !recordOnly}
          dateLabel={(value) => formatDate(new Date(value), effectiveTimeZone, i18n.language)}
          busy={busy}
          pressed={pressed}
          submitHand={submitHand}
        />
      ) : null}

      {/* `?? []` on purpose, as above. */}
      {detail.candidatePersonId !== null && (detail.mutualJobs ?? []).length > 0 ? (
        <MutualJobsSection
          jobs={detail.mutualJobs as ThreadMutualJob[]}
          handsOpen={!roomClosed && !recordOnly}
          dateLabel={(value) => formatDate(new Date(value), effectiveTimeZone, i18n.language)}
          busy={busy}
          pressed={pressed}
          submitHand={submitHand}
        />
      ) : null}

      {/* The room's interview slot seat, opened by the topic's
          seat (D-061): a job topic once the pair CAN schedule (MUTUAL) or
          already has slot rows to operate; the agreed terms once the
          candidate answered proceed (the topic itself is the mutual). A
          candidacy pair's scheduling lives on the pipeline page instead. */}
      {!recordOnly &&
      detail.candidatePersonId !== null &&
      ((detail.jobId !== null && (detail.pairMutual || detail.interviewSlots.length > 0)) ||
        (agreementTopic !== null &&
          (pairAgreement?.answer === "proceed" || detail.interviewSlots.length > 0))) ? (
        <InterviewSlotSection
          slots={detail.interviewSlots as ThreadInterviewSlot[]}
          // `?? null` on purpose: a payload predating the field has no stance to say.
          candidacy={(detail.candidacy ?? null) as ThreadCandidacy | null}
          candidateName={detail.candidateName ?? candidateErasedLabel(t)}
          pairMutual={detail.pairMutual}
          // `=== true` on purpose: a payload predating the field keeps the form.
          awaitsRenewedInterest={detail.awaitsRenewedInterest === true}
          topicKind={agreementTopic !== null ? "agreement" : "job"}
          roomClosed={roomClosed}
          effectiveTimeZone={effectiveTimeZone}
          locale={i18n.language}
          threadId={detail.threadId}
          slotProposal={loaderData.slotProposal ?? null}
          dateError={slotDateError}
          startError={slotStartError}
          answer={source}
          onSubmit={submitHand("other")}
        />
      ) : null}

      {/* A module's place beside the slot section (what it says there is its
          own — the loader hands its `load` the room's facts and nothing
          else). Presentation, never a gate: nothing about the confirm
          buttons above changes with it, and a build without a fragment
          here draws nothing. */}
      <FragmentPoint
        point={messageThreadSlotsAsidePoint}
        data={webFragmentData(messageThreadSlotsAsidePoint, loaderData)}
      />

      <section className="space-y-3">
        <h3 className={SECTION_HEADING_CLASSES}>{t("thread.messagesHeading")}</h3>
        {detail.messages.length === 0 ? (
          <p className="text-fg-faint text-sub" data-testid="thread-messages-empty">
            {t("thread.messagesEmpty")}
          </p>
        ) : (
          <ol className="flex list-none flex-col gap-2.5 p-0" data-testid="thread-messages">
            {segments.map((segment) =>
              segment.kind === "sys" ? (
                <SystemRow key={segment.event.id} testId={`sys-${segment.event.id}`}>
                  {sysText(segment.event)}
                  {sysNote(segment.event) !== null ? (
                    <span className="block" data-testid="sys-availability-note">
                      {sysNote(segment.event)}
                    </span>
                  ) : null}
                </SystemRow>
              ) : segment.kind === "message" ? (
                messageBubble(segment.message)
              ) : (
                // Fold consecutive agent messages into closed details while reusing
                // the same bubbles when expanded.
                <AgentRunFold
                  key={segment.run[0]?.id}
                  runId={segment.run[0]?.id ?? ""}
                  summary={t("thread.agentRunSummary", { runCount: String(segment.run.length) })}
                >
                  {segment.run.map(messageBubble)}
                </AgentRunFold>
              ),
            )}
          </ol>
        )}
        {/* Reuse the candidate detail picker so a proposal from chat follows the same rules and remains separate from the written reply (D-063). */}
        {proposal !== null ? (
          <section className="space-y-2" data-testid="thread-propose">
            <h3 className={SECTION_HEADING_CLASSES}>
              {t("thread.proposeHeading", { name: candidateLabel })}
            </h3>
            {proposeOpen ? (
              // The picker and Cancel share a form. The frame that
              // takes the focus as it appears holds both.
              <div ref={entryFormFrame} className="space-y-2">
                <RoomFormEnvProvider
                  value={{ Form: proposeFetcher.Form, action: `/messages/${detail.threadId}` }}
                >
                  <RoomProposeCard
                    isSelf={false}
                    options={proposal.options}
                    terms={proposal.terms}
                  />
                </RoomFormEnvProvider>
                <div>
                  <Button
                    type="button"
                    size="sm"
                    data-testid="thread-propose-cancel"
                    onClick={closePropose}
                  >
                    {t("thread.proposeCancel")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                {/* The candidate's open request for another job (D-065):
                    one current-state sentence — emphasised body, not a chip
                    (an event needing judgement, not a state) — and the
                    propose button becomes the primary move while it stands. */}
                {openRequest !== null ? (
                  <p
                    className="font-semibold text-meta text-wire-text"
                    data-testid="thread-proposal-requested"
                  >
                    {t("thread.proposalRequested", {
                      name: candidateLabel,
                      date: dateLabel(openRequest.requestedAt),
                    })}
                  </p>
                ) : null}
                <Button
                  type="button"
                  variant={openRequest !== null ? "solid" : undefined}
                  data-testid="thread-propose-open"
                  onClick={() => setProposeOpen(true)}
                >
                  {t("thread.proposeOpen")}
                </Button>
              </div>
            )}
          </section>
        ) : null}
        {roomClosed ? (
          // A clock-closed room: a read-only record on BOTH realms —
          // the composer disappears and the seam refuses writes either way.
          <p className="text-fg-muted text-meta" data-testid="thread-closed-note">
            {t("thread.closedNote")}
          </p>
        ) : recordOnly ? (
          // A chat this viewer reads as a record: the one sentence says what
          // it is and what is not theirs to do here, in the reply box's place.
          <p className="text-fg-muted text-meta" data-testid="thread-record-note">
            {t("thread.recordOnlyNote")}
          </p>
        ) : viewerCanReply ? (
          <ReplyComposer
            dateLabel={dateLabel}
            draft={loaderData.interviewDraft}
            saveData={saveData}
            bodyError={replyBodyError}
            busy={busy}
            sending={pressed === "reply"}
            replying={replying}
            onSubmit={submitHand("reply")}
          />
        ) : (
          // Who can reply, as a condition rather than a name (D-217): the
          // job's staff and the admins when the chat ever had a job topic, the
          // agreement's recorder and the admins otherwise. The job page names
          // the staff; nobody moves a seat on this face.
          <p className="text-fg-muted text-meta" data-testid="reply-locked-note">
            {topics.some((topic) => topic.kind === "job")
              ? t("thread.replyLockedNote")
              : t("thread.replyLockedNoteAgreement")}
          </p>
        )}
      </section>
    </section>
  );
}

/**
 * The sends' client-side seat (design README §8): a write whose transport
 * failed — the POST cut off, a 5xx, an undecodable body — answers
 * `{ transportFailed: true }` instead of reaching the boundary below, so the
 * pane and the composer's draft stay mounted and the Banner offers the same
 * send again. A send refused for its size (a thrown 413) comes back the same
 * way, marked `tooLarge`: the Banner says so and offers no resend. The
 * server's verdicts (`{ ok }`, `{ error }`, a redirect, any other thrown 4xx)
 * pass through untouched; the no-JS post never comes this way.
 */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}

/**
 * The pane-scoped boundary renders an invalid threadId's 404 (and any
 * loader throw) inside the pane, so the parent's list stays
 * rendered and usable. A send's transport failure never lands here — the
 * `clientAction` above keeps it in the pane. Rendering reuses the shared error contract
 * ({@link RouteErrorContent}); `as="section"` keeps one `<main>` per page
 * (the parent /messages owns it). A staff-shell route, so the way home is
 * the staff home's.
 */
export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <RouteErrorContent error={error} as="section" homeHref={STAFF_HOME_HREF} />;
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
