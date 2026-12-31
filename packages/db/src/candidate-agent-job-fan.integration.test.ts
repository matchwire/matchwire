import { randomUUID } from "node:crypto";
import {
  type CandidateProfile,
  JOB_POSTING_VERSION,
  type JobPosting,
  personCycleJobKey,
  type PrivateConditionRule,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runCandidateAgentJobFan } from "./candidate-agent-job-fan";
import {
  agentActivityEvents,
  candidatePrivateConditions,
  impressions,
  jobs,
  notificationDeliveries,
  organizations,
  type Person,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "./testing/harness";

const OCCUPATION_A = "00000000-0000-4000-8000-00000001515a";
const OCCUPATION_B = "00000000-0000-4000-8000-00000001515b";
const NOW = new Date("2026-08-27T12:00:00Z");
const ONBOARDED = new Date("2026-08-01T00:00:00Z");

let t: TestDb;
let organizationId: string;

const deps = { now: () => NOW };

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
});

/** The running candidate's own axes — every job below is placed against these (employment unset = no condition). */
const DESIRES = {
  desiredOccupations: [{ id: OCCUPATION_A, name: "Engineer" }],
  desiredLocations: ["JP-13"],
  desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" as const }],
  desiredOfficeFrequency: { min: "remote_only" as const, max: "office_1_2_days" as const },
};

async function seedPerson(overrides: {
  name?: string;
  /** Explicit `persons.id` — the AC7 walk-order pin seeds a KNOWN id order. */
  id?: string;
  mobility: string;
  sideJobDesire?: string;
  desires?: Record<string, unknown>;
}): Promise<Person> {
  const name = overrides.name ?? "Taro Candidate";
  const resume: Record<string, unknown> = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name },
    work: [{ name: "Current Employer Ltd.", position: "Engineer" }],
    ...(overrides.desires ?? DESIRES),
    mobility: overrides.mobility,
  };
  if (overrides.sideJobDesire !== undefined) {
    resume.sideJobDesire = overrides.sideJobDesire;
  }
  return first(
    await t.db
      .insert(persons)
      .values({
        ...(overrides.id === undefined ? {} : { id: overrides.id }),
        name,
        resume: resume as unknown as CandidateProfile,
        onboardedAt: ONBOARDED,
      })
      .returning(),
  );
}

/** A candidate with job search intent enabled and a complete profile. */
const seedRunning = (name = "Taro Candidate", id?: string) =>
  seedPerson({ name, id, mobility: "actively_looking" });

async function seedJob(
  overrides: Partial<JobPosting>,
  options: { published?: boolean; title?: string } = {},
): Promise<string> {
  const title = options.title ?? "Founding Engineer";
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
          ...overrides,
        } as JobPosting,
        publishedAt: options.published === false ? null : new Date("2026-08-20T00:00:00Z"),
      })
      .returning(),
  ).id;
}

/** In-frame on every axis (employment undisclosed — in only under the no-condition spelling). */
const IN_FRAME: Partial<JobPosting> = {
  occupations: [{ id: OCCUPATION_A, name: "Engineer" }],
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 8_000_000, unit: "YEAR" },
  remote: "hybrid",
} as Partial<JobPosting>;

const kindsOf = async (person: Person, jobId: string): Promise<string[]> =>
  (await t.db.select().from(agentActivityEvents))
    .filter((row) => row.personToken === person.subjectToken && row.jobId === jobId)
    .map((row) => row.kind)
    .sort();

async function pendingCycleRows(personId: string): Promise<Array<Record<string, unknown>>> {
  const result = await t.db.execute(
    sql`SELECT t.identifier AS task_identifier, j.payload, j.key
        FROM graphile_worker._private_jobs j
        JOIN graphile_worker._private_tasks t ON t.id = j.task_id
        WHERE t.identifier = 'agent:person_cycle' AND j.payload->>'personId' = ${personId}`,
  );
  return result.rows;
}

