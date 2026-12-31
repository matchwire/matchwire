import { describe, expect, it } from "vitest";
import {
  availabilitySlotSchema,
  availabilitySlotSourceSchema,
  interviewSlotWithinAvailability,
} from "./availability-slot";

const at = (iso: string) => new Date(iso);

const slot = (startsAt: string, endsAt: string) => ({ startsAt: at(startsAt), endsAt: at(endsAt) });

describe("availabilitySlotSourceSchema", () => {
  it("accepts manual, note and agent only", () => {
    expect(availabilitySlotSourceSchema.parse("manual")).toBe("manual");
    expect(availabilitySlotSourceSchema.parse("note")).toBe("note");
    expect(availabilitySlotSourceSchema.parse("agent")).toBe("agent");
    expect(availabilitySlotSourceSchema.safeParse("import").success).toBe(false);
  });
});

describe("availabilitySlotSchema", () => {
  const row = {
    id: "00000000-0000-4000-8000-000000000001",
    personId: "00000000-0000-4000-8000-000000000002",
    startsAt: at("2026-07-16T10:00:00Z"),
    endsAt: at("2026-07-16T12:00:00Z"),
    source: "manual",
    createdAt: at("2026-07-13T00:00:00Z"),
  };

  it("parses a choke-point row", () => {
    expect(availabilitySlotSchema.parse(row)).toEqual(row);
  });

  it("rejects unknown keys (strict)", () => {
    expect(availabilitySlotSchema.safeParse({ ...row, organizationId: "x" }).success).toBe(false);
  });

  it("rejects a non-enum source", () => {
    expect(availabilitySlotSchema.safeParse({ ...row, source: "sync" }).success).toBe(false);
  });
});

describe("interviewSlotWithinAvailability intersection predicate (availability rule 3)", () => {
  const slots = [
    slot("2026-07-16T10:00:00Z", "2026-07-16T12:00:00Z"),
    slot("2026-07-18T01:00:00Z", "2026-07-18T03:00:00Z"),
  ];

  it("contains an interval strictly inside a slot", () => {
    expect(
      interviewSlotWithinAvailability(
        { startsAt: at("2026-07-16T10:30:00Z"), endsAt: at("2026-07-16T11:30:00Z") },
        slots,
      ),
    ).toBe(true);
  });

  it("includes the boundaries (closed intervals — an exact match fits)", () => {
    expect(
      interviewSlotWithinAvailability(
        { startsAt: at("2026-07-16T10:00:00Z"), endsAt: at("2026-07-16T12:00:00Z") },
        slots,
      ),
    ).toBe(true);
  });

  it("refuses an interval that overlaps but is not contained", () => {
    expect(
      interviewSlotWithinAvailability(
        { startsAt: at("2026-07-16T11:00:00Z"), endsAt: at("2026-07-16T13:00:00Z") },
        slots,
      ),
    ).toBe(false);
  });

  it("refuses an interval fully outside every slot", () => {
    expect(
      interviewSlotWithinAvailability(
        { startsAt: at("2026-07-17T10:00:00Z"), endsAt: at("2026-07-17T11:00:00Z") },
        slots,
      ),
    ).toBe(false);
  });

  it("treats endsAt: null as a point interval (fits when the start lies inside a slot)", () => {
    expect(
      interviewSlotWithinAvailability(
        { startsAt: at("2026-07-18T02:00:00Z"), endsAt: null },
        slots,
      ),
    ).toBe(true);
    expect(
      interviewSlotWithinAvailability(
        { startsAt: at("2026-07-18T04:00:00Z"), endsAt: null },
        slots,
      ),
    ).toBe(false);
  });

  it("is false for every interval when there are no slots", () => {
    expect(
      interviewSlotWithinAvailability(
        { startsAt: at("2026-07-16T10:30:00Z"), endsAt: at("2026-07-16T11:00:00Z") },
        [],
      ),
    ).toBe(false);
  });
});
