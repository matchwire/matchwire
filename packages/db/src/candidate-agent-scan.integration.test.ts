import {
  type CandidateProfile,
  JOB_POSTING_VERSION,
  type JobPosting,
  frameFromProfile,
  type PrivateConditionRule,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAgentActivityEventsForPersonJob } from "./agent-activity";
import { MAX_JOBS_PER_PERSON_PER_RUN, runCandidateAgentScan } from "./candidate-agent-scan";
import { getCandidateReport } from "./candidate-report";
import { grantConsent } from "./consent";
import { listPublishedJobsInFrame } from "./job-frame";
import { grantStandingDelegation } from "./standing-delegations";
import {
  candidatePrivateConditions,
  agentActivityEvents,
  candidateStandingDelegations,
  consentRecords,
  disclosureEvents,
  impressions,
  jobs,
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
import { seedOccupationRows } from "./testing/occupation-rows";

const OCCUPATION_A = "00000000-0000-4000-8000-00000000803a";
const OCCUPATION_B = "00000000-0000-4000-8000-00000000803b";
const NOW = new Date("2026-07-20T01:00:00Z");
const ONBOARDED = new Date("2026-07-01T00:00:00Z");

let t: TestDb;
let organizationId: string;

const context = () => ({ organizationId });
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
  mobility?: string | null;
  sideJobDesire?: string;
  onboardedAt?: Date | null;
  desires?: Record<string, unknown>;
  work?: unknown[];
  education?: unknown[];
}): Promise<Person> {
  const name = overrides.name ?? "Taro Candidate";
  // A work entry is the default material; individual tests can prove another
  // profile section is sufficient or pass `work: []` for a truly empty profile.
  const resume: Record<string, unknown> = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name },
    work: overrides.work ?? [{ name: "Current Employer Ltd.", position: "Engineer" }],
    ...(overrides.education === undefined ? {} : { education: overrides.education }),
    ...(overrides.desires ?? DESIRES),
  };
  if (overrides.mobility !== null && overrides.mobility !== undefined) {
    resume.mobility = overrides.mobility;
  }
  if (overrides.sideJobDesire !== undefined) {
    resume.sideJobDesire = overrides.sideJobDesire;
  }
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: resume as unknown as CandidateProfile,
        onboardedAt: overrides.onboardedAt === undefined ? ONBOARDED : overrides.onboardedAt,
      })
      .returning(),
  );
}

/** A candidate with job search intent enabled and a complete profile. */
const seedRunning = (name = "Taro Candidate") => seedPerson({ name, mobility: "actively_looking" });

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
        publishedAt: options.published === false ? null : new Date("2026-07-10T00:00:00Z"),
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

async function ledger(personToken?: string) {
  const rows = await t.db.select().from(agentActivityEvents);
  return personToken === undefined ? rows : rows.filter((row) => row.personToken === personToken);
}

const jobIdsOfKind = async (person: Person, kind: "considered" | "frame_matched") =>
  new Set(
    (await ledger(person.subjectToken)).filter((row) => row.kind === kind).map((row) => row.jobId),
  );

