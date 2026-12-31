import { describe, expect, it } from "vitest";
import {
  candidateReportSchema,
  deriveReportBuckets,
  REPORT_STATUSES,
  type ReportWindow,
  reportStatusSchema,
} from "./candidate-report";

/** The calendar date `instant` shows in `timeZone`, as `YYYY-MM-DD`. */
function zonedDateOf(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);
}

/** The wall-clock time `instant` shows in `timeZone`, as `HH:mm`. */
function zonedTimeOf(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(instant);
}

function expectPartialWeekBucket() {
  const now = new Date("2026-07-13T00:00:00Z"); // JST 07-13 09:00
  const { buckets } = deriveReportBuckets({ window: "m1", now, timeZone: "Asia/Tokyo" });
  expect(buckets.map((bucket) => zonedDateOf(bucket.start, "Asia/Tokyo"))).toEqual([
    "2026-06-15",
    "2026-06-22",
    "2026-06-29",
    "2026-07-06",
    "2026-07-13",
  ]);
}

describe("deriveReportBuckets", () => {
  // 2026-07-14 is a Tuesday, and at this instant Tokyo and UTC both show that date.
  const nowDateSplit = new Date("2026-07-14T14:30:00Z"); // JST 2026-07-14 23:30 / UTC 14:30

  it("m1 = weekly buckets, 4–5 points, Monday 00:00 boundaries in the given zone", () => {
    const { windowStart, granularity, buckets } = deriveReportBuckets({
      window: "m1",
      now: nowDateSplit,
      timeZone: "Asia/Tokyo",
    });
    expect(granularity).toBe("week");
    // now − 1 month = 2026-06-14 (Sun, JST) → first Monday on/after = 06-15.
    expect(zonedDateOf(windowStart, "Asia/Tokyo")).toBe("2026-06-15");
    expect(zonedTimeOf(windowStart, "Asia/Tokyo")).toBe("00:00");
    expect(buckets.length).toBeGreaterThanOrEqual(4);
    expect(buckets.length).toBeLessThanOrEqual(5);
    // Every bucket starts on a Monday 00:00 (JST) and is labeled by its start.
    for (const bucket of buckets) {
      expect(zonedTimeOf(bucket.start, "Asia/Tokyo")).toBe("00:00");
      const weekday = new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Tokyo",
        weekday: "short",
      }).format(bucket.start);
      expect(weekday).toBe("Mon");
    }
    // The last bucket is partial: it ends exactly at now (today).
    expect(buckets.at(-1)?.end.getTime()).toBe(nowDateSplit.getTime());
    expect(buckets[0]?.start.getTime()).toBe(windowStart.getTime());
  });

  it("interprets the Monday boundary in the TZ — Asia/Tokyo and UTC disagree on the same instant", () => {
    const tokyo = deriveReportBuckets({
      window: "m1",
      now: nowDateSplit,
      timeZone: "Asia/Tokyo",
    });
    const utc = deriveReportBuckets({ window: "m1", now: nowDateSplit, timeZone: "UTC" });
    // JST today = 07-14 (23:30); UTC today = 07-14 (14:30) — same calendar
    // date, but the Monday-midnight INSTANTS differ by the 9h offset.
    expect(tokyo.windowStart.getTime()).not.toBe(utc.windowStart.getTime());
    expect(zonedDateOf(tokyo.windowStart, "Asia/Tokyo")).toBe("2026-06-15");
    expect(zonedDateOf(utc.windowStart, "UTC")).toBe("2026-06-15");
    const offsetMs = utc.windowStart.getTime() - tokyo.windowStart.getTime();
    expect(offsetMs).toBe(9 * 60 * 60 * 1000);
  });

  it("splits the calendar DATE across zones near midnight (JST already tomorrow)", () => {
    // 2026-07-14T15:30:00Z = JST 2026-07-15 00:30 (Wed) / UTC 07-14 (Tue).
    const now = new Date("2026-07-14T15:30:00Z");
    const tokyo = deriveReportBuckets({ window: "m1", now, timeZone: "Asia/Tokyo" });
    const utc = deriveReportBuckets({ window: "m1", now, timeZone: "UTC" });
    // JST: now−1mo = 06-15 (Mon) → windowStart 06-15. UTC: 06-14 (Sun) → 06-15.
    expect(zonedDateOf(tokyo.windowStart, "Asia/Tokyo")).toBe("2026-06-15");
    expect(zonedDateOf(utc.windowStart, "UTC")).toBe("2026-06-15");
    // The last bucket starts on Monday 07-13 in both zones, but the instants keep the 9h skew.
    expect(tokyo.buckets.at(-1)?.start.getTime()).not.toBe(utc.buckets.at(-1)?.start.getTime());
  });

  it("m1 drops the zero-width tail when now is exactly a Monday 00:00", () => {
    // JST 2026-07-13 (Mon) 09:00: now−1mo = 06-13 (Sat) → first Monday 06-15.
    // Weeks: 06-15, 06-22, 06-29, 07-06, then 07-13 partial (Mon 09:00) = 5.
    expectPartialWeekBucket();
    // Exactly-at-boundary now: JST 07-13 00:00 — the would-be 5th bucket is
    // zero-width and must NOT be emitted.
    const atBoundary = deriveReportBuckets({
      window: "m1",
      now: new Date("2026-07-12T15:00:00Z"), // JST 07-13 00:00:00 exactly
      timeZone: "Asia/Tokyo",
    });
    expect(atBoundary.buckets).toHaveLength(4);
    expect(zonedDateOf(atBoundary.buckets.at(-1)?.start as Date, "Asia/Tokyo")).toBe("2026-07-06");
  });

  it("m3 = fortnight buckets, 6–7 points, labeled by start Mondays", () => {
    const { windowStart, granularity, buckets } = deriveReportBuckets({
      window: "m3",
      now: nowDateSplit,
      timeZone: "Asia/Tokyo",
    });
    expect(granularity).toBe("fortnight");
    // now − 3 months = 2026-04-14 (Tue) → first Monday on/after = 04-20.
    expect(zonedDateOf(windowStart, "Asia/Tokyo")).toBe("2026-04-20");
    expect(buckets.length).toBeGreaterThanOrEqual(6);
    expect(buckets.length).toBeLessThanOrEqual(7);
    // Starts step by exactly 14 days.
    expect(zonedDateOf(buckets[1]?.start as Date, "Asia/Tokyo")).toBe("2026-05-04");
    expect(buckets.at(-1)?.end.getTime()).toBe(nowDateSplit.getTime());
  });

  it("m6 = month buckets, 6 points, month-start 00:00 boundaries", () => {
    const { windowStart, granularity, buckets } = deriveReportBuckets({
      window: "m6",
      now: nowDateSplit,
      timeZone: "Asia/Tokyo",
    });
    expect(granularity).toBe("month");
    // now − 6 months = 2026-01-14 → first month-start on/after = 02-01.
    expect(zonedDateOf(windowStart, "Asia/Tokyo")).toBe("2026-02-01");
    expect(buckets.map((bucket) => zonedDateOf(bucket.start, "Asia/Tokyo"))).toEqual([
      "2026-02-01",
      "2026-03-01",
      "2026-04-01",
      "2026-05-01",
      "2026-06-01",
      "2026-07-01",
    ]);
    expect(buckets.at(-1)?.end.getTime()).toBe(nowDateSplit.getTime());
  });

  it("m6 with now−6mo exactly on a month start keeps 6 buckets (zero-width tail dropped)", () => {
    // JST 2026-07-01 00:00 exactly: now−6mo = 2026-01-01 = itself a month
    // start → Jan…Jun, the July bucket is zero-width and dropped.
    const now = new Date("2026-06-30T15:00:00Z"); // JST 2026-07-01 00:00:00
    const { buckets } = deriveReportBuckets({ window: "m6", now, timeZone: "Asia/Tokyo" });
    expect(buckets.map((bucket) => zonedDateOf(bucket.start, "Asia/Tokyo"))).toEqual([
      "2026-01-01",
      "2026-02-01",
      "2026-03-01",
      "2026-04-01",
      "2026-05-01",
      "2026-06-01",
    ]);
  });

  it("m6 on a month-start day past 00:00 yields 7 buckets (6 complete months + today's partial)", () => {
    // JST 2026-07-01 10:00: now−6mo = 2026-01-01 = itself a month start → Jan…Jun complete + the July partial
    // (today) = 7 — the m6 upper edge; the four-to-seven-bucket invariant still holds.
    const now = new Date("2026-07-01T01:00:00Z"); // JST 2026-07-01 10:00
    const { buckets } = deriveReportBuckets({ window: "m6", now, timeZone: "Asia/Tokyo" });
    expect(buckets.map((bucket) => zonedDateOf(bucket.start, "Asia/Tokyo"))).toEqual([
      "2026-01-01",
      "2026-02-01",
      "2026-03-01",
      "2026-04-01",
      "2026-05-01",
      "2026-06-01",
      "2026-07-01",
    ]);
    expect(buckets.at(-1)?.end.getTime()).toBe(now.getTime());
  });

  it("clamps the month-subtraction day overflow (May 31 − 3 months → Feb end, not March roll-over)", () => {
    // JST 2026-05-31: −3 months names the nonexistent 02-31; the clamp keeps
    // the origin inside February (02-28), so the first Monday is 03-02 — a
    // roll-over to 03-03 would have skipped it.
    const now = new Date("2026-05-31T03:00:00Z"); // JST 2026-05-31 12:00
    const { windowStart } = deriveReportBuckets({ window: "m3", now, timeZone: "Asia/Tokyo" });
    expect(zonedDateOf(windowStart, "Asia/Tokyo")).toBe("2026-03-02");
  });

  it("all buckets are contiguous, non-overlapping, and inside [windowStart, now]", () => {
    for (const window of ["m1", "m3", "m6"] as ReportWindow[]) {
      const { windowStart, buckets } = deriveReportBuckets({
        window,
        now: nowDateSplit,
        timeZone: "America/New_York",
      });
      let previousEnd = windowStart.getTime();
      for (const bucket of buckets) {
        expect(bucket.start.getTime()).toBe(previousEnd);
        expect(bucket.end.getTime()).toBeGreaterThan(bucket.start.getTime());
        previousEnd = bucket.end.getTime();
      }
      expect(previousEnd).toBe(nowDateSplit.getTime());
    }
  });
});

describe("report status", () => {
  it("has exactly three display states, and the read model carries no status-change instant", () => {
    expect([...REPORT_STATUSES]).toEqual(["normal", "quiet", "paused"]);
    expect(reportStatusSchema.safeParse("restart").success).toBe(false);
  });
});

describe("candidate report keys", () => {
  const report = {
    window: "m1",
    windowStart: new Date("2026-06-15T00:00:00Z"),
    generatedAt: new Date("2026-07-14T12:00:00Z"),
    events: { items: [], totalCount: 0 },
    highlight: null,
    status: "quiet",
    quietBreakdown: { active: 0 },
  };

  it("carries exactly seven keys", () => {
    expect(Object.keys(candidateReportSchema.shape).sort()).toEqual([
      "events",
      "generatedAt",
      "highlight",
      "quietBreakdown",
      "status",
      "window",
      "windowStart",
    ]);
    expect(candidateReportSchema.safeParse(report).success).toBe(true);
  });

  it.each([["stages", []]])(
    "refuses an input that still carries the retired key %s",
    (key, value) => {
      expect(candidateReportSchema.safeParse({ ...report, [key]: value }).success).toBe(false);
    },
  );
});
