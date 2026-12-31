import { randomUUID } from "node:crypto";
import { CANDIDATE_PROFILE_VERSION, type CandidateProfile } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordInterest } from "./interests";
import { listInterestedPairsForOrganization } from "./job-fit-interest-pairs";
import { registerMatchDeclineCore, releaseMatchDecline } from "./match-declines";
import { interests, jobs, organizations, orgMemberships, type Person, persons } from "./schema";
import { createTestDb, first, seedJob, type TestDb, truncateAll } from "./testing/harness";
import { withTransaction } from "./transaction";

const NOW = new Date("2026-09-25T03:00:00Z"); // clock-free: listInterestedPairsForOrganization receives NOW. recordInterest only orders occurredAt. Publication and refusal checks only test for null.

let t: TestDb;
let organizationId: string;
let staff: Person;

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
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
  staff = await seedPerson("Taro Recruiter");
  await t.db.insert(orgMemberships).values({ organizationId, personId: staff.id, role: "member" });
});

async function seedPerson(name = "Taro Candidate"): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as CandidateProfile,
      })
      .returning(),
  );
}

async function publishedJob(title: string): Promise<string> {
  return await seedJob(t.db, organizationId, { title, publishedAt: NOW });
}

async function verb(
  person: Person,
  jobId: string,
  kind: "interested" | "withdrawn" | "passed" | "saved",
  at: Date,
): Promise<void> {
  await recordInterest(t.db, null, {
    actorToken: person.subjectToken,
    direction: "person_to_job",
    kind,
    personToken: person.subjectToken,
    jobId,
    occurredAt: at,
  });
}

async function offer(person: Person, jobId: string, at: Date): Promise<void> {
  await recordInterest(t.db, context(), {
    actorToken: staff.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: person.subjectToken,
    jobId,
    occurredAt: at,
  });
}

const read = (limit = 100) =>
  listInterestedPairsForOrganization(t.db, context(), { limit, now: NOW });

describe("the set — the candidate's standing interest, the company not yet answering (AC4)", () => {
  it("a standing interest is a pair; a withdrawn one, a company pass, a mutual pair and a private star are not; releasing the pass brings the pair back", async () => {
    const standing = await seedPerson("Interested");
    const withdrawn = await seedPerson("Undo");
    const passed = await seedPerson("Declined");
    const mutual = await seedPerson("Mutual");
    const starred = await seedPerson("Star only");
    const jobId = await publishedJob("SRE");
    const t0 = new Date(NOW.getTime() - 60 * 60_000);
    await verb(standing, jobId, "interested", t0);
    await verb(withdrawn, jobId, "interested", t0);
    await verb(withdrawn, jobId, "withdrawn", new Date(t0.getTime() + 1_000));
    await verb(passed, jobId, "interested", t0);
    await verb(mutual, jobId, "interested", t0);
    await offer(mutual, jobId, new Date(t0.getTime() + 1_000));
    await verb(starred, jobId, "saved", t0);
    const decline = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: passed.id,
        seat: { kind: "job", jobId },
        kind: "match_passed",
        decidedBy: staff.id,
      }),
    );

    expect(await read()).toEqual([{ personId: standing.id, jobId, interestedAt: t0 }]);

    await releaseMatchDecline(t.db, context(), { personId: staff.id }, { declineId: decline.id });
    expect((await read()).map((pair) => pair.personId).sort()).toEqual(
      [standing.id, passed.id].sort(),
    );
  });

  it("the company's org-wide company_unfit takes the person out of every job's pair; another job's decline does not", async () => {
    const person = await seedPerson();
    const other = await seedPerson("Different Person");
    const jobA = await publishedJob("A");
    const jobB = await publishedJob("B");
    await verb(person, jobA, "interested", NOW);
    await verb(person, jobB, "interested", NOW);
    await verb(other, jobA, "interested", NOW);
    await withTransaction(t.db, async (tx) => {
      await registerMatchDeclineCore(tx, context(), {
        personId: person.id,
        seat: { kind: "job", jobId: jobA },
        kind: "company_unfit",
        note: "Poor fit for every job at this company",
        decidedBy: staff.id,
      });
      await registerMatchDeclineCore(tx, context(), {
        personId: other.id,
        seat: { kind: "job", jobId: jobB },
        kind: "match_passed",
        decidedBy: staff.id,
      });
    });

    expect(await read()).toEqual([{ personId: other.id, jobId: jobA, interestedAt: NOW }]);
  });

  it("another organization's pairs, an erased person, a job unpublished since and a re-expressed interest after withdrawal read as the fold and the faces read them", async () => {
    const person = await seedPerson();
    const erased = await seedPerson("Erased");
    const jobId = await publishedJob("SRE");
    const unpublishedSince = await publishedJob("Retracted job");
    await verb(person, unpublishedSince, "interested", NOW);
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, unpublishedSince));
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Separate Company" }).returning(),
    ).id;
    const foreignJob = await seedJob(t.db, otherOrg, { title: "Elsewhere", publishedAt: NOW });
    const t0 = new Date(NOW.getTime() - 3 * 60_000);
    await verb(person, jobId, "interested", t0);
    await verb(person, jobId, "withdrawn", new Date(t0.getTime() + 1_000));
    await verb(person, jobId, "interested", new Date(t0.getTime() + 2_000));
    await verb(person, foreignJob, "interested", t0);
    await verb(erased, jobId, "interested", t0);
    await t.db.delete(persons).where(eq(persons.id, erased.id));
    // The erased person's verbs outlive the row.
    expect(
      await t.db.select().from(interests).where(eq(interests.personToken, erased.subjectToken)),
    ).toHaveLength(1);

    expect(await read()).toEqual([
      { personId: person.id, jobId, interestedAt: new Date(t0.getTime() + 2_000) },
    ]);
    expect(
      await listInterestedPairsForOrganization(
        t.db,
        { organizationId: otherOrg },
        { limit: 10, now: NOW },
      ),
    ).toEqual([{ personId: person.id, jobId: foreignJob, interestedAt: t0 }]);
  });
});

describe("the order and the ceiling (AC7)", () => {
  it("newest interest first, `limit` is one ceiling over the leg, and a non-positive limit is refused", async () => {
    const jobId = await publishedJob("SRE");
    const people = await Promise.all(
      ["One", "Two", "Three"].map((name) => seedPerson(`Candidate ${name}`)),
    );
    for (const [index, person] of people.entries()) {
      const interestedAtMs = NOW.getTime() - (3 - index) * 60_000;
      await verb(person, jobId, "interested", new Date(interestedAtMs));
    }

    expect((await read()).map((pair) => pair.personId)).toEqual(
      [...people].reverse().map((person) => person.id),
    );
    expect((await read(2)).map((pair) => pair.personId)).toEqual(
      [people[2]?.id, people[1]?.id].filter((id) => id !== undefined),
    );
    await expect(read(0)).rejects.toThrow(RangeError);
    await expect(
      listInterestedPairsForOrganization(t.db, context(), { limit: 1.5, now: NOW }),
    ).rejects.toThrow(RangeError);
    expect(
      await listInterestedPairsForOrganization(
        t.db,
        { organizationId: randomUUID() },
        { limit: 10, now: NOW },
      ),
    ).toEqual([]);
  });
});
