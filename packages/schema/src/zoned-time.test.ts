import { describe, expect, it } from "vitest";
import { calendarDayDiff } from "./zoned-time";

describe("calendarDayDiff", () => {
  it("counts whole calendar days between two dates, negative when the second is earlier", () => {
    expect(calendarDayDiff("2026-07-16", "2026-07-23")).toBe(7);
    expect(calendarDayDiff("2026-07-16", "2026-07-15")).toBe(-1);
    expect(calendarDayDiff("2026-02-28", "2026-03-01")).toBe(1);
  });
});
