import { randomUUID } from "node:crypto";
import {
  chunks as chunksTable,
  closeDb,
  EMBEDDING_DIMENSIONS,
  jobs,
  organizations,
  persons,
  readForwardRankings,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  EMBEDDING_MODEL,
  type EmbedTexts,
  MATCH_RECOMPUTE_FANOUT,
  type MatchOwner,
  reindexJob,
  reindexPerson,
} from "@matchwire/rag";
import {
  type CandidateProfile,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { type JobHelpers, makeWorkerUtils, runOnce } from "graphile-worker";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootstrapMatchRecompute,
  MATCH_RECOMPUTE_ALL_PAGE,
  MATCH_RECOMPUTE_ALL_TASK,
  MATCH_RECOMPUTE_BOOTSTRAP_JOB_KEY,
  MATCH_RECOMPUTE_OWNER_TASK,
  makeMatchRecomputeOwnerTask,
  recomputeAllMatches,
  shouldBootstrapMatchRecompute,
} from "./match-recompute";
import { taskList } from "./tasks";
import { expectQueueDrained } from "./testing/queue-drain";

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

function tokenBucket(token: string) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const bucket = hash % EMBEDDING_DIMENSIONS;
  return bucket;
}

/**
 * A deterministic, keyless embedding with GRADED similarity (the shape of
 * `@matchwire/rag`'s test-only `deterministicEmbedding`, which does not leave
 * that package): hashed bag-of-words over the column's buckets, L2-normalized.
 */
function embeddingFor(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  let sumSquares = 0;
  for (const token of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const bucket = tokenBucket(token);
    const previous = vector[bucket] ?? 0;
    sumSquares += 2 * previous + 1;
    vector[bucket] = previous + 1;
  }
  if (sumSquares === 0) {
    vector[0] = 1;
    return vector;
  }
  const norm = Math.sqrt(sumSquares);
  return vector.map((value) => value / norm);
}
const embed: EmbedTexts = async (texts) => texts.map(embeddingFor);

let t: TestDb;
let organizationId: string;
let savedDatabaseUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  savedDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
});
afterAll(async () => {
  if (savedDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = savedDatabaseUrl;
  }
  // No pool may outlive the database drop.
  await closeDb();
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  // `truncateAll` leaves the graphile schema alone.
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
});

async function seedPerson(doc: CandidateProfile, options: { index?: boolean } = {}) {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: doc.basics.name ?? "", resume: doc })
      .returning(),
  );
  if (options.index !== false) await reindexPerson(t.db, { personId: person.id }, { embed });
  return person;
}

async function seedJob(doc: JobPosting, options: { published?: boolean } = {}) {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: doc.title,
        posting: doc,
        publishedAt: options.published === false ? null : new Date(),
      })
      .returning(),
  );
  // A draft converges to zero chunks through the same pipeline.
  await reindexJob(t.db, { organizationId, jobId: job.id }, { embed });
  return job;
}

/** A lingering job-source chunk for a job that has no row (chunks carry no FK). */
async function plantGhostJobChunk(): Promise<string> {
  const ghostJobId = randomUUID();
  await t.db.insert(chunksTable).values({
    ownerType: "job",
    ownerId: ghostJobId,
    source: "job",
    section: "skills",
    text: SKILL_VERBATIM,
    embedding: embeddingFor(SKILL_VERBATIM),
    embeddingModel: EMBEDDING_MODEL,
    embeddingDims: EMBEDDING_DIMENSIONS,
  });
  return ghostJobId;
}

function fakeHelpers() {
  const addJob = vi.fn().mockResolvedValue(undefined);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { helpers: { addJob, logger } as unknown as JobHelpers, addJob, logger };
}

const forward = (owner: MatchOwner) =>
  readForwardRankings(t.db, {
    direction: owner.ownerType === "person" ? "person_to_job" : "job_to_person",
    sourceId: owner.ownerId,
  });

