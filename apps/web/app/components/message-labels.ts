import type { AgreementRefusalReason } from "@matchwire/db";
import type {
  InterviewSlotResponse,
  InterviewSlotStatus,
  MessageOrigin,
  ThreadParticipantRole,
  ThreadWorkStatus,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { messageRefusalLabel } from "./decision-refusal-text";

export { messageRefusalLabel };

/**
 * Client-safe employer message-inbox display helpers. Type-only imports from `@matchwire/schema` are erased at
 * compile time; keeping the values here rather than in a `*.server.ts` module prevents a render-side import
 * from a server module from silently breaking client navigation. Values live in the `messages` catalog; lookups
 * are t-taking builders (docs/i18n.md conversion recipe ②).
 */

function workStatusLabels(t: TFunction): Record<ThreadWorkStatus, string> {
  return {
    open: t("messages:workStatus.open"),
    in_progress: t("messages:workStatus.in_progress"),
    closed: t("messages:workStatus.closed"),
  } satisfies Record<ThreadWorkStatus, string>;
}

export function workStatusLabel(t: TFunction, status: ThreadWorkStatus): string {
  return workStatusLabels(t)[status];
}

/**
 * Inbox tabs begin with assigned-to-me as the default, followed by All and the
 * three work statuses. The personal tab deliberately has no nested status filter.
 */
export const MESSAGE_TABS = ["mine", "all", "open", "in_progress", "closed"] as const;
export type MessageTab = (typeof MESSAGE_TABS)[number];

/** Default to messages assigned to the current operator. */
export const DEFAULT_MESSAGE_TAB: MessageTab = "mine";

export function messageTabLabels(t: TFunction): Record<MessageTab, string> {
  return {
    mine: t("messages:tab.mine"),
    all: t("messages:tab.all"),
    open: t("messages:tab.open"),
    in_progress: t("messages:tab.in_progress"),
    closed: t("messages:tab.closed"),
  } satisfies Record<MessageTab, string>;
}

/** Neutral placeholder for an erased candidate (ADR-0069 erasure posture). */
export function candidateErasedLabel(t: TFunction): string {
  return t("messages:candidateErased");
}

/** The side and origin facets from which an actor label is derived. */
export interface MessageActorFacets {
  origin: MessageOrigin;
  /** Read-time join; null when the person row is gone. */
  senderName: string | null;
  /** The sender's side of the thread; null when not a participant. */
  senderRole: ThreadParticipantRole | null;
}

/**
 * Derives employer-view message actors from sender side and write origin, never
 * from the viewer and never as stored copy. Employer agents remain "Agent";
 * employer humans always use real names, including the viewer. Candidate
 * humans use the candidate name and candidate agents add the agent qualifier.
 * Erased or unknown senders use the neutral fallback.
 */
export function messageActorLabel(t: TFunction, facets: MessageActorFacets): string {
  if (facets.senderRole === "employer") {
    if (facets.origin === "agent") return t("messages:thread.senderAgent");
    if (facets.senderName !== null) {
      return t("messages:thread.senderPerson", { name: facets.senderName });
    }
    return candidateErasedLabel(t);
  }
  if (facets.senderRole === "candidate" && facets.senderName !== null) {
    return facets.origin === "agent"
      ? t("messages:thread.senderCandidateAgent", { name: facets.senderName })
      : t("messages:thread.senderPerson", { name: facets.senderName });
  }
  return candidateErasedLabel(t);
}

/**
 * Candidate-view actor labels use a fixed four-value vocabulary: you, your
 * agent, counterparty, or counterparty's agent. Counterparty personal names are
 * never exposed. This asymmetry keeps the function separate from employer-view
 * labels. Erased or unresolvable senders use the neutral fallback.
 */
export function candidateMessageActorLabel(
  t: TFunction,
  facets: Pick<MessageActorFacets, "origin" | "senderRole">,
): string {
  if (facets.senderRole === "candidate") {
    return facets.origin === "agent"
      ? t("messages:thread.senderSelfAgent")
      : t("messages:thread.senderSelf");
  }
  if (facets.senderRole === "employer") {
    return facets.origin === "agent"
      ? t("messages:thread.senderCounterpartAgent")
      : t("messages:thread.senderCounterpart");
  }
  return candidateErasedLabel(t);
}

/** One render segment of a thread: a lone bubble, or a foldable agent run. */
export type ThreadSegment<T> = { kind: "message"; message: T } | { kind: "agentRun"; run: T[] };

/**
 * Fold consecutive agent messages into collapsible runs:
 * an ascending scan where `origin === "agent"` (either
 * side) accumulates a run — length ≥ 2 folds into a Disclosure segment,
 * a lone agent message stays a plain bubble. A human message
 * never joins a run: it BREAKS it. Pure render-time
 * grouping — the read model keeps returning the raw ascending order because
 * grouping is a client-side display concern, not a read-model shape.
 */
export function foldAgentRuns<T extends { origin: MessageOrigin }>(
  messages: readonly T[],
): ThreadSegment<T>[] {
  const segments: ThreadSegment<T>[] = [];
  let run: T[] = [];
  const flush = () => {
    if (run.length >= 2) {
      segments.push({ kind: "agentRun", run });
    } else {
      for (const message of run) segments.push({ kind: "message", message });
    }
    run = [];
  };
  for (const message of messages) {
    if (message.origin === "agent") {
      run.push(message);
    } else {
      flush();
      segments.push({ kind: "message", message });
    }
  }
  flush();
  return segments;
}

/** Placeholder title when the job axis is absent or the job row is gone. */
export function jobGoneLabel(t: TFunction): string {
  return t("messages:jobGone");
}

/** Placeholder for an unassigned thread's assignee column. */
export function unassignedLabel(t: TFunction): string {
  return t("messages:unassigned");
}

/**
 * Web-tier labels over the agreement seam's refusal vocabulary (ADR-0229):
 * the seam's own words for the chat (`thread_*`, `not_thread_staff`, the
 * retired `not_participant`) reuse the message refusals; the record's two
 * states have their own sentences.
 */
export function agreementRefusalLabel(t: TFunction, reason: AgreementRefusalReason): string {
  switch (reason) {
    case "already_recorded":
      return t("messages:refusal.already_recorded");
    case "already_agreed":
      return t("messages:refusal.already_agreed");
    case "candidate_not_found":
      return t("messages:refusal.candidate_not_found");
    case "thread_not_found":
    case "thread_closed":
    case "not_thread_staff":
    case "not_employer_participant":
    case "not_participant":
      return messageRefusalLabel(t, reason);
    case "no_open_agreement":
      // The candidate's arm — never reached from the employer room.
      return t("messages:refusal.fallback");
  }
}

/** Interview slot status labels, compile-time exhaustive over the status vocabulary. */
export function slotStatusLabels(t: TFunction): Record<InterviewSlotStatus, string> {
  return {
    proposed: t("messages:slots.statusProposed"),
    confirmed: t("messages:slots.statusConfirmed"),
    cancelled: t("messages:slots.statusCancelled"),
  } satisfies Record<InterviewSlotStatus, string>;
}

/** The candidate's latest response label; unresponded reads as its own state. */
export function slotResponseLabel(t: TFunction, response: InterviewSlotResponse | null): string {
  if (response === "accepted") return t("messages:slots.responseAccepted");
  if (response === "declined") return t("messages:slots.responseDeclined");
  return t("messages:slots.responseNone");
}

/**
 * Web-tier labels over the room's slot actions' refusal vocabulary — stable
 * codes verbatim as catalog keys, one key per DB refusal, mirroring
 * {@link messageRefusalLabel}'s posture.
 */
export function conversationSlotRefusalLabel(t: TFunction, reason: string): string {
  switch (reason) {
    case "conversation_engagement_not_found":
      return t("messages:refusal.conversation_engagement_not_found");
    case "pair_not_mutual":
      return t("messages:refusal.pair_not_mutual");
    case "candidate_withdrawn":
      return t("messages:refusal.candidate_withdrawn");
    case "not_accepting":
      return t("messages:refusal.not_accepting");
    case "agreement_not_available":
      return t("messages:refusal.agreement_not_available");
    case "slot_date_order":
      return t("messages:refusal.slot_date_order");
    case "slot_in_past":
      return t("messages:refusal.slot_in_past");
    case "slot_contact_invalid":
      return t("messages:refusal.slot_contact_invalid");
    case "slot_not_found":
      return t("messages:refusal.slot_not_found");
    case "confirmed_slot_conflict":
      return t("messages:refusal.confirmed_slot_conflict");
    case "invalid_slot_transition":
      return t("messages:refusal.invalid_slot_transition");
    case "slot_declined":
      return t("messages:refusal.slot_declined");
    case "interview_started":
      return t("messages:refusal.interview_started");
    default:
      return t("messages:refusal.fallback");
  }
}
