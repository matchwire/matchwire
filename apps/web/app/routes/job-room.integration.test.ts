import { recordPostingCommits } from "../testing/job-posting-commits";
import { randomUUID } from "node:crypto";
import {
  candidacies,
  closeDb,
  createStaffInvitation,
  getDb,
  grantConsent,
  impressions,
  interests,
  MATCH_ROUND_SURFACE,
  matchCards,
  organizations,
  orgMemberships,
  persons,
  publishJobPosting,
  recordShownImpressions,
  registerMatchDeclineCore,
  saveJobPeople,
  withTransaction,
  releaseMatchDecline,
  transitionRequisition,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import { reindexJob, reindexPerson } from "@matchwire/rag";
import { precomputeAllForTest } from "@matchwire/rag/testing";
import {
  anonymousHandleOf,
  candidateProfileSchema,
  JOB_POSTING_VERSION,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import {
  type EditionRegistry,
  editionMetadataSlot,
  organizationRelationshipGateSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneRelationshipGate } from "@matchwire/edition/testing";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import type { StaffHomeData } from "../home-staff.server";
import { createPosting, loadRoomMatched, type RoomMatchedRow } from "../jobs.server";
import { derivedFilledJob } from "../testing/derived-filled-job";
import { restoreCommunityEdition } from "../testing/paused-organizations";
import { action, loader } from "./job-room";
import { loader as orgHomeLoader } from "./org-home";

/**
 * With a real database (ADR-0056), the market card projects the shared
 * snapshot.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member; returns their cookie + personId. */
async function staffSession(): Promise<{ cookie: string; personId: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const [person] = await t.db.select().from(persons).where(eq(persons.email, email));
  if (person === undefined) throw new Error("staff person missing");
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

type RoomLoaderData = {
  market: { fit: number; new7d: number } | null;
  week: { considered: number | null; interested: number; replied: number } | null;
  published: boolean;
  requisitionState: string;
  rawRequisitionState: string;
  canRepublish: boolean;
  roomMatches: RoomMatchedRow[];
  matchExclusions: unknown;
  viewerIsOwner: boolean;
  roomKnown: {
    personToken: string;
    person: { kind: "identified" | "anonymous"; personId: string };
  }[];
  roomOrigins: Record<string, { kind: "matched" | "expressed_interest"; at: Date }>;
  roomProposals: Record<
    string,
    ({ kind: "job"; jobId: string; title: string } | { kind: "terms" }) & {
      current: { state: "waiting" | "mutual" | "passed"; at: Date };
    }
  >;
  matchingPaused: boolean;
  jobRefused: boolean;
  matchReturnNotes: Record<string, { kind: string; cause: string }>;
};

async function runLoader(jobId: string, cookie: string, search = ""): Promise<RoomLoaderData> {
  const request = new Request(`http://localhost/jobs/${jobId}${search}`, { headers: { cookie } });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, params, context } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  return result as RoomLoaderData;
}

/** Use the same session to compare the staff home count for this job with the room count. */
async function runOrgHomeLoader(cookie: string): Promise<StaffHomeData> {
  const request = new Request("http://localhost/org", { headers: { cookie } });
  const context = new RouterContextProvider();
  const params = {};
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await orgHomeLoader({ request, params, context } as unknown as Parameters<
      typeof orgHomeLoader
    >[0]);
    return new Response(null);
  });
  return result as StaffHomeData;
}

