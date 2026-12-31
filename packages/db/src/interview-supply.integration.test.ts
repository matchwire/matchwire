import type { CandidateProfile, OrgMemberRole } from "@matchwire/schema";
import { staffRecordViewer } from "./person-record-visibility";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { transitionCandidacy } from "./candidacies";
import {
  getCandidateContinueDecisionForPerson,
  listCandidateDecisionsPage,
  listCandidateDecisionsTop,
} from "./candidate-decisions";
import { countOpenDecisionsFor, listEmployerDecisionsPage } from "./decision-queue";
import {
  confirmInterviewSlot,
  proposeInterviewSlot,
  recordCandidateInterviewVerdict,
  recordInterviewVerdict,
} from "./interview-slots";
import { interviewDoneExists } from "./interview-done";
import { saveJobPeople } from "./job-staff";
import { candidacies, jobs, organizations, orgMemberships, type Person, persons } from "./schema";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);
const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000);

let t: TestDb;
let organizationId: string;
/** Full-staff owner of the seeded job (the queue viewer). */
let hoshino: Person;
/** The applicant. */
let taro: Person;
/** A second candidate (the someone-else's case). */
let hanako: Person;
let jobId: string;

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
    await t.db.insert(organizations).values({ name: "Rechecked Supply Ltd." }).returning(),
  ).id;
  hoshino = await seedMember("Hajime Hoshino", "member");
  taro = await seedPerson("Taro Candidate");
  hanako = await seedPerson("Hana Candidate");
  jobId = await seedJob({ owners: [hoshino.id] });
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedMember(name: string, role: OrgMemberRole = "member"): Promise<Person> {
  const person = await seedPerson(name);
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: person.id, role });
  return person;
}

async function seedJob(overrides: { owners: string[] }): Promise<string> {
  const id = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await saveJobPeople(t.db, context(), {
    jobId: id,
    actorPersonId: null,
    people: { owners: overrides.owners, interviewers: [] },
  });
  return id;
}

/** An interviewing candidacy; optionally with a confirmed slot at the given offset. */
async function seedInterviewing(
  input: { person?: Person; slotDays?: number; slotStartsAt?: Date; slotEndsAt?: Date } = {},
) {
  const person = input.person ?? taro;
  const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "interviewing",
  });
  const startsAt =
    input.slotStartsAt ?? (input.slotDays === undefined ? undefined : daysFromNow(input.slotDays));
  if (startsAt === undefined) return { candidacy, slot: null, person };
  const proposed = await seedInterviewSlotForTest(t.db, context(), {
    candidacyId: candidacy.id,
    startsAt,
    endsAt: input.slotEndsAt,
  });
  const slot = await confirmInterviewSlot(t.db, context(), { slotId: proposed.id });
  return { candidacy, slot, person };
}

async function advanceEntries() {
  const page = await listEmployerDecisionsPage(t.db, context(), { personId: hoshino.id });
  return page.entries.filter((entry) => entry.kind === "advance");
}

async function continueEntries(personId: string) {
  const page = await listCandidateDecisionsPage(t.db, { personId });
  return page.entries.filter((entry) => entry.kind === "continue");
}

