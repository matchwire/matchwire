import type { CandidateProfile } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { listConfirmedInterviewSlotsForInterviewers } from "./interview-slots";
import {
  interviewSlots,
  jobs,
  jobStaffAssignments,
  orgMemberships,
  organizations,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  reachMutualForTest,
} from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);
const hoursLater = (base: Date, hours: number) => new Date(base.getTime() + hours * 3_600_000);

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
/** The default window: generously around every seeded slot. */
const window = () => ({ from: daysFromNow(-30), to: daysFromNow(60) });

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

async function seedPerson(name: string) {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedJob(overrides: { title?: string; assigneeOnly?: boolean } = {}) {
  const title = overrides.title ?? "Founding Engineer";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        assigneeOnly: overrides.assigneeOnly ?? false,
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

/** An active staff member (the visibility predicate's assignee arm requires the membership row). */
async function seedStaff(name: string, role: "admin" | "member" = "member") {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

async function assign(jobId: string, personId: string, role: "owner" | "interviewer") {
  await t.db.insert(jobStaffAssignments).values({
    organizationId,
    jobId,
    personId,
    role,
  });
}

/** A confirmed slot on a candidacy whose pair reached MUTUAL (the grant unfolds the name). */
async function seedCandidacySlot(input: {
  jobId: string;
  candidateName: string;
  startsAt: Date;
  endsAt: Date | null;
  status?: "proposed" | "confirmed" | "cancelled";
}) {
  const candidate = await seedPerson(input.candidateName);
  const applied = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: input.jobId });
  // The mutual reach opens the name under the default identity policy.
  await reachMutualForTest(t.db, { personId: candidate.id, jobId: input.jobId });
  return first(
    await t.db
      .insert(interviewSlots)
      .values({
        organizationId,
        candidacyId: applied.candidacy.id,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        status: input.status ?? "confirmed",
      })
      .returning(),
  );
}

/**
 * A confirmed slot on a candidacy WITHOUT the mutual reach — the pair holds
 * no grant, so the calendar shows the handle, not the name.
 */
async function seedUngrantedCandidacySlot(input: {
  jobId: string;
  candidateName: string;
  startsAt: Date;
  endsAt: Date | null;
}) {
  const candidate = await seedPerson(input.candidateName);
  const applied = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: input.jobId });
  return first(
    await t.db
      .insert(interviewSlots)
      .values({
        organizationId,
        candidacyId: applied.candidacy.id,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        status: "confirmed",
      })
      .returning(),
  );
}

