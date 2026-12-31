import { randomUUID } from "node:crypto";
import {
  chunks as chunksTable,
  EMBEDDING_DIMENSIONS,
  impressions,
  jobVersions,
  jobs,
  type MatchRankingRow,
  organizations,
  persons,
  profileVersions,
  readForwardRankings,
  withTransaction,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  type CandidateProfile,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { EMBEDDING_MODEL } from "./embed";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetBm25CapabilityCache } from "./bm25-capability";
import { retrieveOwnerRankings } from "./match";
import {
  MATCH_PRECOMPUTE_DEPTH,
  MATCH_PRECOMPUTE_RANKER_VERSION,
  MATCH_PRECOMPUTE_RANKER_VERSION_DENSE,
  recomputeMatchesForOwner,
} from "./match-precompute";
import { reindexJob, reindexPerson } from "./reindex";
import { deterministicEmbedding, deterministicEmbedTexts } from "./testing/deterministic-embedding";
import {
  createDenseOnlyTestDb,
  goldenMatchCases,
  seedGoldenCorpus,
} from "./testing/golden-retrieval/run";
import { precomputeAllForTest } from "./testing/precompute-all";

/**
 * The precompute engine against a real database: the owner's stored chunks
 * through the real retrieve (hybrid on the default harness, dense-only on a
 * clone with pg_search dropped), the real fuse, and the real
 * `match_rankings` writer — read back through `readForwardRankings`.
 */

const SKILL_VERBATIM = "React/Next.js, TypeScript";
const SUMMARY_VERBATIM = "Builds resilient services.";

function resume(name = "Aiko Tanaka"): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name, label: "Backend Developer", summary: SUMMARY_VERBATIM },
    work: [{ name: "Acme", position: "Developer", summary: "Owned the billing pipeline." }],
    skills: [{ name: SKILL_VERBATIM }],
  });
}

/** Shares the person's skills and summary verbatim (dense and lexical evidence). */
function matchedPosting(title = "Frontend Craftsperson"): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description: SUMMARY_VERBATIM,
    hiringOrganization: { name: "matchwire" },
    skills: [SKILL_VERBATIM],
  });
}

const embed = { embed: deterministicEmbedTexts };

let t: TestDb;
let organizationId: string;

async function seedPerson(db: TestDb, doc: CandidateProfile) {
  const person = first(
    await db.db
      .insert(persons)
      .values({ name: doc.basics.name ?? "", resume: doc })
      .returning(),
  );
  await reindexPerson(db.db, { personId: person.id }, embed);
  return person;
}

async function seedJob(db: TestDb, doc: JobPosting, organization: string) {
  const job = first(
    await db.db
      .insert(jobs)
      .values({
        organizationId: organization,
        title: doc.title,
        posting: doc,
        publishedAt: new Date(),
      })
      .returning(),
  );
  await reindexJob(db.db, { organizationId: organization, jobId: job.id }, embed);
  return job;
}

/** A stored row minus the generated identity — the comparable part. */
function comparable(row: MatchRankingRow) {
  const { id: _id, ...rest } = row;
  return rest;
}

/** Every stored row without `id`, `organization_id` and the timestamps, in one fixed order. */
async function allRowsComparable(db: TestDb) {
  const rows = await db.db.execute(sql`
    SELECT direction, person_id, job_id, rank, forward_score, fused_score, ranking_count,
           retrievers, sections, profile_version, job_version, ranker_version
    FROM match_rankings ORDER BY direction, person_id, job_id, rank
  `);
  return rows.rows;
}

