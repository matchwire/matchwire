import {
  anonymousHandleOf,
  type CandidateProfile,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { CANDIDATE_VIEWER, staffRecordViewer } from "./person-record-visibility";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CandidacyRefusedError,
  EmploymentConflictError,
  endSelection,
  getCandidacyForPerson,
  listCandidaciesForPerson,
  transitionCandidacy,
} from "./candidacies";
import {
  confirmInterviewSlot,
  proposeInterviewSlot,
  recordInterviewVerdict,
} from "./interview-slots";
import { withdrawConsent } from "./consent";
import {
  getCandidacyForEmployer,
  InvalidRequisitionTransitionError,
  listCandidaciesForJob,
  listEndedCandidaciesForJob,
  listJobPipelineSummaries,
  transitionRequisition,
} from "./pipeline";
import { saveJobPeople } from "./job-staff";
import {
  agreements,
  requisitions,
  candidacies,
  jobs,
  organizations,
  orgMemberships,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  futureSlotStart,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
  reachMutualForTest,
} from "./testing/harness";

/**
 * Real-database tests for employer pipeline reads and the requisition lifecycle
 * writer, as required by ADR-0056.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

async function expectError(
  promise: Promise<unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: error-class constructor for instanceof.
  kind: new (...args: any[]) => Error,
  reason?: string,
): Promise<unknown> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(kind);
  if (reason !== undefined) {
    expect((error as CandidacyRefusedError).reason).toBe(reason);
  }
  return error;
}

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
/** A person-less staff viewer: sees every job that is not assignee-only. */
const UNBOUND = { side: "staff", personId: null } as const;
const staff = (personId: string) => ({ side: "staff", personId }) as const;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

async function seedPerson(overrides: { name?: string } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Test Person",
        resume: resume as CandidateProfile,
      })
      .returning(),
  );
}

async function seedJob(overrides: { organizationId?: string; title?: string } = {}) {
  const owner = overrides.organizationId ?? organizationId;
  const title = overrides.title ?? "Founding Engineer";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
}

describe("listJobPipelineSummaries", () => {
  it("zero-fills all 8 states and reports implicit open for a job with no requisition row", async () => {
    const job = await seedJob({ title: "Zero Candidacies" });
    const summaries = await listJobPipelineSummaries(t.db, context(), {
      side: "staff",
      personId: null,
    });
    const summary = summaries.find((entry) => entry.jobId === job.id);
    expect(summary).toBeDefined();
    expect(summary?.title).toBe("Zero Candidacies");
    expect(summary?.published).toBe(true);
    expect(summary?.requisitionState).toBe("open");
    expect(summary?.counts).toEqual({
      applied: 0,
      screening_passed: 0,
      interviewing: 0,
      offered: 0,
      accepted: 0,
      converted: 0,
      withdrawn: 0,
      declined: 0,
    });
  });

  it("counts by state and only own-organization candidacies", async () => {
    const job = await seedJob();
    const alice = await seedPerson({ name: "Alice" });
    const bob = await seedPerson({ name: "Bob" });
    const carol = await seedPerson({ name: "Carol" });
    await openCandidacyForTest(t.db, { personId: alice.id, jobId: job.id });
    const bobApplied = await openCandidacyForTest(t.db, { personId: bob.id, jobId: job.id });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: bobApplied.candidacy.id,
      to: "interviewing",
    });
    const carolApplied = await openCandidacyForTest(t.db, { personId: carol.id, jobId: job.id });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: carolApplied.candidacy.id,
      to: "declined",
    });

    // Another organization's own funnel never leaks into this organization's summaries.
    const foreignJob = await seedJob({ organizationId: otherOrganizationId, title: "Foreign Job" });
    const foreignPerson = await seedPerson({ name: "Foreign" });
    await openCandidacyForTest(t.db, {
      personId: foreignPerson.id,
      jobId: foreignJob.id,
    });

    const summaries = await listJobPipelineSummaries(t.db, context(), {
      side: "staff",
      personId: null,
    });
    expect(summaries.map((entry) => entry.jobId)).not.toContain(foreignJob.id);
    const summary = summaries.find((entry) => entry.jobId === job.id);
    expect(summary?.counts).toMatchObject({
      applied: 1,
      interviewing: 1,
      declined: 1,
      screening_passed: 0,
    });
  });
});