describe("runCandidateAgentJobFan end-to-end selection", () => {
  it("a running in-frame person gets considered + frame_matched rows and ONE keyed person_cycle (AC6)", async () => {
    const jobId = await seedJob(IN_FRAME);
    const person = await seedRunning();

    const result = await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);

    expect(result).toEqual({
      skipped: null,
      scanned: 1,
      running: 1,
      matched: 1,
      inserted: 2,
      cyclesEnqueued: 1,
    });
    expect(await kindsOf(person, jobId)).toEqual(["considered", "frame_matched"]);
    expect(await pendingCycleRows(person.id)).toEqual([
      {
        task_identifier: "agent:person_cycle",
        payload: { personId: person.id },
        key: personCycleJobKey(person.id),
      },
    ]);
  });

  it("the ceiling binds cycles to the walk-order head while the ledger covers everyone (AC7)", async () => {
    const jobId = await seedJob(IN_FRAME);
    // KNOWN ascending ids, deliberately inserted OUT of that order so an
    // insertion-order (or arrival-order) selection cannot pass by luck: the
    // walk order under test is `persons.id` ascending and nothing else.
    const idOne = "00000000-0000-4000-8000-000000000001";
    const idTwo = "00000000-0000-4000-8000-000000000002";
    const idThree = "00000000-0000-4000-8000-000000000003";
    const people = [
      await seedRunning("Candidate Three", idThree),
      await seedRunning("Candidate One", idOne),
      await seedRunning("Candidate Two", idTwo),
    ];

    const result = await runCandidateAgentJobFan(
      t.db,
      { organizationId, jobId },
      { ...deps, maxCycles: 2 },
    );

    expect(result.matched).toBe(3);
    expect(result.inserted).toBe(6);
    expect(result.cyclesEnqueued).toBe(2);
    for (const person of people) {
      expect(await kindsOf(person, jobId)).toEqual(["considered", "frame_matched"]);
    }
    // Walk order is `persons.id` ascending — deterministic, stateless.
    expect(await pendingCycleRows(idOne)).toHaveLength(1);
    expect(await pendingCycleRows(idTwo)).toHaveLength(1);
    expect(await pendingCycleRows(idThree)).toHaveLength(0);
  });

  it("leaves candidates without a location dormant with no ledger rows or person_cycle jobs", async () => {
    const jobId = await seedJob(IN_FRAME);
    const noLocations = await seedPerson({
      name: "No location",
      mobility: "actively_looking",
      desires: { ...DESIRES, desiredLocations: undefined },
    });

    const result = await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);

    expect(result).toEqual({
      skipped: null,
      scanned: 1,
      running: 0,
      matched: 0,
      inserted: 0,
      cyclesEnqueued: 0,
    });
    expect(await kindsOf(noLocations, jobId)).toEqual([]);
    expect(await pendingCycleRows(noLocations.id)).toHaveLength(0);
  });

  it("a dormant person writes nothing; a running out-of-frame person gets considered only (AC8)", async () => {
    const jobId = await seedJob(IN_FRAME);
    const dormant = await seedPerson({ name: "Dormant", mobility: "not_looking" });
    const outOfFrame = await seedPerson({
      name: "Outside",
      mobility: "actively_looking",
      desires: {
        ...DESIRES,
        desiredOccupations: [{ id: OCCUPATION_B, name: "Other role" }],
      },
    });

    const result = await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);

    expect(result).toEqual({
      skipped: null,
      scanned: 2,
      running: 1,
      matched: 0,
      inserted: 1,
      cyclesEnqueued: 0,
    });
    expect(await kindsOf(dormant, jobId)).toEqual([]);
    expect(await kindsOf(outOfFrame, jobId)).toEqual(["considered"]);
    expect(await pendingCycleRows(dormant.id)).toHaveLength(0);
    expect(await pendingCycleRows(outOfFrame.id)).toHaveLength(0);
  });

  it("the employment arm rides the fan-out: a PART_TIME posting is considered-only for a saved-[FULL_TIME] person and frame_matched for an every-type person; an undisclosed posting reads the same way", async () => {
    const partTime = await seedJob({
      ...IN_FRAME,
      employmentType: "PART_TIME",
    } as Partial<JobPosting>);
    const undisclosed = await seedJob(IN_FRAME);
    const limited = await seedPerson({
      name: "Full-time only",
      mobility: "actively_looking",
      desires: { ...DESIRES, desiredEmploymentTypes: ["FULL_TIME"] },
    });
    const open = await seedPerson({
      name: "All five",
      mobility: "actively_looking",
      desires: {
        ...DESIRES,
        desiredEmploymentTypes: ["FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN"],
      },
    });

    for (const jobId of [partTime, undisclosed]) {
      const result = await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);
      expect(result).toMatchObject({ skipped: null, scanned: 2, running: 2, matched: 1 });
      expect(await kindsOf(limited, jobId)).toEqual(["considered"]);
      expect(await kindsOf(open, jobId)).toEqual(["considered", "frame_matched"]);
    }
    expect(await pendingCycleRows(limited.id)).toHaveLength(0);
    expect(await pendingCycleRows(open.id)).toHaveLength(1);
  });

  it("creates no matches for candidates with just a headline and introduction and no structured data", async () => {
    const jobId = await seedJob(IN_FRAME);
    const gated = first(
      await t.db
        .insert(persons)
        .values({
          name: "Headline Only",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Headline Only", label: "Engineer", summary: "Just an introduction." },
            mobility: "actively_looking",
            ...DESIRES,
          } as unknown as CandidateProfile,
          onboardedAt: ONBOARDED,
        })
        .returning(),
    );

    const result = await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);

    expect(result).toEqual({
      skipped: null,
      scanned: 1,
      running: 0,
      matched: 0,
      inserted: 0,
      cyclesEnqueued: 0,
    });
    expect(await kindsOf(gated, jobId)).toEqual([]);
    expect(await pendingCycleRows(gated.id)).toHaveLength(0);
  });

  it("a side_job_only person is out entirely on a no-side-work posting and in on an accepting one (AC9)", async () => {
    const sideJobber = await seedPerson({
      name: "Side work only",
      mobility: "not_looking",
      sideJobDesire: "open",
    });

    const closedJobId = await seedJob(IN_FRAME);
    const closedResult = await runCandidateAgentJobFan(
      t.db,
      { organizationId, jobId: closedJobId },
      deps,
    );
    expect(closedResult.running).toBe(0);
    expect(closedResult.inserted).toBe(0);
    expect(closedResult.cyclesEnqueued).toBe(0);
    expect(await kindsOf(sideJobber, closedJobId)).toEqual([]);

    const openJobId = await seedJob(
      { ...IN_FRAME, sideJobAcceptance: { available: true, detail: "Up to 10 hours per week" } },
      { title: "Side-work Engineer" },
    );
    const openResult = await runCandidateAgentJobFan(
      t.db,
      { organizationId, jobId: openJobId },
      deps,
    );
    expect(openResult.running).toBe(1);
    expect(await kindsOf(sideJobber, openJobId)).toEqual(["considered", "frame_matched"]);
  });
});

