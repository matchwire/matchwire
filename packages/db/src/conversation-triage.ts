import type { StrongInterestKind, WeakInterestKind } from "@matchwire/schema";

/**
 * The candidate's own triage of a chat, as a LEAF module: the folded facts'
 * shape and the pure bucket derivation, with no import of the inbox, the
 * interest writer or the messaging seam. A read model that only needs "did the
 * person pass on this topic" folds through here without pulling those modules
 * (and the cycle they close through the notification channels) in.
 */

/** The pair's folded triage facts, shaped like `PersonInterestEntry`'s reveal. */
export interface ConversationTriage {
  /** The candidate's own verbs — own-view, so negatives included. */
  mine: {
    strong?: StrongInterestKind;
    /** When the winning strong verb happened, for timestamps such as the decline time. */
    strongOccurredAt?: Date;
    weak?: WeakInterestKind;
  };
  /** The designed reveal: whether the employer side currently says interested. */
  employerInterested: boolean;
  mutual: boolean;
}

/** The inbox's three triage buckets: unanswered / accepted / declined or not interested. */
export type ConversationTriageState = "none" | "accepted" | "passed";

/**
 * Pure triage derivation over the candidate's own folded side: no strong verb → `none` (unanswered),
 * `interested` → `accepted`, any other strong verb → `passed` (declined or not interested). Weak verbs never
 * move the bucket; latest-wins folding means acceptance after a decline lands back
 * in `accepted`.
 */
export function conversationTriageState(mine: ConversationTriage["mine"]): ConversationTriageState {
  switch (mine.strong) {
    case undefined:
      return "none";
    case "interested":
      return "accepted";
    default:
      // withdrawn / not_interested (declined is hirer-initiated, so it never
      // appears on the person side — the map stays total regardless).
      return "passed";
  }
}