describe("runCandidateAgentScan — who runs (R1/R6)", () => {
  it("writes nothing for disabled or absent intent including side work set to not_open (AC2)", async () => {
    await seedJob(IN_FRAME);
    await seedPerson({ name: "Dormant A", mobility: "not_looking" });
    await seedPerson({ name: "Dormant B", mobility: null });
    await seedPerson({ name: "Dormant C", mobility: "not_looking", sideJobDesire: "not_open" });

    const result = await runCandidateAgentScan(t.db, deps);

    expect(result).toEqual({ scanned: 3, running: 0, inserted: 0 });
    expect(await ledger()).toHaveLength(0);
  });

  it("side_job_only filters both stages to jobs allowing side work without affecting full searches", async () => {
    const sideJobOnly = await seedPerson({
      name: "Side work only",
      mobility: "not_looking",
      sideJobDesire: "open",
    });
    const full = await seedRunning("All views");
    const accepting = await seedJob(
      { ...IN_FRAME, sideJobAcceptance: { available: true, detail: "Up to 10 hours per week" } },
      { title: "Side work allowed" },
    );
    const disclosedNo = await seedJob(
      { ...IN_FRAME, sideJobAcceptance: { available: false } },
      { title: "Side work unavailable" },
    );
    const undeclared = await seedJob(IN_FRAME, { title: "Undeclared" });

    const result = await runCandidateAgentScan(t.db, deps);

    expect(result.running).toBe(2);
    // The side-job lens narrows BOTH stages: a posting the person could not
    // take was never "considered" either.
    expect(await jobIdsOfKind(sideJobOnly, "considered")).toEqual(new Set([accepting]));
    expect(await jobIdsOfKind(sideJobOnly, "frame_matched")).toEqual(new Set([accepting]));
    expect(await jobIdsOfKind(full, "considered")).toEqual(
      new Set([accepting, disclosedNo, undeclared]),
    );
    expect(await jobIdsOfKind(full, "frame_matched")).toEqual(
      new Set([accepting, disclosedNo, undeclared]),
    );
  });

  it("an excluded organization gets NOT ONE ROW (the caller-injected matching pause)", async () => {
    await seedJob(IN_FRAME);
    await seedPerson({ name: "Running A", mobility: "actively_looking" });

    const result = await runCandidateAgentScan(t.db, {
      ...deps,
      isOrganizationExcluded: async () => true,
    });

    expect(result).toEqual({ scanned: 0, running: 0, inserted: 0 });
    expect(await ledger()).toHaveLength(0);
  });

  it("an excluded JOB leaves both funnel stages while its organization siblings keep scanning; the seam is asked once per organization with every published job", async () => {
    const capped = await seedJob(IN_FRAME, { title: "Limit reached" });
    const open = await seedJob(IN_FRAME, { title: "Running" });
    const person = await seedPerson({ name: "Running B", mobility: "actively_looking" });

    const asked: { organizationId: string; jobIds: readonly string[] }[] = [];
    const result = await runCandidateAgentScan(t.db, {
      ...deps,
      excludedJobIds: async (organizationId, jobIds) => {
        asked.push({ organizationId, jobIds });
        return new Set([capped]);
      },
    });

    expect(result.running).toBe(1);
    // One question per organization per run, with the organization's
    // published jobs — the same population the `considered` stage reads.
    expect(asked).toHaveLength(1);
    expect(asked[0]?.organizationId).toBe(organizationId);
    expect(new Set(asked[0]?.jobIds)).toEqual(new Set([capped, open]));
    expect(await jobIdsOfKind(person, "considered")).toEqual(new Set([open]));
    expect(await jobIdsOfKind(person, "frame_matched")).toEqual(new Set([open]));
  });

  it("writes nothing before onboarding finishes regardless of intent strength (AC3, F-10)", async () => {
    await seedJob(IN_FRAME);
    await seedPerson({ name: "No material", mobility: "actively_looking", onboardedAt: null });

    const result = await runCandidateAgentScan(t.db, deps);

    expect(result).toEqual({ scanned: 1, running: 0, inserted: 0 });
    expect(await ledger()).toHaveLength(0);
  });

  it("writes nothing for an onboarded person with no assessable profile material (F-10)", async () => {
    await seedJob(IN_FRAME);
    await seedPerson({ name: "No work history", mobility: "actively_looking", work: [] });

    const result = await runCandidateAgentScan(t.db, deps);

    expect(result).toEqual({ scanned: 1, running: 0, inserted: 0 });
    expect(await ledger()).toHaveLength(0);
  });

  it("skips considered and frame_matched rows without location even with material and intent", async () => {
    await seedJob(IN_FRAME);
    // Job search enabled, onboarding complete and materials present. Only the desired
    // locations, absent and the raw pre-normalization [] alike.
    await seedPerson({
      name: "No location",
      mobility: "actively_looking",
      desires: { ...DESIRES, desiredLocations: undefined },
    });
    await seedPerson({
      name: "Empty locations",
      mobility: "actively_looking",
      desires: { ...DESIRES, desiredLocations: [] },
    });

    const result = await runCandidateAgentScan(t.db, deps);

    expect(result).toEqual({ scanned: 2, running: 0, inserted: 0 });
    expect(await ledger()).toHaveLength(0);
  });

  it("runs for a new graduate with education and zero work entries", async () => {
    const job = await seedJob(IN_FRAME);
    const person = await seedPerson({
      name: "Graduate Candidate",
      mobility: "actively_looking",
      work: [],
      education: [
        { institution: "University of Tokyo", area: "Computer science", provenance: "provided" },
      ],
    });

    const result = await runCandidateAgentScan(t.db, deps);

    expect(result.running).toBe(1);
    expect(await jobIdsOfKind(person, "considered")).toEqual(new Set([job]));
  });

  it("runs after onboarding with intent enabled and no standing delegations", async () => {
    const job = await seedJob(IN_FRAME);
    const person = await seedRunning();
    expect(
      await t.db
        .select()
        .from(candidateStandingDelegations)
        .where(eq(candidateStandingDelegations.personId, person.id)),
    ).toHaveLength(0);

    const result = await runCandidateAgentScan(t.db, deps);

    expect(result.running).toBe(1);
    expect(await jobIdsOfKind(person, "considered")).toEqual(new Set([job]));
  });
});

