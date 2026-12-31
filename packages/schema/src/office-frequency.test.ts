import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { RemoteWork } from "./candidate";
import {
  type DesiredOfficeFrequency,
  desiredOfficeFrequencySchema,
  OFFICE_FREQUENCY_LEVELS,
  type OfficeFrequencyLevel,
  officeFrequencyIndex,
  officeFrequencyLevelSchema,
  type OfficeFrequencyMatch,
  officeFrequencyMatchesRemote,
  officeFrequencyRangeToRemote,
  officeFrequencyRemoteModes,
  officeFrequencyWithinRemote,
  REMOTE_MODE_LEVEL_RANGES,
} from "./office-frequency";

const level = (index: number): OfficeFrequencyLevel => {
  const found = OFFICE_FREQUENCY_LEVELS[index];
  if (found === undefined) throw new Error(`no level at index ${index}`);
  return found;
};

const range = (min: number, max: number): DesiredOfficeFrequency => ({
  min: level(min),
  max: level(max),
});

describe("the ordered scale", () => {
  it("is the locked 6-level vocabulary, most remote-leaning first", () => {
    expect(OFFICE_FREQUENCY_LEVELS).toEqual([
      "remote_only",
      "office_monthly",
      "office_1_2_days",
      "office_3_4_days",
      "office_daily_remote_ok",
      "office_daily",
    ]);
  });

  it("officeFrequencyLevelSchema rejects values outside the vocabulary", () => {
    expect(officeFrequencyLevelSchema.safeParse("office_5_days").success).toBe(false);
    expect(officeFrequencyLevelSchema.safeParse("").success).toBe(false);
  });
});

describe("desiredOfficeFrequencySchema", () => {
  it("accepts every ordered pair (min <= max on the scale)", () => {
    for (let min = 0; min < OFFICE_FREQUENCY_LEVELS.length; min += 1) {
      for (let max = min; max < OFFICE_FREQUENCY_LEVELS.length; max += 1) {
        expect(desiredOfficeFrequencySchema.safeParse(range(min, max)).success).toBe(true);
      }
    }
  });

  it("rejects an inverted range (min more office-leaning than max)", () => {
    fc.assert(
      fc.property(
        fc
          .tuple(fc.nat({ max: 5 }), fc.nat({ max: 5 }))
          .filter(([a, b]) => a !== b)
          .map(([a, b]) => (a > b ? range(a, b) : range(b, a))),
        (inverted) => {
          expect(desiredOfficeFrequencySchema.safeParse(inverted).success).toBe(false);
        },
      ),
    );
  });

  it("rejects unknown levels and unknown keys (strict)", () => {
    expect(
      desiredOfficeFrequencySchema.safeParse({ min: "remote", max: "office_daily" }).success,
    ).toBe(false);
    expect(
      desiredOfficeFrequencySchema.safeParse({
        min: "remote_only",
        max: "office_daily",
        note: "x",
      }).success,
    ).toBe(false);
    expect(desiredOfficeFrequencySchema.safeParse({ min: "remote_only" }).success).toBe(false);
  });
});

describe("officeFrequencyMatchesRemote work style table 3", () => {
  // All six singleton ranges × three values + absent = the 24-case table, spelled out so drift from the
  // spec table is visible in the diff, not just the failure.
  const SINGLE_POINT_TABLE: ReadonlyArray<{
    point: number;
    full: OfficeFrequencyMatch;
    hybrid: OfficeFrequencyMatch;
    none: OfficeFrequencyMatch;
    undisclosed: OfficeFrequencyMatch;
  }> = [
    { point: 0, full: "match", hybrid: "no_match", none: "no_match", undisclosed: "match" },
    { point: 1, full: "match", hybrid: "match", none: "no_match", undisclosed: "match" },
    { point: 2, full: "no_match", hybrid: "match", none: "no_match", undisclosed: "match" },
    { point: 3, full: "no_match", hybrid: "match", none: "no_match", undisclosed: "match" },
    { point: 4, full: "no_match", hybrid: "match", none: "confirm_point", undisclosed: "match" },
    { point: 5, full: "no_match", hybrid: "no_match", none: "match", undisclosed: "match" },
  ];

  it.each(SINGLE_POINT_TABLE)(
    "single-point range at level $point matches the table",
    ({ point, full, hybrid, none, undisclosed }) => {
      const single = range(point, point);
      expect(officeFrequencyMatchesRemote(single, "full")).toBe(full);
      expect(officeFrequencyMatchesRemote(single, "hybrid")).toBe(hybrid);
      expect(officeFrequencyMatchesRemote(single, "none")).toBe(none);
      expect(officeFrequencyMatchesRemote(single, undefined)).toBe(undisclosed);
    },
  );

  it("range {③..④} matches hybrid only (issue acceptance case)", () => {
    const midRange = range(2, 3);
    expect(officeFrequencyMatchesRemote(midRange, "hybrid")).toBe("match");
    expect(officeFrequencyMatchesRemote(midRange, "full")).toBe("no_match");
    expect(officeFrequencyMatchesRemote(midRange, "none")).toBe("no_match");
  });

  it("range {①..⑥} matches all three modes (issue acceptance case)", () => {
    const whole = range(0, 5);
    expect(officeFrequencyMatchesRemote(whole, "full")).toBe("match");
    expect(officeFrequencyMatchesRemote(whole, "hybrid")).toBe("match");
    expect(officeFrequencyMatchesRemote(whole, "none")).toBe("match");
  });

  it("range {⑤..⑤} × none is the confirm_point cell (issue acceptance case)", () => {
    expect(officeFrequencyMatchesRemote(range(4, 4), "none")).toBe("confirm_point");
    expect(officeFrequencyMatchesRemote(range(0, 4), "none")).toBe("confirm_point");
  });

  it("a missing range accepts every mode and absent data", () => {
    for (const remote of ["full", "hybrid", "none", undefined] as const) {
      expect(officeFrequencyMatchesRemote(undefined, remote)).toBe("match");
    }
  });

  it("an absent posting remote value is always in scope as non-disclosure", () => {
    for (let min = 0; min < 6; min += 1) {
      for (let max = min; max < 6; max += 1) {
        expect(officeFrequencyMatchesRemote(range(min, max), undefined)).toBe("match");
      }
    }
  });
});