describe("recomputeMatchesForOwner (hybrid harness)", () => {
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(async () => {
    await t.drop();
  });
  beforeEach(async () => {
    resetBm25CapabilityCache();
    await truncateAll(t.db);
    organizationId = first(
      await t.db.insert(organizations).values({ name: "organization" }).returning(),
    ).id;
  });

  it("stores a person's forward table at the depth: 100 rows, ranks 0..99, hybrid ids, compute-time version pins", async () => {
    const person = await seedPerson(t, resume());
    const jobIds: string[] = [];
    for (let i = 0; i < MATCH_PRECOMPUTE_DEPTH + 5; i++) {
      jobIds.push((await seedJob(t, matchedPosting(`Role ${i}`), organizationId)).id);
    }
    // Version pins: the owner's latest profile version, a pinned job's latest
    // version; jobs without a version row pin null.
    await t.db.insert(profileVersions).values([
      { personId: person.id, version: 1, resume: resume() },
      { personId: person.id, version: 3, resume: resume() },
    ]);
    // Ten jobs carry two version rows each (latest = i + 4); the other 95
    // carry none. At most 5 jobs fall past the depth, so both kinds are in
    // the stored table.
    const versionByJob = new Map<string, number>();
    for (const [i, jobId] of jobIds.slice(0, 10).entries()) {
      const latestVersion = i + 4;
      await t.db.insert(jobVersions).values([
        { organizationId, jobId, version: 1, posting: matchedPosting() },
        { organizationId, jobId, version: latestVersion, posting: matchedPosting() },
      ]);
      versionByJob.set(jobId, latestVersion);
    }

    const result = await recomputeMatchesForOwner(t.db, {
      ownerType: "person",
      ownerId: person.id,
    });
    const rows = await readForwardRankings(t.db, {
      direction: "person_to_job",
      sourceId: person.id,
    });

    expect(rows).toHaveLength(MATCH_PRECOMPUTE_DEPTH);
    expect(result.rows).toBe(MATCH_PRECOMPUTE_DEPTH);
    expect(rows.map((row) => row.rank)).toEqual(Array.from({ length: 100 }, (_, i) => i));
    for (const row of rows) {
      expect(row.direction).toBe("person_to_job");
      expect(row.personId).toBe(person.id);
      expect(jobIds).toContain(row.jobId);
      expect(row.organizationId).toBe(organizationId);
      expect(row.forwardScore).toBeGreaterThan(0);
      expect(row.forwardScore).toBeLessThanOrEqual(1);
      expect(row.fusedScore).toBeGreaterThan(0);
      expect(row.retrievers).toEqual(["dense", "bm25"]);
      expect(row.rankerVersion).toBe(MATCH_PRECOMPUTE_RANKER_VERSION);
      expect(row.sections.length).toBeGreaterThanOrEqual(1);
      expect(row.sections.length).toBeLessThanOrEqual(5);
      expect(row.profileVersion).toBe(3);
      expect(row.jobVersion).toBe(versionByJob.get(row.jobId) ?? null);
    }
    // Both pin shapes are really present in the stored table.
    expect(rows.filter((row) => row.jobVersion !== null).length).toBeGreaterThanOrEqual(5);
    expect(rows.some((row) => row.jobVersion === null)).toBe(true);
    // Fused order is the stored order.
    const fused = rows.map((row) => row.fusedScore);
    expect([...fused].sort((a, b) => b - a)).toEqual(fused);
  });

  it("stores a job's forward table as the mirror: persons as counterparts, the job's version on every row, each person's profile version", async () => {
    const job = await seedJob(t, matchedPosting(), organizationId);
    const personIds: string[] = [];
    for (let i = 0; i < 7; i++) {
      personIds.push((await seedPerson(t, resume(`Person ${i}`))).id);
    }
    const versionedPerson = personIds[2] ?? "";
    await t.db
      .insert(profileVersions)
      .values([{ personId: versionedPerson, version: 5, resume: resume() }]);
    await t.db
      .insert(jobVersions)
      .values([{ organizationId, jobId: job.id, version: 9, posting: matchedPosting() }]);

    const result = await recomputeMatchesForOwner(t.db, { ownerType: "job", ownerId: job.id });
    const rows = await readForwardRankings(t.db, { direction: "job_to_person", sourceId: job.id });

    expect(rows).toHaveLength(7);
    expect(result).toEqual({ rows: 7, counterpartIds: rows.map((row) => row.personId) });
    expect(rows.map((row) => row.rank)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    for (const row of rows) {
      expect(row.direction).toBe("job_to_person");
      expect(row.jobId).toBe(job.id);
      expect(personIds).toContain(row.personId);
      expect(row.organizationId).toBe(organizationId);
      expect(row.retrievers).toEqual(["dense", "bm25"]);
      expect(row.rankerVersion).toBe(MATCH_PRECOMPUTE_RANKER_VERSION);
      expect(row.jobVersion).toBe(9);
      expect(row.profileVersion).toBe(row.personId === versionedPerson ? 5 : null);
    }
  });

  it("writes ZERO impressions: one seeded exposure row stays exactly one after both directions recompute", async () => {
    const person = await seedPerson(t, resume());
    const job = await seedJob(t, matchedPosting(), organizationId);
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: person.subjectToken, jobId: job.id },
    );
    expect(await t.db.select().from(impressions)).toHaveLength(1);

    await recomputeMatchesForOwner(t.db, { ownerType: "person", ownerId: person.id });
    await recomputeMatchesForOwner(t.db, { ownerType: "job", ownerId: job.id });

    // Both tables were really written…
    expect(
      await readForwardRankings(t.db, { direction: "person_to_job", sourceId: person.id }),
    ).toHaveLength(1);
    expect(
      await readForwardRankings(t.db, { direction: "job_to_person", sourceId: job.id }),
    ).toHaveLength(1);
    // …and the exposure log is unchanged: not 0 (the seed is there), not 2.
    expect(await t.db.select().from(impressions)).toHaveLength(1);
  });

  it("is idempotent: the same owner twice under a fixed clock leaves the same row set (minus id), same count", async () => {
    const person = await seedPerson(t, resume());
    for (let i = 0; i < 4; i++) await seedJob(t, matchedPosting(`Role ${i}`), organizationId);
    const now = () => new Date("2026-08-23T01:02:03Z");
    const owner = { ownerType: "person", ownerId: person.id } as const;

    const firstRun = await recomputeMatchesForOwner(t.db, owner, { now });
    const firstRows = await readForwardRankings(t.db, {
      direction: "person_to_job",
      sourceId: person.id,
    });
    const secondRun = await recomputeMatchesForOwner(t.db, owner, { now });
    const secondRows = await readForwardRankings(t.db, {
      direction: "person_to_job",
      sourceId: person.id,
    });

    expect(firstRows).toHaveLength(4);
    expect(secondRun).toEqual(firstRun);
    expect(secondRows.map(comparable)).toEqual(firstRows.map(comparable));
    expect(firstRows.every((row) => row.computedAt.getTime() === now().getTime())).toBe(true);
    // The replace really replaced: the ids are new rows, not the old ones kept.
    expect(secondRows.map((row) => row.id)).not.toEqual(firstRows.map((row) => row.id));
  });

  it("an owner whose chunks are gone has its table dropped and reports {rows: 0, counterpartIds: []}", async () => {
    const person = await seedPerson(t, resume());
    const job = await seedJob(t, matchedPosting(), organizationId);
    await recomputeMatchesForOwner(t.db, { ownerType: "job", ownerId: job.id });
    expect(
      await readForwardRankings(t.db, { direction: "job_to_person", sourceId: job.id }),
    ).toHaveLength(1);

    // The job converges to zero chunks (what unpublish → reindex does).
    await t.db
      .delete(chunksTable)
      .where(and(eq(chunksTable.ownerType, "job"), eq(chunksTable.ownerId, job.id)));
    const result = await recomputeMatchesForOwner(t.db, { ownerType: "job", ownerId: job.id });

    expect(result).toEqual({ rows: 0, counterpartIds: [] });
    expect(
      await readForwardRankings(t.db, { direction: "job_to_person", sourceId: job.id }),
    ).toEqual([]);
    // Once the job's chunks are gone, the person's recompute finds nothing
    // on the other side either — its table empties through the same route.
    await recomputeMatchesForOwner(t.db, { ownerType: "person", ownerId: person.id });
    expect(
      await readForwardRankings(t.db, { direction: "person_to_job", sourceId: person.id }),
    ).toEqual([]);
  });

  it("an owner whose rows another embedder made is 'no chunks': its table is dropped until the rebuild reaches it", async () => {
    const person = await seedPerson(t, resume());
    const job = await seedJob(t, matchedPosting(), organizationId);
    await recomputeMatchesForOwner(t.db, { ownerType: "person", ownerId: person.id });
    expect(
      await readForwardRankings(t.db, { direction: "person_to_job", sourceId: person.id }),
    ).toHaveLength(1);

    // The embedder changed under the person: the rows exist, in another space.
    await t.db
      .update(chunksTable)
      .set({ embeddingModel: "embedder-before" })
      .where(and(eq(chunksTable.ownerType, "person"), eq(chunksTable.ownerId, person.id)));
    const result = await recomputeMatchesForOwner(t.db, {
      ownerType: "person",
      ownerId: person.id,
    });
    expect(result).toEqual({ rows: 0, counterpartIds: [] });
    expect(
      await readForwardRankings(t.db, { direction: "person_to_job", sourceId: person.id }),
    ).toEqual([]);
    // The job's side still ranks the person: the dense pool leaves the stale
    // rows out, BM25 does not know embedders — the hybrid fuse keeps them
    // reachable by their words (spec §6: BM25 is unchanged).
    const jobSide = await recomputeMatchesForOwner(t.db, { ownerType: "job", ownerId: job.id });
    expect(jobSide.counterpartIds).toEqual([person.id]);
  });

  it("an owner with chunks but no counterpart chunks empties its table (same route, zero rows)", async () => {
    const person = await seedPerson(t, resume());
    const job = await seedJob(t, matchedPosting(), organizationId);
    await recomputeMatchesForOwner(t.db, { ownerType: "person", ownerId: person.id });
    expect(
      await readForwardRankings(t.db, { direction: "person_to_job", sourceId: person.id }),
    ).toHaveLength(1);

    await t.db
      .delete(chunksTable)
      .where(and(eq(chunksTable.ownerType, "job"), eq(chunksTable.ownerId, job.id)));
    const result = await recomputeMatchesForOwner(t.db, {
      ownerType: "person",
      ownerId: person.id,
    });

    expect(result).toEqual({ rows: 0, counterpartIds: [] });
    expect(
      await readForwardRankings(t.db, { direction: "person_to_job", sourceId: person.id }),
    ).toEqual([]);
  });

  it("returns the counterparts in the stored rank order", async () => {
    const person = await seedPerson(t, resume());
    for (let i = 0; i < 6; i++) await seedJob(t, matchedPosting(`Role ${i}`), organizationId);

    const result = await recomputeMatchesForOwner(t.db, {
      ownerType: "person",
      ownerId: person.id,
    });
    const rows = await readForwardRankings(t.db, {
      direction: "person_to_job",
      sourceId: person.id,
    });

    expect(rows).toHaveLength(6);
    expect(result.counterpartIds).toEqual(rows.map((row) => row.jobId));
    expect(result.rows).toBe(6);
  });

  it("drops a counterpart that ranks but no longer exists as a row: the recompute succeeds, the id is absent, ranks stay gapless", async () => {
    const person = await seedPerson(t, resume());
    for (let i = 0; i < 3; i++) await seedJob(t, matchedPosting(`Role ${i}`), organizationId);
    // A stale chunk for a job that has no row (chunks carry no FK): a
    // job-source chunk, so the ghost enters the retrieve pool (pinned below).
    const ghostJobId = randomUUID();
    await t.db.insert(chunksTable).values({
      ownerType: "job",
      ownerId: ghostJobId,
      source: "job",
      section: "skills",
      text: SKILL_VERBATIM,
      embedding: deterministicEmbedding(SKILL_VERBATIM),
      embeddingModel: EMBEDDING_MODEL,
      embeddingDims: EMBEDDING_DIMENSIONS,
    });

    // Anti-vacuity: the ghost really enters the retrieve the engine runs —
    // the same owner chunks through the same retrieve rank it — so the
    // absence asserted below is the drop's doing, not the embedding's.
    const ranked = await withTransaction(t.db, async (tx) => {
      const ownerChunks = await tx
        .select({ text: chunksTable.text, embedding: chunksTable.embedding })
        .from(chunksTable)
        .where(and(eq(chunksTable.ownerType, "person"), eq(chunksTable.ownerId, person.id)));
      return (await retrieveOwnerRankings(tx, ownerChunks, "job", 100, true)).rankings.flat();
    });
    expect(ranked).toContain(ghostJobId);

    const result = await recomputeMatchesForOwner(t.db, {
      ownerType: "person",
      ownerId: person.id,
    });
    const rows = await readForwardRankings(t.db, {
      direction: "person_to_job",
      sourceId: person.id,
    });

    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.rank)).toEqual([0, 1, 2]);
    expect(rows.map((row) => row.jobId)).not.toContain(ghostJobId);
    expect(result.counterpartIds).not.toContain(ghostJobId);
    expect(result.counterpartIds).toEqual(rows.map((row) => row.jobId));
  });

  it("a job whose row is gone while its chunks linger: the writer's RangeError propagates (never a silent success)", async () => {
    await seedPerson(t, resume());
    const ghostJobId = randomUUID();
    await t.db.insert(chunksTable).values({
      ownerType: "job",
      ownerId: ghostJobId,
      source: "job",
      section: "skills",
      text: SKILL_VERBATIM,
      embedding: deterministicEmbedding(SKILL_VERBATIM),
      embeddingModel: EMBEDDING_MODEL,
      embeddingDims: EMBEDDING_DIMENSIONS,
    });
    await expect(
      recomputeMatchesForOwner(t.db, { ownerType: "job", ownerId: ghostJobId }),
    ).rejects.toThrow(/does not exist/);
  });
});

