import { type SQL, sql } from "drizzle-orm";
import { chunks, occupations } from "./schema";
import type { AnyDb } from "./transaction";

/**
 * The embedder record: every row that carries a vector — `chunks`
 * and `occupations` — also carries the embedder that produced it
 * (`embedding_model`, the rag `EMBEDDING_MODEL`) and the width it was
 * produced at (`embedding_dims`). This module is the ONE spelling of "the
 * record differs from the running embedder" for both tables: the operator's
 * count (`queue-status`), the occupation rebuild (`reembedOccupations`'s
 * `"stale"`) and the one-off rebuild job (`rag:reembed_all`) all read these
 * predicates, so they cannot disagree on what "stale" means.
 *
 * `db` does not know the running embedder (the dependency points `jobs → rag
 * → db`, and `EMBEDDING_MODEL` lives in rag), so the current record is an
 * argument, never a default. "Stale" means the model OR the width differs —
 * the pair is compared as one tuple. A NULL occupation embedding is "missing",
 * not "stale": the two vocabularies stay apart (`"missing"` is the seed fill's
 * word; `"stale"` is the rebuild's), and a keyless deployment's NULL rows never
 * read as "the embedder changed".
 */

/** The embedder a vector was produced by, and its width. */
export interface EmbeddingRecord {
  model: string;
  dims: number;
}

export interface StaleEmbeddingCounts {
  /** Occupation rows WITH an embedding whose record differs from `current` (rows the tidy rejected excluded). */
  occupations: number;
  /** `chunks` rows whose record differs from `current`. */
  chunks: number;
}

/**
 * `occupations` rows whose vector was made by another embedder: embedded,
 * record ≠ current, and not a row the tidy rejected (the same exclusion
 * `"missing"` carries — a rejected row is nobody's suggestion, so its vector
 * is never rebuilt).
 */
export function staleOccupationEmbeddings(current: EmbeddingRecord): SQL {
  return sql`${occupations.embedding} IS NOT NULL AND (${occupations.embeddingModel}, ${occupations.embeddingDims}) IS DISTINCT FROM (${current.model}::text, ${current.dims}::int) AND NOT ${occupations.notAnOccupation}`;
}

/** `chunks` rows whose vector was made by another embedder (every chunk row has a vector, so no NULL branch). */
export function staleChunkEmbeddings(current: EmbeddingRecord): SQL {
  return sql`(${chunks.embeddingModel}, ${chunks.embeddingDims}) IS DISTINCT FROM (${current.model}::text, ${current.dims}::int)`;
}

/**
 * How many rows of each table still carry another embedder's vector. Two
 * counts, one read, no index: the chunks side is a sequential scan over a
 * table of thousands to tens of thousands of rows, read by an operator once
 * before and once after a rebuild — never on a request path.
 */
export async function countStaleEmbeddings(
  db: AnyDb,
  current: EmbeddingRecord,
): Promise<StaleEmbeddingCounts> {
  const [occupationRows, chunkRows] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(occupations)
      .where(staleOccupationEmbeddings(current)),
    db.select({ n: sql<number>`count(*)::int` }).from(chunks).where(staleChunkEmbeddings(current)),
  ]);
  return { occupations: occupationRows[0]?.n ?? 0, chunks: chunkRows[0]?.n ?? 0 };
}