/** Below the desired lower bound of 5 million yen. */
const LOW_SALARY = { currency: "JPY", min: 3_500_000, max: 4_000_000, unit: "YEAR" as const };

/** Desires two sites, so a rule that names one of them leaves a job in the other to the base frame. */
const TWO_SITES = { ...DESIRES, desiredLocations: ["JP-13", "JP-27"] };

/** One row per relaxing kind. Each job misses the base frame on the rule's own axis only. */
const SCOPED_RELAXATIONS: {
  kind: string;
  rule: PrivateConditionRule;
  inside: Partial<JobPosting>;
  outside: Partial<JobPosting>;
  undisclosed: Partial<JobPosting>;
}[] = [
  {
    kind: "salary",
    rule: {
      kind: "relax_salary",
      accept: { currency: "JPY", min: 3_000_000 },
      scope: [{ field: "employmentType", anyOf: ["FULL_TIME"] }],
    },
    inside: { ...IN_FRAME, baseSalary: LOW_SALARY, employmentType: "FULL_TIME" },
    outside: { ...IN_FRAME, baseSalary: LOW_SALARY, employmentType: "PART_TIME" },
    undisclosed: { ...IN_FRAME, baseSalary: LOW_SALARY },
  },
  {
    kind: "workstyle",
    rule: {
      kind: "relax_workstyle",
      accept: ["none"],
      scope: [
        { field: "location", anyOf: ["JP-13"] },
        { field: "annualSalary", currency: "JPY", op: "gte", amount: 7_000_000 },
      ],
    },
    inside: { ...IN_FRAME, remote: "none" },
    outside: { ...IN_FRAME, remote: "none", jobLocation: "JP-27" },
    undisclosed: { ...IN_FRAME, remote: "none", baseSalary: undefined },
  },
  {
    kind: "location",
    rule: {
      kind: "relax_location",
      accept: ["JP-14"],
      scope: [{ field: "remote", anyOf: ["hybrid"] }],
    },
    inside: { ...IN_FRAME, jobLocation: "JP-14" },
    outside: { ...IN_FRAME, jobLocation: "JP-14", remote: "full" },
    undisclosed: { ...IN_FRAME, jobLocation: "JP-14", remote: undefined },
  },
];

