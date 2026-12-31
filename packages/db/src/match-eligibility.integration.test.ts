import {
  type CandidacyState,
  type CandidateProfile,
  candidateProfileMatchReadiness,
  candidateProfileSchema,
  deriveMatchingLens,
  type JobConditionRule,
  type PrivateConditionRule,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
  MOBILITY_LEVELS,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addCandidateRefusal } from "./candidate-refusals";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { registerMatchDeclineCore, releaseMatchDecline } from "./match-declines";
import { addOrgMember, removeOrgMember } from "./org";
import { withTransaction } from "./transaction";
import {
  candidateDesiredLocationsSql,
  candidateMatchingIntentSql,
  candidateProfileMaterialSql,
  countMatchExclusions,
  matchEligibilitySql,
  type MatchServeDirection,
} from "./match-eligibility";
import {
  candidacies,
  candidatePrivateConditions,
  jobConditions,
  jobs,
  organizations,
  orgMemberships,
  persons,
  requisitions,
} from "./schema";
import {
  createTestDb,
  first,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "./testing/harness";

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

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
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
});

async function seedJob(owner = organizationId, title = "Founding SRE") {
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

async function seedPerson(name: string, openToWork?: boolean) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name },
          ...(openToWork !== undefined && { openToWork }),
        } as CandidateProfile,
      })
      .returning(),
  );
}

async function seedCandidacy(input: { jobId: string; personId: string; state: CandidacyState }) {
  // ONE requisition per (organization, job) — reuse the seat when it exists.
  const seat = first(
    await t.db
      .insert(requisitions)
      .values({ organizationId, jobId: input.jobId, state: "open" })
      .onConflictDoUpdate({
        target: [requisitions.organizationId, requisitions.jobId],
        set: { state: "open" },
      })
      .returning(),
  );
  await t.db.insert(candidacies).values({
    organizationId,
    requisitionId: seat.id,
    personId: input.personId,
    state: input.state,
    appliedAt: new Date(),
    stateChangedAt: new Date(),
  });
}

