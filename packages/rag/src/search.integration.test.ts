import { createHash } from "node:crypto";
import {
  chunks,
  closeDb,
  EMBEDDING_DIMENSIONS,
  grantConsent,
  impressions,
  jobs,
  organizations,
  persons,
  withdrawConsent,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import { asc } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bm25Search } from "./bm25";
import { EMBEDDING_MODEL } from "./embed";
import { hybridSearch } from "./hybrid";
import { SEARCH_RANKER_VERSION, search, searchByEmbedding } from "./search";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * Retrieval over chunks is service-global (the single shared marketplace):
 * every retrieval path returns the whole corpus's chunks best-first,
 * independent of which DisclosureContext the caller carries.
 *
 * The search lane uses `withTransaction` reads and distinct-owner impressions at the
 * return boundary (exposure-or-fail, ADR-0072), person owners logged as
 * `subject_token` (ADR-0064), unresolvable owners dropped from the return. Job
 * hits belong to published jobs that recruit (ADR-0082, ADR-0234).
 */

const { queryEmbedding, offAxisEmbedding } = vi.hoisted(() => {
  const unit = (axis: number) => Array.from({ length: 1536 }, (_, i) => (i === axis ? 1 : 0));
  return { queryEmbedding: unit(0), offAxisEmbedding: unit(1) };
});

// The embedder is an external service; retrieval + scoping stay real.
vi.mock("./embed", () => ({
  EMBEDDING_MODEL: "fake-model",
  embedTexts: async (texts: string[]) => texts.map(() => queryEmbedding),
}));

let t: TestDb;
let orgA: string;
let orgB: string;
let personA: { id: string; subjectToken: string };
let personB: { id: string; subjectToken: string };
let chunkA: string;

const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TEXT = "senior rust engineer at matchwire";
const NOW = new Date("2026-07-11T00:00:00Z");

async function seedPerson(name: string) {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  );
}

async function seedJob(organizationId: string, publishedAt: Date | null): Promise<string> {
  const title = "Role";
  const posting = {
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description: TEXT,
    hiringOrganization: { name: "matchwire" },
  };
  return first(
    await t.db.insert(jobs).values({ organizationId, title, posting, publishedAt }).returning(),
  ).id;
}

function chunkRow(owner: { type: "person" | "job"; id: string }, embedding: number[], text = TEXT) {
  return {
    ownerType: owner.type,
    ownerId: owner.id,
    source: owner.type === "person" ? ("resume" as const) : ("job" as const),
    section: "summary",
    text,
    embedding,
    embeddingModel: EMBEDDING_MODEL,
    embeddingDims: EMBEDDING_DIMENSIONS,
  };
}

async function storedImpressions() {
  return await t.db.select().from(impressions).orderBy(asc(impressions.rank));
}

beforeAll(async () => {
  t = await createTestDb();
  // hybridSearch's getDb() builds its client lazily from DATABASE_URL — point
  // it at the cloned per-file database BEFORE the first retrieval call.
  process.env.DATABASE_URL = t.url;
});
afterAll(async () => {
  // End the rag-side cached pool before force-dropping the cloned database.
  await closeDb();
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  orgA = first(await t.db.insert(organizations).values({ name: "organization A" }).returning()).id;
  orgB = first(await t.db.insert(organizations).values({ name: "organization B" }).returning()).id;
  personA = await seedPerson("Person A");
  personB = await seedPerson("Person B");
  // These suites assert retrieval/exposure mechanics, not the disclosure
  // fold: open both persons to both organizations so the ADR-0200 fold
  // (its own describe below) never hides the mechanics under test.
  for (const person of [personA, personB]) {
    for (const org of [orgA, orgB]) {
      await grantConsent(t.db, {
        personId: person.id,
        actorPersonId: person.id,
        granteeOrganizationId: org,
        level: "full",
      });
    }
  }
  // Person A's chunk is off the query axis; person B has no chunk here — the
  // service-global retrieval suite seeds B's perfectly-matching chunk itself.
  chunkA = first(
    await t.db
      .insert(chunks)
      .values(chunkRow({ type: "person", id: personA.id }, offAxisEmbedding))
      .returning(),
  ).id;
});