describe("listCandidaciesForJob", () => {
  it("orders (state_changed_at desc, id), carries personName/origin and confirmedSlotStartsAt", async () => {
    const job = await seedJob();
    const alice = await seedPerson({ name: "Alice" });
    const bob = await seedPerson({ name: "Bob" });
    const early = new Date("2026-07-01T00:00:00Z");
    const late = new Date("2026-07-02T00:00:00Z");
    const aliceApplied = await openCandidacyForTest(t.db, {
      personId: alice.id,
      jobId: job.id,
      occurredAt: early,
    });
    await openCandidacyForTest(t.db, { personId: bob.id, jobId: job.id, occurredAt: late });
    // The mutual reach wrote the full grant (ADR-0200), so the board reads full.
    await reachMutualForTest(t.db, { personId: alice.id, jobId: job.id, occurredAt: early });
    await reachMutualForTest(t.db, { personId: bob.id, jobId: job.id, occurredAt: late });

    let entries = await listCandidaciesForJob(t.db, context(), UNBOUND, job.id);
    expect(entries.map((entry) => entry.personName)).toEqual(["Bob", "Alice"]);
    expect(entries.every((entry) => entry.identityLevel === "full")).toBe(true);
    expect(entries.every((entry) => entry.confirmedSlotStartsAt === null)).toBe(true);

    // A confirmed slot surfaces on the entry; proposals alone do not.
    const startsAt = new Date("2026-08-01T10:00:00Z");
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: aliceApplied.candidacy.id,
      startsAt,
    });
    entries = await listCandidaciesForJob(t.db, context(), UNBOUND, job.id);
    expect(entries.find((entry) => entry.personName === "Alice")?.confirmedSlotStartsAt).toBeNull();
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    entries = await listCandidaciesForJob(t.db, context(), UNBOUND, job.id);
    expect(entries.find((entry) => entry.personName === "Alice")?.confirmedSlotStartsAt).toEqual(
      startsAt,
    );
  });

  it("withdrawal wins the fold: the board and the employer detail return to the anonymous projection (ADR-0200)", async () => {
    const job = await seedJob();
    const person = await seedPerson({ name: "Hana Withdrawn" });
    const applied = await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });

    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
    });

    const [entry] = await listCandidaciesForJob(t.db, context(), UNBOUND, job.id);
    expect(entry?.identityLevel).toBe("anonymous");
    expect(entry?.personName).toBe(anonymousHandleOf(person.id));

    const detail = await getCandidacyForEmployer(
      t.db,
      context(),
      { side: "staff", personId: null },
      applied.candidacy.id,
    );
    expect(detail?.identityLevel).toBe("anonymous");
    expect(detail?.personName).toBe(anonymousHandleOf(person.id));
    expect(JSON.stringify(detail?.transitions ?? [])).not.toContain("Hana Withdrawn");
  });

  it("invisible job ⇒ [] — nonexistent, cross-organization, and garbage indistinguishable", async () => {
    const job = await seedJob();
    const person = await seedPerson();
    await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
    expect(
      await listCandidaciesForJob(t.db, { organizationId: otherOrganizationId }, UNBOUND, job.id),
    ).toEqual([]);
    expect(
      await listCandidaciesForJob(t.db, context(), UNBOUND, "00000000-0000-4000-8000-00000000dead"),
    ).toEqual([]);
    expect(await listCandidaciesForJob(t.db, context(), UNBOUND, "not-a-uuid")).toEqual([]);
  });

  it("an assignee-only job's board is the assignees' — and an admin's only once no assignee is left (ADR-0149)", async () => {
    const job = await seedJob();
    const alice = await seedPerson({ name: "Alice" });
    const bob = await seedPerson({ name: "Bob" });
    await openCandidacyForTest(t.db, {
      personId: alice.id,
      jobId: job.id,
      occurredAt: new Date("2026-07-01T00:00:00Z"),
    });
    await openCandidacyForTest(t.db, {
      personId: bob.id,
      jobId: job.id,
      occurredAt: new Date("2026-07-02T00:00:00Z"),
    });
    const open = await listCandidaciesForJob(t.db, context(), UNBOUND, job.id);
    expect(open.map((entry) => entry.personName)).toHaveLength(2);

    const assignee = await seedPerson({ name: "Assignee" });
    const colleague = await seedPerson({ name: "Colleague" });
    const admin = await seedPerson({ name: "Admin" });
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: assignee.id, role: "member" },
      { organizationId, personId: colleague.id, role: "member" },
      { organizationId, personId: admin.id, role: "admin" },
    ]);
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [assignee.id], interviewers: [] },
    });
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, job.id));

    // The assignee reads the same rows in the same order as before.
    expect(await listCandidaciesForJob(t.db, context(), staff(assignee.id), job.id)).toEqual(open);
    // Everyone else reads what a job with no candidacies reads.
    expect(await listCandidaciesForJob(t.db, context(), staff(colleague.id), job.id)).toEqual([]);
    expect(await listCandidaciesForJob(t.db, context(), staff(admin.id), job.id)).toEqual([]);
    expect(await listCandidaciesForJob(t.db, context(), UNBOUND, job.id)).toEqual([]);

    // The last assignee leaves: the admin's recovery window opens, nobody else's.
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, assignee.id),
        ),
      );
    expect(await listCandidaciesForJob(t.db, context(), staff(admin.id), job.id)).toEqual(open);
    expect(await listCandidaciesForJob(t.db, context(), staff(colleague.id), job.id)).toEqual([]);
  });

  it("a decided past slot plus a future confirmed slot never fan the board out — one row, the undecided slot's start", async () => {
    const job = await seedJob();
    const alice = await seedPerson({ name: "Alice" });
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: alice.id,
      jobId: job.id,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const done = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: new Date(Date.now() - 3 * 86_400_000),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: done.id });
    await recordInterviewVerdict(t.db, context(), { slotId: done.id, verdict: "passed" });
    const futureStartsAt = new Date(Date.now() + 5 * 86_400_000);
    const next = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureStartsAt,
    });
    await confirmInterviewSlot(t.db, context(), { slotId: next.id });

    const entries = await listCandidaciesForJob(t.db, context(), UNBOUND, job.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.confirmedSlotStartsAt).toEqual(futureStartsAt);

    // The detail read picks the same undecided slot.
    const detail = await getCandidacyForEmployer(
      t.db,
      context(),
      { side: "staff", personId: null },
      candidacy.id,
    );
    expect(detail?.confirmedSlotStartsAt).toEqual(futureStartsAt);
  });
});

