import { randomUUID } from "node:crypto";
import {
  anonymousHandleOf,
  type CandidateProfile,
  FIT_EXPOSURE_SURFACES,
  INTEREST_DELIVERY_HOLD_MS,
  JOB_FIT_REJUDGE_TASK,
  JOB_POSTING_VERSION,
  type JobPosting,
  type MatchRankingRowInput,
  type OrgMemberRole,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import type { PairMilestone } from "@matchwire/edition";
import { eq, inArray, sql } from "drizzle-orm";
import {
  onTestFinished,
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { grantConsent } from "./consent";
import { listRecentMatchExposurePairs } from "./impressions";
import { InterestRefusedError, listJobInterests, recordInterest } from "./interests";
import { saveJobBrief } from "./job-briefs";
import { setJobAssigneeOnly } from "./job-posting";
import { listInterestedPairsForOrganization } from "./job-fit-interest-pairs";
import { upsertJobFitReport } from "./job-fit-reports";
import { saveJobPeople } from "./job-staff";
import { answerMatchCard, listPersonMatchCards, listStandingMatchCards } from "./match-cards";
import { registerMatchDeclineCore } from "./match-declines";
import { replaceMatchRankings } from "./match-rankings";
import {
  countMatchedCandidatesForJobInTx,
  countMatchedCandidatesForStaffInTx,
  countRoomPeopleByJob,
  listMatchedCandidatesForJob,
  listMatchedCandidatesForStaff,
  MATCHED_CANDIDATES_SURFACES,
  MATCHED_EXPOSURE_REPEAT_WINDOW_MS,
  passMatchedCandidate,
  proposeFromMatchedCandidate,
  undoPassMatchedCandidate,
} from "./matched-candidates";
import {
  agreements,
  candidacies,
  impressions,
  interests,
  jobs,
  matchCards,
  matchDeclines,
  matchOutcomes,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  requisitions,
} from "./schema";
import {
  createTestDb,
  recordSelectionCommits,
  first,
  openCandidacyForTest,
  seedEngineExposure,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { registerPairMilestoneHooks, restoreCommunityEdition } from "./testing/pair-milestones";
import { withTransaction } from "./transaction";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-09-17T03:00:00Z"); // clock-free: all reads and writes below receive NOW
const ONBOARDED = new Date("2026-08-01T00:00:00Z");

let t: TestDb;
let organizationId: string;
/** Full-staff owner #1. */
let hoshino: Person;
/** Full-staff owner #2. */
let sato: Person;
/** An evaluator seat. */
let eve: Person;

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
  hoshino = await seedMember("Hajime Hoshino", "member");
  sato = await seedMember("Minoru Sato", "member");
  eve = await seedMember("Yoriko Reviewer", "evaluator");
});

async function seedPerson(name = "Taro Candidate"): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name },
          work: [{ name: "Current Employer Ltd.", position: "Engineer" }],
          desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
          desiredLocations: ["JP-13"],
          mobility: "actively_looking",
        } as unknown as CandidateProfile,
        onboardedAt: ONBOARDED,
      })
      .returning(),
  );
}

async function seedMember(name: string, role: OrgMemberRole): Promise<Person> {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

async function seedJob(
  options: { title?: string; owners?: string[]; published?: boolean } = {},
): Promise<string> {
  const title = options.title ?? "SRE";
  const jobId = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Run the platform.",
          hiringOrganization: { name: "matchwire" },
          jobLocation: "JP-13",
          baseSalary: { currency: "JPY", min: 6_000_000, max: 8_000_000, unit: "YEAR" },
          remote: "hybrid",
        } as JobPosting,
        publishedAt: options.published === false ? null : new Date("2026-09-01T00:00:00Z"),
      })
      .returning(),
  ).id;
  if (options.owners !== undefined) {
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: options.owners, interviewers: [] },
    });
  }
  return jobId;
}

/** One drawn card as a row — the shape the draw appends. */
async function seedCard(
  personId: string,
  jobId: string,
  overrides: { drawnAt?: Date; position?: number } = {},
): Promise<string> {
  return first(
    await t.db
      .insert(matchCards)
      .values({
        personId,
        jobId,
        organizationId,
        drawnAt: overrides.drawnAt ?? NOW,
        round: 1,
        position: overrides.position ?? 0,
      })
      .returning({ id: matchCards.id }),
  ).id;
}

/** The job's stored ranking over persons, rank = array order. */
async function rankPersons(jobId: string, personIds: readonly string[]): Promise<void> {
  await replaceMatchRankings(
    t.db,
    { direction: "job_to_person", sourceId: jobId },
    personIds.map((personId, rank) => ({
      counterpartId: personId,
      rank,
      forwardScore: 0.9 - rank * 0.001,
      fusedScore: 0.05,
      rankingCount: 2,
      retrievers: ["dense", "bm25"] as MatchRankingRowInput["retrievers"],
      sections: [{ section: "skills", weight: 0.05, snippet: `evidence ${rank}` }],
      profileVersion: null,
      jobVersion: 1,
      rankerVersion: "content-rrf-v1",
      computedAt: new Date("2026-09-16T18:00:00Z"), // clock-free: the ranking timestamp travels as data without a cutoff comparison
    })),
  );
}

async function expressInterest(
  person: Person,
  jobId: string,
  options: { note?: string; at?: Date } = {},
): Promise<string> {
  const result = await recordInterest(t.db, context(), {
    actorToken: person.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: person.subjectToken,
    jobId,
    ...(options.note !== undefined && { note: options.note }),
    occurredAt: options.at ?? NOW,
  });
  return result.interest.id;
}

async function offer(person: Person, jobId: string, at = NOW): Promise<void> {
  await recordInterest(t.db, context(), {
    actorToken: hoshino.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: person.subjectToken,
    jobId,
    occurredAt: at,
  });
}

const forJob = (jobId: string, viewer: Person = hoshino) =>
  listMatchedCandidatesForJob(t.db, context(), {
    jobId,
    viewerPersonId: viewer.id,
    surface: MATCHED_CANDIDATES_SURFACES.room,
    now: NOW,
  });

