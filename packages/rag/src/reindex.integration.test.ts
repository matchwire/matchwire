import { chunks, closeDb, erasePerson, jobs, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { APICallError } from "ai";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EMBEDDING_MODEL } from "./embed";
import { ReindexEmbeddingUnavailableError, reindexJob, reindexPerson } from "./reindex";

/**
 * Exercises the differential re-index pipeline against a real database with
 * the embedding seam faked (deterministic and key-free — the seam contract is
 * "which texts were embedded").
 */

// Erasure requires external services even when we only check the database.
const noopErasureEdges = {
  deleteStoredObjects: async () => {},
};

const SKILL_VERBATIM = "React/Next.js, TypeScript";
const SUMMARY = "Builds resilient services.";

/** Canonical profile fixture; parse applies the schema's provenance defaults. */
function resume(overrides: Partial<CandidateProfile> = {}): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Aiko Tanaka", label: "Backend Engineer", summary: SUMMARY },
    work: [{ name: "Acme", position: "Engineer", summary: "Owned the billing pipeline." }],
    skills: [{ name: SKILL_VERBATIM }],
    ...overrides,
  });
}

function posting(overrides: Partial<JobPosting> = {}): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Platform Engineer",
    description: "Build the ingest pipeline.",
    hiringOrganization: { name: "matchwire" },
    skills: ["Rust", "Postgres"],
    ...overrides,
  });
}

/** Deterministic unit vector on a text-derived axis (distinct texts → distinct axes). */
function embeddingFor(text: string): number[] {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const vector = new Array<number>(1536).fill(0);
  vector[hash % 1536] = 1;
  return vector;
}

/** A fake embedding seam recording every call's texts. */
function fakeEmbedder() {
  const calls: string[][] = [];
  const embed = async (texts: string[]): Promise<number[][]> => {
    calls.push(texts);
    return texts.map(embeddingFor);
  };
  return { embed, calls, embeddedTexts: () => calls.flat() };
}

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
  // db's getDb() builds lazily from DATABASE_URL — point it at the cloned
  // per-file database BEFORE the first call that reaches it.
  process.env.DATABASE_URL = t.url;
});
afterAll(async () => {
  await closeDb();
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
});

async function seedPerson(doc: CandidateProfile) {
  return first(
    await t.db
      .insert(persons)
      .values({ name: doc.basics.name ?? "", resume: doc })
      .returning(),
  );
}

/** Seeds a published job by default; drafts are invisible to indexing. */
async function seedJob(doc: JobPosting) {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: doc.title,
        posting: doc,
        publishedAt: new Date(),
      })
      .returning(),
  );
}

async function chunksOf(ownerId: string) {
  return await t.db.select().from(chunks).where(eq(chunks.ownerId, ownerId));
}

