import { randomUUID } from "node:crypto";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordInterest } from "./interests";
import { eq } from "drizzle-orm";
import {
  interests,
  jobStaffAssignments,
  matchCards,
  orgMemberships,
  organizations,
  persons,
} from "./schema";
import {
  isPersonSurfacedToOrganization,
  isPersonSurfacedToStaff,
  surfacedPersonIdsToStaff,
} from "./surfaced-person";
import {
  createTestDb,
  first,
  seedEngineExposure,
  seedJob,
  type TestDb,
  truncateAll,
} from "./testing/harness";

/** Real-database coverage of the two "surfaced person" reads, per organization and per staff member (ADR-0056). */

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;
let jobId: string;
let otherJobId: string;

const context = () => ({ organizationId });
const otherContext = () => ({ organizationId: otherOrganizationId });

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
  jobId = await seedJob(t.db, organizationId, { publishedAt: new Date() });
  otherJobId = await seedJob(t.db, otherOrganizationId, { publishedAt: new Date() });
});

async function seedCandidate() {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: "Ichiro Candidate",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Ichiro Candidate" },
          // One work entry: the interested verb's material gate (work or education).
          work: [{ name: "Acme", position: "Engineer" }],
          // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
        } as any,
      })
      .returning(),
  );
}

async function candidateVerb(
  candidate: { subjectToken: string },
  input: {
    organizationId: string;
    jobId: string;
    kind: "interested" | "withdrawn" | "saved" | "dismissed";
  },
) {
  await recordInterest(
    t.db,
    { organizationId: input.organizationId },
    {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: input.kind,
      personToken: candidate.subjectToken,
      jobId: input.jobId,
    },
  );
}

describe("a candidate who surfaced to the organization", () => {
  it("is surfaced by one match card of the organization, answered or not", async () => {
    const candidate = await seedCandidate();
    await t.db.insert(matchCards).values({
      personId: candidate.id,
      jobId,
      organizationId,
      round: 1,
      position: 0,
      answeredAt: new Date(),
      answer: "passed",
    });
    expect(await isPersonSurfacedToOrganization(t.db, context(), candidate.id)).toBe(true);
    expect(await isPersonSurfacedToOrganization(t.db, otherContext(), candidate.id)).toBe(false);
  });

  it("is surfaced by one engine exposure stamped with one of the organization's jobs", async () => {
    const candidate = await seedCandidate();
    await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId });
    expect(await isPersonSurfacedToOrganization(t.db, context(), candidate.id)).toBe(true);
    expect(await isPersonSurfacedToOrganization(t.db, otherContext(), candidate.id)).toBe(false);
  });

  it("is surfaced by the candidate's own interested on one of the organization's jobs, and stays surfaced after a withdrawal", async () => {
    const candidate = await seedCandidate();
    await candidateVerb(candidate, { organizationId, jobId, kind: "interested" });
    expect(await isPersonSurfacedToOrganization(t.db, context(), candidate.id)).toBe(true);
    await candidateVerb(candidate, { organizationId, jobId, kind: "withdrawn" });
    expect(await isPersonSurfacedToOrganization(t.db, context(), candidate.id)).toBe(true);
    expect(await isPersonSurfacedToOrganization(t.db, otherContext(), candidate.id)).toBe(false);
  });
});