/** Every stored row minus `id`, in (direction, source, rank) order. */
async function allRowsComparable() {
  const rows = await t.db.execute(sql`
    SELECT direction, person_id, job_id, rank, forward_score, fused_score, ranking_count,
           retrievers, sections, profile_version, job_version, ranker_version, computed_at
    FROM match_rankings ORDER BY direction, person_id, job_id, rank
  `);
  return rows.rows;
}

async function queuedJobs(): Promise<Array<{ task: string; key: string | null }>> {
  const result = await t.db.execute(
    sql`SELECT task_identifier AS task, key FROM graphile_worker.jobs ORDER BY id`,
  );
  return result.rows as Array<{ task: string; key: string | null }>;
}

describe("match:recompute_owner fan-out with the real engine", () => {
  it("fans out to the stored table's EVERY row — 25 sharing counterparts, all 25 in rank order — and the second hop warms their tables without fanning out again", async () => {
    const person = await seedPerson(resume());
    // Below the stored depth on purpose: fan-out ≡ depth, so a
    // sub-depth table must reach ALL its rows, and seeding past 100 owners
    // would only re-prove the slice the unit lane already pins.
    const counterpartCount = 25;
    expect(counterpartCount).toBeLessThan(MATCH_RECOMPUTE_FANOUT);
    for (let i = 0; i < counterpartCount; i++) {
      await seedJob(matchedPosting(`Role ${i}`));
    }
    const task = makeMatchRecomputeOwnerTask({ db: () => t.db });
    const { helpers, addJob } = fakeHelpers();

    await task({ ownerType: "person", ownerId: person.id, fanOut: true }, helpers);

    const stored = await forward({ ownerType: "person", ownerId: person.id });
    // All 25 really ranked, and every stored row fans out.
    expect(stored).toHaveLength(counterpartCount);
    expect(addJob).toHaveBeenCalledTimes(counterpartCount);
    const payloads = addJob.mock.calls.map(
      (call) => call[1] as { ownerType: string; ownerId: string; fanOut: boolean },
    );
    expect(payloads.map((payload) => payload.ownerId)).toEqual(stored.map((row) => row.jobId));
    for (const [i, call] of addJob.mock.calls.entries()) {
      expect(call[0]).toBe(MATCH_RECOMPUTE_OWNER_TASK);
      expect(payloads[i]).toEqual({
        ownerType: "job",
        ownerId: payloads[i]?.ownerId,
        fanOut: false,
      });
      expect(call[2]).toEqual({
        jobKey: `match:recompute:job:${payloads[i]?.ownerId}`,
        maxAttempts: 3,
        priority: 10,
      });
    }

    // The second hop: run each enqueued payload through the same body — the
    // counterpart's table grows and NOTHING is enqueued (no recursion).
    for (const payload of payloads) {
      const hop = fakeHelpers();
      await task(payload, hop.helpers);
      expect(hop.addJob).not.toHaveBeenCalled();
      const rows = await forward({ ownerType: "job", ownerId: payload.ownerId });
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.map((row) => row.personId)).toContain(person.id);
    }
  });
});

