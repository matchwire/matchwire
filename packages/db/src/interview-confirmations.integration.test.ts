import {
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  type OrgMemberRole,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { transitionCandidacy } from "./candidacies";
import { erasePerson, type NonDbErasureEdges } from "./delete-person";
import {
  cancelInterviewSlot,
  confirmInterviewSlot,
  proposeInterviewSlot,
  proposeConversationInterviewSlot,
} from "./interview-slots";
import { recordInterest } from "./interests";
import { openThread, postMessage } from "./messaging";
import { staffRecordViewer } from "./person-record-visibility";
import {
  interviewConfirmations,
  interviewSlots,
  jobs,
  matchOutcomes,
  organizations,
  orgMemberships,
  type Person,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "./testing/harness";
import { recordPairMilestones, restoreCommunityEdition } from "./testing/pair-milestones";

/**
 * The EE module's capacity-edge task, spelled here because the core queue
 * registry does not carry it: the community edition enqueues nothing under
 * this name, and these suites pin that zero straight off the queue.
 */
const CAPACITY_EDGE_TASK = "notifications:capacity_edge";

/**
 * Real-database tests for the `interview_confirmations` capture ledger: the
 * confirm choke appends exactly one erasure-surviving row per candidacy —
 * the record the room's first proposal opened (idempotent across cancel →
 * re-confirm, and across the room's and the pipeline's propose verbs), a
 * confirmation never moves the pair's consumption (the unit is the first
 * mutual opening per candidate, counted here straight off the capture — the
 * core keeps no usage reader, ruling H1), and the append-only trigger holds.
 * The counts under a billing instant are the EE module's own
 * (its own integration tests, `matching-usage` and `job-matching-pause`).
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

/** This suite only needs erasure to happen, not to observe the edges. */
const noopErasureEdges: NonDbErasureEdges = {
  deleteStoredObjects: async () => {},
};

let t: TestDb;
let organizationId: string;
let candidate: Person;
let employer: Person;
let jobId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Accounting Ledger Ltd." }).returning(),
  ).id;
  candidate = await seedPerson("Taro Interview");
  // The seated staff member holds the company's voice as an admin: the
  // reply fence is the routing job's staff and the admins who can see it.
  employer = await seedMember("Hana Recruiter", "admin");
  jobId = await seedJob();
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedMember(name: string, role: OrgMemberRole = "member"): Promise<Person> {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

async function seedJob(inOrganizationId: string = organizationId): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: inOrganizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

/** The full scout engagement: thread + MUTUAL pair (the propose precondition). */
async function seedEngagement(person: Person = candidate, onJobId: string = jobId): Promise<void> {
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: onJobId },
    participants: [
      { personId: person.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employer.id,
      body: "I saw your profile and wanted to get in touch.",
    },
    "employer",
  );
  await seedEngineExposure(t.db, context(), { personToken: person.subjectToken, jobId: onJobId });
  await recordInterest(t.db, context(), {
    actorToken: employer.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: person.subjectToken,
    jobId: onJobId,
    occurredAt: new Date(Date.now() - 120_000),
  });
  await recordInterest(t.db, context(), {
    actorToken: person.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: person.subjectToken,
    jobId: onJobId,
    occurredAt: new Date(Date.now() - 60_000),
  });
}

async function ledgerRows() {
  return await t.db.select().from(interviewConfirmations);
}

/** The organization's mutual openings, one per candidate — the consumption figure, read straight off the capture. */
async function openingsNow(): Promise<number> {
  const rows = await t.db
    .select({ personToken: matchOutcomes.personToken })
    .from(matchOutcomes)
    .where(
      and(
        eq(matchOutcomes.organizationId, organizationId),
        eq(matchOutcomes.kind, "mutual_interest"),
      ),
    );
  return new Set(rows.map((row) => row.personToken)).size;
}

describe("first-confirm capture per candidacy", () => {
  it("appends exactly one row on the first confirm — full axes, on a plain organization with no extra state", async () => {
    await seedEngagement();
    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
      endsAt: daysFromNow(1.1),
    });
    expect(await ledgerRows()).toHaveLength(0); // proposing captures nothing
    expect(await openingsNow()).toBe(1); // the pair's opening is already the figure

    const confirmed = await confirmInterviewSlot(t.db, context(), { slotId: slot.id });

    const rows = await ledgerRows();
    expect(rows).toHaveLength(1);
    const row = first(rows);
    expect(row.organizationId).toBe(organizationId);
    expect(row.jobId).toBe(jobId);
    expect(row.candidacyRef).toBe(slot.candidacyId);
    expect(row.provenance).toBe("provided");
    expect(row.occurredAt.getTime()).toBe(confirmed.confirmedAt?.getTime());

    // The confirmation moves no usage count: the unit is the pair's mutual
    // opening, counted when the pair became mutual — one, before and after.
    expect(await openingsNow()).toBe(1);
  });

  it("captures once per candidacy whichever verb proposed the slot — the pipeline's propose on a standing record bills the same way", async () => {
    await seedEngagement();
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId,
    });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });

    const rows = await ledgerRows();
    expect(rows).toHaveLength(1);
    expect(first(rows).candidacyRef).toBe(candidacy.id);
    expect(await openingsNow()).toBe(1);

    // The room's propose on the same record adds a slot; its confirm after a
    // cancel is the same candidacy's re-confirm — absorbed.
    await cancelInterviewSlot(t.db, context(), { slotId: slot.id });
    const roomSlot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(2),
    });
    expect(roomSlot.candidacyId).toBe(candidacy.id);
    await confirmInterviewSlot(t.db, context(), { slotId: roomSlot.id });
    expect(await ledgerRows()).toHaveLength(1);
  });

  it("a NEW record after the employer's pass is a new unit — its first confirm appends a second row", async () => {
    await seedEngagement();
    const slotA = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slotA.id });
    if (slotA.candidacyId === null) throw new Error("the room's slot has no candidacy");
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: slotA.candidacyId,
      to: "declined",
    });
    const slotB = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(2),
    });
    expect(slotB.candidacyId).not.toBe(slotA.candidacyId);
    await confirmInterviewSlot(t.db, context(), { slotId: slotB.id });
    expect((await ledgerRows()).map((row) => row.candidacyRef).sort()).toEqual(
      [slotA.candidacyId, slotB.candidacyId].sort(),
    );
    // Two ledger rows, one pair: the usage count is the pair's one opening.
    expect(await openingsNow()).toBe(1);
  });
});

