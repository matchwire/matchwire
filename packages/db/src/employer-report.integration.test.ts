import { randomUUID } from "node:crypto";
import {
  anonymousHandleOf,
  assessCandidateAgainstPosting,
  type CandidateProfile,
  candidateProfileSchema,
  EMPLOYER_REPORT_FUNNEL_STAGES,
  type JobPosting,
  jobPostingSchema,
  REPORT_EVENTS_MAX,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, eq, type SQL } from "drizzle-orm";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordAgentActivityEventsIfNew } from "./agent-activity";
import { endSelection, transitionCandidacy } from "./candidacies";
import { deletePerson } from "./delete-person";
import { asksForJobs } from "./employer-asks";
import { cancelInterviewSlot, confirmInterviewSlot, proposeInterviewSlot } from "./interview-slots";
import {
  candidateConditionsForPosting,
  eventsForJobs,
  flowForJobs,
  highlightForJobs,
  marketSnapshotForJobs,
  trendForJobs,
  weekNumbersForJobs,
} from "./employer-report";
import { MATCH_ROUND_SURFACE, readOrDrawMatchRound } from "./match-round";
import {
  agentActivityEvents,
  impressions,
  orgMemberships,
  candidacies,
  candidacyTransitions as candidacyTransitionsTable,
  interests,
  interviewConfirmations,
  jobs,
  matchOutcomes,
  messages,
  organizations,
  type Person,
  persons,
  requisitions,
  threadParticipants,
  threads,
  threadTopics,
} from "./schema";
import {
  createTestDb,
  first,
  reachMutualForTest,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { staffRecordViewer } from "./person-record-visibility";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";

/**
 * Real-database coverage of the
 * posting→candidate predicate mapping, the window-free market snapshot with
 * the OR-predicate union unique count, the W-entry cohort flow, the count of
 * matched candidates with its trend, the merged events timeline, and the
 * period highlight. Real database per ADR-0056;
 * fixtures insert directly where an instant must be pinned because capture
 * forbids UPDATE.
 */

/** The fixed "today": 2026-07-14 12:00 UTC (a Tuesday). */
const NOW = new Date("2026-07-14T12:00:00Z");
/** m1 (UTC): first Monday on/after 2026-06-14 → 2026-06-15T00:00Z. */
const M1_START = new Date("2026-06-15T00:00:00Z");

const at = (iso: string) => new Date(iso);

const ID_SRE = "00000000-0000-4000-8000-00000000005e";
const ID_BE = "00000000-0000-4000-8000-0000000000b1";
const ID_PM = "00000000-0000-4000-8000-0000000000a1";
const ID_INFRA = "00000000-0000-4000-8000-000000000001";
/** A number no posting carries. */
const ID_OTHER = "00000000-0000-4000-8000-0000000000e1";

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
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

async function seedCandidate(
  seed: { name?: string; resume?: Record<string, unknown>; createdAt?: Date } = {},
): Promise<Person> {
  const name = seed.name ?? "Taro Candidate";
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        email: null,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name }, ...seed.resume },
        ...(seed.createdAt !== undefined && { createdAt: seed.createdAt }),
      })
      .returning(),
  );
}

async function seedJob(
  posting: Partial<JobPosting> = {},
  overrides: { publishedAt?: Date | null; organization?: string } = {},
): Promise<{ id: string }> {
  const owner = overrides.organization ?? organizationId;
  const title = posting.title ?? "SRE";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "A job.",
          hiringOrganization: { name: "Acme Ltd." },
          ...posting,
        },
        publishedAt:
          overrides.publishedAt === undefined ? at("2026-05-18T00:00:00Z") : overrides.publishedAt,
      })
      .returning(),
  );
}

async function seedConversation(
  personToken: string,
  jobId: string,
  occurredAt: Date,
  kind = "interested",
) {
  await t.db.insert(interests).values({
    organizationId: organizationId,
    provenance: "provided",
    occurredAt,
    actorToken: randomUUID(),
    direction: "job_to_person",
    personToken,
    jobId,
    kind,
  });
}

/**
 * The funnel's replied source: the candidate's first message in the job-subject thread.
 * Direct insert: the reply's `created_at` is pinned per row (the cohort window asserts
 * on it) and no message writer accepts an instant.
 */
async function seedReply(candidate: Person, jobId: string, createdAt: Date) {
  const thread = first(
    await t.db
      .insert(threads)
      .values({ organizationId: organizationId, subjectKind: "job", subjectRef: jobId })
      .returning(),
  );
  await t.db.insert(threadParticipants).values({
    organizationId: organizationId,
    threadId: thread.id,
    personId: candidate.id,
    role: "candidate",
  });
  await t.db.insert(messages).values({
    organizationId: organizationId,
    threadId: thread.id,
    senderPersonId: candidate.id,
    body: "I would like to learn more",
    createdAt,
  });
}

/**
 * The one input the `role = 'candidate'` conjunct exists to reject: a cohort
 * person speaks in that job's thread from the `employer` seat. Direct insert:
 * `postMessage` would fan notifications out, and the instant is pinned per row.
 */
async function seedEmployerSideSpeaker(person: Person, jobId: string, createdAt: Date) {
  const thread = first(
    await t.db
      .insert(threads)
      .values({ organizationId: organizationId, subjectKind: "job", subjectRef: jobId })
      .returning(),
  );
  await t.db.insert(threadParticipants).values({
    organizationId: organizationId,
    threadId: thread.id,
    personId: person.id,
    role: "employer",
  });
  await t.db.insert(messages).values({
    organizationId: organizationId,
    threadId: thread.id,
    senderPersonId: person.id,
    body: "Replying as recruiter",
    createdAt,
  });
  return thread;
}

async function seedCandidacy(candidate: Person, jobId: string, appliedAt: Date) {
  // A job's second candidacy finds its requisition standing, so this returns no row.
  const [requisition] = await t.db
    .insert(requisitions)
    .values({ organizationId: organizationId, jobId, state: "open" })
    .onConflictDoNothing()
    .returning();
  const requisitionId =
    requisition?.id ??
    first(
      await t.db
        .select({ id: requisitions.id })
        .from(requisitions)
        .where(and(eq(requisitions.organizationId, organizationId), eq(requisitions.jobId, jobId))),
    ).id;
  return first(
    await t.db
      .insert(candidacies)
      .values({
        organizationId: organizationId,
        requisitionId,
        personId: candidate.id,
        state: "applied",
        appliedAt,
        stateChangedAt: appliedAt,
      })
      .returning(),
  );
}

/**
 * Mutual-interest capture row appended by `recordInterest` at pair completion (ADR-0084), inserted directly to
 * pin `occurred_at` because capture forbids UPDATE.
 */
async function seedMutual(personToken: string, jobId: string, occurredAt: Date) {
  await t.db.insert(matchOutcomes).values({
    organizationId: organizationId,
    provenance: "provided",
    occurredAt,
    personToken,
    jobId,
    kind: "mutual_interest",
  });
}

async function seedTransition(input: {
  candidacyId: string;
  subjectToken: string;
  jobId: string;
  fromState: string;
  toState: string;
  occurredAt: Date;
  actorToken?: string | null;
}) {
  await t.db.insert(candidacyTransitionsTable).values({
    organizationId: organizationId,
    provenance: "provided",
    occurredAt: input.occurredAt,
    candidacyId: input.candidacyId,
    subjectToken: input.subjectToken,
    jobId: input.jobId,
    fromState: input.fromState as never,
    toState: input.toState as never,
    actorToken: input.actorToken ?? null,
  });
}

/**
 * The first-confirm capture row, inserted directly to pin `occurred_at` because capture forbids UPDATE.
 * `confirmInterviewSlot` is its one production writer and stamps the current time.
 */
async function seedConfirmation(input: {
  candidacyId: string;
  jobId: string;
  occurredAt: Date;
  organization?: string;
}) {
  await t.db.insert(interviewConfirmations).values({
    organizationId: input.organization ?? organizationId,
    provenance: "provided",
    occurredAt: input.occurredAt,
    jobId: input.jobId,
    candidacyRef: input.candidacyId,
  });
}

/** Compose a posting's FULL six-axis predicate set (the union arm). */
function fullConditions(posting: JobPosting): SQL[] {
  const predicates = candidateConditionsForPosting(posting);
  return predicates.salary === undefined
    ? predicates.axes
    : [...predicates.axes, predicates.salary];
}

/** The matching person ids for one posting — the union property's oracle leg. */
async function matchingIds(posting: JobPosting): Promise<Set<string>> {
  const rows = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(and(...fullConditions(posting)));
  return new Set(rows.map((row) => row.id));
}

// ---------------------------------------------------------------------------
// The market snapshot is window-free by signature.
// ---------------------------------------------------------------------------

// Type-level pin: (db, context, viewer, jobIds) and NOTHING else — adding a
// window parameter is a compile error here before it is a review comment.
type MarketParams = Parameters<typeof marketSnapshotForJobs>;
const _marketTakesNoWindow: MarketParams["length"] extends 4 ? true : never = true;
void _marketTakesNoWindow;

describe("marketSnapshotForJobs", () => {
  it("counts fit and new7d in the same frame so only recency separates them", async () => {
    const job = await seedJob({
      occupations: [{ id: ID_SRE, name: "SRE" }],
    });
    const fresh = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    const stale = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    await seedCandidate({
      resume: { desiredOccupations: [{ id: ID_SRE, name: "SRE" }] },
      createdAt: fresh,
    });
    await seedCandidate({
      resume: { desiredOccupations: [{ id: ID_SRE, name: "SRE" }] },
      createdAt: stale,
    });
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [job.id],
    );
    expect(snapshot.jobs).toEqual([{ jobId: job.id, fit: 2, new7d: 1, bands: null }]);
    expect(snapshot.union).toBeNull();
  });

  it("omits unpublished and cross-organization postings (fail-closed)", async () => {
    const draft = await seedJob({}, { publishedAt: null });
    const foreign = await seedJob({}, { organization: otherOrganizationId });
    const published = await seedJob({});
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [draft.id, foreign.id, published.id],
    );
    expect(snapshot.jobs.map((row) => row.jobId)).toEqual([published.id]);
  });
});

