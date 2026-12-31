import { EMBEDDING_DIMENSIONS } from "@matchwire/db";
import { withDb } from "./db";
import { E2E_EMBEDDING_MODEL, embeddingFor } from "./embeddings";

/**
 * Occupation-vocabulary seed for the occupation e2e specs. Global collector data (no organization), and the e2e
 * database connection is the owning role, so a direct idempotent INSERT is fine here (the product path stays
 * `upsertOccupationVocabulary`; this helper is test plumbing, not a second writer of record). The row lands in
 * the one-table shape: the four display names, the tidied mark an ESCO row carries, and an embedding
 * by the suite's stub embedder (`embeddingFor(embedOf)`, recorded as `E2E_EMBEDDING_MODEL` — the same id the
 * web server pins), so the meaning-based search (`searchOccupationsSemantic` — the candidate's
 * typeahead, and the posting's title suggestions) finds the row as a neighbour of exactly
 * the text `embedOf` (default "sre"): the stub aligns identical text only, and a display name typed in any
 * language pins the row as exact. Returns the row's number — the identity a stored `{ id }` reference carries
 * (ADR-0237); the seed is idempotent on `esco_uri`.
 */
export async function seedSreOccupation(uri: string, { embedOf = "sre" } = {}): Promise<string> {
  return await withDb(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO occupations (esco_uri, name_en, name_ja, name_zh_hans, name_zh_hant, normalized_at,
                                embedding, embedding_model, embedding_dims)
       VALUES ($1, $2, $3, $2, $2, now(), $4, $5, $6)
       ON CONFLICT (esco_uri) DO UPDATE SET normalized_at = excluded.normalized_at,
         embedding = excluded.embedding, embedding_model = excluded.embedding_model,
         embedding_dims = excluded.embedding_dims
       RETURNING id`,
      [
        uri,
        "site reliability engineer",
        "サイト信頼性エンジニア",
        JSON.stringify(embeddingFor(embedOf)),
        E2E_EMBEDDING_MODEL,
        EMBEDDING_DIMENSIONS,
      ],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new Error("occupation seed returned no id");
    return id;
  });
}
