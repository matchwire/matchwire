import { MESSAGE_BODY_MAX_LENGTH } from "@matchwire/schema/string-limits";
import type { TFunction } from "i18next";
import type { CandidateDecisionRefusalReason } from "../decisions.server";
import type { EmployerDecisionRefusalReason } from "../employer-decisions.server";
import type { PipelineRefusalReason } from "../pipeline.server";
import { refusalLabels } from "./intent-labels";

/**
 * The words a refused decision is reported in, for both realms. The decision cards and the resident
 * undo sender (`decision-undo-sender.tsx`) both report through this module. The sender is mounted at
 * the root and rides every page's first script, so this module stays light: it imports types, the
 * catalog lookups below, and import-free constants — never a card, and never `@matchwire/schema`'s
 * main entry. `message-labels.ts` and `pipeline-labels.ts` each re-export their own lookup.
 */

/**
 * Maps typed decision refusals to display copy without exposing internal
 * reasons. Common codes have explicit labels; the merged vocabulary
 * falls back consistently with `intent-labels.refusalLabel`.
 */
export function decisionRefusalLabel(t: TFunction, reason: CandidateDecisionRefusalReason): string {
  const labels: Partial<Record<CandidateDecisionRefusalReason, string>> = {
    request_not_found: t("decisions:refusal.request_not_found"),
    slot_not_found: t("decisions:refusal.slot_not_found"),
    slot_cancelled: t("decisions:refusal.slot_cancelled"),
    // A confirmed interview takes no response (D-139): reachable only on a
    // race — the row's hand is the cancel by the time it is drawn.
    slot_confirmed: t("decisions:refusal.slot_confirmed"),
    // The person's cancel of a confirmed interview (D-139): a still-proposed
    // slot is answered, never cancelled; a started interview changes no more.
    slot_not_confirmed: t("decisions:refusal.slot_not_confirmed"),
    interview_started: t("decisions:refusal.interview_started"),
    candidacy_not_active: t("decisions:refusal.candidacy_not_active"),
    interview_not_done: t("decisions:refusal.interview_not_done"),
    conversation_not_found: t("decisions:refusal.conversation_not_found"),
    job_not_published: t("decisions:refusal.job_not_published"),
    already_resolved: t("decisions:refusal.already_resolved"),
    material_not_found: t("decisions:refusal.material_not_found"),
    material_upload_failed: t("decisions:refusal.material_upload_failed"),
    // The contact answer: the channel is not registered yet — the
    // row stays open and the settings' account tab is its home.
    contact_not_registered: t("decisions:refusal.contact_not_registered"),
    // The proposal answer: no open proposal stands for this job, or
    // the person's own non-matching list refuses the company.
    no_open_proposal: t("decisions:refusal.no_open_proposal"),
    refused_organization: t("decisions:refusal.refused_organization"),
    // The agreement answer: no record by that id awaits this person,
    // or the chat closed (the sharing-end clock) before the person proceeded.
    no_open_agreement: t("decisions:refusal.no_open_agreement"),
    thread_closed: t("decisions:refusal.thread_closed"),
    // The match card's answers (ADR-0235 §2): no open card stands for the job,
    // or the pair is mutual and the interest cannot be undone.
    no_open_card: t("decisions:refusal.no_open_card"),
    already_mutual: t("decisions:refusal.already_mutual"),
  };
  // The interest verb's own refusals (the recruitment gate, an unpublished
  // job, …) speak the job page's words — one sentence per reason on every face.
  return labels[reason] ?? refusalLabels(t)[reason] ?? t("decisions:refusal.fallback", { reason });
}

/** Web-tier labels over the message actions' refusal vocabulary. */
export function messageRefusalLabel(t: TFunction, reason: string): string {
  switch (reason) {
    case "thread_not_found":
      return t("messages:refusal.thread_not_found");
    case "assignee_not_found":
      return t("messages:refusal.assignee_not_found");
    case "not_thread_staff":
      return t("messages:refusal.not_thread_staff");
    case "not_participant":
      return t("messages:refusal.not_participant");
    case "not_employer_participant":
      return t("messages:refusal.not_employer_participant");
    case "thread_closed":
      return t("messages:refusal.thread_closed");
    default:
      return t("messages:refusal.fallback");
  }
}