describe("listMatchedCandidatesForJob — the one set every face reads (AC1)", () => {
  it("orders active cards by rank then unranked cards then oldest search interest, excluding proposed, mutual, answered, expired, declined and erased people", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const a = await seedPerson("Candidate A");
    const b = await seedPerson("Candidate B");
    const c = await seedPerson("Candidate C");
    const searchLate = await seedPerson("Late Search");
    const searchEarly = await seedPerson("Early Search");
    const proposed = await seedPerson("Proposed already");
    const mutual = await seedPerson("Mutual");
    const answered = await seedPerson("Answered");
    const stale = await seedPerson("Ignored");
    const declined = await seedPerson("Previously declined");
    const cardA = await seedCard(a.id, jobId, { position: 0 });
    const cardB = await seedCard(b.id, jobId, { position: 1 });
    const cardC = await seedCard(c.id, jobId, { position: 2 });
    await rankPersons(jobId, [b.id, a.id]);
    const lateId = await expressInterest(searchLate, jobId, {
      at: new Date(NOW.getTime() - DAY_MS),
    });
    const earlyInterestMs = 2 * DAY_MS;
    const earlyId = await expressInterest(searchEarly, jobId, {
      note: "I am interested in your infrastructure.",
      at: new Date(NOW.getTime() - earlyInterestMs),
    });
    await seedEngineExposure(t.db, context(), { personToken: proposed.subjectToken, jobId });
    await offer(proposed, jobId);
    await expressInterest(mutual, jobId);
    await offer(mutual, jobId);
    await seedCard(answered.id, jobId);
    await answerMatchCard(t.db, { personId: answered.id, jobId, answer: "passed", now: NOW });
    await seedCard(stale.id, jobId, { drawnAt: new Date(NOW.getTime() - 8 * DAY_MS) });
    await seedCard(declined.id, jobId);
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: declined.id,
        seat: { kind: "job", jobId },
        kind: "requirements_unmet",
      }),
    );
    // An erased person: the interest row outlives the person (opaque token, no persons row).
    const erased = await seedPerson("Erased");
    await expressInterest(erased, jobId);
    await t.db.delete(persons).where(eq(persons.id, erased.id));

    const entries = await forJob(jobId);
    expect(entries.map((entry) => [entry.ref, entry.personId, entry.origin.kind])).toEqual([
      [cardB, b.id, "matched"],
      [cardA, a.id, "matched"],
      [cardC, c.id, "matched"],
      [earlyId, searchEarly.id, "expressed_interest"],
      [lateId, searchLate.id, "expressed_interest"],
    ]);
    const [engine] = entries;
    expect(engine?.jobTitle).toBe("SRE");
    expect(engine?.waitingSince.getTime()).toBe(NOW.getTime());
    expect(engine?.interestArrivedAt).toBeNull();
    expect(engine?.note).toBeNull();
    // The person's desires against the posting (`judgeMatchFit`): salary and
    // location registered and inside; office frequency unset reads the
    // posting's hybrid as fitting; no occupation on either side is no chip.
    expect(engine?.fit).toEqual({
      salary: "fit",
      workstyle: "fit",
      occupation: "none",
      location: "fit",
    });
    const early = entries[3];
    expect(early?.note).toBe("I am interested in your infrastructure.");
    expect(early?.origin.at.getTime()).toBe(NOW.getTime() - earlyInterestMs);
    expect(early?.waitingSince.getTime()).toBe(NOW.getTime() - earlyInterestMs);
    expect(early?.interestArrivedAt).toBeNull();
    // The board's number is the band's row count (D-132): the five matched
    // rows plus the one standing proposal awaiting an answer.
    expect(
      await countRoomPeopleByJob(t.db, context(), {
        jobIds: [jobId],
        viewerPersonId: hoshino.id,
        now: NOW,
      }),
    ).toEqual(new Map([[jobId, 6]]));
  });

  it("distinguishes drawn cards with interest time and note, exposure-only matches and interest from search", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const fromCard = await seedPerson("From card");
    const fromExposure = await seedPerson("With exposure");
    const fromSearch = await seedPerson("From search");
    const drawnAt = new Date(NOW.getTime() - 3 * DAY_MS);
    await seedCard(fromCard.id, jobId, { drawnAt });
    const answeredAt = new Date(NOW.getTime() - DAY_MS);
    await expressInterest(fromCard, jobId, { note: "A short note.", at: answeredAt });
    await seedEngineExposure(t.db, context(), { personToken: fromExposure.subjectToken, jobId });
    await expressInterest(fromExposure, jobId, { at: NOW });
    await expressInterest(fromSearch, jobId, { at: NOW });

    const entries = await forJob(jobId);
    // The answered card pair stays on the engine's arm, ahead of the search origin (R5).
    expect(entries[0]?.personId).toBe(fromCard.id);
    const byPerson = new Map(entries.map((entry) => [entry.personId, entry]));
    const card = byPerson.get(fromCard.id);
    expect(card?.origin).toEqual({ kind: "matched", at: drawnAt });
    expect(card?.interestArrivedAt?.getTime()).toBe(answeredAt.getTime());
    expect(card?.note).toBe("A short note.");
    expect(card?.waitingSince.getTime()).toBe(answeredAt.getTime());
    expect(byPerson.get(fromExposure.id)?.origin.kind).toBe("matched");
    expect(byPerson.get(fromExposure.id)?.interestArrivedAt?.getTime()).toBe(NOW.getTime());
    expect(byPerson.get(fromSearch.id)?.origin).toEqual({
      kind: "expressed_interest",
      at: NOW,
    });
    expect(byPerson.get(fromSearch.id)?.interestArrivedAt).toBeNull();
  });

  it("interest preserves the engine ranking position and count while replacing the row key (R5)", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const strong = await seedPerson("Strong");
    const weak = await seedPerson("Weak");
    const weakCard = await seedCard(weak.id, jobId, { position: 0 });
    await seedCard(strong.id, jobId, { position: 1 });
    await rankPersons(jobId, [strong.id, weak.id]);
    expect((await forJob(jobId)).map((entry) => entry.personId)).toEqual([strong.id, weak.id]);

    await answerMatchCard(t.db, { personId: strong.id, jobId, answer: "interested", now: NOW });
    const interestId = await expressInterest(strong, jobId, { note: "Absolutely.", at: NOW });
    const entries = await forJob(jobId);
    expect(entries.map((entry) => [entry.ref, entry.personId])).toEqual([
      [interestId, strong.id],
      [weakCard, weak.id],
    ]);
    expect(entries[0]?.interestArrivedAt?.getTime()).toBe(NOW.getTime());
    expect(entries[0]?.note).toBe("Absolutely.");
    expect(
      await withTransaction(t.db, (tx) =>
        countMatchedCandidatesForStaffInTx(tx, context(), { personId: hoshino.id, now: NOW }),
      ),
    ).toBe(2);
  });

  it("shows full names only with full consent and an anonymous label otherwise", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const open = await seedPerson("Taro Disclosure");
    const closed = await seedPerson("Hana Anonymous");
    await seedCard(open.id, jobId, { position: 0 });
    await seedCard(closed.id, jobId, { position: 1 });
    await grantConsent(t.db, {
      personId: open.id,
      actorPersonId: open.id,
      granteeOrganizationId: organizationId,
      level: "full",
    });
    const entries = await forJob(jobId);
    expect(entries.map((entry) => [entry.candidateName, entry.identified])).toEqual([
      ["Taro Disclosure", true],
      [anonymousHandleOf(closed.id), false],
    ]);
  });

  it("omits active candidates from both drawn cards and search interest for the same job (D-066)", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const drawn = await seedPerson("Active with card");
    const interested = await seedPerson("Active with interest");
    const standing = await seedPerson("Standing candidate");
    await seedCard(drawn.id, jobId, { position: 0 });
    await seedCard(standing.id, jobId, { position: 1 });
    await expressInterest(interested, jobId);
    await openCandidacyForTest(t.db, { personId: drawn.id, jobId });
    await openCandidacyForTest(t.db, { personId: interested.id, jobId });
    expect((await forJob(jobId)).map((entry) => entry.personId)).toEqual([standing.id]);
  });

  it("returns empty results for the viewer, unpublished jobs, foreign jobs and invalid IDs", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    await seedCard(hoshino.id, jobId);
    expect(await forJob(jobId)).toEqual([]);
    // The viewer named in upper case is the same viewer: on the card's arm, and on the interest's.
    const upperHoshino = { ...hoshino, id: hoshino.id.toUpperCase() };
    expect(await forJob(jobId, upperHoshino)).toEqual([]);
    const interestedIn = await seedJob({
      title: "Job I expressed interest in",
      owners: [hoshino.id],
    });
    await expressInterest(hoshino, interestedIn);
    expect(await forJob(interestedIn)).toEqual([]);
    expect(await forJob(interestedIn, upperHoshino)).toEqual([]);
    const closing = await seedJob({ title: "Job to close" });
    const someone = await seedPerson();
    await expressInterest(someone, closing);
    expect(await forJob(closing)).toHaveLength(1);
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, closing));
    expect(await forJob(closing)).toEqual([]);
    expect(await forJob(randomUUID())).toEqual([]);
    expect(await forJob("garbage")).toEqual([]);
  });
});