describe("listEndedCandidaciesForJob", () => {
  /** Apply at a fixed early time, then end the candidacy at `endedAt`. */
  async function endCandidacy(
    name: string,
    jobId: string,
    to: "withdrawn" | "declined",
    endedAt: Date,
  ): Promise<string> {
    const person = await seedPerson({ name });
    const applied = await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId,
      occurredAt: new Date("2026-06-01T00:00:00Z"),
    });
    await reachMutualForTest(t.db, {
      personId: person.id,
      jobId,
      occurredAt: new Date("2026-06-01T00:00:00Z"),
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: applied.candidacy.id,
      to,
      occurredAt: endedAt,
    });
    return applied.candidacy.id;
  }

  it("returns the three terminal states newest-ended first with endedAt = the final transition time", async () => {
    const job = await seedJob();
    const declinedId = await endCandidacy(
      "Declined Dan",
      job.id,
      "declined",
      new Date("2026-07-01T00:00:00Z"),
    );
    const withdrawnId = await endCandidacy(
      "Withdrawn Wanda",
      job.id,
      "withdrawn",
      new Date("2026-07-02T00:00:00Z"),
    );
    // Conversion goes applied → accepted → converted.
    const hired = await seedPerson({ name: "Converted Cory" });
    const hiredApplied = await openCandidacyForTest(t.db, {
      personId: hired.id,
      jobId: job.id,
      occurredAt: new Date("2026-06-01T00:00:00Z"),
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: hiredApplied.candidacy.id,
      to: "accepted",
      occurredAt: new Date("2026-06-15T00:00:00Z"),
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: hiredApplied.candidacy.id,
      to: "converted",
      occurredAt: new Date("2026-07-03T00:00:00Z"),
      employment: { startDate: "2026-08-01" },
    });

    const page = await listEndedCandidaciesForJob(t.db, context(), { jobId: job.id });
    expect(page.total).toBe(3);
    const personIdOf = async (candidacyId: string) =>
      first(
        await t.db
          .select({ personId: candidacies.personId })
          .from(candidacies)
          .where(eq(candidacies.id, candidacyId)),
      ).personId;
    expect(page.entries).toEqual([
      {
        candidacyId: hiredApplied.candidacy.id,
        personId: hired.id,
        personName: "Converted Cory",
        endState: "converted",
        endedAt: new Date("2026-07-03T00:00:00Z"),
      },
      {
        candidacyId: withdrawnId,
        personId: await personIdOf(withdrawnId),
        personName: "Withdrawn Wanda",
        endState: "withdrawn",
        endedAt: new Date("2026-07-02T00:00:00Z"),
      },
      {
        candidacyId: declinedId,
        personId: await personIdOf(declinedId),
        personName: "Declined Dan",
        endState: "declined",
        endedAt: new Date("2026-07-01T00:00:00Z"),
      },
    ]);
  });

  it("never mixes in ACTIVE candidacies — all five active states co-seeded on the same job stay absent", async () => {
    const job = await seedJob();
    // One person per active state, all alongside a single ended candidacy.
    for (const state of ["screening_passed", "interviewing", "offered"] as const) {
      const person = await seedPerson({ name: `Active ${state}` });
      const applied = await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
      await transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: applied.candidacy.id,
        to: state,
      });
    }
    const appliedPerson = await seedPerson({ name: "Active applied" });
    await openCandidacyForTest(t.db, { personId: appliedPerson.id, jobId: job.id });
    const acceptedPerson = await seedPerson({ name: "Active accepted" });
    const acceptedApplied = await openCandidacyForTest(t.db, {
      personId: acceptedPerson.id,
      jobId: job.id,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: acceptedApplied.candidacy.id,
      to: "accepted",
    });
    const endedId = await endCandidacy(
      "Ended Only",
      job.id,
      "declined",
      new Date("2026-07-01T00:00:00Z"),
    );

    const page = await listEndedCandidaciesForJob(t.db, context(), { jobId: job.id });
    expect(page.entries.map((entry) => entry.candidacyId)).toEqual([endedId]);
    expect(page.entries.every((entry) => entry.endState === "declined")).toBe(true);
  });

  it("offset pages continue across a same-timestamp boundary without duplicates or gaps, each with the true total", async () => {
    const job = await seedJob();
    const tied = new Date("2026-07-05T00:00:00Z");
    const tiedIds = [
      await endCandidacy("Tied One", job.id, "declined", tied),
      await endCandidacy("Tied Two", job.id, "declined", tied),
      await endCandidacy("Tied Three", job.id, "declined", tied),
    ].sort();
    const olderB = await endCandidacy(
      "Older B",
      job.id,
      "withdrawn",
      new Date("2026-07-04T00:00:00Z"),
    );
    const olderA = await endCandidacy(
      "Older A",
      job.id,
      "declined",
      new Date("2026-07-03T00:00:00Z"),
    );
    const expectedOrder = [...tiedIds, olderB, olderA];

    // Page 1 splits the tied trio, so page 2 must resume INSIDE the tie.
    const collected: string[] = [];
    for (const offset of [0, 2, 4]) {
      const page = await listEndedCandidaciesForJob(t.db, context(), {
        jobId: job.id,
        limit: 2,
        offset,
      });
      expect(page.total).toBe(5);
      collected.push(...page.entries.map((entry) => entry.candidacyId));
    }
    expect(collected).toEqual(expectedOrder);

    // Past the end: no entries, and the total is still the true one.
    expect(
      await listEndedCandidaciesForJob(t.db, context(), { jobId: job.id, limit: 2, offset: 6 }),
    ).toEqual({ entries: [], total: 5 });

    for (const offset of [-1, 1.5]) {
      await expect(
        listEndedCandidaciesForJob(t.db, context(), { jobId: job.id, offset }),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });

  it("the total counts the job's ended candidacies only — never the active ones, another job's, or another organization's", async () => {
    const job = await seedJob();
    const otherJob = await seedJob();
    await endCandidacy("Ended Here", job.id, "declined", new Date("2026-07-01T00:00:00Z"));
    await endCandidacy("Ended There", otherJob.id, "declined", new Date("2026-07-01T00:00:00Z"));
    const page = await listEndedCandidaciesForJob(t.db, context(), { jobId: job.id });
    expect(page.total).toBe(1);
    expect(page.entries).toHaveLength(1);
  });

  it("invisible job ⇒ empty page — cross-organization, nonexistent, and garbage indistinguishable", async () => {
    const job = await seedJob();
    await endCandidacy("Ended Here", job.id, "declined", new Date("2026-07-01T00:00:00Z"));
    const empty = { entries: [], total: 0 };
    expect(
      await listEndedCandidaciesForJob(
        t.db,
        { organizationId: otherOrganizationId },
        { jobId: job.id },
      ),
    ).toEqual(empty);
    expect(
      await listEndedCandidaciesForJob(t.db, context(), {
        jobId: "00000000-0000-4000-8000-00000000dead",
      }),
    ).toEqual(empty);
    expect(await listEndedCandidaciesForJob(t.db, context(), { jobId: "not-a-uuid" })).toEqual(
      empty,
    );
  });
});

