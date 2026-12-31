import { describe, expect, it } from "vitest";
import { expandOccurrenceDates, parsePostedWeekdays } from "./availability-repeat";
import { addCalendarDays, calendarWeekday } from "./zoned-time";

describe("parsePostedWeekdays", () => {
  it("parses, dedupes and sorts JS weekday indices", () => {
    expect(parsePostedWeekdays("3,1,1,0")).toEqual([0, 1, 3]);
  });

  it.each([",1", "1,", "1,,2", " ", "1, 2", "1,\n", "01", "1.0", "+1", "1e0", "0x1"])(
    "refuses noncanonical entries in %j",
    (value) => {
      expect(parsePostedWeekdays(value)).toBeNull();
    },
  );

  it("refuses malformed sets (empty, out-of-range, non-integer)", () => {
    expect(parsePostedWeekdays(null)).toBeNull();
    expect(parsePostedWeekdays("")).toBeNull();
    expect(parsePostedWeekdays("7")).toBeNull();
    expect(parsePostedWeekdays("-1")).toBeNull();
    expect(parsePostedWeekdays("1.5")).toBeNull();
    expect(parsePostedWeekdays("a,b")).toBeNull();
  });
});

describe("expandOccurrenceDates", () => {
  const anchor = "2026-09-07"; // a Monday

  it("no repeat = the single anchor occurrence", () => {
    expect(
      expandOccurrenceDates({ date: anchor, repeating: false, weekdays: null, until: null }),
    ).toEqual({ ok: true, dates: [anchor] });
  });

  it("unfolds one occurrence per selected weekday in [date, until], anchor weekday force-unioned", () => {
    // Posted weekdays deliberately EXCLUDE the anchor's Monday (1); the
    // server unions it back — the drawn weekday can never be removed.
    const result = expandOccurrenceDates({
      date: anchor,
      repeating: true,
      weekdays: "4",
      until: addCalendarDays(anchor, 13),
    });
    expect(result).toEqual({
      ok: true,
      dates: ["2026-09-07", "2026-09-10", "2026-09-14", "2026-09-17"],
    });
  });

  it("clamps until into [date, date+84d] silently", () => {
    const beyond = expandOccurrenceDates({
      date: anchor,
      repeating: true,
      weekdays: String(calendarWeekday(anchor)),
      until: addCalendarDays(anchor, 120),
    });
    if (!beyond.ok) throw new Error("expected ok");
    // Weekly on the anchor weekday over 84 inclusive days = 13 occurrences.
    expect(beyond.dates).toHaveLength(13);
    expect(beyond.dates.at(-1)).toBe(addCalendarDays(anchor, 84));

    const before = expandOccurrenceDates({
      date: anchor,
      repeating: true,
      weekdays: String(calendarWeekday(anchor)),
      until: addCalendarDays(anchor, -7),
    });
    expect(before).toEqual({ ok: true, dates: [anchor] });
  });

  it("refuses malformed repeat fields as invalid_input", () => {
    for (const input of [
      { weekdays: null, until: addCalendarDays(anchor, 7) },
      { weekdays: "9", until: addCalendarDays(anchor, 7) },
      { weekdays: "1", until: null },
      { weekdays: "1", until: "not-a-date" },
      // Pattern-valid but impossible calendar day.
      { weekdays: "1", until: "2026-02-31" },
    ]) {
      expect(
        expandOccurrenceDates({ date: anchor, repeating: true, ...input }),
        JSON.stringify(input),
      ).toEqual({ ok: false, refused: "invalid_input" });
    }
  });

  it("every-day repeat over the full window stays under the all-or-nothing ceiling", () => {
    // 85 occurrences (84 inclusive days, all weekdays) — the densest legal
    // expansion; the 100 cap is a backstop for a future wider window.
    const dense = expandOccurrenceDates({
      date: anchor,
      repeating: true,
      weekdays: "0,1,2,3,4,5,6",
      until: addCalendarDays(anchor, 84),
    });
    if (!dense.ok) throw new Error("expected ok");
    expect(dense.dates).toHaveLength(85);
  });
});
