import {
  chunks as chunksTable,
  closeDb,
  countStaleEmbeddings,
  EMBEDDING_DIMENSIONS,
  jobs,
  occupations,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type EmbedTexts,
  ReindexEmbeddingUnavailableError,
  reindexJob,
  reindexPerson,
} from "@matchwire/rag";
import {
  type CandidateProfile,
  CANDIDATE_PROFILE_VERSION,
  candidateProfileSchema,
  JOB_POSTING_VERSION,
  type JobPosting,
  jobPostingSchema,
} from "@matchwire/schema";
import { asc, eq, sql } from "drizzle-orm";
import type { JobHelpers } from "graphile-worker";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeReembedAllTask, REEMBED_ALL_PAGE, REEMBED_ALL_TASK } from "./reembed-all";
import { classifyTask, enqueueOperatorTask } from "./scripts/run-task";
import { scheduleRows } from "./scripts/queue-shared";

function embeddingFor(text: string): number[] {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vector[hash % EMBEDDING_DIMENSIONS] = 1;
  return vector;
}

function fakeEmbedder() {
  const calls: string[][] = [];
  const embed: EmbedTexts = async (texts) => {
    calls.push(texts);
    return texts.map(embeddingFor);
  };
  return { embed, calls };
}

function fakeHelpers() {
  const addJob = vi.fn().mockResolvedValue(undefined);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { helpers: { addJob, logger } as unknown as JobHelpers, addJob, logger };
}

function resume(name: string): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name, summary: `${name} builds services.` },
    skills: [{ name: "TypeScript" }],
  });
}

function posting(title: string): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description: `${title} — build the pipeline.`,
    hiringOrganization: { name: "matchwire" },
  });
}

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
  await closeDb();
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
});

async function seedPerson(name: string, model: string) {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume(name) })
      .returning(),
  );
  await reindexPerson(t.db, { personId: person.id }, { embed: fakeEmbedder().embed, model });
  return person;
}

async function seedJob(title: string, model: string) {
  const job = first(
    await t.db
      .insert(jobs)
      .values({ organizationId, title, posting: posting(title), publishedAt: new Date() })
      .returning(),
  );
  await reindexJob(t.db, { organizationId, jobId: job.id }, { embed: fakeEmbedder().embed, model });
  return job;
}

async function seedOccupation(name: string, model: string | null) {
  return first(
    await t.db
      .insert(occupations)
      .values({
        nameEn: name,
        nameJa: name,
        nameZhHans: name,
        nameZhHant: name,
        normalizedAt: new Date(),
        ...(model === null
          ? {}
          : { embedding: embeddingFor(name), embeddingModel: model, embeddingDims: 1536 }),
      })
      .returning({ id: occupations.id }),
  ).id;
}

const CURRENT = { model: "embedder-b", dims: EMBEDDING_DIMENSIONS };

async function chunkModels() {
  return (
    await t.db
      .select({ ownerId: chunksTable.ownerId, model: chunksTable.embeddingModel })
      .from(chunksTable)
      .orderBy(asc(chunksTable.ownerId), asc(chunksTable.embeddingModel))
  ).map((row) => `${row.ownerId}:${row.model}`);
}