async function runAction(
  jobId: string,
  cookie: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`http://localhost/jobs/${jobId}`, {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, params, context } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

/** Meets every statutory publication requirement. */
const PUBLISHABLE = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Accounting staff",
  description: "Monthly close",
  hiringOrganization: { name: "Harukawa" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Tokyo headquarters",
    placeOfWorkChangeScope: "Company-designated locations",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: false },
    workingHours: {
      start: "09:00",
      end: "18:00",
      breakMinutes: 60,
      overtime: false,
      holidays: "Weekends and public holidays",
    },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

async function publishedJob(): Promise<string> {
  const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
  // Fixture bootstrap: normal jobs pass the null-person staff arm.
  await publishJobPosting(
    getDb(),
    { organizationId },
    { side: "staff", personId: null },
    {
      jobId,
      expectedVersion: 1,
    },
  );
  return jobId;
}

describe("unknown intent", () => {
  it("rejects unrecognized intents with 400", async () => {
    const { cookie } = await staffSession();
    const jobId = await publishedJob();
    expect(statusOf(await runAction(jobId, cookie, { intent: "garbage" }))).toBe(400);
  });
});

describe("consistent market snapshots", () => {
  async function seedMarketCandidate(input: {
    salaryMin: number;
    createdAt?: Date;
  }): Promise<void> {
    await t.db.insert(persons).values({
      name: "Candidate",
      email: null,
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Candidate" },
        desiredLocations: ["JP-13"],
        desiredSalaries: [{ currency: "JPY", min: input.salaryMin, unit: "YEAR" }],
      },
      ...(input.createdAt !== undefined && { createdAt: input.createdAt }),
    });
  }

  it("returns fit and new7d for candidates matching the published criteria in full rooms", async () => {
    const { cookie } = await staffSession();
    const jobId = await publishedJob();
    // Two candidates fit the published frame: one is new within seven days and
    // one is older. A candidate whose salary floor exceeds the offer is excluded.
    await seedMarketCandidate({ salaryMin: 4_500_000 });
    await seedMarketCandidate({
      salaryMin: 4_000_000,
      createdAt: new Date(Date.now() - 30 * 24 * 3600 * 1000),
    });
    await seedMarketCandidate({ salaryMin: 9_000_000 });

    const loaded = await runLoader(jobId, cookie);
    expect(loaded.market).toEqual({ fit: 2, new7d: 1 });
  });

  it("omits market data from draft rooms", async () => {
    const { cookie } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    await seedMarketCandidate({ salaryMin: 4_500_000 });
    expect((await runLoader(jobId, cookie)).market).toBeNull();
  });
});

describe("this week's matches on the job page and the staff home", () => {
  it("shows the job's own number on its page and the sum over the published jobs on the home", async () => {
    const { cookie, personId } = await staffSession();
    // The staff home reads only for an onboarded member (the shell's gate).
    await t.db
      .update(orgMemberships)
      .set({ onboardedAt: new Date() })
      .where(eq(orgMemberships.personId, personId));
    const match = (jobId: string) =>
      recordShownImpressions(getDb(), null, {
        viewerToken: randomUUID(),
        itemKind: "job",
        surface: MATCH_ROUND_SURFACE,
        rankerVersion: "test-ranker",
        refs: [jobId],
      });
    const first = await publishedJob();
    expect((await runLoader(first, cookie)).week?.considered).toBeNull();
    expect((await runOrgHomeLoader(cookie)).weekConsidered).toBeNull();

    await match(first);
    expect((await runLoader(first, cookie)).week?.considered).toBe(1);
    expect((await runOrgHomeLoader(cookie)).weekConsidered).toBe(1);

    const second = await publishedJob();
    await match(second);
    await match(second);
    expect((await runLoader(first, cookie)).week?.considered).toBe(1);
    expect((await runLoader(second, cookie)).week?.considered).toBe(2);
    expect((await runOrgHomeLoader(cookie)).weekConsidered).toBe(3);
  });

  it("gives a draft no week", async () => {
    const { cookie } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    expect((await runLoader(jobId, cookie)).week).toBeNull();
  });
});

