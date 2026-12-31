import type { OrgMemberRole } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getJobPeople, saveJobPeople } from "./job-staff";
import { removeOrgMember } from "./org";
import { jobs, jobStaffAssignments, organizations, orgMemberships, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };
const EMPTY = { owners: [], interviewers: [] };

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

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
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
});

async function seedMember(
  name: string,
  options: { organizationId?: string; role?: OrgMemberRole; membership?: boolean } = {},
) {
  const owner = options.organizationId ?? organizationId;
  const person = first(await t.db.insert(persons).values({ name, resume }).returning());
  if (options.membership !== false) {
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: owner, personId: person.id, role: options.role ?? "member" });
  }
  return person;
}

async function seedJob() {
  const title = "Founding SRE";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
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

describe("job-staff choke points", () => {
  it("save→get roundtrips both roles with names, name-ascending", async () => {
    const job = await seedJob();
    const yuki = await seedMember("yuki");
    const aoi = await seedMember("aoi");
    const mio = await seedMember("mio");
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: {
        owners: [yuki.id, aoi.id],
        interviewers: [mio.id],
      },
    });
    await expect(getJobPeople(t.db, context(), job.id)).resolves.toEqual({
      owners: [
        { personId: aoi.id, name: "aoi" },
        { personId: yuki.id, name: "yuki" },
      ],
      interviewers: [{ personId: mio.id, name: "mio" }],
    });
  });

  it("the same person may hold owner and interviewer (cross-role overlap)", async () => {
    const job = await seedJob();
    const yuki = await seedMember("yuki");
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [yuki.id], interviewers: [yuki.id] },
    });
    const people = await getJobPeople(t.db, context(), job.id);
    expect(people.owners).toEqual([{ personId: yuki.id, name: "yuki" }]);
    expect(people.interviewers).toEqual([{ personId: yuki.id, name: "yuki" }]);
  });

  it("a second save whole-replaces the assignment set (no stale rows)", async () => {
    const job = await seedJob();
    const yuki = await seedMember("yuki");
    const aoi = await seedMember("aoi");
    const mio = await seedMember("mio");
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [yuki.id, aoi.id], interviewers: [mio.id] },
    });
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [aoi.id], interviewers: [] },
    });
    const rows = await t.db.select().from(jobStaffAssignments);
    expect(rows).toHaveLength(1);
    await expect(getJobPeople(t.db, context(), job.id)).resolves.toEqual({
      owners: [{ personId: aoi.id, name: "aoi" }],
      interviewers: [],
    });
  });

  it("rejects empty owners with ZodError before writing", async () => {
    const job = await seedJob();
    await expect(
      saveJobPeople(t.db, context(), {
        jobId: job.id,
        actorPersonId: null,
        people: { owners: [], interviewers: [] },
      }),
    ).rejects.toThrow();
    await expect(t.db.select().from(jobStaffAssignments)).resolves.toHaveLength(0);
  });

  it.each(["owner", "interviewer"] as const)(
    "an evaluator as %s refuses with not_full_staff and writes nothing",
    async (role) => {
      const job = await seedJob();
      const yuki = await seedMember("yuki");
      const evalSeat = await seedMember("eva", { role: "evaluator" });
      await expect(
        saveJobPeople(t.db, context(), {
          jobId: job.id,
          actorPersonId: null,
          people: {
            owners: role === "owner" ? [evalSeat.id] : [yuki.id],
            interviewers: role === "interviewer" ? [evalSeat.id] : [],
          },
        }),
      ).rejects.toMatchObject({ name: "JobStaffRefusedError", reason: "not_full_staff" });
      await expect(t.db.select().from(jobStaffAssignments)).resolves.toHaveLength(0);
    },
  );

  it("a non-member person refuses with not_org_member — cross-organization and garbage ids are the same refusal", async () => {
    const job = await seedJob();
    const stranger = await seedMember("stranger", { membership: false });
    const foreign = await seedMember("foreign", { organizationId: otherOrganizationId });
    for (const personId of [stranger.id, foreign.id, "00000000-0000-4000-8000-000000000000"]) {
      await expect(
        saveJobPeople(t.db, context(), {
          jobId: job.id,
          actorPersonId: null,
          people: { owners: [personId], interviewers: [] },
        }),
      ).rejects.toMatchObject({ name: "JobStaffRefusedError", reason: "not_org_member" });
    }
    await expect(t.db.select().from(jobStaffAssignments)).resolves.toHaveLength(0);
  });

  it("the database rejects an unknown role even on a direct INSERT", async () => {
    const job = await seedJob();
    const yuki = await seedMember("yuki");
    const rejection = await t.db
      .insert(jobStaffAssignments)
      .values({
        organizationId: organizationId,
        jobId: job.id,
        personId: yuki.id,
        role: "unknown_role" as never,
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(rejection).not.toBeNull();
    await expect(t.db.select().from(jobStaffAssignments)).resolves.toHaveLength(0);
  });

  it("another organization's context gets the empty shape and a zero-write job_not_found on save", async () => {
    const job = await seedJob();
    const yuki = await seedMember("yuki");
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [yuki.id], interviewers: [] },
    });
    await expect(getJobPeople(t.db, otherContext(), job.id)).resolves.toEqual(EMPTY);
    const foreignOwner = await seedMember("foreign owner", { organizationId: otherOrganizationId });
    await expect(
      saveJobPeople(t.db, otherContext(), {
        jobId: job.id,
        actorPersonId: null,
        people: { owners: [foreignOwner.id], interviewers: [] },
      }),
    ).rejects.toMatchObject({ name: "JobStaffRefusedError", reason: "job_not_found" });
    const rows = await t.db.select().from(jobStaffAssignments);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.personId).toBe(yuki.id);
  });

  it("a garbage jobId is the same indistinguishable answer (no existence oracle)", async () => {
    const yuki = await seedMember("yuki");
    await expect(getJobPeople(t.db, context(), "not-a-uuid")).resolves.toEqual(EMPTY);
    await expect(
      getJobPeople(t.db, context(), "00000000-0000-4000-8000-000000000000"),
    ).resolves.toEqual(EMPTY);
    for (const jobId of ["not-a-uuid", "00000000-0000-4000-8000-000000000000"]) {
      await expect(
        saveJobPeople(t.db, context(), {
          jobId,
          actorPersonId: null,
          people: { owners: [yuki.id], interviewers: [] },
        }),
      ).rejects.toMatchObject({ name: "JobStaffRefusedError", reason: "job_not_found" });
    }
    await expect(t.db.select().from(jobStaffAssignments)).resolves.toHaveLength(0);
  });

  it("deleting the person cascades only their assignments away", async () => {
    const job = await seedJob();
    const yuki = await seedMember("yuki");
    const aoi = await seedMember("aoi");
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [yuki.id, aoi.id], interviewers: [yuki.id] },
    });
    await t.db.delete(persons).where(eq(persons.id, yuki.id));
    const rows = await t.db.select().from(jobStaffAssignments);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.personId).toBe(aoi.id);
    await expect(t.db.select().from(jobs)).resolves.toHaveLength(1);
  });

  it("deleting the job cascades its assignments away", async () => {
    const job = await seedJob();
    const yuki = await seedMember("yuki");
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [yuki.id], interviewers: [] },
    });
    await t.db.delete(jobs).where(eq(jobs.id, job.id));
    await expect(t.db.select().from(jobStaffAssignments)).resolves.toHaveLength(0);
  });

  it("a job with zero assignments reads the empty shape (additive — no backfill)", async () => {
    const job = await seedJob();
    await expect(getJobPeople(t.db, context(), job.id)).resolves.toEqual(EMPTY);
  });
});

