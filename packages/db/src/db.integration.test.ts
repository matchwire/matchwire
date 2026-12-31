import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chunks, EMBEDDING_DIMENSIONS, persons } from "./schema";
import { createTestDb, first, truncateAll, type TestDb } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/** A 1536-dim embedding (ADR-0013); the value is irrelevant here. */
const embedding = Array.from({ length: 1536 }, () => 0.1);

// subject_token is GLOBALLY unique. That each file clones its own database
// is watched by `testing/harness.test.ts` ("yields distinct names for an
// identical (workerId, pid, counter) tuple").
const FIXED_SUBJECT_TOKEN = "11111111-1111-4111-8111-111111111111";

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

describe("real-DB harness (ADR-0056)", () => {
  it("inserts a person under a fixed subject_token", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({
          subjectToken: FIXED_SUBJECT_TOKEN,
          name: "Iso Late Twin",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Iso Late Twin" } },
        })
        .returning(),
    );
    expect(person.subjectToken).toBe(FIXED_SUBJECT_TOKEN);
  });

  it("runs a real pgvector distance query", async () => {
    await t.db.insert(chunks).values({
      ownerType: "person",
      ownerId: crypto.randomUUID(),
      source: "resume",
      section: "summary",
      text: "senior rust engineer",
      embedding,
      embeddingModel: "fake-model",
      embeddingDims: EMBEDDING_DIMENSIONS,
    });
    const probe = `[${Array.from({ length: 1536 }, () => 0.2).join(",")}]`;
    const result = await t.db.execute(
      sql`SELECT id, embedding <-> ${probe}::vector AS distance FROM chunks ORDER BY distance LIMIT 1`,
    );
    expect(result.rows).toHaveLength(1);
  });

  it("runs a real BM25 (pg_search) query", async () => {
    await t.db.insert(chunks).values({
      ownerType: "person",
      ownerId: crypto.randomUUID(),
      source: "resume",
      section: "summary",
      text: "senior rust engineer at matchwire",
      embedding,
      embeddingModel: "fake-model",
      embeddingDims: EMBEDDING_DIMENSIONS,
    });
    const result = await t.db.execute(
      sql`SELECT id, paradedb.score(id) AS score FROM chunks WHERE text @@@ 'rust'`,
    );
    expect(result.rows).toHaveLength(1);
    expect(Number((result.rows[0] as { score: number }).score)).toBeGreaterThan(0);
  });
});

// chunks.embedding is the ONE retrieval vector column (ADR-0072) —
// `occupations.embedding` (below) is a second vector column but never ranks
// a person or a job (ADR-0072/0104: occupation numbers stay predicate-only).
// These assert the post-migration physical schema — the harness applies the
// full migration chain.
describe("the retrieval embedding column", () => {
  it("chunks.embedding (NOT NULL vector(1536)) carries one partial HNSW index per source, no mixed one", async () => {
    const column = await t.db.execute(
      sql`SELECT is_nullable, udt_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'chunks' AND column_name = 'embedding'`,
    );
    expect(column.rows).toEqual([{ is_nullable: "NO", udt_name: "vector" }]);
    const dimensions = await t.db.execute(
      sql`SELECT atttypmod FROM pg_attribute
          WHERE attrelid = 'chunks'::regclass AND attname = 'embedding'`,
    );
    expect(dimensions.rows).toEqual([{ atttypmod: 1536 }]);
    // The embedder record beside the vector: NOT NULL, no DEFAULT —
    // the writer names the embedder on every row, the migration's backfill is
    // the one literal.
    const record = await t.db.execute(
      sql`SELECT column_name, is_nullable, udt_name, column_default FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'chunks'
            AND column_name IN ('embedding_model', 'embedding_dims')
          ORDER BY column_name`,
    );
    expect(record.rows).toEqual([
      { column_name: "embedding_dims", is_nullable: "NO", udt_name: "int4", column_default: null },
      { column_name: "embedding_model", is_nullable: "NO", udt_name: "text", column_default: null },
    ]);
    // A partial index can serve only the source covered by its predicate.
    const indexes = await t.db.execute(
      sql`SELECT indexname, indexdef FROM pg_indexes
          WHERE schemaname = 'public' AND tablename = 'chunks'
            AND indexname LIKE 'chunks_embedding_%'
          ORDER BY indexname`,
    );
    const rows = indexes.rows as Array<{ indexname: string; indexdef: string }>;
    expect(rows.map((row) => row.indexname)).toEqual([
      "chunks_embedding_job_idx",
      "chunks_embedding_resume_idx",
    ]);
    for (const [source, indexname] of [
      ["job", "chunks_embedding_job_idx"],
      ["resume", "chunks_embedding_resume_idx"],
    ] as const) {
      const indexdef = rows.find((row) => row.indexname === indexname)?.indexdef ?? "";
      expect(indexdef).toContain("USING hnsw");
      expect(indexdef).toContain(`WHERE (source = '${source}'::text)`);
    }
  });
});

