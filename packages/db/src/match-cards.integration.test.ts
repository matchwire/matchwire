import { randomUUID } from "node:crypto";
import { type CandidateProfile, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  InterestRefusedError,
  passMatchCard,
  recordInterest,
  undoMatchCardAnswer,
  undoMatchCardInterest,
  withdrawInterest,
} from "./interests";
import {
  answerMatchCard,
  listPersonMatchCards,
  listStandingMatchCards,
  listStandingMatchCardsForJob,
  MATCH_CARD_STANDING_DAYS,
  reopenMatchCard,
  setMatchCardDraft,
  sweepStandingMatchCards,
} from "./match-cards";
import { registerMatchDeclineCore } from "./match-declines";
import { interests, jobs, matchCards, organizations, type Person, persons } from "./schema";
import {
  createTestDb,
  first,
  seedEngineExposure,
  seedJob,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { withTransaction } from "./transaction";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-09-17T03:00:00Z"); // clock-free: all reads and writes below receive NOW
const ONBOARDED = new Date("2026-08-01T00:00:00Z");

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
          desiredLocations: ["JP-13"],
          mobility: "actively_looking",
        } as unknown as CandidateProfile,
        onboardedAt: ONBOARDED,
      })
      .returning(),
  );
}

/** One company with one published job. */
async function seedPair(name: string): Promise<{ organizationId: string; jobId: string }> {
  const organizationId = first(await t.db.insert(organizations).values({ name }).returning()).id;
  return {
    organizationId,
    jobId: await seedJob(t.db, organizationId, {
      title: `${name} job`,
      publishedAt: new Date("2026-09-01T00:00:00Z"),
    }),
  };
}

/** One drawn card as a row — the shape the draw appends. */
async function seedCard(
  personId: string,
  pair: { organizationId: string; jobId: string },
  overrides: { drawnAt?: Date; round?: number; position?: number } = {},
): Promise<string> {
  return first(
    await t.db
      .insert(matchCards)
      .values({
        personId,
        jobId: pair.jobId,
        organizationId: pair.organizationId,
        drawnAt: overrides.drawnAt ?? NOW,
        round: overrides.round ?? 1,
        position: overrides.position ?? 0,
      })
      .returning({ id: matchCards.id }),
  ).id;
}

describe("standing — the one predicate on both axes", () => {
  it("reads identical active pairs for people and jobs in issue and round order", async () => {
    const person = await seedPerson();
    const other = await seedPerson("Different Person");
    const a = await seedPair("Company A");
    const b = await seedPair("Company B");
    const earlier = new Date(NOW.getTime() - DAY_MS);
    await seedCard(person.id, b, { drawnAt: NOW, position: 1 });
    await seedCard(person.id, a, { drawnAt: NOW, position: 0 });
    await seedCard(other.id, a, { drawnAt: earlier, position: 0 });

    const mine = await listStandingMatchCards(t.db, { personId: person.id, now: NOW });
    expect(
      mine.map((card) => [card.jobId, card.companyName, card.jobTitle, card.position]),
    ).toEqual([
      [a.jobId, "Company A", "Company A job", 0],
      [b.jobId, "Company B", "Company B job", 1],
    ]);
    expect(mine[0]?.drawnAt.getTime()).toBe(NOW.getTime());
    expect(mine[0]?.round).toBe(1);
    expect(mine[0]?.posting).toMatchObject({ title: "Company A job" });

    const forJob = await listStandingMatchCardsForJob(t.db, { jobId: a.jobId, now: NOW });
    expect(forJob.map((card) => [card.personId, card.drawnAt.getTime()])).toEqual([
      [other.id, earlier.getTime()],
      [person.id, NOW.getTime()],
    ]);
  });

  it("employer decline removes the card without revealing the decline or reason to the candidate (AC10)", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Declining Company");
    await seedCard(person.id, pair);
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toHaveLength(1);

    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId: pair.organizationId },
        {
          personId: person.id,
          seat: { kind: "job", jobId: pair.jobId },
          kind: "company_unfit",
          note: "Internal reason",
        },
      ),
    );

    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toEqual([]);
    expect(await listStandingMatchCardsForJob(t.db, { jobId: pair.jobId, now: NOW })).toEqual([]);
    // The row itself stays open and unread (the sweep closes it later); the
    // read carries nothing of the decline.
    const [row] = await t.db.select().from(matchCards);
    expect(row?.answeredAt).toBeNull();
    expect(row?.releasedAt).toBeNull();
  });

  it("job page or MCP interest clears the card while an employer proposal preserves only the candidate copy (AC11)", async () => {
    const person = await seedPerson();
    const interested = await seedPair("Interested Company");
    const proposed = await seedPair("Proposing Company");
    const untouched = await seedPair("Unchanged Company");
    for (const [position, pair] of [interested, proposed, untouched].entries()) {
      await seedCard(person.id, pair, { position });
    }
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toHaveLength(3);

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
    // A proposal reaches only a candidate the company may see: the engine's
    // person-direction exposure on this job forms the pair first (ADR-0143).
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

    const standing = await listStandingMatchCards(t.db, { personId: person.id, now: NOW });
    expect(standing.map((card) => [card.jobId, card.position])).toEqual([
      [proposed.jobId, 1],
      [untouched.jobId, 2],
    ]);
    expect(await listStandingMatchCardsForJob(t.db, { jobId: proposed.jobId, now: NOW })).toEqual(
      [],
    );
    expect(
      await listStandingMatchCardsForJob(t.db, { jobId: untouched.jobId, now: NOW }),
    ).toHaveLength(1);
  });

  it("unpublishing a job hides its active card", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Closing Company");
    await seedCard(person.id, pair);
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, pair.jobId));
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toEqual([]);
    expect(await listStandingMatchCardsForJob(t.db, { jobId: pair.jobId, now: NOW })).toEqual([]);
  });

  it("returns empty results for missing people and invalid IDs without revealing existence", async () => {
    expect(await listStandingMatchCards(t.db, { personId: randomUUID(), now: NOW })).toEqual([]);
    expect(await listStandingMatchCards(t.db, { personId: "garbage", now: NOW })).toEqual([]);
    expect(await listStandingMatchCardsForJob(t.db, { jobId: "garbage", now: NOW })).toEqual([]);
  });
});