describe("seat removal keeps assignment rows — the read gates on membership (ADR-0149)", () => {
  it("a removed owner leaves getJobPeople while the seated interviewer stays — and their assignment rows survive in the table", async () => {
    const job = await seedJob();
    const owner = await seedMember("Osamu Owner");
    const interviewer = await seedMember("Ichiko Interviewer");
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [owner.id], interviewers: [interviewer.id] },
    });
    await removeOrgMember(t.db, context(), { personId: owner.id });
    await expect(getJobPeople(t.db, context(), job.id)).resolves.toEqual({
      owners: [],
      interviewers: [{ personId: interviewer.id, name: "Ichiko Interviewer" }],
    });
    // The keep ruling: removal swept NOTHING — both rows sit in the table,
    // the removed owner's included; only the read hides the seatless one.
    const rows = await t.db.select().from(jobStaffAssignments);
    expect(rows.map((row) => row.personId).sort()).toEqual([owner.id, interviewer.id].sort());
  });

  it("membership in ANOTHER organization does not revive the ghost — the gate joins the assignment's own organization", async () => {
    const job = await seedJob();
    const owner = await seedMember("Osamu Owner");
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [owner.id], interviewers: [] },
    });
    await removeOrgMember(t.db, context(), { personId: owner.id });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: owner.id, role: "member" });
    await expect(getJobPeople(t.db, context(), job.id)).resolves.toEqual(EMPTY);
  });

  it("re-granting the seat restores the person with NO re-assignment (row-preserving roundtrip)", async () => {
    const job = await seedJob();
    const owner = await seedMember("Osamu Owner");
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [owner.id], interviewers: [] },
    });
    await removeOrgMember(t.db, context(), { personId: owner.id });
    await expect(getJobPeople(t.db, context(), job.id)).resolves.toEqual(EMPTY);
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: owner.id, role: "member" });
    await expect(getJobPeople(t.db, context(), job.id)).resolves.toEqual({
      owners: [{ personId: owner.id, name: "Osamu Owner" }],
      interviewers: [],
    });
  });
});
