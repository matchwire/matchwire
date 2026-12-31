import type { EvaluationRequestRefusalReason } from "@matchwire/db";
import type { EvaluationRequestStatus } from "@matchwire/schema";
import type { TFunction } from "i18next";

/**
 * Central evaluation-request vocabulary (ADR-0099). Components do not
 * hard-code status or typed-refusal copy. Keys stay extractable literals and
 * the status Record makes missing labels fail type checking.
 */

export function evaluationRequestStatusLabels(
  t: TFunction,
): Record<EvaluationRequestStatus, string> {
  return {
    open: t("evaluationRequests:status.open"),
    completed: t("evaluationRequests:status.completed"),
    canceled: t("evaluationRequests:status.canceled"),
  } satisfies Record<EvaluationRequestStatus, string>;
}

/**
 * Resolve the pending request chip's evaluator display name from the org member list
 * (the loaders' `requestForm.members` — the same bounded read both origin
 * surfaces already carry). A vanished member degrades to the existing
 * `list.unknownMember` copy instead of crashing the row.
 */
export function pendingEvaluatorLabel(
  t: TFunction,
  members: Array<{ personId: string; name: string }>,
  evaluatorPersonId: string,
): string {
  const member = members.find((entry) => entry.personId === evaluatorPersonId);
  return member === undefined
    ? t("evaluationRequests:list.unknownMember")
    : t("evaluationRequests:pending.evaluatorName", { name: member.name });
}

/** Typed refusal → user-facing message (400 form errors, never a 500). */
export function evaluationRequestRefusalLabel(
  t: TFunction,
  reason: EvaluationRequestRefusalReason,
): string {
  switch (reason) {
    case "job_not_found":
      return t("evaluationRequests:refusal.job_not_found");
    case "evaluator_not_member":
      return t("evaluationRequests:refusal.evaluator_not_member");
    case "person_not_found":
      return t("evaluationRequests:refusal.person_not_found");
    case "request_not_found":
      return t("evaluationRequests:refusal.request_not_found");
    case "not_requester":
      return t("evaluationRequests:refusal.not_requester");
    case "already_canceled":
      return t("evaluationRequests:refusal.already_canceled");
    case "not_evaluator":
      return t("evaluationRequests:refusal.not_evaluator");
    case "aspect_type_mismatch":
      return t("evaluationRequests:refusal.aspect_type_mismatch");
    case "option_unknown":
      return t("evaluationRequests:refusal.option_unknown");
    case "required_unanswered":
      return t("evaluationRequests:refusal.required_unanswered");
    case "aspects_changed":
      return t("evaluationRequests:refusal.aspects_changed");
  }
}