describe("the standing window and the sweep (R5)", () => {
  it("hides cards older than seven days and stamps removal once without touching answered or recent rows (AC9)", async () => {
    const person = await seedPerson();
    const left = await seedPair("Ignored Company");
    const answered = await seedPair("Answered Company");
    const fresh = await seedPair("New Employer");
    const drawnAt = new Date("2026-09-01T03:00:00Z");
    await seedCard(person.id, left, { drawnAt, position: 0 });
    await seedCard(person.id, answered, { drawnAt, position: 1 });
    expect(
      await answerMatchCard(t.db, {
        personId: person.id,
        jobId: answered.jobId,
        answer: "passed",
        now: drawnAt,
      }),
    ).toBe(true);
    const later = new Date(drawnAt.getTime() + (MATCH_CARD_STANDING_DAYS + 1) * DAY_MS);
    await seedCard(person.id, fresh, { drawnAt: later, round: 2 });

    // The read rule: gone from the person's read and from the job's, before any sweep.
    expect(
      (await listStandingMatchCards(t.db, { personId: person.id, now: later })).map(
        (card) => card.jobId,
      ),
    ).toEqual([fresh.jobId]);
    expect(await listStandingMatchCardsForJob(t.db, { jobId: left.jobId, now: later })).toEqual([]);

    const inside = new Date(drawnAt.getTime() + (MATCH_CARD_STANDING_DAYS - 1) * DAY_MS);
    expect(await sweepStandingMatchCards(t.db, { now: inside })).toEqual({ released: 0 });
    expect(await sweepStandingMatchCards(t.db, { now: later })).toEqual({ released: 1 });
    expect(await sweepStandingMatchCards(t.db, { now: later })).toEqual({ released: 0 });
    const rows = await t.db
      .select()
      .from(matchCards)
      .orderBy(matchCards.drawnAt, matchCards.position);
    expect(rows.map((row) => [row.jobId, row.answer, row.releasedAt?.getTime() ?? null])).toEqual([
      [left.jobId, null, later.getTime()],
      [answered.jobId, "passed", null],
      [fresh.jobId, null, null],
    ]);
  });
});

describe("answerMatchCard — the closing writer", () => {
  it("answers only open rows, returns false for repeats, removed or absent jobs and rejects unknown answers", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Replying Company");
    const never = await seedPair("Unseen Company");
    await seedCard(person.id, pair);
    expect(
      await answerMatchCard(t.db, {
        personId: person.id,
        jobId: never.jobId,
        answer: "passed",
        now: NOW,
      }),
    ).toBe(false);
    expect(
      await answerMatchCard(t.db, {
        personId: person.id,
        jobId: pair.jobId,
        answer: "interested",
        now: NOW,
      }),
    ).toBe(true);
    expect(
      await answerMatchCard(t.db, {
        personId: person.id,
        jobId: pair.jobId,
        answer: "passed",
        now: NOW,
      }),
    ).toBe(false);
    const [row] = await t.db.select().from(matchCards);
    expect(row?.answer).toBe("interested");
    expect(row?.answeredAt?.getTime()).toBe(NOW.getTime());
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toEqual([]);
    await expect(
      answerMatchCard(t.db, {
        personId: person.id,
        jobId: pair.jobId,
        answer: "maybe" as unknown as "passed",
        now: NOW,
      }),
    ).rejects.toThrow(RangeError);
  });

  it("removed cards return false on answer attempts", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Excluded Company");
    const drawnAt = new Date("2026-09-01T03:00:00Z");
    await seedCard(person.id, pair, { drawnAt });
    const later = new Date(drawnAt.getTime() + (MATCH_CARD_STANDING_DAYS + 1) * DAY_MS);
    await sweepStandingMatchCards(t.db, { now: later });
    expect(
      await answerMatchCard(t.db, {
        personId: person.id,
        jobId: pair.jobId,
        answer: "passed",
        now: later,
      }),
    ).toBe(false);
  });
});