describe("countMatchExclusions counting boundary", () => {
  it("active_candidacy_elsewhere counts other-seat ACTIVE pairs; the served seat and terminal states are exempt", async () => {
    const served = await seedJob();
    const otherSeat = await seedJob(organizationId, "Other seat");
    const onOtherSeat = await seedPerson("Active in another seat");
    const onServedSeat = await seedPerson("Active in this seat");
    const withdrawn = await seedPerson("Withdrawn");
    await seedCandidacy({
      jobId: otherSeat.id,
      personId: onOtherSeat.id,
      state: "interviewing",
    });
    await seedCandidacy({
      jobId: served.id,
      personId: onServedSeat.id,
      state: "applied",
    });
    await seedCandidacy({
      jobId: otherSeat.id,
      personId: withdrawn.id,
      state: "withdrawn",
    });

    const counts = await countMatchExclusions(
      t.db,
      context(),
      { personId: null },
      { jobId: served.id },
    );
    expect(counts).toEqual({
      active_candidacy_elsewhere: 1,
      closed_org_member: 0,
      declined: 0,
      self: 0,
      no_profile_material: 2,
      no_desired_locations: 0,
      job_rule_hit: 0,
    });
  });

  it("closed_org_member counts ANY-org membership ∧ ¬openToWork; openToWork=true escapes", async () => {
    const job = await seedJob();
    const closedMember = await seedPerson("Member with private intent");
    const otherOrgClosedMember = await seedPerson("Other organization member with private intent");
    const openMember = await seedPerson("Member open to work", true);
    await seedPerson("Nonmember without intent");
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: closedMember.id, role: "member" },
      // The predicate reads membership in ANY organization (the filter arm's
      // NOT EXISTS is org-unscoped) — an other-org member without openToWork
      // counts too.
      { organizationId: otherOrganizationId, personId: otherOrgClosedMember.id, role: "member" },
      { organizationId: otherOrganizationId, personId: openMember.id, role: "member" },
    ]);

    const counts = await countMatchExclusions(
      t.db,
      context(),
      { personId: null },
      { jobId: job.id },
    );
    expect(counts.closed_org_member).toBe(2);
  });

  it("self counts the supplied viewer's own withheld card, and only then", async () => {
    const job = await seedJob();
    const viewer = await seedPerson("Viewer");
    await expect(
      countMatchExclusions(t.db, context(), { personId: viewer.id }, { jobId: job.id }),
    ).resolves.toMatchObject({ self: 1 });
    await expect(
      countMatchExclusions(t.db, context(), { personId: null }, { jobId: job.id }),
    ).resolves.toMatchObject({
      self: 0,
    });
    await expect(
      countMatchExclusions(t.db, context(), { personId: "garbage" }, { jobId: job.id }),
    ).rejects.toThrow(RangeError);
  });

  it("counts overlapping exclusions once in self, active, closed, declined and no_material order", async () => {
    const served = await seedJob();
    const otherSeat = await seedJob(organizationId, "Other seat");
    // The viewer: an org member, not open to work, AND in an active process
    // elsewhere — the maximal overlap. Counts ONLY as self.
    const viewer = await seedPerson("Viewer and active member");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: viewer.id, role: "member" });
    await seedCandidacy({
      jobId: otherSeat.id,
      personId: viewer.id,
      state: "applied",
    });
    // A member who is also in an active process elsewhere: counts ONLY as active.
    const activeMember = await seedPerson("Member in selection");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: activeMember.id, role: "member" });
    await seedCandidacy({
      jobId: otherSeat.id,
      personId: activeMember.id,
      state: "interviewing",
    });
    // A closed member who was ALSO declined: counts ONLY as closed (the
    // membership precedes the decline in the partition).
    const closedMember = await seedPerson("Member only with decline");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: closedMember.id, role: "member" });
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: closedMember.id,
        seat: { kind: "job", jobId: served.id },
        kind: "requirements_unmet",
      }),
    );
    // A plainly declined person: counts as declined.
    const declined = await seedPerson("Decline only");
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: declined.id,
        seat: { kind: "job", jobId: served.id },
        kind: "requirements_unmet",
      }),
    );

    const counts = await countMatchExclusions(
      t.db,
      context(),
      { personId: viewer.id },
      { jobId: served.id },
    );
    // Each person exactly once: viewer=self, activeMember=active,
    // closedMember=closed (decline overlapped), declined=declined. Every
    // fixture is basics-only (material-less), so the last arm counting ZERO
    // is itself the precedence pin: an earlier reason always wins.
    expect(counts).toEqual({
      active_candidacy_elsewhere: 1,
      closed_org_member: 1,
      declined: 1,
      self: 1,
      no_profile_material: 0,
      no_desired_locations: 0,
      job_rule_hit: 0,
    });
  });

  it("declined counts active organization and job suppressions before resume_at and excludes released, lapsed and refusal rows", async () => {
    const served = await seedJob();
    const otherSeat = await seedJob(organizationId, "Other seat");
    // company_unfit declined on the OTHER seat still withholds this serve (org-wide).
    const companyUnfit = await seedPerson("Company mismatch");
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: companyUnfit.id,
        seat: { kind: "job", jobId: otherSeat.id },
        kind: "company_unfit",
        note: "Culture mismatch reason",
      }),
    );
    // requirements_unmet on the OTHER seat does NOT withhold this serve (job-scoped).
    const requirementsElsewhere = await seedPerson("Insufficient requirements for another job");
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: requirementsElsewhere.id,
        seat: { kind: "job", jobId: otherSeat.id },
        kind: "requirements_unmet",
      }),
    );
    // timing before resume_at counts; timing whose date arrived does not.
    const timingAhead = await seedPerson("Future time");
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: timingAhead.id,
        seat: { kind: "job", jobId: served.id },
        kind: "timing_not_now",
        resumeAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      }),
    );
    const timingArrived = await seedPerson("Time reached");
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: timingArrived.id,
        seat: { kind: "job", jobId: served.id },
        kind: "timing_not_now",
        resumeAt: new Date(Date.now() - 1000),
      }),
    );
    // A released decline no longer counts.
    const released = await seedPerson("Released");
    const releasedRow = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: released.id,
        seat: { kind: "job", jobId: served.id },
        kind: "requirements_unmet",
      }),
    );
    await releaseMatchDecline(t.db, context(), { personId: null }, { declineId: releasedRow.id });
    // One person with BOTH an org-wide and a this-job row counts once (DISTINCT).
    const doubled = await seedPerson("Duplicate registration");
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: doubled.id,
        seat: { kind: "job", jobId: otherSeat.id },
        kind: "company_unfit",
        note: "Company-wide decline",
      }),
    );
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: doubled.id,
        seat: { kind: "job", jobId: served.id },
        kind: "requirements_unmet",
      }),
    );
    // The candidate refusal NEVER counts — the footer stays silent (ADR-0137).
    const refusing = await seedPerson("Refusal");
    await addCandidateRefusal(t.db, {
      personId: refusing.id,
      refusedOrgId: organizationId,
    });

    const counts = await countMatchExclusions(
      t.db,
      context(),
      { personId: null },
      { jobId: served.id },
    );
    // companyUnfit + timingAhead + doubled = 3. The four persons the decline
    // arm does NOT withhold (job-scoped elsewhere, timing arrived, released,
    // refusing) are basics-only fixtures and fall to the material arm — the
    // refusal still gets no arm OF ITS OWN: the person counts for what the
    // profile lacks, an org-neutral fact, never for the refusal (ADR-0137).
    expect(counts).toEqual({
      active_candidacy_elsewhere: 0,
      closed_org_member: 0,
      declined: 3,
      self: 0,
      no_profile_material: 4,
      no_desired_locations: 0,
      job_rule_hit: 0,
    });
  });

  it("an invisible job (cross-organization, nonexistent, garbage) counts one indistinguishable all-zero", async () => {
    const foreign = await seedJob(otherOrganizationId, "Other organization job");
    const member = await seedPerson("Member");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: member.id, role: "member" });
    const zero = {
      active_candidacy_elsewhere: 0,
      closed_org_member: 0,
      declined: 0,
      self: 0,
      no_profile_material: 0,
      no_desired_locations: 0,
      job_rule_hit: 0,
    };
    await expect(
      countMatchExclusions(t.db, context(), { personId: null }, { jobId: foreign.id }),
    ).resolves.toEqual(zero);
    await expect(
      countMatchExclusions(
        t.db,
        context(),
        { personId: null },
        { jobId: "3b1f4f2e-0000-0000-0000-000000000000" },
      ),
    ).resolves.toEqual(zero);
    await expect(
      countMatchExclusions(t.db, context(), { personId: null }, { jobId: "garbage" }),
    ).resolves.toEqual(zero);
  });
});