// The one table of occupations: one nullable vector(1536) column,
// the number as the key, the ESCO URI unique, one partial HNSW index whose
// predicate is the suggestibility rule, and the four display-name key indexes.
// Names are pinned because the search choke and its EXPLAIN pin
// name them.
describe("occupations carries one embedding column and the pinned index set", () => {
  it("occupations.embedding is a nullable vector(1536); embedder record and tidied mark ride the row", async () => {
    const column = await t.db.execute(
      sql`SELECT is_nullable, udt_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'occupations' AND column_name = 'embedding'`,
    );
    expect(column.rows).toEqual([{ is_nullable: "YES", udt_name: "vector" }]);
    const dimensions = await t.db.execute(
      sql`SELECT atttypmod FROM pg_attribute
          WHERE attrelid = 'occupations'::regclass AND attname = 'embedding'`,
    );
    expect(dimensions.rows).toEqual([{ atttypmod: 1536 }]);
    const columns = await t.db.execute(
      sql`SELECT column_name, is_nullable FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'occupations'
            AND column_name IN ('id', 'esco_uri', 'name_en', 'name_ja', 'name_zh_hans', 'name_zh_hant',
                                'description', 'alt_labels', 'embedding_model', 'embedding_dims',
                                'normalized_at', 'not_an_occupation')
          ORDER BY column_name`,
    );
    expect(columns.rows).toEqual([
      { column_name: "alt_labels", is_nullable: "NO" },
      { column_name: "description", is_nullable: "YES" },
      { column_name: "embedding_dims", is_nullable: "YES" },
      { column_name: "embedding_model", is_nullable: "YES" },
      { column_name: "esco_uri", is_nullable: "YES" },
      { column_name: "id", is_nullable: "NO" },
      { column_name: "name_en", is_nullable: "NO" },
      { column_name: "name_ja", is_nullable: "NO" },
      { column_name: "name_zh_hans", is_nullable: "NO" },
      { column_name: "name_zh_hant", is_nullable: "NO" },
      { column_name: "normalized_at", is_nullable: "YES" },
      { column_name: "not_an_occupation", is_nullable: "NO" },
    ]);
  });

  it("the key is the number, the ESCO URI is unique, and the index set is exactly the seven pinned names", async () => {
    const constraints = await t.db.execute(
      sql`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conrelid = 'occupations'::regclass AND contype IN ('p', 'u', 'c')
          ORDER BY conname`,
    );
    expect(constraints.rows).toEqual([
      {
        conname: "occupations_embedding_record_check",
        def: "CHECK ((((embedding IS NULL) AND (embedding_model IS NULL) AND (embedding_dims IS NULL)) OR ((embedding IS NOT NULL) AND (embedding_model IS NOT NULL) AND (embedding_dims IS NOT NULL))))",
      },
      { conname: "occupations_esco_uri_unique", def: "UNIQUE (esco_uri)" },
      {
        conname: "occupations_not_an_occupation_marked_check",
        def: "CHECK (((NOT not_an_occupation) OR (normalized_at IS NOT NULL)))",
      },
      { conname: "occupations_pkey", def: "PRIMARY KEY (id)" },
    ]);
    const indexes = await t.db.execute(
      sql`SELECT indexname, indexdef FROM pg_indexes
          WHERE schemaname = 'public' AND tablename = 'occupations'
          ORDER BY indexname`,
    );
    const rows = indexes.rows as Array<{ indexname: string; indexdef: string }>;
    expect(rows.map((row) => row.indexname)).toEqual([
      "occupations_embedding_idx",
      "occupations_esco_uri_unique",
      "occupations_name_en_key_idx",
      "occupations_name_ja_key_idx",
      "occupations_name_zh_hans_key_idx",
      "occupations_name_zh_hant_key_idx",
      "occupations_pkey",
    ]);
    const hnsw = rows.find((row) => row.indexname === "occupations_embedding_idx")?.indexdef ?? "";
    expect(hnsw).toContain("USING hnsw (embedding vector_cosine_ops)");
    // The predicate IS the suggestibility rule (`suggestibleOccupations()`),
    // spelled so the planner can prove it from the search choke's WHERE.
    expect(hnsw).toContain("WHERE ((normalized_at IS NOT NULL) AND (NOT not_an_occupation))");
  });
});

// The near-duplicate merge's ledger: nine columns, the key as its
// only index, no foreign key on purpose (`from_id` names a row the same
// transaction deleted; `into_id` may leave later and the ledger must outlive
// it). Pinned by identity so a stray FK or index is a visible decision.
describe("occupation_merges carries the nine pinned columns and the key as its only index", () => {
  it("columns, types and nullability are exactly the spec's", async () => {
    const columns = await t.db.execute(
      sql`SELECT column_name, is_nullable, udt_name, column_default FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'occupation_merges'
          ORDER BY column_name`,
    );
    expect(columns.rows).toEqual([
      { column_name: "embedding_model", is_nullable: "NO", udt_name: "text", column_default: null },
      { column_name: "from_id", is_nullable: "NO", udt_name: "uuid", column_default: null },
      { column_name: "from_names", is_nullable: "NO", udt_name: "jsonb", column_default: null },
      {
        column_name: "id",
        is_nullable: "NO",
        udt_name: "uuid",
        column_default: "gen_random_uuid()",
      },
      { column_name: "into_id", is_nullable: "NO", udt_name: "uuid", column_default: null },
      { column_name: "jobs", is_nullable: "NO", udt_name: "int4", column_default: null },
      {
        column_name: "merged_at",
        is_nullable: "NO",
        udt_name: "timestamptz",
        column_default: "now()",
      },
      { column_name: "persons", is_nullable: "NO", udt_name: "int4", column_default: null },
      { column_name: "similarity", is_nullable: "NO", udt_name: "float8", column_default: null },
    ]);
  });

  it("the index set is the primary key alone, and no constraint but the key exists — no FK to occupations", async () => {
    const indexes = await t.db.execute(
      sql`SELECT indexname FROM pg_indexes
          WHERE schemaname = 'public' AND tablename = 'occupation_merges'
          ORDER BY indexname`,
    );
    expect(indexes.rows).toEqual([{ indexname: "occupation_merges_pkey" }]);
    const constraints = await t.db.execute(
      sql`SELECT conname, contype FROM pg_constraint
          WHERE conrelid = 'occupation_merges'::regclass
          ORDER BY conname`,
    );
    expect(constraints.rows).toEqual([{ conname: "occupation_merges_pkey", contype: "p" }]);
  });
});