describe("getCandidacyForEmployer", () => {
  it("requires access to both the prior job and the new agreement even after discovery", async () => {
    const { id: personId } = await seedPerson();
    const { id: jobId } = await seedJob();
    const { id: owner } = await seedPerson();
    const { id: other } = await seedPerson();
    await t.db
      .insert(orgMemberships)
      .values(
        [owner, other].map((personId) => ({ organizationId, personId, role: "member" as const })),
      );
    const old = await openCandidacyForTest(t.db, { personId, jobId });
    const viewer = { side: "staff" as const, personId: owner, organizationId };
    await transitionCandidacy(t.db, viewer, { candidacyId: old.candidacy.id, to: "accepted" });
    const { employment } = await transitionCandidacy(t.db, viewer, {
      candidacyId: old.candidacy.id,
      to: "converted",
    });
    if (!employment) throw new Error("missing employment");
    const now = new Date();
    const terms = { organizationId, personId, recordedAt: now, answeredAt: now };
    const recorded = await t.db
      .insert(agreements)
      .values({ ...terms, origin: "proposal", answer: "proceed" })
      .returning();
    const seats = await t.db
      .insert(requisitions)
      .values({ organizationId, agreementId: first(recorded).id, state: "open" })
      .returning();
    const accepted = {
      organizationId,
      personId,
      requisitionId: first(seats).id,
      appliedAt: now,
      stateChangedAt: now,
    };
    const { id: candidacyId } = first(
      await t.db
        .insert(candidacies)
        .values({ ...accepted, state: "accepted" })
        .returning(),
    );
    const read = (personId: string | null) =>
      getCandidacyForEmployer(t.db, context(), { side: "staff", personId }, candidacyId);
    const { id, startDate } = employment;
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
    expect((await read(other))?.priorEmployment).toEqual({ id, startDate });
    // An unbound key reads the selection but is handed no employment to end.
    expect(await read(null)).toMatchObject({ candidacyId });
    expect((await read(null))?.priorEmployment).toBeUndefined();
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [owner], interviewers: [] },
    });
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, jobId));
    expect((await read(other))?.priorEmployment).toBeUndefined();
    expect((await read(null))?.priorEmployment).toBeUndefined();
    expect((await read(owner))?.priorEmployment).toEqual({ id, startDate });
    const input = {
      candidacyId,
      to: "converted" as const,
      employment: {
        startDate,
        endPriorEmployment: { id, reason: "internal_move" as const, endDate: startDate },
      },
    };
    await expectError(
      transitionCandidacy(t.db, { ...viewer, personId: other }, input),
      EmploymentConflictError,
    );
    expect((await transitionCandidacy(t.db, viewer, input)).candidacy.state).toBe("converted");
  });

  it("returns the full detail: person axes, job, requisition state, oldest-first transitions, ordered slots", async () => {
    const job = await seedJob({ title: "Detail Job" });
    const person = await seedPerson({ name: "Detail Person" });
    const applied = await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
    const staff = await seedPerson({ name: "Staff Actor" });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: applied.candidacy.id,
      to: "screening_passed",
      occurredAt: new Date("2026-07-02T00:00:00Z"),
      actorToken: staff.subjectToken,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: applied.candidacy.id,
      to: "interviewing",
      occurredAt: new Date("2026-07-03T00:00:00Z"),
    });
    const later = await proposeInterviewSlot(t.db, context(), {
      candidacyId: applied.candidacy.id,
      // Relative slot instants: fixed future dates expire.
      startsAt: futureSlotStart(2),
    });
    const earlier = await proposeInterviewSlot(t.db, context(), {
      candidacyId: applied.candidacy.id,
      startsAt: futureSlotStart(1),
    });

    const detail = await getCandidacyForEmployer(
      t.db,
      context(),
      { side: "staff", personId: null },
      applied.candidacy.id,
    );
    expect(detail).not.toBeNull();
    expect(detail?.personName).toBe("Detail Person");
    expect(detail?.personToken).toBe(person.subjectToken);
    expect(detail?.personId).toBe(person.id);
    expect(detail?.jobId).toBe(job.id);
    expect(detail?.jobTitle).toBe("Detail Job");
    expect(detail?.jobPublished).toBe(true);
    expect(detail?.requisitionState).toBe("open");
    expect(detail?.state).toBe("interviewing");
    expect(detail?.transitions.map((transition) => transition.toState)).toEqual([
      "screening_passed",
      "interviewing",
    ]);
    // The read resolves the actor's name; an actor-less row keeps a null name.
    expect(detail?.transitions.map((transition) => transition.actorName)).toEqual([
      "Staff Actor",
      null,
    ]);
    expect(detail?.slots.map((slot) => slot.id)).toEqual([earlier.id, later.id]);
  });

  it("says of a record that was opened only to be ended that no selection started on it, and of a record that ran the contrary", async () => {
    const job = await seedJob({ title: "Ended Early" });
    const person = await seedPerson({ name: "Mutual Person" });
    await reachMutualForTest(t.db, { personId: person.id, jobId: job.id });
    const ended = await endSelection(
      t.db,
      { side: "staff", organizationId },
      { seat: { kind: "job", jobId: job.id, personId: person.id } },
    );
    const ranPerson = await seedPerson({ name: "Ran Person" });
    const ran = await openCandidacyForTest(t.db, { personId: ranPerson.id, jobId: job.id });
    const read = (candidacyId: string) =>
      getCandidacyForEmployer(t.db, context(), { side: "staff", personId: null }, candidacyId);
    expect((await read(ran.candidacy.id))?.openedOnlyToBeEnded).toBe(false);
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: ran.candidacy.id,
      to: "declined",
    });
    expect((await read(ran.candidacy.id))?.openedOnlyToBeEnded).toBe(false);
    expect((await read(ended.candidacy.id))?.openedOnlyToBeEnded).toBe(true);

    const pipeline = await listCandidaciesForJob(
      t.db,
      context(),
      { side: "staff", personId: null },
      job.id,
    );
    for (const [record, expected] of [
      [ran.candidacy, false],
      [ended.candidacy, true],
    ] as const) {
      const entry = { candidacyId: record.id, state: "declined", openedOnlyToBeEnded: expected };
      expect(pipeline.find((row) => row.candidacyId === record.id)).toMatchObject(entry);
      expect(await listCandidaciesForPerson(t.db, CANDIDATE_VIEWER, record.personId)).toMatchObject(
        [entry],
      );
      expect(
        await getCandidacyForPerson(t.db, { personId: record.personId, candidacyId: record.id }),
      ).toMatchObject(entry);
    }
  });

  it("nonexistent, cross-organization, and garbage ids ⇒ the same null", async () => {
    const job = await seedJob();
    const person = await seedPerson();
    const applied = await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
    expect(
      await getCandidacyForEmployer(
        t.db,
        { organizationId: otherOrganizationId },
        { side: "staff", personId: null },
        applied.candidacy.id,
      ),
    ).toBeNull();
    expect(
      await getCandidacyForEmployer(
        t.db,
        context(),
        { side: "staff", personId: null },
        "00000000-0000-4000-8000-00000000dead",
      ),
    ).toBeNull();
    expect(
      await getCandidacyForEmployer(
        t.db,
        context(),
        { side: "staff", personId: null },
        "not-a-uuid",
      ),
    ).toBeNull();
  });
});

