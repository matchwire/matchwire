import { describe, expect, it } from "vitest";
import {
  DEFAULT_INTERVIEW_LEAD_TIME,
  interviewLeadTimeSchema,
  leadTimeBoundary,
} from "./interview-lead-time";

const at = (iso: string) => new Date(iso);

describe("interviewLeadTimeSchema", () => {
  it("accepts both units up to their ceilings", () => {
    expect(interviewLeadTimeSchema.parse({ value: 0, unit: "day" })).toEqual({
      value: 0,
      unit: "day",
    });
    expect(interviewLeadTimeSchema.parse({ value: 14, unit: "day" })).toEqual({
      value: 14,
      unit: "day",
    });
    expect(interviewLeadTimeSchema.parse({ value: 336, unit: "hour" })).toEqual({
      value: 336,
      unit: "hour",
    });
  });

  it("rejects a value over the unit's ceiling (cross-field)", () => {
    expect(interviewLeadTimeSchema.safeParse({ value: 15, unit: "day" }).success).toBe(false);
    expect(interviewLeadTimeSchema.safeParse({ value: 337, unit: "hour" }).success).toBe(false);
    // 15 is fine as hours even though it exceeds the day ceiling.
    expect(interviewLeadTimeSchema.safeParse({ value: 15, unit: "hour" }).success).toBe(true);
  });

  it("rejects negatives, non-integers, unknown units, unknown keys", () => {
    expect(interviewLeadTimeSchema.safeParse({ value: -1, unit: "day" }).success).toBe(false);
    expect(interviewLeadTimeSchema.safeParse({ value: 1.5, unit: "hour" }).success).toBe(false);
    expect(interviewLeadTimeSchema.safeParse({ value: 1, unit: "week" }).success).toBe(false);
    expect(interviewLeadTimeSchema.safeParse({ value: 1, unit: "day", extra: true }).success).toBe(
      false,
    );
  });

  it("carries the product default of one calendar day", () => {
    expect(interviewLeadTimeSchema.parse(DEFAULT_INTERVIEW_LEAD_TIME)).toEqual({
      value: 1,
      unit: "day",
    });
  });
});

describe("leadTimeBoundary semantics", () => {
  // A fixed past instant keeps the table deterministic: 2024-03-05 12:00 UTC
  // = 2024-03-05 21:00 in Asia/Tokyo (UTC+9, DST-free).
  const now = at("2024-03-05T12:00:00Z");

  it("day = calendar-day cut in the zone: today + value days at local 00:00", () => {
    expect(leadTimeBoundary(now, { value: 1, unit: "day" }, "Asia/Tokyo")).toEqual(
      at("2024-03-05T15:00:00Z"), // 2024-03-06 00:00 JST
    );
    expect(leadTimeBoundary(now, { value: 3, unit: "day" }, "Asia/Tokyo")).toEqual(
      at("2024-03-07T15:00:00Z"), // 2024-03-08 00:00 JST
    );
    expect(leadTimeBoundary(now, { value: 1, unit: "day" }, "UTC")).toEqual(
      at("2024-03-06T00:00:00Z"),
    );
  });

  it("the same instant cuts on different local days per zone", () => {
    // 2024-03-05 12:00 UTC is already 2024-03-05 in Honolulu (02:00 local);
    // +1 day boundary = 2024-03-06 00:00 -10:00 = 2024-03-06 10:00 UTC.
    expect(leadTimeBoundary(now, { value: 1, unit: "day" }, "Pacific/Honolulu")).toEqual(
      at("2024-03-06T10:00:00Z"),
    );
  });

  it("day value 0 degenerates to now (max(computed, now))", () => {
    expect(leadTimeBoundary(now, { value: 0, unit: "day" }, "Asia/Tokyo")).toEqual(now);
    expect(leadTimeBoundary(now, { value: 0, unit: "day" }, "UTC")).toEqual(now);
  });

  it("hour = rolling from now, zone-independent", () => {
    expect(leadTimeBoundary(now, { value: 36, unit: "hour" }, "Asia/Tokyo")).toEqual(
      at("2024-03-07T00:00:00Z"),
    );
    expect(leadTimeBoundary(now, { value: 36, unit: "hour" }, "Pacific/Honolulu")).toEqual(
      at("2024-03-07T00:00:00Z"),
    );
    expect(leadTimeBoundary(now, { value: 0, unit: "hour" }, "UTC")).toEqual(now);
  });

  it("crosses a DST spring-forward without breaking monotonicity", () => {
    // US DST 2024: clocks spring forward on 2024-03-10 in America/New_York.
    // 2024-03-09 12:00 UTC + 1 day → 2024-03-10 00:00 EST = 05:00 UTC.
    const beforeDst = at("2024-03-09T12:00:00Z");
    expect(leadTimeBoundary(beforeDst, { value: 1, unit: "day" }, "America/New_York")).toEqual(
      at("2024-03-10T05:00:00Z"),
    );
    // +2 days lands after the switch: 2024-03-11 00:00 EDT = 04:00 UTC.
    expect(leadTimeBoundary(beforeDst, { value: 2, unit: "day" }, "America/New_York")).toEqual(
      at("2024-03-11T04:00:00Z"),
    );
  });
});