describe("rag:reembed_all against a real database (AC9)", () => {
  it("scope stale remakes every row another embedder made, leaves the current ones, reads 0/0 after, keeps occupation ids, and a second run embeds nothing", async () => {
    const oldPerson = await seedPerson("Old Person", "embedder-a");
    const newPerson = await seedPerson("New Person", "embedder-b");
    const oldJob = await seedJob("Old Job", "embedder-a");
    const newJob = await seedJob("New Job", "embedder-b");
    const oldOccupation = await seedOccupation("old occupation", "embedder-a");
    const newOccupation = await seedOccupation("new occupation", "embedder-b");
    const missingOccupation = await seedOccupation("missing occupation", null);
    const newPersonChunkIds = (
      await t.db
        .select({ id: chunksTable.id })
        .from(chunksTable)
        .where(eq(chunksTable.ownerId, newPerson.id))
    ).map((row) => row.id);
    // A resume of basics + summary + skills is 3 chunks, a posting of title +
    // description is 2 — 5 rows by embedder A.
    expect(await countStaleEmbeddings(t.db, CURRENT)).toEqual({ occupations: 1, chunks: 5 });

    const embedder = fakeEmbedder();
    const task = makeReembedAllTask({ db: () => t.db, embed: embedder.embed, model: "embedder-b" });
    const { helpers, logger } = fakeHelpers();

    await task({ scope: "stale" }, helpers);

    expect(await countStaleEmbeddings(t.db, CURRENT)).toEqual({ occupations: 0, chunks: 0 });
    expect(await chunkModels()).toEqual(
      [oldPerson.id, oldPerson.id, oldPerson.id]
        .concat([newPerson.id, newPerson.id, newPerson.id])
        .concat([oldJob.id, oldJob.id])
        .concat([newJob.id, newJob.id])
        .map((id) => `${id}:embedder-b`)
        .sort(),
    );
    // The current person's rows were kept as they were (same ids).
    expect(
      (
        await t.db
          .select({ id: chunksTable.id })
          .from(chunksTable)
          .where(eq(chunksTable.ownerId, newPerson.id))
      )
        .map((row) => row.id)
        .sort(),
    ).toEqual([...newPersonChunkIds].sort());
    // The occupation rows are the same rows, now all recorded under B — the
    // NULL one filled by the `missing` pass of the same night.
    const occupationRows = await t.db
      .select({ id: occupations.id, model: occupations.embeddingModel })
      .from(occupations)
      .orderBy(asc(occupations.id));
    expect(occupationRows).toEqual(
      [oldOccupation, newOccupation, missingOccupation]
        .sort()
        .map((id) => ({ id, model: "embedder-b" })),
    );
    // Person A's 3 texts and job A's 2 texts, the old occupation's document,
    // then the missing occupation's — nothing of the current rows.
    expect(embedder.calls.map((call) => call.length)).toEqual([3, 2, 1, 1]);
    expect(String(logger.info.mock.calls[0]?.[0])).toMatch(
      /^rag:reembed_all scope=stale model=embedder-b before=occ:1\/chunks:5 owners=2 ownersFailed=0 chunksInserted=5 chunksDeleted=5 occupations=2 after=occ:0\/chunks:0 seconds=\d+\.\d$/,
    );

    // Idempotent: the second run has nothing to embed.
    const again = fakeEmbedder();
    await makeReembedAllTask({ db: () => t.db, embed: again.embed, model: "embedder-b" })(
      { scope: "stale" },
      fakeHelpers().helpers,
    );
    expect(again.calls).toEqual([]);
  });

  it("scope all repairs missing skills and split characters even with current embeddings", async () => {
    const job = await seedJob("Engineer", CURRENT.model);
    const prefix = "あ".repeat(511);
    const suffix = "🚀新規事業";
    const updated = jobPostingSchema.parse({
      ...posting(job.title),
      description: prefix + suffix,
      skillRequirements: [
        { name: "TypeScript", necessity: "required" },
        { name: "Go", necessity: "preferred" },
      ],
    });
    // Leave the two existing chunks in place, as on a deployment with the old index.
    await t.db.update(jobs).set({ posting: updated }).where(eq(jobs.id, job.id));
    const readRows = () =>
      t.db
        .select({ section: chunksTable.section, text: chunksTable.text })
        .from(chunksTable)
        .where(eq(chunksTable.ownerId, job.id));
    const title = { section: "title", text: "Engineer @ matchwire" };
    expect(await readRows()).toEqual(
      expect.arrayContaining([
        title,
        { section: "description", text: posting(job.title).description },
      ]),
    );
    expect(await countStaleEmbeddings(t.db, CURRENT)).toEqual({ occupations: 0, chunks: 0 });

    const embedder = fakeEmbedder();
    await makeReembedAllTask({ db: () => t.db, embed: embedder.embed, model: CURRENT.model })(
      { scope: "all" },
      fakeHelpers().helpers,
    );

    const expected = [
      title,
      { section: "description", text: prefix },
      { section: "description", text: suffix },
      { section: "skills", text: "TypeScript\nGo" },
    ];
    const rows = await readRows();
    expect(rows).toHaveLength(expected.length);
    expect(rows).toEqual(expect.arrayContaining(expected));
    expect(embedder.calls.flat().sort()).toEqual(expected.map((row) => row.text).sort());
  });

  it("scope all remakes every row, the current ones included, and a ghost job's leftover rows are swept", async () => {
    const person = await seedPerson("Person", "embedder-b");
    const ghostJob = await seedJob("Ghost", "embedder-a");
    await t.db.delete(jobs).where(eq(jobs.id, ghostJob.id));
    const beforeIds = (await t.db.select({ id: chunksTable.id }).from(chunksTable)).map(
      (r) => r.id,
    );
    await seedOccupation("occupation", "embedder-b");

    const embedder = fakeEmbedder();
    const { helpers, logger } = fakeHelpers();
    await makeReembedAllTask({ db: () => t.db, embed: embedder.embed, model: "embedder-b" })(
      { scope: "all" },
      helpers,
    );

    const afterRows = await t.db
      .select({ id: chunksTable.id, ownerId: chunksTable.ownerId })
      .from(chunksTable);
    expect(afterRows.map((r) => r.ownerId)).toEqual([person.id, person.id, person.id]);
    expect(afterRows.some((r) => beforeIds.includes(r.id))).toBe(false);
    expect(embedder.calls.map((call) => call.length)).toEqual([3, 1]);
    expect(String(logger.info.mock.calls[0]?.[0])).toContain(
      "owners=2 ownersFailed=0 chunksInserted=3 chunksDeleted=5 occupations=1 after=occ:0/chunks:0",
    );
  });
});

