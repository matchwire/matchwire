import { describe, expect, it } from "vitest";
import { conflicts, freeMinutes } from "./interview-busy-times";

const hour = (h: number) => new Date(h * 3_600_000);
const span = (from: number, to: number) => ({ startsAt: hour(from), endsAt: hour(to) });
const point = (h: number) => ({ startsAt: hour(h), endsAt: null });

describe("confirmed interview times", () => {
  it("treats an absent end as a point and a stated end as exclusive", () => {
    for (const [time, expected] of [
      [span(12, 14), false],
      [span(15, 17), false],
      [span(13, 16), true],
      [span(14.5, 16), true],
      [point(14), true],
      [point(15), false],
    ] as const) {
      expect(conflicts(span(14, 15), time)).toBe(expected);
      expect(conflicts(time, span(14, 15))).toBe(expected);
    }
    expect(conflicts(point(14), point(14))).toBe(true);
    expect(conflicts(point(14), point(14.5))).toBe(false);
  });

  it("splits common hours and drops partial minutes around bookings", () => {
    const hours = [span(13, 17)];
    expect(freeMinutes(hours, [span(14, 15)])).toEqual([span(13, 14), span(15, 17)]);
    expect(freeMinutes(hours, [span(14, 15), span(13, 14), point(16), span(13, 13.5)])).toEqual([
      span(15, 16),
      span(16 + 1 / 60, 17),
    ]);
    expect(freeMinutes(hours, [span(14 - 1 / 3600, 15 + 1 / 3600)])).toEqual([
      span(13, 14 - 1 / 60),
      span(15 + 1 / 60, 17),
    ]);
    expect(freeMinutes(hours, [span(11, 18)])).toEqual([]);
  });
});