// ---------------------------------------------------------------------------
// The predicate mapping is verified one axis at a time.
// ---------------------------------------------------------------------------

describe("candidateConditionsForPosting axis mapping", () => {
  it("occupation matches by ID only and fails closed without a candidate declaration", async () => {
    const job = await seedJob({
      occupations: [
        { id: ID_SRE, name: "SRE" },
        { id: ID_INFRA, name: "Infrastructure Engineer" },
      ],
    });
    await seedCandidate({
      resume: { desiredOccupations: [{ id: ID_SRE, name: "SRE" }] },
    });
    await seedCandidate({
      resume: { desiredOccupations: [{ id: ID_PM, name: "PM" }] },
    });
    // The posting's second display name under another number: never counted (the name never participates).
    await seedCandidate({
      resume: { desiredOccupations: [{ id: ID_OTHER, name: "Infrastructure Engineer" }] },
    });
    await seedCandidate({}); // desiredOccupations absent — fail-closed.
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [job.id],
    );
    expect(snapshot.jobs[0]?.fit).toBe(1);
  });

  it("occupation-only fit counts assessCandidateAgainstPosting results excluding outside and not_declared even for mixed candidate IDs", async () => {
    // The market statement's one-number rule read from the TS side. The known asymmetries on other
    // axes (posting-candidate-alignment exclusions) cannot appear when the posting states nothing
    // else.
    const occupations = [
      { id: ID_SRE, name: "SRE" },
      { id: ID_INFRA, name: "Infrastructure Engineer" },
    ];
    const job = await seedJob({ occupations });
    const doc = jobPostingSchema.parse({
      schemaVersion: JOB_POSTING_VERSION,
      title: "SRE",
      description: "A job.",
      hiringOrganization: { name: "Acme Ltd." },
      occupations,
    });
    const corpus: Record<string, unknown>[] = [
      { desiredOccupations: [{ id: ID_SRE, name: "SRE" }] },
      { desiredOccupations: [{ id: ID_PM, name: "PM" }] },
      // The posting's second display name under another number: never counted.
      { desiredOccupations: [{ id: ID_OTHER, name: "Infrastructure Engineer" }] },
      // Candidate-side mixed: an unlisted number beside a listed one — counted through the listed number.
      {
        desiredOccupations: [
          { id: ID_OTHER, name: "Generalist" },
          { id: ID_INFRA, name: "Infrastructure Engineer" },
        ],
      },
      { desiredOccupations: [] }, // empty — not declared, fail-closed.
      {}, // absent — not declared, fail-closed.
    ];
    const profiles: CandidateProfile[] = [];
    for (const resume of corpus) {
      const person = await seedCandidate({ resume });
      profiles.push(candidateProfileSchema.parse(person.resume));
    }
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [job.id],
    );
    const tsFit = profiles.filter((profile) => {
      const verdict = assessCandidateAgainstPosting(profile, doc).occupation;
      return verdict !== "outside" && verdict !== "not_declared";
    }).length;
    expect(tsFit).toBe(2);
    expect(snapshot.jobs[0]?.fit).toBe(tsFit);
  });

  it("regional jobs match both regional and national location preferences", async () => {
    const job = await seedJob({ jobLocation: "JP-13" });
    await seedCandidate({ resume: { desiredLocations: ["JP-13"] } });
    await seedCandidate({ resume: { desiredLocations: ["JP"] } });
    await seedCandidate({ resume: { desiredLocations: ["US"] } });
    await seedCandidate({}); // absent — fail-closed (the shipped ?| semantics).
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [job.id],
    );
    expect(snapshot.jobs[0]?.fit).toBe(2);
  });

  it("multi-site jobs match each site and country entries cover regional preferences", async () => {
    const multiSite = await seedJob({ title: "multi", jobLocations: ["JP-13", "JP-27"] });
    const anywhereInJapan = await seedJob({ title: "country", jobLocations: ["JP"] });
    await seedCandidate({ resume: { desiredLocations: ["JP-27"] } });
    await seedCandidate({ resume: { desiredLocations: ["JP-01"] } });
    await seedCandidate({ resume: { desiredLocations: ["US"] } });
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [multiSite.id, anywhereInJapan.id],
    );
    // multi-site: JP-27 hope only; whole-country: both JP hopes (the
    // REGION_CATALOG expansion), never the US hope.
    expect(snapshot.jobs.find((row) => row.jobId === multiSite.id)?.fit).toBe(1);
    expect(snapshot.jobs.find((row) => row.jobId === anywhereInJapan.id)?.fit).toBe(2);
  });

  it("fully remote countries match by country component and missing applicantLocation fails closed", async () => {
    const reaching = await seedJob({
      title: "reaching",
      jobLocation: "JP-13",
      remote: "full",
      applicantLocation: { type: "countries", countries: ["US"] },
    });
    const undisclosed = await seedJob({
      title: "undisclosed",
      jobLocation: "JP-13",
      remote: "full",
    });
    await seedCandidate({ resume: { desiredLocations: ["US-CA"] } });
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [reaching.id, undisclosed.id],
    );
    expect(snapshot.jobs.find((row) => row.jobId === reaching.id)?.fit).toBe(1);
    expect(snapshot.jobs.find((row) => row.jobId === undisclosed.id)?.fit).toBe(0);
  });

  it("fully remote anywhere removes all location restrictions", async () => {
    const job = await seedJob({
      jobLocation: "JP-13",
      remote: "full",
      applicantLocation: { type: "anywhere" },
    });
    await seedCandidate({ resume: { desiredLocations: ["US"] } });
    await seedCandidate({}); // even location-less hopes are in reach.
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [job.id],
    );
    expect(snapshot.jobs[0]?.fit).toBe(2);
  });

  it("annualizes monthly salary and ignores hourly or absent pay", async () => {
    const monthly = await seedJob({
      title: "monthly",
      baseSalary: { currency: "JPY", min: 400000, max: 500000, unit: "MONTH" },
    });
    const hourly = await seedJob({
      title: "hourly",
      baseSalary: { currency: "JPY", min: 3000, unit: "HOUR" },
    });
    await seedCandidate({
      resume: { desiredSalaries: [{ currency: "JPY", min: 5500000, unit: "YEAR" }] },
    });
    await seedCandidate({
      resume: { desiredSalaries: [{ currency: "JPY", min: 7000000, unit: "YEAR" }] },
    });
    await seedCandidate({}); // no stated hope — the closed polarity never matches it.
    await seedCandidate({
      // A row in another currency only: no JPY floor, so neither fit nor a band (never converted).
      resume: { desiredSalaries: [{ currency: "USD", min: 30000, unit: "YEAR" }] },
    });
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [monthly.id, hourly.id],
    );
    // monthly: comparable = 500000×12 = 6,000,000 → only the 5.5M JPY hope fits.
    expect(snapshot.jobs.find((row) => row.jobId === monthly.id)?.fit).toBe(1);
    // hourly: no salary condition — every candidate fits (the USD-only row included), bands absent.
    const hourlyRow = snapshot.jobs.find((row) => row.jobId === hourly.id);
    expect(hourlyRow?.fit).toBe(4);
    expect(hourlyRow?.bands).toBeNull();
  });

  it("bands: compares against annualized offers and counts over-offer hopes outside fit", async () => {
    const job = await seedJob({
      baseSalary: { currency: "JPY", min: 7000000, max: 9000000, unit: "YEAR" },
    });
    await seedCandidate({
      resume: { desiredSalaries: [{ currency: "JPY", min: 6000000, unit: "YEAR" }] },
    });
    await seedCandidate({
      resume: { desiredSalaries: [{ currency: "JPY", min: 8000000, unit: "YEAR" }] },
    });
    await seedCandidate({
      resume: { desiredSalaries: [{ currency: "JPY", min: 10000000, unit: "YEAR" }] },
    });
    await seedCandidate({}); // An unstated salary hope is in no band and outside fit.
    await seedCandidate({
      // A USD row against a JPY posting: no floor in the posting's currency — no band, outside fit.
      resume: { desiredSalaries: [{ currency: "USD", min: 40000, unit: "YEAR" }] },
    });
    await seedCandidate({
      // Rows in both currencies: the JPY row is the floor; the USD row never counts.
      resume: {
        desiredSalaries: [
          { currency: "USD", min: 200000, unit: "YEAR" },
          { currency: "JPY", min: 7500000, unit: "YEAR" },
        ],
      },
    });
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [job.id],
    );
    const row = snapshot.jobs[0];
    // fit caps JPY hopes at the offer's upper bound: 6M + 8M + 7.5M (the mixed-currency row).
    expect(row?.fit).toBe(3);
    expect(row?.bands).toEqual({ below: 1, within: 2, above: 1 });
  });

  it("applies the implied remote range and accepts absent work preferences", async () => {
    const onSite = await seedJob({ title: "onsite", remote: "none" });
    await seedCandidate({
      resume: { desiredOfficeFrequency: { min: "office_1_2_days", max: "office_daily" } },
    });
    // A range ending at office_daily_remote_ok does not intersect the on-site-only mode, so it is not counted.
    await seedCandidate({
      resume: { desiredOfficeFrequency: { min: "remote_only", max: "office_daily_remote_ok" } },
    });
    await seedCandidate({}); // No preference matches.
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [onSite.id],
    );
    expect(snapshot.jobs[0]?.fit).toBe(2);
  });

  it("prefers actual office frequency over legacy remote settings", async () => {
    const job = await seedJob({
      remote: "hybrid",
      officeFrequency: { min: "office_3_4_days", max: "office_daily" },
    });
    // Intersects [④..⑥]? [①..②] does not.
    await seedCandidate({
      resume: { desiredOfficeFrequency: { min: "remote_only", max: "office_monthly" } },
    });
    // [②..④] intersects at ④.
    await seedCandidate({
      resume: { desiredOfficeFrequency: { min: "office_monthly", max: "office_3_4_days" } },
    });
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [job.id],
    );
    expect(snapshot.jobs[0]?.fit).toBe(1);
  });

  it("requires all requiredSkillNames regardless of case and ignores preferred skills", async () => {
    const job = await seedJob({
      skills: ["Ruby"], // the flat mixed list NEVER rides the predicate.
      skillRequirements: [
        { name: "TypeScript", necessity: "required" },
        { name: "Go", necessity: "preferred" },
      ],
    });
    await seedCandidate({ resume: { skills: [{ name: "typescript" }] } });
    await seedCandidate({ resume: { skills: [{ name: "Go" }] } });
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [job.id],
    );
    expect(snapshot.jobs[0]?.fit).toBe(1);
  });

  it("minProficiency counts only rated skills at or above the required threshold", async () => {
    const job = await seedJob({
      skillRequirements: [
        { name: "TypeScript", necessity: "required", minProficiency: { scale: "mw7", level: 4 } },
      ],
    });
    // Unrated: the name alone no longer satisfies a floored demand.
    await seedCandidate({ resume: { skills: [{ name: "TypeScript" }] } });
    // Below the floor.
    await seedCandidate({
      resume: { skills: [{ name: "typescript", proficiency: { scale: "mw7", level: 3 } }] },
    });
    // At the floor (respelled — the floor compares under the shared normalization).
    await seedCandidate({
      resume: {
        skills: [{ name: "ｔｙｐｅｓｃｒｉｐｔ", proficiency: { scale: "mw7", level: 4 } }],
      },
    });
    // Above the floor.
    await seedCandidate({
      resume: { skills: [{ name: "TypeScript", proficiency: { scale: "mw7", level: 6 } }] },
    });
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [job.id],
    );
    expect(snapshot.jobs[0]?.fit).toBe(2);
  });

  it("ignores preferred thresholds and matches required skills by name without a threshold", async () => {
    const job = await seedJob({
      skillRequirements: [
        { name: "Go", necessity: "required" },
        { name: "Kubernetes", necessity: "preferred", minProficiency: { scale: "mw7", level: 6 } },
      ],
    });
    // Meets the floorless required name; the preferred floor would exclude
    // this unrated-Kubernetes person if it leaked into the predicate.
    await seedCandidate({ resume: { skills: [{ name: "go" }, { name: "Kubernetes" }] } });
    await seedCandidate({ resume: { skills: [{ name: "Go" }] } });
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [job.id],
    );
    expect(snapshot.jobs[0]?.fit).toBe(2);
  });

  it("declared employment types permit missing preferences but exclude disjoint or raw empty lists, while undeclared postings skip this axis", async () => {
    // Lenient on ABSENCE only: an absent list counts ("not limiting"); a
    // declared non-intersecting list falls out, and a raw [] (unrepresentable
    // through every door — min(1) + the 0170 backfill) falls out with it,
    // the predicate's own verdict.
    await seedCandidate({ resume: {} });
    await seedCandidate({ resume: { desiredEmploymentTypes: [] } });
    await seedCandidate({ resume: { desiredEmploymentTypes: ["FULL_TIME", "CONTRACTOR"] } });
    await seedCandidate({ resume: { desiredEmploymentTypes: ["INTERN"] } });
    const declared = await seedJob({ employmentType: "FULL_TIME" });
    const undeclared = await seedJob({ title: "Absent axis" });
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [declared.id, undeclared.id],
    );
    expect(snapshot.jobs[0]?.fit).toBe(2);
    // No employmentType = no condition on the axis: every candidate counts.
    expect(snapshot.jobs[1]?.fit).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// The multi-job union counts each matching person once.
// ---------------------------------------------------------------------------

describe("marketSnapshotForJobs union", () => {
  it("counts a person matching both postings ONCE: max(single) ≦ union ≦ Σ(single)", async () => {
    const sre = await seedJob({
      title: "SRE",
      occupations: [{ id: ID_SRE, name: "SRE" }],
    });
    const be = await seedJob({
      title: "Backend",
      occupations: [{ id: ID_BE, name: "Backend" }],
    });
    await seedCandidate({
      name: "SRE only",
      resume: { desiredOccupations: [{ id: ID_SRE, name: "SRE" }] },
    });
    await seedCandidate({
      name: "Both",
      resume: {
        desiredOccupations: [
          { id: ID_SRE, name: "SRE" },
          { id: ID_BE, name: "Backend" },
        ],
      },
    });
    await seedCandidate({
      name: "BE only",
      resume: { desiredOccupations: [{ id: ID_BE, name: "Backend" }] },
    });
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [sre.id, be.id],
    );
    const [sreRow, beRow] = snapshot.jobs;
    expect(sreRow?.fit).toBe(2);
    expect(beRow?.fit).toBe(2);
    expect(snapshot.union?.fit).toBe(3); // 2 + 2 − 1 overlap: one person = one count.
    expect(snapshot.union?.fit).toBeLessThanOrEqual((sreRow?.fit ?? 0) + (beRow?.fit ?? 0));
    expect(snapshot.union?.fit).toBeGreaterThanOrEqual(Math.max(sreRow?.fit ?? 0, beRow?.fit ?? 0));
  });

  it("union = |{p : p matches ANY posting}| over randomized profiles (property, fixed seed)", async () => {
    const postingA: Partial<JobPosting> = {
      title: "A",
      occupations: [{ id: ID_SRE, name: "SRE" }],
      baseSalary: { currency: "JPY", min: 6000000, max: 8000000, unit: "YEAR" },
    };
    const postingB: Partial<JobPosting> = {
      title: "B",
      occupations: [
        { id: ID_SRE, name: "SRE" },
        { id: ID_BE, name: "Backend" },
      ],
      jobLocation: "JP-13",
    };
    const profileArb = fc.record({
      ids: fc.subarray([ID_SRE, ID_BE, ID_PM]),
      location: fc.constantFrom<string | undefined>(undefined, "JP-13", "JP", "US"),
      salaryMin: fc.constantFrom<number | undefined>(undefined, 5000000, 7000000, 9000000),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(profileArb, { maxLength: 8 }), async (profiles) => {
        await t.db.delete(persons);
        await t.db.delete(jobs).where(eq(jobs.organizationId, organizationId));
        const jobA = await seedJob(postingA);
        const jobB = await seedJob(postingB);
        for (const [i, profile] of profiles.entries()) {
          await seedCandidate({
            name: `p${i}`,
            resume: {
              ...(profile.ids.length > 0 && {
                desiredOccupations: profile.ids.map((id) => ({ id, name: "Role" })),
              }),
              ...(profile.location !== undefined && { desiredLocations: [profile.location] }),
              ...(profile.salaryMin !== undefined && {
                desiredSalaries: [{ currency: "JPY", min: profile.salaryMin, unit: "YEAR" }],
              }),
            },
          });
        }
        const [recordA, recordB] = await Promise.all([
          matchingIds({
            schemaVersion: "2.0.0",
            description: "x",
            hiringOrganization: { name: "x" },
            ...postingA,
          } as JobPosting),
          matchingIds({
            schemaVersion: "2.0.0",
            description: "x",
            hiringOrganization: { name: "x" },
            ...postingB,
          } as JobPosting),
        ]);
        const snapshot = await marketSnapshotForJobs(
          t.db,
          context(),
          { side: "staff", personId: null },
          [jobA.id, jobB.id],
        );
        const oracle = new Set([...recordA, ...recordB]);
        expect(snapshot.union?.fit).toBe(oracle.size);
        expect(snapshot.jobs.find((row) => row.jobId === jobA.id)?.fit).toBe(recordA.size);
        expect(snapshot.jobs.find((row) => row.jobId === jobB.id)?.fit).toBe(recordB.size);
      }),
      { numRuns: 12 },
    );
  });
});