describe("countRoomPeopleByJob matches the board count to the room band row count (D-132)", () => {
  const countBoard = (jobId: string, viewer: Person = hoshino) =>
    countRoomPeopleByJob(t.db, context(), {
      jobIds: [jobId],
      viewerPersonId: viewer.id,
      now: NOW,
    });
  const countBadge = (jobId: string, viewer: Person = hoshino) =>
    withTransaction(t.db, (tx) =>
      countMatchedCandidatesForJobInTx(tx, context(), {
        jobId,
        viewerPersonId: viewer.id,
        now: NOW,
      }),
    );
  /** The company's proposal on a pair the engine served (ADR-0143's premise), the candidate silent. */
  async function proposeTo(person: Person, jobId: string): Promise<void> {
    await seedEngineExposure(t.db, context(), { personToken: person.subjectToken, jobId });
    await offer(person, jobId);
  }

  it("AC1: one active card and one waiting proposal give board count two but one matched candidate and badge entry", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const drawn = await seedPerson("Card");
    await seedCard(drawn.id, jobId);
    const waiting = await seedPerson("Awaiting answer");
    await proposeTo(waiting, jobId);

    expect(await countBoard(jobId)).toEqual(new Map([[jobId, 2]]));
    expect((await forJob(jobId)).map((entry) => entry.personId)).toEqual([drawn.id]);
    expect(await countBadge(jobId)).toBe(1);
  });

  it("AC2: excludes mutual, active, ended and erased proposal recipients while retaining the viewer when a colleague proposed", async () => {
    const jobId = await seedJob({ owners: [hoshino.id, sato.id] });
    const waiting = await seedPerson("Awaiting answer");
    await proposeTo(waiting, jobId);
    const mutual = await seedPerson("Mutual");
    await proposeTo(mutual, jobId);
    await expressInterest(mutual, jobId);
    const inPipeline = await seedPerson("In selection");
    await proposeTo(inPipeline, jobId);
    await openCandidacyForTest(t.db, { personId: inPipeline.id, jobId });
    // An ended candidacy is still a pipeline board row, which the band excludes.
    const ended = await seedPerson("Selection ended");
    await proposeTo(ended, jobId);
    await openCandidacyForTest(t.db, { personId: ended.id, jobId });
    await t.db
      .update(candidacies)
      .set({ state: "withdrawn" })
      .where(eq(candidacies.personId, ended.id));
    const erased = await seedPerson("Erased");
    await proposeTo(erased, jobId);
    await t.db.delete(persons).where(eq(persons.id, erased.id));
    // A proposal to a colleague: the band's second arm has no viewer clause,
    // so it is a row on every viewer's band — the proposed colleague's own
    // included — and the board counts it for every viewer too.
    await proposeTo(sato, jobId);

    expect(await countBoard(jobId)).toEqual(new Map([[jobId, 2]]));
    expect(await countBoard(jobId, sato)).toEqual(new Map([[jobId, 2]]));
    expect(await countBadge(jobId)).toBe(0);
  });

  it("AC6: sums visible matches and nonmutual offers without deleted candidates, candidacies or active cards, including offers to the viewer", async () => {
    const jobId = await seedJob({ owners: [hoshino.id, sato.id] });
    const drawn = await seedPerson("Card");
    await seedCard(drawn.id, jobId);
    const fromSearch = await seedPerson("Search");
    await expressInterest(fromSearch, jobId);
    const waiting = await seedPerson("Awaiting answer");
    await proposeTo(waiting, jobId);
    const mutual = await seedPerson("Mutual");
    await proposeTo(mutual, jobId);
    await expressInterest(mutual, jobId);
    const inPipeline = await seedPerson("In selection");
    await proposeTo(inPipeline, jobId);
    await openCandidacyForTest(t.db, { personId: inPipeline.id, jobId });
    const ended = await seedPerson("Selection ended");
    await proposeTo(ended, jobId);
    await openCandidacyForTest(t.db, { personId: ended.id, jobId });
    await t.db
      .update(candidacies)
      .set({ state: "withdrawn" })
      .where(eq(candidacies.personId, ended.id));
    const erased = await seedPerson("Erased");
    await proposeTo(erased, jobId);
    await t.db.delete(persons).where(eq(persons.id, erased.id));
    // A colleague's proposal to a staff member who reads this job too.
    await proposeTo(sato, jobId);
    // A live pass beside a standing proposal, and a proposal the candidate
    // passed: the band reads no decline and neither pair is mutual, so both
    // stay its rows.
    const passedBeside = await seedPerson("Decline and proposal");
    await proposeTo(passedBeside, jobId);
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: passedBeside.id,
        seat: { kind: "job", jobId },
        kind: "match_passed",
      }),
    );
    const candidatePassed = await seedPerson("Candidate declines");
    await proposeTo(candidatePassed, jobId);
    await recordInterest(t.db, context(), {
      actorToken: candidatePassed.subjectToken,
      direction: "person_to_job",
      kind: "passed",
      personToken: candidatePassed.subjectToken,
      jobId,
      occurredAt: new Date(NOW.getTime() + 60_000),
    });

    // The band's own set: `loadRoomKnownPeople`'s predicate over the same
    // read, minus the room loader's exclusions — the matched rows and every
    // pipeline board row (a candidacy in any state). No viewer clause.
    const boardTokens = new Set(
      (
        await t.db
          .select({ personToken: persons.subjectToken })
          .from(candidacies)
          .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
          .innerJoin(persons, eq(persons.id, candidacies.personId))
          .where(eq(requisitions.jobId, jobId))
      ).map((row) => row.personToken),
    );
    expect(boardTokens).toEqual(new Set([inPipeline.subjectToken, ended.subjectToken]));
    for (const viewer of [hoshino, sato]) {
      const matched = await forJob(jobId, viewer);
      const matchedTokens = new Set(matched.map((entry) => entry.personToken));
      const known = (
        await listJobInterests(t.db, context(), { side: "staff", personId: viewer.id }, jobId)
      ).filter(
        (entry) =>
          !entry.mutual &&
          entry.employer.strong === "offered" &&
          !matchedTokens.has(entry.personToken) &&
          entry.person !== null &&
          !boardTokens.has(entry.personToken),
      );
      expect(matched.map((entry) => entry.personId)).toEqual([drawn.id, fromSearch.id]);
      expect(new Set(known.map((entry) => entry.personToken))).toEqual(
        new Set([
          waiting.subjectToken,
          sato.subjectToken,
          passedBeside.subjectToken,
          candidatePassed.subjectToken,
        ]),
      );
      expect(await countBoard(jobId, viewer)).toEqual(
        new Map([[jobId, matched.length + known.length]]),
      );
    }
  });
});