/** Raw row write — production writes go only through the private-conditions choke verbs. */
const addRule = (person: Person, rule: PrivateConditionRule) =>
  t.db.insert(candidatePrivateConditions).values({
    personId: person.id,
    text: "A private condition",
    position: 0,
    classification: "auto",
    enabled: true,
    rule,
  });

describe("runCandidateAgentJobFan applies a relax rule inside its scope", () => {
  it.each(SCOPED_RELAXATIONS)(
    "a scoped $kind relaxation matches the job inside its scope; one outside it or silent about it is considered only and wakes no cycle",
    async ({ rule, inside, outside, undisclosed }) => {
      const person = await seedPerson({ mobility: "actively_looking", desires: TWO_SITES });
      await addRule(person, rule);

      for (const [title, overrides] of [
        ["Outside", outside],
        ["Undisclosed", undisclosed],
      ] as const) {
        const jobId = await seedJob(overrides, { title });
        const result = await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);
        expect.soft(await kindsOf(person, jobId), title).toEqual(["considered"]);
        expect.soft(result.cyclesEnqueued, title).toBe(0);
      }
      expect.soft(await pendingCycleRows(person.id)).toHaveLength(0);

      const insideId = await seedJob(inside, { title: "Inside" });
      await runCandidateAgentJobFan(t.db, { organizationId, jobId: insideId }, deps);
      expect(await kindsOf(person, insideId)).toEqual(["considered", "frame_matched"]);
      expect(await pendingCycleRows(person.id)).toHaveLength(1);
    },
  );
});

describe("runCandidateAgentJobFan handles pauses, removed jobs and repeated runs", () => {
  it("an org-paused or job-paused fan is a whole-run no-op (AC10)", async () => {
    const jobId = await seedJob(IN_FRAME);
    const person = await seedRunning();

    const orgPaused = await runCandidateAgentJobFan(
      t.db,
      { organizationId, jobId },
      { ...deps, isOrganizationExcluded: async () => true },
    );
    expect(orgPaused.skipped).toBe("org_paused");

    const asked: { organizationId: string; jobIds: readonly string[] }[] = [];
    const jobPaused = await runCandidateAgentJobFan(
      t.db,
      { organizationId, jobId },
      {
        ...deps,
        excludedJobIds: async (org, jobIds) => {
          asked.push({ organizationId: org, jobIds });
          return new Set([jobId]);
        },
      },
    );
    expect(jobPaused.skipped).toBe("job_paused");
    // The fan asks about its one job alone.
    expect(asked).toEqual([{ organizationId, jobIds: [jobId] }]);

    expect(await kindsOf(person, jobId)).toEqual([]);
    expect(await pendingCycleRows(person.id)).toHaveLength(0);
  });

  it("a job unpublished (or erased) before the run ends as a structural skip, not an error (AC11)", async () => {
    const jobId = await seedJob(IN_FRAME, { published: false });
    const person = await seedRunning();

    const unpublished = await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);
    expect(unpublished).toEqual({
      skipped: "unpublished",
      scanned: 0,
      running: 0,
      matched: 0,
      inserted: 0,
      cyclesEnqueued: 0,
    });

    const missing = await runCandidateAgentJobFan(
      t.db,
      { organizationId, jobId: randomUUID() },
      deps,
    );
    expect(missing.skipped).toBe("missing");

    expect(await kindsOf(person, jobId)).toEqual([]);
  });

  it("a job that stopped recruiting before the run ends as a structural skip with nothing written, and runs once reopened", async () => {
    const jobId = await seedJob(IN_FRAME);
    const person = await seedRunning();
    for (const state of STOPPED_STATES) {
      await setRecruitmentForTest(t.db, { organizationId, jobId }, state);
      expect(
        await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps),
        state,
      ).toMatchObject({ skipped: "not_recruiting", scanned: 0, inserted: 0, cyclesEnqueued: 0 });
    }
    expect(await kindsOf(person, jobId)).toEqual([]);
    expect(await pendingCycleRows(person.id)).toHaveLength(0);

    await setRecruitmentForTest(t.db, { organizationId, jobId }, "open");
    const reopened = await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);
    expect(reopened).toMatchObject({ skipped: null, matched: 1, inserted: 2 });
  });

  it("re-running the same fan appends nothing and keeps ONE pending cycle per person (AC12)", async () => {
    const jobId = await seedJob(IN_FRAME);
    const person = await seedRunning();

    const firstRun = await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);
    expect(firstRun.inserted).toBe(2);

    const secondRun = await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);
    expect(secondRun.inserted).toBe(0);
    expect(secondRun.matched).toBe(1);

    expect(await kindsOf(person, jobId)).toEqual(["considered", "frame_matched"]);
    expect(await pendingCycleRows(person.id)).toHaveLength(1);
  });

  it("a fan records no impression and publishes no notification (AC14, ADR-0072)", async () => {
    const jobId = await seedJob(IN_FRAME);
    await seedRunning();

    const result = await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);
    expect(result.matched).toBe(1);

    expect(await t.db.select().from(impressions)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });
});