// ---------------------------------------------------------------------------
// The flow is an entry cohort tracked through today.
// ---------------------------------------------------------------------------

describe("flowForJobs", () => {
  const windowInput = (jobIds: string[]) => ({
    jobIds,
    window: "m1" as const,
    timeZone: "UTC",
    now: NOW,
  });

  it("tracks window entrants through today while excluding pre-window entrants", async () => {
    const job = await seedJob({});
    const early = await seedCandidate({ name: "Early" });
    const inWindow = await seedCandidate({ name: "Within window" });
    // Pair 1 entered BEFORE m1 (interested 5/1). Its in-window reply must not create a cohort pair; an ordinary
    // in-window event count would incorrectly include the 6/20 reply.
    await seedConversation(early.subjectToken, job.id, at("2026-05-01T00:00:00Z"));
    await seedReply(early, job.id, at("2026-06-20T09:00:00Z"));
    // Pair 2 entered IN m1 and reached interviewing by today.
    await seedConversation(inWindow.subjectToken, job.id, at("2026-06-20T00:00:00Z"));
    await seedReply(inWindow, job.id, at("2026-06-25T00:00:00Z"));
    const candidacy = await seedCandidacy(inWindow, job.id, at("2026-06-28T00:00:00Z"));
    await seedTransition({
      candidacyId: candidacy.id,
      subjectToken: inWindow.subjectToken,
      jobId: job.id,
      fromState: "screening_passed",
      toState: "interviewing",
      occurredAt: at("2026-07-10T00:00:00Z"),
    });

    const flow = await flowForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(flow.windowStart).toEqual(M1_START);
    expect(flow.total.cohortSize).toBe(1);
    const counts = Object.fromEntries(flow.total.stages.map((stage) => [stage.stage, stage.count]));
    expect(counts).toEqual({
      considered: null, // No match is recorded, so the stage is not measurable.
      interested: 1,
      replied: 1,
      applied: 1,
      interviewing: 1,
      offered: 0,
    });
  });

  it("the replied stage counts a candidate-seat message but not an EMPLOYER-seat one", async () => {
    const job = await seedJob({});
    // Pair 1 — the positive control: an ordinary candidate-seat reply IS counted.
    const replier = await seedCandidate({ name: "Responding Candidate" });
    await seedConversation(replier.subjectToken, job.id, at("2026-06-20T00:00:00Z"));
    await seedReply(replier, job.id, at("2026-06-25T00:00:00Z"));
    // Pair 2 — same job and window, but this person answers seated as `employer`.
    const bothSides = await seedCandidate({ name: "Dual Role Person" });
    await seedConversation(bothSides.subjectToken, job.id, at("2026-06-20T00:00:00Z"));
    const employerThread = await seedEmployerSideSpeaker(
      bothSides,
      job.id,
      at("2026-06-25T00:00:00Z"),
    );

    const flow = await flowForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    // Identity across every stage: a no-op seed reads cohortSize 0 with
    // interested 0, not merely a lower `replied`.
    expect(flow.total.cohortSize).toBe(2);
    const counts = Object.fromEntries(flow.total.stages.map((stage) => [stage.stage, stage.count]));
    expect(counts).toEqual({
      considered: null, // No match is recorded, so the stage is not measurable.
      interested: 2,
      replied: 1,
      applied: 0,
      interviewing: 0,
      offered: 0,
    });

    // The employer-seat rows exist — were only THIS arm a no-op, `replied: 1`
    // would hold for the wrong reason.
    const seats = await t.db
      .select({ role: threadParticipants.role })
      .from(threadParticipants)
      .where(eq(threadParticipants.threadId, employerThread.id));
    expect(seats).toEqual([{ role: "employer" }]);
    const spoken = await t.db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.threadId, employerThread.id));
    expect(spoken).toHaveLength(1);
  });

  it("stops the stage vocabulary at offered despite accepted or converted transitions", async () => {
    const job = await seedJob({});
    const candidate = await seedCandidate();
    const candidacy = await seedCandidacy(candidate, job.id, at("2026-06-20T00:00:00Z"));
    for (const [fromState, toState, when] of [
      ["applied", "offered", "2026-07-01T00:00:00Z"],
      ["offered", "accepted", "2026-07-05T00:00:00Z"],
      ["accepted", "converted", "2026-07-10T00:00:00Z"],
    ] as const) {
      await seedTransition({
        candidacyId: candidacy.id,
        subjectToken: candidate.subjectToken,
        jobId: job.id,
        fromState,
        toState,
        occurredAt: at(when),
      });
    }
    const flow = await flowForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    const stageNames = flow.total.stages.map((stage) => stage.stage);
    expect(stageNames).toEqual([...EMPLOYER_REPORT_FUNNEL_STAGES]);
    expect(stageNames).not.toContain("accepted");
    expect(stageNames).not.toContain("converted");
    expect(flow.total.stages.at(-1)?.stage).toBe("offered");
    expect(flow.total.stages.at(-1)?.count).toBe(1);
  });

  it("the read model returns null rateFromPrevious when direct applications push a stage above its predecessor", async () => {
    const job = await seedJob({});
    const direct = await seedCandidate({ name: "Direct" });
    await seedCandidacy(direct, job.id, at("2026-06-20T00:00:00Z"));
    const flow = await flowForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    const applied = flow.total.stages.find((stage) => stage.stage === "applied");
    // applied(1) exceeds replied(0): a rate would be a lie — the mock's dash.
    expect(applied?.count).toBe(1);
    expect(applied?.rateFromPrevious).toBeNull();
  });

  it("total is the per-job sum — pairs are (person, job)-keyed so the sum IS the union", async () => {
    const jobA = await seedJob({ title: "A" });
    const jobB = await seedJob({ title: "B" });
    const candidate = await seedCandidate();
    // The SAME person interested for both jobs = two pairs, honestly two.
    await seedConversation(candidate.subjectToken, jobA.id, at("2026-06-20T00:00:00Z"));
    await seedConversation(candidate.subjectToken, jobB.id, at("2026-06-21T00:00:00Z"));
    const flow = await flowForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([jobA.id, jobB.id]),
    );
    expect(flow.jobs.map((job) => job.cohortSize)).toEqual([1, 1]);
    expect(flow.total.cohortSize).toBe(2);
    const interested = flow.total.stages.find((stage) => stage.stage === "interested");
    expect(interested?.count).toBe(2);
  });

  it("excludes negative and weak interest verbs from the interested stage (ADR-0084)", async () => {
    const job = await seedJob({});
    const candidate = await seedCandidate();
    await seedConversation(
      candidate.subjectToken,
      job.id,
      at("2026-06-20T00:00:00Z"),
      "not_interested",
    );
    const flow = await flowForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(flow.total.cohortSize).toBe(0);
  });
});