describe("no_profile_material structured profile exclusions and TypeScript/SQL parity", () => {
  async function seedPersonWithResume(name: string, resume: CandidateProfile) {
    return first(await t.db.insert(persons).values({ name, resume }).returning());
  }

  const base = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Matrix Candidate" } };

  it("material-less persons count under no_profile_material; one structured entry escapes the arm", async () => {
    const job = await seedJob();
    await seedPersonWithResume(
      "Headline only",
      candidateProfileSchema.parse({
        ...base,
        basics: { name: "Headline only", label: "Engineer", summary: "Introduction only." },
      }),
    );
    // Outside the two-section vocabulary: a certificate alone is
    // counted under the arm exactly like free text.
    await seedPersonWithResume(
      "Certificates only",
      candidateProfileSchema.parse({
        ...base,
        certificates: [{ name: "IT Fundamentals" }],
      }),
    );
    await seedPersonWithResume(
      "One position",
      candidateProfileSchema.parse({
        ...base,
        work: [{ name: "Acme", position: "Developer" }],
      }),
    );

    const counts = await countMatchExclusions(
      t.db,
      context(),
      { personId: null },
      { jobId: job.id },
    );
    expect(counts.no_profile_material).toBe(2);
  });

  it("SQL matches candidateProfileMatchReadiness(row).ready throughout the database matrix", async () => {
    const matrix: Record<string, unknown> = {
      "basics only": base,
      "headline and introduction only": {
        ...base,
        basics: { name: "Matrix Candidate", label: "Engineer", summary: "Introduction." },
      },
      workOnly: { ...base, work: [{ name: "Acme", position: "Developer" }] },
      skillsOnly: { ...base, skills: [{ name: "TypeScript" }] },
      educationOnly: { ...base, education: [{ institution: "University of Tokyo" }] },
      certificatesOnly: { ...base, certificates: [{ name: "IT Fundamentals" }] },
      languagesOnly: { ...base, languages: [{ language: "en", fluency: "business" }] },
      partialWorkDates: {
        ...base,
        work: [{ name: "Acme", position: "Developer", startDate: "2022-04" }],
      },
      allSectionsEmpty: {
        ...base,
        work: [],
        skills: [],
        education: [],
        certificates: [],
        languages: [],
      },
      "achievements only (projects and awards)": {
        ...base,
        projects: [{ name: "Graduation project", description: "Recommendation system." }],
        awards: [{ title: "Dean Award" }],
      },
    };

    const expected = new Map<string, boolean>();
    for (const [label, raw] of Object.entries(matrix)) {
      const doc = candidateProfileSchema.parse(raw);
      const row = await seedPersonWithResume(label, doc);
      expected.set(row.id, candidateProfileMatchReadiness(doc).ready);
    }
    // Both outcomes must occur for the comparison to detect a constant answer.
    expect(expected.size).toBe(Object.keys(matrix).length);
    expect([...expected.values()].filter(Boolean)).toHaveLength(3);

    const passing = new Set(
      (
        await t.db
          .select({ id: persons.id })
          .from(persons)
          .where(candidateProfileMaterialSql(sql`${persons.resume}`))
      ).map((row) => row.id),
    );
    for (const [personId, ready] of expected) {
      expect(passing.has(personId), `person ${personId} TS=${ready}`).toBe(ready);
    }
  });
});

describe("no_desired_locations preference exclusions and TypeScript/SQL parity", () => {
  async function seedRawResume(name: string, resume: Record<string, unknown>) {
    // Raw seeding on purpose: the `[]` fixture is the PRE-normalization shape
    // the canonical schema now rejects — only a raw write can store it, and
    // the SQL arm must still judge it as unset.
    return first(
      await t.db
        .insert(persons)
        .values({ name, resume: resume as never })
        .returning(),
    );
  }

  const base = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Location Matrix" } };
  const withMaterial = { ...base, work: [{ name: "Acme", position: "Developer" }] };

  it("counts missing locations only with profile material and gives no_profile_material precedence", async () => {
    const job = await seedJob();
    await seedRawResume("Material without location", withMaterial);
    await seedRawResume("Material and location", { ...withMaterial, desiredLocations: ["JP-13"] });
    await seedRawResume("Neither material nor location", base);

    const counts = await countMatchExclusions(
      t.db,
      context(),
      { personId: null },
      { jobId: job.id },
    );
    // The material-less person counts under the EARLIER arm only (the partition pin).
    expect(counts).toEqual({
      active_candidacy_elsewhere: 0,
      closed_org_member: 0,
      declined: 0,
      self: 0,
      no_profile_material: 1,
      no_desired_locations: 1,
      job_rule_hit: 0,
    });
  });

  it("SQL matches nonempty desiredLocations across missing, empty, single and multiple entries", async () => {
    // Include empty arrays because older documents may still contain them.
    const matrix: Record<string, Record<string, unknown>> = {
      "absent key": withMaterial,
      "empty array before normalization": { ...withMaterial, desiredLocations: [] },
      "One entry": { ...withMaterial, desiredLocations: ["JP-13"] },
      multipleLocations: { ...withMaterial, desiredLocations: ["JP", "US", "JP-13"] },
    };

    const expected = new Map<string, boolean>();
    for (const [label, raw] of Object.entries(matrix)) {
      const row = await seedRawResume(label, raw);
      const profile = raw as { desiredLocations?: string[] };
      expected.set(row.id, (profile?.desiredLocations?.length ?? 0) > 0);
    }
    // Anti-vacuity: the matrix carries both verdicts, and every row seeded is judged.
    expect(expected.size).toBe(Object.keys(matrix).length);
    expect([...expected.values()].filter(Boolean)).toHaveLength(2);

    const passing = new Set(
      (
        await t.db
          .select({ id: persons.id })
          .from(persons)
          .where(candidateDesiredLocationsSql(sql`${persons.resume}`))
      ).map((row) => row.id),
    );
    for (const [personId, hasLocations] of expected) {
      expect(passing.has(personId), `person ${personId} TS=${hasLocations}`).toBe(hasLocations);
    }
  });
});

