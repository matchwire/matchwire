import type { ConversationTriageState } from "@matchwire/db";
import type { TFunction } from "i18next";
import { refusalLabel } from "./intent-labels";

/**
 * Client-safe conversation display helpers for room and decision surfaces. Type-only imports from
 * `@matchwire/db` are erased at compile time; keeping the VALUES here — not in a `*.server.ts` module —
 * prevents a render-side import from a server module from silently breaking client navigation. Values live in
 * the `interestRoom` catalog; lookups are t-taking builders (docs/i18n.md conversion recipe ②).
 */

/** Triage bucket labels, compile-time exhaustive over the closed vocabulary. */
function triageLabels(t: TFunction): Record<ConversationTriageState, string> {
  return {
    none: t("interestRoom:triage.none"),
    accepted: t("interestRoom:triage.accepted"),
    passed: t("interestRoom:triage.passed"),
  } satisfies Record<ConversationTriageState, string>;
}

export function triageLabel(t: TFunction, state: ConversationTriageState): string {
  return triageLabels(t)[state];
}

/** Neutral placeholder for an erased counterpart (ADR-0069 erasure posture). */
export function counterpartErasedLabel(t: TFunction): string {
  return t("interestRoom:counterpartErased");
}

/** Web-tier labels over the conversation actions' refusal vocabulary. */
export function conversationRefusalLabel(t: TFunction, reason: string): string {
  if (reason === "conversation_not_found") {
    return t("interestRoom:refusal.conversation_not_found");
  }
  if (reason === "job_not_published") {
    // Here an unpublished job means the posting ended, not that it is a draft.
    return t("interestRoom:refusal.job_not_published");
  }
  if (reason === "thread_closed") {
    // The sharing-end clock closed the room — a read-only record.
    return t("interestRoom:refusal.thread_closed");
  }
  return refusalLabel(t, reason);
}