describe("a candidate who never surfaced to the organization", () => {
  it("with no record at all is not surfaced", async () => {
    const candidate = await seedCandidate();
    expect(await isPersonSurfacedToOrganization(t.db, context(), candidate.id)).toBe(false);
  });

  it("matched or interested only at another organization is not surfaced", async () => {
    const candidate = await seedCandidate();
    await t.db.insert(matchCards).values({
      personId: candidate.id,
      jobId: otherJobId,
      organizationId: otherOrganizationId,
      round: 1,
      position: 0,
    });
    await candidateVerb(candidate, {
      organizationId: otherOrganizationId,
      jobId: otherJobId,
      kind: "interested",
    });
    await seedEngineExposure(t.db, otherContext(), {
      personToken: candidate.subjectToken,
      jobId: otherJobId,
    });
    expect(await isPersonSurfacedToOrganization(t.db, context(), candidate.id)).toBe(false);
  });

  it("who only saved or dismissed the organization's job is not surfaced", async () => {
    const saver = await seedCandidate();
    await candidateVerb(saver, { organizationId, jobId, kind: "saved" });
    const dismisser = await seedCandidate();
    await candidateVerb(dismisser, { organizationId, jobId, kind: "dismissed" });
    expect(await isPersonSurfacedToOrganization(t.db, context(), saver.id)).toBe(false);
    expect(await isPersonSurfacedToOrganization(t.db, context(), dismisser.id)).toBe(false);
  });

  it("shown to the organization with no job stamp, or stamped with another organization's job, is not surfaced", async () => {
    const unstamped = await seedCandidate();
    await seedEngineExposure(t.db, context(), { personToken: unstamped.subjectToken, jobId: null });
    const foreignStamp = await seedCandidate();
    await seedEngineExposure(t.db, context(), {
      personToken: foreignStamp.subjectToken,
      jobId: otherJobId,
    });
    expect(await isPersonSurfacedToOrganization(t.db, context(), unstamped.id)).toBe(false);
    expect(await isPersonSurfacedToOrganization(t.db, context(), foreignStamp.id)).toBe(false);
  });

  it("an id that is no UUID or names no person is not surfaced", async () => {
    expect(await isPersonSurfacedToOrganization(t.db, context(), "not-a-uuid")).toBe(false);
    expect(await isPersonSurfacedToOrganization(t.db, context(), randomUUID())).toBe(false);
  });
});