function orderedRange(a: number, b: number) {
  return a <= b ? range(a, b) : range(b, a);
}

const rangeArb: fc.Arbitrary<DesiredOfficeFrequency> = fc
  .tuple(fc.nat({ max: 5 }), fc.nat({ max: 5 }))
  .map(([a, b]) => orderedRange(a, b));

const maybeRangeArb: fc.Arbitrary<DesiredOfficeFrequency | undefined> = fc.option(rangeArb, {
  nil: undefined,
});

const remoteArb: fc.Arbitrary<RemoteWork | undefined> = fc.constantFrom(
  "none",
  "hybrid",
  "full",
  undefined,
);

describe("officeFrequencyMatchesRemote properties (fast-check)", () => {
  it("returns confirm_point only for a step-five ceiling with none", () => {
    fc.assert(
      fc.property(maybeRangeArb, remoteArb, (value, remote) => {
        const verdict = officeFrequencyMatchesRemote(value, remote);
        const isDailyRemoteOkStop =
          value !== undefined && remote === "none" && officeFrequencyIndex(value.max) === 4;
        expect(verdict === "confirm_point").toBe(isDailyRemoteOkStop);
      }),
    );
  });

  it('officeFrequencyRemoteModes agrees with the "match" verdict per mode, always', () => {
    fc.assert(
      fc.property(maybeRangeArb, (value) => {
        const modes = officeFrequencyRemoteModes(value);
        for (const mode of ["none", "hybrid", "full"] as const) {
          expect(modes[mode]).toBe(officeFrequencyMatchesRemote(value, mode) === "match");
        }
      }),
    );
  });
});

describe("REMOTE_MODE_LEVEL_RANGES — the one interval table behind the acceptance table's match cells", () => {
  it("is the locked three intervals, spelled out", () => {
    expect(REMOTE_MODE_LEVEL_RANGES).toEqual({ full: [0, 1], hybrid: [1, 4], none: [5, 5] });
  });

  it('agrees with officeFrequencyMatchesRemote: "match" ⇔ the range intersects the mode\'s interval, for every range × mode', () => {
    for (let min = 0; min < 6; min += 1) {
      for (let max = min; max < 6; max += 1) {
        for (const mode of ["full", "hybrid", "none"] as const) {
          const [lo, hi] = REMOTE_MODE_LEVEL_RANGES[mode];
          const intersects = min <= hi && max >= lo;
          expect(
            officeFrequencyMatchesRemote(range(min, max), mode) === "match",
            `${min}..${max} × ${mode}`,
          ).toBe(intersects);
        }
      }
    }
  });
});