describe("the intentions rule and TypeScript/SQL parity", () => {
  it("SQL matches deriveMatchingLens(row) !== null for every pair of stored values, absent, retired and unknown ones included", async () => {
    const mobilities = [
      undefined,
      ...MOBILITY_LEVELS,
      "open_to_side_job",
      "not_open_to_side_job",
      "ready_to_move",
      "x",
    ];
    const sideJobDesires = [undefined, "open", "not_open", "x"];
    const expected = new Map<string, { pair: string; inside: boolean }>();
    for (const mobility of mobilities) {
      for (const sideJobDesire of sideJobDesires) {
        const pair = `${mobility} × ${sideJobDesire}`;
        const row = first(
          await t.db
            .insert(persons)
            .values({
              name: pair,
              // Raw on purpose: the write chokes refuse the retired and unknown values.
              resume: {
                schemaVersion: CANDIDATE_PROFILE_VERSION,
                basics: { name: pair },
                ...(mobility !== undefined && { mobility }),
                ...(sideJobDesire !== undefined && { sideJobDesire }),
              } as never,
            })
            .returning(),
        );
        expected.set(row.id, {
          pair,
          inside: deriveMatchingLens({ mobility, sideJobDesire }) !== null,
        });
      }
    }

    const inside = new Set(
      (
        await t.db
          .select({ id: persons.id })
          .from(persons)
          .where(candidateMatchingIntentSql(sql`${persons.resume}`))
      ).map((row) => row.id),
    );
    for (const [personId, { pair, inside: expectedInside }] of expected) {
      expect(inside.has(personId), pair).toBe(expectedInside);
    }
    // Each half alone brings a person in, and neither half does without its value.
    expect([...expected.values()].filter((row) => row.inside)).toHaveLength(17);
  });
});