describe("employer advance arm — the narrowing", () => {
  it("supplies applied immediately (doneSlot null) — the document-screening leg is unchanged", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    const entries = await advanceEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ ref: candidacy.id, state: "applied", doneSlot: null });
  });

  it("does NOT supply interviewing with zero slots, and not with only a FUTURE confirmed slot", async () => {
    await seedInterviewing({ person: taro });
    await seedInterviewing({ person: hanako, slotDays: 7 });
    expect(await advanceEntries()).toEqual([]);
    // The ledger count shares the arm predicate — it agrees with the page.
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(0);
  });

  it("supplies interviewing once the confirmed slot's effective end passed, keyed on the slot start, carrying the pair material", async () => {
    const { candidacy, slot } = await seedInterviewing({ slotDays: -1 });
    const entries = await advanceEntries();
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    if (entry?.kind !== "advance") throw new Error("advance entry expected");
    expect(entry.ref).toBe(candidacy.id);
    expect(entry.state).toBe("interviewing");
    expect(entry.doneSlot).toMatchObject({
      slotId: slot?.id,
      candidateVerdict: null,
      candidateVerdictAt: null,
    });
    // The wait counts from the interview's start — not from the state change.
    expect(entry.waitingSince.getTime()).toBe(slot?.startsAt.getTime());
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(1);
  });

  it("consumes the interviewing supply when the employer verdict lands (passed — state unchanged)", async () => {
    const { candidacy, slot } = await seedInterviewing({ slotDays: -1 });
    if (slot === null) throw new Error("slot expected");
    await recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" });
    expect(await advanceEntries()).toEqual([]);
    // The candidacy is still interviewing — only the queue seat is consumed.
    const state = first(
      await t.db.select().from(candidacies).where(eq(candidacies.id, candidacy.id)),
    ).state;
    expect(state).toBe("interviewing");
  });

  it("carries the candidate's recorded intent on the entry (the B4 chip material)", async () => {
    const { slot, person } = await seedInterviewing({ slotDays: -1 });
    if (slot === null) throw new Error("slot expected");
    await recordCandidateInterviewVerdict(t.db, {
      personId: person.id,
      slotId: slot.id,
      verdict: "continue",
    });
    const entries = await advanceEntries();
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    if (entry?.kind !== "advance") throw new Error("advance entry expected");
    expect(entry.doneSlot?.candidateVerdict).toBe("continue");
    expect(entry.doneSlot?.candidateVerdictAt).not.toBeNull();
  });
});

describe("candidate continue arm — the supply and consumption", () => {
  it("supplies nothing before the interview happened (future slot / no slot)", async () => {
    await seedInterviewing({ person: taro, slotDays: 7 });
    await seedInterviewing({ person: hanako });
    expect(await continueEntries(taro.id)).toEqual([]);
    expect(await continueEntries(hanako.id)).toEqual([]);
  });

  it("supplies one continue decision after completion (candidacy unit, slot-anchored, completion-keyed) and consumes it on continue — surfacing the intent to the employer", async () => {
    const { candidacy, slot, person } = await seedInterviewing({ slotDays: -1 });
    if (slot === null) throw new Error("slot expected");
    const entries = await continueEntries(person.id);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    if (entry?.kind !== "continue") throw new Error("continue entry expected");
    expect(entry.ref).toBe(candidacy.id);
    expect(entry.slotId).toBe(slot.id);
    expect(entry.jobId).toBe(jobId);
    expect(entry.waitingSince.getTime()).toBe(slot.startsAt.getTime());
    const top = await listCandidateDecisionsTop(t.db, { personId: person.id });
    expect(top.continue.totalCount).toBe(1);
    expect(top.continue.entries).toHaveLength(1);

    await recordCandidateInterviewVerdict(t.db, {
      personId: person.id,
      slotId: slot.id,
      verdict: "continue",
    });
    expect(await continueEntries(person.id)).toEqual([]);
    const topAfter = await listCandidateDecisionsTop(t.db, { personId: person.id });
    expect(topAfter.continue.totalCount).toBe(0);
    // The candidacy stays interviewing; the employer's advance seat remains,
    // now showing the preference to continue (checked in the advance suite).
    expect(
      first(await t.db.select().from(candidacies).where(eq(candidacies.id, candidacy.id))).state,
    ).toBe("interviewing");
  });

  it("withdrawal from a continuation decision clears both sides atomically", async () => {
    const { candidacy, slot, person } = await seedInterviewing({ slotDays: -1 });
    if (slot === null) throw new Error("slot expected");
    expect(await continueEntries(person.id)).toHaveLength(1);
    expect(await advanceEntries()).toHaveLength(1);
    await recordCandidateInterviewVerdict(t.db, {
      personId: person.id,
      slotId: slot.id,
      verdict: "withdraw",
    });
    expect(
      first(await t.db.select().from(candidacies).where(eq(candidacies.id, candidacy.id))).state,
    ).toBe("withdrawn");
    expect(await continueEntries(person.id)).toEqual([]);
    expect(await advanceEntries()).toEqual([]);
  });

  it("the existing four kinds keep their meaning: a proposed FUTURE slot still supplies a slot decision, never a continue one", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(7),
    });
    const page = await listCandidateDecisionsPage(t.db, { personId: taro.id });
    expect(page.entries.map((entry) => entry.kind)).toEqual(["slot"]);
  });
});