describe("reindexPerson", () => {
  it("fresh person: inserts section-aware rows with source resume, NOT NULL embeddings", async () => {
    const person = await seedPerson(resume());
    const { embed } = fakeEmbedder();

    const result = await reindexPerson(t.db, { personId: person.id }, { embed });

    const rows = await chunksOf(person.id);
    expect(rows.map((row) => row.section).sort()).toEqual(["basics", "skills", "summary", "work"]);
    for (const row of rows) {
      expect(row.ownerType).toBe("person");
      expect(row.source).toBe("resume");
      expect(row.embedding).not.toBeNull();
    }
    expect(result).toEqual({ inserted: 4, deleted: 0, kept: 0 });
  });

  it("skills verbatim: the skills chunk carries the raw skill string byte-for-byte", async () => {
    const person = await seedPerson(resume());
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());

    const skillsRow = (await chunksOf(person.id)).find((row) => row.section === "skills");
    expect(skillsRow?.text).toContain(SKILL_VERBATIM);
  });

  it("idempotence: a second run on an unchanged document embeds nothing and keeps the same row ids", async () => {
    const person = await seedPerson(resume());
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());
    const before = (await chunksOf(person.id)).map((row) => row.id).sort();

    const second = fakeEmbedder();
    const result = await reindexPerson(t.db, { personId: person.id }, second);

    expect(second.calls).toHaveLength(0);
    expect((await chunksOf(person.id)).map((row) => row.id).sort()).toEqual(before);
    expect(result).toEqual({ inserted: 0, deleted: 0, kept: 4 });
  });

  it("differential update: only the changed summary is embedded; untouched sections keep their row ids", async () => {
    const person = await seedPerson(resume());
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());
    const before = await chunksOf(person.id);
    const untouchedIds = before
      .filter((row) => row.section !== "summary")
      .map((row) => row.id)
      .sort();
    const oldSummaryId = before.find((row) => row.section === "summary")?.id;

    const newSummary = "Now leads the platform team.";
    const updated = resume({
      basics: { name: "Aiko Tanaka", label: "Backend Engineer", summary: newSummary },
    });
    await t.db.update(persons).set({ resume: updated }).where(eq(persons.id, person.id));

    const second = fakeEmbedder();
    await reindexPerson(t.db, { personId: person.id }, second);

    expect(second.embeddedTexts()).toEqual([newSummary]);
    const after = await chunksOf(person.id);
    expect(
      after
        .filter((row) => row.section !== "summary")
        .map((row) => row.id)
        .sort(),
    ).toEqual(untouchedIds);
    const summaryRows = after.filter((row) => row.section === "summary");
    expect(summaryRows.map((row) => row.text)).toEqual([newSummary]);
    expect(summaryRows[0]?.id).not.toBe(oldSummaryId);
    expect(after.map((row) => row.text)).not.toContain(SUMMARY);
  });

  it("section removal: dropping all skills deletes the skills rows without re-embedding anything", async () => {
    const person = await seedPerson(resume());
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());
    const keptIds = (await chunksOf(person.id))
      .filter((row) => row.section !== "skills")
      .map((row) => row.id)
      .sort();

    const withoutSkills = resume({ skills: undefined });
    await t.db.update(persons).set({ resume: withoutSkills }).where(eq(persons.id, person.id));

    const second = fakeEmbedder();
    await reindexPerson(t.db, { personId: person.id }, second);

    expect(second.calls).toHaveLength(0);
    const after = await chunksOf(person.id);
    expect(after.some((row) => row.section === "skills")).toBe(false);
    expect(after.map((row) => row.id).sort()).toEqual(keptIds);
  });

  it("duplicate chunks: two identical work entries survive re-index (multiset, not set)", async () => {
    const entry = {
      name: "Acme",
      position: "Engineer",
      summary: "Owned the billing pipeline.",
      provenance: "provided" as const,
    };
    const person = await seedPerson(resume({ work: [entry, entry] }));
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());

    const workRows = (await chunksOf(person.id)).filter((row) => row.section === "work");
    expect(workRows).toHaveLength(2);
    expect(workRows[0]?.text).toBe(workRows[1]?.text);

    const second = fakeEmbedder();
    await reindexPerson(t.db, { personId: person.id }, second);
    expect(second.calls).toHaveLength(0);
    const afterIds = (await chunksOf(person.id))
      .filter((row) => row.section === "work")
      .map((row) => row.id)
      .sort();
    expect(afterIds).toEqual(workRows.map((row) => row.id).sort());
  });

  it("reindexing added education, certificates and languages embeds only new chunks and preserves existing row IDs", async () => {
    const person = await seedPerson(resume());
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());
    const beforeIds = (await chunksOf(person.id)).map((row) => row.id).sort();

    const enriched = resume({
      education: [
        {
          institution: "Umegaoka Institute of Technology",
          area: "Computer Science",
          studyType: "Bachelor",
          provenance: "provided",
        },
      ],
      certificates: [{ name: "AWS SAA", issuer: "AWS", provenance: "provided" }],
      languages: [{ language: "en", fluency: "business", provenance: "provided" }],
    });
    await t.db.update(persons).set({ resume: enriched }).where(eq(persons.id, person.id));

    const second = fakeEmbedder();
    const result = await reindexPerson(t.db, { personId: person.id }, second);

    // Only the NEW section texts hit the embedding seam (differential style).
    expect(second.embeddedTexts().sort()).toEqual([
      "AWS SAA / AWS",
      "English: business",
      "Umegaoka Institute of Technology / Computer Science / Bachelor",
    ]);
    expect(result).toEqual({ inserted: 3, deleted: 0, kept: 4 });

    const after = await chunksOf(person.id);
    expect(after.map((row) => row.section).sort()).toEqual([
      "basics",
      "certificates",
      "education",
      "languages",
      "skills",
      "summary",
      "work",
    ]);
    const untouched = after
      .filter((row) => !["certificates", "education", "languages"].includes(row.section))
      .map((row) => row.id)
      .sort();
    expect(untouched).toEqual(beforeIds);
  });

  it("new complete profiles emit chunks for seven sections", async () => {
    const person = await seedPerson(
      resume({
        education: [{ institution: "Umegaoka Institute of Technology", provenance: "provided" }],
        certificates: [{ name: "AWS SAA", provenance: "provided" }],
        languages: [{ language: "ja", fluency: "native", provenance: "provided" }],
      }),
    );
    const result = await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());

    expect(result).toEqual({ inserted: 7, deleted: 0, kept: 0 });
    expect((await chunksOf(person.id)).map((row) => row.section).sort()).toEqual([
      "basics",
      "certificates",
      "education",
      "languages",
      "skills",
      "summary",
      "work",
    ]);
  });

  it("converges to zero chunks when reindex runs after erasure", async () => {
    const person = await seedPerson(resume());
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());
    expect(await chunksOf(person.id)).not.toHaveLength(0);

    // A reindex enqueued before erasure that runs afterward must converge to
    // zero chunks and exit cleanly.
    await erasePerson(t.db, person.id, noopErasureEdges);

    const late = fakeEmbedder();
    await expect(reindexPerson(t.db, { personId: person.id }, late)).resolves.toEqual({
      inserted: 0,
      deleted: 0,
      kept: 0,
    });
    expect(late.calls).toHaveLength(0);
    expect(await chunksOf(person.id)).toHaveLength(0);
  });

  it("missing owner: a random uuid succeeds and writes no rows", async () => {
    const ghost = crypto.randomUUID();
    await expect(reindexPerson(t.db, { personId: ghost }, fakeEmbedder())).resolves.toEqual({
      inserted: 0,
      deleted: 0,
      kept: 0,
    });
    expect(await chunksOf(ghost)).toHaveLength(0);
  });

  it("atomic swap: a mid-swap failure leaves the old row set intact (delete + insert share one transaction)", async () => {
    const person = await seedPerson(resume());
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());
    const before = (await chunksOf(person.id)).map((row) => ({ id: row.id, text: row.text }));

    const updated = resume({
      basics: { name: "Aiko Tanaka", label: "Backend Engineer", summary: "A new summary." },
    });
    await t.db.update(persons).set({ resume: updated }).where(eq(persons.id, person.id));

    // Wrong-dimension embeddings make the INSERT fail AFTER the stale DELETE
    // ran — the transaction must roll both back.
    const broken = async (texts: string[]) => texts.map(() => [1, 2, 3]);
    await expect(reindexPerson(t.db, { personId: person.id }, { embed: broken })).rejects.toThrow();

    const after = (await chunksOf(person.id)).map((row) => ({ id: row.id, text: row.text }));
    expect(after.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      before.sort((a, b) => a.id.localeCompare(b.id)),
    );
  });
});