describe("the addressees — the job's owners, jobs alternated (AC3)", () => {
  it("both assignees share the card, unrelated staff and reviewers see none, unassigned jobs appear only by job and two jobs alternate", async () => {
    const shared = await seedJob({ title: "Shared", owners: [hoshino.id, sato.id] });
    const mine = await seedJob({ title: "Hoshino only", owners: [hoshino.id] });
    const orphan = await seedJob({ title: "No assignee" });
    const s1 = await seedPerson("Joint One");
    const s2 = await seedPerson("Joint Two");
    const m1 = await seedPerson("Hoshino One");
    const o1 = await seedPerson("Unassigned One");
    const sharedCard1 = await seedCard(s1.id, shared, { position: 0 });
    const sharedCard2 = await seedCard(s2.id, shared, { position: 1 });
    const mineCard = await seedCard(m1.id, mine);
    await seedCard(o1.id, orphan);

    const staff = (personId: string) =>
      listMatchedCandidatesForStaff(t.db, context(), {
        personId,
        surface: MATCHED_CANDIDATES_SURFACES.decisions,
        now: NOW,
      });
    expect((await staff(hoshino.id)).map((entry) => entry.ref)).toEqual([
      sharedCard1,
      mineCard,
      sharedCard2,
    ]);
    expect((await staff(sato.id)).map((entry) => entry.ref)).toEqual([sharedCard1, sharedCard2]);
    expect(await staff(eve.id)).toEqual([]);
    expect(await staff(randomUUID())).toEqual([]);
    expect((await forJob(orphan)).map((entry) => entry.personId)).toEqual([o1.id]);
    const count = (personId: string) =>
      withTransaction(t.db, (tx) =>
        countMatchedCandidatesForStaffInTx(tx, context(), { personId, now: NOW }),
      );
    expect([await count(hoshino.id), await count(sato.id), await count(eve.id)]).toEqual([3, 2, 0]);
  });
});

describe("passMatchedCandidate and undoPassMatchedCandidate (AC8, AC9, AC14)", () => {
  it("records match_passed without reason, interest or notification, hides both views and restores them through a release row", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const person = await seedPerson();
    await seedCard(person.id, jobId);
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toHaveLength(1);

    // The person named in upper case is the same pair, on the card's arm as on the interest's below.
    const passed = await passMatchedCandidate(t.db, context(), {
      jobId,
      personId: person.id.toUpperCase(),
      decidedBy: hoshino.id,
      now: NOW,
    });
    expect(passed).not.toBeNull();
    const [row] = await t.db.select().from(matchDeclines);
    expect(row).toMatchObject({
      kind: "match_passed",
      jobId,
      agreementId: null,
      note: null,
      resumeAt: null,
      decidedBy: hoshino.id,
      releasedAt: null,
    });
    expect(row?.id).toBe(passed?.declineId);
    expect(await t.db.select().from(interests)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    // Gone from the company's set and from the candidate's round; the card row stays open.
    expect(await forJob(jobId)).toEqual([]);
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toEqual([]);
    expect(first(await t.db.select().from(matchCards)).answeredAt).toBeNull();

    // A second pass finds nothing standing.
    expect(
      await passMatchedCandidate(t.db, context(), {
        jobId,
        personId: person.id,
        decidedBy: hoshino.id,
        now: NOW,
      }),
    ).toBeNull();

    expect(
      await undoPassMatchedCandidate(t.db, context(), {
        jobId,
        personId: person.id,
        releasedBy: hoshino.id,
      }),
    ).toBe(true);
    const [released] = await t.db.select().from(matchDeclines);
    expect(released?.releasedAt).not.toBeNull();
    expect(released?.releasedBy).toBe(hoshino.id);
    expect((await forJob(jobId)).map((entry) => entry.personId)).toEqual([person.id]);
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toHaveLength(1);
    expect(
      await undoPassMatchedCandidate(t.db, context(), {
        jobId,
        personId: person.id,
        releasedBy: hoshino.id,
      }),
    ).toBe(false);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("only authorized viewers can undo a restricted pass and unauthorized attempts behave like absent passes without writes", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const person = await seedPerson();
    await seedCard(person.id, jobId);
    await passMatchedCandidate(t.db, context(), {
      jobId,
      personId: person.id,
      decidedBy: hoshino.id,
      now: NOW,
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId,
      actorPersonId: hoshino.id,
      assigneeOnly: true,
    });
    const [passed] = await t.db.select().from(matchDeclines);

    expect(
      await undoPassMatchedCandidate(t.db, context(), {
        jobId,
        personId: person.id,
        releasedBy: sato.id,
      }),
    ).toBe(false);
    expect(await t.db.select().from(matchDeclines)).toEqual([passed]);
    expect(
      await undoPassMatchedCandidate(t.db, context(), {
        jobId,
        personId: person.id,
        releasedBy: hoshino.id,
      }),
    ).toBe(true);
  });

  it("allows passing search interest and returns null for inactive pairs or invalid IDs", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const person = await seedPerson();
    await expressInterest(person, jobId);
    // The person named in upper case is the same pair.
    expect(
      await passMatchedCandidate(t.db, context(), {
        jobId,
        personId: person.id.toUpperCase(),
        decidedBy: hoshino.id,
        now: NOW,
      }),
    ).not.toBeNull();
    expect(await forJob(jobId)).toEqual([]);
    const stranger = await seedPerson("Unrelated");
    expect(
      await passMatchedCandidate(t.db, context(), {
        jobId,
        personId: stranger.id,
        decidedBy: hoshino.id,
        now: NOW,
      }),
    ).toBeNull();
    expect(
      await passMatchedCandidate(t.db, context(), {
        jobId: "garbage",
        personId: person.id,
        decidedBy: hoshino.id,
      }),
    ).toBeNull();
  });

  it("rejects notes and agreement seats on match_passed", async () => {
    const jobId = await seedJob();
    const person = await seedPerson();
    await expect(
      withTransaction(t.db, (tx) =>
        registerMatchDeclineCore(tx, context(), {
          personId: person.id,
          seat: { kind: "job", jobId },
          kind: "match_passed",
          note: "Reason",
        }),
      ),
    ).rejects.toThrow(RangeError);
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
  });
});

