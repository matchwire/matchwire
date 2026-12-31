import { localeTestInstance } from "../i18n/test-instance";
import { describe, expect, it } from "vitest";
import {
  formatSlotLabel,
  formatZonedDateTime,
  formatZonedShortDate,
  isCalendarDate,
  weekStartOf,
  zonedDateTimeToUtc,
} from "./zoned-time";

describe("zonedDateTimeToUtc", () => {
  it("interprets a wall-clock date+time in the given zone", () => {
    // 2026-07-16 19:00 JST = 10:00 UTC (no DST in Asia/Tokyo).
    expect(zonedDateTimeToUtc("2026-07-16", "19:00", "Asia/Tokyo").toISOString()).toBe(
      "2026-07-16T10:00:00.000Z",
    );
    // 2026-07-16 19:00 PDT (UTC-7 in July) = 02:00 UTC next day.
    expect(zonedDateTimeToUtc("2026-07-16", "19:00", "America/Los_Angeles").toISOString()).toBe(
      "2026-07-17T02:00:00.000Z",
    );
    // Winter: PST (UTC-8).
    expect(zonedDateTimeToUtc("2026-01-16", "19:00", "America/Los_Angeles").toISOString()).toBe(
      "2026-01-17T03:00:00.000Z",
    );
    expect(zonedDateTimeToUtc("2026-07-16", "19:00", "UTC").toISOString()).toBe(
      "2026-07-16T19:00:00.000Z",
    );
  });
});

describe("weekStartOf uses a zone-dependent Monday start", () => {
  it("returns the zone's Monday 00:00 as an instant", () => {
    // 2026-07-16 is a Thursday everywhere; Monday is 2026-07-13.
    const now = new Date("2026-07-16T10:00:00Z");
    expect(weekStartOf(now, "Asia/Tokyo").toISOString()).toBe("2026-07-12T15:00:00.000Z");
    expect(weekStartOf(now, "UTC").toISOString()).toBe("2026-07-13T00:00:00.000Z");
  });

  it("splits the same instant into different weeks across the date line", () => {
    // 2026-07-13T02:00Z = Monday 11:00 in Tokyo, but still Sunday 19:00 in LA
    // (2026-07-12) — so LA's week starts a week... no: LA's Monday is 07-06?
    // Sunday belongs to the week starting Monday 07-06.
    const now = new Date("2026-07-13T02:00:00Z");
    expect(weekStartOf(now, "Asia/Tokyo").toISOString()).toBe("2026-07-12T15:00:00.000Z");
    expect(weekStartOf(now, "America/Los_Angeles").toISOString()).toBe("2026-07-06T07:00:00.000Z");
  });
});

describe("formatZonedDateTime", () => {
  const instant = new Date("2026-08-01T10:00:00Z");

  it("renders the instant in the given zone (Tokyo 19:00 / LA 03:00)", () => {
    expect(formatZonedDateTime(instant, "Asia/Tokyo", "ja")).toBe("2026/08/01 19:00");
    expect(formatZonedDateTime(instant, "America/Los_Angeles", "ja")).toBe("2026/08/01 3:00");
  });

  it("switches notation with the locale (same instant, same zone)", () => {
    expect(formatZonedDateTime(instant, "Asia/Tokyo", "en")).toBe("Aug 1, 2026, 7:00 PM");
  });

  it("keeps one instant while the explicit zone crosses the date boundary", () => {
    const boundary = new Date("2026-08-01T23:30:00Z");
    expect(formatZonedDateTime(boundary, "Asia/Tokyo", "en")).toBe("Aug 2, 2026, 8:30 AM");
    expect(formatZonedDateTime(boundary, "America/Los_Angeles", "en")).toBe("Aug 1, 2026, 4:30 PM");
    expect(boundary.toISOString()).toBe("2026-08-01T23:30:00.000Z");
  });
});

