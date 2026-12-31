import { interviewSlotWithinAvailability } from "@matchwire/schema";

/**
 * Fit annotations: for each candidate-RESPONDED, non-cancelled interview slot, does the proposal fit inside the
 * viewer's own availability? Display only — never a filter, never a block (the confirm/cancel buttons stay live
 * regardless).
 *
 * - Zero viewer slots ⇒ `{}` — NO annotation at all. Absence degrades rather than blocks; never infer a false
 *   "does not fit" from an empty list.
 * - Unresponded (`candidateResponse === null`) and cancelled slots are not targets. Both accepted AND declined
 *   responses annotate because this displays facts, not a shortlist.
 * - `endsAt: null` uses the predicate's point-interval semantics (`[startsAt, startsAt]`); nothing is
 *   reimplemented here.
 * - An optional lead-time `boundary` tips a PROPOSED slot starting before it to `false` — the
 *   minimum notice rule: a too-soon proposal reads as not fitting. Confirmed slots are already decided and keep
 *   their pure-availability annotation; callers without a boundary (the staff pipeline's own-calendar fit) are
 *   unchanged.
 */
export function availabilityFitAnnotations(
  slots: readonly {
    id: string;
    startsAt: Date;
    endsAt: Date | null;
    status: string;
    candidateResponse: string | null;
  }[],
  viewerSlots: readonly { startsAt: Date; endsAt: Date }[],
  boundary?: Date,
): Record<string, boolean> {
  if (viewerSlots.length === 0) return {};
  const annotations: Record<string, boolean> = {};
  for (const slot of slots) {
    if (slot.candidateResponse === null || slot.status === "cancelled") continue;
    const beforeBoundary =
      boundary !== undefined &&
      slot.status === "proposed" &&
      slot.startsAt.getTime() < boundary.getTime();
    annotations[slot.id] = beforeBoundary
      ? false
      : interviewSlotWithinAvailability(slot, viewerSlots);
  }
  return annotations;
}
