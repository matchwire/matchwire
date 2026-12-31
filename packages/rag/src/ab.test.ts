import { describe, expect, it } from "vitest";
import { compareNdcg } from "./ab";
import type { IrMetrics } from "./eval";

/** An Ir-metrics row with a given NDCG (other fields are irrelevant here). */
function withNdcg(ndcg: number): IrMetrics {
  return { hitRate: 0, precision: 0, recall: 0, reciprocalRank: 0, ndcg };
}

describe("compareNdcg", () => {
  it("passes when the candidate clears the +5% gate", () => {
    const result = compareNdcg([withNdcg(0.5)], [withNdcg(0.6)]);
    expect(result.relativeGain).toBeCloseTo(0.2);
    expect(result.passes).toBe(true);
  });

  it("fails when the gain is below the threshold", () => {
    const result = compareNdcg([withNdcg(0.5)], [withNdcg(0.51)]);
    expect(result.relativeGain).toBeCloseTo(0.02);
    expect(result.passes).toBe(false);
  });

  it("treats any gain over a zero baseline as passing", () => {
    const result = compareNdcg([withNdcg(0)], [withNdcg(0.3)]);
    expect(result.relativeGain).toBe(Infinity);
    expect(result.passes).toBe(true);
  });

  it("fails when both strategies score zero", () => {
    const result = compareNdcg([withNdcg(0)], [withNdcg(0)]);
    expect(result.passes).toBe(false);
  });

  it("honors a custom threshold", () => {
    const metrics = [compareNdcg([withNdcg(0.5)], [withNdcg(0.55)], 0.2)] as const;
    expect(metrics[0].relativeGain).toBeCloseTo(0.1);
    expect(metrics[0].passes).toBe(false);
  });
});
