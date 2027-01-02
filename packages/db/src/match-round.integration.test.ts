import { randomUUID } from "node:crypto";
import {
  type CandidateProfile,
  JOB_POSTING_VERSION,
  type JobPosting,
  MATCH_NOTE_DRAFT_TASK,
  matchNoteDraftJobKey,
  type MatchRankingRowInput,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordAgentActivityEventsIfNew } from "./agent-activity";
import { passMatchCard, recordInterest } from "./interests";
import {
  answerMatchCard,
  listStandingMatchCards,
  listStandingMatchCardsForJob,
  MATCH_CARD_STANDING_DAYS,
  sweepStandingMatchCards,
} from "./match-cards";
import { replaceMatchRankings } from "./match-rankings";
import {
  MATCH_LEDGER_ORDER_RANKER,
  MATCH_ROUND_SIZE,
  MATCH_ROUND_SURFACE,
  readOrDrawMatchRound,
} from "./match-round";
import {
  impressions,
  jobs,
  matchCards,
  notificationDeliveries,
  organizations,
  type Person,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  seedEngineExposure,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "./testing/harness";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-09-17T03:00:00Z"); // clock-free: all reads and writes below receive NOW
const ONBOARDED = new Date("2026-08-01T00:00:00Z");
/** Ledger instants: the n-th matched job was recorded n minutes after this. */
const LEDGER_START = new Date("2026-09-10T16:00:00Z");

/** The candidate's desired location and salary; the posting that `seedJob` writes meets both. */
const DESIRES = {
  desiredLocations: ["JP-13"],
  desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" as const }],
};

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

async function seedOrganization(name: string): Promise<string> {
  return first(await t.db.insert(organizations).values({ name }).returning()).id;
}

async function seedPerson(
  overrides: {
    name?: string;
    mobility?: string | null;
    /** The stored side-job interest; absent leaves the axis unset. */
    sideJobDesire?: "open" | "not_open";
    desires?: Record<string, unknown>;
    work?: unknown[];
  } = {},
): Promise<Person> {
  const name = overrides.name ?? "Taro Candidate";
  const resume: Record<string, unknown> = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name },
    work: overrides.work ?? [{ name: "Current Employer Ltd.", position: "Engineer" }],
    ...(overrides.desires ?? DESIRES),
  };
  if (overrides.mobility !== null) resume.mobility = overrides.mobility ?? "actively_looking";
  if (overrides.sideJobDesire !== undefined) resume.sideJobDesire = overrides.sideJobDesire;
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as unknown as CandidateProfile, onboardedAt: ONBOARDED })
      .returning(),
  );
}

async function seedJob(
  organizationId: string,
  /** `sideWork` is the posting's side-work declaration; absent leaves it undeclared. */
  options: { title?: string; published?: boolean; sideWork?: boolean } = {},
): Promise<string> {
  const title = options.title ?? "SRE";
  return first(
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
          ...(options.sideWork !== undefined && {
            sideJobAcceptance: { available: options.sideWork },
          }),
        } as JobPosting,
        publishedAt: options.published === false ? null : new Date("2026-09-01T00:00:00Z"),
      })
      .returning(),
  ).id;
}

/** One `frame_matched` ledger row per (person, job), the n-th a minute after the previous. */
async function recordMatched(
  personId: string,
  pairs: readonly { organizationId: string; jobId: string }[],
): Promise<void> {
  let index = 0;
  for (const pair of pairs) {
    await recordAgentActivityEventsIfNew(t.db, { organizationId: pair.organizationId }, [
      {
        personId,
        kind: "frame_matched",
        jobId: pair.jobId,
        occurredAt: new Date(LEDGER_START.getTime() + index * 60_000),
        provenance: "inferred",
      },
    ]);
    index += 1;
  }
}

