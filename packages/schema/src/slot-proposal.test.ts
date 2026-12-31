import { describe, expect, it } from "vitest";
import {
  candidateAvailabilityFit,
  intersectIntervals,
  SLOT_PROPOSAL_MAX,
  slotProposalSchema,
  unionIntervals,
} from "./slot-proposal";

const at = (hours: number) => new Date(Date.UTC(2026, 6, 20, hours));
const interval = (from: number, to: number) => ({ startsAt: at(from), endsAt: at(to) });

describe("intersectIntervals", () => {
  it("answers the overlap of two sets only, cut to the window, starts ascending", () => {
    const overlap = intersectIntervals(
      [interval(9, 12), interval(14, 18)],
      [interval(11, 15), interval(17, 20)],
      { from: at(0), to: at(48) },
    );
    expect(overlap).toEqual([interval(11, 12), interval(14, 15), interval(17, 18)]);
  });

  it("unions split rows on either side first, so a touching pair reads as one", () => {
    expect(unionIntervals([interval(10, 11), interval(11, 12), interval(14, 15)])).toEqual([
      interval(10, 12),
      interval(14, 15),
    ]);
    expect(
      intersectIntervals([interval(10, 11), interval(11, 13)], [interval(9, 14)], {
        from: at(0),
        to: at(48),
      }),
    ).toEqual([interval(10, 13)]);
  });

  it("cuts to the window and caps the count", () => {
    expect(
      intersectIntervals([interval(8, 30)], [interval(9, 29)], { from: at(10), to: at(20) }),
    ).toEqual([interval(10, 20)]);
    const many = Array.from({ length: SLOT_PROPOSAL_MAX + 3 }, (_, i) =>
      interval(2 * i, 2 * i + 1),
    );
    expect(intersectIntervals(many, [interval(0, 100)], { from: at(0), to: at(100) })).toHaveLength(
      SLOT_PROPOSAL_MAX,
    );
    expect(
      intersectIntervals([interval(9, 12)], [interval(12, 13)], { from: at(0), to: at(48) }),
    ).toEqual([]);
  });
});

describe("candidateAvailabilityFit", () => {
  it("is unknown with nothing registered, within inside a slot, outside otherwise", () => {
    expect(candidateAvailabilityFit(interval(10, 11), [])).toBe("unknown");
    expect(candidateAvailabilityFit(interval(10, 11), [interval(9, 12)])).toBe("within");
    expect(candidateAvailabilityFit(interval(10, 13), [interval(9, 12)])).toBe("outside");
    expect(candidateAvailabilityFit({ startsAt: at(10), endsAt: null }, [interval(9, 12)])).toBe(
      "within",
    );
  });
});

describe("slotProposalSchema", () => {
  it("holds the three keys and refuses any other — the candidate's list has no door", () => {
    const wire = {
      basis: "interviewer",
      basisNames: ["Kotani"],
      overlap: [{ startsAt: at(10).toISOString(), endsAt: at(11).toISOString() }],
    };
    expect(Object.keys(slotProposalSchema.parse(wire)).sort()).toEqual([
      "basis",
      "basisNames",
      "overlap",
    ]);
    expect(slotProposalSchema.safeParse({ ...wire, candidateSlots: [] }).success).toBe(false);
    expect(slotProposalSchema.safeParse({ ...wire, basis: null, basisNames: [] }).success).toBe(
      true,
    );
  });
});