describe("runCandidateAgentScan — what the frame lets through (R3/R4)", () => {
  it("records the whole published population as considered and the frame subset as frame_matched (AC4)", async () => {
    const inFrame = await seedJob(IN_FRAME, { title: "in frame" });
    const offOccupation = await seedJob(
      {
        ...IN_FRAME,
        occupations: [{ id: OCCUPATION_B, name: "Engineer" }],
      } as Partial<JobPosting>,
      { title: "occupation" },
    );
    const person = await seedRunning();

    await runCandidateAgentScan(t.db, deps);

    const considered = await jobIdsOfKind(person, "considered");
    const matched = await jobIdsOfKind(person, "frame_matched");
    expect(considered).toEqual(new Set([inFrame, offOccupation]));
    expect(matched).toEqual(new Set([inFrame]));
    // The funnel's containment is a property of the ledger, not of the reader.
    expect([...matched].every((jobId) => considered.has(jobId))).toBe(true);
  });

  it("drops a job that misses ANY of the four frame axes (AC5)", async () => {
    const inFrame = await seedJob(IN_FRAME, { title: "in frame" });
    await seedJob(
      {
        ...IN_FRAME,
        occupations: [{ id: OCCUPATION_B, name: "Engineer" }],
      } as Partial<JobPosting>,
      { title: "Role mismatch" },
    );
    await seedJob({ ...IN_FRAME, jobLocation: "US-CA" } as Partial<JobPosting>, {
      title: "Location mismatch",
    });
    await seedJob(
      {
        ...IN_FRAME,
        baseSalary: { currency: "JPY", min: 3_000_000, max: 4_000_000, unit: "YEAR" },
      } as Partial<JobPosting>,
      { title: "Salary mismatch" },
    );
    await seedJob({ ...IN_FRAME, remote: "none" } as Partial<JobPosting>, {
      title: "Work style mismatch",
    });
    const person = await seedRunning();

    await runCandidateAgentScan(t.db, deps);

    expect(await jobIdsOfKind(person, "frame_matched")).toEqual(new Set([inFrame]));
    expect(await jobIdsOfKind(person, "considered")).toHaveProperty("size", 5);
  });

  it("the employment arm narrows frame_matched, never considered: saved [FULL_TIME] drops an in-frame PART_TIME and an undisclosed posting; every type keeps both", async () => {
    const fullTime = await seedJob(
      { ...IN_FRAME, employmentType: "FULL_TIME" } as Partial<JobPosting>,
      {
        title: "Full-time",
      },
    );
    const partTime = await seedJob(
      { ...IN_FRAME, employmentType: "PART_TIME" } as Partial<JobPosting>,
      {
        title: "Part-time",
      },
    );
    const undisclosed = await seedJob(IN_FRAME, { title: "Undisclosed employment" });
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

    await runCandidateAgentScan(t.db, deps);

    expect(await jobIdsOfKind(limited, "considered")).toEqual(
      new Set([fullTime, partTime, undisclosed]),
    );
    expect(await jobIdsOfKind(limited, "frame_matched")).toEqual(new Set([fullTime]));
    expect(await jobIdsOfKind(open, "frame_matched")).toEqual(
      new Set([fullTime, partTime, undisclosed]),
    );
  });

  it("never considers an unpublished posting (AC6, ADR-0082)", async () => {
    const published = await seedJob(IN_FRAME, { title: "published" });
    const draft = await seedJob(IN_FRAME, { title: "draft", published: false });
    const person = await seedRunning();

    await runCandidateAgentScan(t.db, deps);

    const considered = await jobIdsOfKind(person, "considered");
    expect(considered).toEqual(new Set([published]));
    expect(considered.has(draft)).toBe(false);
  });

  it("skips a job that stopped recruiting and picks it up on the first run after it reopens", async () => {
    const jobId = await seedJob(IN_FRAME);
    const person = await seedRunning();
    for (const state of STOPPED_STATES) {
      await setRecruitmentForTest(t.db, { organizationId, jobId }, state);
      expect((await runCandidateAgentScan(t.db, deps)).inserted, state).toBe(0);
    }
    expect(await ledger()).toHaveLength(0);

    await setRecruitmentForTest(t.db, { organizationId, jobId }, "open");
    expect((await runCandidateAgentScan(t.db, deps)).inserted).toBe(2);
    expect(await jobIdsOfKind(person, "frame_matched")).toEqual(new Set([jobId]));
  });

  it("stamps every row with the organization that owns the posting, across organizations", async () => {
    const jobA = await seedJob(IN_FRAME, { title: "org A" });
    const person = await seedRunning();
    const orgB = first(
      await t.db.insert(organizations).values({ name: "Beta Ltd." }).returning(),
    ).id;
    const previous = organizationId;
    organizationId = orgB;
    const jobB = await seedJob(IN_FRAME, { title: "org B" });
    organizationId = previous;

    await runCandidateAgentScan(t.db, deps);

    const rows = await ledger(person.subjectToken);
    const byJob = new Map(rows.map((row) => [`${row.jobId} ${row.kind}`, row.organizationId]));
    expect(byJob.get(`${jobA} considered`)).toBe(previous);
    expect(byJob.get(`${jobB} considered`)).toBe(orgB);
    expect(byJob.get(`${jobA} frame_matched`)).toBe(previous);
    expect(byJob.get(`${jobB} frame_matched`)).toBe(orgB);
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
const addRule = (person: Person, rule: PrivateConditionRule, enabled = true) =>
  t.db.insert(candidatePrivateConditions).values({
    personId: person.id,
    text: "A private condition",
    position: 0,
    classification: "auto",
    enabled,
    rule,
  });

describe("runCandidateAgentScan — a relax rule widens the supply inside its scope", () => {
  it("an enabled relax rule admits a below-frame salary; a paused one does not", async () => {
    // A scope reads an occupation by its number, so the row has to exist.
    await seedOccupationRows(t.db, [{ id: OCCUPATION_A, name: "Engineer" }]);
    const rule: PrivateConditionRule = {
      kind: "relax_salary",
      accept: { currency: "JPY", min: 3_000_000 },
      scope: [{ field: "occupation", anyOfTerms: ["Engineer"] }],
    };
    const belowFrame = await seedJob(
      { ...IN_FRAME, baseSalary: LOW_SALARY },
      { title: "Below the frame" },
    );
    const person = await seedRunning();
    await addRule(person, rule);

    await runCandidateAgentScan(t.db, deps);
    expect(await jobIdsOfKind(person, "frame_matched")).toEqual(new Set([belowFrame]));

    // Pausing narrows back to the base frame: the SECOND person carries the SAME rule with the switch
    // off, and the below-frame posting does not land for them.
    const secondPerson = await seedRunning("Hana Paused");
    await addRule(secondPerson, rule, false);
    await runCandidateAgentScan(t.db, deps);
    expect(await jobIdsOfKind(secondPerson, "frame_matched")).toEqual(new Set());
  });

  it.each(SCOPED_RELAXATIONS)(
    "a scoped $kind relaxation matches the job inside its scope; one outside it or silent about it is considered only",
    async ({ rule, inside, outside, undisclosed }) => {
      const insideId = await seedJob(inside, { title: "Inside" });
      const outsideId = await seedJob(outside, { title: "Outside" });
      const undisclosedId = await seedJob(undisclosed, { title: "Undisclosed" });
      const person = await seedPerson({ mobility: "actively_looking", desires: TWO_SITES });
      await addRule(person, rule);

      await runCandidateAgentScan(t.db, deps);

      expect(await jobIdsOfKind(person, "considered")).toEqual(
        new Set([insideId, outsideId, undisclosedId]),
      );
      expect(await jobIdsOfKind(person, "frame_matched")).toEqual(new Set([insideId]));
    },
  );
});

describe("runCandidateAgentScan — idempotence and the ceiling (R5)", () => {
  it("a second run inserts nothing and leaves the ledger byte-identical (AC7)", async () => {
    await seedJob(IN_FRAME);
    await seedJob({ ...IN_FRAME, remote: "none" } as Partial<JobPosting>, { title: "Outside" });
    await seedRunning();

    const firstRun = await runCandidateAgentScan(t.db, deps);
    expect(firstRun.inserted).toBe(3);
    const before = await ledger();

    const secondRun = await runCandidateAgentScan(t.db, {
      now: () => new Date("2026-07-21T01:00:00Z"),
    });

    expect(secondRun).toEqual({ scanned: 1, running: 1, inserted: 0 });
    expect(await ledger()).toEqual(before);
  });

  it("bounds one person's run by MAX_JOBS_PER_PERSON_PER_RUN (AC17)", async () => {
    const overflow = MAX_JOBS_PER_PERSON_PER_RUN + 25;
    await t.db.insert(jobs).values(
      Array.from({ length: overflow }, (_, index) => ({
        organizationId,
        title: `bulk ${index}`,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: `bulk ${index}`,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
          jobLocation: "JP-13",
        } as JobPosting,
        publishedAt: new Date(2026, 0, 1 + index),
      })),
    );
    // A running profile always has a location.
    const person = await seedPerson({
      mobility: "actively_looking",
      desires: { desiredLocations: ["JP-13"] },
    });

    const result = await runCandidateAgentScan(t.db, deps);

    const ceilingLedgerLength = MAX_JOBS_PER_PERSON_PER_RUN * 2;
    expect(result.inserted).toBe(ceilingLedgerLength);
    expect(await ledger(person.subjectToken)).toHaveLength(ceilingLedgerLength);
    const considered = await jobIdsOfKind(person, "considered");
    const matched = await jobIdsOfKind(person, "frame_matched");
    expect(considered.size).toBe(MAX_JOBS_PER_PERSON_PER_RUN);
    // Even at the ceiling the funnel's containment holds.
    expect([...matched].every((jobId) => considered.has(jobId))).toBe(true);
  });

  it("keeps frame_matched ⊆ considered when the ceiling cuts the two reads apart (AC17)", async () => {
    // The in-frame postings are the OLDEST, so the ceiling's `published_at
    // DESC` window pushes them out of `considered` while the frame read still
    // finds them — the one arrangement where the two reads disagree.
    const inFrameOld = Array.from({ length: 25 }, (_, index) => ({
      organizationId,
      title: `old in-frame ${index}`,
      posting: {
        schemaVersion: JOB_POSTING_VERSION,
        title: `old in-frame ${index}`,
        description: "Build the marketplace.",
        hiringOrganization: { name: "matchwire" },
        ...IN_FRAME,
      } as JobPosting,
      publishedAt: new Date(2026, 0, 1 + index),
    }));
    const outOfFrameNew = Array.from({ length: MAX_JOBS_PER_PERSON_PER_RUN }, (_, index) => ({
      organizationId,
      title: `new out-of-frame ${index}`,
      posting: {
        schemaVersion: JOB_POSTING_VERSION,
        title: `new out-of-frame ${index}`,
        description: "Build the marketplace.",
        hiringOrganization: { name: "matchwire" },
        ...IN_FRAME,
        // Work style falls outside the preferences but remains in the population.
        remote: "none",
      } as JobPosting,
      publishedAt: new Date(2026, 5, 1 + index),
    }));
    const oldIds = new Set(
      (await t.db.insert(jobs).values(inFrameOld).returning({ id: jobs.id })).map((row) => row.id),
    );
    await t.db.insert(jobs).values(outOfFrameNew);
    const person = await seedRunning();

    await runCandidateAgentScan(t.db, deps);

    // The raw frame read DOES see the old postings — so the empty
    // `frame_matched` below is the intersection's doing, not an empty frame.
    const rawFrame = await listPublishedJobsInFrame(t.db, {
      frame: frameFromProfile(DESIRES),
      limit: 100,
    });
    expect(rawFrame.total).toBe(25);

    const considered = await jobIdsOfKind(person, "considered");
    const matched = await jobIdsOfKind(person, "frame_matched");
    expect(considered.size).toBe(MAX_JOBS_PER_PERSON_PER_RUN);
    expect([...oldIds].some((jobId) => considered.has(jobId))).toBe(false);
    // Never a frame_matched whose considered was cut away by the ceiling.
    expect(matched.size).toBe(0);
    expect([...matched].every((jobId) => considered.has(jobId))).toBe(true);
  });

  it("walks past a full keyset page of persons", async () => {
    await seedJob(IN_FRAME);
    for (let index = 0; index < 120; index += 1) {
      await seedPerson({ name: `Candidate ${index}`, mobility: "actively_looking" });
    }

    const result = await runCandidateAgentScan(t.db, deps);

    expect(result.scanned).toBe(120);
    expect(result.running).toBe(120);
    expect(await ledger()).toHaveLength(240);
  });
});

describe("runCandidateAgentScan — what it must not touch (R8)", () => {
  it("records no impression: an internal scan shows nothing to anyone (AC9, ADR-0072)", async () => {
    await seedJob(IN_FRAME);
    await seedRunning();

    await runCandidateAgentScan(t.db, deps);

    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });

  it("leaves persons, delegations and consent exactly as they were (AC10, ADR-0093/0109)", async () => {
    await seedJob(IN_FRAME);
    const person = await seedRunning();
    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    // Consent rows are cross-organization by construction, so the grantee is a
    // second organization — which the scan also walks.
    const grantee = first(
      await t.db.insert(organizations).values({ name: "Gamma Ltd." }).returning(),
    ).id;
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: grantee,
      level: "full",
    });

    const personsBefore = await t.db.select().from(persons);
    const delegationsBefore = await t.db.select().from(candidateStandingDelegations);
    const consentBefore = await t.db.select().from(consentRecords);
    const disclosureBefore = await t.db.select().from(disclosureEvents);
    expect(consentBefore).toHaveLength(1);

    await runCandidateAgentScan(t.db, deps);

    expect(await t.db.select().from(persons)).toEqual(personsBefore);
    expect(await t.db.select().from(candidateStandingDelegations)).toEqual(delegationsBefore);
    expect(await t.db.select().from(consentRecords)).toEqual(consentBefore);
    expect(await t.db.select().from(disclosureEvents)).toEqual(disclosureBefore);
  });

  it("supplies the scout room's agent narration seam, and nothing else it can reach", async () => {
    // The pair read that drives the scout room's system rows is fed by this
    // ledger and by nothing else, so the scan is what turns that narration on
    // — the same "the surface was already built" property as the report. This
    // pins it as a KNOWN consequence rather than a surprise.
    const job = await seedJob(IN_FRAME);
    const person = await seedRunning();

    expect(
      await listAgentActivityEventsForPersonJob(t.db, context(), {
        personId: person.id,
        jobId: job,
      }),
    ).toHaveLength(0);

    await runCandidateAgentScan(t.db, deps);

    const narration = await listAgentActivityEventsForPersonJob(t.db, context(), {
      personId: person.id,
      jobId: job,
    });
    expect(narration.map((row) => row.kind).sort()).toEqual(["considered", "frame_matched"]);
    expect(narration.every((row) => row.occurredAt.getTime() === NOW.getTime())).toBe(true);
  });
});

describe("runCandidateAgentScan — the report reads real numbers (R7)", () => {
  it("turns a quiet report normal with considered/frame_matched on the highlight, no read-model change (AC11)", async () => {
    await seedJob(IN_FRAME, { title: "in frame" });
    await seedJob({ ...IN_FRAME, remote: "none" } as Partial<JobPosting>, { title: "Outside" });
    const person = await seedRunning();

    const before = await getCandidateReport(t.db, {
      personId: person.id,
      window: "m1",
      timeZone: "UTC",
      now: NOW,
    });
    expect(before?.status).toBe("quiet");
    expect(before?.highlight).toBeNull();

    // Both jobs are considered, the in-frame one is also a frame match.
    expect((await runCandidateAgentScan(t.db, deps)).inserted).toBe(3);

    const after = await getCandidateReport(t.db, {
      personId: person.id,
      window: "m1",
      timeZone: "UTC",
      now: NOW,
    });
    // The scan's rows are the only movement: they turn the period normal, and the
    // one case of the period is the in-frame job with both of its stages.
    expect(after?.status).toBe("normal");
    expect(after?.highlight?.stage).toBe("frame_matched");
    expect(after?.highlight?.entries.map((entry) => entry.stage).sort()).toEqual([
      "considered",
      "frame_matched",
    ]);
  });
});