describe("proposeFromMatchedCandidate — the picker's outcomes (AC7)", () => {
  async function standingPair(): Promise<{ jobId: string; other: string; person: Person }> {
    const jobId = await seedJob({ title: "Current job", owners: [hoshino.id] });
    const other = await seedJob({ title: "Different job", owners: [hoshino.id] });
    const person = await seedPerson();
    await seedCard(person.id, jobId);
    // The face that drew the card formed the pair (the exposure log).
    expect(await forJob(jobId)).toHaveLength(1);
    return { jobId, other, person };
  }
  const propose = (input: {
    person: Person;
    jobIds: string[];
    matchedJobId: string;
    terms?: boolean;
  }) =>
    proposeFromMatchedCandidate(t.db, context(), {
      actorToken: hoshino.subjectToken,
      personToken: input.person.subjectToken,
      jobIds: input.jobIds,
      ...(input.terms !== undefined && { terms: input.terms }),
      gpc: false,
      matchedJobId: input.matchedJobId,
      decidedBy: hoshino.id,
      occurredAt: NOW,
    });
  const offered = async () =>
    (await t.db.select().from(interests).where(eq(interests.kind, "offered"))).map(
      (row) => row.jobId,
    );

  afterEach(async () => {
    await restoreCommunityEdition();
  });

  it("proposing another preselected job notifies once after outer commit and exposes both pass and mutual rows to the hook", async () => {
    const { jobId, other, person } = await standingPair();
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: other,
      occurredAt: new Date(NOW.getTime() - DAY_MS),
    });
    // What the hook sees through its own pool at announcement time: the
    // pass and the outcome row are both visible only once the ONE outer
    // transaction has committed.
    const seen: Array<{ fact: PairMilestone; passes: number; outcomes: number }> = [];
    await registerPairMilestoneHooks([
      {
        id: "test-ee-reads-the-commit",
        run: async (fact) => {
          seen.push({
            fact,
            passes: (await t.db.select().from(matchDeclines)).length,
            outcomes: (await t.db.select().from(matchOutcomes)).length,
          });
        },
      },
    ]);
    const result = await propose({ person, jobIds: [other], matchedJobId: jobId });
    expect(result.jobs).toEqual([
      { jobId: other, interestId: expect.any(String), state: "mutual" },
    ]);
    expect(seen).toEqual([
      {
        fact: { organizationId, jobId: other, event: "mutual_opening" },
        passes: 1,
        outcomes: 1,
      },
    ]);
  });

  it("offering only the current job closes the company card without a pass and keeps the candidate card with its offer", async () => {
    const { jobId, person } = await standingPair();
    const result = await propose({ person, jobIds: [jobId], matchedJobId: jobId });
    expect(result.jobs).toEqual([{ jobId, interestId: expect.any(String), state: "waiting" }]);
    expect(await offered()).toEqual([jobId]);
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
    expect(await forJob(jobId)).toEqual([]);
    // The person's card keeps its place and carries the proposal.
    expect(
      (await listPersonMatchCards(t.db, { personId: person.id, now: NOW })).map((card) => [
        card.jobId,
        card.origin,
        card.proposalOfferedAt,
      ]),
    ).toEqual([[jobId, "round", NOW]]);
  });

  it("offering another job alone atomically passes the current match, hides its candidate card and records the new offer", async () => {
    const { jobId, other, person } = await standingPair();
    await propose({ person, jobIds: [other], matchedJobId: jobId });
    expect(await offered()).toEqual([other]);
    const [pass] = await t.db.select().from(matchDeclines);
    expect(pass).toMatchObject({ kind: "match_passed", jobId, decidedBy: hoshino.id });
    expect(await forJob(jobId)).toEqual([]);
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toEqual([]);
  });

  it("offering the current and another job creates one offer per job without match_passed", async () => {
    const { jobId, other, person } = await standingPair();
    await propose({ person, jobIds: [jobId, other], matchedJobId: jobId });
    expect((await offered()).sort()).toEqual([jobId, other].sort());
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
  });

  it("proposing independent terms alone records match_passed and an agreement proposal", async () => {
    const { jobId, person } = await standingPair();
    const calls = await recordSelectionCommits(onTestFinished);
    const result = await propose({ person, jobIds: [], matchedJobId: jobId, terms: true });
    expect(calls).toMatchObject([
      {
        event: "terms_proposed",
        personId: person.id,
        organizationId,
        agreementId: result.terms?.agreementId,
      },
    ]);
    expect(result.terms).toEqual({ agreementId: expect.any(String), state: "waiting" });
    expect(await offered()).toEqual([]);
    expect(await t.db.select().from(agreements)).toHaveLength(1);
    expect(first(await t.db.select().from(matchDeclines))).toMatchObject({
      kind: "match_passed",
      jobId,
    });
  });

  it("sending for an inactive pair creates only the proposal even with another hidden job ID or an unmatched candidate", async () => {
    const { jobId, other, person } = await standingPair();
    const third = await seedJob({ title: "Third job", owners: [hoshino.id] });
    // The form names a job the pair never stood on: nothing is lowered there,
    // and the card on its own job keeps standing.
    await propose({ person, jobIds: [third], matchedJobId: other });
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
    expect(await offered()).toEqual([third]);
    expect(await forJob(jobId)).toHaveLength(1);
    // A person the engine never drew for the named job (interested in another
    // job from search — visible to the organization through that): no pass.
    const fromSearch = await seedPerson("From search");
    await expressInterest(fromSearch, other);
    await propose({ person: fromSearch, jobIds: [other], matchedJobId: jobId });
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
    expect((await offered()).sort()).toEqual([other, third].sort());
  });

  it("proposal failure also rolls back the pass", async () => {
    const { jobId, person } = await standingPair();
    const draft = await seedJob({ title: "Draft job posting", published: false });
    await expect(propose({ person, jobIds: [draft], matchedJobId: jobId })).rejects.toThrow(
      InterestRefusedError,
    );
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
    expect(await offered()).toEqual([]);
    expect(await forJob(jobId)).toHaveLength(1);
  });
});

