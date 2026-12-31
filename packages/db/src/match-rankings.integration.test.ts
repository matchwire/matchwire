import type { CandidateProfile, MatchRankingRowInput } from "@matchwire/schema";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  deleteMatchRankingsForSource,
  hasMatchRankingsForSource,
  type MatchRankingRow,
  type MatchRankingsFreshness,
  matchRankingsFreshness,
  readForwardRankings,
  readReverseStandings,
  replaceMatchRankings,
} from "./match-rankings";
import { jobs, matchRankings, organizations, persons } from "./schema";
import { createTestDb, first, seedJob, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
});

async function seedPerson(name: string) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as CandidateProfile,
      })
      .returning(),
  ).id;
}

const computedAt = new Date("2026-01-01T00:00:00Z");

/** One well-formed row for `counterpartId` at `rank`; overrides reach the row. */
function row(
  counterpartId: string,
  rank: number,
  overrides: Partial<MatchRankingRowInput> = {},
): MatchRankingRowInput {
  return {
    counterpartId,
    rank,
    forwardScore: 1 / (rank + 1),
    fusedScore: 0.1 / (rank + 1),
    rankingCount: 2,
    retrievers: ["dense", "bm25"],
    sections: [{ section: "skills", weight: 0.05, snippet: `evidence for rank ${rank}` }],
    profileVersion: null,
    jobVersion: 1,
    rankerVersion: "content-rrf-v1",
    computedAt,
    ...overrides,
  };
}

/** The comparable face of a stored row — everything but the surrogate id. */
const comparable = ({ id: _id, ...rest }: MatchRankingRow) => rest;