describe("formatZonedShortDate", () => {
  const now = new Date("2026-08-15T00:00:00Z");

  it("same-year renders month/day only, no time (ja and en)", () => {
    const instant = new Date("2026-07-16T10:00:00Z"); // 19:00 JST
    expect(formatZonedShortDate(instant, "Asia/Tokyo", "ja", now)).toBe("7/16");
    expect(formatZonedShortDate(instant, "Asia/Tokyo", "en", now)).toBe("7/16");
  });

  it("cross-year carries the year", () => {
    const instant = new Date("2025-12-03T00:00:00Z");
    expect(formatZonedShortDate(instant, "Asia/Tokyo", "ja", now)).toBe("2025/12/3");
    expect(formatZonedShortDate(instant, "Asia/Tokyo", "en", now)).toBe("12/3/2025");
  });

  it("reads the date in the display zone — one instant, two dates across zones", () => {
    const boundary = new Date("2026-08-01T15:30:00Z"); // 8/2 00:30 JST / 8/1 UTC
    expect(formatZonedShortDate(boundary, "Asia/Tokyo", "ja", now)).toBe("8/2");
    expect(formatZonedShortDate(boundary, "UTC", "ja", now)).toBe("8/1");
  });

  it("the same-year comparison itself follows the display zone at the year boundary", () => {
    // 2025-12-31T23:00Z = already 2026-01-01 08:00 in Tokyo, still 2025 in UTC.
    const newYearsEve = new Date("2025-12-31T23:00:00Z");
    expect(formatZonedShortDate(newYearsEve, "Asia/Tokyo", "ja", now)).toBe("1/1");
    expect(formatZonedShortDate(newYearsEve, "UTC", "ja", now)).toBe("2025/12/31");
  });

  it("one unmoved instant changes notation when only `now` crosses the year", () => {
    // The trap a fixture with a hard-coded year walks into: the value never
    // moves, `now` does, and the render gains a year the day the calendar
    // turns. Every screenshot printing this abbreviation repaints at once.
    const seeded = new Date("2026-01-20T10:00:00+09:00");
    const lastDay = new Date("2026-12-31T12:00:00+09:00");
    const nextDay = new Date("2027-01-01T12:00:00+09:00");
    expect(formatZonedShortDate(seeded, "Asia/Tokyo", "ja", lastDay)).toBe("1/20");
    expect(formatZonedShortDate(seeded, "Asia/Tokyo", "ja", nextDay)).toBe("2026/1/20");
  });
});

