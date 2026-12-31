/**
 * The harmonic mean of two relative ranks has no calibrated probability. Show a band in
 * the UI and keep numeric scores in the API.
 */

export const MATCH_SCORE_BANDS = ["low", "mid", "high"] as const;
export type MatchScoreBand = (typeof MATCH_SCORE_BANDS)[number];

/**
 * Band cut points over the combined score, derived from the golden
 * corpus's returned-pair distribution (`pnpm --filter @matchwire/rag
 * golden:scores`): the tertiles (p33 / p67) of the pairs with two-sided
 * evidence (`windowed: true`), rounded to the 0.05 grid. The band carries
 * ORDER information inside a shown top-K, so the cut is where the shown set
 * splits in three — not an absolute goodness scale. A pair without reverse
 * evidence scores `harmonicMean(f, RECIPROCAL_REVERSE_FLOOR) < 0.02` and is
 * `low` by construction (pinned by test). Re-measure when the ranker version
 * moves.
 *
 * golden:scores (hybrid, K=10, 26 cases), measured 2026-08-23 on 410093642:
 *
 * ```
 * ## hybrid (match:reciprocal-rrf:2): 260 returned pairs over 26 cases
 * group           n       p10    p25    p33    p50    p67    p75    p90
 * windowed=true    260  0.5023 0.5500 0.5818 0.6480 0.7668 0.7940 0.9856
 * windowed=false     0     n/a    n/a    n/a    n/a    n/a    n/a    n/a
 * bands(windowed=true) under {mid: 0.6, high: 0.75}: low=101 mid=59 high=100
 * rule(p33/p67 of windowed=true, rounded to 0.05): T_MID=0.60 (p33=0.5818) T_HIGH=0.75 (p67=0.7668)
 *
 * ## dense-only (match:reciprocal-rrf-dense:2) — reference
 * windowed=true    260  0.8848 0.8984 0.9043 0.9187 0.9313 0.9383 0.9854
 * bands(windowed=true) under {mid: 0.6, high: 0.75}: low=0 mid=0 high=260
 * rule: T_MID=0.90 (p33=0.9043) T_HIGH=0.95 (p67=0.9313) — not adopted (hybrid is the served mode)
 *
 * A second run read p33=0.5793 / p67=0.7731 (chunk-id tie order moves the
 * raw quantiles by <0.01); the 0.05 grid absorbs it and both runs derive
 * the same constants.
 * ```
 */
export const MATCH_SCORE_BAND_THRESHOLDS = { mid: 0.6, high: 0.75 } as const;

function isOutsideScoreDomain(score: number) {
  return !(score >= 0 && score <= 1);
}

/**
 * `[0, 1]` → band. On a cut point the score takes the UPPER band
 * (`score < mid` → low, `score < high` → mid, else high — the market
 * comparison's tie rule), monotone in the score. Outside the domain
 * (NaN, negative, above 1 — never a value the engine produces) is a caller
 * bug, refused with a `RangeError` rather than mapped to a band.
 */
export function matchScoreBand(score: number): MatchScoreBand {
  if (isOutsideScoreDomain(score)) {
    throw new RangeError(`matchScoreBand expects a score in [0, 1], got ${score}`);
  }
  if (score < MATCH_SCORE_BAND_THRESHOLDS.mid) return "low";
  if (score < MATCH_SCORE_BAND_THRESHOLDS.high) return "mid";
  return "high";
}