/** The person's stored forward ranking over `jobIds`, rank = array order. */
async function rankJobs(personId: string, jobIds: readonly string[]): Promise<void> {
  await replaceMatchRankings(
    t.db,
    { direction: "person_to_job", sourceId: personId },
    jobIds.map((jobId, rank) => ({
      counterpartId: jobId,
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

/** `count` matched jobs, each at its own company, ledger order = array order. */
async function seedMatchedJobs(
  personId: string,
  count: number,
): Promise<{ organizationId: string; jobId: string }[]> {
  const pairs: { organizationId: string; jobId: string }[] = [];
  for (let i = 0; i < count; i += 1) {
    const organizationId = await seedOrganization(`Company ${String(i).padStart(2, "0")}`);
    const jobId = await seedJob(organizationId, { title: `Job ${i}` });
    pairs.push({ organizationId, jobId });
  }
  await recordMatched(personId, pairs);
  return pairs;
}

/**
 * Matched jobs at one company each, ledger order = array order; each entry is
 * the job's side-work declaration (`undefined` = none).
 */
async function seedMatchedJobsBySideWork(
  personId: string,
  declarations: readonly (boolean | undefined)[],
): Promise<string[]> {
  const pairs: { organizationId: string; jobId: string }[] = [];
  for (const [i, sideWork] of declarations.entries()) {
    const organizationId = await seedOrganization(`Side Work Company ${i}`);
    pairs.push({ organizationId, jobId: await seedJob(organizationId, { sideWork }) });
  }
  await recordMatched(personId, pairs);
  return pairs.map((pair) => pair.jobId);
}

/** Store the two intentions as a preferences save does, without touching a card. */
async function setIntentions(
  personId: string,
  intentions: { mobility: string; sideJobDesire: "open" | "not_open" },
): Promise<void> {
  await t.db
    .update(persons)
    .set({
      resume: sql`${persons.resume} || ${JSON.stringify(intentions)}::jsonb`,
    })
    .where(eq(persons.id, personId));
}

async function noteDraftJobs(personId: string): Promise<number> {
  return Number(
    (
      await t.db.execute(
        sql`SELECT count(*)::int AS n
            FROM graphile_worker._private_jobs j
            JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
            WHERE tasks.identifier = ${MATCH_NOTE_DRAFT_TASK}
              AND j.key = ${matchNoteDraftJobKey(personId)}`,
      )
    ).rows[0]?.n,
  );
}

async function roundImpressions(): Promise<
  { itemRef: string; rank: number; rankerVersion: string }[]
> {
  return await t.db
    .select({
      itemRef: impressions.itemRef,
      rank: impressions.rank,
      rankerVersion: impressions.rankerVersion,
    })
    .from(impressions)
    .where(eq(impressions.surface, MATCH_ROUND_SURFACE))
    .orderBy(impressions.occurredAt, impressions.rank);
}

async function answerAll(personId: string, jobIds: readonly string[], at: Date): Promise<void> {
  for (const jobId of jobIds) {
    expect(await answerMatchCard(t.db, { personId, jobId, answer: "passed", now: at })).toBe(true);
  }
}

/**
 * The one question answered from a table of remaining places: a job in the
 * table is refused once the places the core holds on it reach the remainder;
 * a job outside it (uncapped) is never refused. Every question asked is kept.
 */
function placesLeft(remaining: Record<string, number>) {
  const asked: { organizationId: string; jobId: string; heldPlaces: number }[] = [];
  const isJobExcluded = async (organizationId: string, jobId: string, heldPlaces: number) => {
    asked.push({ organizationId, jobId, heldPlaces });
    const left = remaining[jobId];
    return left !== undefined && heldPlaces >= left;
  };
  return { isJobExcluded, asked };
}

describe("readOrDrawMatchRound — the draw (R3)", () => {
  it("first read returns twenty strongest cards and records twenty exposures without duplicating them on reread (AC1, AC7)", async () => {
    const person = await seedPerson();
    const pairs = await seedMatchedJobs(person.id, 30);
    // The ranking places the ledger's LAST job first, so rank order ≠ ledger order.
    const ranked = [...pairs].reverse().map((pair) => pair.jobId);
    await rankJobs(person.id, ranked);

    const read = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });

    expect(read.note).toBeNull();
    expect(read.cards).toHaveLength(MATCH_ROUND_SIZE);
    expect(read.cards.map((card) => card.jobId)).toEqual(ranked.slice(0, MATCH_ROUND_SIZE));
    expect(read.cards.every((card) => card.round === 1)).toBe(true);
    expect(read.cards.every((card) => card.drawnAt.getTime() === NOW.getTime())).toBe(true);
    expect(read.cards[0]?.companyName).toBe("Company 29");
    expect(read.cards[0]?.jobTitle).toBe("Job 29");
    const shown = await roundImpressions();
    expect(shown.map((row) => row.itemRef)).toEqual(ranked.slice(0, MATCH_ROUND_SIZE));
    expect(shown.map((row) => row.rank)).toEqual([...Array(MATCH_ROUND_SIZE).keys()]);
    expect(shown.every((row) => row.rankerVersion === "content-rrf-v1")).toBe(true);

    const again = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });
    expect(again.note).toBeNull();
    expect(again.cards.map((card) => card.id)).toEqual(read.cards.map((card) => card.id));
    expect(await roundImpressions()).toHaveLength(MATCH_ROUND_SIZE);
    expect(await t.db.select().from(matchCards)).toHaveLength(MATCH_ROUND_SIZE);
  });

  it("unranked jobs follow ranked jobs by oldest qualifying date and record ledger ordering (AC5)", async () => {
    const person = await seedPerson();
    const pairs = await seedMatchedJobs(person.id, 5);
    // Only the 4th and 2nd ledger jobs are ranked, in that order.
    const ranked = [pairs[3]?.jobId ?? "", pairs[1]?.jobId ?? ""];
    await rankJobs(person.id, ranked);

    const read = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });

    expect(read.cards.map((card) => card.jobId)).toEqual([
      ...ranked,
      pairs[0]?.jobId,
      pairs[2]?.jobId,
      pairs[4]?.jobId,
    ]);
    const shown = await roundImpressions();
    expect(shown.map((row) => row.rankerVersion)).toEqual([
      "content-rrf-v1",
      "content-rrf-v1",
      MATCH_LEDGER_ORDER_RANKER,
      MATCH_LEDGER_ORDER_RANKER,
      MATCH_LEDGER_ORDER_RANKER,
    ]);
  });

  it("includes only the stronger of two qualifying jobs at one company per round (AC5)", async () => {
    const person = await seedPerson();
    const organizationId = await seedOrganization("Two Jobs Company");
    const weaker = await seedJob(organizationId, { title: "Weaker option" });
    const stronger = await seedJob(organizationId, { title: "Stronger option" });
    const other = await seedOrganization("Different Company");
    const otherJob = await seedJob(other, { title: "Different job" });
    await recordMatched(person.id, [
      { organizationId, jobId: weaker },
      { organizationId, jobId: stronger },
      { organizationId: other, jobId: otherJob },
    ]);
    await rankJobs(person.id, [stronger, weaker, otherJob]);

    const read = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });

    expect(read.cards.map((card) => card.jobId)).toEqual([stronger, otherJob]);
  });

  it("answers shrink the round without refills and completion returns one summary before the next round (AC4)", async () => {
    const person = await seedPerson();
    const pairs = await seedMatchedJobs(person.id, 30);
    await rankJobs(
      person.id,
      pairs.map((pair) => pair.jobId),
    );
    const first20 = (await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW })).cards;
    expect(first20).toHaveLength(20);

    // One answer: 19 stand, nothing moves up.
    const firstJob = first20[0]?.jobId ?? "";
    expect(
      await answerMatchCard(t.db, {
        personId: person.id,
        jobId: firstJob,
        answer: "interested",
        now: NOW,
      }),
    ).toBe(true);
    const after1 = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });
    expect(after1.note).toBeNull();
    expect(after1.cards).toHaveLength(19);
    expect(after1.cards.some((card) => card.jobId === firstJob)).toBe(false);
    expect(await roundImpressions()).toHaveLength(20);

    // The last answer of the round: the next round (the 10 left) with the line.
    await answerAll(
      person.id,
      first20.slice(1).map((card) => card.jobId),
      NOW,
    );
    const later = new Date(NOW.getTime() + 60_000);
    const refill = await readOrDrawMatchRound(t.db, { personId: person.id, now: later });
    expect(refill.note).toEqual({ answered: 20, drawn: 10 });
    expect(refill.cards).toHaveLength(10);
    expect(refill.cards.every((card) => card.round === 2)).toBe(true);
    expect(refill.cards.map((card) => card.jobId)).toEqual(
      pairs.slice(20).map((pair) => pair.jobId),
    );
    expect(await roundImpressions()).toHaveLength(30);

    // The next read finds the round standing: no line.
    const again = await readOrDrawMatchRound(t.db, { personId: person.id, now: later });
    expect(again.note).toBeNull();
    expect(again.cards).toHaveLength(10);

    // The reserve runs dry: the line says so, nothing is drawn, nothing logged.
    await answerAll(
      person.id,
      refill.cards.map((card) => card.jobId),
      later,
    );
    const dry = await readOrDrawMatchRound(t.db, { personId: person.id, now: later });
    expect(dry).toEqual({ cards: [], note: { answered: 10, drawn: 0 } });
    expect(await roundImpressions()).toHaveLength(30);
  });

  it("checks active reservations per seat, serves a single remaining seat once, unlimited seats repeatedly and zero seats never (AC6)", async () => {
    const capped = await seedOrganization("Company With Capacity");
    const cappedJob = await seedJob(capped, { title: "One left" });
    const open = await seedOrganization("Company Without Capacity");
    const openJob = await seedJob(open, { title: "No slots" });
    const full = await seedOrganization("Exhausted Company");
    const fullJob = await seedJob(full, { title: "Zero left" });
    const pairs = [
      { organizationId: capped, jobId: cappedJob },
      { organizationId: open, jobId: openJob },
      { organizationId: full, jobId: fullJob },
    ];
    const one = await seedPerson({ name: "First person" });
    const two = await seedPerson({ name: "Second person" });
    await recordMatched(one.id, pairs);
    await recordMatched(two.id, pairs);
    const { isJobExcluded, asked } = placesLeft({ [cappedJob]: 1, [fullJob]: 0 });

    const first = await readOrDrawMatchRound(t.db, { personId: one.id, now: NOW, isJobExcluded });
    const second = await readOrDrawMatchRound(t.db, { personId: two.id, now: NOW, isJobExcluded });

    expect(first.cards.map((card) => card.jobId).sort()).toEqual([cappedJob, openJob].sort());
    expect(second.cards.map((card) => card.jobId)).toEqual([openJob]);
    // One question per reserve row, with the organization and the places the
    // core holds: none for the first person, one on the capped job (the first
    // person's standing card) for the second.
    expect(asked.filter((q) => q.jobId === cappedJob)).toEqual([
      { organizationId: capped, jobId: cappedJob, heldPlaces: 0 },
      { organizationId: capped, jobId: cappedJob, heldPlaces: 1 },
    ]);
    expect(asked.filter((q) => q.jobId === openJob).map((q) => q.heldPlaces)).toEqual([0, 1]);
    expect(asked.filter((q) => q.jobId === fullJob).map((q) => q.heldPlaces)).toEqual([0, 0]);
    expect(await listStandingMatchCardsForJob(t.db, { jobId: cappedJob, now: NOW })).toEqual([
      expect.objectContaining({ personId: one.id, round: 1 }),
    ]);
    expect(
      (await listStandingMatchCardsForJob(t.db, { jobId: openJob, now: NOW }))
        .map((card) => card.personId)
        .sort(),
    ).toEqual([one.id, two.id].sort());
  });

  it("the injected organization check excludes employers that paused new matches (R3)", async () => {
    const person = await seedPerson();
    const pairs = await seedMatchedJobs(person.id, 3);
    const paused = pairs[1]?.organizationId;

    const read = await readOrDrawMatchRound(t.db, {
      personId: person.id,
      now: NOW,
      isJobExcluded: async (organizationId) => organizationId === paused,
    });

    expect(read.cards.map((card) => card.jobId)).toEqual([pairs[0]?.jobId, pairs[2]?.jobId]);
  });

  it("without the injected capacity check even zero-remaining rows remain eligible (AC2)", async () => {
    const person = await seedPerson();
    const pairs = await seedMatchedJobs(person.id, 3);

    const read = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });

    expect(read.cards.map((card) => card.jobId)).toEqual(pairs.map((pair) => pair.jobId));
  });

  it("excludes closed jobs and companies with ongoing selection (R1)", async () => {
    const person = await seedPerson();
    const closedOrg = await seedOrganization("Closed Company");
    const closedJob = await seedJob(closedOrg, { published: false });
    const busyOrg = await seedOrganization("Active Company");
    const busyJob = await seedJob(busyOrg, { title: "Active job" });
    const busyOther = await seedJob(busyOrg, { title: "Another job at the same company" });
    const freeOrg = await seedOrganization("Available Company");
    const freeJob = await seedJob(freeOrg);
    await recordMatched(person.id, [
      { organizationId: closedOrg, jobId: closedJob },
      { organizationId: busyOrg, jobId: busyJob },
      { organizationId: busyOrg, jobId: busyOther },
      { organizationId: freeOrg, jobId: freeJob },
    ]);
    await openCandidacyForTest(t.db, { personId: person.id, jobId: busyJob });

    const read = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });

    expect(read.cards.map((card) => card.jobId)).toEqual([freeJob]);
  });

  it("writes nothing for inactive candidates or those missing locations or profile material (AC12)", async () => {
    const dormant = await seedPerson({ name: "No change", mobility: "not_looking" });
    const unchosen = await seedPerson({ name: "No intention chosen", mobility: null });
    const noPlace = await seedPerson({
      name: "No location",
      desires: { ...DESIRES, desiredLocations: [] },
    });
    const noMaterial = await seedPerson({ name: "No material", work: [] });
    for (const person of [dormant, unchosen, noPlace, noMaterial]) {
      await seedMatchedJobs(person.id, 2);
      expect(await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW })).toEqual({
        cards: [],
        note: null,
      });
    }
    expect(await t.db.select().from(matchCards)).toHaveLength(0);
    expect(await roundImpressions()).toHaveLength(0);
  });

  it("enqueues one personal drafting job on issuing a round and none on reread", async () => {
    const person = await seedPerson();
    await seedMatchedJobs(person.id, 2);
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const queued = () => noteDraftJobs(person.id);
    expect(await queued()).toBe(0);
    expect(
      (await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW })).cards,
    ).toHaveLength(2);
    expect(await queued()).toBe(1);
    expect(
      (await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW })).cards,
    ).toHaveLength(2);
    expect(await queued()).toBe(1);
  });

  it("issuing a round adds no notifications (AC14)", async () => {
    const person = await seedPerson();
    await seedMatchedJobs(person.id, 3);
    await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("returns empty results for missing people and invalid IDs without revealing existence", async () => {
    expect(await readOrDrawMatchRound(t.db, { personId: randomUUID(), now: NOW })).toEqual({
      cards: [],
      note: null,
    });
    expect(await readOrDrawMatchRound(t.db, { personId: "garbage", now: NOW })).toEqual({
      cards: [],
      note: null,
    });
  });
});