describe("formatSlotLabel", () => {
  const startsAt = new Date("2026-07-16T10:00:00Z"); // 19:00 JST, Thursday
  const endsAt = new Date("2026-07-16T12:00:00Z"); // 21:00 JST
  // Read in the slot's own year, so no label here carries one.
  const sameYear = new Date("2026-07-01T00:00:00Z");

  it("renders the zone-local date, weekday and 24h times", () => {
    expect(formatSlotLabel(startsAt, endsAt, "Asia/Tokyo", "ja", "〜", sameYear)).toBe(
      "7/16(木)19:00〜21:00",
    );
  });

  it("changes with the zone (same instants, LA local Thursday 03:00–05:00)", () => {
    expect(formatSlotLabel(startsAt, endsAt, "America/Los_Angeles", "ja", "〜", sameYear)).toBe(
      "7/16(木)03:00〜05:00",
    );
  });

  it.each([
    ["ja", "〜"],
    ["en", "–"],
    ["zh-Hans", "–"],
    ["zh-Hant", "–"],
  ] as const)("uses the catalog separator for %s", (locale, expected) => {
    const separator = localeTestInstance(locale).t("profile:editor.period.rangeSeparator");
    expect(formatSlotLabel(startsAt, endsAt, "Asia/Tokyo", locale, separator, sameYear)).toMatch(
      new RegExp(`19:00${expected}21:00$`),
    );
  });

  it("weekday name follows the locale", () => {
    expect(formatSlotLabel(startsAt, endsAt, "Asia/Tokyo", "en", "–", sameYear)).toBe(
      "7/16(Thu)19:00–21:00",
    );
  });

  it("renders the start only for an open-ended interval", () => {
    expect(formatSlotLabel(startsAt, null, "Asia/Tokyo", "ja", "〜", sameYear)).toBe(
      "7/16(木)19:00",
    );
  });

  it("repeats the date when the interval crosses local midnight", () => {
    const lateEnd = new Date("2026-07-16T16:00:00Z"); // 01:00 JST on 7/17 (Fri)
    expect(formatSlotLabel(startsAt, lateEnd, "Asia/Tokyo", "ja", "〜", sameYear)).toBe(
      "7/16(木)19:00〜7/17(金)01:00",
    );
  });

  describe("the year rule (formatZonedShortDate's, so both abbreviations flip together)", () => {
    const now = new Date("2026-08-15T00:00:00Z");

    it("a same-year slot keeps the month/day shape", () => {
      expect(formatSlotLabel(startsAt, endsAt, "Asia/Tokyo", "ja", "〜", now)).toBe(
        "7/16(木)19:00〜21:00",
      );
    });

    it("another year's slot carries the year in the locale's order", () => {
      const start = new Date("2020-01-01T01:00:00Z"); // 2020/1/1 10:00 JST, Wednesday
      expect(formatSlotLabel(start, null, "Asia/Tokyo", "ja", "〜", now)).toBe("2020/1/1(水)10:00");
      expect(formatSlotLabel(start, null, "Asia/Tokyo", "en", "–", now)).toBe("1/1/2020(Wed)10:00");
    });

    it("the end side crossing local midnight into another year carries the year too", () => {
      const start = new Date("2026-12-31T14:30:00Z"); // 12/31 23:30 JST
      const end = new Date("2026-12-31T15:30:00Z"); // 1/1 00:30 JST, 2027
      expect(formatSlotLabel(start, end, "Asia/Tokyo", "ja", "〜", now)).toBe(
        "12/31(木)23:30〜2027/1/1(金)00:30",
      );
    });

    it("the same-year comparison follows the display zone at the year boundary, like formatZonedShortDate", () => {
      // 2026-12-31T14:30Z is 12/31 23:30 in Tokyo (now's year), still 2026 in UTC too;
      // 2026-12-31T15:30Z is already 2027-01-01 00:30 in Tokyo but 12/31 in UTC.
      const boundary = new Date("2026-12-31T15:30:00Z");
      expect(formatSlotLabel(boundary, null, "Asia/Tokyo", "ja", "〜", now)).toBe(
        "2027/1/1(金)00:30",
      );
      expect(formatSlotLabel(boundary, null, "UTC", "ja", "〜", now)).toBe("12/31(木)15:30");
      expect(formatZonedShortDate(boundary, "Asia/Tokyo", "ja", now)).toBe("2027/1/1");
      expect(formatZonedShortDate(boundary, "UTC", "ja", now)).toBe("12/31");
    });

    it("one unmoved slot gains the year the day `now` crosses the calendar", () => {
      const slot = new Date("2026-01-20T01:00:00Z"); // 1/20 10:00 JST
      const lastDay = new Date("2026-12-31T12:00:00+09:00");
      const nextDay = new Date("2027-01-01T12:00:00+09:00");
      expect(formatSlotLabel(slot, null, "Asia/Tokyo", "ja", "〜", lastDay)).toBe("1/20(火)10:00");
      expect(formatSlotLabel(slot, null, "Asia/Tokyo", "ja", "〜", nextDay)).toBe(
        "2026/1/20(火)10:00",
      );
    });
  });
});

describe("isCalendarDate", () => {
  it("refuses impossible calendar days that Date.UTC would silently roll over", () => {
    expect(isCalendarDate("2026-02-31")).toBe(false); // → would roll to 03-03
    expect(isCalendarDate("2027-02-29")).toBe(false); // 2027 is not a leap year
    expect(isCalendarDate("2026-04-31")).toBe(false);
    expect(isCalendarDate("2026-13-01")).toBe(false);
    expect(isCalendarDate("2026-00-10")).toBe(false);
  });

  it("accepts real days, leap day included", () => {
    expect(isCalendarDate("2026-02-28")).toBe(true);
    expect(isCalendarDate("2028-02-29")).toBe(true); // 2028 is a leap year
    expect(isCalendarDate("2026-12-31")).toBe(true);
    expect(isCalendarDate("2026-01-01")).toBe(true);
  });
});
