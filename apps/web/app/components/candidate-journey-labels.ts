import {
  CANDIDATE_DECISION_KINDS,
  type CandidateDecisionKind,
  type CandidacyState,
  ENGAGEMENT_STAGES,
  type EngagementNextActor,
  type EngagementStage,
  type EngagementVia,
  type JobComparisonVerdict,
} from "@matchwire/schema";
import type { TFunction } from "i18next";

/**
 * Single source of truth for candidate-journey vocabulary and canonical order:
 * eight decision kinds and four journey stages. Home, decision lists/details,
 * and journey boards render through this module rather than hard-coding
 * labels. Values live in the `decisions` catalog (ADR-0099).
 */

/**
 * Canonical UI order for the decision kinds that STAND in today's product —
 * the home's sections and the Decisions tabs, one list (D-087). `proposal`
 * leads (a company is waiting on the person's first answer, and nothing else
 * in the queue can start until the pair is mutual — product canon §3 4.),
 * `agreement` follows it (a company's record of agreed terms is the same
 * kind of first answer), then `continue` sits right after `slot`
 * (temporal-urgency order: both anchor on a scheduled/held interview), and `material` after
 * the time-bound trio (answering an
 * ask never outranks a scheduled human). Then `match` (ADR-0235 §8):
 * a job whose conditions fit the person's, standing in the round — nobody is
 * waiting on it, so it follows everything addressed by a company. The two
 * read-time derived consultations close the order: `frame`, a
 * suggestion about the person's own search frame, then `fact`, a
 * profile fact a posting asked for.
 *
 * The type assertion below closes the order over the schema vocabulary: a
 * kind added to the schema refuses to compile until it is placed here.
 */
export const DECISION_KIND_ORDER = [
  "proposal",
  "agreement",
  "slot",
  "continue",
  "material",
  "match",
  "frame",
  "fact",
] as const;

// Enforce that the ordered members exactly equal the closed schema vocabulary.
type OrderedDecisionKind = (typeof DECISION_KIND_ORDER)[number];
type DecisionOrderIsExhaustive = [CandidateDecisionKind] extends [OrderedDecisionKind]
  ? [OrderedDecisionKind] extends [CandidateDecisionKind]
    ? true
    : never
  : never;
const _decisionOrderIsExhaustive: DecisionOrderIsExhaustive = true;
void _decisionOrderIsExhaustive;
void CANDIDATE_DECISION_KINDS;

/** One Decisions tab: a standing kind, or the history. */
export type DecisionTab = OrderedDecisionKind | "log";

/** Whether a URL token names a standing kind's tab. */
export function isDecisionKindTab(value: string | null): value is OrderedDecisionKind {
  return value !== null && (DECISION_KIND_ORDER as readonly string[]).includes(value);
}

export function decisionKindLabels(t: TFunction): Record<CandidateDecisionKind, string> {
  return {
    proposal: t("decisions:kind.proposal"),
    agreement: t("decisions:kind.agreement"),
    slot: t("decisions:kind.slot"),
    continue: t("decisions:kind.continue"),
    material: t("decisions:kind.material"),
    frame: t("decisions:kind.frame"),
    fact: t("decisions:kind.fact"),
    match: t("decisions:kind.match"),
  } satisfies Record<CandidateDecisionKind, string>;
}

/**
 * Label for a single decision chip or heading — decision list chips and
 * detail breadcrumbs use this function; Home groups by kind, so its section
 * heading uses {@link decisionKindLabels} directly.
 */
export function decisionChipLabel(t: TFunction, decision: { kind: CandidateDecisionKind }): string {
  return decisionKindLabels(t)[decision.kind];
}

/**
 * Four journey stages. The schema's `ENGAGEMENT_STAGES` owns values and order;
 * this module owns only display labels.
 */
export const JOURNEY_STAGE_ORDER = ENGAGEMENT_STAGES;
export type JourneyStage = EngagementStage;

export function journeyStageLabels(t: TFunction): Record<JourneyStage, string> {
  return {
    scheduling: t("decisions:stage.scheduling"),
    meeting: t("decisions:stage.meeting"),
    awaiting: t("decisions:stage.awaiting"),
    screening: t("decisions:stage.screening"),
  } satisfies Record<JourneyStage, string>;
}

/**
 * Labels for the three possible next actors. Schema owns the value set and
 * `deriveNextActor` owns derivation. Stage 1 never returns `your_agent`, but
 * its label is reserved.
 */
