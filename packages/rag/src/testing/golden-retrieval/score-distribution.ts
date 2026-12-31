import { grantConsent } from "@matchwire/db";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { it } from "vitest";
import { resetBm25CapabilityCache } from "../../bm25-capability";
import {
  MATCH_RANKER_VERSION,
  MATCH_RANKER_VERSION_DENSE,
  matchJobsForPerson,
  matchPersonsForJob,
} from "../../match";
import {
  MATCH_SCORE_BAND_THRESHOLDS,
  MATCH_SCORE_BANDS,
  type MatchScoreBand,
  matchScoreBand,
} from "@matchwire/schema";
import {
  createDenseOnlyTestDb,
  GOLDEN_K,
  GOLDEN_VIEWER_TOKEN,
  goldenMatchCases,
  type SeededGoldenCorpus,
  seedGoldenCorpus,
} from "./run";

/**
 * Print the combined-score distribution over the golden corpus:
 * `pnpm --filter @matchwire/rag golden:scores` (needs the local database up —
 * `just up` — and `@matchwire/db` built, like `golden:update`). Every
 * match-direction golden case runs through the REAL engine at `GOLDEN_K`,
 * and every returned proposal contributes one `(case, itemRef, score,
 * windowed)` row. The output is the material the `MATCH_SCORE_BAND_THRESHOLDS`
 * constants were derived from (tertiles of the two-sided pairs, rounded to
 * 0.05) and the instrument to re-measure with when a ranker version bump
 * moves the distribution. Prints only — never writes a file, never moves
 * `baseline.json`.
 *
 * Shaped as a vitest entry for the same reason `update-baseline.ts` is: the
 * `@matchwire/db/testing` harness loads only under vitest's module runner.
 */

interface ScoreRow {
  caseId: string;
  itemRef: string;
  score: number;
  windowed: boolean;
}

/**
 * Linear-interpolation quantile (R type 7) over an ascending sample; `p` in
 * [0, 1]. Returns NaN for an empty sample so the table prints the gap
 * instead of a fabricated value.
 */
function quantile(sorted: ReadonlyArray<number>, p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const low = sorted[lower] as number;
  const high = sorted[upper] as number;
  return low + (high - low) * (position - lower);
}

/** Round to the nearest 0.05 (the derivation rule's grid), printed with 2 decimals. */
function roundToGrid(value: number): number {
  return Math.round(value * 20) / 20;
}

const QUANTILES = [0.1, 0.25, 1 / 3, 0.5, 2 / 3, 0.75, 0.9] as const;
const QUANTILE_LABELS = ["p10", "p25", "p33", "p50", "p67", "p75", "p90"] as const;

function fmt(value: number): string {
  return Number.isNaN(value) ? "   n/a" : value.toFixed(4);
}

function bandCounts(scores: ReadonlyArray<number>): Record<MatchScoreBand, number> {
  const counts = { low: 0, mid: 0, high: 0 } satisfies Record<MatchScoreBand, number>;
  for (const score of scores) counts[matchScoreBand(score)] += 1;
  return counts;
}

function summarize(label: string, rows: ReadonlyArray<ScoreRow>): string[] {
  const lines: string[] = [];
  const twoSided = rows
    .filter((row) => row.windowed)
    .map((row) => row.score)
    .sort((a, b) => a - b);
  const groups: Array<[string, ReadonlyArray<number>]> = [
    ["windowed=true ", twoSided],
    ["windowed=false", rows.filter((row) => !row.windowed).map((row) => row.score)],
    ["all           ", rows.map((row) => row.score)],
  ];
  lines.push(`## ${label}: ${rows.length} returned pairs over ${goldenMatchCases.length} cases`);
  lines.push(`group           n    ${QUANTILE_LABELS.map((q) => q.padStart(6)).join(" ")}`);
  for (const [name, scores] of groups) {
    const sorted = [...scores].sort((a, b) => a - b);
    lines.push(
      `${name}  ${String(sorted.length).padStart(4)}  ${QUANTILES.map((q) => fmt(quantile(sorted, q))).join(" ")}`,
    );
  }
  for (const [name, scores] of groups) {
    const counts = bandCounts(scores);
    lines.push(
      `bands(${name.trim()}) under {mid: ${MATCH_SCORE_BAND_THRESHOLDS.mid}, high: ${MATCH_SCORE_BAND_THRESHOLDS.high}}: ${MATCH_SCORE_BANDS.map((band) => `${band}=${counts[band]}`).join(" ")}`,
    );
  }
  const p33 = quantile(twoSided, 1 / 3);
  const p67 = quantile(twoSided, 2 / 3);
  lines.push(
    `rule(p33/p67 of windowed=true, rounded to 0.05): T_MID=${roundToGrid(p33).toFixed(2)} (p33=${fmt(p33)}) T_HIGH=${roundToGrid(p67).toFixed(2)} (p67=${fmt(p67)})`,
  );
  return lines;
}

