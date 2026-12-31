import { describe, expect, it } from "vitest";
import {
  AVAILABILITY_NOTE_MAX_BANDS,
  availabilityNoteReadSchema,
  expandAvailabilityNoteBands,
} from "./availability-note";

const weekly = (weekdays: number[], start: string, end: string) => ({
  kind: "weekly" as const,
  weekdays,
  start,
  end,
});

describe("availabilityNoteReadSchema (AC3)", () => {
  it("accepts the mock sentence's two weekly bands and a date band", () => {
    const read = availabilityNoteReadSchema.parse({
      readable: true,
      bands: [
        weekly([1, 2, 3, 4, 5], "19:00", "22:00"),
        weekly([6], "09:00", "12:00"),
        { kind: "date", date: "2026-07-20", start: "13:00", end: "18:00" },
      ],
    });
    expect(read.bands).toHaveLength(3);
  });

  it("holds readable ⇔ at least one band", () => {
    expect(availabilityNoteReadSchema.safeParse({ readable: false, bands: [] }).success).toBe(true);
    expect(availabilityNoteReadSchema.safeParse({ readable: true, bands: [] }).success).toBe(false);
    expect(
      availabilityNoteReadSchema.safeParse({
        readable: false,
        bands: [weekly([1], "09:00", "12:00")],
      }).success,
    ).toBe(false);
  });

  it("refuses start >= end, allows 24:00 as an end only, and caps the bands", () => {
    const parse = (band: unknown) =>
      availabilityNoteReadSchema.safeParse({ readable: true, bands: [band] }).success;
    expect(parse(weekly([1], "12:00", "12:00"))).toBe(false);
    expect(parse(weekly([1], "13:00", "12:00"))).toBe(false);
    expect(parse(weekly([1], "18:00", "24:00"))).toBe(true);
    expect(parse(weekly([1], "24:00", "24:00"))).toBe(false);
    expect(parse(weekly([], "09:00", "12:00"))).toBe(false);
    expect(parse(weekly([7], "09:00", "12:00"))).toBe(false);
    expect(parse({ kind: "date", date: "2026-02-31", start: "09:00", end: "12:00" })).toBe(false);
    expect(
      availabilityNoteReadSchema.safeParse({
        readable: true,
        bands: Array.from({ length: AVAILABILITY_NOTE_MAX_BANDS + 1 }, () =>
          weekly([1], "09:00", "12:00"),
        ),
      }).success,
    ).toBe(false);
  });
});

describe("expandAvailabilityNoteBands", () => {
  // 2026-07-16 00:00 JST, a Thursday.
  const boundary = new Date("2026-07-15T15:00:00Z");
  const timeZone = "Asia/Tokyo";

  it("skips only bands whose start or end does not exist in the local time zone", () => {
    const expand = (bands: Parameters<typeof expandAvailabilityNoteBands>[0]["bands"]) =>
      expandAvailabilityNoteBands({
        bands,
        timeZone: "America/New_York",
        boundary: new Date("2027-03-01T12:00:00Z"),
      });
    const gap = { kind: "date" as const, date: "2027-03-14", start: "02:30", end: "03:30" };
    expect(expand([gap, { ...gap, start: "00:30", end: "02:30" }])).toEqual([]);
    expect(
      expand([weekly([0], "02:30", "03:30")])
        .slice(0, 2)
        .map(({ startsAt }) => startsAt.toISOString()),
    ).toEqual(["2027-03-07T07:30:00.000Z", "2027-03-21T06:30:00.000Z"]);
    expect(
      expand([
        { ...gap, start: "01:30" },
        { ...gap, start: "23:00", end: "24:00" },
        { ...gap, date: "2027-03-15" },
      ]),
    ).toEqual([
      { startsAt: new Date("2027-03-14T06:30:00Z"), endsAt: new Date("2027-03-14T07:30:00Z") },
      { startsAt: new Date("2027-03-15T03:00:00Z"), endsAt: new Date("2027-03-15T04:00:00Z") },
      { startsAt: new Date("2027-03-15T06:30:00Z"), endsAt: new Date("2027-03-15T07:30:00Z") },
    ]);
  });

  it("unfolds weekly bands over 84 days from the boundary's day, in the candidate's zone", () => {
    const intervals = expandAvailabilityNoteBands({
      bands: [weekly([1, 2, 3, 4, 5], "19:00", "22:00"), weekly([6], "09:00", "12:00")],
      timeZone,
      boundary,
    });
    // 85 days (07-16 … 10-08, twelve weeks and a Thursday): 61 weekdays + 12 Saturdays.
    expect(intervals).toHaveLength(73);
    expect(intervals[0]).toEqual({
      startsAt: new Date("2026-07-16T10:00:00Z"),
      endsAt: new Date("2026-07-16T13:00:00Z"),
    });
    expect(intervals[2]).toEqual({
      startsAt: new Date("2026-07-18T00:00:00Z"),
      endsAt: new Date("2026-07-18T03:00:00Z"),
    });
    expect(intervals.at(-1)?.startsAt).toEqual(new Date("2026-10-08T10:00:00Z"));
  });

  it("keeps a date band only inside the window and cuts a straddling interval at the boundary", () => {
    const intervals = expandAvailabilityNoteBands({
      bands: [
        { kind: "date", date: "2026-07-20", start: "13:00", end: "18:00" },
        { kind: "date", date: "2026-07-15", start: "13:00", end: "18:00" },
        { kind: "date", date: "2026-10-09", start: "13:00", end: "18:00" },
      ],
      timeZone,
      boundary,
    });
    expect(intervals).toEqual([
      { startsAt: new Date("2026-07-20T04:00:00Z"), endsAt: new Date("2026-07-20T09:00:00Z") },
    ]);
    const straddling = expandAvailabilityNoteBands({
      bands: [{ kind: "date", date: "2026-07-16", start: "00:00", end: "10:00" }],
      timeZone,
      boundary: new Date("2026-07-15T23:00:00Z"),
    });
    expect(straddling).toEqual([
      { startsAt: new Date("2026-07-15T23:00:00Z"), endsAt: new Date("2026-07-16T01:00:00Z") },
    ]);
  });

  it("unions overlapping bands of one day, rolls 24:00 to midnight, and caps at the earliest 100", () => {
    const union = expandAvailabilityNoteBands({
      bands: [weekly([1], "09:00", "13:00"), weekly([1], "12:00", "24:00")],
      timeZone,
      boundary,
    });
    expect(union[0]).toEqual({
      startsAt: new Date("2026-07-20T00:00:00Z"),
      endsAt: new Date("2026-07-20T15:00:00Z"),
    });
    const capped = expandAvailabilityNoteBands({
      bands: [
        weekly([0, 1, 2, 3, 4, 5, 6], "09:00", "12:00"),
        weekly([0, 1, 2, 3, 4, 5, 6], "18:00", "22:00"),
      ],
      timeZone,
      boundary,
    });
    expect(capped).toHaveLength(100);
    expect(capped.at(-1)?.startsAt.getTime()).toBeLessThan(
      new Date("2026-10-08T10:00:00Z").getTime(),
    );
  });

  it("answers nothing for an empty band set", () => {
    expect(expandAvailabilityNoteBands({ bands: [], timeZone, boundary })).toEqual([]);
  });
});