describe("the first confirm's announcement to the edition's after-commit hooks", () => {
  /** Pending `notifications:capacity_edge` rows straight off the queue — the community edition's zero. */
  async function pendingCapacityEdgeRows(): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT tasks.identifier AS task, j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${CAPACITY_EDGE_TASK}`,
    );
    return result.rows;
  }

  afterEach(async () => {
    await restoreCommunityEdition();
  });

  it("an absorbed re-confirm (cancel → new slot on the same candidacy) consumed nothing and announces nothing", async () => {
    await seedEngagement();
    const slotA = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slotA.id });
    await cancelInterviewSlot(t.db, context(), { slotId: slotA.id });
    const slotB = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(2),
    });
    const hook = await recordPairMilestones();
    await confirmInterviewSlot(t.db, context(), { slotId: slotB.id });
    expect(hook.calls).toEqual([]);
  });

  it("the pipeline's propose on a standing record announces its first confirm too; the community edition enqueues no capacity-edge check", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId,
    });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(1),
    });
    const hook = await recordPairMilestones();
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    expect(hook.calls).toEqual([{ organizationId, jobId, event: "interview_confirmed" }]);
    expect(await pendingCapacityEdgeRows()).toHaveLength(0);

    // Community: a second candidacy's first confirm announces to nobody and enqueues nothing.
    await restoreCommunityEdition();
    const other = await seedPerson("Jiro Interviewer");
    const second = await openCandidacyForTest(t.db, { personId: other.id, jobId });
    const otherSlot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: second.candidacy.id,
      startsAt: daysFromNow(3),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: otherSlot.id });
    expect(await pendingCapacityEdgeRows()).toHaveLength(0);
  });
});

describe("erasure posture (no_person_data)", () => {
  it("keeps the ledger row and the usage count after the candidate's erasure", async () => {
    await seedEngagement();
    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    expect(await openingsNow()).toBe(1);

    await erasePerson(t.db, candidate.id, noopErasureEdges);

    // The operational slot row rode the erasure…
    expect(
      await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slot.id)),
    ).toHaveLength(0);
    // …while the capture ledger and its count are unchanged (never a refund).
    const rows = await ledgerRows();
    expect(rows).toHaveLength(1);
    // The opaque ref keeps pointing at the erased candidacy's id — FK-less by
    // design, so the row dangles rather than cascading.
    expect(first(rows).candidacyRef).toBe(slot.candidacyId);
    // …and so is the opening's outcome row: its token is opaque, the count stays.
    expect(await openingsNow()).toBe(1);
  });
});

describe("append-only discipline", () => {
  it("refuses UPDATE and DELETE via the forbid_mutation trigger", async () => {
    await seedEngagement();
    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });

    const failure = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (e: unknown) => e as Error & { cause?: Error },
      );
    const update = await failure(
      t.db
        .update(interviewConfirmations)
        .set({ occurredAt: new Date() })
        .where(eq(interviewConfirmations.organizationId, organizationId)),
    );
    expect(`${update?.message} ${update?.cause?.message ?? ""}`).toMatch(/append-only/);
    const del = await failure(
      t.db
        .delete(interviewConfirmations)
        .where(eq(interviewConfirmations.organizationId, organizationId)),
    );
    expect(`${del?.message} ${del?.cause?.message ?? ""}`).toMatch(/append-only/);
  });
});