describe("the embedder record and the embedder change", () => {
  it("AC2 — every inserted row records the running embedder and the column's width; a passed `model` is recorded instead", async () => {
    const person = await seedPerson(resume());
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());
    for (const row of await chunksOf(person.id)) {
      expect(row.embeddingModel).toBe(EMBEDDING_MODEL);
      expect(row.embeddingDims).toBe(1536);
    }

    const job = await seedJob(posting());
    await reindexJob(
      t.db,
      { organizationId, jobId: job.id },
      { ...fakeEmbedder(), model: "embedder-b" },
    );
    const jobRows = await chunksOf(job.id);
    expect(jobRows).toHaveLength(3);
    for (const row of jobRows) {
      expect(row.embeddingModel).toBe("embedder-b");
      expect(row.embeddingDims).toBe(1536);
    }
  });

  it("AC3 — the same document under another embedder is re-embedded whole: every row deleted and inserted, kept 0, one embed call over every text; the same embedder again embeds nothing", async () => {
    const person = await seedPerson(resume());
    await reindexPerson(t.db, { personId: person.id }, { ...fakeEmbedder(), model: "embedder-a" });
    const before = await chunksOf(person.id);
    expect(before).toHaveLength(4);
    const beforeIds = before.map((row) => row.id).sort();

    // The document is byte-identical; only the embedder differs.
    const second = fakeEmbedder();
    const result = await reindexPerson(
      t.db,
      { personId: person.id },
      { embed: second.embed, model: "embedder-b" },
    );

    expect(result).toEqual({ inserted: 4, deleted: 4, kept: 0 });
    expect(second.calls).toHaveLength(1);
    expect(second.embeddedTexts().sort()).toEqual(before.map((row) => row.text).sort());
    const after = await chunksOf(person.id);
    expect(after).toHaveLength(4);
    expect(after.map((row) => row.text).sort()).toEqual(before.map((row) => row.text).sort());
    expect(after.every((row) => row.embeddingModel === "embedder-b")).toBe(true);
    expect(after.map((row) => row.id).sort()).not.toEqual(beforeIds);
    expect(after.some((row) => beforeIds.includes(row.id))).toBe(false);

    // Idempotent under the new embedder: nothing embedded, every row kept.
    const third = fakeEmbedder();
    await expect(
      reindexPerson(t.db, { personId: person.id }, { embed: third.embed, model: "embedder-b" }),
    ).resolves.toEqual({ inserted: 0, deleted: 0, kept: 4 });
    expect(third.calls).toHaveLength(0);
  });

  it("AC3 — a vector of another width is the degraded-provider signal: ReindexEmbeddingUnavailableError before the swap, no row touched", async () => {
    const person = await seedPerson(resume());
    await reindexPerson(t.db, { personId: person.id }, { ...fakeEmbedder(), model: "embedder-a" });
    const before = (await chunksOf(person.id)).map((row) => ({
      id: row.id,
      model: row.embeddingModel,
    }));

    const narrow = async (texts: string[]) => texts.map(() => [1, 2, 3]);
    await expect(
      reindexPerson(t.db, { personId: person.id }, { embed: narrow, model: "embedder-b" }),
    ).rejects.toSatisfy(
      (error) =>
        error instanceof ReindexEmbeddingUnavailableError &&
        error.message ===
          "re-index embedding unavailable (degraded_response) — owner chunks cannot be updated",
    );

    const after = (await chunksOf(person.id)).map((row) => ({
      id: row.id,
      model: row.embeddingModel,
    }));
    expect(after.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      before.sort((a, b) => a.id.localeCompare(b.id)),
    );
  });

  it("`rebuild: true` keeps nothing: the same document under the same embedder is deleted and inserted whole", async () => {
    const job = await seedJob(posting());
    await reindexJob(t.db, { organizationId, jobId: job.id }, fakeEmbedder());
    const beforeIds = (await chunksOf(job.id)).map((row) => row.id).sort();

    const second = fakeEmbedder();
    const result = await reindexJob(
      t.db,
      { organizationId, jobId: job.id },
      { embed: second.embed, rebuild: true },
    );

    expect(result).toEqual({ inserted: 3, deleted: 3, kept: 0 });
    expect(second.calls).toHaveLength(1);
    const afterIds = (await chunksOf(job.id)).map((row) => row.id).sort();
    expect(afterIds).toHaveLength(3);
    expect(afterIds.some((id) => beforeIds.includes(id))).toBe(false);
  });
});

