import { describe, expect, it } from "vitest";
import { aggregateMetrics, evaluateRanking } from "./eval";

describe("evaluateRanking", () => {
  it("scores a perfect ranking as 1", () => {
    const metrics = evaluateRanking(["a", "b", "c"], ["a", "b"], 10);
    expect(metrics.hitRate).toBe(1);
    expect(metrics.recall).toBe(1);
    expect(metrics.reciprocalRank).toBe(1);
    expect(metrics.ndcg).toBeCloseTo(1);
  });

  it("scores no hits as all zeros", () => {
    expect(evaluateRanking(["x", "y"], ["a"], 10)).toEqual({
      hitRate: 0,
      precision: 0,
      recall: 0,
      reciprocalRank: 0,
      ndcg: 0,
    });
  });

  it("uses the rank of the first hit for reciprocal rank", () => {
    expect(evaluateRanking(["x", "a"], ["a"], 10).reciprocalRank).toBe(0.5);
  });

  it("bounds recall by k", () => {
    // 'a' is at rank 3, outside the top-2 window.
    expect(evaluateRanking(["x", "x", "a"], ["a"], 2).recall).toBe(0);
  });
});

describe("aggregateMetrics", () => {
  it("averages per-case metrics", () => {
    const perfect = evaluateRanking(["a"], ["a"], 10);
    const miss = evaluateRanking(["x"], ["a"], 10);
    const avg = aggregateMetrics([perfect, miss]);
    expect(avg.hitRate).toBe(0.5);
    expect(avg.recall).toBe(0.5);
  });

  it("returns zeros for an empty set", () => {
    expect(aggregateMetrics([]).ndcg).toBe(0);
  });
});