describe("exposure — one row per engine-origin row per face (AC12)", () => {
  it("records exposures only for engine rows on the band, home, decisions and MCP and skips search, delivered interest and counts", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const drawn = await seedPerson("Submitter");
    const arrived = await seedPerson("Interested");
    const fromSearch = await seedPerson("Search");
    await seedCard(drawn.id, jobId);
    await seedCard(arrived.id, jobId);
    await expressInterest(arrived, jobId);
    await expressInterest(fromSearch, jobId);
    const rows = async () =>
      (
        await t.db
          .select({
            surface: impressions.surface,
            itemRef: impressions.itemRef,
            context: impressions.context,
          })
          .from(impressions)
      ).map((row) => [row.surface, row.itemRef, (row.context as { jobId?: string }).jobId]);

    await forJob(jobId);
    expect(await rows()).toEqual([[MATCHED_CANDIDATES_SURFACES.room, drawn.subjectToken, jobId]]);
    await listMatchedCandidatesForStaff(t.db, context(), {
      personId: hoshino.id,
      surface: MATCHED_CANDIDATES_SURFACES.decisions,
      now: NOW,
    });
    await listMatchedCandidatesForJob(t.db, context(), {
      jobId,
      viewerPersonId: hoshino.id,
      surface: MATCHED_CANDIDATES_SURFACES.mcp,
      now: NOW,
    });
    await countRoomPeopleByJob(t.db, context(), {
      jobIds: [jobId],
      viewerPersonId: hoshino.id,
      now: NOW,
    });
    expect(await rows()).toEqual([
      [MATCHED_CANDIDATES_SURFACES.room, drawn.subjectToken, jobId],
      [MATCHED_CANDIDATES_SURFACES.decisions, drawn.subjectToken, jobId],
      [MATCHED_CANDIDATES_SURFACES.mcp, drawn.subjectToken, jobId],
    ]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("search and delivered interest trigger neither impressions nor rejudging on render and enter scans through interest", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const arrived = await seedPerson("Interested");
    const fromSearch = await seedPerson("Search");
    await seedCard(arrived.id, jobId);
    await expressInterest(arrived, jobId);
    await expressInterest(fromSearch, jobId);
    // The candidates' own `interested` verbs re-judge the job — clear
    // so only what the company's faces enqueue remains.
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    expect((await forJob(jobId)).map((entry) => entry.personId).sort()).toEqual(
      [arrived.id, fromSearch.id].sort(),
    );
    await listMatchedCandidatesForStaff(t.db, context(), {
      personId: hoshino.id,
      surface: MATCHED_CANDIDATES_SURFACES.decisions,
      now: NOW,
    });
    await listMatchedCandidatesForJob(t.db, context(), {
      jobId,
      viewerPersonId: hoshino.id,
      surface: MATCHED_CANDIDATES_SURFACES.mcp,
      now: NOW,
    });

    expect(await t.db.select().from(impressions)).toHaveLength(0);
    const pending = await t.db.execute(
      sql`SELECT j.id
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}`,
    );
    expect(pending.rows).toHaveLength(0);
    expect(
      await listRecentMatchExposurePairs(t.db, context(), {
        surfaces: FIT_EXPOSURE_SURFACES,
        since: new Date(NOW.getTime() - DAY_MS),
        limit: 10,
      }),
    ).toEqual([]);
    expect(
      (await listInterestedPairsForOrganization(t.db, context(), { limit: 10, now: NOW }))
        .map((pair) => pair.personId)
        .sort(),
    ).toEqual([arrived.id, fromSearch.id].sort());
    // An empty surface set reads no pair — never "every surface".
    const drawnJob = await seedJob({ owners: [hoshino.id] });
    await seedCard((await seedPerson("Submitter")).id, drawnJob);
    await forJob(drawnJob);
    const window = { since: new Date(NOW.getTime() - DAY_MS), limit: 10 };
    expect(
      await listRecentMatchExposurePairs(t.db, context(), {
        surfaces: FIT_EXPOSURE_SURFACES,
        ...window,
      }),
    ).toHaveLength(1);
    expect(
      await listRecentMatchExposurePairs(t.db, context(), { surfaces: [], ...window }),
    ).toEqual([]);
  });

  it("suppresses repeated reads within the window including fifteen-second refreshes and records only the displayed slice after expiry", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const first = await seedPerson("First person");
    const second = await seedPerson("Second person");
    await seedCard(first.id, jobId, { position: 0 });
    await seedCard(second.id, jobId, { position: 1 });
    const rows = async () =>
      (await t.db.select({ itemRef: impressions.itemRef }).from(impressions)).map(
        (row) => row.itemRef,
      );
    const read = (now: Date) =>
      listMatchedCandidatesForJob(t.db, context(), {
        jobId,
        viewerPersonId: hoshino.id,
        surface: MATCHED_CANDIDATES_SURFACES.room,
        now,
      });
    // The page selector: only the slice the face shows is logged.
    await listMatchedCandidatesForJob(t.db, context(), {
      jobId,
      viewerPersonId: hoshino.id,
      surface: MATCHED_CANDIDATES_SURFACES.room,
      now: NOW,
      shown: (entries) => entries.slice(0, 1),
    });
    expect(await rows()).toEqual([first.subjectToken]);
    // The whole set inside the window: the first row is a heartbeat, the second a draw.
    await read(new Date(NOW.getTime() + 15_000));
    expect(await rows()).toEqual([first.subjectToken, second.subjectToken]);
    await read(new Date(NOW.getTime() + 30_000));
    expect(await rows()).toHaveLength(2);
    // Past the window (from the second row's own instant too): a new draw.
    const pastWindowTime = NOW.getTime() + MATCHED_EXPOSURE_REPEAT_WINDOW_MS + 16_000;
    await read(new Date(pastWindowTime));
    expect(await rows()).toHaveLength(4);
  });
});