describe("a reply counts to the job the chat was on when it was written", () => {
  const staffViewer = { side: "staff", personId: null } as const;
  const windowInput = (jobIds: string[]) => ({
    jobIds,
    window: "m1" as const,
    timeZone: "UTC",
    now: NOW,
  });

  /** A chat WITH its topic history, as the chat writer leaves it: one row for the first topic. */
  async function seedChat(candidate: Person, jobId: string, openedAt: Date): Promise<string> {
    const thread = first(
      await t.db
        .insert(threads)
        .values({ organizationId, subjectKind: "job", subjectRef: jobId, createdAt: openedAt })
        .returning(),
    );
    await t.db
      .insert(threadTopics)
      .values({ organizationId, threadId: thread.id, kind: "job", ref: jobId, openedAt });
    await t.db
      .insert(threadParticipants)
      .values({ organizationId, threadId: thread.id, personId: candidate.id, role: "candidate" });
    return thread.id;
  }

  async function turnTo(
    threadId: string,
    topic: { kind: "job" | "agreement"; ref: string },
    openedAt: Date,
  ): Promise<void> {
    await t.db.insert(threadTopics).values({ organizationId, threadId, ...topic, openedAt });
    await t.db
      .update(threads)
      .set({ subjectKind: topic.kind, subjectRef: topic.ref })
      .where(eq(threads.id, threadId));
  }

  async function say(threadId: string, candidate: Person, createdAt: Date): Promise<void> {
    await t.db.insert(messages).values({
      organizationId,
      threadId,
      senderPersonId: candidate.id,
      body: "I would like to learn more",
      createdAt,
    });
  }

  /** What the report says about replies on one job: the count, the rows, and the highlight's reply instant. */
  async function repliesOn(jobId: string) {
    const flow = await flowForJobs(t.db, context(), staffViewer, windowInput([jobId]));
    const events = await eventsForJobs(t.db, context(), staffViewer, windowInput([jobId]));
    const highlight = await highlightForJobs(t.db, context(), staffViewer, windowInput([jobId]));
    return {
      count: flow.total.stages.find((stage) => stage.stage === "replied")?.count,
      rows: events.items
        .filter((item) => item.kind === "replied")
        .map((item) => item.occurredAt.toISOString()),
      highlighted:
        highlight?.entries.find((entry) => entry.stage === "replied")?.occurredAt.toISOString() ??
        null,
    };
  }

  it("a chat turning to another job leaves the first job's replies as they were, and the second counts from the turn", async () => {
    const firstJob = await seedJob({ title: "First topic" });
    const secondJob = await seedJob({ title: "Second topic" });
    const mover = await seedCandidate({ name: "Moving Applicant" });
    const stayer = await seedCandidate({ name: "Staying Applicant" });
    await seedConversation(mover.subjectToken, firstJob.id, at("2026-06-20T00:00:00Z"));
    await seedConversation(stayer.subjectToken, firstJob.id, at("2026-06-20T00:00:00Z"));
    await seedReply(stayer, firstJob.id, at("2026-06-21T00:00:00Z"));
    const chat = await seedChat(mover, firstJob.id, at("2026-06-20T00:00:00Z"));
    await say(chat, mover, at("2026-06-22T00:00:00Z"));

    const before = await repliesOn(firstJob.id);
    expect(before.count).toBe(2);
    expect(before.rows).toEqual(["2026-06-22T00:00:00.000Z", "2026-06-21T00:00:00.000Z"]);

    await seedConversation(mover.subjectToken, secondJob.id, at("2026-06-25T00:00:00Z"));
    await turnTo(chat, { kind: "job", ref: secondJob.id }, at("2026-06-25T00:00:00Z"));
    expect(await repliesOn(firstJob.id)).toEqual(before);
    expect(await repliesOn(secondJob.id)).toEqual({ count: 0, rows: [], highlighted: null });

    await say(chat, mover, at("2026-06-26T00:00:00Z"));
    await say(chat, mover, at("2026-06-27T00:00:00Z"));
    expect(await repliesOn(firstJob.id)).toEqual(before);
    expect(await repliesOn(secondJob.id)).toEqual({
      count: 1,
      rows: ["2026-06-26T00:00:00.000Z"],
      highlighted: "2026-06-26T00:00:00.000Z",
    });
  });

  it("a chat that goes to another job and comes back counts each stretch to its own job; agreed terms count to none", async () => {
    const firstJob = await seedJob({ title: "First topic" });
    const secondJob = await seedJob({ title: "Second topic" });
    const mover = await seedCandidate({ name: "Returning Mover" });
    await seedConversation(mover.subjectToken, firstJob.id, at("2026-06-20T00:00:00Z"));
    await seedConversation(mover.subjectToken, secondJob.id, at("2026-06-20T00:00:00Z"));
    // Nothing is said on the first job until the chat has been to the second and back.
    const chat = await seedChat(mover, firstJob.id, at("2026-06-20T00:00:00Z"));
    await turnTo(chat, { kind: "job", ref: secondJob.id }, at("2026-06-22T00:00:00Z"));
    await say(chat, mover, at("2026-06-23T00:00:00Z"));
    await turnTo(chat, { kind: "job", ref: firstJob.id }, at("2026-06-24T00:00:00Z"));
    expect((await repliesOn(firstJob.id)).rows).toEqual([]);
    expect((await repliesOn(secondJob.id)).rows).toEqual(["2026-06-23T00:00:00.000Z"]);

    await say(chat, mover, at("2026-06-25T00:00:00Z"));
    expect((await repliesOn(firstJob.id)).rows).toEqual(["2026-06-25T00:00:00.000Z"]);
    expect((await repliesOn(secondJob.id)).rows).toEqual(["2026-06-23T00:00:00.000Z"]);

    // Agreed terms: what was said on a job stays there, and what follows is no job's reply.
    const thirdJob = await seedJob({ title: "Then agreed terms" });
    const settler = await seedCandidate({ name: "Agreement Applicant" });
    await seedConversation(settler.subjectToken, thirdJob.id, at("2026-06-20T00:00:00Z"));
    const settled = await seedChat(settler, thirdJob.id, at("2026-06-20T00:00:00Z"));
    await say(settled, settler, at("2026-06-21T00:00:00Z"));
    await turnTo(settled, { kind: "agreement", ref: randomUUID() }, at("2026-06-22T00:00:00Z"));
    await say(settled, settler, at("2026-06-23T00:00:00Z"));
    expect((await repliesOn(thirdJob.id)).rows).toEqual(["2026-06-21T00:00:00.000Z"]);

    const quietJob = await seedJob({ title: "Only after the terms" });
    const quiet = await seedCandidate({ name: "Post Agreement Speaker" });
    await seedConversation(quiet.subjectToken, quietJob.id, at("2026-06-20T00:00:00Z"));
    const quietChat = await seedChat(quiet, quietJob.id, at("2026-06-20T00:00:00Z"));
    await turnTo(quietChat, { kind: "agreement", ref: randomUUID() }, at("2026-06-22T00:00:00Z"));
    await say(quietChat, quiet, at("2026-06-23T00:00:00Z"));
    expect(await repliesOn(quietJob.id)).toEqual({ count: 0, rows: [], highlighted: null });
  });

  it("a reply stamped before the first topic row counts to the first topic", async () => {
    const job = await seedJob({ title: "Opened late" });
    const candidate = await seedCandidate({ name: "First Speaker" });
    await seedConversation(candidate.subjectToken, job.id, at("2026-06-20T00:00:00Z"));
    const chat = await seedChat(candidate, job.id, at("2026-06-24T00:00:00Z"));
    await say(chat, candidate, at("2026-06-21T00:00:00Z"));
    expect((await repliesOn(job.id)).rows).toEqual(["2026-06-21T00:00:00.000Z"]);
  });
});

