import { appendFileSync, writeFileSync } from "node:fs";
import { createTestDb } from "@matchwire/db/testing";
import { AISDKError } from "ai";
import { resetBm25CapabilityCache } from "../../bm25-capability";
import {
  DegradedEmbeddingResponseError,
  EMBEDDING_MODEL,
  type EmbeddingFailureCause,
  EmbeddingUnavailableError,
  embeddingFailureCause,
  embedTexts,
  embeddingConfigured,
} from "../../embed";
import { MATCH_RANKER_VERSION, MATCH_RANKER_VERSION_DENSE } from "../../match";
import { type EmbedTexts, ReindexEmbeddingUnavailableError } from "../../reindex";
import { QueryEmbeddingUnavailableError } from "../../search-shared";
import { buildGoldenLiveResults, type GoldenLiveResults, renderLiveSummary } from "./live-results";
import type { GoldenModeResult } from "./regression";
import { createDenseOnlyTestDb, evaluateGoldenCases, seedGoldenCorpus } from "./run";

/**
 * Score the same committed golden
 * cases with the REAL embedding model (`embedTexts`) injected at the
 * seed-time `EmbedTexts` seam — the one quality axis the deterministic PR
 * gate (ADR-0104) deliberately cannot see. Record-only in v1: the results
 * ledger (see `live-results.ts`; workflow artifact + Langfuse timeline) is
 * the output, there is no quality threshold; wiring faults (missing key,
 * embedding API errors, empty responses, missing itemRef) still fail the
 * run — a paid lane must never silently record zeros or silently skip.
 */

/** The sentence a failed embedding call is reported with; the cause word follows in parentheses. */
export const LIVE_LANE_EMBEDDING_FAILURE = "live golden lane: embedding failed";

/**
 * How many objects of one thrown chain {@link liveLaneFailure} looks at. The
 * real path needs one: the re-index wrapper is the thrown value itself.
 */
const FAILURE_WALK_BUDGET = 64;

function namedFailure(cause: EmbeddingFailureCause): Error {
  return new Error(`${LIVE_LANE_EMBEDDING_FAILURE} (${cause})`);
}

/**
 * What this lane throws for a value something inside it threw.
 *
 * vitest prints a thrown error with its whole `cause` chain and every field
 * the error carries, into a job log. An embedding failure carries the text
 * that was sent, the request URL, the response headers and body, and the
 * provider's own wording, which can quote part of the key. So an embedding
 * failure in the chain — the thrown value and what its `cause`, `lastError`
 * and `errors` array lead to, outermost first, up to the walk budget in
 * objects — is replaced by a plain `Error` that holds one
 * fixed sentence and the cause word from `embeddingFailureCause` — no `cause`,
 * no field, no string copied from the original. The word is read from the
 * outermost failure that is not one of the two wrappers (their own word is
 * already a reading of what they wrap); wrappers alone read `unknown`.
 *
 * Any other value — a database error, a case without results, a proposal
 * without `itemRef` — is returned as it is: reading those is what the lane is
 * for. Total: a value that throws when read is reported as `unknown`.
 */
export function liveLaneFailure(thrown: unknown): unknown {
  try {
    let found = false;
    let cause: EmbeddingFailureCause | undefined;
    const pending: unknown[] = [thrown];
    const seen = new Set<unknown>();
    while (seen.size < FAILURE_WALK_BUDGET && pending.length > 0) {
      const current = pending.shift();
      if (typeof current !== "object" || current === null || seen.has(current)) continue;
      seen.add(current);
      if (
        current instanceof ReindexEmbeddingUnavailableError ||
        current instanceof QueryEmbeddingUnavailableError
      ) {
        found = true;
      } else if (
        current instanceof EmbeddingUnavailableError ||
        current instanceof DegradedEmbeddingResponseError ||
        AISDKError.isInstance(current)
      ) {
        found = true;
        cause ??= embeddingFailureCause(current);
      }
      if ("cause" in current) pending.push(current.cause);
      if ("lastError" in current) pending.push(current.lastError);
      if ("errors" in current && Array.isArray(current.errors)) {
        for (const inner of current.errors) pending.push(inner);
      }
    }
    return found ? namedFailure(cause ?? "unknown") : thrown;
  } catch {
    return namedFailure("unknown");
  }
}

/**
 * Resolve the embedder for a live run. Fail-loud IN CODE (never only in the
 * workflow YAML guard): without `OPENAI_API_KEY` the run refuses to start —
 * an implicit fallback to `deterministicEmbedTexts` would silently measure
 * the wrong thing. `embed` is the test seam (a stub run needs no key).
 */
export function resolveLiveEmbedder(env: NodeJS.ProcessEnv, embed?: EmbedTexts): EmbedTexts {
  if (embed) return embed;
  if (!embeddingConfigured(env)) {
    throw new Error(
      "OPENAI_API_KEY is not set — the live golden lane scores the real " +
        "embedding model and never falls back to the deterministic test embedder",
    );
  }
  return embedTexts;
}

export interface GoldenLiveRunOptions {
  /** Where to write `golden-live-results.json`. */
  outPath: string;
  /** Test seam — omitted, the run uses the real `embedTexts` (needs the key). */
  embed?: EmbedTexts;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

/**
 * Seed the golden corpus with the live embedder and score all cases in BOTH
 * capability modes (ADR-0103), then write the ledger entry + step summary.
 * The embedder is resolved BEFORE any database work so a missing key fails
 * without touching (or needing) a database. Everything after that is thrown
 * through {@link liveLaneFailure}.
 */
export async function runGoldenLive(options: GoldenLiveRunOptions): Promise<GoldenLiveResults> {
  const env = options.env ?? process.env;
  const embed = resolveLiveEmbedder(env, options.embed);
  try {
    return await scoreAndRecord(options, env, embed);
  } catch (error) {
    throw liveLaneFailure(error);
  }
}

async function scoreAndRecord(
  options: GoldenLiveRunOptions,
  env: NodeJS.ProcessEnv,
  embed: EmbedTexts,
): Promise<GoldenLiveResults> {
  resetBm25CapabilityCache();
  const hybridDb = await createTestDb();
  let hybrid: GoldenModeResult;
  try {
    const seeded = await seedGoldenCorpus(hybridDb, { embed });
    hybrid = await evaluateGoldenCases(hybridDb.db, seeded, MATCH_RANKER_VERSION, {
      requireResults: true,
    });
  } finally {
    await hybridDb.drop();
  }

  resetBm25CapabilityCache();
  const denseDb = await createDenseOnlyTestDb();
  let denseOnly: GoldenModeResult;
  try {
    const seeded = await seedGoldenCorpus(denseDb, { embed });
    denseOnly = await evaluateGoldenCases(denseDb.db, seeded, MATCH_RANKER_VERSION_DENSE, {
      requireResults: true,
    });
  } finally {
    await denseDb.drop();
  }

  const results = buildGoldenLiveResults({
    hybrid,
    denseOnly,
    embeddingModel: EMBEDDING_MODEL,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    commit: env.GITHUB_SHA,
  });
  writeFileSync(options.outPath, `${JSON.stringify(results, null, 2)}\n`);

  const summary = renderLiveSummary(results);
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  } else {
    console.log(summary);
  }
  return results;
}