describe("reindexJob", () => {
  it("fresh job: inserts title/description/skills rows with source job", async () => {
    const job = await seedJob(posting());
    const result = await reindexJob(t.db, { organizationId, jobId: job.id }, fakeEmbedder());

    const rows = await chunksOf(job.id);
    expect(rows.map((row) => row.section).sort()).toEqual(["description", "skills", "title"]);
    for (const row of rows) {
      expect(row.ownerType).toBe("job");
      expect(row.source).toBe("job");
      expect(row.embedding).not.toBeNull();
    }
    expect(result).toEqual({ inserted: 3, deleted: 0, kept: 0 });
  });

  it("idempotent then differential: unchanged embeds nothing; a description change re-embeds only it", async () => {
    const job = await seedJob(posting());
    await reindexJob(t.db, { organizationId, jobId: job.id }, fakeEmbedder());
    const before = (await chunksOf(job.id)).map((row) => row.id).sort();

    const second = fakeEmbedder();
    await reindexJob(t.db, { organizationId, jobId: job.id }, second);
    expect(second.calls).toHaveLength(0);
    expect((await chunksOf(job.id)).map((row) => row.id).sort()).toEqual(before);

    const newDescription = "Own the differential re-index pipeline.";
    await t.db
      .update(jobs)
      .set({ posting: posting({ description: newDescription }) })
      .where(eq(jobs.id, job.id));

    const third = fakeEmbedder();
    await reindexJob(t.db, { organizationId, jobId: job.id }, third);
    expect(third.embeddedTexts()).toEqual([newDescription]);

    const after = await chunksOf(job.id);
    const untouched = (section: string) => after.find((row) => row.section === section)?.id;
    expect(before).toContain(untouched("title"));
    expect(before).toContain(untouched("skills"));
    expect(after.find((row) => row.section === "description")?.text).toBe(newDescription);
  });

  it("erasure backstop: a deleted job's leftover chunks are swept by reindexJob", async () => {
    const job = await seedJob(posting());
    await reindexJob(t.db, { organizationId, jobId: job.id }, fakeEmbedder());
    // Deleting the job row leaves its chunks orphaned (no FK by design).
    await t.db.delete(jobs).where(eq(jobs.id, job.id));
    expect(await chunksOf(job.id)).not.toHaveLength(0);

    const late = fakeEmbedder();
    const result = await reindexJob(t.db, { organizationId, jobId: job.id }, late);

    expect(late.calls).toHaveLength(0);
    expect(result.deleted).toBeGreaterThan(0);
    expect(await chunksOf(job.id)).toHaveLength(0);
  });

  describe("published gate", () => {
    it("unpublishing then reindexing converges the job's chunks to zero (sweep); re-publishing restores them", async () => {
      const job = await seedJob(posting());
      await reindexJob(t.db, { organizationId, jobId: job.id }, fakeEmbedder());
      expect(await chunksOf(job.id)).not.toHaveLength(0);

      await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, job.id));
      const afterUnpublish = fakeEmbedder();
      const swept = await reindexJob(t.db, { organizationId, jobId: job.id }, afterUnpublish);
      expect(afterUnpublish.calls).toHaveLength(0);
      expect(swept.deleted).toBeGreaterThan(0);
      expect(await chunksOf(job.id)).toHaveLength(0);

      await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, job.id));
      const restored = await reindexJob(t.db, { organizationId, jobId: job.id }, fakeEmbedder());
      expect(restored.inserted).toBeGreaterThan(0);
      expect((await chunksOf(job.id)).map((row) => row.section).sort()).toEqual([
        "description",
        "skills",
        "title",
      ]);
    });
  });
});