describe("readOrDrawMatchRound — what re-enters a later round", () => {
  it("answered jobs and active interests or proposals stay out of the reserve (AC11, R3)", async () => {
    const person = await seedPerson();
    const pairs = await seedMatchedJobs(person.id, 3);
    const [interested, proposed, passed] = pairs;
    const isFixtureUnseeded =
      interested === undefined || proposed === undefined || passed === undefined;
    if (isFixtureUnseeded) {
      throw new Error("fixture");
    }
    expect(
      (await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW })).cards,
    ).toHaveLength(3);
    await recordInterest(
      t.db,
      { organizationId: interested.organizationId },
      {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: person.subjectToken,
        jobId: interested.jobId,
      },
    );
    await seedEngineExposure(
      t.db,
      { organizationId: proposed.organizationId },
      { personToken: person.subjectToken, jobId: proposed.jobId },
    );
    await recordInterest(
      t.db,
      { organizationId: proposed.organizationId },
      {
        actorToken: randomUUID(),
        direction: "job_to_person",
        kind: "offered",
        personToken: person.subjectToken,
        jobId: proposed.jobId,
      },
    );
    await answerAll(person.id, [passed.jobId], NOW);

    // The proposed card keeps standing with the proposal on it:
    // the company's proposal is no answer of the person's, so the round is
    // not closed yet and nothing is drawn.
    const standing = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });
    expect(standing.cards.map((card) => card.jobId)).toEqual([proposed.jobId]);
    expect(standing.note).toBeNull();
    // The person's pass on it closes the round with three answers, and
    // nothing re-enters: the interest stamped its card in the same
    // transaction, the passes are the person's own hand, and the
    // reserve never draws a job the company has proposed.
    expect(
      // The real clock: the pass answers a proposal stamped on it a moment ago.
      await passMatchCard(t.db, { personId: person.id, jobId: proposed.jobId }),
    ).toEqual({ cardFolded: true, proposalPassed: true, passedAt: expect.any(Date) });
    const next = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });
    expect(next).toEqual({ cards: [], note: { answered: 3, drawn: 0 } });
    expect(await roundImpressions()).toHaveLength(3);
  });

  it("reading before cleanup closes expired rows and allows the same job into the next round immediately (AC9)", async () => {
    const person = await seedPerson();
    const pairs = await seedMatchedJobs(person.id, 2);
    const drawnAt = new Date("2026-09-01T03:00:00Z");
    expect(
      (await readOrDrawMatchRound(t.db, { personId: person.id, now: drawnAt })).cards,
    ).toHaveLength(2);
    // No sweep ran: the two rows are still open, past the window.
    const eightDaysLater = new Date(drawnAt.getTime() + (MATCH_CARD_STANDING_DAYS + 1) * DAY_MS);
    const reentry = await readOrDrawMatchRound(t.db, { personId: person.id, now: eightDaysLater });
    expect(reentry.cards.map((card) => [card.jobId, card.round]).sort()).toEqual(
      pairs.map((pair) => [pair.jobId, 2]).sort(),
    );
    expect(reentry.note).toEqual({ answered: 0, drawn: 2 });
    const rows = await t.db
      .select()
      .from(matchCards)
      .orderBy(matchCards.round, matchCards.position);
    expect(rows.map((row) => [row.round, row.releasedAt?.getTime() ?? null])).toEqual([
      [1, eightDaysLater.getTime()],
      [1, eightDaysLater.getTime()],
      [2, null],
      [2, null],
    ]);
    // The sweep afterwards finds nothing left to close.
    expect(await sweepStandingMatchCards(t.db, { now: eightDaysLater })).toEqual({ released: 0 });
  });

  it("a seven-day timeout releases capacity and allows later reissue with fresh exposure (AC9)", async () => {
    const one = await seedPerson({ name: "First person" });
    const two = await seedPerson({ name: "Second person" });
    const organizationId = await seedOrganization("Single Slot Company");
    const jobId = await seedJob(organizationId);
    await recordMatched(one.id, [{ organizationId, jobId }]);
    await recordMatched(two.id, [{ organizationId, jobId }]);
    const { isJobExcluded, asked } = placesLeft({ [jobId]: 1 });
    const drawnAt = new Date("2026-09-01T03:00:00Z");
    expect(
      (await readOrDrawMatchRound(t.db, { personId: one.id, now: drawnAt, isJobExcluded })).cards,
    ).toHaveLength(1);
    // The place is taken: the second person draws nothing that day.
    expect(
      (await readOrDrawMatchRound(t.db, { personId: two.id, now: drawnAt, isJobExcluded })).cards,
    ).toEqual([]);

    const eightDaysLater = new Date(drawnAt.getTime() + (MATCH_CARD_STANDING_DAYS + 1) * DAY_MS);
    // The read rule returns the place before any sweep: the second person draws it.
    expect(await listStandingMatchCards(t.db, { personId: one.id, now: eightDaysLater })).toEqual(
      [],
    );
    const secondDraw = await readOrDrawMatchRound(t.db, {
      personId: two.id,
      now: eightDaysLater,
      isJobExcluded,
    });
    expect(secondDraw.cards.map((card) => card.jobId)).toEqual([jobId]);
    expect(await sweepStandingMatchCards(t.db, { now: eightDaysLater })).toEqual({ released: 1 });

    // The same job re-enters a later round for the first person once the
    // place frees again (the second person's card answered), logged anew;
    // the line counts no answer for the round that left.
    await answerAll(two.id, [jobId], eightDaysLater);
    const reentry = await readOrDrawMatchRound(t.db, {
      personId: one.id,
      now: eightDaysLater,
      isJobExcluded,
    });
    // The places the core reported: none, one (taken), none (lapsed), none (answered).
    expect(asked.map((q) => q.heldPlaces)).toEqual([0, 1, 0, 0]);
    expect(reentry.cards.map((card) => [card.jobId, card.round])).toEqual([[jobId, 2]]);
    expect(reentry.note).toEqual({ answered: 0, drawn: 1 });
    expect((await roundImpressions()).map((row) => row.itemRef)).toEqual([jobId, jobId, jobId]);
    expect(await listStandingMatchCardsForJob(t.db, { jobId, now: eightDaysLater })).toEqual([
      expect.objectContaining({ personId: one.id, round: 2 }),
    ]);
  });
});