describe("service-global retrieval (single shared marketplace)", () => {
  let chunkB: string;
  beforeEach(async () => {
    // Person B's chunk matches the query perfectly, so best-first ranking
    // puts it ahead of person A's off-axis chunk.
    chunkB = first(
      await t.db
        .insert(chunks)
        .values(chunkRow({ type: "person", id: personB.id }, queryEmbedding))
        .returning(),
    ).id;
  });

  it("searchByEmbedding returns the whole corpus's chunks best-first", async () => {
    const hits = await searchByEmbedding(
      t.db,
      { organizationId: orgA },
      { embedding: queryEmbedding },
    );
    expect(hits.map((h) => h.id)).toEqual([chunkB, chunkA]);
  });

  it("search returns the whole corpus's chunks best-first", async () => {
    const hits = await search(
      t.db,
      { organizationId: orgA },
      {
        query: "senior rust engineer",
        viewerToken: VIEWER,
      },
    );
    expect(hits.map((h) => h.id)).toEqual([chunkB, chunkA]);
  });

  it("bm25Search returns the whole corpus's matching chunks", async () => {
    const hits = await bm25Search("rust", { organizationId: orgA });
    expect(hits.map((h) => h.id).sort()).toEqual([chunkA, chunkB].sort());
  });

  it("hybridSearch returns the whole corpus's chunks best-first", async () => {
    const hits = await hybridSearch("rust", { organizationId: orgA });
    expect(hits.map((h) => h.id)).toEqual([chunkB, chunkA]);
  });

  it("every context sees the same global corpus", async () => {
    const underA = await searchByEmbedding(
      t.db,
      { organizationId: orgA },
      { embedding: queryEmbedding },
    );
    const underB = await searchByEmbedding(
      t.db,
      { organizationId: orgB },
      { embedding: queryEmbedding },
    );
    expect(underB.map((h) => h.id)).toEqual(underA.map((h) => h.id));
  });
});

describe("jobs in the results are published jobs that recruit", () => {
  let offered: string[];
  beforeEach(async () => {
    offered = [await seedJob(orgA, NOW), await seedJob(orgB, NOW)];
    const unpublished = await seedJob(orgA, null);
    const withoutJobRow = crypto.randomUUID();
    const stopped: string[] = [];
    for (const state of STOPPED_STATES) {
      const jobId = await seedJob(orgB, NOW);
      await setRecruitmentForTest(t.db, { organizationId: orgB, jobId }, state);
      stopped.push(jobId);
    }
    // The jobs on offer match the query less well than the other owners.
    const lessAligned = queryEmbedding.map((v, i) => (i === 2 ? 0.5 : v));
    await t.db
      .insert(chunks)
      .values([
        ...[unpublished, withoutJobRow, ...stopped].flatMap((id) =>
          Array.from({ length: 3 }, () => chunkRow({ type: "job", id }, queryEmbedding)),
        ),
        ...offered.map((id) => chunkRow({ type: "job", id }, lessAligned)),
      ]);
    const stored = await t.db.select({ ownerId: chunks.ownerId }).from(chunks);
    expect(new Set(stored.map((row) => row.ownerId))).toEqual(
      new Set([personA.id, unpublished, withoutJobRow, ...stopped, ...offered]),
    );
  });

  it.each(["job", undefined] as const)(
    "search (source %s) fills its limit with jobs on offer and logs exactly those",
    async (source) => {
      // The caller's own organization owns the unpublished job.
      const hits = await search(
        t.db,
        { organizationId: orgA },
        { query: TEXT, viewerToken: VIEWER, limit: 2, ...(source !== undefined && { source }) },
      );
      expect(hits.map((hit) => hit.ownerId).sort()).toEqual([...offered].sort());
      expect((await storedImpressions()).map((row) => row.itemRef)).toEqual(
        hits.map((hit) => hit.ownerId),
      );
    },
  );

  it("hybridSearch returns jobs on offer only", async () => {
    const hits = await hybridSearch("rust", { organizationId: orgA }, { source: "job", limit: 20 });
    expect(hits.map((hit) => hit.ownerId).sort()).toEqual([...offered].sort());
  });
});

