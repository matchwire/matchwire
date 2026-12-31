/**
 * Entry point for `pnpm --filter @matchwire/rag golden:live:report`: sends the
 * live golden retrieval aggregates to Langfuse so the quality
 * timeline outlives the workflow artifact `golden-live-results` (its
 * `retention-days` is in `.github/workflows/eval.yml`). Always exits 0 — the
 * alerting plane must never fail the eval job. Skips cleanly
 * without `LANGFUSE_PUBLIC_KEY`/`LANGFUSE_SECRET_KEY`.
 */
import { fileURLToPath } from "node:url";
import { reportLiveScores } from "./report-live-scores";

const outcome = await reportLiveScores({
  resultsPath: fileURLToPath(new URL("../../../golden-live-results.json", import.meta.url)),
}).catch((error) => ({ status: "failed" as const, message: String(error) }));

switch (outcome.status) {
  case "skipped":
    console.log(
      outcome.reason === "no-credentials"
        ? "No LANGFUSE_PUBLIC_KEY/LANGFUSE_SECRET_KEY — skipping the live score write-back (soft gate)."
        : "No live golden ledger to report — nothing to write back.",
    );
    break;
  case "sent":
    console.log(
      `Wrote ${outcome.scores.length} live golden score(s) to Langfuse (trace ${outcome.traceId}).`,
    );
    break;
  case "failed":
    // Non-fatal by design: warn-only, exit 0.
    console.warn(`Live score write-back did not complete: ${outcome.message}`);
    break;
}

process.exitCode = 0;