describe("mutual interest reaches the applied stage", () => {
  const windowInput = (jobIds: string[]) => ({
    jobIds,
    window: "m1" as const,
    timeZone: "UTC",
    now: NOW,
  });

  it("counts a mutual pair in the applied stage and cohort even without applications", async () => {
    const job = await seedJob({});
    const candidate = await seedCandidate({ name: "Mutual Person" });
    await seedMutual(candidate.subjectToken, job.id, at("2026-06-20T00:00:00Z"));

    const flow = await flowForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(flow.total.cohortSize).toBe(1);
    const counts = Object.fromEntries(flow.total.stages.map((stage) => [stage.stage, stage.count]));
    expect(counts).toEqual({
      considered: null,
      interested: 0,
      replied: 0,
      applied: 1,
      interviewing: 0,
      offered: 0,
    });
  });

  it("keeps the rate chain consistent with a null rate when mutual applications exceed replies", async () => {
    const job = await seedJob({});
    const candidate = await seedCandidate({ name: "Mutual Outreach Person" });
    await seedConversation(candidate.subjectToken, job.id, at("2026-06-18T00:00:00Z"));
    await seedMutual(candidate.subjectToken, job.id, at("2026-06-22T00:00:00Z"));

    const flow = await flowForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    const byStage = new Map(flow.total.stages.map((stage) => [stage.stage, stage]));
    expect(byStage.get("interested")?.count).toBe(1);
    expect(byStage.get("replied")?.count).toBe(0);
    expect(byStage.get("applied")?.count).toBe(1);
    // applied(1) exceeds replied(0): the direct-apply dash handles mutual too.
    expect(byStage.get("applied")?.rateFromPrevious).toBeNull();
    // The upstream chain stays computed as before (replied 0/1 interested = 0%).
    expect(byStage.get("replied")?.rateFromPrevious).toBe(0);
  });

  it("excludes earlier mutual pairs from the entry-window cohort", async () => {
    const job = await seedJob({});
    const candidate = await seedCandidate({ name: "Early Mutual Person" });
    await seedMutual(candidate.subjectToken, job.id, at("2026-05-01T00:00:00Z"));

    const flow = await flowForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(flow.total.cohortSize).toBe(0);
    const applied = flow.total.stages.find((stage) => stage.stage === "applied");
    expect(applied?.count).toBe(0);
  });

  it("counts a mutual pair and application once using earlier mutuality as first reach", async () => {
    const job = await seedJob({});
    const candidate = await seedCandidate({ name: "Both Person" });
    await seedMutual(candidate.subjectToken, job.id, at("2026-06-20T00:00:00Z"));
    await seedCandidacy(candidate, job.id, at("2026-06-28T00:00:00Z"));

    const flow = await flowForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(flow.total.cohortSize).toBe(1);
    const applied = flow.total.stages.find((stage) => stage.stage === "applied");
    expect(applied?.count).toBe(1);
    // The shared fold's min is observable through the highlight excerpt:
    // the applied first reach is the mutual instant, not the later apply.
    const highlight = await highlightForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(highlight?.entries).toEqual([
      { stage: "applied", occurredAt: at("2026-06-20T00:00:00Z") },
    ]);
  });

  it("returns an applied-stage highlight when mutual interest is the cohort's only pair", async () => {
    const job = await seedJob({});
    const candidate = await seedCandidate({ name: "Mei Muguruma" });
    await seedMutual(candidate.subjectToken, job.id, at("2026-06-21T00:00:00Z"));

    const highlight = await highlightForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(highlight?.jobId).toBe(job.id);
    // A mutual pair holds no grant -> the highlight names the handle (ADR-0200).
    expect(highlight?.candidateName).toBe(anonymousHandleOf(candidate.id));
    expect(highlight?.entries.map((entry) => entry.stage)).toEqual(["applied"]);
  });

  it("a selection that ended before an interview was proposed tells its end and no application, and counts once in the funnel", async () => {
    const job = await seedJob({});
    const candidate = await seedCandidate({ name: "Ended Early" });
    await reachMutualForTest(t.db, {
      personId: candidate.id,
      jobId: job.id,
      occurredAt: at("2026-06-20T00:00:00Z"),
    });
    await endSelection(
      t.db,
      { side: "staff", organizationId },
      {
        seat: { kind: "job", jobId: job.id, personId: candidate.id },
        occurredAt: at("2026-06-28T00:00:00Z"),
      },
    );
    const ran = await seedCandidate({ name: "Ran And Declined" });
    const record = await seedCandidacy(ran, job.id, at("2026-06-21T00:00:00Z"));
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: record.id,
      to: "declined",
      occurredAt: at("2026-06-29T00:00:00Z"),
    });

    const viewer = { side: "staff" as const, personId: null };
    const events = await eventsForJobs(t.db, context(), viewer, windowInput([job.id]));
    const of = (person: Person) =>
      events.items
        .filter((item) => item.candidateName === nameOf(person))
        .map((item) => [item.kind, item.toState]);
    const nameOf = (person: Person) =>
      events.items.some((item) => item.candidateName === person.name)
        ? person.name
        : anonymousHandleOf(person.id);
    expect(of(candidate)).toEqual([
      ["transition", "declined"],
      ["interested", null],
    ]);
    expect(of(ran)).toEqual([
      ["transition", "declined"],
      ["applied", null],
    ]);
    const flow = await flowForJobs(t.db, context(), viewer, windowInput([job.id]));
    expect(flow.total.stages.find((stage) => stage.stage === "applied")?.count).toBe(2);
  });

  it("creates no applied event from mutuality alone", async () => {
    const job = await seedJob({});
    const candidate = await seedCandidate({ name: "Mutual Person" });
    await seedMutual(candidate.subjectToken, job.id, at("2026-06-20T00:00:00Z"));

    const events = await eventsForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(events.items.every((item) => item.kind !== "applied")).toBe(true);
    expect(events.items).toEqual([]); // the mutual row surfaces as NO event at all.
  });
});

// ---------------------------------------------------------------------------
// Events form one timeline and resolve names at read time.
// ---------------------------------------------------------------------------