function pairTable(rows: ReadonlyArray<ScoreRow>): string[] {
  const lines = ["case                        itemRef                        score   windowed"];
  for (const row of rows) {
    lines.push(
      `${row.caseId.padEnd(27)} ${row.itemRef.padEnd(30)} ${row.score.toFixed(4)}  ${row.windowed}`,
    );
  }
  return lines;
}

/** Invert the seeded id maps so the table prints corpus refs, not database ids. */
function refResolver(seeded: SeededGoldenCorpus): (itemRef: string) => string {
  const byId = new Map<string, string>();
  for (const [ref, id] of seeded.jobIdByRef) byId.set(id, ref);
  for (const [ref, token] of seeded.personTokenByRef) byId.set(token, ref);
  return (itemRef) => byId.get(itemRef) ?? itemRef;
}

async function collectScores(t: TestDb, seeded: SeededGoldenCorpus): Promise<ScoreRow[]> {
  const context = { organizationId: seeded.organizationId };
  const resolve = refResolver(seeded);
  const rows: ScoreRow[] = [];
  // The explanation holds `windowed`, and a company reads it only of a person
  // who gave it full consent (ADR-0200).
  for (const personId of seeded.personIdByRef.values()) {
    await grantConsent(t.db, {
      personId,
      actorPersonId: personId,
      granteeOrganizationId: seeded.organizationId,
      level: "full",
    });
  }
  for (const goldenCase of goldenMatchCases) {
    const proposals =
      goldenCase.direction === "person->jobs"
        ? // Context `null`: the only value this direction takes, as in `run.ts`.
          await matchJobsForPerson(t.db, null, {
            personId: seeded.personIdByRef.get(goldenCase.queryRef) as string,
            viewerToken: GOLDEN_VIEWER_TOKEN,
            limit: GOLDEN_K,
          })
        : await matchPersonsForJob(t.db, context, {
            jobId: seeded.jobIdByRef.get(goldenCase.queryRef) as string,
            viewerToken: GOLDEN_VIEWER_TOKEN,
            limit: GOLDEN_K,
          });
    for (const proposal of proposals) {
      const reciprocal = proposal.explanation?.reciprocal;
      if (proposal.itemRef === undefined || reciprocal === undefined) {
        throw new Error(`case ${goldenCase.id}: proposal without itemRef/reciprocal evidence`);
      }
      rows.push({
        caseId: goldenCase.id,
        itemRef: resolve(proposal.itemRef),
        score: proposal.score,
        windowed: reciprocal.windowed,
      });
    }
  }
  return rows;
}

it("prints the combined-score distribution over the golden corpus (hybrid, then dense-only)", async () => {
  resetBm25CapabilityCache();
  const hybridDb = await createTestDb();
  const hybridRows = await collectScores(hybridDb, await seedGoldenCorpus(hybridDb));
  await hybridDb.drop();

  resetBm25CapabilityCache();
  const denseDb = await createDenseOnlyTestDb();
  const denseRows = await collectScores(denseDb, await seedGoldenCorpus(denseDb));
  await denseDb.drop();

  const out = [
    `# golden:scores — K=${GOLDEN_K}`,
    ...pairTable(hybridRows),
    ...summarize(`hybrid (${MATCH_RANKER_VERSION})`, hybridRows),
    "",
    ...summarize(`dense-only (${MATCH_RANKER_VERSION_DENSE}) — reference`, denseRows),
  ];
  console.log(out.join("\n"));
});
