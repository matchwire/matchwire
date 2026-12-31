import { interviewSlotWithinAvailability } from "./availability-slot";

/**
 * The coordinator can accept a slot only when it fits the person's availability and lead
 * time, matching the options on their screen. This filter never restricts the person or
 * their connected agent from accepting a different slot.
 */

/**
 * The fit predicate for autonomous slot acceptance: the proposed interval starts on
 * or after `boundary` (`>=`, the screen's own edge) AND sits inside the person's declared availability.
 * Zero availability slots ⇒ ALWAYS false, whatever the boundary (an unset calendar is not an open one —
 * `interviewSlotWithinAvailability`'s own fail-closed semantics, restated here as the policy's).
 */
export function delegatedSlotEligibility(
  slot: { startsAt: Date; endsAt: Date | null },
  availability: readonly { startsAt: Date; endsAt: Date }[],
  boundary: Date,
): boolean {
  return (
    availability.length > 0 &&
    slot.startsAt.getTime() >= boundary.getTime() &&
    interviewSlotWithinAvailability(slot, availability)
  );
}

/**
 * The ONE slot a run may accept for a person: the earliest-starting eligible slot, or `null`
 * when nothing is eligible. Ties keep the caller's order (the reader orders `starts_at ASC, id ASC`, so the
 * pick is deterministic end to end). Declining is never autonomous — a non-fit, and a fit before the
 * boundary alike, simply stays on the `slot` seat.
 */
export function pickEarliestFitSlot<T extends { startsAt: Date; endsAt: Date | null }>(
  slots: readonly T[],
  availability: readonly { startsAt: Date; endsAt: Date }[],
  boundary: Date,
): T | null {
  let earliest: T | null = null;
  for (const slot of slots) {
    if (!delegatedSlotEligibility(slot, availability, boundary)) continue;
    if (earliest === null || slot.startsAt.getTime() < earliest.startsAt.getTime()) {
      earliest = slot;
    }
  }
  return earliest;
}