describe("the interest record settles the card and the undo reopens it", () => {
  it("interest atomically answers an open card and removes it from reads and counts, succeeding without a card too (AC2)", async () => {
    const person = await seedPerson();
    const carded = await seedPair("Card Company");
    const uncarded = await seedPair("No Card Company");
    await seedCard(person.id, carded);
    const answeredAt = new Date(NOW.getTime() - 60_000);
    await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: carded.jobId,
      note: "I am interested in your infrastructure renewal.",
      occurredAt: answeredAt,
    });
    const [row] = await t.db.select().from(matchCards);
    expect(row?.answer).toBe("interested");
    expect(row?.answeredAt?.getTime()).toBe(answeredAt.getTime());
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toEqual([]);

    const untouched = await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: uncarded.jobId,
    });
    expect(untouched.interest.kind).toBe("interested");
    expect(await t.db.select().from(matchCards)).toHaveLength(1);
  });

  it("undoing interest appends withdrawal and restores the original card position, round and timestamp once (AC4–5)", async () => {
    const person = await seedPerson();
    const a = await seedPair("Company A");
    const b = await seedPair("Company B");
    const drawnAt = new Date(NOW.getTime() - DAY_MS);
    await seedCard(person.id, a, { drawnAt, round: 2, position: 0 });
    await seedCard(person.id, b, { drawnAt, round: 2, position: 1 });
    await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: b.jobId,
      occurredAt: new Date(NOW.getTime() - 30_000),
    });
    expect(
      (await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).map((c) => c.jobId),
    ).toEqual([a.jobId]);

    const undone = await undoMatchCardInterest(t.db, {
      actorToken: person.subjectToken,
      jobId: b.jobId,
      now: new Date(NOW.getTime() - 20_000),
    });
    expect(undone.interest.kind).toBe("withdrawn");
    expect(undone.reopened).toBe(true);
    const standing = await listStandingMatchCards(t.db, { personId: person.id, now: NOW });
    expect(standing.map((card) => [card.jobId, card.round, card.position])).toEqual([
      [a.jobId, 2, 0],
      [b.jobId, 2, 1],
    ]);
    expect(standing[1]?.drawnAt.getTime()).toBe(drawnAt.getTime());
    // The answered row stays as the record; the reopened row is a copy.
    const rows = await t.db.select().from(matchCards);
    expect(rows.filter((row) => row.jobId === b.jobId)).toHaveLength(2);
    expect(rows.filter((row) => row.jobId === b.jobId && row.answer === "interested")).toHaveLength(
      1,
    );
    // A second reopen stacks nothing on the open row.
    expect(await reopenMatchCard(t.db, { personId: person.id, jobId: b.jobId })).toBe(true);
    expect(await t.db.select().from(matchCards)).toHaveLength(3);
    // The company's job-axis read sees the pair standing again too.
    expect(
      (await listStandingMatchCardsForJob(t.db, { jobId: b.jobId, now: NOW })).map(
        (row) => row.personId,
      ),
    ).toEqual([person.id]);
  });

  it("undoing a pass appends only an open card and does nothing without an answered row (AC3–4)", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Declining Company");
    const never = await seedPair("Unseen Company");
    await seedCard(person.id, pair, { position: 3 });
    expect(
      await answerMatchCard(t.db, {
        personId: person.id,
        jobId: pair.jobId,
        answer: "passed",
        now: NOW,
      }),
    ).toBe(true);
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toEqual([]);
    expect(await listStandingMatchCardsForJob(t.db, { jobId: pair.jobId, now: NOW })).toEqual([]);
    expect(await t.db.select().from(interests)).toHaveLength(0);

    expect(await reopenMatchCard(t.db, { personId: person.id, jobId: pair.jobId })).toBe(true);
    const standing = await listStandingMatchCards(t.db, { personId: person.id, now: NOW });
    expect(standing.map((card) => [card.jobId, card.position])).toEqual([[pair.jobId, 3]]);
    expect(await t.db.select().from(interests)).toHaveLength(0);
    expect(await reopenMatchCard(t.db, { personId: person.id, jobId: never.jobId })).toBe(false);
    expect(await reopenMatchCard(t.db, { personId: "garbage", jobId: pair.jobId })).toBe(false);
  });

  it("undoMatchCardAnswer uses the latest answer across removed rounds and skips already open rows (AC4)", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Answered After Exclusion");
    const drawnAt = new Date(NOW.getTime() - (MATCH_CARD_STANDING_DAYS + 2) * DAY_MS);
    await seedCard(person.id, pair, { drawnAt, round: 1 });
    await sweepStandingMatchCards(t.db, { now: NOW });
    await seedCard(person.id, pair, { round: 2, position: 4 });
    // Nothing answered yet: the standing card means nothing to undo.
    expect(
      await undoMatchCardAnswer(t.db, { actorToken: person.subjectToken, jobId: pair.jobId }),
    ).toBeNull();
    await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: pair.jobId,
      occurredAt: new Date(NOW.getTime() - 30_000),
    });
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toEqual([]);
    expect(
      await undoMatchCardAnswer(t.db, {
        actorToken: person.subjectToken,
        jobId: pair.jobId,
        now: new Date(NOW.getTime() - 20_000),
      }),
    ).toEqual({ undone: "interested" });
    expect((await t.db.select().from(interests)).map((row) => row.kind)).toEqual([
      "interested",
      "withdrawn",
    ]);
    const standing = await listStandingMatchCards(t.db, { personId: person.id, now: NOW });
    expect(standing.map((card) => [card.jobId, card.round, card.position])).toEqual([
      [pair.jobId, 2, 4],
    ]);
    // The pass's undo is the same entrance: a reopen and nothing else.
    expect(
      await answerMatchCard(t.db, {
        personId: person.id,
        jobId: pair.jobId,
        answer: "passed",
        now: NOW,
      }),
    ).toBe(true);
    expect(
      await undoMatchCardAnswer(t.db, { actorToken: person.subjectToken, jobId: pair.jobId }),
    ).toEqual({ undone: "passed" });
    expect(await t.db.select().from(interests)).toHaveLength(2);
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toHaveLength(1);
    // An unknown person is refused with the typed error.
    await expect(
      undoMatchCardAnswer(t.db, { actorToken: randomUUID(), jobId: pair.jobId }),
    ).rejects.toThrow(InterestRefusedError);
  });

  it("undoing later job-page interest after a pass returns null for ordinary withdrawal on answer mismatch (AC4)", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Interest After Decline");
    await seedCard(person.id, pair);
    await answerMatchCard(t.db, {
      personId: person.id,
      jobId: pair.jobId,
      answer: "passed",
      now: NOW,
    });
    // The plain interest from the job page: no open card, so nothing is answered.
    await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: pair.jobId,
      note: "I am interested in your infrastructure.",
      occurredAt: new Date(NOW.getTime() - 30_000),
    });
    expect(
      await undoMatchCardAnswer(t.db, {
        actorToken: person.subjectToken,
        jobId: pair.jobId,
        expect: "interested",
      }),
    ).toBeNull();
    expect((await t.db.select().from(interests)).map((row) => row.kind)).toEqual(["interested"]);
    expect((await t.db.select().from(matchCards)).map((row) => row.answer)).toEqual(["passed"]);
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toEqual([]);
    // The pass's own toast still undoes the pass.
    expect(
      await undoMatchCardAnswer(t.db, {
        actorToken: person.subjectToken,
        jobId: pair.jobId,
        expect: "passed",
      }),
    ).toEqual({ undone: "passed" });
    expect((await t.db.select().from(interests)).map((row) => row.kind)).toEqual(["interested"]);
  });

  it("latest candidate action controls visibility, withdrawal restores it and an employer offer hides only the job side (AC5)", async () => {
    const person = await seedPerson();
    const pairs = {
      withdrawn: await seedPair("Canceled Company"),
      interested: await seedPair("Interested Company"),
      passed: await seedPair("Declined Company"),
      notInterested: await seedPair("Uninterested Company"),
      offered: await seedPair("Proposing Company"),
    };
    for (const [position, pair] of Object.values(pairs).entries()) {
      await seedCard(person.id, pair, { position });
    }
    const verb = async (
      jobId: string,
      kind: "interested" | "withdrawn" | "passed" | "not_interested",
      minutes: number,
    ) => {
      await recordInterest(t.db, null, {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind,
        personToken: person.subjectToken,
        jobId,
        occurredAt: new Date(NOW.getTime() - (10 - minutes) * 60_000),
      });
    };
    // interested → withdrawn: the latest is the withdrawal, so the pair stands.
    await verb(pairs.withdrawn.jobId, "interested", 1);
    await verb(pairs.withdrawn.jobId, "withdrawn", 2);
    // The interested arm settled the card; reopen it so only the predicate is under test.
    await reopenMatchCard(t.db, { personId: person.id, jobId: pairs.withdrawn.jobId });
    // withdrawn → interested: the latest is the interest.
    await verb(pairs.interested.jobId, "withdrawn", 1);
    await verb(pairs.interested.jobId, "interested", 2);
    await verb(pairs.passed.jobId, "passed", 1);
    await verb(pairs.notInterested.jobId, "not_interested", 1);
    await seedEngineExposure(
      t.db,
      { organizationId: pairs.offered.organizationId },
      { personToken: person.subjectToken, jobId: pairs.offered.jobId },
    );
    await recordInterest(
      t.db,
      { organizationId: pairs.offered.organizationId },
      {
        actorToken: randomUUID(),
        direction: "job_to_person",
        kind: "offered",
        personToken: person.subjectToken,
        jobId: pairs.offered.jobId,
      },
    );
    const standing = await listStandingMatchCards(t.db, { personId: person.id, now: NOW });
    expect(standing.map((card) => card.jobId)).toEqual([
      pairs.withdrawn.jobId,
      pairs.offered.jobId,
    ]);
    expect(
      await listStandingMatchCardsForJob(t.db, { jobId: pairs.offered.jobId, now: NOW }),
    ).toEqual([]);
    expect(
      (await listStandingMatchCardsForJob(t.db, { jobId: pairs.withdrawn.jobId, now: NOW })).map(
        (card) => card.personId,
      ),
    ).toEqual([person.id]);
  });
});

