import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { type GoldenLiveResults, goldenLiveResultsSchema } from "./live-results";

/**
 * Langfuse write-back of the live golden retrieval aggregates,
 * kept consistent with the eval-score reporter in `@matchwire/evals`
 * (duplicated small rather than imported — ADR-0104 keeps `@matchwire/rag` ⇄
 * `@matchwire/evals` dependency-free in both directions; reads only the pure
 * ledger module `live-results.ts`, never the DB-touching runner): the workflow
 * artifact `golden-live-results` expires (its `retention-days` is in
 * `.github/workflows/eval.yml`), so the PERMANENT quality timeline lives as
 * `environment: "ci"` NUMERIC scores. Everything here is non-fatal by design —
 * the scoring job's success is owned by the runner, never by the alerting
 * plane; without credentials the reporter skips cleanly and exits 0.
 */

/** Scores land in this environment so production-traffic monitors can exclude them. */
export const LIVE_SCORE_ENVIRONMENT = "ci";

export interface LiveScore {
  name: string;
  value: number;
}

const METRIC_SCORE_NAMES = {
  hitRate: "hit_rate",
  precision: "precision",
  recall: "recall",
  reciprocalRank: "reciprocal_rank",
  ndcg: "ndcg",
} as const;

const MODE_SCORE_NAMES = { hybrid: "hybrid", denseOnly: "dense_only" } as const;

/** Maps one ledger entry to monitorable scores (`golden-live.<mode>.<metric>`). Throws on shape mismatch. */
export function liveScores(resultsJson: unknown): LiveScore[] {
  const results = goldenLiveResultsSchema.parse(resultsJson);
  const scores: LiveScore[] = [];
  for (const mode of ["hybrid", "denseOnly"] as const) {
    for (const metric of Object.keys(METRIC_SCORE_NAMES) as (keyof typeof METRIC_SCORE_NAMES)[]) {
      scores.push({
        name: `golden-live.${MODE_SCORE_NAMES[mode]}.${METRIC_SCORE_NAMES[metric]}`,
        value: results.aggregate[mode][metric],
      });
    }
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
 * One batch = the run's scores, all in the `ci` environment. Only
 * `score-create` events go out (the ingestion endpoint keeps accepting scores
 * while every other event type moved to OTLP, and a mixed batch would come
 * back as a partial failure); the run leaves no trace of its own. `traceId`
 * is the run's key, shared by every score of one run. Each score carries
 * `metadata.embeddingModel` and, when known, `metadata.commit` and the Actions
 * run URL (as `comment`, shown in the UI, and as `metadata.runUrl`).
 */
export function buildLiveIngestionBatch(
  scores: readonly LiveScore[],
  options: {
    traceId: string;
    timestamp: string;
    embeddingModel: string;
    commit?: string | undefined;
    runUrl?: string | undefined;
  },
): { batch: IngestionEvent[] } {
  const { traceId, timestamp, embeddingModel, commit, runUrl } = options;
  const metadata = {
    embeddingModel,
    ...(commit ? { commit } : {}),
    ...(runUrl ? { runUrl } : {}),
  };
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
      environment: LIVE_SCORE_ENVIRONMENT,
      ...(runUrl ? { comment: runUrl } : {}),
      metadata,
    },
  }));
  return { batch };
}

export type LiveReportOutcome =
  | { status: "skipped"; reason: "no-credentials" | "no-results" }
  | { status: "sent"; traceId: string; scores: LiveScore[] }
  | { status: "failed"; message: string };

export interface ReportLiveScoresOptions {
  resultsPath: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  warn?: (message: string) => void;
}

/**
 * Sends the live-lane aggregates to Langfuse. Soft-gated on
 * `LANGFUSE_PUBLIC_KEY` + `LANGFUSE_SECRET_KEY` and never throws: every
 * failure path resolves to an outcome the caller logs before exiting 0.
 */
export async function reportLiveScores(
  options: ReportLiveScoresOptions,
): Promise<LiveReportOutcome> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const warn = options.warn ?? ((message) => console.warn(message));

  const publicKey = env.LANGFUSE_PUBLIC_KEY;
  const secretKey = env.LANGFUSE_SECRET_KEY;
  const hasNoCredentials = !publicKey || !secretKey;
  if (hasNoCredentials) return { status: "skipped", reason: "no-credentials" };

  let results: GoldenLiveResults;
  let scores: LiveScore[];
  try {
    results = goldenLiveResultsSchema.parse(JSON.parse(readFileSync(options.resultsPath, "utf8")));
    scores = liveScores(results);
  } catch (error) {
    warn(`Skipping live golden ledger (${options.resultsPath}): ${error}`);
    return { status: "skipped", reason: "no-results" };
  }

  // `||`, not `??`: an unset repo secret reaches the step as "" via env.
  const baseUrl = (env.LANGFUSE_BASE_URL || "https://cloud.langfuse.com").replace(/\/+$/, "");
  const traceId = randomUUID();
  const runUrl =
    env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : undefined;
  const payload = buildLiveIngestionBatch(scores, {
    traceId,
    timestamp: new Date().toISOString(),
    embeddingModel: results.embeddingModel,
    commit: results.commit,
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
      warn(`Live score write-back failed: ${message}`);
      return { status: "failed", message };
    }
  } catch (error) {
    const message = `Langfuse ingestion request failed (${thrownTypeName(error)})`;
    warn(`Live score write-back failed: ${message}`);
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
 * Fail closed: an unparseable body is treated as failed —
 * never as "sent" — because the write-back cannot prove the scores landed.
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
