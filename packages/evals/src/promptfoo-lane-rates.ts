import { z } from "zod";

/**
 * Per-lane pass rates derived from a Promptfoo `--output` JSON. Each per-test
 * result carries `vars.task` naming a shipped-prompt lane, so the same
 * artifact that feeds the aggregate score also
 * yields per-lane rates. Error semantics match `promptfooScores`: an errored
 * case (provider outage, judge failure) is a non-success and counts against
 * its lane's rate — promptfoo's own definition.
 */

const perTestResultSchema = z.object({
  vars: z
    .object({ task: z.string().min(1).optional() })
    .optional()
    .default({}),
  // An errored row may omit `success`; a missing flag is a non-success.
  success: z.boolean().optional().default(false),
});

const resultsWithPerTestSchema = z.object({
  results: z.object({
    results: z.array(perTestResultSchema),
  }),
});

export interface LaneRate {
  successes: number;
  /** All cases the lane ran (failures and errors included). */
  caseCount: number;
  /** successes / caseCount. */
  passRate: number;
}

export interface LaneRates {
  /** Lane name (`vars.task`) → rate, keys sorted for stable output. */
  lanes: Record<string, LaneRate>;
}

/** Groups a Promptfoo results JSON by `vars.task`. Throws on shape mismatch. */
export function promptfooLaneRates(resultsJson: unknown): LaneRates {
  const rows = resultsWithPerTestSchema.parse(resultsJson).results.results;
  const tallies = new Map<string, { successes: number; caseCount: number }>();
  for (const row of rows) {
    const task = row.vars.task;
    // Skipping is safe: the floor reads the same results and fails on such a row (eval-floor.ts).
    if (task === undefined) continue;
    const tally = tallies.get(task) ?? { successes: 0, caseCount: 0 };
    tally.caseCount += 1;
    if (row.success) tally.successes += 1;
    tallies.set(task, tally);
  }
  const lanes: Record<string, LaneRate> = {};
  for (const lane of [...tallies.keys()].sort()) {
    const { successes, caseCount } = tallies.get(lane) as { successes: number; caseCount: number };
    lanes[lane] = { successes, caseCount, passRate: successes / caseCount };
  }
  return { lanes };
}
