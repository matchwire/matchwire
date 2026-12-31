import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { runGoldenLive } from "./live-run";

/**
 * Entry for `pnpm --filter @matchwire/rag golden:live`: the live
 * golden retrieval lane with the REAL embedding model. Needs `OPENAI_API_KEY`
 * (fail-loud in `runGoldenLive` — no fallback) and a database (`just up`
 * locally; the ParadeDB service container in CI).
 *
 * Shaped as a vitest entry for the same reason as `update-baseline.ts`: the
 * `@matchwire/db/testing` harness's CJS interop only loads under vitest's
 * module runner, and the live lane must run on the identical harness the
 * deterministic gate uses so the numbers differ ONLY by the embedder.
 */

it("scores the golden cases with the real embedding model (record-only)", async () => {
  // Package root, next to the committed configs — git-ignored, uploaded as a
  // workflow artifact and read by the Langfuse reporter.
  const outPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../..",
    "golden-live-results.json",
  );
  await runGoldenLive({ outPath });
});