describe("the draft and the star on the card", () => {
  it("setMatchCardDraft timestamps drafts only on open rows and reads stars from the latest weak saved action", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Draft Company");
    const answered = await seedPair("Answered Company");
    await seedCard(person.id, pair);
    await seedCard(person.id, answered, { position: 1 });
    await answerMatchCard(t.db, {
      personId: person.id,
      jobId: answered.jobId,
      answer: "passed",
      now: NOW,
    });

    let [card] = await listStandingMatchCards(t.db, { personId: person.id, now: NOW });
    expect(card).toMatchObject({ jobId: pair.jobId, draft: null, saved: false });

    const at = new Date(NOW.getTime() - 60_000);
    expect(
      await setMatchCardDraft(t.db, {
        personId: person.id,
        jobId: pair.jobId,
        draft: "I am interested in your company.",
        now: at,
      }),
    ).toBe(true);
    expect(
      await setMatchCardDraft(t.db, {
        personId: person.id,
        jobId: answered.jobId,
        draft: "Nobody reads this",
        now: at,
      }),
    ).toBe(false);
    expect(
      await setMatchCardDraft(t.db, { personId: "garbage", jobId: pair.jobId, draft: "x" }),
    ).toBe(false);
    const rows = await t.db.select().from(matchCards);
    expect(rows.find((row) => row.jobId === pair.jobId)).toMatchObject({
      draft: "I am interested in your company.",
      draftGeneratedAt: at,
    });
    expect(rows.find((row) => row.jobId === answered.jobId)?.draft).toBeNull();

    const mark = async (kind: "saved" | "dismissed", minutes: number) =>
      recordInterest(t.db, null, {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind,
        personToken: person.subjectToken,
        jobId: pair.jobId,
        occurredAt: new Date(NOW.getTime() - (10 - minutes) * 60_000),
      });
    await mark("saved", 1);
    [card] = await listStandingMatchCards(t.db, { personId: person.id, now: NOW });
    expect(card).toMatchObject({ draft: "I am interested in your company.", saved: true });
    await mark("dismissed", 2);
    [card] = await listStandingMatchCards(t.db, { personId: person.id, now: NOW });
    expect(card?.saved).toBe(false);
    // The star never reaches the company's read.
    const [forJob] = await listStandingMatchCardsForJob(t.db, { jobId: pair.jobId, now: NOW });
    expect(forJob).toEqual({ id: card?.id, personId: person.id, drawnAt: NOW, round: 1 });
  });

  it("reopening a passed card preserves its draft and timestamp", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Retained Draft Company");
    await seedCard(person.id, pair);
    const at = new Date(NOW.getTime() - 60_000);
    await setMatchCardDraft(t.db, {
      personId: person.id,
      jobId: pair.jobId,
      draft: "I am interested in your infrastructure.",
      now: at,
    });
    await answerMatchCard(t.db, {
      personId: person.id,
      jobId: pair.jobId,
      answer: "passed",
      now: NOW,
    });
    expect(await reopenMatchCard(t.db, { personId: person.id, jobId: pair.jobId })).toBe(true);
    const [card] = await listStandingMatchCards(t.db, { personId: person.id, now: NOW });
    expect(card).toMatchObject({
      jobId: pair.jobId,
      draft: "I am interested in your infrastructure.",
    });
    const open = (await t.db.select().from(matchCards)).find((row) => row.answeredAt === null);
    expect(open).toMatchObject({
      draft: "I am interested in your infrastructure.",
      draftGeneratedAt: at,
    });
  });
});