describe("a confirmed interview reaches the interviewing stage", () => {
  const viewer = { side: "staff", personId: null } as const;
  const windowInput = (jobIds: string[], now: Date = NOW) => ({
    jobIds,
    window: "m1" as const,
    timeZone: "UTC",
    now,
  });
  const interviewingOf = async (jobId: string, now?: Date) => {
    const flow = await flowForJobs(t.db, context(), viewer, windowInput([jobId], now));
    return flow.jobs[0]?.stages.find((stage) => stage.stage === "interviewing");
  };
  /** The highlighted pair's interviewing date — the one place a read dates a stage. */
  const interviewingDate = async (jobId: string, now?: Date) => {
    const highlight = await highlightForJobs(t.db, context(), viewer, windowInput([jobId], now));
    return highlight?.entries.find((entry) => entry.stage === "interviewing")?.occurredAt;
  };

  it("counts confirmations made without a stage change; a cancellation and a second confirmation move nothing", async () => {
    const job = await seedJob({});
    const applied = [];
    for (const name of ["Confirmed", "Rebooked", "Cancelled", "Waiting"]) {
      const candidate = await seedCandidate({ name });
      applied.push(await seedCandidacy(candidate, job.id, new Date(Date.now() - 60_000)));
    }
    const confirm = async (candidacyId: string, daysAhead: number) => {
      const slot = await proposeInterviewSlot(t.db, context(), {
        candidacyId,
        startsAt: new Date(Date.now() + daysAhead * 24 * 3600 * 1000),
      });
      return await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    };
    const firstConfirms = [];
    for (const candidacy of applied.slice(0, 3)) {
      firstConfirms.push(await confirm(candidacy.id, 1));
    }
    const [, rebooked, cancelled] = firstConfirms;
    if (rebooked === undefined || cancelled === undefined) throw new Error("missing slots");
    await cancelInterviewSlot(t.db, context(), { slotId: rebooked.id });
    await cancelInterviewSlot(t.db, context(), { slotId: cancelled.id });
    await confirm(rebooked.candidacyId, 2);

    const now = new Date();
    expect(await interviewingOf(job.id, now)).toMatchObject({ count: 3, rateFromPrevious: 75 });
    const events = await eventsForJobs(t.db, context(), viewer, windowInput([job.id], now));
    expect(
      events.items
        .filter((item) => item.kind === "interview_confirmed")
        .map((item) => item.occurredAt)
        .reverse(),
    ).toEqual(firstConfirms.map((slot) => slot.confirmedAt));
    // Confirming is no stage change: the employer's own mark stays unset.
    const states = await t.db.select({ state: candidacies.state }).from(candidacies);
    expect(new Set(states.map((row) => row.state))).toEqual(new Set(["applied"]));
  });

  it.each([
    { first: "confirmation", confirmedAt: "2026-07-01T00:00:00Z", movedAt: "2026-07-05T00:00:00Z" },
    { first: "stage change", confirmedAt: "2026-07-05T00:00:00Z", movedAt: "2026-07-01T00:00:00Z" },
  ])(
    "a confirmation and a stage change count once, dated by the earlier ($first)",
    async ({ confirmedAt, movedAt }) => {
      const job = await seedJob({});
      const candidate = await seedCandidate();
      const candidacy = await seedCandidacy(candidate, job.id, at("2026-06-20T00:00:00Z"));
      await seedConfirmation({
        candidacyId: candidacy.id,
        jobId: job.id,
        occurredAt: at(confirmedAt),
      });
      await seedTransition({
        candidacyId: candidacy.id,
        subjectToken: candidate.subjectToken,
        jobId: job.id,
        fromState: "applied",
        toState: "interviewing",
        occurredAt: at(movedAt),
      });
      expect((await interviewingOf(job.id))?.count).toBe(1);
      expect(await interviewingDate(job.id)).toEqual(at("2026-07-01T00:00:00Z"));
    },
  );

  it("two selections of one person for one job count once and keep one event each", async () => {
    const job = await seedJob({});
    const candidate = await seedCandidate();
    const earlier = await seedCandidacy(candidate, job.id, at("2026-06-20T00:00:00Z"));
    // A second record opens only after the first one ended.
    await t.db.update(candidacies).set({ state: "declined" }).where(eq(candidacies.id, earlier.id));
    const later = await seedCandidacy(candidate, job.id, at("2026-07-01T00:00:00Z"));
    await seedConfirmation({
      candidacyId: earlier.id,
      jobId: job.id,
      occurredAt: at("2026-06-22T00:00:00Z"),
    });
    await seedConfirmation({
      candidacyId: later.id,
      jobId: job.id,
      occurredAt: at("2026-07-03T00:00:00Z"),
    });
    expect((await interviewingOf(job.id))?.count).toBe(1);
    const events = await eventsForJobs(t.db, context(), viewer, windowInput([job.id]));
    expect(events.items.filter((item) => item.kind === "interview_confirmed")).toHaveLength(2);
  });

  it("ignores a confirmation on agreed terms and one captured by another organization", async () => {
    const job = await seedJob({});
    const candidate = await seedCandidate();
    const onTerms = await seedCandidacy(candidate, job.id, at("2026-06-20T00:00:00Z"));
    await t.db.insert(interviewConfirmations).values({
      organizationId,
      provenance: "provided",
      occurredAt: at("2026-07-01T00:00:00Z"),
      agreementId: randomUUID(),
      candidacyRef: onTerms.id,
    });
    const other = await seedCandidate();
    const foreign = await seedCandidacy(other, job.id, at("2026-06-20T00:00:00Z"));
    await seedConfirmation({
      candidacyId: foreign.id,
      jobId: job.id,
      occurredAt: at("2026-07-01T00:00:00Z"),
      organization: otherOrganizationId,
    });
    expect((await interviewingOf(job.id))?.count).toBe(0);
    const events = await eventsForJobs(t.db, context(), viewer, windowInput([job.id]));
    expect(events.items.map((item) => item.kind)).toEqual(["applied", "applied"]);
  });

  it("an erased person stays counted through any stage change and leaves the stage without one", async () => {
    const job = await seedJob({});
    const moved = await seedCandidate({ name: "Moved" });
    const unmoved = await seedCandidate({ name: "Unmoved" });
    for (const candidate of [moved, unmoved]) {
      const candidacy = await seedCandidacy(candidate, job.id, at("2026-06-20T00:00:00Z"));
      await seedConfirmation({
        candidacyId: candidacy.id,
        jobId: job.id,
        occurredAt: at("2026-07-01T00:00:00Z"),
      });
      if (candidate === moved) {
        await seedTransition({
          candidacyId: candidacy.id,
          subjectToken: candidate.subjectToken,
          jobId: job.id,
          fromState: "applied",
          toState: "screening_passed",
          occurredAt: at("2026-06-25T00:00:00Z"),
        });
      }
    }
    expect((await interviewingOf(job.id))?.count).toBe(2);
    await deletePerson(t.db, moved.id);
    await deletePerson(t.db, unmoved.id);
    expect((await interviewingOf(job.id))?.count).toBe(1);
    const events = await eventsForJobs(t.db, context(), viewer, windowInput([job.id]));
    expect(events.items.filter((item) => item.kind === "interview_confirmed")).toEqual([
      expect.objectContaining({ candidateName: null, occurredAt: at("2026-07-01T00:00:00Z") }),
    ]);
  });
});

describe("eventsForJobs", () => {
  const windowInput = (jobIds: string[]) => ({
    jobIds,
    window: "m3" as const,
    timeZone: "UTC",
    now: NOW,
  });

  it("merges all event sources newest-first and resolves their names", async () => {
    const job = await seedJob({}, { publishedAt: at("2026-05-18T00:00:00Z") });
    const actor = await seedCandidate({ name: "Makoto Yuki" });
    const candidate = await seedCandidate({ name: "Mei Muguruma" });
    await seedConversation(candidate.subjectToken, job.id, at("2026-06-18T00:00:00Z"));
    await seedReply(candidate, job.id, at("2026-06-20T00:00:00Z"));
    const candidacy = await seedCandidacy(candidate, job.id, at("2026-06-28T00:00:00Z"));
    await seedTransition({
      candidacyId: candidacy.id,
      subjectToken: candidate.subjectToken,
      jobId: job.id,
      fromState: "applied",
      toState: "screening_passed",
      occurredAt: at("2026-07-06T00:00:00Z"),
      actorToken: actor.subjectToken,
    });
    await seedTransition({
      candidacyId: candidacy.id,
      subjectToken: candidate.subjectToken,
      jobId: job.id,
      fromState: "screening_passed",
      toState: "withdrawn",
      occurredAt: at("2026-07-08T00:00:00Z"),
    });
    await seedConfirmation({
      candidacyId: candidacy.id,
      jobId: job.id,
      occurredAt: at("2026-07-07T00:00:00Z"),
    });
    // A confirmation before the window is no event of this period.
    const early = await seedCandidacy(await seedCandidate(), job.id, at("2026-01-10T00:00:00Z"));
    await seedConfirmation({
      candidacyId: early.id,
      jobId: job.id,
      occurredAt: at("2026-01-20T00:00:00Z"),
    });

    const events = await eventsForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(events.items.map((item) => item.kind)).toEqual([
      "transition", // withdrawn 7/8
      "interview_confirmed", // 7/7
      "transition", // screening_passed 7/6
      "applied", // 6/28
      "replied", // 6/20
      "interested", // 6/18
      "published", // 5/18 00:00
    ]);
    const decided = events.items.find((item) => item.toState === "screening_passed");
    // Staff decider names are intra-entity; the candidate (seeded raw, no
    // application grant) renders the fold's handle on EVERY timeline row
    // (ADR-0200).
    expect(decided?.deciderName).toBe("Makoto Yuki");
    expect(decided?.candidateName).toBe(anonymousHandleOf(candidate.id));
    expect(decided?.bad).toBe(false);
    for (const item of events.items) {
      expect(item.candidateName).not.toBe("Mei Muguruma");
    }
    const withdrawn = events.items.find((item) => item.toState === "withdrawn");
    expect(withdrawn?.bad).toBe(true);
    expect(events.items.find((item) => item.kind === "interview_confirmed")).toEqual({
      kind: "interview_confirmed",
      occurredAt: at("2026-07-07T00:00:00Z"),
      jobId: job.id,
      candidateName: anonymousHandleOf(candidate.id),
      deciderName: null,
      toState: null,
      bad: false,
    });
    expect(events.totalCount).toBe(7);
  });

  it("resolves erased actors and candidates to an honest nameless row", async () => {
    const job = await seedJob({});
    const erasedToken = randomUUID(); // no persons row = erased.
    const candidacyId = randomUUID();
    await seedTransition({
      candidacyId,
      subjectToken: erasedToken,
      jobId: job.id,
      fromState: "applied",
      toState: "offered",
      occurredAt: at("2026-07-01T00:00:00Z"),
      actorToken: randomUUID(),
    });
    const events = await eventsForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    // The transition row survives erasure (capture) and its applied union
    // sibling too — both render nameless.
    for (const item of events.items) {
      expect(item.candidateName).toBeNull();
      expect(item.deciderName).toBeNull();
    }
    expect(events.items.some((item) => item.toState === "offered")).toBe(true);
  });

  it("excludes accepted and converted transitions as well as derived non-events", async () => {
    const job = await seedJob({}, { publishedAt: at("2026-01-01T00:00:00Z") });
    const candidate = await seedCandidate();
    const candidacy = await seedCandidacy(candidate, job.id, at("2026-06-28T00:00:00Z"));
    for (const [fromState, toState] of [
      ["offered", "accepted"],
      ["accepted", "converted"],
    ] as const) {
      await seedTransition({
        candidacyId: candidacy.id,
        subjectToken: candidate.subjectToken,
        jobId: job.id,
        fromState,
        toState,
        occurredAt: at("2026-07-10T00:00:00Z"),
      });
    }
    const events = await eventsForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(events.items.every((item) => item.toState !== "accepted")).toBe(true);
    expect(events.items.every((item) => item.toState !== "converted")).toBe(true);
  });

  it("caps events at REPORT_EVENTS_MAX while retaining the full count for overflow", async () => {
    const job = await seedJob({}, { publishedAt: at("2026-01-01T00:00:00Z") });
    for (let i = 0; i < REPORT_EVENTS_MAX + 5; i += 1) {
      await seedConversation(
        randomUUID(),
        job.id,
        at(`2026-06-${String(15 + (i % 10)).padStart(2, "0")}T00:00:00Z`),
      );
    }
    const events = await eventsForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(events.items).toHaveLength(REPORT_EVENTS_MAX);
    expect(events.totalCount).toBe(REPORT_EVENTS_MAX + 5);
  });
});