describe("readOrDrawMatchRound — a person open to side work only", () => {
  it("draws only jobs that accept side work now and fills the round from the jobs behind the others", async () => {
    const person = await seedPerson({ mobility: "not_looking", sideJobDesire: "open" });
    const [undeclared, accepts, refuses, acceptsToo] = await seedMatchedJobsBySideWork(person.id, [
      undefined,
      true,
      false,
      true,
    ]);
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    const read = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });

    expect(read.cards.map((card) => card.jobId)).toEqual([accepts, acceptsToo]);
    expect((await roundImpressions()).map((row) => row.itemRef)).toEqual([accepts, acceptsToo]);
    expect(await noteDraftJobs(person.id)).toBe(1);
    const drawn = (await t.db.select().from(matchCards)).map((row) => row.jobId);
    expect(drawn).not.toContain(undeclared);
    expect(drawn).not.toContain(refuses);
  });

  it("passes over jobs recorded while the person was looking and a job that stopped accepting side work", async () => {
    const person = await seedPerson({ mobility: "actively_looking", sideJobDesire: "not_open" });
    const [_fullTime, stopped, accepts] = await seedMatchedJobsBySideWork(person.id, [
      undefined,
      true,
      true,
    ]);
    await setIntentions(person.id, { mobility: "not_looking", sideJobDesire: "open" });
    await t.db
      .update(jobs)
      .set({
        posting: sql`jsonb_set(${jobs.posting}, '{sideJobAcceptance,available}', 'false'::jsonb)`,
      })
      .where(eq(jobs.id, stopped ?? ""));

    const read = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });

    expect(read.cards.map((card) => card.jobId)).toEqual([accepts]);
  });

  it("keeps the cards drawn while the person was looking when only side work stays open, hides them outside matching and returns them on coming back", async () => {
    const person = await seedPerson({ mobility: "actively_looking" });
    const jobIds = await seedMatchedJobsBySideWork(person.id, [undefined, false, true]);
    const before = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });
    expect(before.cards.map((card) => card.jobId)).toEqual(jobIds);
    await setIntentions(person.id, { mobility: "not_looking", sideJobDesire: "open" });

    const after = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });

    expect(after).toEqual({ cards: before.cards, note: null });
    const written = async () => ({
      cards: await t.db.select().from(matchCards).orderBy(matchCards.position),
      impressions: await roundImpressions(),
      drafts: await noteDraftJobs(person.id),
    });
    const kept = await written();
    expect(kept.cards).toHaveLength(3);
    expect(kept.drafts).toBe(1);

    // Outside matching altogether no card stands, and the read draws, logs and prepares nothing.
    await setIntentions(person.id, { mobility: "not_looking", sideJobDesire: "not_open" });
    expect(await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW })).toEqual({
      cards: [],
      note: null,
    });
    expect(await written()).toEqual(kept);

    await setIntentions(person.id, { mobility: "actively_looking", sideJobDesire: "not_open" });
    expect(await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW })).toEqual({
      cards: before.cards,
      note: null,
    });
    expect(await written()).toEqual(kept);
  });

  it("holds no place on the job for a card whose person is outside matching, and holds it again once they come back", async () => {
    const away = await seedPerson({ name: "Away" });
    const organizationId = await seedOrganization("Single Slot Company");
    const jobId = await seedJob(organizationId);
    await recordMatched(away.id, [{ organizationId, jobId }]);
    await readOrDrawMatchRound(t.db, { personId: away.id, now: NOW });
    /** The places that the draw reports to a fresh person who matches the job; refused, so nothing is drawn. */
    const heldPlaces = async (name: string) => {
      const other = await seedPerson({ name });
      await recordMatched(other.id, [{ organizationId, jobId }]);
      const { isJobExcluded, asked } = placesLeft({ [jobId]: 0 });
      await readOrDrawMatchRound(t.db, { personId: other.id, now: NOW, isJobExcluded });
      return asked.map((question) => question.heldPlaces);
    };
    expect(await heldPlaces("First")).toEqual([1]);

    await setIntentions(away.id, { mobility: "not_looking", sideJobDesire: "not_open" });
    expect(await heldPlaces("Second")).toEqual([0]);

    await setIntentions(away.id, { mobility: "actively_looking", sideJobDesire: "not_open" });
    expect(await heldPlaces("Third")).toEqual([1]);
  });

  it("draws for side work when no job-search intention is chosen and the person is open to side work", async () => {
    const person = await seedPerson({ mobility: null, sideJobDesire: "open" });
    const [_undeclared, accepts] = await seedMatchedJobsBySideWork(person.id, [undefined, true]);

    const read = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });

    expect(read.cards.map((card) => card.jobId)).toEqual([accepts]);
  });

  it("leaves the draw of a person who is looking unchanged when that person is also open to side work", async () => {
    const person = await seedPerson({ mobility: "actively_looking", sideJobDesire: "open" });
    const jobIds = await seedMatchedJobsBySideWork(person.id, [false, undefined, true]);

    const read = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });

    expect(read.cards.map((card) => card.jobId)).toEqual(jobIds);
  });
});

describe("a job that stopped recruiting", () => {
  it("draws no card and records no showing while on hold, filled or closed, and draws once reopened", async () => {
    const person = await seedPerson();
    const [pair] = await seedMatchedJobs(person.id, 1);
    if (pair === undefined) throw new Error("no matched job");
    for (const state of STOPPED_STATES) {
      await setRecruitmentForTest(t.db, pair, state);
      const read = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });
      expect(read.cards, state).toEqual([]);
    }
    expect(await t.db.select().from(matchCards)).toEqual([]);
    expect(await t.db.select().from(impressions)).toEqual([]);

    await setRecruitmentForTest(t.db, pair, "open");
    const reopened = await readOrDrawMatchRound(t.db, { personId: person.id, now: NOW });
    expect(reopened.cards.map((card) => card.jobId)).toEqual([pair.jobId]);
  });
});
