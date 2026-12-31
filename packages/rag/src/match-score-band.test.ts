import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as rag from "./index";
import { harmonicMean, RECIPROCAL_REVERSE_FLOOR } from "./match";
import {
  MATCH_SCORE_BAND_THRESHOLDS,
  MATCH_SCORE_BANDS,
  type MatchScoreBand,
  matchScoreBand,
} from "@matchwire/schema";

// The expected cut points are literals: imported ones would hide a change to the bands.

const rank = (band: MatchScoreBand): number => MATCH_SCORE_BANDS.indexOf(band);
const EPSILON = 1e-9;

describe("matchScoreBand", () => {
  it("pins the derived thresholds as literals (golden tertiles rounded to 0.05)", () => {
    expect(MATCH_SCORE_BAND_THRESHOLDS).toEqual({ mid: 0.6, high: 0.75 });
    expect(MATCH_SCORE_BANDS).toEqual(["low", "mid", "high"]);
  });

  it("takes the upper band on a cut point and the lower band just below it", () => {
    expect(matchScoreBand(0.6 - EPSILON)).toBe("low");
    expect(matchScoreBand(0.6)).toBe("mid");
    expect(matchScoreBand(0.75 - EPSILON)).toBe("mid");
    expect(matchScoreBand(0.75)).toBe("high");
  });

  it("covers both ends of the domain", () => {
    expect(matchScoreBand(0)).toBe("low");
    expect(matchScoreBand(1)).toBe("high");
  });

  it("keeps a pair without reverse evidence low — the floor invariant", () => {
    // harmonicMean(f, RECIPROCAL_REVERSE_FLOOR) < 2·floor = 0.02 for every f in
    // (0, 1]: one-sided pairs are low by construction wherever the constants move.
    expect(harmonicMean(1, RECIPROCAL_REVERSE_FLOOR)).toBeLessThan(2 * RECIPROCAL_REVERSE_FLOOR);
    expect(matchScoreBand(harmonicMean(1, RECIPROCAL_REVERSE_FLOOR))).toBe("low");
    expect(MATCH_SCORE_BAND_THRESHOLDS.mid).toBeGreaterThan(2 * RECIPROCAL_REVERSE_FLOOR);
  });

  it("refuses a score outside [0, 1] (NaN included) with a RangeError", () => {
    for (const score of [Number.NaN, -0.1, 1.1, Number.POSITIVE_INFINITY]) {
      expect(() => matchScoreBand(score)).toThrow(RangeError);
    }
  });

  it("is monotone in the score (property: more never ranks lower)", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (a, b) => {
          const [low, high] = a <= b ? [a, b] : [b, a];
          expect(rank(matchScoreBand(high))).toBeGreaterThanOrEqual(rank(matchScoreBand(low)));
        },
      ),
    );
  });

  it("is exported from the package entry", () => {
    expect(rag.matchScoreBand).toBe(matchScoreBand);
    expect(rag.MATCH_SCORE_BANDS).toBe(MATCH_SCORE_BANDS);
    expect(rag.MATCH_SCORE_BAND_THRESHOLDS).toBe(MATCH_SCORE_BAND_THRESHOLDS);
  });
});