describe("degraded embedding responses fail loudly", () => {
  /** A degraded seam: returns the wrong number of vectors for N > 0 texts. */
  function degradedEmbedder(shift: number) {
    return async (texts: string[]): Promise<number[][]> => {
      const vectors = texts.map(embeddingFor);
      if (shift < 0) return vectors.slice(0, shift);
      return [...vectors, ...Array.from({ length: shift }, () => embeddingFor("extra"))];
    };
  }

  it("reindexJob: fewer vectors than requested throws ReindexEmbeddingUnavailableError and touches no rows", async () => {
    const job = await seedJob(posting());
    await reindexJob(t.db, { organizationId, jobId: job.id }, fakeEmbedder());
    const before = (await chunksOf(job.id)).map((row) => ({ id: row.id, text: row.text }));

    await t.db
      .update(jobs)
      .set({ posting: posting({ description: "A degraded description." }) })
      .where(eq(jobs.id, job.id));

    await expect(
      reindexJob(t.db, { organizationId, jobId: job.id }, { embed: degradedEmbedder(-1) }),
    ).rejects.toSatisfy(
      (error) =>
        error instanceof ReindexEmbeddingUnavailableError &&
        error.message ===
          "re-index embedding unavailable (degraded_response) — owner chunks cannot be updated",
    );

    const after = (await chunksOf(job.id)).map((row) => ({ id: row.id, text: row.text }));
    expect(after.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      before.sort((a, b) => a.id.localeCompare(b.id)),
    );
  });

  it("more vectors than requested is the same broken-provider signal", async () => {
    const person = await seedPerson(resume());
    await expect(
      reindexPerson(t.db, { personId: person.id }, { embed: degradedEmbedder(1) }),
    ).rejects.toBeInstanceOf(ReindexEmbeddingUnavailableError);
    expect(await chunksOf(person.id)).toHaveLength(0);
  });

  it("reindexJob: a provider refusal names its cause as one word, and nothing the provider or the document said reaches the message; no row is touched", async () => {
    const job = await seedJob(posting());
    await reindexJob(t.db, { organizationId, jobId: job.id }, fakeEmbedder());
    const before = (await chunksOf(job.id)).map((row) => ({ id: row.id, text: row.text }));

    const sent = "SENT-TEXT-MARKER a description only this posting holds.";
    await t.db
      .update(jobs)
      .set({ posting: posting({ description: sent }) })
      .where(eq(jobs.id, job.id));

    // The SDK's own error class, holding what it holds on a real refusal: the
    // provider's wording, the request URL and every text that was sent.
    const refusal = (texts: string[]) =>
      new APICallError({
        message: "PROVIDER-WORDING-MARKER the provider's own sentence",
        url: "https://api.openai.com/v1/embeddings",
        requestBodyValues: { input: texts },
        statusCode: 401,
        data: { error: { message: "PROVIDER-WORDING-MARKER", code: "invalid_api_key" } },
      });
    let cause: APICallError | undefined;
    const error: unknown = await reindexJob(
      t.db,
      { organizationId, jobId: job.id },
      {
        embed: (texts) => {
          cause = refusal(texts);
          return Promise.reject(cause);
        },
      },
    ).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(JSON.stringify(cause?.requestBodyValues)).toContain(sent);
    expect(error).toBeInstanceOf(ReindexEmbeddingUnavailableError);
    const { message, stack } = error as Error;
    expect(message).toBe(
      "re-index embedding unavailable (provider_401_invalid_api_key) — owner chunks cannot be updated",
    );
    expect((error as Error).cause).toBe(cause);
    for (const written of [message, stack ?? ""]) {
      expect(written).not.toContain("MARKER");
      expect(written).not.toContain("http");
    }

    const after = (await chunksOf(job.id)).map((row) => ({ id: row.id, text: row.text }));
    expect(after.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      before.sort((a, b) => a.id.localeCompare(b.id)),
    );
  });

  it("inter-phase document update still converges by skipping: texts phase 2 never saw are not an error", async () => {
    const person = await seedPerson(resume());
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());

    const v2 = "Summary version two.";
    const v3 = "Summary version three.";
    await t.db
      .update(persons)
      .set({
        resume: resume({ basics: { name: "Aiko Tanaka", label: "Backend Engineer", summary: v2 } }),
      })
      .where(eq(persons.id, person.id));

    // The embed call sits between phase 1 and phase 3 — updating the document
    // inside it recreates the "phase 3 wants texts phase 2 never saw" race.
    const embedded: string[][] = [];
    const embed = async (texts: string[]): Promise<number[][]> => {
      embedded.push(texts);
      await t.db
        .update(persons)
        .set({
          resume: resume({
            basics: { name: "Aiko Tanaka", label: "Backend Engineer", summary: v3 },
          }),
        })
        .where(eq(persons.id, person.id));
      return texts.map(embeddingFor);
    };

    const result = await reindexPerson(t.db, { personId: person.id }, { embed });

    // Phase 2 embedded v2; phase 3 wanted v3, skipped it, and still succeeded
    // (the update's own enqueued re-index converges the rest).
    expect(embedded).toEqual([[v2]]);
    expect(result.inserted).toBe(0);
    expect(result.deleted).toBe(1);
    const texts = (await chunksOf(person.id)).map((row) => row.text);
    expect(texts).not.toContain(SUMMARY);
    expect(texts).not.toContain(v3);
  });
});