describe("officeFrequencyWithinRemote — containment of the wish, not acceptance of the mode", () => {
  // Every singleton range × the three modes: a point is within exactly the modes whose interval
  // holds it — so level 5 (⑤, daily with remote ok) is within `hybrid` only, never `none`.
  const SINGLE_POINT_TABLE: ReadonlyArray<{
    point: number;
    full: boolean;
    hybrid: boolean;
    none: boolean;
  }> = [
    { point: 0, full: true, hybrid: false, none: false },
    { point: 1, full: true, hybrid: true, none: false },
    { point: 2, full: false, hybrid: true, none: false },
    { point: 3, full: false, hybrid: true, none: false },
    { point: 4, full: false, hybrid: true, none: false },
    { point: 5, full: false, hybrid: false, none: true },
  ];

  it.each(SINGLE_POINT_TABLE)(
    "single-point range at level $point is within the modes whose interval holds it",
    ({ point, full, hybrid, none }) => {
      const single = range(point, point);
      expect(officeFrequencyWithinRemote(single, ["full"])).toBe(full);
      expect(officeFrequencyWithinRemote(single, ["hybrid"])).toBe(hybrid);
      expect(officeFrequencyWithinRemote(single, ["none"])).toBe(none);
    },
  );

  // Multi-level ranges and mixed mode lists — the cells the ruling turns on: a range that spills
  // past a mode is NOT within it even where acceptance says "match", abutting intervals combine, a
  // gap between the listed modes breaks containment, and the acceptance table's confirm_point cell
  // Stopping at step five with none yields false.
  it.each<[label: string, min: number, max: number, modes: RemoteWork[], expected: boolean]>([
    ["{①..②} within full", 0, 1, ["full"], true],
    ["{①..③} spills past full (acceptance: match)", 0, 2, ["full"], false],
    ["{①..⑥} spills past full (acceptance: match)", 0, 5, ["full"], false],
    ["{①..⑥} within full ∪ hybrid ∪ none", 0, 5, ["full", "hybrid", "none"], true],
    ["{②..⑤} within hybrid", 1, 4, ["hybrid"], true],
    ["{①..⑤} spills below hybrid (acceptance: match)", 0, 4, ["hybrid"], false],
    ["{①..⑤} within full ∪ hybrid", 0, 4, ["full", "hybrid"], true],
    ["{②..⑥} within hybrid ∪ none (abutting intervals)", 1, 5, ["hybrid", "none"], true],
    ["{⑤..⑥} spills below none", 4, 5, ["none"], false],
    ["{⑥..⑥} within none", 5, 5, ["none"], true],
    ["{①..⑤} × none is false, not confirm_point", 0, 4, ["none"], false],
    ["{③..④} × full ∪ none falls in the gap", 2, 3, ["full", "none"], false],
    ["{①..①} × no modes contains nothing", 0, 0, [], false],
  ])("%s", (_label, min, max, modes, expected) => {
    expect(officeFrequencyWithinRemote(range(min, max), modes)).toBe(expected);
  });

  it("PROPERTY: within ⇔ every level of the range lies in some listed mode's interval; all three modes contain every range", () => {
    fc.assert(
      fc.property(
        rangeArb,
        fc.uniqueArray(fc.constantFrom("full", "hybrid", "none") as fc.Arbitrary<RemoteWork>, {
          maxLength: 3,
        }),
        (value, modes) => {
          const lo = officeFrequencyIndex(value.min);
          const hi = officeFrequencyIndex(value.max);
          let expected = true;
          for (let levelIndex = lo; levelIndex <= hi; levelIndex += 1) {
            if (
              !modes.some((mode) => {
                const [a, b] = REMOTE_MODE_LEVEL_RANGES[mode];
                return levelIndex >= a && levelIndex <= b;
              })
            ) {
              expected = false;
            }
          }
          expect(officeFrequencyWithinRemote(value, modes)).toBe(expected);
          expect(officeFrequencyWithinRemote(value, ["full", "hybrid", "none"])).toBe(true);
        },
      ),
    );
  });
});

describe("officeFrequencyRangeToRemote — the write-mirror table for every contiguous cell", () => {
  // The canonical mapping is max ≦ ② → full / min ≧ ⑤ → none / else hybrid.
  // It is spelled out per cell so an edit fails a named expectation instead
  // of comparing against a re-derivation of the same rule.
  const cells: Array<[min: number, max: number, expected: RemoteWork]> = [
    [0, 0, "full"],
    [0, 1, "full"],
    [1, 1, "full"],
    [0, 2, "hybrid"],
    [0, 3, "hybrid"],
    [0, 4, "hybrid"],
    [0, 5, "hybrid"],
    [1, 2, "hybrid"],
    [1, 3, "hybrid"],
    [1, 4, "hybrid"],
    [1, 5, "hybrid"],
    [2, 2, "hybrid"],
    [2, 3, "hybrid"],
    [2, 4, "hybrid"],
    [2, 5, "hybrid"],
    [3, 3, "hybrid"],
    [3, 4, "hybrid"],
    [3, 5, "hybrid"],
    [4, 4, "none"],
    [4, 5, "none"],
    [5, 5, "none"],
  ];

  it.each(cells)("range ①+%i to ①+%i mirrors to %s", (min, max, expected) => {
    expect(officeFrequencyRangeToRemote(range(min, max))).toBe(expected);
  });

  it("a mirrored posting matches its own range except at the step-five confirmation boundary", () => {
    fc.assert(
      fc.property(
        fc.tuple(fc.nat({ max: 5 }), fc.nat({ max: 5 })).map(([a, b]) => orderedRange(a, b)),
        (value) => {
          const verdict = officeFrequencyMatchesRemote(value, officeFrequencyRangeToRemote(value));
          // `min` at or above the fifth level mirrors to "none"; a range STOPPING at the fifth level is the
          // locked `confirm_point` cell (exceptional remote-work availability requires clarification) — every
          // other mirrored pair is a hard
          // match.
          const expected =
            officeFrequencyIndex(value.min) >= 4 && officeFrequencyIndex(value.max) === 4
              ? "confirm_point"
              : "match";
          expect(verdict).toBe(expected);
        },
      ),
    );
  });
});
