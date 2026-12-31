import { describe, expect, it } from "vitest";
import {
  DEFAULT_INTERVIEW_DURATION_MINUTES,
  interviewEffectiveEndsAt,
  isInterviewDone,
  isInterviewStarted,
} from "./interview-done";

const now = new Date("2026-07-24T12:00:00Z");
const minutes = (n: number) => new Date(now.getTime() + n * 60_000);

describe("interviewEffectiveEndsAt", () => {
  it("is ends_at when present, starts_at + the default duration when null", () => {
    expect(interviewEffectiveEndsAt({ startsAt: now, endsAt: minutes(30) })).toEqual(minutes(30));
    expect(interviewEffectiveEndsAt({ startsAt: now, endsAt: null })).toEqual(
      minutes(DEFAULT_INTERVIEW_DURATION_MINUTES),
    );
  });
});

describe("isInterviewDone", () => {
  it("is false while the interview runs (started, effective end ahead) and true once the effective end passed (boundary inclusive)", () => {
    // Mid-interview: started 5 minutes ago, no ends_at → effective end +55min.
    expect(isInterviewDone({ status: "confirmed", startsAt: minutes(-5), endsAt: null }, now)).toBe(
      false,
    );
    // Not started yet.
    expect(isInterviewDone({ status: "confirmed", startsAt: minutes(5), endsAt: null }, now)).toBe(
      false,
    );
    // Effective end exactly now (starts_at + default) — inclusive.
    expect(
      isInterviewDone(
        {
          status: "confirmed",
          startsAt: minutes(-DEFAULT_INTERVIEW_DURATION_MINUTES),
          endsAt: null,
        },
        now,
      ),
    ).toBe(true);
    // Effective end passed.
    expect(
      isInterviewDone({ status: "confirmed", startsAt: minutes(-61), endsAt: null }, now),
    ).toBe(true);
  });

  it("ends_at always wins over the default — the earlier side (a short interview is done once ends_at passed)", () => {
    // starts_at + default would still be ahead (+30min), but ends_at passed.
    expect(
      isInterviewDone({ status: "confirmed", startsAt: minutes(-30), endsAt: minutes(-1) }, now),
    ).toBe(true);
  });

  it("ends_at always wins over the default — the later side (a long interview is not done at starts_at + default)", () => {
    // starts_at + default passed 30 minutes ago, but ends_at is still ahead.
    expect(
      isInterviewDone({ status: "confirmed", startsAt: minutes(-90), endsAt: minutes(10) }, now),
    ).toBe(false);
  });

  it("is false for proposed and cancelled slots regardless of time (cancelled = it never happened)", () => {
    expect(
      isInterviewDone({ status: "proposed", startsAt: minutes(-120), endsAt: null }, now),
    ).toBe(false);
    expect(
      isInterviewDone({ status: "cancelled", startsAt: minutes(-120), endsAt: null }, now),
    ).toBe(false);
    expect(
      isInterviewDone({ status: "proposed", startsAt: minutes(-120), endsAt: minutes(-60) }, now),
    ).toBe(false);
  });
});

describe("isInterviewStarted", () => {
  it("is true for a confirmed slot from its start instant on (boundary inclusive) and false before it", () => {
    expect(isInterviewStarted({ status: "confirmed", startsAt: now }, now)).toBe(true);
    expect(isInterviewStarted({ status: "confirmed", startsAt: minutes(-5) }, now)).toBe(true);
    expect(isInterviewStarted({ status: "confirmed", startsAt: minutes(5) }, now)).toBe(false);
  });

  it("is false for proposed and cancelled slots regardless of time", () => {
    expect(isInterviewStarted({ status: "proposed", startsAt: minutes(-120) }, now)).toBe(false);
    expect(isInterviewStarted({ status: "cancelled", startsAt: minutes(-120) }, now)).toBe(false);
  });

  it("is implied by done: every done slot has started (start ≤ effective end)", () => {
    for (const slot of [
      { status: "confirmed", startsAt: minutes(-61), endsAt: null },
      { status: "confirmed", startsAt: minutes(-30), endsAt: minutes(-1) },
    ] as const) {
      expect(isInterviewDone(slot, now)).toBe(true);
      expect(isInterviewStarted(slot, now)).toBe(true);
    }
  });
});
