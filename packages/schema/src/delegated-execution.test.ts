import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { delegatedSlotEligibility, pickEarliestFitSlot } from "./delegated-execution";

function intervalAt(start: number, len: number) {
  return {
    startsAt: new Date(1_760_000_000_000 + start * 60_000),
    endsAt: new Date(1_760_000_000_000 + (start + len) * 60_000),
  };
}

// An unset calendar gives the agent no permission to schedule.

describe("delegatedSlotEligibility + pickEarliestFitSlot (R7)", () => {
  const at = (iso: string): Date => new Date(iso);
  const AVAILABILITY = [
    { startsAt: at("2026-08-03T09:00:00Z"), endsAt: at("2026-08-03T12:00:00Z") },
    { startsAt: at("2026-08-05T13:00:00Z"), endsAt: at("2026-08-05T15:00:00Z") },
  ];
  /** A boundary before every availability interval — the line degenerates to the availability alone. */
  const OPEN = at("2026-08-01T00:00:00Z");

  it("an unset calendar is never an open one", () => {
    expect(
      delegatedSlotEligibility(
        { startsAt: at("2026-08-03T09:00:00Z"), endsAt: at("2026-08-03T10:00:00Z") },
        [],
        OPEN,
      ),
    ).toBe(false);
  });

  it("fits inside, including the boundaries; a point interval needs only its instant", () => {
    expect(
      delegatedSlotEligibility(
        { startsAt: at("2026-08-03T09:00:00Z"), endsAt: at("2026-08-03T12:00:00Z") },
        AVAILABILITY,
        OPEN,
      ),
    ).toBe(true);
    expect(
      delegatedSlotEligibility(
        { startsAt: at("2026-08-05T14:00:00Z"), endsAt: null },
        AVAILABILITY,
        OPEN,
      ),
    ).toBe(true);
    expect(
      delegatedSlotEligibility(
        { startsAt: at("2026-08-03T11:00:00Z"), endsAt: at("2026-08-03T12:30:00Z") },
        AVAILABILITY,
        OPEN,
      ),
    ).toBe(false);
  });

  it("a fit that starts before the boundary is not eligible; starting AT the boundary is", () => {
    const boundary = at("2026-08-03T09:30:00Z");
    // Inside the availability, but the screen folds it away — so does the line.
    expect(
      delegatedSlotEligibility(
        { startsAt: at("2026-08-03T09:00:00Z"), endsAt: at("2026-08-03T10:00:00Z") },
        AVAILABILITY,
        boundary,
      ),
    ).toBe(false);
    // `>=`: the boundary instant itself is offered.
    expect(
      delegatedSlotEligibility(
        { startsAt: at("2026-08-03T09:30:00Z"), endsAt: at("2026-08-03T10:00:00Z") },
        AVAILABILITY,
        boundary,
      ),
    ).toBe(true);
    // The boundary is a filter INSIDE the availability, never a licence without one.
    expect(
      delegatedSlotEligibility(
        { startsAt: at("2026-08-05T14:00:00Z"), endsAt: at("2026-08-05T15:00:00Z") },
        [],
        boundary,
      ),
    ).toBe(false);
  });

  it("picks exactly the earliest-starting fit, and null when nothing fits", () => {
    const slots = [
      { slotId: "b", startsAt: at("2026-08-05T13:00:00Z"), endsAt: at("2026-08-05T14:00:00Z") },
      { slotId: "x", startsAt: at("2026-08-01T09:00:00Z"), endsAt: at("2026-08-01T10:00:00Z") },
      { slotId: "a", startsAt: at("2026-08-03T09:30:00Z"), endsAt: at("2026-08-03T10:30:00Z") },
    ];
    expect(pickEarliestFitSlot(slots, AVAILABILITY, OPEN)?.slotId).toBe("a");
    expect(pickEarliestFitSlot(slots, [], OPEN)).toBeNull();
  });

  it("skips the earliest fit when it starts before the boundary, and picks null when every fit does", () => {
    const slots = [
      { slotId: "b", startsAt: at("2026-08-05T13:00:00Z"), endsAt: at("2026-08-05T14:00:00Z") },
      { slotId: "a", startsAt: at("2026-08-03T09:30:00Z"), endsAt: at("2026-08-03T10:30:00Z") },
    ];
    expect(pickEarliestFitSlot(slots, AVAILABILITY, at("2026-08-04T00:00:00Z"))?.slotId).toBe("b");
    expect(pickEarliestFitSlot(slots, AVAILABILITY, at("2026-08-06T00:00:00Z"))).toBeNull();
  });

  it("PROPERTY: the pick fits on or after the boundary, and no other eligible slot starts earlier", () => {
    const intervalArb = fc
      .tuple(fc.integer({ min: 0, max: 10_000 }), fc.integer({ min: 1, max: 500 }))
      .map(([start, len]) => intervalAt(start, len));
    const boundaryArb = fc
      .integer({ min: 0, max: 10_500 })
      .map((minutes) => new Date(1_760_000_000_000 + minutes * 60_000));
    fc.assert(
      fc.property(
        fc.array(intervalArb, { maxLength: 12 }),
        fc.array(intervalArb, { maxLength: 6 }),
        boundaryArb,
        (slots, availability, boundary) => {
          const pick = pickEarliestFitSlot(slots, availability, boundary);
          const eligible = slots.filter((slot) =>
            delegatedSlotEligibility(slot, availability, boundary),
          );
          if (pick === null) return eligible.length === 0;
          return (
            delegatedSlotEligibility(pick, availability, boundary) &&
            pick.startsAt.getTime() >= boundary.getTime() &&
            eligible.every((slot) => pick.startsAt.getTime() <= slot.startsAt.getTime())
          );
        },
      ),
    );
  });
});