describe("recomputeMatchesForOwner (capability modes)", () => {
  let dense: TestDb;
  let hybrid: TestDb;
  let statements: string[];
  let denseSpy: ReturnType<typeof drizzle>;
  let hybridSpy: ReturnType<typeof drizzle>;

  beforeAll(async () => {
    dense = await createDenseOnlyTestDb();
    hybrid = await createTestDb();
    const logger = { logQuery: (query: string) => void statements.push(query) };
    denseSpy = drizzle(dense.pool, { logger });
    hybridSpy = drizzle(hybrid.pool, { logger });
  });
  afterAll(async () => {
    await dense.drop();
    await hybrid.drop();
  });
  beforeEach(async () => {
    resetBm25CapabilityCache();
    statements = [];
    await truncateAll(dense.db);
    await truncateAll(hybrid.db);
  });

  it("dense-only: rows carry the dense ranker id and ['dense'], and no `@@@` statement is ever sent", async () => {
    const organization = first(
      await dense.db.insert(organizations).values({ name: "dense-org" }).returning(),
    ).id;
    const person = await seedPerson(dense, resume());
    await seedJob(dense, matchedPosting(), organization);

    await recomputeMatchesForOwner(denseSpy, { ownerType: "person", ownerId: person.id });
    const rows = await readForwardRankings(dense.db, {
      direction: "person_to_job",
      sourceId: person.id,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]?.rankerVersion).toBe(MATCH_PRECOMPUTE_RANKER_VERSION_DENSE);
    expect(rows[0]?.retrievers).toEqual(["dense"]);
    // The spy saw the engine's statements (a vacuous spy proves nothing)…
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.some((statement) => statement.includes("match_rankings"))).toBe(true);
    // …and none of them was a BM25 statement.
    expect(statements.filter((statement) => statement.includes("@@@"))).toEqual([]);
  });

  it("hybrid: rows carry the hybrid ranker id and the BM25 retrieve really ran", async () => {
    const organization = first(
      await hybrid.db.insert(organizations).values({ name: "hybrid-org" }).returning(),
    ).id;
    const person = await seedPerson(hybrid, resume());
    await seedJob(hybrid, matchedPosting(), organization);

    await recomputeMatchesForOwner(hybridSpy, { ownerType: "person", ownerId: person.id });
    const rows = await readForwardRankings(hybrid.db, {
      direction: "person_to_job",
      sourceId: person.id,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]?.rankerVersion).toBe(MATCH_PRECOMPUTE_RANKER_VERSION);
    expect(rows[0]?.retrievers).toEqual(["dense", "bm25"]);
    expect(statements.some((statement) => statement.includes("@@@"))).toBe(true);
  });

  it.each([
    ["dense-only", 0, () => dense, () => denseSpy],
    ["hybrid", 1, () => hybrid, () => hybridSpy],
  ] as const)(
    "%s: one owner's retrieve is ONE dense LATERAL statement, not one per chunk (and %d BM25 statement)",
    async (_mode, bm25StatementCount, harness, spy) => {
      const h = harness();
      const organization = first(
        await h.db.insert(organizations).values({ name: "statement-count" }).returning(),
      ).id;
      const person = await seedPerson(h, resume());
      await seedJob(h, matchedPosting(), organization);
      // Anti-vacuity: the owner has SEVERAL chunks, so one statement per chunk
      // would issue that many `<=>` statements.
      const ownerChunks = await h.db
        .select({ id: chunksTable.id })
        .from(chunksTable)
        .where(and(eq(chunksTable.ownerType, "person"), eq(chunksTable.ownerId, person.id)));
      expect(ownerChunks.length).toBeGreaterThanOrEqual(2);

      await recomputeMatchesForOwner(spy(), { ownerType: "person", ownerId: person.id });

      const denseStatements = statements.filter((statement) => statement.includes("<=>"));
      expect(denseStatements).toHaveLength(1);
      expect(denseStatements[0]).toContain("unnest(");
      expect(denseStatements[0]).toContain("::vector[]");
      const bm25 = statements.filter((statement) => statement.includes("@@@"));
      expect(bm25).toHaveLength(bm25StatementCount);
      for (const statement of bm25) expect(statement).toContain("unnest(");
    },
  );
});

