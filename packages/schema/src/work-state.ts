import { z } from "zod";

/**
 * Work-state vocabulary: the FIVE derived states the three employer candidate
 * lists (job room match band, talent pools, decision queue) speak with one
 * voice, over TWO orthogonal axes:
 *
 * - Evaluation axis — `unevaluated` / `evaluated`: partitions members by the
 *   grade FACT (`candidate_evaluations.grade`), so unevaluated + evaluated = all members by
 *   construction (the pool aggregates' arithmetic).
 * - Progress axis — `considering` / `in_contact` / `decision_pending`:
 *   overlapping predicates derived from existing facts (the interests fold /
 *   candidacies + thread participation / open decision items). A row chip
 *   shows only the MOST advanced one ({@link topProgressWorkState}).
 *
 * A PLAIN ENUM, deliberately NOT a state machine (the `THREAD_WORK_STATUSES`
 * posture): every state is DERIVED per read — no persisted column, no
 * transitions, nothing to lock; state-machine vocabulary stays reserved for
 * candidacy/requisition (ADR-0066). The derivation predicates live in
 * `@matchwire/db`'s read-only work-state seam; this module owns only the ids.
 *
 * `considering` is a derived WORK state on the progress axis —
 * NOT an evaluation grade. Grades stay S/A/B only (`EVALUATION_GRADES`); the
 * retired `considering` grade stays retired, and the two axes never mix: the
 * evaluation fact renders as the separate evaluation chip showing the grade, never as a
 * progress chip.
 */

/** The five derived work states: evaluation axis first, then the progress axis in ascending order. */
export const WORK_STATES = [
  "unevaluated",
  "evaluated",
  "considering",
  "in_contact",
  "decision_pending",
] as const;

export const workStateSchema = z
  .enum(WORK_STATES)
  .describe(
    'Derived work state: "unevaluated" / "evaluated" on the evaluation axis; "considering" / "in_contact" / "decision_pending" on the progress axis. Derived per read from existing facts — never stored, never a state machine.',
  );
export type WorkState = z.infer<typeof workStateSchema>;

/** The progress-axis subset, least advanced first. */
export const PROGRESS_WORK_STATES = ["considering", "in_contact", "decision_pending"] as const;
export type ProgressWorkState = (typeof PROGRESS_WORK_STATES)[number];

/**
 * One person's derived progress flags at a scope (organization-wide, or
 * narrowed to one job). The flags overlap by design — `in_contact` and
 * `decision_pending` often hold together; `considering` alone excludes
 * `in_contact` in the derivation itself (interested but not yet in contact).
 */
export interface ProgressWorkFlags {
  considering: boolean;
  inContact: boolean;
  decisionPending: boolean;
}

/**
 * The row-chip rule: show ONLY the most advanced progress state —
 * `decision_pending` > `in_contact` > `considering` > no chip. One pure
 * resolution shared by every surface so the same person can never wear
 * different chips on different lists.
 */
export function topProgressWorkState(flags: ProgressWorkFlags): ProgressWorkState | null {
  if (flags.decisionPending) return "decision_pending";
  if (flags.inContact) return "in_contact";
  if (flags.considering) return "considering";
  return null;
}

/**
 * The member-list filter registry: `all` plus the five states — the CLOSED
 * value set the pool detail's `?filter=` speaks (unknown values fold to
 * `all`). Extending it forces an edit here and in the pin tests; protected
 * attributes are structurally unrepresentable (ADR-0093).
 */
export const WORK_STATE_FILTER_VALUES = ["all", ...WORK_STATES] as const;

export const workStateFilterSchema = z
  .enum(WORK_STATE_FILTER_VALUES)
  .describe('Member-list filter: "all" or one of the five derived work states.');
export type WorkStateFilter = z.infer<typeof workStateFilterSchema>;
