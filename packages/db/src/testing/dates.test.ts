import { DEFAULT_INTERVIEW_LEAD_TIME, leadTimeBoundary } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { utcNoonOf } from "./dates";

describe("utcNoonOf", () => {
  it("lands on 12:00:00.000Z of the same UTC day, from either end of the day", () => {
    expect(utcNoonOf(new Date("2026-11-05T23:59:30Z")).toISOString()).toBe(
      "2026-11-05T12:00:00.000Z",
    );
    expect(utcNoonOf(new Date("2026-11-05T00:00:00Z")).toISOString()).toBe(
      "2026-11-05T12:00:00.000Z",
    );
  });

  it("keeps a slot a minute before the default lead time's boundary in the future at 23:59:30Z", () => {
    // The shape the integration tests place: the default period ends at the
    // next UTC midnight, and the slot sits sixty seconds before it. On the
    // real clock at 23:59:30Z that slot is already past; frozen at noon it is
    // ahead of now by the rest of the day.
    const wallClock = new Date("2026-11-05T23:59:30Z");
    const frozen = utcNoonOf(wallClock);
    const boundary = leadTimeBoundary(frozen, DEFAULT_INTERVIEW_LEAD_TIME, "UTC");
    const aMinuteBefore = boundary.getTime() - 60_000;
    expect(boundary.toISOString()).toBe("2026-11-06T00:00:00.000Z");
    expect(aMinuteBefore).toBeLessThanOrEqual(wallClock.getTime());
    expect(aMinuteBefore).toBeGreaterThan(frozen.getTime());
  });
});