describe("precomputeAllForTest over the golden corpus", () => {
  for (const mode of ["hybrid", "dense-only"] as const) {
    describe(mode, () => {
      let golden: TestDb;
      let seeded: Awaited<ReturnType<typeof seedGoldenCorpus>>;

      beforeAll(async () => {
        golden = mode === "hybrid" ? await createTestDb() : await createDenseOnlyTestDb();
        seeded = await seedGoldenCorpus(golden);
      });
      afterAll(async () => {
        await golden.drop();
      });

      it("covers every owner with chunks, lands every golden case's relevant refs in the query's stored table, and is stable across a second run", async () => {
        resetBm25CapabilityCache();
        const owners = await golden.db
          .selectDistinct({ ownerType: chunksTable.ownerType, ownerId: chunksTable.ownerId })
          .from(chunksTable);
        // Anti-vacuity: the corpus really has both owner types.
        expect(owners.some((owner) => owner.ownerType === "person")).toBe(true);
        expect(owners.some((owner) => owner.ownerType === "job")).toBe(true);

        const run = await precomputeAllForTest(golden.db);
        expect(run.owners).toBe(owners.length);
        expect(run.rows).toBeGreaterThan(0);

        const expectedRanker =
          mode === "hybrid"
            ? MATCH_PRECOMPUTE_RANKER_VERSION
            : MATCH_PRECOMPUTE_RANKER_VERSION_DENSE;
        expect(goldenMatchCases.length).toBeGreaterThan(0);
        for (const goldenCase of goldenMatchCases) {
          if (goldenCase.direction === "person->jobs") {
            const sourceId = seeded.personIdByRef.get(goldenCase.queryRef) ?? "";
            const rows = await readForwardRankings(golden.db, {
              direction: "person_to_job",
              sourceId,
            });
            expect(rows.length).toBeLessThanOrEqual(MATCH_PRECOMPUTE_DEPTH);
            const stored = rows.map((row) => row.jobId);
            for (const ref of goldenCase.relevantRefs) {
              expect(stored, `${goldenCase.id}: ${ref}`).toContain(seeded.jobIdByRef.get(ref));
            }
            for (const row of rows) expect(row.rankerVersion).toBe(expectedRanker);
          } else {
            const sourceId = seeded.jobIdByRef.get(goldenCase.queryRef) ?? "";
            const rows = await readForwardRankings(golden.db, {
              direction: "job_to_person",
              sourceId,
            });
            expect(rows.length).toBeLessThanOrEqual(MATCH_PRECOMPUTE_DEPTH);
            const stored = rows.map((row) => row.personId);
            for (const ref of goldenCase.relevantRefs) {
              expect(stored, `${goldenCase.id}: ${ref}`).toContain(seeded.personIdByRef.get(ref));
            }
            for (const row of rows) expect(row.rankerVersion).toBe(expectedRanker);
          }
        }

        // A second full run over the same database leaves the same row set
        // (minus id and computedAt).
        const before = await allRowsComparable(golden);
        const again = await precomputeAllForTest(golden.db);
        expect(again).toEqual(run);
        expect(await allRowsComparable(golden)).toEqual(before);
      });
    });
  }
});