describe("rag:reembed_all after an embedder outage", () => {
  /** The key is dead: every embedding call is refused. */
  const deadKey: EmbedTexts = async () => {
    throw new Error("401 invalid api key");
  };

  /** A person and a published job written while the key was dead — their re-index failed, so no row. */
  async function seedDuringOutage() {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: "Outage Person", resume: resume("Outage Person") })
        .returning(),
    );
    await expect(
      reindexPerson(t.db, { personId: person.id }, { embed: deadKey, model: "embedder-b" }),
    ).rejects.toBeInstanceOf(ReindexEmbeddingUnavailableError);
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Outage Job",
          posting: posting("Outage Job"),
          publishedAt: new Date(),
        })
        .returning(),
    );
    await expect(
      reindexJob(t.db, { organizationId, jobId: job.id }, { embed: deadKey, model: "embedder-b" }),
    ).rejects.toBeInstanceOf(ReindexEmbeddingUnavailableError);
    // A person who never wrote a profile, and a draft: neither has a row to make.
    const empty = first(
      await t.db
        .insert(persons)
        .values({
          name: "",
          resume: candidateProfileSchema.parse({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: {},
          }),
        })
        .returning(),
    );
    const draft = first(
      await t.db
        .insert(jobs)
        .values({ organizationId, title: "Draft", posting: posting("Draft") })
        .returning(),
    );
    return { person, job, empty, draft };
  }

  it.each(["stale", "all"] as const)(
    "scope %s puts the owners written while the key was dead into the index, passes the empty ones without an embedding call, and a second stale run embeds nothing",
    async (scope) => {
      const indexed = await seedPerson("Indexed Person", "embedder-b");
      const { person, job, empty, draft } = await seedDuringOutage();
      expect(await chunkModels()).toEqual(
        [indexed.id, indexed.id, indexed.id].map((id) => `${id}:embedder-b`),
      );

      const embedder = fakeEmbedder();
      const { helpers, logger } = fakeHelpers();
      await makeReembedAllTask({ db: () => t.db, embed: embedder.embed, model: "embedder-b" })(
        { scope },
        helpers,
      );

      const owners = new Set(
        (await t.db.select({ ownerId: chunksTable.ownerId }).from(chunksTable)).map(
          (row) => row.ownerId,
        ),
      );
      expect([...owners].sort()).toEqual([indexed.id, person.id, job.id].sort());
      expect(owners.has(empty.id)).toBe(false);
      expect(owners.has(draft.id)).toBe(false);
      // The draft is not walked: the outage person, the empty person and the
      // outage job (and, under `all`, the indexed person).
      expect(String(logger.info.mock.calls[0]?.[0])).toContain(
        `owners=${scope === "all" ? 4 : 3} ownersFailed=0`,
      );
      // Every call embeds the texts of an owner that has a document: the
      // outage person's 3, the outage job's 2 (and, under `all`, the indexed
      // person's 3 again) — never an empty call for the empty person.
      expect(embedder.calls.every((call) => call.length > 0)).toBe(true);
      expect(embedder.calls.map((call) => call.length).sort()).toEqual(
        (scope === "all" ? [3, 3, 2] : [3, 2]).sort(),
      );

      const again = fakeEmbedder();
      await makeReembedAllTask({ db: () => t.db, embed: again.embed, model: "embedder-b" })(
        { scope: "stale" },
        fakeHelpers().helpers,
      );
      expect(again.calls).toEqual([]);
    },
  );

  it("the walk of owners with no row pages past one page and ends", async () => {
    const empty = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: {},
    });
    await t.db
      .insert(persons)
      .values(Array.from({ length: REEMBED_ALL_PAGE + 1 }, () => ({ name: "", resume: empty })));
    const embedder = fakeEmbedder();
    const { helpers, logger } = fakeHelpers();
    await makeReembedAllTask({ db: () => t.db, embed: embedder.embed, model: "embedder-b" })(
      { scope: "stale" },
      helpers,
    );
    expect(String(logger.info.mock.calls[0]?.[0])).toContain(
      `owners=${REEMBED_ALL_PAGE + 1} ownersFailed=0`,
    );
    expect(embedder.calls).toEqual([]);
  });
});

