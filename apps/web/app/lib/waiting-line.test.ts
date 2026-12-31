import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { waitingDaysOf } from "./waiting-days";
import { waitingLine } from "./waiting-line";

describe("waitingLine", () => {
  const { t } = jaTestInstance();
  const now = Date.UTC(2026, 7, 22, 12, 0, 0);
  const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000);

  it("reports arrival today for zero completed days", () => {
    expect(waitingLine(t, hoursAgo(3), now)).toBe("今日届きました");
  });

  it("reports waiting since yesterday for one completed day", () => {
    expect(waitingLine(t, hoursAgo(25), now)).toBe("昨日から待っています");
  });

  it("uses waitingDaysOf in the waiting duration for two or more days", () => {
    for (const hours of [49, 72, 24 * 13 + 1]) {
      const since = hoursAgo(hours);
      expect(waitingLine(t, since, now)).toBe(`${waitingDaysOf(since, now)}日待っています`);
    }
  });

  it("never spells an absolute instant", () => {
    expect(waitingLine(t, hoursAgo(100), now)).not.toMatch(/\d{4}|:\d\d/);
  });
});