describe("exposure-or-fail impressions at the return boundary", () => {
  it("logs ONE impression per distinct owner: person as subject_token, job as id, best chunk's rank/score", async () => {
    // A second, better-matching chunk for person A plus a job owner: 3 hits,
    // 2 owners → exactly 2 rows.
    await t.db
      .insert(chunks)
      .values(chunkRow({ type: "person", id: personA.id }, queryEmbedding, "rust chunk"));
    const jobId = await seedJob(orgA, NOW);
    const jobEmbedding = queryEmbedding.map((v, i) => (i === 0 ? 0.9 : i === 2 ? 0.1 : v));
    await t.db.insert(chunks).values(chunkRow({ type: "job", id: jobId }, jobEmbedding));

    const hits = await search(
      t.db,
      { organizationId: orgA },
      { query: "rust", viewerToken: VIEWER, surface: "test:search" },
      { now: () => NOW },
    );

    // Best-first: person A's aligned chunk, then the job's, then the off-axis one.
    expect(hits.map((hit) => hit.ownerId)).toEqual([personA.id, jobId, personA.id]);

    const logged = await storedImpressions();
    expect(logged).toHaveLength(2);
    const setHash = createHash("sha256")
      .update([personA.subjectToken, jobId].join("\n"))
      .digest("hex");
    expect(logged[0]).toMatchObject({
      organizationId: orgA,
      viewerToken: VIEWER,
      itemKind: "person",
      itemRef: personA.subjectToken, // never persons.id (ADR-0064)
      surface: "test:search",
      rank: 0,
      setHash,
      rankerVersion: SEARCH_RANKER_VERSION,
      provenance: "observed",
      occurredAt: NOW,
    });
    expect(logged[0]?.score).toBeCloseTo(hits[0]?.similarity ?? Number.NaN, 5);
    expect(logged[1]).toMatchObject({
      organizationId: orgA,
      itemKind: "job",
      itemRef: jobId,
      rank: 1,
      setHash,
    });
  });

  it("an empty result logs nothing", async () => {
    // Empty the (global) corpus: retrieval is not scoped by context.
    await t.db.delete(chunks);
    expect(
      await search(t.db, { organizationId: orgA }, { query: "rust", viewerToken: VIEWER }),
    ).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);
  });

  it("drops chunks whose person owner has no persons row: returned set = logged set", async () => {
    // An orphan chunk that outranks everything — a deleted-person race.
    await t.db
      .insert(chunks)
      .values(chunkRow({ type: "person", id: crypto.randomUUID() }, queryEmbedding));

    const hits = await search(
      t.db,
      { organizationId: orgA },
      {
        query: "rust",
        viewerToken: VIEWER,
      },
    );

    // Only person A's resolvable chunk comes back, re-ranked to the top.
    expect(hits.map((hit) => hit.id)).toEqual([chunkA]);
    const logged = await storedImpressions();
    expect(logged.map((row) => [row.itemKind, row.itemRef, row.rank])).toEqual([
      ["person", personA.subjectToken, 0],
    ]);
  });

  it("a failing impressions write fails the whole call and persists nothing (exposure-or-fail)", async () => {
    await expect(
      search(
        t.db,
        { organizationId: orgA },
        { query: "rust", viewerToken: VIEWER },
        {
          recordImpressions: async () => {
            throw new Error("impressions unavailable");
          },
        },
      ),
    ).rejects.toThrow("impressions unavailable");
    expect(await storedImpressions()).toHaveLength(0);
  });
});

describe("the consent fold on person hits (ADR-0200 / ADR-0067 rule 4)", () => {
  const grant = (personId: string, level: "anonymous" | "full") =>
    grantConsent(t.db, {
      personId,
      actorPersonId: personId,
      granteeOrganizationId: orgA,
      level,
    });

  it("drops a below-full owner's hits whole — before the exposure write — and full opens them; withdrawal closes again", async () => {
    // A fresh person with NO grant: the harness's baseline grants must not
    // reach this fixture.
    const folded = await seedPerson("Fold Person");
    await t.db.insert(chunks).values(chunkRow({ type: "person", id: folded.id }, queryEmbedding));

    // No grant: the hit itself drops (hidden, never degraded), and its
    // exposure is never logged — the logged set stays the returned set.
    const closed = await search(
      t.db,
      { organizationId: orgA },
      { query: TEXT, viewerToken: VIEWER, source: "resume" },
    );
    expect(closed.map((hit) => hit.ownerId)).not.toContain(folded.id);
    expect((await storedImpressions()).map((row) => row.itemRef)).not.toContain(
      folded.subjectToken,
    );

    // An anonymous grant is below full: still dropped (snippets are
    // full-granularity free text).
    await grant(folded.id, "anonymous");
    expect(
      (
        await search(
          t.db,
          { organizationId: orgA },
          { query: TEXT, viewerToken: VIEWER, source: "resume" },
        )
      ).map((hit) => hit.ownerId),
    ).not.toContain(folded.id);

    await grant(folded.id, "full");
    const opened = await search(
      t.db,
      { organizationId: orgA },
      { query: TEXT, viewerToken: VIEWER, source: "resume" },
    );
    expect(opened[0]?.ownerId).toBe(folded.id);
    expect((await storedImpressions()).length).toBeGreaterThan(0);

    await withdrawConsent(t.db, {
      personId: folded.id,
      actorPersonId: folded.id,
      granteeOrganizationId: orgA,
    });
    const closedAgain = await search(
      t.db,
      { organizationId: orgA },
      { query: TEXT, viewerToken: VIEWER, source: "resume" },
    );
    expect(closedAgain.map((hit) => hit.ownerId)).not.toContain(folded.id);
  });
});
