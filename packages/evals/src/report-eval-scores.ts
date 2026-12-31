/**
 * Entry point for `pnpm --filter @matchwire/evals eval:report`: sends
 * the aggregate nightly-eval scores to Langfuse so the quality monitors can
 * alert on degradation. Always exits 0 — the alerting plane must never fail
 * the eval job (the pass-rate monitor reads a sustained write gap as 0 and
 * alerts instead). Skips cleanly without `LANGFUSE_PUBLIC_KEY`/`LANGFUSE_SECRET_KEY`
 * (ADR-0007/0019 soft-gate posture).
 */
import { fileURLToPath } from "node:url";
import { reportEvalScores } from "./eval-score-reporter";

const outcome = await reportEvalScores({
  promptfooResultsPath: fileURLToPath(new URL("../promptfoo-results.json", import.meta.url)),
}).catch((error) => ({ status: "failed" as const, message: String(error) }));

switch (outcome.status) {
  case "skipped":
    console.log(
      outcome.reason === "no-credentials"
        ? "No LANGFUSE_PUBLIC_KEY/LANGFUSE_SECRET_KEY — skipping the score write-back (soft gate)."
        : "No eval scores collected — nothing to write back.",
    );
    break;
  case "sent":
    console.log(
      `Wrote ${outcome.scores.length} eval score(s) to Langfuse ` +
        `(trace ${outcome.traceId}): ${outcome.scores.map((s) => s.name).join(", ")}`,
    );
    break;
  case "failed":
    // Score reporting is warn-only so alerting failures never fail the eval job.
    console.warn(`Score write-back did not complete: ${outcome.message}`);
    break;
}

process.exitCode = 0;