/** User-facing messages for the choke points' typed refusals — form errors, never 500s. */
export function pipelineRefusalLabel(t: TFunction, reason: PipelineRefusalReason): string {
  const labels = {
    job_not_available: t("pipeline:refusal.job_not_available"),
    not_accepting: t("pipeline:refusal.not_accepting"),
    candidacy_not_found: t("pipeline:refusal.candidacy_not_found"),
    invalid_transition: t("pipeline:refusal.invalid_transition"),
    employment_conflict: t("pipeline:refusal.employment_conflict"),
    invalid_requisition_transition: t("pipeline:refusal.invalid_requisition_transition"),
    candidacy_not_active: t("pipeline:refusal.candidacy_not_active"),
    slot_contact_invalid: t("pipeline:refusal.slot_contact_invalid"),
    slot_in_past: t("pipeline:refusal.slot_in_past"),
    slot_not_found: t("pipeline:refusal.slot_not_found"),
    invalid_slot_transition: t("pipeline:refusal.invalid_slot_transition"),
    confirmed_slot_conflict: t("pipeline:refusal.confirmed_slot_conflict"),
    slot_declined: t("pipeline:refusal.slot_declined"),
    // The start-time gate: the confirmed slot is frozen once its
    // start has passed — the one sentence the choke's refusal reads as.
    interview_started: t("pipeline:refusal.interview_started"),
    no_proposed_slots: t("pipeline:refusal.no_proposed_slots"),
    interview_not_done: t("pipeline:refusal.interview_not_done"),
    decline_reason_invalid: t("pipeline:refusal.decline_reason_invalid"),
    aspect_type_mismatch: t("pipeline:refusal.aspect_type_mismatch"),
    option_unknown: t("pipeline:refusal.option_unknown"),
    required_unanswered: t("pipeline:refusal.required_unanswered"),
    aspects_changed: t("pipeline:refusal.aspects_changed"),
    // The floor under acceptance: the name is still closed toward
    // this organization — the person's answer, not this verb, is the way through.
    identity_closed: t("pipeline:refusal.identity_closed"),
    // The agreement seat's refusal (ADR-0229): the record is not this
    // person's proceed.
    agreement_not_available: t("pipeline:refusal.agreement_not_available"),
  } satisfies Record<PipelineRefusalReason, string>;
  return labels[reason] ?? t("pipeline:refusal.fallback", { reason });
}

export function decideRefusalText(
  t: TFunction,
  refused: CandidateDecisionRefusalReason | "invalid_submission",
): string {
  return refused === "invalid_submission"
    ? t("common:error.invalidSubmission")
    : decisionRefusalLabel(t, refused);
}

export function employerDecideRefusalText(
  t: TFunction,
  refused:
    | EmployerDecisionRefusalReason
    | "invalid_submission"
    | "decline_reason_required"
    | "decline_note_required"
    | "decline_resume_at_required"
    | "reply_body_required"
    | "reply_body_too_long",
): string {
  if (refused === "invalid_submission") return t("common:error.invalidSubmission");
  if (refused === "no_open_card") return t("staffDecisions:refusal.noOpenCard");
  // The reply boundary speaks the thread page's words (message-thread.tsx).
  if (refused === "reply_body_required") return t("messages:thread.bodyRequired");
  if (refused === "reply_body_too_long") {
    return t("messages:thread.bodyTooLong", { max: MESSAGE_BODY_MAX_LENGTH });
  }
  const isMessageRefusal =
    refused === "thread_not_found" ||
    refused === "not_thread_staff" ||
    refused === "not_participant" ||
    refused === "not_employer_participant" ||
    refused === "thread_closed";
  if (isMessageRefusal) {
    return messageRefusalLabel(t, refused);
  }
  if (refused === "decline_reason_required") return t("staffDecisions:declineReason.required");
  if (refused === "decline_note_required") return t("staffDecisions:declineReason.noteRequired");
  if (refused === "decline_resume_at_required") {
    return t("staffDecisions:declineReason.resumeAtRequired");
  }
  return pipelineRefusalLabel(t, refused as PipelineRefusalReason);
}
