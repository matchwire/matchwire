import { describe, expect, it } from "vitest";
import { evaluateRanking } from "../../eval";
import {
  ADOPTION_NDCG_THRESHOLD,
  assessGoldenRegression,
  type GoldenModeResult,
  NDCG_REGRESSION_TOLERANCE,
} from "./regression";

// Exercise both passing and failing paths so this evaluation gate cannot silently become inert.

const HYBRID = "match:content-rrf:1";
const NEW_RANKER = "match:content-rrf:2";

/** A ledger whose metrics come from real `evaluateRanking` calls on given rankings. */
function ledgerFrom(
  rankerVersion: string,
  rankings: Array<[string[], string[]]>,
): GoldenModeResult {
  return {
    rankerVersion,
    perCase: rankings.map(([retrieved, relevant], index) => ({
      caseId: `case-${index}`,
      ...evaluateRanking(retrieved, relevant, 10),
    })),
  };
}

const RELEVANT = ["a"];
/** Baseline: the relevant doc leads every case. */
const baseline = ledgerFrom(HYBRID, [
  [["a", "b", "c"], RELEVANT],
  [["a", "c", "b"], RELEVANT],
  [["a", "b", "c"], RELEVANT],
]);

describe("assessGoldenRegression (regression gate — same ranker version)", () => {
  it("passes when the current run matches the baseline exactly", () => {
    const assessment = assessGoldenRegression(baseline, baseline);
    expect(assessment.gate).toBe("regression");
    expect(assessment.ok).toBe(true);
    expect(assessment.reasons).toEqual([]);
  });

  it("passes on improvement (the ratchet never fails upward)", () => {
    const worseBaseline = ledgerFrom(HYBRID, [
      [["b", "a", "c"], RELEVANT],
      [["a", "c", "b"], RELEVANT],
      [["a", "b", "c"], RELEVANT],
    ]);
    expect(assessGoldenRegression(worseBaseline, baseline).ok).toBe(true);
  });

  it("fails when a relevant doc goes missing from the results (degradation injection)", () => {
    const degraded = ledgerFrom(HYBRID, [
      [["b", "c"], RELEVANT], // relevant doc dropped entirely
      [["a", "c", "b"], RELEVANT],
      [["a", "b", "c"], RELEVANT],
    ]);
    const assessment = assessGoldenRegression(baseline, degraded);
    expect(assessment.ok).toBe(false);
    expect(assessment.reasons.join("\n")).toContain("NDCG");
    // The hit-rate arm fires too: one of three cases lost its only hit.
    expect(assessment.reasons.join("\n")).toContain("hit rate");
  });

  it("fails when relevant docs shift back beyond the NDCG tolerance", () => {
    const degraded = ledgerFrom(HYBRID, [
      [["b", "c", "a"], RELEVANT], // rank 1 → 3: still a hit, but a real NDCG drop
      [["a", "c", "b"], RELEVANT],
      [["a", "b", "c"], RELEVANT],
    ]);
    const assessment = assessGoldenRegression(baseline, degraded);
    expect(assessment.ok).toBe(false);
    expect(assessment.reasons).toHaveLength(1); // NDCG only — hit rate is unchanged
  });

  it("tolerates a drop within the tolerance band", () => {
    const baselineAggregateNdcg = 1;
    const slightlyWorse: GoldenModeResult = {
      rankerVersion: HYBRID,
      perCase: baseline.perCase.map((entry) => ({
        ...entry,
        ndcg: baselineAggregateNdcg - NDCG_REGRESSION_TOLERANCE / 2,
      })),
    };
    expect(assessGoldenRegression(baseline, slightlyWorse).ok).toBe(true);
  });
});

describe("assessGoldenRegression (adoption gate — ranker version changed, ADR-0021)", () => {
  it("fails a new ranker that does not clear the +5% relative NDCG gain", () => {
    const sameQuality = { ...baseline, rankerVersion: NEW_RANKER };
    const assessment = assessGoldenRegression(baseline, sameQuality);
    expect(assessment.gate).toBe("adoption");
    expect(assessment.ok).toBe(false);
    expect(assessment.reasons.join("\n")).toContain("+5%");
  });

  it("passes a new ranker that clears the +5% relative NDCG gain", () => {
    const weakBaseline = ledgerFrom(HYBRID, [
      [["b", "c", "a"], RELEVANT],
      [["b", "a", "c"], RELEVANT],
      [["c", "b", "a"], RELEVANT],
    ]);
    const strongCandidate = { ...baseline, rankerVersion: NEW_RANKER };
    const assessment = assessGoldenRegression(weakBaseline, strongCandidate);
    expect(assessment.gate).toBe("adoption");
    expect(assessment.ok).toBe(true);
    // Sanity: the fixture really clears the threshold, not just rounding.
    expect(assessment.currentAggregate.ndcg).toBeGreaterThan(
      assessment.baselineAggregate.ndcg * (1 + ADOPTION_NDCG_THRESHOLD),
    );
  });
});
