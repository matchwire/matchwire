import { describe, expect, it } from "vitest";
import { availabilityFitAnnotations } from "./availability-fit";

/**
 * A responded slot inside the viewer's availability = fits / outside = does not fit / ZERO viewer slots = no
 * annotation at all / unresponded and cancelled slots are never annotation targets / `endsAt: null` is
 * judged as the point interval.
 */

const at = (iso: string) => new Date(iso);

const viewerSlots = [
  { startsAt: at("2026-08-01T09:00:00Z"), endsAt: at("2026-08-01T12:00:00Z") },
  { startsAt: at("2026-08-02T01:00:00Z"), endsAt: at("2026-08-02T03:00:00Z") },
];

const proposal = (
  id: string,
  overrides: Partial<{
    startsAt: Date;
    endsAt: Date | null;
    status: string;
    candidateResponse: string | null;
  }> = {},
) => ({
  id,
  startsAt: at("2026-08-01T10:00:00Z"),
  endsAt: at("2026-08-01T11:00:00Z"),
  status: "proposed",
  candidateResponse: "accepted" as string | null,
  ...overrides,
});

describe("availabilityFitAnnotations", () => {
  it("a responded slot inside the viewer's availability annotates true", () => {
    expect(availabilityFitAnnotations([proposal("s1")], viewerSlots)).toEqual({ s1: true });
  });

  it("a responded slot outside the viewer's availability annotates false", () => {
    const outside = proposal("s2", {
      startsAt: at("2026-08-03T10:00:00Z"),
      endsAt: at("2026-08-03T11:00:00Z"),
    });
    expect(availabilityFitAnnotations([outside], viewerSlots)).toEqual({ s2: false });
  });

  it("still annotates a declined response because this is fact display, not a shortlist", () => {
    const declined = proposal("s3", { candidateResponse: "declined" });
    expect(availabilityFitAnnotations([declined], viewerSlots)).toEqual({ s3: true });
  });

  it("omits annotations without viewer slots to avoid a false rejection", () => {
    expect(availabilityFitAnnotations([proposal("s4")], [])).toEqual({});
  });

  it("unresponded slots are not annotation targets", () => {
    const unresponded = proposal("s5", { candidateResponse: null });
    expect(availabilityFitAnnotations([unresponded], viewerSlots)).toEqual({});
  });

  it("cancelled slots are not annotation targets even when responded", () => {
    const cancelled = proposal("s6", { status: "cancelled" });
    expect(availabilityFitAnnotations([cancelled], viewerSlots)).toEqual({});
  });

  it("endsAt: null is judged as the point interval [startsAt, startsAt]", () => {
    const openEndedInside = proposal("s7", { startsAt: at("2026-08-01T11:59:00Z"), endsAt: null });
    const openEndedOutside = proposal("s8", { startsAt: at("2026-08-01T12:01:00Z"), endsAt: null });
    expect(availabilityFitAnnotations([openEndedInside, openEndedOutside], viewerSlots)).toEqual({
      s7: true,
      s8: false,
    });
  });

  it("boundaries are inclusive — a proposal exactly filling a slot fits", () => {
    const exact = proposal("s9", {
      startsAt: at("2026-08-01T09:00:00Z"),
      endsAt: at("2026-08-01T12:00:00Z"),
    });
    expect(availabilityFitAnnotations([exact], viewerSlots)).toEqual({ s9: true });
  });

  it("the lead-time boundary tips a PROPOSED slot starting before it to false", () => {
    const inside = proposal("s10", {
      startsAt: at("2026-08-01T09:00:00Z"),
      endsAt: at("2026-08-01T10:00:00Z"),
    });
    // Without a boundary the same slot fits; with one starting later it folds.
    expect(availabilityFitAnnotations([inside], viewerSlots)).toEqual({ s10: true });
    expect(availabilityFitAnnotations([inside], viewerSlots, at("2026-08-01T09:30:00Z"))).toEqual({
      s10: false,
    });
    // At-or-after the boundary keeps the pure availability verdict.
    expect(availabilityFitAnnotations([inside], viewerSlots, at("2026-08-01T09:00:00Z"))).toEqual({
      s10: true,
    });
  });

  it("the boundary never touches confirmed slots or the zero-slot degradation", () => {
    const confirmedSlot = proposal("s11", {
      status: "confirmed",
      startsAt: at("2026-08-01T09:00:00Z"),
      endsAt: at("2026-08-01T10:00:00Z"),
    });
    expect(
      availabilityFitAnnotations([confirmedSlot], viewerSlots, at("2026-09-01T00:00:00Z")),
    ).toEqual({ s11: true });
    // Absence still degrades — a boundary alone never fabricates annotations.
    expect(availabilityFitAnnotations([proposal("s12")], [], at("2026-09-01T00:00:00Z"))).toEqual(
      {},
    );
  });
});