describe("employers receive interest after the pair assessment is stored", () => {
  const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);
  /** A job the scan can judge: an effective brief with a criterion. */
  async function seedJudgeableJob(options: { owners?: string[] } = {}): Promise<string> {
    const jobId = await seedJob({ owners: options.owners ?? [hoshino.id] });
    await saveJobBrief(t.db, context(), {
      jobId,
      brief: {
        meetCriteria: "Meet candidates who can explain design decisions",
        declineCriteria: null,
      },
    });
    return jobId;
  }
  /** The row the re-judge writes — the same write, without the model (the jobs package walks the chain). */
  const writeReport = (jobId: string, personId: string) =>
    upsertJobFitReport(t.db, context(), {
      jobId,
      personId,
      payload: {
        briefVersion: 1,
        profileVersion: null,
        disclosureLevel: "anonymous",
        judgments: [
          {
            criterionId: "meet-1",
            verdict: "supports",
            evidence: { text: "One sentence of evidence." },
          },
        ],
        reading: "positive",
      },
      inputDigest: "fit-digest",
      modelId: "test-model",
      generatedAt: NOW,
    });
  const forJobAt = (jobId: string, now: Date) =>
    listMatchedCandidatesForJob(t.db, context(), {
      jobId,
      viewerPersonId: hoshino.id,
      surface: MATCHED_CANDIDATES_SURFACES.room,
      now,
    });
  const forStaffAt = (now: Date) =>
    listMatchedCandidatesForStaff(t.db, context(), {
      personId: hoshino.id,
      surface: MATCHED_CANDIDATES_SURFACES.decisions,
      now,
    });
  const staffCountAt = (now: Date) =>
    withTransaction(t.db, (tx) =>
      countMatchedCandidatesForStaffInTx(tx, context(), { personId: hoshino.id, now }),
    );
  const roomCountAt = async (jobId: string, now: Date) =>
    (
      await countRoomPeopleByJob(t.db, context(), {
        jobIds: [jobId],
        viewerPersonId: hoshino.id,
        now,
      })
    ).get(jobId);

  it("AC11: search interest enters the ledger immediately but appears with its timestamp and increments the count only after assessment", async () => {
    const jobId = await seedJudgeableJob();
    const person = await seedPerson("Hana Search");
    const interestId = await expressInterest(person, jobId, { note: "To your company.", at: NOW });

    expect(await forJobAt(jobId, at(1_000))).toEqual([]);
    expect(await forStaffAt(at(1_000))).toEqual([]);
    expect(await staffCountAt(at(1_000))).toBe(0);
    expect(await roomCountAt(jobId, at(1_000))).toBe(0);
    // The ledger's own read is not the delivery: the fact stands from the moment it was written.
    expect(
      (await listJobInterests(t.db, context(), { side: "staff", personId: hoshino.id }, jobId)).map(
        (entry) => entry.personToken,
      ),
    ).toEqual([person.subjectToken]);

    await writeReport(jobId, person.id);

    const [row] = await forJobAt(jobId, at(2_000));
    expect(row).toMatchObject({
      ref: interestId,
      personId: person.id,
      origin: { kind: "expressed_interest", at: NOW },
      waitingSince: NOW,
      interestArrivedAt: null,
      note: "To your company.",
    });
    expect((await forStaffAt(at(2_000))).map((entry) => entry.ref)).toEqual([interestId]);
    expect(await staffCountAt(at(2_000))).toBe(1);
    expect(await roomCountAt(jobId, at(2_000))).toBe(1);
  });

  it("AC12: pending engine cards keep their original key and time without a note until assessment changes the key and adds interest details in place while candidates see no card", async () => {
    const jobId = await seedJudgeableJob();
    const strong = await seedPerson("Strong");
    const weak = await seedPerson("Weak");
    const drawnAt = at(-3 * DAY_MS);
    const strongCard = await seedCard(strong.id, jobId, { position: 0, drawnAt });
    const weakCard = await seedCard(weak.id, jobId, { position: 1, drawnAt });
    await rankPersons(jobId, [strong.id, weak.id]);
    const interestId = await expressInterest(strong, jobId, { note: "Absolutely.", at: NOW });

    // The candidate's card is answered on the spot…
    expect(await listPersonMatchCards(t.db, { personId: strong.id, now: at(1_000) })).toEqual([]);
    // …while the company still sees the open card, in its place, with nothing on it.
    const held = await forJobAt(jobId, at(1_000));
    expect(held.map((entry) => [entry.ref, entry.personId])).toEqual([
      [strongCard, strong.id],
      [weakCard, weak.id],
    ]);
    expect(held[0]).toMatchObject({
      origin: { kind: "matched", at: drawnAt },
      waitingSince: drawnAt,
      interestArrivedAt: null,
      note: null,
    });
    expect(await staffCountAt(at(1_000))).toBe(2);
    // On a job that stopped recruiting, the person who answered stays and the open card leaves.
    await setRecruitmentForTest(t.db, { organizationId, jobId }, "on_hold");
    expect((await forJobAt(jobId, at(1_000))).map((entry) => entry.ref)).toEqual([strongCard]);
    await setRecruitmentForTest(t.db, { organizationId, jobId }, "open");

    await writeReport(jobId, strong.id);

    const delivered = await forJobAt(jobId, at(2_000));
    expect(delivered.map((entry) => [entry.ref, entry.personId])).toEqual([
      [interestId, strong.id],
      [weakCard, weak.id],
    ]);
    expect(delivered[0]).toMatchObject({
      origin: { kind: "matched", at: drawnAt },
      waitingSince: NOW,
      interestArrivedAt: NOW,
      note: "Absolutely.",
    });
    expect(await staffCountAt(at(2_000))).toBe(2);
  });

  it("drops only the unanswered person from the company's list while they are outside matching, and refuses a pass on them", async () => {
    const jobId = await seedJudgeableJob();
    const unanswered = await seedPerson("Unanswered");
    const delivered = await seedPerson("Delivered interest");
    const pending = await seedPerson("Pending interest");
    const people = [unanswered, delivered, pending];
    for (const [position, person] of people.entries()) {
      await seedCard(person.id, jobId, { position });
    }
    for (const person of [delivered, pending]) await expressInterest(person, jobId);
    await writeReport(jobId, delivered.id);
    const listed = async () =>
      (await forJobAt(jobId, at(1_000))).map((entry) => entry.personId).sort();
    const setIntentions = async (intentions: { mobility: string; sideJobDesire: string }) => {
      await t.db
        .update(persons)
        .set({ resume: sql`${persons.resume} || ${JSON.stringify(intentions)}::jsonb` })
        .where(
          inArray(
            persons.id,
            people.map((person) => person.id),
          ),
        );
    };
    const everyone = people.map((person) => person.id).sort();
    expect(await listed()).toEqual(everyone);

    await setIntentions({ mobility: "not_looking", sideJobDesire: "not_open" });

    expect(await listed()).toEqual([delivered.id, pending.id].sort());
    expect(await staffCountAt(at(1_000))).toBe(2);
    expect(await roomCountAt(jobId, at(1_000))).toBe(2);
    expect(
      await passMatchedCandidate(t.db, context(), {
        jobId,
        personId: unanswered.id,
        decidedBy: hoshino.id,
        now: at(1_000),
      }),
    ).toBeNull();
    expect(await t.db.select().from(matchDeclines)).toEqual([]);

    await setIntentions({ mobility: "actively_looking", sideJobDesire: "not_open" });
    expect(await listed()).toEqual(everyone);
  });

  it("AC13 and AC16: delivers immediately without a staff brief or with an existing assessment", async () => {
    const noBriefJob = await seedJob({ owners: [hoshino.id] });
    const judgedJob = await seedJudgeableJob();
    const fromSearch = await seedPerson("Hana Search");
    const judgedBefore = await seedPerson("Assessed through exposure");
    await seedCard(judgedBefore.id, judgedJob);
    await writeReport(judgedJob, judgedBefore.id);
    const searchInterest = await expressInterest(fromSearch, noBriefJob, { at: NOW });
    const cardInterest = await expressInterest(judgedBefore, judgedJob, {
      note: "Yes.",
      at: NOW,
    });

    expect((await forJobAt(noBriefJob, at(1_000))).map((entry) => entry.ref)).toEqual([
      searchInterest,
    ]);
    const [judged] = await forJobAt(judgedJob, at(1_000));
    expect(judged).toMatchObject({ ref: cardInterest, interestArrivedAt: NOW, note: "Yes." });
    expect(await staffCountAt(at(1_000))).toBe(2);
  });

  it("AC14: releases pending interest after ten minutes even without an assessment", async () => {
    const jobId = await seedJudgeableJob();
    const person = await seedPerson("Hana Search");
    const interestId = await expressInterest(person, jobId, { at: NOW });

    expect(await forJobAt(jobId, at(INTEREST_DELIVERY_HOLD_MS - 1))).toEqual([]);
    expect(await staffCountAt(at(INTEREST_DELIVERY_HOLD_MS - 1))).toBe(0);
    expect(
      (await forJobAt(jobId, at(INTEREST_DELIVERY_HOLD_MS))).map((entry) => entry.ref),
    ).toEqual([interestId]);
    expect(await staffCountAt(at(INTEREST_DELIVERY_HOLD_MS))).toBe(1);
  });

  it("AC15: interest in a proposed card creates mutuality without any pending employer view", async () => {
    const jobId = await seedJudgeableJob();
    const person = await seedPerson("Mutual");
    await seedCard(person.id, jobId);
    // The proposal's premise: the company has seen the pair (the band drew the card).
    await forJobAt(jobId, at(-120_000));
    await offer(person, jobId, at(-60_000));
    const result = await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId,
      occurredAt: NOW,
    });

    expect(result.state.mutual).toBe(true);
    expect(result.openedThread).toBeDefined();
    expect(await forJobAt(jobId, at(1_000))).toEqual([]);
    expect(await forJobAt(jobId, at(INTEREST_DELIVERY_HOLD_MS + 1_000))).toEqual([]);
    expect(await staffCountAt(at(1_000))).toBe(0);
  });

  it("AC17: exposes pending engine cards only, excluding pending search and both delivered origins", async () => {
    const jobId = await seedJudgeableJob();
    const drawn = await seedPerson("Card");
    const fromSearch = await seedPerson("Search");
    await seedCard(drawn.id, jobId);
    await expressInterest(drawn, jobId, { at: NOW });
    await expressInterest(fromSearch, jobId, { at: NOW });
    const rows = async () =>
      (await t.db.select({ itemRef: impressions.itemRef }).from(impressions)).map(
        (row) => row.itemRef,
      );

    await forJobAt(jobId, at(1_000));
    expect(await rows()).toEqual([drawn.subjectToken]);

    await writeReport(jobId, drawn.id);
    await writeReport(jobId, fromSearch.id);
    expect(
      (await forJobAt(jobId, at(MATCHED_EXPOSURE_REPEAT_WINDOW_MS + 2_000))).map(
        (entry) => entry.personId,
      ),
    ).toEqual([drawn.id, fromSearch.id]);
    expect(await rows()).toEqual([drawn.subjectToken]);
  });

  it("AC18: interest withdrawn while pending stays invisible even after assessment", async () => {
    const jobId = await seedJudgeableJob();
    const person = await seedPerson("Hana Search");
    await expressInterest(person, jobId, { at: NOW });
    // Held: the company's face reads nothing before the withdrawal…
    expect(await forJobAt(jobId, at(1_000))).toEqual([]);
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "withdrawn",
      personToken: person.subjectToken,
      jobId,
      occurredAt: at(5_000),
    });

    // …and nothing after it, whatever the clock or the report table says.
    expect(await forJobAt(jobId, at(6_000))).toEqual([]);
    await writeReport(jobId, person.id);
    expect(await forJobAt(jobId, at(7_000))).toEqual([]);
    expect(await forJobAt(jobId, at(INTEREST_DELIVERY_HOLD_MS + 1_000))).toEqual([]);
    expect(await staffCountAt(at(INTEREST_DELIVERY_HOLD_MS + 1_000))).toBe(0);
  });
});