describe("recomputeAllMatches (AC3)", () => {
  it("visits every owner with chunks — persons then jobs — and leaves owners without chunks alone (AC3-a)", async () => {
    const indexed = [await seedPerson(resume("P0")), await seedPerson(resume("P1"))];
    // Never indexed: no chunks, so not visited.
    const unindexedPerson = await seedPerson(resume("P2"), { index: false });
    const publishedJobs = [
      await seedJob(matchedPosting("J0")),
      await seedJob(matchedPosting("J1")),
      await seedJob(matchedPosting("J2")),
    ];
    // A draft converges to zero chunks in the reindex pipeline — not visited.
    const draftJob = await seedJob(matchedPosting("Draft"), { published: false });

    const result = await recomputeAllMatches(t.db);

    expect(result).toMatchObject({ persons: 2, jobs: 3, failed: 0 });
    let rowCount = 0;
    for (const person of indexed) {
      const table = await forward({ ownerType: "person", ownerId: person.id });
      expect(table.length).toBeGreaterThanOrEqual(1);
      rowCount += table.length;
    }
    for (const job of publishedJobs) {
      const table = await forward({ ownerType: "job", ownerId: job.id });
      expect(table.length).toBeGreaterThanOrEqual(1);
      rowCount += table.length;
    }
    // `rows` is both directions summed.
    expect(result.rows).toBe(rowCount);
    expect(await forward({ ownerType: "person", ownerId: unindexedPerson.id })).toEqual([]);
    expect(await forward({ ownerType: "job", ownerId: draftJob.id })).toEqual([]);
  });

  it("is idempotent under a fixed clock: the same tree twice leaves the same row set minus id (AC3-b)", async () => {
    await seedPerson(resume("P0"));
    await seedPerson(resume("P1"));
    for (let i = 0; i < 3; i++) await seedJob(matchedPosting(`J${i}`));
    const now = () => new Date("2026-08-01T00:00:00Z");

    const firstRun = await recomputeAllMatches(t.db, { now });
    const firstRows = await allRowsComparable();
    const secondRun = await recomputeAllMatches(t.db, { now });
    const secondRows = await allRowsComparable();

    expect(firstRun).toEqual(secondRun);
    expect(firstRows.length).toBeGreaterThan(0);
    expect(secondRows).toEqual(firstRows);
  });

  it("one owner's failure is counted and reported, and the walk goes on to everyone else (AC3-c)", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    const ghostJobId = await plantGhostJobChunk();
    const onOwnerError = vi.fn();

    const result = await recomputeAllMatches(t.db, { onOwnerError });

    expect(result).toMatchObject({ persons: 1, jobs: 2, failed: 1 });
    expect(onOwnerError).toHaveBeenCalledTimes(1);
    expect(onOwnerError.mock.calls[0]?.[0]).toEqual({ ownerType: "job", ownerId: ghostJobId });
    expect(onOwnerError.mock.calls[0]?.[1]).toBeInstanceOf(RangeError);
    // The others were computed — the ghost stopped nothing.
    expect(
      (await forward({ ownerType: "person", ownerId: person.id })).length,
    ).toBeGreaterThanOrEqual(1);
    expect((await forward({ ownerType: "job", ownerId: job.id })).length).toBeGreaterThanOrEqual(1);
  });

  it("walks more owners than one keyset page, each exactly once, persons before jobs (AC3-d)", async () => {
    // Owners are distinct (owner_type, owner_id) of `chunks`; the engine is a
    // fake here (the walk, not the ranking, is under test), so no person rows
    // are needed — and two chunks per owner prove the DISTINCT.
    const personIds = Array.from({ length: MATCH_RECOMPUTE_ALL_PAGE + 5 }, () => randomUUID());
    const jobIds = [randomUUID(), randomUUID()];
    const vector = embeddingFor(SKILL_VERBATIM);
    const rows = [
      ...personIds.map((id) => ["person", id] as const),
      ...jobIds.map((id) => ["job", id] as const),
    ].flatMap(([ownerType, ownerId]) =>
      ["skills", "summary"].map((section) => ({
        ownerType,
        ownerId,
        source: ownerType === "person" ? ("resume" as const) : ("job" as const),
        section,
        text: SKILL_VERBATIM,
        embedding: vector,
        embeddingModel: EMBEDDING_MODEL,
        embeddingDims: EMBEDDING_DIMENSIONS,
      })),
    );
    await t.db.insert(chunksTable).values(rows);
    const visited: MatchOwner[] = [];
    const recompute = vi.fn(async (_db, owner: MatchOwner) => {
      visited.push(owner);
      return { rows: 0, counterpartIds: [] };
    });

    const result = await recomputeAllMatches(t.db, { recompute });

    expect(result).toEqual({ persons: personIds.length, jobs: 2, rows: 0, failed: 0 });
    expect(visited).toHaveLength(personIds.length + 2);
    const visitedPersons = visited.filter((owner) => owner.ownerType === "person");
    expect(new Set(visitedPersons.map((owner) => owner.ownerId))).toEqual(new Set(personIds));
    expect(visitedPersons).toHaveLength(personIds.length);
    // Persons first, then jobs.
    expect(visited.slice(-2).map((owner) => owner.ownerType)).toEqual(["job", "job"]);
    expect(new Set(visited.slice(-2).map((owner) => owner.ownerId))).toEqual(new Set(jobIds));
  });
});