describe("passMatchCard — the one pass every door calls", () => {
  /** The company's proposal on the pair (the engine's exposure forms the pair first, ADR-0143). */
  async function propose(
    person: Person,
    pair: { organizationId: string; jobId: string },
    occurredAt: Date,
  ): Promise<void> {
    await seedEngineExposure(
      t.db,
      { organizationId: pair.organizationId },
      { personToken: person.subjectToken, jobId: pair.jobId },
    );
    await recordInterest(
      t.db,
      { organizationId: pair.organizationId },
      {
        actorToken: randomUUID(),
        direction: "job_to_person",
        kind: "offered",
        personToken: person.subjectToken,
        jobId: pair.jobId,
        occurredAt,
      },
    );
  }
  const personRows = async (person: Person) =>
    (await t.db.select().from(interests))
      .filter((row) => row.personToken === person.subjectToken && row.direction === "person_to_job")
      .map((row) => row.kind);

  it("passing without a proposal changes only the card answer and undo restores its position (AC6)", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Declining Company");
    await seedCard(person.id, pair, { position: 2 });
    expect(await passMatchCard(t.db, { personId: person.id, jobId: pair.jobId, now: NOW })).toEqual(
      { cardFolded: true, proposalPassed: false, passedAt: NOW },
    );
    expect(await t.db.select().from(interests)).toHaveLength(0);
    expect(first(await t.db.select().from(matchCards))).toMatchObject({
      answer: "passed",
      answeredAt: NOW,
    });
    expect(
      await undoMatchCardAnswer(t.db, {
        actorToken: person.subjectToken,
        jobId: pair.jobId,
        expect: "passed",
      }),
    ).toEqual({ undone: "passed" });
    const standing = await listStandingMatchCards(t.db, { personId: person.id, now: NOW });
    expect(standing.map((card) => [card.jobId, card.position])).toEqual([[pair.jobId, 2]]);
  });

  it("passing an open proposal records passed and closes the card, allowing a new proposal but no undo (AC6)", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Proposing Company");
    await seedCard(person.id, pair);
    await propose(person, pair, new Date(NOW.getTime() - 60_000));
    expect(await passMatchCard(t.db, { personId: person.id, jobId: pair.jobId, now: NOW })).toEqual(
      { cardFolded: true, proposalPassed: true, passedAt: NOW },
    );
    expect(await personRows(person)).toEqual(["passed"]);
    expect(first(await t.db.select().from(matchCards)).answer).toBe("passed");
    // An answer to a proposal has no undo (D-059): nothing reopens, nothing is appended.
    expect(
      await undoMatchCardAnswer(t.db, {
        actorToken: person.subjectToken,
        jobId: pair.jobId,
        expect: "passed",
      }),
    ).toBeNull();
    expect(await t.db.select().from(matchCards)).toHaveLength(1);
    expect(await personRows(person)).toEqual(["passed"]);
    // A second pass finds neither an open card nor an open proposal.
    expect(
      await passMatchCard(t.db, { personId: person.id, jobId: pair.jobId, now: NOW }),
    ).toBeNull();
    // The pass leaves the company free to propose again — a new open question.
    const later = new Date(NOW.getTime() + 60_000);
    await propose(person, pair, later);
    expect(
      await passMatchCard(t.db, {
        personId: person.id,
        jobId: pair.jobId,
        now: new Date(later.getTime() + 60_000),
      }),
    ).toEqual({
      cardFolded: false,
      proposalPassed: true,
      passedAt: new Date(later.getTime() + 60_000),
    });
    expect(await personRows(person)).toEqual(["passed", "passed"]);
  });

  it("passing a proposal without a card writes passed without adding match_cards rows (AC6)", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Alternative Job Company");
    await propose(person, pair, new Date(NOW.getTime() - 60_000));
    expect(await passMatchCard(t.db, { personId: person.id, jobId: pair.jobId, now: NOW })).toEqual(
      { cardFolded: false, proposalPassed: true, passedAt: NOW },
    );
    expect(await personRows(person)).toEqual(["passed"]);
    expect(await t.db.select().from(matchCards)).toHaveLength(0);
  });

  it("returns null without writes for inactive pairs, unpublished proposals and invalid IDs (AC6)", async () => {
    const person = await seedPerson();
    const never = await seedPair("Unseen Company");
    const closed = await seedPair("Closed Company");
    await propose(person, closed, new Date(NOW.getTime() - 60_000));
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, closed.jobId));
    for (const jobId of [never.jobId, closed.jobId, randomUUID(), "garbage"]) {
      expect(await passMatchCard(t.db, { personId: person.id, jobId, now: NOW })).toBeNull();
    }
    expect(
      await passMatchCard(t.db, { personId: randomUUID(), jobId: never.jobId, now: NOW }),
    ).toBeNull();
    expect(await personRows(person)).toEqual([]);
    expect(await t.db.select().from(matchCards)).toHaveLength(0);
  });
});

