import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestDb } from "@matchwire/db/testing";
import { it } from "vitest";
import { resetBm25CapabilityCache } from "../../bm25-capability";
import { MATCH_RANKER_VERSION, MATCH_RANKER_VERSION_DENSE } from "../../match";
import { roundResult } from "./live-results";
import { type GoldenBaseline, goldenBaselineSchema } from "./regression";
import {
  createDenseOnlyTestDb,
  evaluateGoldenCases,
  evaluateSimilarGoldenCases,
  seedGoldenCorpus,
} from "./run";

/**
 * Regenerate the committed golden-retrieval baseline ledger:
 * `pnpm --filter @matchwire/rag golden:update` (needs the local database up —
 * `just up` — and `@matchwire/db` built). Runs BOTH capability modes through
 * exactly the code path the integration gate runs (`run.ts`) and rewrites
 * `baseline.json` — the gate suite itself never writes files. The resulting
 * diff is the reviewed ledger: re-anchoring after an intentional ranking
 * change is a deliberate, visible act.
 *
 * Shaped as a vitest entry (see `vitest.golden-update.config.ts`), NOT a tsx
 * script: the `@matchwire/db/testing` harness ships as a tsup bundle whose
 * CJS interop (`graphile-worker`) only loads under vitest's module runner —
 * and running under the same runner as the gate guarantees the regenerated
 * numbers come from the identical execution environment.
 */

it("regenerates baseline.json from both capability modes", async () => {
  resetBm25CapabilityCache();
  const hybridDb = await createTestDb();
  const hybridSeeded = await seedGoldenCorpus(hybridDb);
  const hybrid = roundResult(
    await evaluateGoldenCases(hybridDb.db, hybridSeeded, MATCH_RANKER_VERSION),
  );
  // The similarity lane is dense-only by construction, so ONE ledger serves
  // both capability modes; the dense-only gate re-running it against this
  // same ledger is the cross-mode identity proof.
  const similar = roundResult(await evaluateSimilarGoldenCases(hybridDb.db, hybridSeeded));
  await hybridDb.drop();

  resetBm25CapabilityCache();
  const denseDb = await createDenseOnlyTestDb();
  const denseOnly = roundResult(
    await evaluateGoldenCases(
      denseDb.db,
      await seedGoldenCorpus(denseDb),
      MATCH_RANKER_VERSION_DENSE,
    ),
  );
  await denseDb.drop();

  const baseline: GoldenBaseline = goldenBaselineSchema.parse({ hybrid, denseOnly, similar });
  const target = join(dirname(fileURLToPath(import.meta.url)), "baseline.json");
  writeFileSync(target, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`wrote ${target}`);
  console.log(`  hybrid     (${hybrid.rankerVersion}): ${hybrid.perCase.length} cases`);
  console.log(`  dense-only (${denseOnly.rankerVersion}): ${denseOnly.perCase.length} cases`);
  console.log(`  similar    (${similar.rankerVersion}): ${similar.perCase.length} cases`);
});