export function nextActorLabels(t: TFunction): Record<EngagementNextActor, string> {
  return {
    you: t("engagements:nextActor.you"),
    their_agent: t("engagements:nextActor.their_agent"),
    your_agent: t("engagements:nextActor.your_agent"),
  } satisfies Record<EngagementNextActor, string>;
}

/** A reply may already have reached the company outside the app. */
export function offerGuidance(t: TFunction, state: CandidacyState | null) {
  if (state === "offered") {
    return { title: t("engagements:offer.title"), text: t("engagements:offer.reply") };
  }
  if (state === "accepted") {
    return { title: t("engagements:offer.acceptedTitle"), text: t("engagements:offer.accepted") };
  }
  return null;
}

/**
 * Pure display derivation for the "next action" line, not a state or stored
 * column. The base table exhaustively covers four stages by three actors,
 * including currently unreachable combinations. One override explains the
 * first threadless mutual-interest scheduling step. Home cards and engagement
 * next boxes call only this function. Values live in the `engagements` catalog
 * (ADR-0099).
 */
export function nextWhatLabel(
  t: TFunction,
  input: {
    via: EngagementVia;
    stage: EngagementStage;
    nextActor: EngagementNextActor;
    /** The awaiting stage with the person's own result input open. */
    awaitingOwnResult?: boolean;
    /** D-139: a cancelled interview stands and the company's next slots are awaited. */
    cancelledInterview?: boolean;
  },
): string {
  if (input.via === "interest" && input.stage === "scheduling") {
    return t("engagements:nextWhat.interestScheduling");
  }
  const isContinueDecision =
    input.stage === "awaiting" && input.nextActor === "you" && input.awaitingOwnResult === true;
  if (isContinueDecision) {
    return t("engagements:nextWhat.awaitingOwnResult");
  }
  const isAwaitingNextSlots =
    input.stage === "scheduling" &&
    input.nextActor === "their_agent" &&
    input.cancelledInterview === true;
  if (isAwaitingNextSlots) {
    // The schedule's wait after a cancellation: the card's "the next slots
    // come from the company", said by the next box and the home card alike.
    return t("engagements:nextWhat.cancelledScheduling");
  }
  const table = {
    scheduling: {
      you: t("engagements:nextWhat.scheduling.you"),
      their_agent: t("engagements:nextWhat.scheduling.their_agent"),
      your_agent: t("engagements:nextWhat.scheduling.your_agent"),
    },
    meeting: {
      you: t("engagements:nextWhat.meeting.you"),
      their_agent: t("engagements:nextWhat.meeting.their_agent"),
      your_agent: t("engagements:nextWhat.meeting.your_agent"),
    },
    awaiting: {
      you: t("engagements:nextWhat.awaiting.you"),
      their_agent: t("engagements:nextWhat.awaiting.their_agent"),
      your_agent: t("engagements:nextWhat.awaiting.your_agent"),
    },
    screening: {
      you: t("engagements:nextWhat.screening.you"),
      their_agent: t("engagements:nextWhat.screening.their_agent"),
      your_agent: t("engagements:nextWhat.screening.your_agent"),
    },
  } satisfies Record<EngagementStage, Record<EngagementNextActor, string>>;
  return table[input.stage][input.nextActor];
}

/** Display verdict vocabulary — the schema's one derivation owns the values; this module owns the words. */
export type ComparisonVerdict = JobComparisonVerdict;

export function comparisonVerdictLabels(t: TFunction): Record<ComparisonVerdict, string> {
  return {
    inside: t("decisions:verdict.inside"),
    match: t("decisions:verdict.match"),
    outside: t("decisions:verdict.outside"),
    confirm: t("decisions:verdict.confirm"),
    undisclosed: t("decisions:verdict.undisclosed"),
    unknown: t("decisions:verdict.unknown"),
  } satisfies Record<ComparisonVerdict, string>;
}

/** The comparison table's four item labels — shared by the detail table and the proposal card's fit chips. */
export function comparisonItemLabels(
  t: TFunction,
): Record<"salary" | "workstyle" | "occupation" | "location", string> {
  return {
    salary: t("decisions:comparison.item.salary"),
    workstyle: t("decisions:comparison.item.workstyle"),
    occupation: t("decisions:comparison.item.occupation"),
    location: t("decisions:comparison.item.location"),
  };
}
