import {
  addTalentPoolMember,
  closeDb,
  createJobPosting,
  impressions,
  jobs,
  openThread,
  organizations,
  orgMemberships,
  persons,
  POOL_MEMBER_RANKER_VERSION,
  saveCandidateEvaluation,
  saveJobPeople,
  saveTalentPool,
  setJobAssigneeOnly,
} from "@matchwire/db";
import {
  OPEN_THREAD_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import {
  createTestDb,
  first,
  surfaceForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadPoolDetail, loadPoolsPage, type PoolDetailData } from "./pools.server";
import { loadProgressChips } from "./work-states.server";

/**
 * With a real database (ADR-0056), the pool detail logs one ranked impression
 * per shown member card using the member's subject token. The pool list logs
 * nothing because aggregate counts are not card exposure.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
  // Point the web tier's getDb() at the cloned test database.
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

/** Narrow the typed loader union to the success shape. */
function okDetail(detail: Awaited<ReturnType<typeof loadPoolDetail>>): PoolDetailData {
  if (detail === null || "refused" in detail) {
    throw new Error(`expected PoolDetailData, got ${JSON.stringify(detail)}`);
  }
  return detail;
}

async function seedPerson(name: string) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
      })
      .returning(),
  );
}

/**
 * Pool adds accept only a candidate who surfaced to the organization, so the
 * seed surfaces the candidate first (one released match card), then adds
 * through the choke.
 */
async function addSurfacedMember(
  db: Parameters<typeof addTalentPoolMember>[0],
  context: { organizationId: string },
  input: Omit<Parameters<typeof addTalentPoolMember>[2], "source">,
) {
  await surfaceForTest(t.db, { organizationId: context.organizationId, personId: input.personId });
  return await addTalentPoolMember(db, context, { ...input, source: "manual" });
}

describe("loadPoolDetail exposure-or-fail impression logging", () => {
  it("writes one row per shown card with the pool surface, ranker, rank order, and subject_token itemRef", async () => {
    const viewer = await seedPerson("Recruiter");
    const memberA = await seedPerson("Candidate A");
    const memberB = await seedPerson("Candidate B");
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    await addSurfacedMember(t.db, context(), { poolId: pool.id, personId: memberA.id });
    await addSurfacedMember(t.db, context(), { poolId: pool.id, personId: memberB.id });

    const detail = okDetail(
      await loadPoolDetail(context(), {
        poolId: pool.id,
        viewerPersonId: viewer.id,
      }),
    );
    expect(detail.members).toHaveLength(2);

    const rows = await t.db.select().from(impressions);
    expect(rows).toHaveLength(2);
    const byRank = [...rows].sort((a, b) => a.rank - b.rank);
    byRank.forEach((row, rank) => {
      expect(row.surface).toBe("web:talent-pool");
      expect(row.rankerVersion).toBe(POOL_MEMBER_RANKER_VERSION);
      expect(row.rankerVersion).toBe("pool:member-recency:1");
      expect(row.rank).toBe(rank);
      expect(row.itemKind).toBe("person");
      // itemRef is the shown member's opaque subject_token (ADR-0064) —
      // in the loader's list order (added desc).
      expect(row.itemRef).toBe(detail.members[rank]?.personToken);
      expect(row.viewerToken).toBe(viewer.subjectToken);
    });
    // The logged set is byte-identical across the render: one shared setHash.
    expect(new Set(rows.map((row) => row.setHash)).size).toBe(1);

    // A second render logs the set again (every exposure is an exposure).
    await loadPoolDetail(context(), { poolId: pool.id, viewerPersonId: viewer.id });
    expect(await t.db.select().from(impressions)).toHaveLength(4);
  });

  it("the evaluation filter narrows both the shown set and logged impressions", async () => {
    const viewer = await seedPerson("Recruiter");
    const graded = await seedPerson("Evaluated candidate");
    const ungraded = await seedPerson("Unevaluated candidate");
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    for (const member of [graded, ungraded]) {
      await addSurfacedMember(t.db, context(), { poolId: pool.id, personId: member.id });
    }
    await saveCandidateEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        personId: graded.id,
        grade: "S",
      },
    );

    const detail = okDetail(
      await loadPoolDetail(context(), {
        poolId: pool.id,
        viewerPersonId: viewer.id,
        filter: "evaluated",
      }),
    );
    expect(detail.filter).toBe("evaluated");
    expect(detail.members.map((member) => member.personId)).toEqual([graded.id]);
    expect(detail.evaluations[graded.id]).toEqual({ grade: "S" });

    // Exposure = the SHOWN (filtered) set: one impression, the graded member.
    const rows = await t.db.select().from(impressions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.itemRef).toBe(graded.subjectToken);

    const unevaluatedView = okDetail(
      await loadPoolDetail(context(), {
        poolId: pool.id,
        viewerPersonId: viewer.id,
        filter: "unevaluated",
      }),
    );
    expect(unevaluatedView.members.map((member) => member.personId)).toEqual([ungraded.id]);
    // The read model still carries `uncontacted` (the aggregate itself is
    // unchanged); only the surfaces stopped rendering it, so the shape stays
    // pinned closed here.
    expect(unevaluatedView.pool.aggregates).toEqual({
      members: 2,
      evaluated: 1,
      unevaluated: 1,
      uncontacted: 2,
    });
  });

  it("an empty pool logs nothing; the pools list page logs nothing", async () => {
    const viewer = await seedPerson("Recruiter");
    const pool = await saveTalentPool(t.db, context(), { personId: null }, { name: "Empty pool" });
    const detail = okDetail(
      await loadPoolDetail(context(), {
        poolId: pool.id,
        viewerPersonId: viewer.id,
      }),
    );
    expect(detail.members).toEqual([]);
    await loadPoolsPage(context(), viewer.id);
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });
});

