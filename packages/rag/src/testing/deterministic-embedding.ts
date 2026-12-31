import { EMBEDDING_DIMENSIONS } from "@matchwire/db";
import type { EmbedTexts } from "../reindex";

/**
 * Shared deterministic test embedding: a hashed bag-of-words over
 * 1536 buckets, L2-normalized. Unlike the one-hot `embeddingFor` helpers in
 * older integration tests (which can only express match/mismatch and make
 * every dense ranking a tie), this yields a cosine similarity proportional
 * to vocabulary overlap — GRADED similarity — so dense-leg rankings are
 * meaningful and IR metrics (NDCG) don't degenerate. Pure arithmetic on
 * token hashes: no model, no key, no environment dependence — the same text
 * embeds to the same vector on every machine, every run.
 *
 * Tokenization is deliberately simple (this is a test fixture, not a search
 * feature): lowercase, split into letter/digit runs, and — because Japanese
 * has no word boundaries — expand runs containing CJK characters into
 * character bigrams so two Japanese texts sharing vocabulary get overlapping
 * tokens instead of one giant unique token each.
 */

/** The `chunks.embedding` column dimension, imported from its single source. */
export const DETERMINISTIC_EMBEDDING_DIMENSIONS = EMBEDDING_DIMENSIONS;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Lowercased letter/digit runs; CJK-containing runs expand to char bigrams. */
export function tokenizeForEmbedding(text: string): string[] {
  const tokens: string[] = [];
  for (const run of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (CJK.test(run)) {
      if (run.length === 1) {
        tokens.push(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
      }
    } else {
      tokens.push(run);
    }
  }
  return tokens;
}

/** FNV-1a 32-bit over UTF-16 code units — stable, integer-only. */
function fnv1a(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Deterministic embedding of one text: token counts hashed into 1536 buckets,
 * then L2-normalized (empty/token-less text falls back to a fixed unit
 * vector, never a zero vector — cosine against zero is undefined).
 */
export function deterministicEmbedding(text: string): number[] {
  const vector = new Array<number>(DETERMINISTIC_EMBEDDING_DIMENSIONS).fill(0);
  let sumSquares = 0;
  for (const token of tokenizeForEmbedding(text)) {
    const bucket = fnv1a(token) % DETERMINISTIC_EMBEDDING_DIMENSIONS;
    const previous = vector[bucket] ?? 0;
    sumSquares += 2 * previous + 1; // (p+1)² - p²
    vector[bucket] = previous + 1;
  }
  if (sumSquares === 0) {
    vector[0] = 1;
    return vector;
  }
  const norm = Math.sqrt(sumSquares);
  return vector.map((value) => value / norm);
}

/** The {@link EmbedTexts} seam for tests: `deterministicEmbedding` per text. */
export const deterministicEmbedTexts: EmbedTexts = async (texts) =>
  texts.map(deterministicEmbedding);
