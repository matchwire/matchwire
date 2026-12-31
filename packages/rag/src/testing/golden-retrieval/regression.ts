import { z } from "zod";
import { compareNdcg } from "../../ab";
import { aggregateMetrics, type IrMetrics } from "../../eval";

/**
 * A pure judgment over two
 * per-case metric ledgers — no DB, no clock, no I/O — so the gate itself is
 * unit-testable, including the proof that it can actually fail.
 *
 * Two gates, keyed on the ranker version:
 *
 * - SAME ranker version → regression gate: aggregate NDCG must not drop more
 *   than {@link NDCG_REGRESSION_TOLERANCE} (absolute) below the committed
 *   baseline, and aggregate hit rate not more than
 *   {@link HIT_RATE_REGRESSION_TOLERANCE}. Improvements always pass —
 *   re-anchoring the baseline upward is an optional, encouraged ratchet.
 * - DIFFERENT ranker version → adoption gate: ADR-0021's +5% relative NDCG
 *   bar via {@link compareNdcg} — a new ranker earns its place on the golden
 *   dataset or the PR re-anchors the baseline with an explicit justification
 *   (the baseline diff itself is the reviewed ledger).
 */

/** Max tolerated absolute aggregate-NDCG drop under the SAME ranker version. */
export const NDCG_REGRESSION_TOLERANCE = 0.02;
/** Max tolerated absolute aggregate hit-rate drop under the SAME ranker version. */
const HIT_RATE_REGRESSION_TOLERANCE = 0.02;
/** Min relative NDCG gain a NEW ranker version must show (ADR-0021). */
export const ADOPTION_NDCG_THRESHOLD = 0.05;

export const irMetricsSchema = z.strictObject({
  hitRate: z.number(),
  precision: z.number(),
  recall: z.number(),
  reciprocalRank: z.number(),
  ndcg: z.number(),
});

/** One mode's committed ledger entry / one fresh evaluation of the same cases. */
export const goldenModeResultSchema = z.strictObject({
  /** `MATCH_RANKER_VERSION` or `MATCH_RANKER_VERSION_DENSE` (ADR-0103). */
  rankerVersion: z.string().min(1),
  /** Per-case metrics, in golden-case order, keyed for ledger readability. */
  perCase: z.array(z.strictObject({ caseId: z.string().min(1) }).extend(irMetricsSchema.shape)),
});
export type GoldenModeResult = z.infer<typeof goldenModeResultSchema>;

/**
 * The committed baseline file: one ledger per match capability mode, plus
 * ONE ledger for the person-as-query similarity lane — that lane
 * is dense-only by construction, so both capability describes assess
 * against the same `similar` ledger (their agreement is the cross-mode
 * identity proof).
 */
export const goldenBaselineSchema = z.strictObject({
  hybrid: goldenModeResultSchema,
  denseOnly: goldenModeResultSchema,
  similar: goldenModeResultSchema,
});
export type GoldenBaseline = z.infer<typeof goldenBaselineSchema>;

export interface GoldenAssessment {
  ok: boolean;
  /** Which gate applied: `regression` (same ranker) or `adoption` (new ranker). */
  gate: "regression" | "adoption";
  /** Human-readable failure reasons; empty when `ok`. */
  reasons: string[];
  baselineAggregate: IrMetrics;
  currentAggregate: IrMetrics;
}

function metricsOf(result: GoldenModeResult): IrMetrics[] {
  return result.perCase.map(({ caseId: _caseId, ...metrics }) => metrics);
}

/**
 * Judge a fresh evaluation against the committed baseline. Pure — see the
 * module doc for the two gates.
 */
export function assessGoldenRegression(
  baseline: GoldenModeResult,
  current: GoldenModeResult,
): GoldenAssessment {
  const baselineAggregate = aggregateMetrics(metricsOf(baseline));
  const currentAggregate = aggregateMetrics(metricsOf(current));
  const reasons: string[] = [];

  if (baseline.rankerVersion !== current.rankerVersion) {
    const comparison = compareNdcg(
      metricsOf(baseline),
      metricsOf(current),
      ADOPTION_NDCG_THRESHOLD,
    );
    if (!comparison.passes) {
      reasons.push(
        `adoption gate (ADR-0021): ranker changed ${baseline.rankerVersion} → ` +
          `${current.rankerVersion} but NDCG ${baselineAggregate.ndcg.toFixed(4)} → ` +
          `${currentAggregate.ndcg.toFixed(4)} (relative gain ` +
          `${(comparison.relativeGain * 100).toFixed(1)}%) is below the required ` +
          `+${ADOPTION_NDCG_THRESHOLD * 100}% — prove the gain or re-anchor the ` +
          `baseline with an explicit justification`,
      );
    }
    return {
      ok: reasons.length === 0,
      gate: "adoption",
      reasons,
      baselineAggregate,
      currentAggregate,
    };
  }

  if (currentAggregate.ndcg < baselineAggregate.ndcg - NDCG_REGRESSION_TOLERANCE) {
    reasons.push(
      `regression gate: aggregate NDCG dropped ${baselineAggregate.ndcg.toFixed(4)} → ` +
        `${currentAggregate.ndcg.toFixed(4)} (tolerance ${NDCG_REGRESSION_TOLERANCE})`,
    );
  }
  if (currentAggregate.hitRate < baselineAggregate.hitRate - HIT_RATE_REGRESSION_TOLERANCE) {
    reasons.push(
      `regression gate: aggregate hit rate dropped ${baselineAggregate.hitRate.toFixed(4)} → ` +
        `${currentAggregate.hitRate.toFixed(4)} (tolerance ${HIT_RATE_REGRESSION_TOLERANCE})`,
    );
  }
  return {
    ok: reasons.length === 0,
    gate: "regression",
    reasons,
    baselineAggregate,
    currentAggregate,
  };
}
