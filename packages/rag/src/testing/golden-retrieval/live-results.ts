import { z } from "zod";
import { aggregateMetrics } from "../../eval";
import { type GoldenModeResult, goldenModeResultSchema, irMetricsSchema } from "./regression";

/**
 * The schema and pure assembly of
 * one run's `golden-live-results.json` entry, plus its step-summary
 * rendering. Kept separate from `live-run.ts` (the DB-touching runner) so
 * consumers that only read the ledger — the Langfuse reporter — never import
 * the `@matchwire/db/testing` harness, whose CJS interop only loads under
 * vitest's module runner.
 *
 * Deliberately INDEPENDENT of the deterministic ledger: this module never
 * reads or writes the committed PR-gate ledger and never judges its results
 * with the regression/adoption gates — the two measure different things
 * (synthetic = ranker-composition regression, live = absolute quality
 * including the embedding model). A source-level test pins this.
 */

/** One run's entry in the live ledger (`golden-live-results.json`). */
export const goldenLiveResultsSchema = z.strictObject({
  generatedAt: z.iso.datetime(),
  /** The EFFECTIVE embedding model id (env-resolved), from `embed.ts`. */
  embeddingModel: z.string().min(1),
  /** `GITHUB_SHA` when run in CI; absent locally. */
  commit: z.string().min(1).optional(),
  modes: z.strictObject({
    hybrid: goldenModeResultSchema,
    denseOnly: goldenModeResultSchema,
  }),
  aggregate: z.strictObject({
    hybrid: irMetricsSchema,
    denseOnly: irMetricsSchema,
  }),
});
export type GoldenLiveResults = z.infer<typeof goldenLiveResultsSchema>;

/** Ledger precision: enough to compare, small enough to diff-review. */
function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** One mode's result at ledger precision. `update-baseline.ts` rounds with it too. */
export function roundResult(result: GoldenModeResult): GoldenModeResult {
  return {
    rankerVersion: result.rankerVersion,
    perCase: result.perCase.map((entry) => ({
      caseId: entry.caseId,
      hitRate: round(entry.hitRate),
      precision: round(entry.precision),
      recall: round(entry.recall),
      reciprocalRank: round(entry.reciprocalRank),
      ndcg: round(entry.ndcg),
    })),
  };
}

/** Assemble + schema-parse one ledger entry from both modes' fresh results. */
export function buildGoldenLiveResults(input: {
  hybrid: GoldenModeResult;
  denseOnly: GoldenModeResult;
  embeddingModel: string;
  generatedAt: string;
  commit?: string | undefined;
}): GoldenLiveResults {
  const hybrid = roundResult(input.hybrid);
  const denseOnly = roundResult(input.denseOnly);
  // Aggregates rounded too — the whole ledger keeps one precision, no float noise.
  const aggregateOf = (result: GoldenModeResult) => {
    const aggregate = aggregateMetrics(
      result.perCase.map(({ caseId: _caseId, ...metrics }) => metrics),
    );
    return {
      hitRate: round(aggregate.hitRate),
      precision: round(aggregate.precision),
      recall: round(aggregate.recall),
      reciprocalRank: round(aggregate.reciprocalRank),
      ndcg: round(aggregate.ndcg),
    };
  };
  return goldenLiveResultsSchema.parse({
    generatedAt: input.generatedAt,
    embeddingModel: input.embeddingModel,
    ...(input.commit ? { commit: input.commit } : {}),
    modes: { hybrid, denseOnly },
    aggregate: {
      hybrid: aggregateOf(hybrid),
      denseOnly: aggregateOf(denseOnly),
    },
  } satisfies GoldenLiveResults);
}

/** Markdown table for `$GITHUB_STEP_SUMMARY` (stdout when unset). */
export function renderLiveSummary(results: GoldenLiveResults): string {
  const row = (mode: "hybrid" | "denseOnly") => {
    const aggregate = results.aggregate[mode];
    const format = (value: number) => value.toFixed(4);
    return (
      `| ${mode} | \`${results.modes[mode].rankerVersion}\` | ${format(aggregate.hitRate)} | ` +
      `${format(aggregate.precision)} | ${format(aggregate.recall)} | ` +
      `${format(aggregate.reciprocalRank)} | ${format(aggregate.ndcg)} |`
    );
  };
  return [
    "## Golden retrieval — live embedding lane",
    "",
    `- embedding model: \`${results.embeddingModel}\``,
    `- generated: ${results.generatedAt}${results.commit ? ` @ ${results.commit}` : ""}`,
    `- cases: ${results.modes.hybrid.perCase.length} per mode (record-only, no threshold)`,
    "",
    "| mode | ranker | hitRate | precision | recall | MRR | NDCG |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    row("hybrid"),
    row("denseOnly"),
  ].join("\n");
}