// The stage `considered` and its trend count the candidates matched with a job.

/** A candidate the match draw accepts: work history, work locations and an open intention. */
async function seedMatchable(name: string, employer = "Another Company Ltd."): Promise<Person> {
  const person = await seedCandidate({
    name,
    resume: {
      mobility: "actively_looking",
      desiredLocations: ["JP-13"],
      work: [{ name: employer, position: "Engineer", current: true }],
    },
  });
  await t.db
    .update(persons)
    .set({ onboardedAt: at("2026-05-01T00:00:00Z") })
    .where(eq(persons.id, person.id));
  return person;
}

/** The night's scan found that the job fits the person's saved conditions. */
async function seedFrameMatched(person: Person, jobId: string, occurredAt: Date) {
  await recordAgentActivityEventsIfNew(t.db, context(), [
    { personId: person.id, kind: "frame_matched", jobId, occurredAt, provenance: "inferred" },
  ]);
}

/** The person opens matchwire at `now`: the cards drawn for them, by job. */
async function drawAt(person: Person, now: Date): Promise<string[]> {
  const { cards } = await readOrDrawMatchRound(t.db, { personId: person.id, now });
  return cards.map((card) => card.jobId);
}

describe("candidates matched with a job", () => {
  const staff = { side: "staff", personId: null } as const;
  const read = async (
    jobIds: string[],
    now: Date = NOW,
    viewer: Parameters<typeof flowForJobs>[2] = staff,
  ) => {
    const input = { jobIds, window: "m1" as const, timeZone: "UTC", now };
    const flow = await flowForJobs(t.db, context(), viewer, input);
    const considered = (stages: (typeof flow)["total"]["stages"]) =>
      first(stages.filter((stage) => stage.stage === "considered"));
    return {
      total: considered(flow.total.stages),
      jobs: flow.jobs.map((job) => considered(job.stages).count),
      trend: await trendForJobs(t.db, context(), viewer, input),
    };
  };
  const NOT_MEASURABLE = {
    stage: "considered",
    measurable: false,
    count: null,
    rateFromPrevious: null,
  };
  const measured = (count: number) => ({ ...NOT_MEASURABLE, measurable: true, count });
  const points = (counts: Record<string, number>) =>
    Object.entries(counts).map(([day, count]) => ({ start: at(`${day}T00:00:00Z`), count }));

  it("counts a person once per job at the first match, through a second draw and an erasure, and never a person who works at the company", async () => {
    const job = await seedJob({ title: "SRE" });
    const second = await seedJob({ title: "Backend" });
    const returning = await seedMatchable("Returning Candidate");
    const recent = await seedMatchable("Recent Candidate");
    const employee = await seedMatchable("Own Employee", "Acme Ltd.");
    for (const person of [returning, recent, employee]) {
      await seedFrameMatched(person, job.id, at("2026-06-20T16:00:00Z"));
    }
    expect(await drawAt(returning, at("2026-06-24T10:00:00Z"))).toEqual([job.id]);
    // The first card lapsed unanswered, and the same job is drawn again.
    expect(await drawAt(returning, at("2026-07-03T10:00:00Z"))).toEqual([job.id]);
    await seedFrameMatched(returning, second.id, at("2026-06-19T16:00:00Z"));
    expect(await drawAt(returning, at("2026-07-13T10:00:00Z"))).toEqual([second.id]);
    expect(await drawAt(recent, at("2026-07-13T09:00:00Z"))).toEqual([job.id]);
    expect(await drawAt(employee, at("2026-07-13T09:00:00Z"))).toEqual([]);
    // The employee found the job in the search. That is an exposure, and no match.
    await t.db.insert(impressions).values({
      provenance: "provided",
      organizationId,
      viewerToken: employee.subjectToken,
      itemKind: "job",
      itemRef: job.id,
      surface: "web:job-search",
      rank: 1,
      setHash: "searched",
      rankerVersion: "test-ranker",
      occurredAt: at("2026-07-13T09:00:00Z"),
    });
    // The world tells the right source from the wrong ones: the ledger and the search hold the employee,
    // and the match records of the first job hold the second draw.
    expect(
      await t.db.select().from(agentActivityEvents).where(eq(agentActivityEvents.jobId, job.id)),
    ).toHaveLength(3);
    expect(
      await t.db
        .select()
        .from(impressions)
        .where(and(eq(impressions.surface, MATCH_ROUND_SURFACE), eq(impressions.itemRef, job.id))),
    ).toHaveLength(3);

    const one = {
      total: measured(2),
      jobs: [2],
      trend: {
        granularity: "week",
        measurable: true,
        points: points({ "2026-06-22": 1, "2026-06-29": 0, "2026-07-06": 0, "2026-07-13": 1 }),
      },
    };
    expect(await read([job.id])).toEqual(one);
    expect(await read([job.id, second.id])).toEqual({
      total: measured(3),
      jobs: [2, 1],
      trend: {
        ...one.trend,
        points: points({ "2026-06-22": 1, "2026-06-29": 0, "2026-07-06": 0, "2026-07-13": 2 }),
      },
    });

    await deletePerson(t.db, returning.id);
    expect(await read([job.id])).toEqual(one);
  });

  it("is not measurable before the first match, and is a real 0 in a later window without one", async () => {
    const job = await seedJob({ title: "SRE" });
    const unmatched = await seedJob({ title: "Backend" });
    const person = await seedMatchable("Matched Once");
    await seedFrameMatched(person, job.id, at("2026-06-20T16:00:00Z"));
    await drawAt(person, at("2026-06-24T10:00:00Z"));

    expect(await read([job.id], at("2026-06-24T09:00:00Z"))).toEqual({
      total: NOT_MEASURABLE,
      jobs: [null],
      trend: { granularity: "week", measurable: false, points: [] },
    });
    // The first match is older than the window, so the whole window is measured. The job without a match
    // stays unknown beside it.
    expect(await read([job.id, unmatched.id], at("2026-08-04T12:00:00Z"))).toEqual({
      total: measured(0),
      jobs: [0, null],
      trend: {
        granularity: "week",
        measurable: true,
        points: points({
          "2026-07-06": 0,
          "2026-07-13": 0,
          "2026-07-20": 0,
          "2026-07-27": 0,
          "2026-08-03": 0,
        }),
      },
    });
  });

  it("gives this week's matches as the last weekly point of the trend, and the first proposals and replies since Monday in the reader's zone", async () => {
    const job = await seedJob({ title: "SRE" });
    const unmatched = await seedJob({ title: "Backend" });
    const [lastWeek, thisWeek] = [
      await seedMatchable("Last Week"),
      await seedMatchable("This Week"),
    ];
    for (const person of [lastWeek, thisWeek]) {
      await seedFrameMatched(person, job.id, at("2026-07-01T16:00:00Z"));
    }
    await drawAt(lastWeek, at("2026-07-10T10:00:00Z"));
    // Sunday evening in UTC is Monday morning in Tokyo.
    await drawAt(thisWeek, at("2026-07-12T20:00:00Z"));
    // Proposed last week and again on Tuesday, first reply on Tuesday.
    await seedConversation(lastWeek.subjectToken, job.id, at("2026-07-08T00:00:00Z"));
    await seedConversation(lastWeek.subjectToken, job.id, at("2026-07-14T01:00:00Z"));
    await seedReply(lastWeek, job.id, at("2026-07-14T02:00:00Z"));
    await seedConversation(thisWeek.subjectToken, unmatched.id, at("2026-07-13T09:00:00Z"));

    const jobIds = [job.id, unmatched.id];
    const week = (timeZone: string) =>
      weekNumbersForJobs(t.db, context(), staff, { jobIds, timeZone, now: NOW });
    expect(await week("Asia/Tokyo")).toEqual([
      { jobId: job.id, considered: 1, interested: 0, replied: 1 },
      { jobId: unmatched.id, considered: null, interested: 1, replied: 0 },
    ]);
    expect((await week("UTC"))[0]).toEqual({
      jobId: job.id,
      considered: 0,
      interested: 0,
      replied: 1,
    });
    for (const timeZone of ["Asia/Tokyo", "UTC"]) {
      const trend = await trendForJobs(t.db, context(), staff, {
        jobIds,
        window: "m1",
        timeZone,
        now: NOW,
      });
      expect((await week(timeZone))[0]?.considered).toBe(trend.points.at(-1)?.count);
    }
  });

  it("leaves the cohort, the other stages, the events, the highlight and the advice as they are", async () => {
    const job = await seedJob({});
    const proposed = await seedCandidate({ name: "Proposed Candidate" });
    await seedConversation(proposed.subjectToken, job.id, at("2026-06-20T00:00:00Z"));
    await seedReply(proposed, job.id, at("2026-06-25T00:00:00Z"));
    const candidacy = await seedCandidacy(proposed, job.id, at("2026-06-28T00:00:00Z"));
    await seedConfirmation({
      candidacyId: candidacy.id,
      jobId: job.id,
      occurredAt: at("2026-07-01T00:00:00Z"),
    });
    const input = { jobIds: [job.id], window: "m1" as const, timeZone: "UTC", now: NOW };
    const rest = async () => {
      const flow = await flowForJobs(t.db, context(), staff, input);
      return {
        cohortSize: flow.total.cohortSize,
        stages: flow.total.stages.filter((stage) => stage.stage !== "considered"),
        events: await eventsForJobs(t.db, context(), staff, input),
        highlight: await highlightForJobs(t.db, context(), staff, input),
        asks: await asksForJobs(t.db, context(), staff, input),
      };
    };
    const before = await rest();
    expect(before.cohortSize).toBe(1);
    expect(before.asks.items).not.toEqual([]);

    const person = await seedMatchable("Matched Candidate");
    await seedFrameMatched(person, job.id, at("2026-06-20T16:00:00Z"));
    await drawAt(person, at("2026-06-24T10:00:00Z"));

    expect((await read([job.id])).total).toEqual(measured(1));
    expect(await rest()).toEqual(before);
  });
});