describe("job room match loader (ADR-0134)", () => {
  const MATCH_TEXT = "Builds resilient data platforms with TypeScript.";

  /** Deterministic unit vector on a text-derived axis (identical text → aligned). */
  function embeddingFor(text: string): number[] {
    let hash = 0;
    for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    const vector = new Array<number>(1536).fill(0);
    vector[hash % 1536] = 1;
    return vector;
  }
  const fakeEmbedder = {
    embed: async (texts: string[]): Promise<number[][]> => texts.map(embeddingFor),
  };

  /** A published job whose description aligns with the seeded candidate's summary. */
  async function publishedMatchJob(): Promise<string> {
    const posting = jobPostingSchema.parse({ ...PUBLISHABLE, description: MATCH_TEXT });
    const { jobId } = await createPosting({ organizationId }, posting);
    // Fixture bootstrap: normal jobs pass the null-person staff arm.
    await publishJobPosting(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      {
        jobId,
        expectedVersion: 1,
      },
    );
    await reindexJob(t.db, { organizationId, jobId }, fakeEmbedder);
    return jobId;
  }

  /** One indexed candidate whose resume chunk aligns with MATCH_TEXT. */
  async function seedAlignedCandidate(name: string) {
    const candidate = first(
      await t.db
        .insert(persons)
        .values({
          name,
          resume: candidateProfileSchema.parse({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name, summary: MATCH_TEXT },
            skills: [{ name: "TypeScript" }],
            // Work experience satisfies the readiness check.
            work: [{ name: "Acme", position: "Engineer" }],
            // The eligibility seam gates on desired locations and the intentions too.
            desiredLocations: ["JP"],
            mobility: "actively_looking",
          }),
        })
        .returning(),
    );
    await reindexPerson(t.db, { personId: candidate.id }, fakeEmbedder);
    return candidate;
  }

  const matchImpressions = async () =>
    await t.db.select().from(impressions).where(eq(impressions.surface, "web:candidate-match"));

  /** Warm every seeded owner's stored ranking (the band reads `match_rankings`, ADR-0072). */
  const warm = async () => {
    await precomputeAllForTest(t.db);
  };

  /** One standing match card for the pair — the candidate's draw's row, seeded directly. */
  async function seedCard(personId: string, jobId: string, drawnAt = new Date()): Promise<string> {
    return first(
      await t.db
        .insert(matchCards)
        .values({ personId, jobId, organizationId, drawnAt, round: 1, position: 0 })
        .returning({ id: matchCards.id }),
    ).id;
  }

  it("records one web:candidate-match impression per active roomMatches card", async () => {
    const { cookie } = await staffSession();
    const jobId = await publishedMatchJob();
    const candidate = await seedAlignedCandidate("Candidate X");
    // The identified arm needs the person's own full grant (ADR-0200).
    await grantConsent(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      granteeOrganizationId: organizationId,
      level: "full",
    });
    const cardId = await seedCard(candidate.id, jobId);
    await warm();

    const loaded = await runLoader(jobId, cookie);
    expect(loaded.roomMatches.map((row) => row.personId)).toEqual([candidate.id]);
    expect(loaded.roomMatches[0]).toMatchObject({
      ref: cardId,
      personId: candidate.id,
      kind: "identified",
      name: "Candidate X",
      origin: { kind: "matched" },
      interestArrivedAt: null,
      note: null,
    });
    expect(loaded.roomOrigins[candidate.id]?.kind).toBe("matched");
    // Exposure-or-fail rides the seam's read: one impression per engine row,
    // on the same surface as the retired top-five read.
    const rows = await matchImpressions();
    expect(rows.map((row) => row.itemRef)).toEqual([candidate.subjectToken]);
  });

  /** A person the engine never ranks (no chunks), with the interest rows the fixture asks for. */
  async function seedUnrankedPerson(
    name: string,
    jobId: string,
    verbs: readonly ("candidate_interested" | "employer_offered")[],
  ) {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
        .returning(),
    );
    for (const verb of verbs) {
      const isCandidateActor = verb === "candidate_interested";
      await t.db.insert(interests).values({
        organizationId,
        provenance: "provided",
        occurredAt: new Date("2026-07-01T00:00:00Z"),
        actorToken: isCandidateActor ? person.subjectToken : randomUUID(),
        direction: isCandidateActor ? "person_to_job" : "job_to_person",
        personToken: person.subjectToken,
        jobId,
        kind: isCandidateActor ? "interested" : "offered",
      });
    }
    return person;
  }

  it("orders matches before search interest, lists pending proposals separately and skips search impressions and existing pairs", async () => {
    const { cookie } = await staffSession();
    const jobId = await publishedMatchJob();
    const drawn = await seedAlignedCandidate("Candidate X");
    const cardId = await seedCard(drawn.id, jobId);
    const fromSearch = await seedUnrankedPerson("Kito Search", jobId, ["candidate_interested"]);
    const proposed = await seedUnrankedPerson("Pending Proposal", jobId, ["employer_offered"]);
    const mutual = await seedUnrankedPerson("Mutual Match", jobId, [
      "candidate_interested",
      "employer_offered",
    ]);
    const inPipeline = await seedUnrankedPerson("Ongoing Selection", jobId, [
      "candidate_interested",
    ]);
    await openCandidacyForTest(t.db, { personId: inPipeline.id, jobId });

    const loaded = await runLoader(jobId, cookie);
    expect(loaded.roomMatches.map((row) => [row.ref === cardId, row.personId])).toEqual([
      [true, drawn.id],
      [false, fromSearch.id],
    ]);
    expect(loaded.roomOrigins[fromSearch.id]).toEqual({
      kind: "expressed_interest",
      at: new Date("2026-07-01T00:00:00Z"),
    });
    expect(loaded.roomOrigins[drawn.id]?.kind).toBe("matched");
    // The second arm: the company's standing proposal alone.
    expect(loaded.roomKnown.map((row) => row.person.personId)).toEqual([proposed.id]);
    expect(loaded.roomOrigins[proposed.id]).toBeUndefined();
    expect(loaded.roomProposals[proposed.id]).toEqual([
      {
        kind: "job",
        jobId,
        title: PUBLISHABLE.title,
        current: { state: "waiting", at: new Date("2026-07-01T00:00:00Z") },
      },
    ]);
    expect(loaded.roomProposals[fromSearch.id]).toBeUndefined();
    // Mutual pairs live on the selection tab's band; a candidacy is a stage row.
    for (const excluded of [mutual.id, inPipeline.id]) {
      expect(loaded.roomMatches.some((row) => row.personId === excluded)).toBe(false);
      expect(loaded.roomKnown.some((row) => row.person.personId === excluded)).toBe(false);
    }
    // Only the engine's row is an exposure.
    const exposed = (await matchImpressions()).map((row) => row.itemRef);
    expect(exposed).toEqual([drawn.subjectToken]);
  });

  it("matches board counts to both room lists including pending proposals and colleague-visible self proposals but excluding mutual pairs and candidacies", async () => {
    const { cookie, personId } = await staffSession();
    // The staff home reads only for an onboarded member (the shell's gate).
    await t.db
      .update(orgMemberships)
      .set({ onboardedAt: new Date() })
      .where(eq(orgMemberships.personId, personId));
    const jobId = await publishedMatchJob();
    const drawn = await seedAlignedCandidate("Candidate X");
    await seedCard(drawn.id, jobId);
    await seedUnrankedPerson("Kito Search", jobId, ["candidate_interested"]);
    await seedUnrankedPerson("Pending Proposal", jobId, ["employer_offered"]);
    await seedUnrankedPerson("Mutual Match", jobId, ["candidate_interested", "employer_offered"]);
    const inPipeline = await seedUnrankedPerson("Ongoing Selection", jobId, ["employer_offered"]);
    await openCandidacyForTest(t.db, { personId: inPipeline.id, jobId });
    // An ended candidacy is still a pipeline board row: the band excludes it, so the board must too.
    const ended = await seedUnrankedPerson("Closed Selection", jobId, ["employer_offered"]);
    await openCandidacyForTest(t.db, { personId: ended.id, jobId });
    await t.db
      .update(candidacies)
      .set({ state: "withdrawn" })
      .where(eq(candidacies.personId, ended.id));

    const room = await runLoader(jobId, cookie);
    expect(room.roomMatches).toHaveLength(2);
    expect(room.roomKnown).toHaveLength(1);
    const home = await runOrgHomeLoader(cookie);
    const entry = home.board?.find((job) => job.jobId === jobId);
    expect(entry?.peopleCount).toBe(room.roomMatches.length + room.roomKnown.length);
    expect(entry?.peopleCount).toBe(3);

    // A colleague's proposal to the reader themself: the band's second arm
    // lists its own reader's row, so the board counts it too — one number.
    const [viewer] = await t.db.select().from(persons).where(eq(persons.id, personId));
    if (viewer === undefined) throw new Error("staff person missing");
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      occurredAt: new Date("2026-07-01T00:00:00Z"),
      actorToken: randomUUID(),
      direction: "job_to_person",
      personToken: viewer.subjectToken,
      jobId,
      kind: "offered",
    });
    const roomWithSelf = await runLoader(jobId, cookie);
    expect(roomWithSelf.roomKnown.map((row) => row.person.personId)).toContain(personId);
    const homeWithSelf = await runOrgHomeLoader(cookie);
    const entryWithSelf = homeWithSelf.board?.find((job) => job.jobId === jobId);
    expect(entryWithSelf?.peopleCount).toBe(
      roomWithSelf.roomMatches.length + roomWithSelf.roomKnown.length,
    );
    expect(entryWithSelf?.peopleCount).toBe(4);
  });

  it("preserves cards, impressions and search results while paused and skips exclusion counts until accepting again", async () => {
    const { cookie } = await staffSession();
    const cappedJob = await publishedMatchJob();
    const standing = await seedAlignedCandidate("Candidate Y");
    await seedCard(standing.id, cappedJob);
    const fromSearch = await seedUnrankedPerson("Kito Search", cappedJob, ["candidate_interested"]);
    const gate = oneRelationshipGate(({ jobId }) =>
      jobId === cappedJob
        ? { accepts: false, refusal: { reason: "test_ee_job_refusal", message: "closed" } }
        : { accepts: true },
    );
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(organizationRelationshipGateSlot, gate);
    });
    try {
      const capped = await runLoader(cappedJob, cookie);
      expect(capped.jobRefused).toBe(true);
      expect(capped.matchingPaused).toBe(false);
      // The organization's arm first, then the job's with no place held by the band.
      expect(gate.calls).toEqual([
        { organizationId, action: "start" },
        { organizationId, action: "start", jobId: cappedJob, heldPlaces: 0 },
      ]);
      expect(capped.roomMatches.map((row) => row.personId)).toEqual([standing.id, fromSearch.id]);
      expect((await matchImpressions()).map((row) => row.itemRef)).toEqual([standing.subjectToken]);
      expect(capped.matchExclusions).toBeNull();
      expect(capped.roomOrigins[fromSearch.id]?.kind).toBe("expressed_interest");
    } finally {
      await restoreCommunityEdition();
    }
  });

  it("sets viewerIsOwner only for job owners", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const other = await staffSession();
    const jobId = await publishedMatchJob();
    await saveJobPeople(
      getDb(),
      { organizationId },
      { jobId, actorPersonId: null, people: { owners: [staffId], interviewers: [] } },
    );
    expect((await runLoader(jobId, cookie)).viewerIsOwner).toBe(true);
    expect((await runLoader(jobId, other.cookie)).viewerIsOwner).toBe(false);
  });

  it("excludes erased people and requires personId on every row (ADR-0200)", async () => {
    const viewer = first(
      await t.db
        .insert(persons)
        .values({
          name: "Recruiter",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Recruiter" } },
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: viewer.id, role: "member" });
    const jobId = await publishedMatchJob();
    const resolved = await seedAlignedCandidate("Remaining Candidate");
    await grantConsent(t.db, {
      personId: resolved.id,
      actorPersonId: resolved.id,
      granteeOrganizationId: organizationId,
      level: "full",
    });
    const vanished = await seedAlignedCandidate("Removed Candidate");
    await seedCard(resolved.id, jobId);
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      occurredAt: new Date("2026-07-01T00:00:00Z"),
      actorToken: vanished.subjectToken,
      direction: "person_to_job",
      personToken: vanished.subjectToken,
      jobId,
      kind: "interested",
    });
    await t.db.delete(persons).where(eq(persons.id, vanished.id));
    const rowsOut = await loadRoomMatched({ organizationId }, { jobId, viewerPersonId: viewer.id });
    // The erased person has no row to door into: their interest row alone
    // makes no band row (the mutual band's posture).
    expect(rowsOut.map((row) => [row.personId, row.kind])).toEqual([[resolved.id, "identified"]]);
    expect(rowsOut[0]).toMatchObject({ name: "Remaining Candidate" });
  });

  it("uses anonymousHandleOf(personId) without disclosure grants (ADR-0200)", async () => {
    const viewer = first(
      await t.db
        .insert(persons)
        .values({
          name: "Recruiter",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Recruiter" } },
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: viewer.id, role: "member" });
    const jobId = await publishedMatchJob();
    const ungranted = await seedAlignedCandidate("Anonymous candidate");
    const cardId = await seedCard(ungranted.id, jobId);
    const rowsOut = await loadRoomMatched({ organizationId }, { jobId, viewerPersonId: viewer.id });
    // The same function every other employer surface derives the call-name
    // with, over the same key — one handle per person across surfaces.
    expect(rowsOut).toHaveLength(1);
    expect(rowsOut[0]).toMatchObject({
      ref: cardId,
      personId: ungranted.id,
      personToken: ungranted.subjectToken,
      kind: "anonymous",
      handle: anonymousHandleOf(ungranted.id),
    });
  });

  it("includes matchReturnNotes only after a released decline", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const jobId = await publishedMatchJob();
    const returned = await seedAlignedCandidate("Returning Candidate");
    const fresh = await seedAlignedCandidate("First Candidate");
    await seedCard(returned.id, jobId);
    await seedCard(fresh.id, jobId);
    // A released decline: the pair stands again, annotated with the prior
    // reason and the release cause.
    const decline = await withTransaction(getDb(), (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId: returned.id,
          seat: { kind: "job", jobId },
          kind: "company_unfit",
          note: "Decision at the time",
          decidedBy: staffId,
        },
      ),
    );
    await releaseMatchDecline(
      getDb(),
      { organizationId },
      { personId: staffId },
      { declineId: decline.id },
    );

    const loaded = await runLoader(jobId, cookie);
    const shownIds = loaded.roomMatches.map((row) => row.personId);
    expect(shownIds).toContain(returned.id);
    expect(shownIds).toContain(fresh.id);
    expect(loaded.matchReturnNotes[returned.id]).toEqual({
      kind: "company_unfit",
      cause: "released",
    });
    expect(loaded.matchReturnNotes[fresh.id]).toBeUndefined();
  });

  it("fails loading when exposure recording fails", async () => {
    const { cookie } = await staffSession();
    const jobId = await publishedMatchJob();
    const candidate = await seedAlignedCandidate("Failed Record Candidate");
    await seedCard(candidate.id, jobId);

    // Hide the impressions table so the record write fails for real.
    await t.db.execute(sql`ALTER TABLE impressions RENAME TO impressions_hidden`);
    try {
      await expect(runLoader(jobId, cookie)).rejects.toThrow();
    } finally {
      await t.db.execute(sql`ALTER TABLE impressions_hidden RENAME TO impressions`);
    }
  });
});