describe("withdrawInterest — the one entrance for the candidate's withdrawn", () => {
  it("withdrawal atomically reopens an interested card and returns reopened true with the resulting state (AC1-a)", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Collapsed Card Company");
    await seedCard(person.id, pair);
    await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: pair.jobId,
      occurredAt: new Date(NOW.getTime() - 30_000),
    });
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toEqual([]);

    const undone = await withdrawInterest(t.db, {
      actorToken: person.subjectToken,
      jobId: pair.jobId,
      rationale: "I reconsidered the terms",
      now: new Date(NOW.getTime() - 20_000),
    });
    expect(undone.interest.kind).toBe("withdrawn");
    expect(undone.interest.rationale).toBe("I reconsidered the terms");
    expect(undone.reopened).toBe(true);
    expect(undone.state.personToJob.strong?.kind).toBe("withdrawn");
    expect(undone.state.mutual).toBe(false);
    expect((await t.db.select().from(interests)).map((row) => row.kind)).toEqual([
      "interested",
      "withdrawn",
    ]);
    expect(
      (await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).map((c) => c.jobId),
    ).toEqual([pair.jobId]);
  });

  it("withdrawing job-page interest after a pass records withdrawal alone with reopened false (AC1-b)", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Interest After Decline");
    await seedCard(person.id, pair);
    await answerMatchCard(t.db, {
      personId: person.id,
      jobId: pair.jobId,
      answer: "passed",
      now: NOW,
    });
    await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: pair.jobId,
      occurredAt: new Date(NOW.getTime() - 30_000),
    });
    const undone = await withdrawInterest(t.db, {
      actorToken: person.subjectToken,
      jobId: pair.jobId,
      now: new Date(NOW.getTime() - 20_000),
    });
    expect(undone.reopened).toBe(false);
    expect(undone.state.personToJob.strong?.kind).toBe("withdrawn");
    expect((await t.db.select().from(interests)).map((row) => row.kind)).toEqual([
      "interested",
      "withdrawn",
    ]);
    expect((await t.db.select().from(matchCards)).map((row) => row.answer)).toEqual(["passed"]);
    expect(await listStandingMatchCards(t.db, { personId: person.id, now: NOW })).toEqual([]);
  });

  it("withdrawal without a card adds no match_cards rows (AC1-c)", async () => {
    const person = await seedPerson();
    const pair = await seedPair("No Card Company");
    await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: pair.jobId,
      occurredAt: new Date(NOW.getTime() - 30_000),
    });
    const undone = await withdrawInterest(t.db, {
      actorToken: person.subjectToken,
      jobId: pair.jobId,
      now: new Date(NOW.getTime() - 20_000),
    });
    expect(undone.reopened).toBe(false);
    expect(undone.interest.kind).toBe("withdrawn");
    expect((await t.db.select().from(interests)).map((row) => row.kind)).toEqual([
      "interested",
      "withdrawn",
    ]);
    expect(await t.db.select().from(matchCards)).toEqual([]);
  });

  it("rejects mutual pairs as already_mutual without writing interests or match_cards (AC1-d)", async () => {
    const person = await seedPerson();
    const pair = await seedPair("Mutual Company");
    await seedCard(person.id, pair);
    await seedEngineExposure(
      t.db,
      { organizationId: pair.organizationId },
      { personToken: person.subjectToken, jobId: pair.jobId },
    );
    await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: pair.jobId,
      occurredAt: new Date(NOW.getTime() - 60_000),
    });
    await recordInterest(
      t.db,
      { organizationId: pair.organizationId },
      {
        actorToken: randomUUID(),
        direction: "job_to_person",
        kind: "offered",
        personToken: person.subjectToken,
        jobId: pair.jobId,
        occurredAt: new Date(NOW.getTime() - 30_000),
      },
    );
    const before = await t.db.select().from(interests);
    const refusal = await withdrawInterest(t.db, {
      actorToken: person.subjectToken,
      jobId: pair.jobId,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(InterestRefusedError);
    expect((refusal as InterestRefusedError).reason).toBe("already_mutual");
    expect(await t.db.select().from(interests)).toHaveLength(before.length);
    expect(await t.db.select().from(matchCards)).toHaveLength(1);
  });
});