describe("a job that stopped recruiting", () => {
  it("hides the unanswered card from the company and keeps the person who said interested, whom it can pass on or propose another job to", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const other = await seedJob({ title: "Another role", owners: [hoshino.id] });
    const unanswered = await seedPerson("Unanswered");
    const passed = await seedPerson("Interested, then passed on");
    const proposed = await seedPerson("Interested, then proposed another job");
    await seedCard(unanswered.id, jobId);
    for (const person of [passed, proposed]) await expressInterest(person, jobId);
    const people = async () => (await forJob(jobId)).map((entry) => entry.personId).sort();
    const interested = [passed.id, proposed.id].sort();
    const everyone = [unanswered.id, ...interested].sort();
    expect(await people()).toEqual(everyone);

    for (const state of STOPPED_STATES) {
      await setRecruitmentForTest(t.db, { organizationId, jobId }, state);
      expect(await people(), state).toEqual(interested);
    }

    await proposeFromMatchedCandidate(t.db, context(), {
      actorToken: hoshino.subjectToken,
      personToken: proposed.subjectToken,
      jobIds: [other],
      matchedJobId: jobId,
      decidedBy: hoshino.id,
      occurredAt: NOW,
    });
    expect(await people()).toEqual([passed.id]);
    await passMatchedCandidate(t.db, context(), {
      jobId,
      personId: passed.id,
      decidedBy: hoshino.id,
      now: NOW,
    });
    expect(await people()).toEqual([]);

    await setRecruitmentForTest(t.db, { organizationId, jobId }, "open");
    expect(await people()).toEqual([unanswered.id]);
  });
});