describe("derived closed state and republication", () => {
  it("allows republication after hiring and unpublishing and clears derived filled state", async () => {
    const { cookie, personId } = await staffSession();
    const jobId = await derivedFilledJob(organizationId);

    const closedRoom = await runLoader(jobId, cookie);
    expect(closedRoom).toMatchObject({
      published: false,
      requisitionState: "filled",
      canRepublish: true,
    });

    // Republish reopens the derived-filled job after readiness has passed.
    const { calls, prepared } = await recordPostingCommits();
    const result = await runAction(jobId, cookie, { intent: "republish" });
    expect(calls).toMatchObject([
      { event: "published", jobId, organizationId, personId, source: "ui" },
    ]);
    expect(calls[0]?.operation).toBe(prepared.get(personId));
    expect(result).toEqual({ ok: true });

    const reopened = await runLoader(jobId, cookie);
    expect(reopened).toMatchObject({
      published: true,
      requisitionState: "open",
      canRepublish: false,
    });
  });

  it("disables republication for explicitly filled jobs and rejects published jobs with 400", async () => {
    const { cookie } = await staffSession();
    const jobId = await derivedFilledJob(organizationId);
    await transitionRequisition(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      { jobId, to: "filled" },
    );
    expect(await runLoader(jobId, cookie)).toMatchObject({
      requisitionState: "filled",
      canRepublish: false,
    });

    // Republish is invalid for an already published job.
    const publishedId = await publishedJob();
    expect(statusOf(await runAction(publishedId, cookie, { intent: "republish" }))).toBe(400);
  });
});