describe("replaceMatchRankings", () => {
  it("is atomic: a foreign-key failure on the last row leaves the previous three rows standing (AC4-a)", async () => {
    const job = await seedJob(t.db, organizationId);
    const people = await Promise.all(["a", "b", "c"].map(seedPerson));
    const source = { direction: "job_to_person", sourceId: job } as const;
    await replaceMatchRankings(
      t.db,
      source,
      people.map((personId, rank) => row(personId, rank)),
    );
    const before = (await readForwardRankings(t.db, source)).map(comparable);
    expect(before).toHaveLength(3);

    const more = await Promise.all(["d"].map(seedPerson));
    const ghost = randomUUID(); // a valid UUID that names no person
    // The rejection must be the database's foreign-key violation (23503) from
    // INSIDE the transaction — not a pre-transaction RangeError — or the test
    // would not be exercising the rollback at all.
    await expect(
      replaceMatchRankings(t.db, source, [
        ...people.map((personId, rank) => row(personId, rank)),
        row(more[0] ?? "", 3),
        row(ghost, 4),
      ]),
    ).rejects.toMatchObject({ cause: { code: "23503" } });

    expect((await readForwardRankings(t.db, source)).map(comparable)).toEqual(before);
  });

  it("is idempotent: the same five rows twice leave the same row set, count 5 (AC4-b)", async () => {
    const person = await seedPerson("seeker");
    const jobIds = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => seedJob(t.db, organizationId, { title: `job ${n}` })),
    );
    const source = { direction: "person_to_job", sourceId: person } as const;
    const rows = jobIds.map((jobId, rank) => row(jobId, rank));

    expect(await replaceMatchRankings(t.db, source, rows)).toEqual({ replaced: 5 });
    const once = (await readForwardRankings(t.db, source)).map(comparable);
    expect(await replaceMatchRankings(t.db, source, rows)).toEqual({ replaced: 5 });
    const twice = (await readForwardRankings(t.db, source)).map(comparable);

    expect(twice).toEqual(once);
    expect(twice).toHaveLength(5);
    expect(await t.db.select({ id: matchRankings.id }).from(matchRankings)).toHaveLength(5);
  });

  it("drops a counterpart that fell out of the ranking and empties the table on [] (replace, not upsert)", async () => {
    const person = await seedPerson("seeker");
    const [j1, j2, j3] = await Promise.all(
      [1, 2, 3].map((n) => seedJob(t.db, organizationId, { title: `job ${n}` })),
    );
    const source = { direction: "person_to_job", sourceId: person } as const;
    await replaceMatchRankings(t.db, source, [
      row(j1 ?? "", 0),
      row(j2 ?? "", 1),
      row(j3 ?? "", 2),
    ]);
    await replaceMatchRankings(t.db, source, [row(j3 ?? "", 0), row(j1 ?? "", 1)]);
    expect((await readForwardRankings(t.db, source)).map((r) => [r.jobId, r.rank])).toEqual([
      [j3, 0],
      [j1, 1],
    ]);
    expect(await replaceMatchRankings(t.db, source, [])).toEqual({ replaced: 0 });
    expect(await readForwardRankings(t.db, source)).toEqual([]);
  });

  it("writes nothing on a Zod-invalid row, a non-permutation rank set, a duplicate counterpart, or an unknown job (AC4-c)", async () => {
    const person = await seedPerson("seeker");
    const [j1, j2] = await Promise.all(
      [1, 2].map((n) => seedJob(t.db, organizationId, { title: `job ${n}` })),
    );
    const source = { direction: "person_to_job", sourceId: person } as const;
    await replaceMatchRankings(t.db, source, [row(j1 ?? "", 0), row(j2 ?? "", 1)]);
    const before = (await readForwardRankings(t.db, source)).map(comparable);
    expect(before).toHaveLength(2);

    const attempts: Array<[string, MatchRankingRowInput[], RegExp?]> = [
      ["zod: forwardScore 1.01", [row(j1 ?? "", 0, { forwardScore: 1.01 })]],
      ["zod: rank -1", [row(j1 ?? "", -1)]],
      ["zod: retrievers []", [row(j1 ?? "", 0, { retrievers: [] })]],
      [
        "zod: 161-char snippet",
        [
          row(j1 ?? "", 0, {
            sections: [{ section: "skills", weight: 0.1, snippet: "x".repeat(161) }],
          }),
        ],
      ],
      ["ranks not a permutation (gap)", [row(j1 ?? "", 0), row(j2 ?? "", 2)]],
      ["ranks not a permutation (tie)", [row(j1 ?? "", 0), row(j2 ?? "", 0)]],
      ["duplicate counterpart", [row(j1 ?? "", 0), row(j1 ?? "", 1)], /appears more than once/],
      // The reason is pinned: without the case fold this would still reject
      // (as "job … does not exist" or a UNIQUE violation), so a bare reject
      // would not tell the fold apart from its absence.
      [
        "duplicate counterpart (upper-cased spelling)",
        [row(j1 ?? "", 0), row((j1 ?? "").toUpperCase(), 1)],
        /appears more than once/,
      ],
      ["unknown job", [row(j1 ?? "", 0), row(randomUUID(), 1)]],
    ];
    for (const [label, rows, reason] of attempts) {
      await expect(replaceMatchRankings(t.db, source, rows), label).rejects.toThrow(reason);
      expect((await readForwardRankings(t.db, source)).map(comparable), label).toEqual(before);
    }
  });

  it("stamps organization_id with the row's job's owner in both directions, never a caller value (AC4-d)", async () => {
    const person = await seedPerson("seeker");
    const ownJob = await seedJob(t.db, organizationId, { title: "own" });
    const otherJob = await seedJob(t.db, otherOrganizationId, { title: "other" });

    // person → jobs: two jobs from two organizations on one person's table.
    await replaceMatchRankings(t.db, { direction: "person_to_job", sourceId: person }, [
      row(ownJob, 0),
      row(otherJob, 1),
    ]);
    const forward = await readForwardRankings(t.db, {
      direction: "person_to_job",
      sourceId: person,
    });
    expect(forward.map((r) => [r.jobId, r.organizationId])).toEqual([
      [ownJob, organizationId],
      [otherJob, otherOrganizationId],
    ]);

    // job → persons: the job's own organization on every row.
    const other = await seedPerson("other seeker");
    await replaceMatchRankings(t.db, { direction: "job_to_person", sourceId: otherJob }, [
      row(person, 0),
      row(other, 1),
    ]);
    const reverse = await readForwardRankings(t.db, {
      direction: "job_to_person",
      sourceId: otherJob,
    });
    expect(reverse.map((r) => r.organizationId)).toEqual([
      otherOrganizationId,
      otherOrganizationId,
    ]);

    // And the same fact read straight off the table against jobs.organization_id.
    const joined = await t.db
      .select({ stamped: matchRankings.organizationId, owner: jobs.organizationId })
      .from(matchRankings)
      .innerJoin(jobs, eq(jobs.id, matchRankings.jobId));
    expect(joined).toHaveLength(4);
    for (const pair of joined) expect(pair.stamped).toBe(pair.owner);
  });

  it("accepts an upper-cased spelling of a real id and stores the canonical form", async () => {
    const person = await seedPerson("seeker");
    const job = await seedJob(t.db, organizationId);
    await replaceMatchRankings(
      t.db,
      { direction: "person_to_job", sourceId: person.toUpperCase() },
      [row(job.toUpperCase(), 0)],
    );
    const read = await readForwardRankings(t.db, { direction: "person_to_job", sourceId: person });
    expect(read.map((r) => [r.personId, r.jobId])).toEqual([[person, job]]);
  });
});