describe("the ends_at-based completion boundary — both arms and the SQL form", () => {
  /** `INTERVIEW_DONE` read directly through the SQL EXISTS probe. */
  async function doneExists(candidacyId: string): Promise<boolean> {
    const row = first(
      await t.db
        .select({
          done: sql<boolean>`${interviewDoneExists(organizationId, sql`${candidacies.id}`)}`,
        })
        .from(candidacies)
        .where(eq(candidacies.id, candidacyId)),
    );
    return row.done;
  }

  it("a RUNNING interview (started, effective end ahead) supplies neither arm and reads not-done in SQL", async () => {
    // Started 5 minutes ago, no ends_at → effective end = starts_at + 60min,
    // still ahead: the mid-interview window this predicate exists to close.
    const { candidacy, person } = await seedInterviewing({ slotStartsAt: minutesFromNow(-5) });
    expect(await doneExists(candidacy.id)).toBe(false);
    expect(await advanceEntries()).toEqual([]);
    expect(await continueEntries(person.id)).toEqual([]);
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(0);
  });

  it("supplies both arms once the default window passed (no ends_at) and reads done in SQL", async () => {
    const { candidacy, person } = await seedInterviewing({ slotStartsAt: minutesFromNow(-61) });
    expect(await doneExists(candidacy.id)).toBe(true);
    expect(await advanceEntries()).toHaveLength(1);
    expect(await continueEntries(person.id)).toHaveLength(1);
  });

  it("ends_at wins over the default in BOTH directions — an early end supplies, a late end does not", async () => {
    // Shorter than the default: ends_at passed although starts_at + 60min is ahead.
    const early = await seedInterviewing({
      person: taro,
      slotStartsAt: minutesFromNow(-30),
      slotEndsAt: minutesFromNow(-1),
    });
    // Longer than the default: starts_at + 60min passed but ends_at is ahead.
    const late = await seedInterviewing({
      person: hanako,
      slotStartsAt: minutesFromNow(-90),
      slotEndsAt: minutesFromNow(10),
    });
    expect(await doneExists(early.candidacy.id)).toBe(true);
    expect(await doneExists(late.candidacy.id)).toBe(false);
    expect((await advanceEntries()).map((entry) => entry.ref)).toEqual([early.candidacy.id]);
    expect(await continueEntries(taro.id)).toHaveLength(1);
    expect(await continueEntries(hanako.id)).toEqual([]);
  });
});

describe("getCandidateContinueDecisionForPerson — the detail read's arm parity", () => {
  it("returns the queue entry's exact shape while open, and one indistinguishable null after the answer / for someone else / for garbage", async () => {
    const { candidacy, slot, person } = await seedInterviewing({ slotDays: -1 });
    if (slot === null) throw new Error("slot expected");
    const detail = await getCandidateContinueDecisionForPerson(t.db, {
      personId: person.id,
      candidacyId: candidacy.id,
    });
    expect(detail).toMatchObject({ kind: "continue", ref: candidacy.id, slotId: slot.id });

    // Someone else's decision and garbage ids fold into the same null.
    expect(
      await getCandidateContinueDecisionForPerson(t.db, {
        personId: hanako.id,
        candidacyId: candidacy.id,
      }),
    ).toBeNull();
    expect(
      await getCandidateContinueDecisionForPerson(t.db, {
        personId: person.id,
        candidacyId: "not-a-uuid",
      }),
    ).toBeNull();

    await recordCandidateInterviewVerdict(t.db, {
      personId: person.id,
      slotId: slot.id,
      verdict: "continue",
    });
    expect(
      await getCandidateContinueDecisionForPerson(t.db, {
        personId: person.id,
        candidacyId: candidacy.id,
      }),
    ).toBeNull();
  });
});
