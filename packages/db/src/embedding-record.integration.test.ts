import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { countStaleEmbeddings } from "./embedding-record";
import * as dbIndex from "./index";
import { chunks, EMBEDDING_DIMENSIONS, occupations } from "./schema";
import { createTestDb, type TestDb, truncateAll } from "./testing/harness";

// A different model or vector width makes an embedding stale. Missing embeddings and
// rejected occupations never contribute to the count.

const CURRENT = { model: "embedder-b", dims: EMBEDDING_DIMENSIONS };

/** A unit vector on one axis — distinct rows on distinct axes, never the material under test. */
function axisVector(axis: number): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vector[axis % EMBEDDING_DIMENSIONS] = 1;
  return vector;
}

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

async function seedOccupation(input: {
  name: string;
  record: { model: string; dims: number } | null;
  notAnOccupation?: boolean;
}) {
  await t.db.insert(occupations).values({
    nameEn: input.name,
    nameJa: input.name,
    nameZhHans: input.name,
    nameZhHant: input.name,
    normalizedAt: new Date(),
    notAnOccupation: input.notAnOccupation ?? false,
    ...(input.record === null
      ? {}
      : {
          embedding: axisVector(input.name.length),
          embeddingModel: input.record.model,
          embeddingDims: input.record.dims,
        }),
  });
}

async function seedChunk(record: { model: string; dims: number }, text: string) {
  await t.db.insert(chunks).values({
    ownerType: "person",
    ownerId: crypto.randomUUID(),
    source: "resume",
    section: "summary",
    text,
    embedding: axisVector(text.length),
    embeddingModel: record.model,
    embeddingDims: record.dims,
  });
}

describe("countStaleEmbeddings", () => {
  it("an empty database counts { 0, 0 }", async () => {
    await expect(countStaleEmbeddings(t.db, CURRENT)).resolves.toEqual({
      occupations: 0,
      chunks: 0,
    });
  });

  it("counts the embedded rows made by another embedder, never the current, the NULL or the rejected ones", async () => {
    await seedOccupation({ name: "current", record: CURRENT });
    await seedOccupation({ name: "older", record: { model: "embedder-a", dims: 1536 } });
    await seedOccupation({ name: "missing", record: null });
    await seedOccupation({
      name: "rejected-old",
      record: { model: "embedder-a", dims: 1536 },
      notAnOccupation: true,
    });
    await seedChunk(CURRENT, "current chunk");
    await seedChunk({ model: "embedder-a", dims: 1536 }, "older chunk");

    await expect(countStaleEmbeddings(t.db, CURRENT)).resolves.toEqual({
      occupations: 1,
      chunks: 1,
    });
  });

  it("a row whose width alone differs is stale too — the record is the (model, dims) pair", async () => {
    await seedOccupation({ name: "narrow", record: { model: CURRENT.model, dims: 1024 } });
    await seedChunk({ model: CURRENT.model, dims: 1024 }, "narrow chunk");

    await expect(countStaleEmbeddings(t.db, CURRENT)).resolves.toEqual({
      occupations: 1,
      chunks: 1,
    });
    // Under that width they are current.
    await expect(countStaleEmbeddings(t.db, { model: CURRENT.model, dims: 1024 })).resolves.toEqual(
      { occupations: 0, chunks: 0 },
    );
  });

  it("the chunks record columns refuse an implicit write: no DEFAULT, NOT NULL", async () => {
    const thrown: unknown = await t.db
      .execute(
        sql`INSERT INTO chunks (owner_type, owner_id, source, section, text, embedding)
            VALUES ('person', gen_random_uuid(), 'resume', 'summary', 'no record', ${JSON.stringify(axisVector(1))}::vector)`,
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(thrown).toBeInstanceOf(Error);
    // The driver wraps the refusal; the constraint's own words ride as `cause`.
    expect(String((thrown as Error).cause)).toMatch(/null value in column "embedding_model"/);
  });

  it("the occupation predicate is exported from the package index", () => {
    expect(typeof dbIndex.staleOccupationEmbeddings).toBe("function");
  });
});