describe("readForwardRankings / readReverseStandings / deleteMatchRankingsForSource", () => {
  it("returns the forward table in rank order even when inserted in reverse (AC5-a)", async () => {
    const person = await seedPerson("seeker");
    const jobIds = await Promise.all(
      [1, 2, 3].map((n) => seedJob(t.db, organizationId, { title: `job ${n}` })),
    );
    const source = { direction: "person_to_job", sourceId: person } as const;
    const rows = jobIds.map((jobId, rank) => row(jobId, rank)).reverse();
    await replaceMatchRankings(t.db, source, rows);
    const read = await readForwardRankings(t.db, source);
    expect(read.map((r) => r.rank)).toEqual([0, 1, 2]);
    expect(read.map((r) => r.jobId)).toEqual(jobIds);
    // The stored evidence comes back parsed, not as raw JSON.
    expect(read[0]?.sections).toEqual([
      { section: "skills", weight: 0.05, snippet: "evidence for rank 0" },
    ]);
    expect(read[0]?.retrievers).toEqual(["dense", "bm25"]);
    expect(read[0]?.computedAt).toEqual(computedAt);
  });

  it("hasMatchRankingsForSource: false before a table exists, true once one row is stored, false again after the delete — per direction", async () => {
    const person = await seedPerson("seeker");
    const jobId = await seedJob(t.db, organizationId, { title: "job" });
    const source = { direction: "person_to_job", sourceId: person } as const;
    expect(await hasMatchRankingsForSource(t.db, source)).toBe(false);
    await replaceMatchRankings(t.db, source, [row(jobId, 0)]);
    expect(await hasMatchRankingsForSource(t.db, source)).toBe(true);
    // The other direction of the same id is another table.
    expect(
      await hasMatchRankingsForSource(t.db, { direction: "job_to_person", sourceId: jobId }),
    ).toBe(false);
    await deleteMatchRankingsForSource(t.db, source);
    expect(await hasMatchRankingsForSource(t.db, source)).toBe(false);
    await expect(
      hasMatchRankingsForSource(t.db, { direction: "person_to_job", sourceId: "not-a-uuid" }),
    ).rejects.toBeInstanceOf(RangeError);
  });

  it("reverse standings: of three counterparts, only the two whose tables rank the source come back; [] → [] (AC5-b)", async () => {
    const person = await seedPerson("seeker");
    const [j1, j2, j3] = await Promise.all(
      [1, 2, 3].map((n) => seedJob(t.db, organizationId, { title: `job ${n}` })),
    );
    const bystander = await seedPerson("bystander");
    // j1 ranks the person first, j3 ranks them second behind the bystander, j2 does not rank them at all.
    await replaceMatchRankings(t.db, { direction: "job_to_person", sourceId: j1 ?? "" }, [
      row(person, 0),
    ]);
    await replaceMatchRankings(t.db, { direction: "job_to_person", sourceId: j2 ?? "" }, [
      row(bystander, 0),
    ]);
    await replaceMatchRankings(t.db, { direction: "job_to_person", sourceId: j3 ?? "" }, [
      row(bystander, 0),
      row(person, 1),
    ]);

    const standings = await readReverseStandings(t.db, {
      direction: "person_to_job",
      sourceId: person,
      counterpartIds: [j1 ?? "", j2 ?? "", j3 ?? ""],
    });
    expect(standings.map((r) => [r.jobId, r.rank, r.direction])).toEqual([
      [j1, 0, "job_to_person"],
      [j3, 1, "job_to_person"],
    ]);
    expect(
      await readReverseStandings(t.db, {
        direction: "person_to_job",
        sourceId: person,
        counterpartIds: [],
      }),
    ).toEqual([]);
    // A malformed counterpart id is refused like the writer refuses it — never silently dropped.
    await expect(
      readReverseStandings(t.db, {
        direction: "person_to_job",
        sourceId: person,
        counterpartIds: [j1 ?? "", "not-a-uuid"],
      }),
    ).rejects.toThrow(RangeError);

    // The mirror: a job asking where it stands in two persons' tables.
    await replaceMatchRankings(t.db, { direction: "person_to_job", sourceId: person }, [
      row(j2 ?? "", 0),
    ]);
    const jobStandings = await readReverseStandings(t.db, {
      direction: "job_to_person",
      sourceId: j2 ?? "",
      counterpartIds: [person, bystander],
    });
    expect(jobStandings.map((r) => [r.personId, r.rank, r.direction])).toEqual([
      [person, 0, "person_to_job"],
    ]);
  });

  it("deletes the named direction of the named source only; the other direction's rows stay (AC5-c)", async () => {
    const person = await seedPerson("seeker");
    const job = await seedJob(t.db, organizationId);
    await replaceMatchRankings(t.db, { direction: "person_to_job", sourceId: person }, [
      row(job, 0),
    ]);
    await replaceMatchRankings(t.db, { direction: "job_to_person", sourceId: job }, [
      row(person, 0),
    ]);
    expect(
      await deleteMatchRankingsForSource(t.db, { direction: "person_to_job", sourceId: person }),
    ).toEqual({ deleted: 1 });
    expect(
      await readForwardRankings(t.db, { direction: "person_to_job", sourceId: person }),
    ).toEqual([]);
    expect(
      (await readForwardRankings(t.db, { direction: "job_to_person", sourceId: job })).map(
        (r) => r.personId,
      ),
    ).toEqual([person]);
    expect(
      await deleteMatchRankingsForSource(t.db, { direction: "person_to_job", sourceId: person }),
    ).toEqual({ deleted: 0 });
  });
});