describe("loadPoolDetail typed refusals", () => {
  it("returns pool_not_found for an unknown poolId without throwing or writing", async () => {
    const viewer = await seedPerson("Recruiter");
    const detail = await loadPoolDetail(context(), {
      poolId: crypto.randomUUID(),
      viewerPersonId: viewer.id,
    });
    expect(detail).toEqual({ refused: "pool_not_found" });
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });

  it("returns null when the session person has vanished", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const detail = await loadPoolDetail(context(), {
      poolId: pool.id,
      viewerPersonId: crypto.randomUUID(),
    });
    expect(detail).toBeNull();
  });
});

describe("draft-anchored job titles via the selector read", () => {
  it("a target pool anchored on a DRAFT job still renders its jobTitle on the list and detail pages, and the create-form job list includes the draft", async () => {
    const viewer = await seedPerson("Recruiter");
    // A legitimate draft: created, never published (target lists precede publish).
    const { jobId } = await createJobPosting(t.db, context(), {
      posting: {
        schemaVersion: JOB_POSTING_VERSION,
        title: "Draft job",
        description: "Build a target list before publication",
        hiringOrganization: { name: "matchwire" },
      },
    });
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "Draft target", jobId },
    );
    expect(pool.kind).toBe("target");

    const page = await loadPoolsPage(context(), viewer.id);
    expect(page.pools.find((entry) => entry.id === pool.id)?.jobTitle).toBe("Draft job");
    expect(page.jobs).toEqual([{ jobId, title: "Draft job" }]);

    const detail = okDetail(
      await loadPoolDetail(context(), {
        poolId: pool.id,
        viewerPersonId: viewer.id,
      }),
    );
    expect(detail.pool.jobTitle).toBe("Draft job");
    // The anchor id rides the detail too — member links carry it as `?job=`
    // (the room's comparison table concretizes; an unpublished anchor degrades honestly
    // on the candidate-detail side).
    expect(detail.pool.jobId).toBe(jobId);
  });
});

describe("the assignee-only viewer axis through the /pools loaders (ADR-0149)", () => {
  it("chips, filter-pill counts, and the filtered row set answer as ONE per session viewer: the assignee sees the confidential thread's contact, a non-assignee's numbers and rows both exclude it (AC5)", async () => {
    const assignee = await seedPerson("Assigned Staff");
    const stranger = await seedPerson("External Staff");
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: assignee.id, role: "member" },
      { organizationId, personId: stranger.id, role: "member" },
    ]);
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "Confidential project" },
    );
    const candidate = await seedPerson("Contacted Candidate");
    await addSurfacedMember(t.db, context(), { poolId: pool.id, personId: candidate.id });
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Confidential Role",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Confidential Role",
            description: "Quiet search.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [assignee.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId,
      assigneeOnly: true,
      actorPersonId: assignee.id,
    });
    // The candidate's ONLY contact basis: the confidential job's thread.
    await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: assignee.id, role: "employer" },
      ],
    });

    for (const [viewer, sees] of [
      [assignee, true],
      [stranger, false],
    ] as const) {
      // The filter face: the pill's (N) and the filtered rows agree (ruling 2).
      const filtered = okDetail(
        await loadPoolDetail(context(), {
          poolId: pool.id,
          viewerPersonId: viewer.id,
          filter: "in_contact",
        }),
      );
      expect(filtered.filterCounts.inContact).toBe(sees ? 1 : 0);
      expect(filtered.members).toHaveLength(filtered.filterCounts.inContact);

      // The unfiltered face: aggregates and the row's contacted flag agree.
      const detail = okDetail(
        await loadPoolDetail(context(), { poolId: pool.id, viewerPersonId: viewer.id }),
      );
      expect(detail.pool.aggregates.uncontacted).toBe(sees ? 0 : 1);
      expect(detail.members.find((m) => m.personId === candidate.id)?.contacted).toBe(sees);

      // The chip face: the row chip derives from the same viewer axis.
      const chips = await loadProgressChips(context(), [candidate.id], {
        personId: viewer.id,
      });
      expect(chips[candidate.id]).toBe(sees ? "in_contact" : undefined);
    }
  });
});