describe("private conditions exclude both directions without employer visibility", () => {
  /** A person past the material and locations gates, so this block measures the reject gate alone. */
  async function seedRuleHolder(name: string): Promise<string> {
    return first(
      await t.db
        .insert(persons)
        .values({
          name,
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name },
            work: [{ name: "Acme", position: "Developer" }],
            desiredLocations: ["JP-13"],
            mobility: "open_to_move",
            openToWork: true,
          } as never,
        })
        .returning(),
    ).id;
  }

  /** A published on-site posting of the owner organization. */
  async function seedOnSiteJob(): Promise<string> {
    return first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "On-site role",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "On-site role",
            description: "Five days in the office.",
            hiringOrganization: { name: "matchwire" },
            remote: "none",
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
  }

  async function seedRule(personId: string, rule: PrivateConditionRule): Promise<string> {
    return first(
      await t.db
        .insert(candidatePrivateConditions)
        .values({
          personId,
          text: "Decline jobs without full remote work",
          position: 0,
          classification: "auto",
          enabled: true,
          rule,
        })
        .returning(),
    ).id;
  }

  /** The ONE seam's predicate for a (person, served job) pair of the owner organization, per direction. */
  async function eligible(
    personId: string,
    jobId: string,
    direction: MatchServeDirection,
  ): Promise<boolean> {
    const predicate = matchEligibilitySql({
      organizationId: sql`${organizationId}::uuid`,
      personId: sql`${personId}::uuid`,
      servedJobId: sql`${jobId}::uuid`,
      direction,
    });
    const [row] = (await t.db.execute(sql`SELECT ${predicate} AS ok`)).rows as { ok: boolean }[];
    return row?.ok === true;
  }

  const notFullyRemote: PrivateConditionRule = {
    kind: "reject",
    when: [{ field: "remote", anyOf: ["none", "hybrid"] }],
  };

  it("AC1: both directions regain eligibility after disabling, relaxing or removing automatic rejection", async () => {
    const person = await seedRuleHolder("Hana Condition");
    const bystander = await seedRuleHolder("Taro Unrelated");
    const onSite = await seedOnSiteJob();
    const undisclosed = (await seedJob(organizationId, "Remote undisclosed")).id;
    for (const direction of ["person->jobs", "job->persons"] as const) {
      expect(await eligible(person, onSite, direction), `no rule ${direction}`).toBe(true);
    }

    const ruleId = await seedRule(person, notFullyRemote);
    for (const direction of ["person->jobs", "job->persons"] as const) {
      expect(await eligible(person, onSite, direction), `hit ${direction}`).toBe(false);
      // The rule speaks only where the posting discloses the axis, and only for its holder.
      expect(await eligible(person, undisclosed, direction), `undisclosed ${direction}`).toBe(true);
      expect(await eligible(bystander, onSite, direction), `bystander ${direction}`).toBe(true);
    }

    // The switch off: the row is kept, not executed.
    await t.db
      .update(candidatePrivateConditions)
      .set({ enabled: false })
      .where(eq(candidatePrivateConditions.id, ruleId));
    expect(await eligible(person, onSite, "person->jobs"), "paused").toBe(true);
    expect(await eligible(person, onSite, "job->persons"), "paused").toBe(true);

    // A relax rule never rejects, however its predicate reads.
    await t.db
      .update(candidatePrivateConditions)
      .set({ enabled: true, rule: { kind: "relax_workstyle", accept: ["none"], scope: [] } })
      .where(eq(candidatePrivateConditions.id, ruleId));
    expect(await eligible(person, onSite, "person->jobs"), "relax").toBe(true);
    expect(await eligible(person, onSite, "job->persons"), "relax").toBe(true);

    // A non-`auto` row carries no rule (the table's CHECK) and contributes nothing.
    await t.db
      .update(candidatePrivateConditions)
      .set({ classification: "subjective", rule: null })
      .where(eq(candidatePrivateConditions.id, ruleId));
    expect(await eligible(person, onSite, "person->jobs"), "non-auto").toBe(true);
    expect(await eligible(person, onSite, "job->persons"), "non-auto").toBe(true);

    // Back to the live reject: the same row, the same drop.
    await t.db
      .update(candidatePrivateConditions)
      .set({ classification: "auto", rule: notFullyRemote })
      .where(eq(candidatePrivateConditions.id, ruleId));
    expect(await eligible(person, onSite, "person->jobs"), "live again").toBe(false);
    expect(await eligible(person, onSite, "job->persons"), "live again").toBe(false);
  });

  it("AC2: private exclusions leave countMatchExclusions unchanged for employers", async () => {
    const person = await seedRuleHolder("Hana Condition");
    await seedRuleHolder("Taro Unrelated");
    const onSite = await seedOnSiteJob();
    const before = await countMatchExclusions(
      t.db,
      context(),
      { personId: null },
      { jobId: onSite },
    );

    await seedRule(person, notFullyRemote);
    expect(await eligible(person, onSite, "job->persons")).toBe(false);
    const after = await countMatchExclusions(
      t.db,
      context(),
      { personId: null },
      { jobId: onSite },
    );

    expect(after).toEqual(before);
    // Non-vacuous: the person is withheld from the serve yet counted under no reason at all.
    expect(Object.values(after).reduce((sum, n) => sum + n, 0)).toBe(0);
  });
});