describe("match:recompute_all wiring and a real worker pass (AC4-c)", () => {
  it("the production taskList consumes a match:recompute_owner add_job row and the owner's table appears", async () => {
    const person = await seedPerson(resume());
    await seedJob(matchedPosting());
    const payload = { ownerType: "person", ownerId: person.id, fanOut: false };
    await t.db.execute(
      sql`SELECT graphile_worker.add_job(${MATCH_RECOMPUTE_OWNER_TASK}, payload := ${JSON.stringify(payload)}::json)`,
    );
    expect(await queuedJobs()).toEqual([{ task: MATCH_RECOMPUTE_OWNER_TASK, key: null }]);

    await runOnce({ connectionString: t.url, concurrency: 1 }, taskList);

    expect(
      (await forward({ ownerType: "person", ownerId: person.id })).length,
    ).toBeGreaterThanOrEqual(1);
    await expectQueueDrained(t.db);
  });
});

describe("bootstrap (AC5)", () => {
  it("shouldBootstrapMatchRecompute: table empty × chunks → true; table non-empty → false; chunks 0 → false (AC5-a)", async () => {
    // Table empty × chunks 0.
    expect(await shouldBootstrapMatchRecompute(t.db)).toBe(false);
    const person = await seedPerson(resume());
    await seedJob(matchedPosting());
    // Table empty × chunks present.
    expect(await shouldBootstrapMatchRecompute(t.db)).toBe(true);
    // Table non-empty (the engine's one row) × chunks present.
    await recomputeAllMatches(t.db);
    expect(
      (await forward({ ownerType: "person", ownerId: person.id })).length,
    ).toBeGreaterThanOrEqual(1);
    expect(await shouldBootstrapMatchRecompute(t.db)).toBe(false);
    // Table non-empty × chunks 0.
    await t.db.delete(chunksTable);
    expect(await shouldBootstrapMatchRecompute(t.db)).toBe(false);
  });

  it("bootstrapMatchRecompute through the real addJob twice enqueues ONE deduped match:recompute_all; none when the predicate is false (AC5-b)", async () => {
    const utils = await makeWorkerUtils({ connectionString: t.url });
    try {
      // Predicate false: nothing indexed.
      expect(await bootstrapMatchRecompute({ db: t.db, addJob: utils.addJob })).toEqual({
        enqueued: false,
      });
      expect(await queuedJobs()).toEqual([]);

      await seedPerson(resume());
      const logger = { info: vi.fn() };
      expect(await bootstrapMatchRecompute({ db: t.db, addJob: utils.addJob, logger })).toEqual({
        enqueued: true,
      });
      expect(await bootstrapMatchRecompute({ db: t.db, addJob: utils.addJob, logger })).toEqual({
        enqueued: true,
      });
      expect(logger.info).toHaveBeenCalledTimes(2);
      // Two enqueues, one row under the bootstrap key.
      expect(await queuedJobs()).toEqual([
        { task: MATCH_RECOMPUTE_ALL_TASK, key: MATCH_RECOMPUTE_BOOTSTRAP_JOB_KEY },
      ]);
      // A pending row is folded by `replace` AND `unsafe_dedupe` alike, so the
      // discriminating case is a RUNNING walk: lock the row as a worker would
      // and bootstrap again — `unsafe_dedupe` adds nothing, where `replace`
      // would strip the key off the running row and stack a second walk.
      await t.db.execute(
        sql`UPDATE graphile_worker._private_jobs SET locked_at = now(), locked_by = 'test-worker' WHERE key = ${MATCH_RECOMPUTE_BOOTSTRAP_JOB_KEY}`,
      );
      expect(await bootstrapMatchRecompute({ db: t.db, addJob: utils.addJob, logger })).toEqual({
        enqueued: true,
      });
      expect(await queuedJobs()).toEqual([
        { task: MATCH_RECOMPUTE_ALL_TASK, key: MATCH_RECOMPUTE_BOOTSTRAP_JOB_KEY },
      ]);
    } finally {
      await utils.release();
    }
  });
});