describe("a job that stopped recruiting", () => {
  it("hides a card, a proposal alone and a card with a proposal, keeps their rows, and shows them again once reopened", async () => {
    const person = await seedPerson();
    const card = await seedPair("Card Company");
    const proposal = await seedPair("Proposal Company");
    const both = await seedPair("Card and Proposal Company");
    await seedCard(person.id, card, { position: 0 });
    await seedCard(person.id, both, { position: 1 });
    for (const pair of [proposal, both]) {
      const context = { organizationId: pair.organizationId };
      await seedEngineExposure(t.db, context, {
        personToken: person.subjectToken,
        jobId: pair.jobId,
      });
      await recordInterest(t.db, context, {
        actorToken: randomUUID(),
        direction: "job_to_person",
        kind: "offered",
        personToken: person.subjectToken,
        jobId: pair.jobId,
        occurredAt: NOW,
      });
    }
    const pairs = [card, proposal, both];
    const faces = async (now = NOW) => ({
      person: (await listPersonMatchCards(t.db, { personId: person.id, now }))
        .map((row) => [row.jobId, row.origin, row.proposalOfferedAt !== null])
        .sort(),
      company: await listStandingMatchCardsForJob(t.db, { jobId: card.jobId, now }),
    });
    const before = await faces();
    expect(before.person).toEqual(
      [
        [card.jobId, "round", false],
        [proposal.jobId, "proposal", true],
        [both.jobId, "round", true],
      ].sort(),
    );
    expect(before.company).toHaveLength(1);
    const rows = async () => [
      await t.db.select().from(matchCards).orderBy(matchCards.position),
      await t.db.select().from(interests).orderBy(interests.id),
    ];
    const kept = await rows();

    for (const state of STOPPED_STATES) {
      for (const pair of pairs) await setRecruitmentForTest(t.db, pair, state);
      expect(await faces(), state).toEqual({ person: [], company: [] });
    }
    expect(await rows()).toEqual(kept);

    for (const pair of pairs) await setRecruitmentForTest(t.db, pair, "open");
    expect(await faces()).toEqual(before);
    // Past the card's seven days the proposals are all that returns.
    const past = await faces(new Date(NOW.getTime() + (MATCH_CARD_STANDING_DAYS + 1) * DAY_MS));
    expect(past.person).toEqual(
      [
        [proposal.jobId, "proposal", true],
        [both.jobId, "proposal", true],
      ].sort(),
    );
    expect(past.company).toEqual([]);
  });
});