describe("a candidate who surfaced to the staff member through a job they can see", () => {
  async function seedMember(role: "admin" | "member") {
    const staff = await seedCandidate();
    await t.db.insert(orgMemberships).values({ organizationId, personId: staff.id, role });
    return { personId: staff.id };
  }

  // One record of each kind on one job, so a case can ask each kind alone.
  const records = [
    {
      kind: "match card",
      seed: async (candidate: { id: string }, onJob: string) => {
        await t.db.insert(matchCards).values({
          personId: candidate.id,
          jobId: onJob,
          organizationId,
          round: 1,
          position: 0,
        });
      },
    },
    {
      kind: "job-stamped exposure",
      seed: async (candidate: { subjectToken: string }, onJob: string) => {
        await seedEngineExposure(t.db, context(), {
          personToken: candidate.subjectToken,
          jobId: onJob,
        });
      },
    },
    {
      kind: "candidate's own interested",
      seed: async (candidate: { subjectToken: string }, onJob: string) => {
        await candidateVerb(candidate, { organizationId, jobId: onJob, kind: "interested" });
      },
    },
  ] as const;

  for (const record of records) {
    it(`counts a ${record.kind} on a job open to every staff member for every staff member`, async () => {
      const member = await seedMember("member");
      const admin = await seedMember("admin");
      const candidate = await seedCandidate();
      await record.seed(candidate, jobId);
      expect(await isPersonSurfacedToStaff(t.db, context(), member, candidate.id)).toBe(true);
      expect(await isPersonSurfacedToStaff(t.db, context(), admin, candidate.id)).toBe(true);
    });

    it(`counts a ${record.kind} on an assignee-only job for its assignee, not for another staff member, and for an admin once no assignee is left`, async () => {
      const assignee = await seedMember("member");
      const other = await seedMember("member");
      const admin = await seedMember("admin");
      const assigneeOnlyJobId = await seedJob(t.db, organizationId, {
        assigneeOnly: true,
        publishedAt: new Date(),
      });
      await t.db.insert(jobStaffAssignments).values({
        organizationId,
        jobId: assigneeOnlyJobId,
        personId: assignee.personId,
        role: "owner",
      });
      const candidate = await seedCandidate();
      await record.seed(candidate, assigneeOnlyJobId);
      expect(await isPersonSurfacedToStaff(t.db, context(), assignee, candidate.id)).toBe(true);
      expect(await isPersonSurfacedToStaff(t.db, context(), other, candidate.id)).toBe(false);
      expect(await isPersonSurfacedToStaff(t.db, context(), admin, candidate.id)).toBe(false);
      // The organization met the person all the same: the pool's read is unchanged.
      expect(await isPersonSurfacedToOrganization(t.db, context(), candidate.id)).toBe(true);
      await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, assignee.personId));
      expect(await isPersonSurfacedToStaff(t.db, context(), admin, candidate.id)).toBe(true);
      expect(await isPersonSurfacedToStaff(t.db, context(), other, candidate.id)).toBe(false);
    });
  }

  it("counts the organization's proposal of a job the staff member can see, and a proposal of an assignee-only job for its assignee alone; the organization-level read counts no proposal", async () => {
    const assignee = await seedMember("member");
    const other = await seedMember("member");
    const keptJobId = await seedJob(t.db, organizationId, {
      assigneeOnly: true,
      publishedAt: new Date(),
    });
    await t.db.insert(jobStaffAssignments).values({
      organizationId,
      jobId: keptJobId,
      personId: assignee.personId,
      role: "owner",
    });
    const assigneeToken = first(
      await t.db.select().from(persons).where(eq(persons.id, assignee.personId)),
    ).subjectToken;
    const propose = (candidate: { subjectToken: string }, onJob: string) =>
      t.db.insert(interests).values({
        organizationId,
        provenance: "provided",
        occurredAt: new Date(),
        actorToken: assigneeToken,
        direction: "job_to_person",
        personToken: candidate.subjectToken,
        jobId: onJob,
        kind: "offered",
      });
    const candidate = await seedCandidate();
    await propose(candidate, keptJobId);
    expect(await isPersonSurfacedToStaff(t.db, context(), assignee, candidate.id)).toBe(true);
    expect(await isPersonSurfacedToStaff(t.db, context(), other, candidate.id)).toBe(false);
    expect(await isPersonSurfacedToOrganization(t.db, context(), candidate.id)).toBe(false);
    await propose(candidate, jobId);
    expect(await isPersonSurfacedToStaff(t.db, context(), other, candidate.id)).toBe(true);
    expect(await isPersonSurfacedToOrganization(t.db, context(), candidate.id)).toBe(false);
  });

  it("is false for a person with no record, an id that is no UUID and an id that names no person", async () => {
    const member = await seedMember("member");
    const candidate = await seedCandidate();
    expect(await isPersonSurfacedToStaff(t.db, context(), member, candidate.id)).toBe(false);
    expect(await isPersonSurfacedToStaff(t.db, context(), member, "not-a-uuid")).toBe(false);
    expect(await isPersonSurfacedToStaff(t.db, context(), member, randomUUID())).toBe(false);
  });
  it("over many ids at once returns only the ids the staff member met, in lower case, and a viewer with no person sees the jobs open to everyone", async () => {
    const assignee = await seedMember("member");
    const other = await seedMember("member");
    const assigneeOnlyJobId = await seedJob(t.db, organizationId, {
      assigneeOnly: true,
      publishedAt: new Date(),
    });
    await t.db.insert(jobStaffAssignments).values({
      organizationId,
      jobId: assigneeOnlyJobId,
      personId: assignee.personId,
      role: "owner",
    });
    const met = await seedCandidate();
    await candidateVerb(met, { organizationId, jobId, kind: "interested" });
    const metOnHiddenJob = await seedCandidate();
    await candidateVerb(metOnHiddenJob, {
      organizationId,
      jobId: assigneeOnlyJobId,
      kind: "interested",
    });
    const neverMet = await seedCandidate();
    await candidateVerb(neverMet, { organizationId, jobId, kind: "saved" });
    const named = [
      met.id.toUpperCase(),
      metOnHiddenJob.id,
      neverMet.id,
      "not-a-uuid",
      randomUUID(),
    ];
    expect(await surfacedPersonIdsToStaff(t.db, context(), other, named)).toEqual(
      new Set([met.id]),
    );
    expect(await surfacedPersonIdsToStaff(t.db, context(), assignee, named)).toEqual(
      new Set([met.id, metOnHiddenJob.id]),
    );
    expect(await surfacedPersonIdsToStaff(t.db, context(), { personId: null }, named)).toEqual(
      new Set([met.id]),
    );
    expect(await surfacedPersonIdsToStaff(t.db, otherContext(), assignee, named)).toEqual(
      new Set(),
    );
    expect(await surfacedPersonIdsToStaff(t.db, context(), assignee, [])).toEqual(new Set());
  });
});