describe("listConfirmedInterviewSlotsForInterviewers", () => {
  it("returns the candidacies' slots with job title and candidate name, ordered by start, folding the name by the pair's grant", async () => {
    const viewer = await seedStaff("Interviewer One");
    const job = await seedJob({ title: "SRE" });
    await assign(job.id, viewer.id, "interviewer");
    const later = await seedCandidacySlot({
      jobId: job.id,
      candidateName: "Yoshino Himuro",
      startsAt: daysFromNow(3),
      endsAt: hoursLater(daysFromNow(3), 1),
    });
    const earlier = await seedUngrantedCandidacySlot({
      jobId: job.id,
      candidateName: "Ritsu Shingyoji",
      startsAt: daysFromNow(2),
      endsAt: hoursLater(daysFromNow(2), 1),
    });

    const entries = await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
      personIds: [viewer.id],
      ...window(),
      viewer: { personId: viewer.id },
    });
    expect(entries.map((entry) => entry.id)).toEqual([earlier.id, later.id]);
    // The pair without the mutual reach holds no grant → the calendar names
    // the handle (ADR-0200); the MUTUAL pair's grant keeps the real name.
    expect(entries[0]).toMatchObject({
      personId: viewer.id,
      jobTitle: "SRE",
    });
    expect(entries[0]?.candidateName).toMatch(/^[0-9A-Z]{4}$/);
    expect(entries[0]?.candidateName).not.toBe("Ritsu Shingyoji");
    expect(entries[1]).toMatchObject({
      personId: viewer.id,
      jobTitle: "SRE",
      candidateName: "Yoshino Himuro",
    });
  });

  it("returns confirmed only — proposed and cancelled never surface", async () => {
    const viewer = await seedStaff("Interviewer Two");
    const job = await seedJob();
    await assign(job.id, viewer.id, "interviewer");
    await seedCandidacySlot({
      jobId: job.id,
      candidateName: "Proposed",
      startsAt: daysFromNow(1),
      endsAt: hoursLater(daysFromNow(1), 1),
      status: "proposed",
    });
    await seedCandidacySlot({
      jobId: job.id,
      candidateName: "Canceled",
      startsAt: daysFromNow(2),
      endsAt: hoursLater(daysFromNow(2), 1),
      status: "cancelled",
    });

    const entries = await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
      personIds: [viewer.id],
      ...window(),
      viewer: { personId: viewer.id },
    });
    expect(entries).toEqual([]);
  });

  it("narrows by interviewer assignment: owner-only staff and out-of-list interviewers yield nothing; two listed interviewers on one job yield one row each", async () => {
    const interviewerA = await seedStaff("Interviewer A");
    const interviewerB = await seedStaff("Interviewer B");
    const ownerOnly = await seedStaff("Owner");
    const job = await seedJob();
    await assign(job.id, interviewerA.id, "interviewer");
    await assign(job.id, interviewerB.id, "interviewer");
    await assign(job.id, ownerOnly.id, "owner");
    const slot = await seedCandidacySlot({
      jobId: job.id,
      candidateName: "Prospect",
      startsAt: daysFromNow(1),
      endsAt: hoursLater(daysFromNow(1), 1),
    });

    const both = await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
      personIds: [interviewerA.id, interviewerB.id, ownerOnly.id],
      ...window(),
      viewer: { personId: interviewerA.id },
    });
    // One row per listed interviewer. Compare SORTED: the read's final
    // tiebreak is the interviewer personId, and two random UUIDs land in
    // either order run to run — the set is the contract, not the coin flip.
    const byPersonId = (rows: { personId: string; id: string }[]) =>
      rows
        .map((entry) => ({ personId: entry.personId, id: entry.id }))
        .sort((a, b) => a.personId.localeCompare(b.personId));
    expect(byPersonId(both)).toEqual(
      byPersonId([
        { personId: interviewerA.id, id: slot.id },
        { personId: interviewerB.id, id: slot.id },
      ]),
    );

    const onlyB = await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
      personIds: [interviewerB.id],
      ...window(),
      viewer: { personId: interviewerB.id },
    });
    expect(onlyB.map((entry) => entry.personId)).toEqual([interviewerB.id]);
  });

  it("windows by overlap: outside-window excluded, spanning included, ends_at NULL is a point at its start", async () => {
    const viewer = await seedStaff("Interviewer Three");
    const job = await seedJob();
    await assign(job.id, viewer.id, "interviewer");
    const inside = await seedCandidacySlot({
      jobId: job.id,
      candidateName: "Within window",
      startsAt: daysFromNow(1),
      endsAt: hoursLater(daysFromNow(1), 1),
    });
    // Spans the window's `from` edge: starts before, ends after.
    const spanning = await seedCandidacySlot({
      jobId: job.id,
      candidateName: "Spanning",
      startsAt: daysFromNow(-1),
      endsAt: hoursLater(daysFromNow(1), 0),
    });
    await seedCandidacySlot({
      jobId: job.id,
      candidateName: "Before window",
      startsAt: daysFromNow(-10),
      endsAt: hoursLater(daysFromNow(-10), 1),
    });
    const point = await seedCandidacySlot({
      jobId: job.id,
      candidateName: "Point",
      startsAt: daysFromNow(2),
      endsAt: null,
    });
    await seedCandidacySlot({
      jobId: job.id,
      candidateName: "Point before window",
      startsAt: daysFromNow(-2),
      endsAt: null,
    });

    const entries = await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
      personIds: [viewer.id],
      from: daysFromNow(0),
      to: daysFromNow(10),
      viewer: { personId: viewer.id },
    });
    expect(entries.map((entry) => entry.id).sort()).toEqual(
      [inside.id, spanning.id, point.id].sort(),
    );
  });

  it("drops garbage personIds; an empty remainder and a foreign organization both list empty", async () => {
    const viewer = await seedStaff("Interviewer Four");
    const job = await seedJob();
    await assign(job.id, viewer.id, "interviewer");
    await seedCandidacySlot({
      jobId: job.id,
      candidateName: "Prospect",
      startsAt: daysFromNow(1),
      endsAt: hoursLater(daysFromNow(1), 1),
    });

    expect(
      await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
        personIds: ["not-a-uuid", "'; DROP TABLE interview_slots; --"],
        ...window(),
        viewer: { personId: viewer.id },
      }),
    ).toEqual([]);
    // Garbage ids are dropped, valid ones still serve.
    expect(
      await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
        personIds: ["not-a-uuid", viewer.id],
        ...window(),
        viewer: { personId: viewer.id },
      }),
    ).toHaveLength(1);
    // The context's organization scopes the read — a foreign org sees nothing.
    expect(
      await listConfirmedInterviewSlotsForInterviewers(
        t.db,
        { organizationId: otherOrganizationId },
        {
          personIds: [viewer.id],
          ...window(),
          viewer: { personId: viewer.id },
        },
      ),
    ).toEqual([]);
  });

  it("composes the staff visibility predicate: an assignee_only job's interviews vanish for non-assignee viewers and unbound callers, and stay visible to assignees", async () => {
    const interviewer = await seedStaff("Interviewer Five");
    const outsider = await seedStaff("Not assigned");
    const job = await seedJob({ title: "Top secret job", assigneeOnly: true });
    await assign(job.id, interviewer.id, "interviewer");
    const slot = await seedCandidacySlot({
      jobId: job.id,
      candidateName: "Prospect",
      startsAt: daysFromNow(1),
      endsAt: hoursLater(daysFromNow(1), 1),
    });

    const asAssignee = await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
      personIds: [interviewer.id],
      ...window(),
      viewer: { personId: interviewer.id },
    });
    expect(asAssignee.map((entry) => entry.id)).toEqual([slot.id]);

    // The same row set, read by a non-assignee member: the row is GONE — the
    // team view never leaks a confidential job's interviews (ADR-0149).
    expect(
      await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
        personIds: [interviewer.id],
        ...window(),
        viewer: { personId: outsider.id },
      }),
    ).toEqual([]);
    expect(
      await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
        personIds: [interviewer.id],
        ...window(),
        viewer: { personId: null },
      }),
    ).toEqual([]);
  });
});