describe("transitionRequisition", () => {
  it("valid edges update state; the missing Stage1 row is auto-ensured", async () => {
    const job = await seedJob();
    // No requisition row yet — the ensure creates it, then transitions.
    const onHold = await transitionRequisition(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: job.id, to: "on_hold" },
    );
    expect(onHold.state).toBe("on_hold");
    const reopened = await transitionRequisition(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: job.id, to: "open" },
    );
    expect(reopened.state).toBe("open");
    const filled = await transitionRequisition(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: job.id, to: "filled" },
    );
    expect(filled.state).toBe("filled");
    expect(
      (
        await transitionRequisition(
          t.db,
          context(),
          { side: "staff", personId: null },
          { jobId: job.id, to: "open" },
        )
      ).state,
    ).toBe("open");
    const closed = await transitionRequisition(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: job.id, to: "closed" },
    );
    expect(closed.state).toBe("closed");
    expect(
      (
        await transitionRequisition(
          t.db,
          context(),
          { side: "staff", personId: null },
          { jobId: job.id, to: "open" },
        )
      ).state,
    ).toBe("open");
  });

  it("an invalid edge is a typed refusal carrying from/to", async () => {
    const job = await seedJob();
    await transitionRequisition(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: job.id, to: "filled" },
    );
    const error = (await expectError(
      transitionRequisition(
        t.db,
        context(),
        { side: "staff", personId: null },
        { jobId: job.id, to: "on_hold" },
      ),
      InvalidRequisitionTransitionError,
    )) as InvalidRequisitionTransitionError;
    expect(error.from).toBe("filled");
    expect(error.to).toBe("on_hold");
  });

  it("invisible job ⇒ job_not_available — nonexistent, cross-organization, and garbage indistinguishable", async () => {
    const job = await seedJob();
    for (const [probeContext, jobId] of [
      [{ organizationId: otherOrganizationId }, job.id],
      [context(), "00000000-0000-4000-8000-00000000dead"],
      [context(), "not-a-uuid"],
    ] as const) {
      await expectError(
        transitionRequisition(
          t.db,
          probeContext,
          { side: "staff", personId: null },
          {
            jobId,
            to: "on_hold",
          },
        ),
        CandidacyRefusedError,
        "job_not_available",
      );
    }
  });

  it("pause/close make the opening core refuse not_accepting immediately; reopen restores; existing candidacies keep moving", async () => {
    const job = await seedJob();
    const alice = await seedPerson({ name: "Alice" });
    const bob = await seedPerson({ name: "Bob" });
    const aliceApplied = await openCandidacyForTest(t.db, { personId: alice.id, jobId: job.id });

    await transitionRequisition(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: job.id, to: "on_hold" },
    );
    await expectError(
      openCandidacyForTest(t.db, { personId: bob.id, jobId: job.id }),
      CandidacyRefusedError,
      "not_accepting",
    );
    // The seat state never blocks the machine: the existing candidacy moves on.
    const moved = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: aliceApplied.candidacy.id,
      to: "interviewing",
    });
    expect(moved.candidacy.state).toBe("interviewing");

    await transitionRequisition(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: job.id, to: "open" },
    );
    const bobApplied = await openCandidacyForTest(t.db, { personId: bob.id, jobId: job.id });
    expect(bobApplied.candidacy.state).toBe("applied");

    // closed refuses the same way.
    await transitionRequisition(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: job.id, to: "closed" },
    );
    const carol = await seedPerson({ name: "Carol" });
    await expectError(
      openCandidacyForTest(t.db, { personId: carol.id, jobId: job.id }),
      CandidacyRefusedError,
      "not_accepting",
    );
  });
});
