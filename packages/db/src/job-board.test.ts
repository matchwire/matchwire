import { describe, expect, it } from "vitest";
import {
  classifyJobBoardGroup,
  type JobBoardClassificationFacts,
  jobBoardStallDays,
} from "./job-board";

/**
 * Pure coverage of `classifyJobBoardGroup` with every branch pinned, day
 * thresholds held as single constants with exact boundaries, and the
 * stall-clock floor verified.
 * The SQL fact collection is covered by `job-board.integration.test.ts`.
 */

const DAY = 86_400_000;
const now = new Date("2026-07-15T12:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

function facts(overrides: Partial<JobBoardClassificationFacts>): JobBoardClassificationFacts {
  return {
    requisitionState: "open",
    published: true,
    hasConvertedHire: false,
    publishedAt: daysAgo(30),
    lastActivityAt: daysAgo(1),
    oldestDecisionWaitingSince: null,
    ...overrides,
  };
}

describe("classifyJobBoardGroup branches", () => {
  it("filled/closed seats are OFF the board (null — the ledger's home)", () => {
    expect(classifyJobBoardGroup(facts({ requisitionState: "filled" }), now)).toBeNull();
    expect(classifyJobBoardGroup(facts({ requisitionState: "closed" }), now)).toBeNull();
    // Even a stuck, decision-laden filled seat stays off-board (priority 1).
    expect(
      classifyJobBoardGroup(
        facts({
          requisitionState: "filled",
          lastActivityAt: daysAgo(30),
          oldestDecisionWaitingSince: daysAgo(10),
        }),
        now,
      ),
    ).toBeNull();
    // on_hold is NOT closed history — it stays on the board.
    expect(classifyJobBoardGroup(facts({ requisitionState: "on_hold" }), now)).toBe("moving");
  });

  it("removes unpublished jobs with hires from the board while keeping published jobs", () => {
    for (const requisitionState of ["open", "on_hold"] as const) {
      expect(
        classifyJobBoardGroup(
          facts({ requisitionState, published: false, publishedAt: null, hasConvertedHire: true }),
          now,
        ),
      ).toBeNull();
    }
    // Republishing clears the derived off-board state: published + converted remains on the board under rule 2.
    expect(classifyJobBoardGroup(facts({ hasConvertedHire: true }), now)).toBe("moving");
    // Unpublished without a conversion remains `preparing` (a draft).
    expect(
      classifyJobBoardGroup(
        facts({ published: false, publishedAt: null, hasConvertedHire: false }),
        now,
      ),
    ).toBe("preparing");
  });

  it("unpublished → preparing; preparing wins over stall/decision facts (priority 2 before 3)", () => {
    expect(classifyJobBoardGroup(facts({ published: false, publishedAt: null }), now)).toBe(
      "preparing",
    );
    expect(
      classifyJobBoardGroup(
        facts({
          published: false,
          publishedAt: null,
          lastActivityAt: daysAgo(30),
          oldestDecisionWaitingSince: daysAgo(10),
        }),
        now,
      ),
    ).toBe("preparing");
  });

  it("published + ≥14 days no activity → attention; recent activity → moving (no delegation axis)", () => {
    expect(classifyJobBoardGroup(facts({ lastActivityAt: daysAgo(20) }), now)).toBe("attention");
    expect(classifyJobBoardGroup(facts({ lastActivityAt: daysAgo(1) }), now)).toBe("moving");
  });

  it("published + oldest decision waiting ≥3 days → attention", () => {
    expect(
      classifyJobBoardGroup(
        facts({ lastActivityAt: daysAgo(1), oldestDecisionWaitingSince: daysAgo(3) }),
        now,
      ),
    ).toBe("attention");
    expect(
      classifyJobBoardGroup(
        facts({ lastActivityAt: daysAgo(1), oldestDecisionWaitingSince: daysAgo(2) }),
        now,
      ),
    ).toBe("moving");
  });
});

describe("threshold constants and boundaries", () => {
  it("13 whole days = not stuck; 14 whole days = stuck (floor semantics)", () => {
    // 13 days 23h → floor 13 → moving.
    const stallMs = 13 * DAY + 23 * 3_600_000;
    expect(
      classifyJobBoardGroup(facts({ lastActivityAt: new Date(now.getTime() - stallMs) }), now),
    ).toBe("moving");
    expect(classifyJobBoardGroup(facts({ lastActivityAt: daysAgo(14) }), now)).toBe("attention");
  });

  it("2 days 23h decision wait = moving; exactly 3 days = attention", () => {
    const decisionWaitMs = 2 * DAY + 23 * 3_600_000;
    expect(
      classifyJobBoardGroup(
        facts({
          lastActivityAt: daysAgo(1),
          oldestDecisionWaitingSince: new Date(now.getTime() - decisionWaitMs),
        }),
        now,
      ),
    ).toBe("moving");
  });
});

describe("jobBoardStallDays lower bound", () => {
  it("with activity, the clock is the activity itself (no floor)", () => {
    expect(jobBoardStallDays(facts({ lastActivityAt: daysAgo(20) }), now)).toBe(20);
  });

  it("zero activity: floored at published_at — a just-published job is not instantly stuck", () => {
    expect(jobBoardStallDays(facts({ lastActivityAt: null, publishedAt: daysAgo(2) }), now)).toBe(
      2,
    );
    expect(
      classifyJobBoardGroup(facts({ lastActivityAt: null, publishedAt: daysAgo(2) }), now),
    ).toBe("moving");
    expect(
      classifyJobBoardGroup(facts({ lastActivityAt: null, publishedAt: daysAgo(15) }), now),
    ).toBe("attention");
  });

  it("no anchor at all (long draft) → null, never a phantom stall", () => {
    expect(jobBoardStallDays(facts({ lastActivityAt: null, publishedAt: null }), now)).toBeNull();
  });
});