describe("job rejection rules filter only job-to-person matching and preserve staff actions", () => {
  /** A person past the material and locations gates, with the wish the rule below reads. */
  async function seedWisher(name: string, wish?: { min: string; max: string }): Promise<string> {
    return first(
      await t.db
        .insert(persons)
        .values({
          name,
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name },
            work: [{ name: "Acme", position: "Developer" }],
            desiredLocations: ["JP-13"],
            // Open to side work alone: in matching, with openToWork unset.
            sideJobDesire: "open",
            ...(wish !== undefined && { desiredOfficeFrequency: wish }),
          } as never,
        })
        .returning(),
    ).id;
  }

  async function seedJobRule(jobId: string, rule: JobConditionRule): Promise<string> {
    return first(
      await t.db
        .insert(jobConditions)
        .values({
          organizationId,
          jobId,
          text: "Exclude applicants seeking full remote work",
          position: 0,
          classification: "auto",
          enabled: true,
          rule,
        })
        .returning(),
    ).id;
  }

  async function eligible(
    personId: string,
    jobId: string,
    direction: MatchServeDirection,
  ): Promise<boolean> {
    const predicate = matchEligibilitySql({
      organizationId: sql`${organizationId}::uuid`,
      personId: sql`${personId}::uuid`,
      servedJobId: sql`${jobId}::uuid`,
      direction,
    });
    const [row] = (await t.db.execute(sql`SELECT ${predicate} AS ok`)).rows as { ok: boolean }[];
    return row?.ok === true;
  }

  /** Exclude people who want fully remote work — containment (R3): the wish lies within full remote. */
  const noFullRemote: JobConditionRule = {
    when: [{ field: "remote", anyOf: ["full"] }],
  };
  const FULL_REMOTE_ONLY = { min: "remote_only", max: "office_monthly" };
  const OFFICE_BOUND = { min: "office_3_4_days", max: "office_daily" };

  it("AC1: a confirmed hit blocks only job-to-person matching until disabled or removed from automatic mode and leaves nonmatches eligible", async () => {
    const wisher = await seedWisher("Remote Preference", FULL_REMOTE_ONLY);
    const officeBound = await seedWisher("Taro Office", OFFICE_BOUND);
    const unregistered = await seedWisher("Hana Unregistered");
    const served = (await seedJob()).id;
    const otherJob = (await seedJob(organizationId, "No rules here")).id;
    for (const direction of ["person->jobs", "job->persons"] as const) {
      expect(await eligible(wisher, served, direction), `no rule ${direction}`).toBe(true);
    }

    const ruleId = await seedJobRule(served, noFullRemote);
    // The organization's knowledge gates one way: the person is withheld from THIS job's serve
    // and still sees the job — a vanishing job would be the observation channel (ADR-0137's posture).
    expect(await eligible(wisher, served, "job->persons"), "hit job->persons").toBe(false);
    expect(await eligible(wisher, served, "person->jobs"), "hit person->jobs").toBe(true);
    for (const direction of ["person->jobs", "job->persons"] as const) {
      expect(await eligible(officeBound, served, direction), `miss ${direction}`).toBe(true);
      expect(await eligible(unregistered, served, direction), `unregistered ${direction}`).toBe(
        true,
      );
      expect(await eligible(wisher, otherJob, direction), `other job ${direction}`).toBe(true);
    }

    // The switch off: the row is kept, not executed.
    await t.db.update(jobConditions).set({ enabled: false }).where(eq(jobConditions.id, ruleId));
    expect(await eligible(wisher, served, "job->persons"), "paused").toBe(true);

    // A non-`auto` row carries no rule (the table's CHECK) and contributes nothing.
    await t.db
      .update(jobConditions)
      .set({ enabled: true, classification: "unsupported", rule: null })
      .where(eq(jobConditions.id, ruleId));
    expect(await eligible(wisher, served, "job->persons"), "non-auto").toBe(true);

    // Back to the live reject: the same row, the same drop, the same one direction.
    await t.db
      .update(jobConditions)
      .set({ classification: "auto", rule: noFullRemote })
      .where(eq(jobConditions.id, ruleId));
    expect(await eligible(wisher, served, "job->persons"), "live again").toBe(false);
    expect(await eligible(wisher, served, "person->jobs"), "live again, candidate side").toBe(true);
  });

  it("AC6: counts job_rule_hit only after higher-priority exclusions and returns zero for disabled rules or invalid jobs", async () => {
    const served = await seedJob();
    const otherSeat = await seedJob(organizationId, "Other seat");
    await seedJobRule(served.id, noFullRemote);

    const counted = await seedWisher("Remote Preference", FULL_REMOTE_ONLY);
    const missed = await seedWisher("Taro Office", OFFICE_BOUND);
    await seedWisher("Hana Unregistered");
    // Every earlier arm wins over the rule arm for a person who ALSO matches the rule.
    const viewer = await seedWisher("Matching viewer", FULL_REMOTE_ONLY);
    const activeElsewhere = await seedWisher("Matching active other seat", FULL_REMOTE_ONLY);
    await seedCandidacy({
      jobId: otherSeat.id,
      personId: activeElsewhere,
      state: "interviewing",
    });
    const closedMember = await seedWisher("Matching member", FULL_REMOTE_ONLY);
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: closedMember, role: "member" });
    const declined = await seedWisher("Matching decline", FULL_REMOTE_ONLY);
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: declined,
        seat: { kind: "job", jobId: served.id },
        kind: "requirements_unmet",
      }),
    );
    const noMaterial = first(
      await t.db
        .insert(persons)
        .values({
          name: "Matching without material",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Matching without material" },
            desiredLocations: ["JP-13"],
            mobility: "open_to_move",
            openToWork: true,
            desiredOfficeFrequency: FULL_REMOTE_ONLY,
          } as never,
        })
        .returning(),
    ).id;
    const noLocations = first(
      await t.db
        .insert(persons)
        .values({
          name: "Matching without location",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Matching without location" },
            work: [{ name: "Acme", position: "Developer" }],
            desiredOfficeFrequency: FULL_REMOTE_ONLY,
            mobility: "open_to_move",
            openToWork: true,
          } as never,
        })
        .returning(),
    ).id;
    // Positive control: every one of them IS withheld by the seam.
    for (const personId of [
      counted,
      viewer,
      activeElsewhere,
      closedMember,
      declined,
      noMaterial,
      noLocations,
    ]) {
      expect(await eligible(personId, served.id, "job->persons")).toBe(false);
    }
    expect(await eligible(missed, served.id, "job->persons")).toBe(true);

    const counts = await countMatchExclusions(
      t.db,
      context(),
      { personId: viewer },
      { jobId: served.id },
    );
    expect(counts).toEqual({
      self: 1,
      active_candidacy_elsewhere: 1,
      closed_org_member: 1,
      declined: 1,
      no_profile_material: 1,
      no_desired_locations: 1,
      job_rule_hit: 1,
    });

    // The switch is the staff's: a paused rule counts nobody, and the earlier arms are untouched.
    await t.db.update(jobConditions).set({ enabled: false });
    expect(
      await countMatchExclusions(t.db, context(), { personId: viewer }, { jobId: served.id }),
    ).toEqual({ ...counts, job_rule_hit: 0 });

    // An invisible job counts one indistinguishable all-zero answer, rule arm included.
    await t.db.update(jobConditions).set({ enabled: true });
    const foreign = await seedJob(otherOrganizationId, "Foreign");
    await seedJobRule(foreign.id, noFullRemote);
    expect(
      await countMatchExclusions(t.db, context(), { personId: null }, { jobId: foreign.id }),
    ).toEqual({
      self: 0,
      active_candidacy_elsewhere: 0,
      closed_org_member: 0,
      declined: 0,
      no_profile_material: 0,
      no_desired_locations: 0,
      job_rule_hit: 0,
    });
  });
});

