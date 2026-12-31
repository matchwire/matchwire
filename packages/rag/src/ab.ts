import { aggregateMetrics, type IrMetrics } from "./eval";

export interface AbComparison {
  baselineNdcg: number;
  candidateNdcg: number;
  /** candidateNdcg - baselineNdcg. */
  absoluteGain: number;
  /** Relative gain over the baseline; Infinity if the baseline scored 0. */
  relativeGain: number;
  /** Minimum relative gain required to adopt. */
  threshold: number;
  /** Whether the candidate clears the threshold. */
  passes: boolean;
}

/**
 * Compare a candidate retrieval strategy (e.g. hybrid) against a baseline
 * (vector-only) on per-case IR metrics, gating adoption on a minimum *relative*
 * NDCG gain. matchwire adopts hybrid only when it clears +5% (ADR-0021), so the
 * heavier path has to earn its place on the golden dataset.
 */
export function compareNdcg(
  baseline: IrMetrics[],
  candidate: IrMetrics[],
  threshold = 0.05,
): AbComparison {
  const baselineNdcg = aggregateMetrics(baseline).ndcg;
  const candidateNdcg = aggregateMetrics(candidate).ndcg;
  const absoluteGain = candidateNdcg - baselineNdcg;
  const relativeGain =
    baselineNdcg > 0 ? absoluteGain / baselineNdcg : candidateNdcg > 0 ? Infinity : 0;

  return {
    baselineNdcg,
    candidateNdcg,
    absoluteGain,
    relativeGain,
    threshold,
    passes: relativeGain >= threshold,
  };
}
