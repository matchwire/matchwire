import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { clampEnd, periodDates } from "./profile-entry-form";
import {
  formatIsoParts,
  parseIsoParts,
  periodText,
  tenureText,
  yearMonthText,
} from "./profile-period";

/**
 * ISO partial precision round-trips: a year remains a year, while a full date
 * edits at year-month precision. Aggregate company tenure spans the earliest
 * start through the latest end.
 */

const t = jaTestInstance().t;

describe("parseIsoParts / formatIsoParts", () => {
  it("round-trips YYYY without a selected month", () => {
    expect(parseIsoParts("2021")).toEqual({ year: 2021 });
    expect(formatIsoParts(parseIsoParts("2021"))).toBe("2021");
  });

  it("YYYY-MM round-trips", () => {
    expect(parseIsoParts("2024-05")).toEqual({ year: 2024, month: 5 });
    expect(formatIsoParts(parseIsoParts("2024-05"))).toBe("2024-05");
  });

  it("reduces YYYY-MM-DD to YYYY-MM only when committing the edit", () => {
    expect(parseIsoParts("2024-05-12")).toEqual({ year: 2024, month: 5 });
    expect(formatIsoParts(parseIsoParts("2024-05-12"))).toBe("2024-05");
  });

  it("zero-pads the month and rejects garbage", () => {
    expect(formatIsoParts({ year: 2024, month: 4 })).toBe("2024-04");
    expect(formatIsoParts({})).toBeUndefined();
    expect(parseIsoParts(undefined)).toEqual({});
    expect(parseIsoParts("May 2024")).toEqual({});
  });
});

describe("yearMonthText / periodText", () => {
  it("renders year-month and year-only formats", () => {
    expect(yearMonthText(t, "2024-05")).toBe("2024年5月");
    expect(yearMonthText(t, "2024-05-12")).toBe("2024年5月");
    expect(yearMonthText(t, "2021")).toBe("2021年");
    expect(yearMonthText(t, undefined)).toBeUndefined();
  });

  it("shows the present for an open end and nothing for a missing start", () => {
    expect(periodText(t, "2019-04", undefined)).toBe("2019年4月〜現在");
    expect(periodText(t, "2019-04", "2024-05")).toBe("2019年4月〜2024年5月");
    expect(periodText(t, undefined, "2024-05")).toBeUndefined();
  });
});

describe("tenureText total employment duration", () => {
  it("formats an open period with its elapsed tenure", () => {
    const now = new Date(2026, 6, 14); // 2026-07
    expect(tenureText(t, [{ startDate: "2019-04" }], now)).toBe("2019年4月〜現在(在籍7年3ヶ月)");
  });

  it("spans roles from earliest start to latest end for three years and one month", () => {
    expect(
      tenureText(t, [
        { startDate: "2022-06", endDate: "2024-05" },
        { startDate: "2021-04", endDate: "2022-05" },
      ]),
    ).toBe("2021年4月〜2024年5月(在籍3年1ヶ月)");
  });

  it("omits months for whole years and falls back below one month", () => {
    expect(tenureText(t, [{ startDate: "2021-04", endDate: "2024-04" }])).toBe(
      "2021年4月〜2024年4月(在籍3年)",
    );
    expect(tenureText(t, [{ startDate: "2024-04", endDate: "2024-04" }])).toBe(
      "2024年4月〜2024年4月(在籍1ヶ月未満)",
    );
  });

  it("returns undefined without any parsable start", () => {
    expect(tenureText(t, [{ endDate: "2024-04" }])).toBeUndefined();
    expect(tenureText(t, [])).toBeUndefined();
  });
});

describe("periodDates persists the ongoing declaration", () => {
  it("sets current: true and drops endDate when currently employed is checked", () => {
    expect(
      periodDates({ start: { year: 2019, month: 4 }, end: { year: 2024 }, current: true }),
    ).toEqual({ startDate: "2019-04", endDate: undefined, current: true });
  });

  it("pairs current: false with an explicit end date when unchecked", () => {
    expect(
      periodDates({
        start: { year: 2019, month: 4 },
        end: { year: 2024, month: 3 },
        current: false,
      }),
    ).toEqual({ startDate: "2019-04", endDate: "2024-03", current: false });
  });

  it("sends current: false with only a start date for rejection at the write boundary", () => {
    expect(periodDates({ start: { year: 2019 }, end: {}, current: false })).toEqual({
      startDate: "2019",
      endDate: undefined,
      current: false,
    });
  });

  it("omits the declaration when unchecked without a start date", () => {
    expect(periodDates({ start: {}, end: {}, current: false })).toEqual({
      startDate: undefined,
      endDate: undefined,
      current: undefined,
    });
  });
});

describe("clampEnd prevents an end before the start", () => {
  it("drops a stale end month when the end year is changed to the start year", () => {
    // Retaining March after changing the end year to 2020 would precede the May start.
    expect(clampEnd({ year: 2020, month: 5 }, { year: 2020, month: 3 })).toEqual({ year: 2020 });
  });

  it("clears the end entirely when the end year falls before the start year", () => {
    expect(clampEnd({ year: 2020, month: 5 }, { year: 2019, month: 12 })).toEqual({});
  });

  it("keeps a valid end untouched (same year, later month / later year)", () => {
    expect(clampEnd({ year: 2020, month: 5 }, { year: 2020, month: 5 })).toEqual({
      year: 2020,
      month: 5,
    });
    expect(clampEnd({ year: 2020, month: 5 }, { year: 2021, month: 1 })).toEqual({
      year: 2021,
      month: 1,
    });
    expect(clampEnd({}, { year: 2019, month: 1 })).toEqual({ year: 2019, month: 1 });
  });
});