describe("countMatchExclusions — a staff face, read as the staff viewer (ADR-0149)", () => {
  /** An assignee, a member and an admin; a job open to all, a second one, and one kept to the assignee. */
  async function seedWorld() {
    const add = async (name: string, role: "member" | "admin") =>
      (await addOrgMember(t.db, context(), { email: `${name}@example.com`, name, role })).personId;
    const assignee = { personId: await add("assignee", "member") };
    const colleague = { personId: await add("colleague", "member") };
    const admin = { personId: await add("admin", "admin") };
    const served = await seedJob();
    const open = await seedJob(organizationId, "Open to the organization");
    const kept = await seedJob(organizationId, "Kept to its assignee");
    await saveJobPeople(t.db, context(), {
      jobId: kept.id,
      actorPersonId: null,
      people: { owners: [assignee.personId], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: kept.id,
      actorPersonId: assignee.personId,
      assigneeOnly: true,
    });
    return { assignee, colleague, admin, served, open, kept };
  }

  /** A person the served job's later arms do not count: material, a desired location and an intention. */
  async function seedReady(name: string) {
    return first(
      await t.db
        .insert(persons)
        .values({
          name,
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name },
            work: [{ name: "Acme", position: "Developer" }],
            desiredLocations: ["JP-13"],
            mobility: "open_to_move",
            openToWork: true,
          } as never,
        })
        .returning(),
    );
  }

  const activeOn = (jobId: string, personId: string) =>
    seedCandidacy({ jobId, personId, state: "interviewing" });

  const organizationWideDeclineOn = (jobId: string, personId: string) =>
    withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId,
        seat: { kind: "job", jobId },
        kind: "company_unfit",
        note: "Decision note",
      }),
    );

  it("counts candidacies and declines only from jobs the viewer can see; a person another job alone withholds counts under a later reason, or none", async () => {
    const { assignee, colleague, admin, served, kept } = await seedWorld();
    const readyInSelection = await seedReady("Active with material");
    const bareInSelection = await seedPerson("Active without material");
    const readyDeclined = await seedReady("Decline with material");
    const bareDeclined = await seedPerson("Decline without material");
    const readyElsewhere = await seedReady("Job-specific decline");
    const outsiders = [colleague, admin];
    const read = (viewer: { personId: string | null }) =>
      countMatchExclusions(t.db, context(), viewer, { jobId: served.id });
    const before = await Promise.all(outsiders.map(read));

    await activeOn(kept.id, readyInSelection.id);
    await activeOn(kept.id, bareInSelection.id);
    await organizationWideDeclineOn(kept.id, readyDeclined.id);
    await organizationWideDeclineOn(kept.id, bareDeclined.id);
    // A decline that speaks of its own job alone withholds nobody here, for any viewer.
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: readyElsewhere.id,
        seat: { kind: "job", jobId: kept.id },
        kind: "requirements_unmet",
      }),
    );

    for (const [index, viewer] of outsiders.entries()) {
      const after = await read(viewer);
      expect(after).toEqual(before[index]);
      // The two without material count there; the two with it count nowhere.
      expect(after).toEqual({
        active_candidacy_elsewhere: 0,
        closed_org_member: 2,
        declined: 0,
        self: 1,
        no_profile_material: 2,
        no_desired_locations: 0,
        job_rule_hit: 0,
      });
    }
    // A caller bound to no person reads what a job open to everyone holds.
    expect(await read({ personId: null })).toMatchObject({
      active_candidacy_elsewhere: 0,
      declined: 0,
      self: 0,
      no_profile_material: 2,
    });
    // The assignee sees the job, and reads the engine's own numbers.
    expect(await read(assignee)).toEqual({
      active_candidacy_elsewhere: 2,
      closed_org_member: 2,
      declined: 2,
      self: 1,
      no_profile_material: 0,
      no_desired_locations: 0,
      job_rule_hit: 0,
    });
  });

  it("the admin a job has come to once its assignee has left reads what the assignee read, and a member still does not", async () => {
    const { assignee, colleague, admin, served, kept } = await seedWorld();
    await activeOn(kept.id, (await seedReady("In selection")).id);
    await organizationWideDeclineOn(kept.id, (await seedReady("Declined")).id);
    const read = async (viewer: { personId: string | null }) => {
      const counts = await countMatchExclusions(t.db, context(), viewer, { jobId: served.id });
      return { active: counts.active_candidacy_elsewhere, declined: counts.declined };
    };
    const asAssignee = await read(assignee);
    expect(asAssignee).toEqual({ active: 1, declined: 1 });
    expect(await read(admin)).toEqual({ active: 0, declined: 0 });
    const asColleague = await read(colleague);

    await removeOrgMember(t.db, context(), { personId: assignee.personId });

    expect(await read(admin)).toEqual(asAssignee);
    expect(await read(colleague)).toEqual(asColleague);
    expect(asColleague).toEqual({ active: 0, declined: 0 });
  });

  it("what happened on a job open to the organization counts for every viewer, and a person counts once, under a reason the viewer can see", async () => {
    const { assignee, colleague, admin, served, open, kept } = await seedWorld();
    await activeOn(open.id, (await seedReady("In selection")).id);
    await organizationWideDeclineOn(open.id, (await seedReady("Declined")).id);
    const inSelectionOnBoth = await seedReady("Active with both");
    await activeOn(open.id, inSelectionOnBoth.id);
    await activeOn(kept.id, inSelectionOnBoth.id);
    const declinedOnBoth = await seedReady("Decline with both");
    await organizationWideDeclineOn(open.id, declinedOnBoth.id);
    await organizationWideDeclineOn(kept.id, declinedOnBoth.id);
    // In selection on the kept job, declined on the open one: one person, one reason.
    const mixed = await seedReady("Active and declined");
    await activeOn(kept.id, mixed.id);
    await organizationWideDeclineOn(open.id, mixed.id);

    const read = async (viewer: { personId: string | null }) => {
      const counts = await countMatchExclusions(t.db, context(), viewer, { jobId: served.id });
      return { active: counts.active_candidacy_elsewhere, declined: counts.declined };
    };
    for (const viewer of [colleague, admin, { personId: null }]) {
      expect(await read(viewer)).toEqual({ active: 2, declined: 3 });
    }
    expect(await read(assignee)).toEqual({ active: 3, declined: 2 });
  });

  it("the eligibility seam takes no viewer: whom the engine withholds is the same whoever reads the counts", async () => {
    const { served, kept } = await seedWorld();
    const inSelection = await seedReady("In selection");
    const declined = await seedReady("Declined");
    const eligible = async (personId: string) => {
      const predicate = matchEligibilitySql({
        organizationId: sql`${organizationId}::uuid`,
        personId: sql`${personId}::uuid`,
        servedJobId: sql`${served.id}::uuid`,
        direction: "job->persons",
      });
      const [row] = (await t.db.execute(sql`SELECT ${predicate} AS ok`)).rows as { ok: boolean }[];
      return row?.ok === true;
    };
    expect(await eligible(inSelection.id)).toBe(true);
    expect(await eligible(declined.id)).toBe(true);

    await activeOn(kept.id, inSelection.id);
    await organizationWideDeclineOn(kept.id, declined.id);

    expect(await eligible(inSelection.id)).toBe(false);
    expect(await eligible(declined.id)).toBe(false);
  });

  it("a job the viewer cannot see answers all zero, like a job that does not exist", async () => {
    const { assignee, colleague, admin, kept } = await seedWorld();
    await seedPerson("No material");
    const zero = {
      active_candidacy_elsewhere: 0,
      closed_org_member: 0,
      declined: 0,
      self: 0,
      no_profile_material: 0,
      no_desired_locations: 0,
      job_rule_hit: 0,
    };
    for (const viewer of [colleague, admin, { personId: null }]) {
      expect(await countMatchExclusions(t.db, context(), viewer, { jobId: kept.id })).toEqual(zero);
    }
    expect(await countMatchExclusions(t.db, context(), assignee, { jobId: kept.id })).toMatchObject(
      { self: 1, closed_org_member: 2, no_profile_material: 1 },
    );
  });
});