describe("highlightForJobs", () => {
  const windowInput = (jobIds: string[], preferJobIds?: string[]) => ({
    jobIds,
    window: "m1" as const,
    timeZone: "UTC",
    now: NOW,
    ...(preferJobIds !== undefined && { preferJobIds }),
  });

  it("picks the furthest-advanced cohort pair and orders first reaches oldest first", async () => {
    const job = await seedJob({});
    const far = await seedCandidate({ name: "Mei Muguruma" });
    const near = await seedCandidate({ name: "Ibuki Tsukimori" });
    // near: interested only.
    await seedConversation(near.subjectToken, job.id, at("2026-06-22T00:00:00Z"));
    // far: interested → replied → applied → interviewing (all in/after the entry window).
    await seedConversation(far.subjectToken, job.id, at("2026-06-18T00:00:00Z"));
    await seedReply(far, job.id, at("2026-06-20T00:00:00Z"));
    const candidacy = await seedCandidacy(far, job.id, at("2026-06-28T00:00:00Z"));
    await seedTransition({
      candidacyId: candidacy.id,
      subjectToken: far.subjectToken,
      jobId: job.id,
      fromState: "screening_passed",
      toState: "interviewing",
      occurredAt: at("2026-07-10T00:00:00Z"),
    });

    const highlight = await highlightForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(highlight?.jobId).toBe(job.id);
    // seedCandidacy inserts directly (no application grant) -> the handle (ADR-0200).
    expect(highlight?.candidateName).toBe(anonymousHandleOf(far.id));
    expect(highlight?.entries.map((entry) => entry.stage)).toEqual([
      "interested",
      "replied",
      "applied",
      "interviewing",
    ]);
    const instants = (highlight?.entries ?? []).map((entry) => entry.occurredAt.getTime());
    expect(instants).toEqual([...instants].sort((a, b) => a - b));
    expect(highlight?.outcome).toBeNull();
  });

  it("breaks ties by most recent pair activity", async () => {
    const job = await seedJob({});
    const stale = await seedCandidate({ name: "Old Person" });
    const recent = await seedCandidate({ name: "New Person" });
    await seedConversation(stale.subjectToken, job.id, at("2026-06-16T00:00:00Z"));
    await seedConversation(recent.subjectToken, job.id, at("2026-06-24T00:00:00Z"));
    const highlight = await highlightForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(highlight?.candidateName).toBe(anonymousHandleOf(recent.id));
  });

  it("selects preferJobIds pairs with outcomes regardless of progress", async () => {
    const preferred = await seedJob({ title: "preferred" });
    const other = await seedJob({ title: "other" });
    // other: the FURTHEST pair (interviewing).
    const advanced = await seedCandidate({ name: "Advanced Person" });
    const advancedCandidacy = await seedCandidacy(advanced, other.id, at("2026-06-20T00:00:00Z"));
    await seedTransition({
      candidacyId: advancedCandidacy.id,
      subjectToken: advanced.subjectToken,
      jobId: other.id,
      fromState: "screening_passed",
      toState: "interviewing",
      occurredAt: at("2026-07-01T00:00:00Z"),
    });
    // Preferred pair: applied → declined, preserving the negative outcome.
    const declined = await seedCandidate({ name: "Declined Applicant" });
    const declinedCandidacy = await seedCandidacy(
      declined,
      preferred.id,
      at("2026-06-22T00:00:00Z"),
    );
    await seedTransition({
      candidacyId: declinedCandidacy.id,
      subjectToken: declined.subjectToken,
      jobId: preferred.id,
      fromState: "applied",
      toState: "declined",
      occurredAt: at("2026-06-25T00:00:00Z"),
    });

    const highlight = await highlightForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([other.id, preferred.id], [preferred.id]),
    );
    expect(highlight?.jobId).toBe(preferred.id);
    expect(highlight?.candidateName).toBe(anonymousHandleOf(declined.id));
    expect(highlight?.entries.map((entry) => entry.stage)).toEqual(["applied"]);
    expect(highlight?.outcome).toEqual({
      toState: "declined",
      occurredAt: at("2026-06-25T00:00:00Z"),
    });
    // The seam is inert without a preference: the furthest pair wins as before.
    const unpreferred = await highlightForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([other.id, preferred.id]),
    );
    expect(unpreferred?.jobId).toBe(other.id);
  });

  it("returns null for an empty cohort instead of fabricating a story", async () => {
    const job = await seedJob({});
    expect(
      await highlightForJobs(
        t.db,
        context(),
        { side: "staff", personId: null },
        windowInput([job.id]),
      ),
    ).toBeNull();
    // A pre-window entrant with an in-window later stage is NOT a cohort pair
    // (the flow's entry-side cut — the highlight shares it by construction).
    const early = await seedCandidate({ name: "Early Person" });
    await seedConversation(early.subjectToken, job.id, at("2026-05-01T00:00:00Z"));
    await seedReply(early, job.id, at("2026-06-20T00:00:00Z"));
    expect(
      await highlightForJobs(
        t.db,
        context(),
        { side: "staff", personId: null },
        windowInput([job.id]),
      ),
    ).toBeNull();
  });

  it("resolves an erased candidate to a nameless excerpt", async () => {
    const job = await seedJob({});
    const erasedToken = randomUUID(); // no persons row = erased.
    const candidacyId = randomUUID();
    await seedTransition({
      candidacyId,
      subjectToken: erasedToken,
      jobId: job.id,
      fromState: "applied",
      toState: "offered",
      occurredAt: at("2026-07-01T00:00:00Z"),
    });
    const highlight = await highlightForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      windowInput([job.id]),
    );
    expect(highlight?.candidateName).toBeNull();
    // The first transition stands in for the erased application, so it also reaches `applied`.
    expect(highlight?.entries.map((entry) => entry.stage)).toEqual(["applied", "offered"]);
  });
});

describe("assignee-only jobs and the report family (ADR-0149)", () => {
  const reportWindow = (jobIds: string[]) => ({
    jobIds,
    window: "m1" as const,
    timeZone: "UTC",
    now: NOW,
  });

  it("flow/trend/events/highlight treat an assignee-only id as unknown for a non-assignee and keep it for the assignee", async () => {
    const owner = first(
      await t.db
        .insert(persons)
        .values({
          name: "Private Assignee",
          resume: { schemaVersion: "1.0.0" } as CandidateProfile,
        })
        .returning(),
    );
    const stranger = first(
      await t.db
        .insert(persons)
        .values({
          name: "General Outsider",
          resume: { schemaVersion: "1.0.0" } as CandidateProfile,
        })
        .returning(),
    );
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: owner.id, role: "member" as const },
      { organizationId, personId: stranger.id, role: "member" as const },
    ]);
    const job = await seedJob({ title: "Private job" });
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: owner.id,
      people: { owners: [owner.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
    // One in-window interested event and one confirmed interview feed all three reads.
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      actorToken: crypto.randomUUID(),
      personToken: crypto.randomUUID(),
      jobId: job.id,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: new Date("2026-07-01T09:00:00Z"),
    });
    const interviewed = await seedCandidacy(
      await seedCandidate(),
      job.id,
      at("2026-07-02T00:00:00Z"),
    );
    await seedConfirmation({
      candidacyId: interviewed.id,
      jobId: job.id,
      occurredAt: at("2026-07-03T00:00:00Z"),
    });
    const matched = await seedMatchable("Matched Candidate");
    await seedFrameMatched(matched, job.id, at("2026-07-01T16:00:00Z"));
    expect(await drawAt(matched, at("2026-07-03T00:00:00Z"))).toEqual([job.id]);
    const strangerViewer = { side: "staff", personId: stranger.id } as const;
    const ownerViewer = { side: "staff", personId: owner.id } as const;
    const consideredIn = (flow: Awaited<ReturnType<typeof flowForJobs>>) =>
      flow.total.stages.find((stage) => stage.stage === "considered")?.count;

    const strangerFlow = await flowForJobs(t.db, context(), strangerViewer, reportWindow([job.id]));
    expect(strangerFlow.total.cohortSize).toBe(0);
    expect(consideredIn(strangerFlow)).toBeNull();
    const strangerTrend = await trendForJobs(
      t.db,
      context(),
      strangerViewer,
      reportWindow([job.id]),
    );
    expect(strangerTrend).toEqual(
      await trendForJobs(t.db, context(), strangerViewer, reportWindow([randomUUID()])),
    );
    const strangerEvents = await eventsForJobs(
      t.db,
      context(),
      strangerViewer,
      reportWindow([job.id]),
    );
    expect(strangerEvents.items).toEqual([]);
    expect(
      await highlightForJobs(t.db, context(), strangerViewer, reportWindow([job.id])),
    ).toBeNull();

    const ownerFlow = await flowForJobs(t.db, context(), ownerViewer, reportWindow([job.id]));
    expect(ownerFlow.total.cohortSize).toBe(2);
    expect(consideredIn(ownerFlow)).toBe(1);
    const ownerTrend = await trendForJobs(t.db, context(), ownerViewer, reportWindow([job.id]));
    expect(ownerTrend.points.map((point) => point.count)).toEqual([1, 0, 0]);

    const week = (viewer: typeof ownerViewer) =>
      weekNumbersForJobs(t.db, context(), viewer, {
        jobIds: [job.id],
        timeZone: "UTC",
        now: at("2026-07-03T12:00:00Z"),
      });
    expect(await week(ownerViewer)).toMatchObject([{ jobId: job.id, considered: 1 }]);
    expect(await week(strangerViewer)).toEqual([
      { jobId: job.id, considered: null, interested: 0, replied: 0 },
    ]);
    expect(ownerFlow.total.stages.find((stage) => stage.stage === "interviewing")?.count).toBe(1);
    const ownerEvents = await eventsForJobs(t.db, context(), ownerViewer, reportWindow([job.id]));
    expect(ownerEvents.items.map((item) => item.kind)).toContain("interview_confirmed");
  });
});