describe("runCandidateAgentJobFan atomicity (R7)", () => {
  it("a failed cycle enqueue rolls the same person's ledger write back with it — one transaction per person", async () => {
    // A throwaway database so dropping the queue schema poisons nothing else
    // (the candidate-profile fail-closed test's pattern). The enqueue fails
    // AFTER the ledger write inside the per-person transaction, so the
    // rollback must take the ledger rows with it.
    const iso = await createTestDb();
    try {
      const isoOrgId = first(
        await iso.db.insert(organizations).values({ name: "iso organization" }).returning(),
      ).id;
      const isoJobId = first(
        await iso.db
          .insert(jobs)
          .values({
            organizationId: isoOrgId,
            title: "Founding Engineer",
            posting: {
              schemaVersion: JOB_POSTING_VERSION,
              title: "Founding Engineer",
              description: "Build the marketplace.",
              hiringOrganization: { name: "matchwire" },
              ...IN_FRAME,
            } as JobPosting,
            publishedAt: new Date("2026-08-20T00:00:00Z"),
          })
          .returning(),
      ).id;
      await iso.db.insert(persons).values({
        name: "Taro Candidate",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Taro Candidate" },
          work: [{ name: "Current Employer Ltd.", position: "Engineer" }],
          mobility: "actively_looking",
          ...DESIRES,
        } as unknown as CandidateProfile,
        onboardedAt: ONBOARDED,
      });
      await iso.db.execute(sql`DROP SCHEMA graphile_worker CASCADE`);

      await expect(
        runCandidateAgentJobFan(iso.db, { organizationId: isoOrgId, jobId: isoJobId }, deps),
      ).rejects.toThrow();

      expect(await iso.db.select().from(agentActivityEvents)).toHaveLength(0);
    } finally {
      await iso.drop();
    }
  });
});

describe("runCandidateAgentJobFan assets outside the scan (AC14)", () => {
  it("touches no candidate profile, delegation, consent or job row", async () => {
    const jobId = await seedJob(IN_FRAME);
    const person = await seedRunning();
    const personBefore = await t.db.select().from(persons).where(eq(persons.id, person.id));
    const jobBefore = await t.db.select().from(jobs).where(eq(jobs.id, jobId));

    await runCandidateAgentJobFan(t.db, { organizationId, jobId }, deps);

    expect(await t.db.select().from(persons).where(eq(persons.id, person.id))).toEqual(
      personBefore,
    );
    expect(await t.db.select().from(jobs).where(eq(jobs.id, jobId))).toEqual(jobBefore);
  });
});