describe("a job that stopped recruiting", () => {
  it("is eligible for nobody in either direction while on hold, filled or closed, and again once reopened", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Ready",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Ready" },
            work: [{ name: "Acme" }],
            desiredLocations: ["JP-13"],
            mobility: "open_to_move",
          } as CandidateProfile,
        })
        .returning(),
    );
    const stopped = await seedJob();
    const sibling = await seedJob(organizationId, "Sibling role");
    const eligible = async (jobId: string, direction: MatchServeDirection) => {
      const predicate = matchEligibilitySql({
        organizationId: sql`${organizationId}::uuid`,
        personId: sql`${person.id}::uuid`,
        servedJobId: sql`${jobId}::uuid`,
        direction,
      });
      const [row] = (await t.db.execute(sql`SELECT ${predicate} AS ok`)).rows as { ok: boolean }[];
      return row?.ok;
    };
    for (const direction of ["person->jobs", "job->persons"] as const) {
      expect(await eligible(stopped.id, direction)).toBe(true);
      for (const state of STOPPED_STATES) {
        await setRecruitmentForTest(t.db, { organizationId, jobId: stopped.id }, state);
        expect(await eligible(stopped.id, direction), `${direction} ${state}`).toBe(false);
        expect(await eligible(sibling.id, direction), `${direction} ${state}`).toBe(true);
      }
      await setRecruitmentForTest(t.db, { organizationId, jobId: stopped.id }, "open");
      expect(await eligible(stopped.id, direction)).toBe(true);
    }
  });
});