describe("matchRankingsFreshness", () => {
  it("answers { tables: 0, oldestComputedAt: null } over an empty table", async () => {
    expect(await matchRankingsFreshness(t.db)).toEqual({ tables: 0, oldestComputedAt: null });
  });

  it("counts distinct (direction, source) tables and returns the oldest computedAt across all rows", async () => {
    const [personA, personB] = await Promise.all([seedPerson("a"), seedPerson("b")]);
    const job1 = await seedJob(t.db, organizationId, { title: "job 1" });
    const job2 = await seedJob(t.db, organizationId, { title: "job 2" });
    const oldest = new Date("2026-01-01T00:00:00Z");
    // Three tables: one person_to_job source, two job_to_person sources —
    // the same ids appearing as counterparts must not add tables.
    await replaceMatchRankings(t.db, { direction: "person_to_job", sourceId: personA ?? "" }, [
      row(job1, 0, { computedAt: new Date("2026-01-03T00:00:00Z") }),
      row(job2, 1, { computedAt: new Date("2026-01-04T00:00:00Z") }),
    ]);
    await replaceMatchRankings(t.db, { direction: "job_to_person", sourceId: job1 }, [
      row(personA ?? "", 0, { computedAt: oldest }),
      row(personB ?? "", 1, { computedAt: new Date("2026-01-02T00:00:00Z") }),
    ]);
    await replaceMatchRankings(t.db, { direction: "job_to_person", sourceId: job2 }, [
      row(personA ?? "", 0, { computedAt: new Date("2026-01-05T00:00:00Z") }),
    ]);

    const freshness: MatchRankingsFreshness = await matchRankingsFreshness(t.db);
    expect(freshness.tables).toBe(3);
    expect(freshness.oldestComputedAt).toEqual(oldest);
    // No row data rides along.
    expect(Object.keys(freshness).sort()).toEqual(["oldestComputedAt", "tables"]);
  });
});