describe("a person outside matching", () => {
  it.each([
    [
      "not looking and not open to side work",
      { mobility: "not_looking", sideJobDesire: "not_open" },
    ],
    ["no intention chosen", {}],
  ])(
    "%s: the card leaves both sides, the proposals stay with the person, no row changes, and coming back inside the window restores both",
    async (_state, outside) => {
      const person = await seedPerson();
      const card = await seedPair("Card Company");
      const proposal = await seedPair("Proposal Company");
      const both = await seedPair("Card and Proposal Company");
      await seedCard(person.id, card, { position: 0 });
      await seedCard(person.id, both, { position: 1 });
      for (const pair of [proposal, both]) {
        const context = { organizationId: pair.organizationId };
        await seedEngineExposure(t.db, context, {
          personToken: person.subjectToken,
          jobId: pair.jobId,
        });
        await recordInterest(t.db, context, {
          actorToken: randomUUID(),
          direction: "job_to_person",
          kind: "offered",
          personToken: person.subjectToken,
          jobId: pair.jobId,
          occurredAt: NOW,
        });
      }
      /** Replace both intentions, as a preferences save does; an absent key is an intention not chosen. */
      const setIntentions = async (intentions: Record<string, string>) => {
        await t.db
          .update(persons)
          .set({
            resume: sql`(${persons.resume} - 'mobility' - 'sideJobDesire') || ${JSON.stringify(intentions)}::jsonb`,
          })
          .where(eq(persons.id, person.id));
      };
      const faces = async (now: Date) => ({
        person: await listPersonMatchCards(t.db, { personId: person.id, now }),
        round: await listStandingMatchCards(t.db, { personId: person.id, now }),
        company: await listStandingMatchCardsForJob(t.db, { jobId: card.jobId, now }),
      });
      const rows = async () => [
        await t.db.select().from(matchCards).orderBy(matchCards.position),
        await t.db.select().from(interests).orderBy(interests.id),
      ];
      const origins = (cards: Awaited<ReturnType<typeof listPersonMatchCards>>) =>
        cards.map((row) => [row.jobId, row.origin, row.proposalOfferedAt !== null]).sort();
      const proposalsAlone = [
        [proposal.jobId, "proposal", true],
        [both.jobId, "proposal", true],
      ].sort();
      const before = await faces(NOW);
      expect(origins(before.person)).toEqual(
        [
          [card.jobId, "round", false],
          [proposal.jobId, "proposal", true],
          [both.jobId, "round", true],
        ].sort(),
      );
      expect(before.company).toHaveLength(1);
      const kept = await rows();

      await setIntentions(outside);

      const hidden = await faces(NOW);
      expect(hidden.round).toEqual([]);
      expect(hidden.company).toEqual([]);
      expect(origins(hidden.person)).toEqual(proposalsAlone);
      expect(await rows()).toEqual(kept);

      await setIntentions({ mobility: "actively_looking" });

      const lastDay = new Date(NOW.getTime() + (MATCH_CARD_STANDING_DAYS - 1) * DAY_MS);
      expect(await faces(lastDay)).toEqual(before);
      // The seven days ran while the person was away: past them the proposals are all that returns.
      const past = await faces(new Date(NOW.getTime() + (MATCH_CARD_STANDING_DAYS + 1) * DAY_MS));
      expect(past.round).toEqual([]);
      expect(past.company).toEqual([]);
      expect(origins(past.person)).toEqual(proposalsAlone);
      expect(await rows()).toEqual(kept);
    },
  );
});
