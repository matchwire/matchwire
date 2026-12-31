import {
  type AnyDb,
  findOccupationMergeCandidates,
  mergeOccupationPair,
  OccupationRepointContendedError,
  OccupationRepointRefusedError,
} from "@matchwire/db";
import { EMBEDDING_MODEL } from "@matchwire/rag";

/**
 * Merge only near-identical user entries embedded by the running model. Repoint
 * references and record the merge atomically. Several rows may merge into one survivor,
 * but defer chains until the next run to avoid rewriting the survivor twice. Retry
 * contention on the next full scan. Report counts without names or IDs (ADR-0237).
 */

/** One run's observable outcome (the worker logs it beside the tidy's). Counts only. */
export interface OccupationMergeResult {
  /** Pairs the read returned — at or above the threshold. */
  compared: number;
  /** Pairs folded, one ledger row each. */
  merged: number;
  /** Pairs left for tomorrow because one of their rows already folded or received a fold tonight. */
  deferred: number;
  /** Pairs whose repoint yielded to a foreground save (judged again tomorrow). */
  skipped: number;
  /** Pairs the choke refused (`same_row` / `from_is_esco` / `into_missing`). */
  refused: number;
}

/** Injectable seams (defaults are the real ones). */
export interface OccupationMergeDeps {
  candidates?: typeof findOccupationMergeCandidates;
  merge?: typeof mergeOccupationPair;
  /** The embedder whose vectors are compared; defaults to the running one. */
  model?: string;
}

/** The one run: read the pairs, fold each once, count. */
export async function runOccupationMerge(
  db: AnyDb,
  deps: OccupationMergeDeps = {},
): Promise<OccupationMergeResult> {
  const candidates = deps.candidates ?? findOccupationMergeCandidates;
  const merge = deps.merge ?? mergeOccupationPair;
  const model = deps.model ?? EMBEDDING_MODEL;

  const pairs = await candidates(db, { model });
  const result: OccupationMergeResult = {
    compared: pairs.length,
    merged: 0,
    deferred: 0,
    skipped: 0,
    refused: 0,
  };
  /**
   * Rows spent tonight: every `from` of a pair called (gone, or contended
   * and left for tomorrow) and every `into` (it received tonight, so it does
   * not fold tonight). Only the `from` side is checked: the read returns
   * newest `from` first and every `into` is older than its `from`, so a row
   * already spent as a `from` can never appear as a later pair's `into`, and
   * a spent `into` may receive again (several new rows onto one old row).
   */
  const touched = new Set<string>();
  for (const pair of pairs) {
    if (touched.has(pair.from)) {
      result.deferred += 1;
      continue;
    }
    // Whatever the outcome, the pair's rows are spent for tonight.
    touched.add(pair.from);
    touched.add(pair.into);
    try {
      const outcome = await merge(db, { ...pair, model });
      if (outcome.recorded) result.merged += 1;
    } catch (error) {
      if (error instanceof OccupationRepointContendedError) {
        result.skipped += 1;
      } else if (error instanceof OccupationRepointRefusedError) {
        result.refused += 1;
      } else {
        throw error;
      }
    }
  }
  return result;
}

/** The merge stage's fragment of the worker's one log line — counts only. */
export function occupationMergeLogFragment(result: OccupationMergeResult): string {
  return (
    `merge=compared:${result.compared},merged:${result.merged},deferred:${result.deferred},` +
    `skipped:${result.skipped},refused:${result.refused}`
  );
}
