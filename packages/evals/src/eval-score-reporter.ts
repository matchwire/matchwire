import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { promptfooLaneRates } from "./promptfoo-lane-rates";

/**
 * Writes aggregate nightly-eval scores to Langfuse. The
 * quality monitors (Promptfoo pass rate) alert on these
 * scores, so degradation of the eval floors becomes an operational signal.
 * Everything here is non-fatal by design — the eval job must never fail
 * because the alerting plane is down; the pass-rate monitor reads a sustained
 * write gap as 0 and alerts instead.
 */

/** Scores land in this Langfuse environment so prod-traffic monitors can exclude them. */
export const EVAL_SCORE_ENVIRONMENT = "ci";

const promptfooResultsSchema = z.object({
  results: z.object({
    stats: z.object({
      successes: z.number(),
      failures: z.number(),
      // Errored cases (provider outage, judge failure) count against the pass
      // rate — promptfoo's own definition — or a 9-error night would report 1.0.
      errors: z.number().optional().default(0),
    }),
  }),
});

export interface EvalScore {
  name: string;
  value: number;
}

/**
 * Maps a Promptfoo `--output` JSON (ADR-0019 gate) to pass-rate scores.
 * Throws when the aggregate stats do not match their contract.
 * Also emits `promptfoo.pass_rate.<lane>` per lane found
 * in the per-test results (same errors-count-against rule) for diagnosis;
 * the aggregate `promptfoo.pass_rate` is unchanged, and a results file
 * without parseable per-test rows still yields the aggregate alone.
 */
export function promptfooScores(resultsJson: unknown): EvalScore[] {
  const { successes, failures, errors } = promptfooResultsSchema.parse(resultsJson).results.stats;
  const total = successes + failures + errors;
  if (total === 0) return [];
  const scores: EvalScore[] = [{ name: "promptfoo.pass_rate", value: successes / total }];
  try {
    const { lanes } = promptfooLaneRates(resultsJson);
    for (const [lane, rate] of Object.entries(lanes)) {
      scores.push({ name: `promptfoo.pass_rate.${lane}`, value: rate.passRate });
    }
  } catch {
    // Per-lane rows missing or reshaped: the additive diagnosis scores are
    // skipped, never at the cost of the aggregate score.
  }
  return scores;
}

interface IngestionEvent {
  id: string;
  timestamp: string;
  type: "score-create";
  body: Record<string, unknown>;
}

/**
 * One batch = the run's scores, all in the `ci` environment (kept out of
 * the prod-traffic cost/latency monitors). Only `score-create` events go out:
 * the Langfuse ingestion endpoint keeps accepting scores while every other
 * event type moved to OTLP, and a mixed batch would come back as a partial
 * failure. The run leaves no trace of its own; `traceId` is the run's key
 * (every score of one run shares it, the score API filters by it), and the
 * Actions run URL rides on each score as `comment` (shown in the UI) and
 * `metadata.runUrl` (read by the API).
 */
export function buildIngestionBatch(
  scores: readonly EvalScore[],
  options: { traceId: string; timestamp: string; runUrl?: string },
): { batch: IngestionEvent[] } {
  const { traceId, timestamp, runUrl } = options;
  const runRef = runUrl ? { comment: runUrl, metadata: { runUrl } } : {};
  const batch: IngestionEvent[] = scores.map((score) => ({
    id: randomUUID(),
    timestamp,
    type: "score-create",
    body: {
      id: randomUUID(),
      traceId,
      name: score.name,
      value: score.value,
      dataType: "NUMERIC",
      environment: EVAL_SCORE_ENVIRONMENT,
      ...runRef,
    },
  }));
  return { batch };
}

export type ReportOutcome =
  | { status: "skipped"; reason: "no-credentials" | "no-scores" }
  | { status: "sent"; traceId: string; scores: EvalScore[] }
  | { status: "failed"; message: string };

export interface ReportEvalScoresOptions {
  promptfooResultsPath: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  warn?: (message: string) => void;
}

/**
 * Sends the aggregate scores to Langfuse. Soft-gated on `LANGFUSE_PUBLIC_KEY`
 * + `LANGFUSE_SECRET_KEY` (ADR-0007 posture) and never throws: every failure
 * path resolves to an outcome the caller logs before exiting 0.
 */
export async function reportEvalScores(options: ReportEvalScoresOptions): Promise<ReportOutcome> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const warn = options.warn ?? ((message) => console.warn(message));

  const publicKey = env.LANGFUSE_PUBLIC_KEY;
  const secretKey = env.LANGFUSE_SECRET_KEY;
  const hasNoCredentials = !publicKey || !secretKey;
  if (hasNoCredentials) return { status: "skipped", reason: "no-credentials" };

  let scores: EvalScore[];
  try {
    scores = promptfooScores(JSON.parse(readFileSync(options.promptfooResultsPath, "utf8")));
  } catch (error) {
    warn(`Skipping Promptfoo results (${options.promptfooResultsPath}): ${error}`);
    return { status: "skipped", reason: "no-scores" };
  }
  if (scores.length === 0) return { status: "skipped", reason: "no-scores" };

  // `||`, not `??`: an unset repo secret reaches the step as "" via env.
  const baseUrl = (env.LANGFUSE_BASE_URL || "https://cloud.langfuse.com").replace(/\/+$/, "");
  const traceId = randomUUID();
  const runUrl =
    env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : undefined;
  const payload = buildIngestionBatch(scores, {
    traceId,
    timestamp: new Date().toISOString(),
    runUrl,
  });

  try {
    const response = await fetchImpl(`${baseUrl}/api/public/ingestion`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    // The ingestion endpoint replies 207 with per-event errors on partial failure.
    const partialErrors = response.ok ? await partialErrorMessage(response) : undefined;
    if (!response.ok || partialErrors) {
      const message = partialErrors ?? `Langfuse ingestion returned HTTP ${response.status}`;
      warn(`Score write-back failed: ${message}`);
      return { status: "failed", message };
    }
  } catch (error) {
    const message = `Langfuse ingestion request failed (${thrownTypeName(error)})`;
    warn(`Score write-back failed: ${message}`);
    return { status: "failed", message };
  }
  return { status: "sent", traceId, scores };
}

/** A thrown value's type, when it is a plain identifier; a thrown fetch error's text can carry the request URL (ADR-0019). */
function thrownTypeName(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  return /^[A-Za-z]{1,40}$/.test(name) ? name : "unknown";
}

/**
 * Inspect a 2xx (typically 207) ingestion body for partial failures.
 * Fail closed: an unparseable body is treated as failed, never as
 * "sent" — because the write-back cannot prove the scores landed.
 */
async function partialErrorMessage(response: Response): Promise<string | undefined> {
  let body: { errors?: unknown[] };
  try {
    body = z.object({ errors: z.array(z.unknown()).optional() }).parse(await response.json());
  } catch {
    return "unparseable Langfuse ingestion response body";
  }
  return (body.errors?.length ?? 0) > 0 ? "partial ingestion failure (see Langfuse)" : undefined;
}