describe("the operator's enqueue (AC12)", () => {
  async function queuedJobs() {
    // The public view carries no payload; the private table does.
    const result = await t.db.execute(
      sql`SELECT t.identifier AS task, j.payload, j.priority, j.max_attempts, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks t ON t.id = j.task_id
          ORDER BY t.identifier`,
    );
    return result.rows;
  }

  it("run-task lands one rag:reembed_all row with the maintenance band, 3 attempts and its dedupe key; a wrong scope never reaches the queue; a second enqueue folds", async () => {
    const target = classifyTask(REEMBED_ALL_TASK, await scheduleRows());
    if (target?.kind !== "operator") throw new Error("rag:reembed_all is not an operator task");

    await expect(
      enqueueOperatorTask(t.db, REEMBED_ALL_TASK, target.entry, { scope: "x" }),
    ).rejects.toThrow();
    expect(await queuedJobs()).toEqual([]);

    await enqueueOperatorTask(t.db, REEMBED_ALL_TASK, target.entry, { scope: "stale" });
    await enqueueOperatorTask(t.db, REEMBED_ALL_TASK, target.entry, { scope: "stale" });
    expect(await queuedJobs()).toEqual([
      {
        task: REEMBED_ALL_TASK,
        payload: { scope: "stale" },
        priority: 20,
        max_attempts: 3,
        key: "rag:reembed_all",
      },
    ]);
  });
});
