import { randomUUID } from "node:crypto";
import { CANDIDATE_VIEWER, staffRecordViewer } from "./person-record-visibility";
import {
  CANDIDATE_DECISION_KINDS,
  type CandidateDecision,
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  type UnansweredRequirementFact,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgreementRefusedError, answerAgreement, recordAgreement } from "./agreements";
import { recordAgentActivityEventsIfNew } from "./agent-activity";
import { endSelection, ensureCandidacyCore, transitionCandidacy } from "./candidacies";
import { answerMatchCard } from "./match-cards";
import { MATCH_ROUND_SURFACE } from "./match-round";
import {
  getCandidateProposalForPerson,
  getCandidateSlotDecisionForPerson,
  listCandidateDecisionsPage,
  listCandidateDecisionsTop,
  listDecidedRecordsPage,
} from "./candidate-decisions";
import { upsertCandidateJobAssessment } from "./candidate-job-assessments";
import { dismissSuggestion } from "./candidate-suggestions";
import { answerProposal, passMatchCard, proposeJobs, recordInterest } from "./interests";
import {
  declineMaterialRequest,
  fileMaterialRequest,
  fulfillMaterialRequestByGrant,
} from "./material-requests";
import {
  cancelInterviewSlot,
  cancelInterviewSlotForPerson,
  confirmInterviewSlot,
  proposeInterviewSlot,
  recordCandidateInterviewVerdict,
  respondToInterviewSlot,
} from "./interview-slots";
import { findOpenThreadForPair, openThread, postMessage } from "./messaging";
import {
  agreements,
  candidacyTransitions,
  impressions,
  interests,
  interviewSlots,
  jobs,
  matchCards,
  materialRequests,
  organizations,
  orgMemberships,
  type Person,
  persons,
  profileImportSources,
  suggestionDismissals,
  threads,
} from "./schema";
import {
  createTestDb,
  first,
  queueBehindPairLock,
  reachMutualForTest,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "./testing/harness";
import { withTransaction } from "./transaction";

/**
 * Integration tests for the candidate decision-queue read model: the derived arms UNION-merged oldest first,
 * the per-kind home top, and the decision log page. Real database per ADR-0056; every fixture is written
 * through the EXISTING choke points (the read model must agree with what the writers actually produce).
 */

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
  mobility: "open_to_move",
  openToWork: true,
};

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;
let candidate: Person;
let employer: Person;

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
  candidate = await seedPerson("Taro Decision");
  employer = await seedPerson("Hana Recruiter");
  // The seated staff member holds the company's voice as an admin: the
  // reply fence is the routing job's staff and the admins who can see it.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "admin" });
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedJob(
  overrides: { organizationId?: string; title?: string } = {},
): Promise<string> {
  const owner = overrides.organizationId ?? organizationId;
  const title = overrides.title ?? "Founding Engineer";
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
  ).id;
}

/** Relative slot instants because the freshness predicate reads real `now()`. */
const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

/** A `slot` decision: apply, propose FUTURE slots, then pin every slot's arrival time. */
async function seedSlotDecision(input: {
  personId: string;
  waitingSince: Date;
  slotCount?: number;
  organization?: string;
  /** Slot starts relative to real now; defaults to 14, 15, … days in the future. */
  startsAt?: (index: number) => Date;
}): Promise<{ candidacyId: string; jobId: string; slotIds: string[] }> {
  const ctx = { organizationId: input.organization ?? organizationId };
  const jobId = await seedJob({ organizationId: ctx.organizationId });
  // The candidate's own interested verb (the pair's decision), then the record.
  const [person] = await t.db
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, input.personId))
    .limit(1);
  if (person === undefined) throw new Error("seed person missing");
  await recordInterest(t.db, ctx, {
    actorToken: person.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: person.subjectToken,
    jobId,
  });
  const { candidacy } = await openCandidacyForTest(t.db, { personId: input.personId, jobId });
  const slotIds: string[] = [];
  for (let i = 0; i < (input.slotCount ?? 1); i += 1) {
    const slot = await seedInterviewSlotForTest(t.db, ctx, {
      candidacyId: candidacy.id,
      startsAt: input.startsAt?.(i) ?? daysFromNow(14 + i),
    });
    // Pin the arrival time (waiting_since = MIN(created_at) over the group).
    await t.db
      .update(interviewSlots)
      .set({ createdAt: new Date(input.waitingSince.getTime() + i * 60_000) })
      .where(eq(interviewSlots.id, slot.id));
    slotIds.push(slot.id);
  }
  return { candidacyId: candidacy.id, jobId, slotIds };
}

/**
 * A `material` decision — the second cheap kind the ordering fixtures mix
 * with `slot`: an open adhoc ask on a fresh job, arrival time pinned.
 */
async function seedAskDecision(input: {
  personId: string;
  waitingSince: Date;
  organization?: string;
}): Promise<{ ref: string; jobId: string }> {
  const owner = input.organization ?? organizationId;
  const jobId = await seedJob({ organizationId: owner });
  await openCandidacyForTest(t.db, { personId: input.personId, jobId });
  // The asker sits on the asking organization's roster — the seam refuses
  // anyone else (ADR-0185).
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: owner, personId: employer.id, role: "member" })
    .onConflictDoNothing();
  const filed = await fileMaterialRequest(
    t.db,
    { organizationId: owner },
    { jobId, personId: input.personId, kind: "portfolio" },
    employer.id,
  );
  await t.db
    .update(materialRequests)
    .set({ createdAt: input.waitingSince })
    .where(eq(materialRequests.id, filed.request.id));
  return { ref: filed.request.id, jobId };
}

/**
 * A chat on a job topic with NO person-side verb — a shape only seeds produce (production opens a
 * job chat on the mutual transition, which carries the person's `interested`). No decision rides
 * it.
 */
async function seedUntriagedChat(input: {
  personId: string;
  waitingSince: Date;
}): Promise<{ threadId: string; jobId: string }> {
  const jobId = await seedJob();
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: input.personId, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employer.id,
      body: "I saw your background and wanted to talk. Are you available?",
    },
    "employer",
  );
  await t.db
    .update(threads)
    .set({ createdAt: input.waitingSince })
    .where(eq(threads.id, thread.id));
  return { threadId: thread.id, jobId };
}

const at = (day: number, minute = 0) => new Date(Date.UTC(2026, 5, day, 9, minute));

const refs = (entries: CandidateDecision[]) =>
  entries.map((entry) => ({ kind: entry.kind, ref: entry.ref }));

/**
 * The mock's "busy week" fixture: 11 decisions across the slot and material kinds, arrival times pinned so the
 * expected total order is the seed order. Returns the `(kind, ref)` sequence oldest first.
 */
async function seedBusyWeek(): Promise<{ kind: CandidateDecision["kind"]; ref: string }[]> {
  const slot1 = await seedSlotDecision({
    personId: candidate.id,
    waitingSince: at(1),
    slotCount: 2,
  });
  const ask1 = await seedAskDecision({ personId: candidate.id, waitingSince: at(2) });
  const slot2 = await seedSlotDecision({ personId: candidate.id, waitingSince: at(3) });
  const ask2 = await seedAskDecision({ personId: candidate.id, waitingSince: at(4) });
  const ask3 = await seedAskDecision({ personId: candidate.id, waitingSince: at(5) });
  // A tie: two asks at the SAME instant — id ASC breaks it.
  const askTiedA = await seedAskDecision({ personId: candidate.id, waitingSince: at(6) });
  const askTiedB = await seedAskDecision({ personId: candidate.id, waitingSince: at(6) });
  const tied = [askTiedA.ref, askTiedB.ref].sort();
  const slot3 = await seedSlotDecision({ personId: candidate.id, waitingSince: at(7) });
  const ask4 = await seedAskDecision({ personId: candidate.id, waitingSince: at(8) });
  const slot4 = await seedSlotDecision({ personId: candidate.id, waitingSince: at(9) });
  const ask5 = await seedAskDecision({ personId: candidate.id, waitingSince: at(10) });
  return [
    { kind: "slot", ref: slot1.candidacyId },
    { kind: "material", ref: ask1.ref },
    { kind: "slot", ref: slot2.candidacyId },
    { kind: "material", ref: ask2.ref },
    { kind: "material", ref: ask3.ref },
    { kind: "material", ref: tied[0] as string },
    { kind: "material", ref: tied[1] as string },
    { kind: "slot", ref: slot3.candidacyId },
    { kind: "material", ref: ask4.ref },
    { kind: "slot", ref: slot4.candidacyId },
    { kind: "material", ref: ask5.ref },
  ];
}

describe("cross-organization decisions", () => {
  it("merges decisions owed to two employers into one page and one set of counts", async () => {
    const home = await seedSlotDecision({ personId: candidate.id, waitingSince: at(1) });
    const foreignAsk = await seedAskDecision({
      personId: candidate.id,
      waitingSince: at(2),
      organization: otherOrganizationId,
    });
    const foreignSlot = await seedSlotDecision({
      personId: candidate.id,
      waitingSince: at(3),
      organization: otherOrganizationId,
    });

    const page = await listCandidateDecisionsPage(t.db, { personId: candidate.id, limit: 10 });
    expect(refs(page.entries)).toEqual([
      { kind: "slot", ref: home.candidacyId },
      { kind: "material", ref: foreignAsk.ref },
      { kind: "slot", ref: foreignSlot.candidacyId },
    ]);

    // Sets and counts derive from the same predicates, so they agree across
    // employers by construction.
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id, perKind: 3 });
    expect(top.slot.totalCount).toBe(2);
    expect(top.material.totalCount).toBe(1);
    expect(top.material.entries.map((entry) => entry.ref)).toEqual([foreignAsk.ref]);
    expect(top.slot.entries.map((entry) => entry.ref)).toEqual([
      home.candidacyId,
      foreignSlot.candidacyId,
    ]);
  });

  it("names the company from the decision's OWN job, never the reader's anchor", async () => {
    const foreign = await seedAskDecision({
      personId: candidate.id,
      waitingSince: at(1),
      organization: otherOrganizationId,
    });
    const home = await seedAskDecision({ personId: candidate.id, waitingSince: at(2) });

    const page = await listCandidateDecisionsPage(t.db, { personId: candidate.id, limit: 10 });
    const byRef = new Map(page.entries.map((entry) => [entry.ref, entry.subject.companyName]));
    expect(byRef.get(foreign.ref)).toBe("organization B");
    expect(byRef.get(home.ref)).toBe("Acme Ltd.");
  });

  it("keeps the decision log one timeline across employers", async () => {
    const homeJob = await seedJob({ title: "Home Role" });
    const home = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: homeJob });
    const foreignJob = await seedJob({
      organizationId: otherOrganizationId,
      title: "Foreign Role",
    });
    const foreign = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: foreignJob });

    const log = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 10 });
    expect(
      log.entries
        .filter((entry) => entry.recordType === "apply")
        .map((entry) => [entry.ref, entry.subject])
        .sort(),
    ).toEqual(
      [
        [home.candidacy.id, { companyName: "Acme Ltd.", jobTitle: "Home Role" }],
        [foreign.candidacy.id, { companyName: "organization B", jobTitle: "Foreign Role" }],
      ].sort(),
    );
  });
});

/**
 * The numbered pages read every row up to their own last one and show the end,
 * so a page of `limit` must be the start of the whole list. Derived cards ride
 * beside the `limit` rows, so the row count is checked without them.
 */
async function expectPagesStartTheWhole(
  whole: readonly { kind: string; ref: string }[],
  limits: readonly number[],
) {
  const isRow = (entry: { kind: string }) => !["frame", "fact", "match"].includes(entry.kind);
  const rowCount = whole.filter(isRow).length;
  for (const limit of limits) {
    const page = refs(
      (await listCandidateDecisionsPage(t.db, { personId: candidate.id, limit })).entries,
    );
    expect(page, `limit ${limit}`).toEqual(whole.slice(0, page.length));
    expect(page.filter(isRow), `limit ${limit}`).toHaveLength(Math.min(limit, rowCount));
    if (limit >= rowCount) expect(page, `limit ${limit}`).toHaveLength(whole.length);
  }
}

describe("listCandidateDecisionsPage", () => {
  it("every limit returns the oldest rows of the 11-item busy week — the (waiting_since ASC, id ASC) total order", async () => {
    const expected = await seedBusyWeek();

    expect(
      refs((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries),
    ).toEqual(expected.slice(0, 10));
    await expectPagesStartTheWhole(expected, [1, 3, 10, 11, 100]);

    // Waiting times never decrease across the list (oldest first).
    const all = (await listCandidateDecisionsPage(t.db, { personId: candidate.id, limit: 100 }))
      .entries;
    for (let i = 1; i < all.length; i += 1) {
      expect((all[i] as CandidateDecision).waitingSince.getTime()).toBeGreaterThanOrEqual(
        (all[i - 1] as CandidateDecision).waitingSince.getTime(),
      );
    }
  });

  it("carries the slot kind's summary material: its unresponded slots ascending, named by its own job", async () => {
    const slot = await seedSlotDecision({
      personId: candidate.id,
      waitingSince: at(1),
      slotCount: 2,
    });

    const { entries } = await listCandidateDecisionsPage(t.db, {
      personId: candidate.id,
    });
    const [slotEntry] = entries;
    if (slotEntry?.kind !== "slot") throw new Error("fixture order broke");
    expect(slotEntry.ref).toBe(slot.candidacyId);
    expect(slotEntry.slots.map((entry) => entry.slotId)).toEqual(slot.slotIds);
    expect(slotEntry.subject).toEqual({
      companyName: "Acme Ltd.",
      jobTitle: "Founding Engineer",
    });
  });

  it("a job-topic chat with no person-side verb is no decision — untouched, saved or answered, the page and the home buckets read zero", async () => {
    await seedUntriagedChat({ personId: candidate.id, waitingSince: at(1) });
    const saved = await seedUntriagedChat({ personId: candidate.id, waitingSince: at(2) });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "saved",
      personToken: candidate.subjectToken,
      jobId: saved.jobId,
    });
    const answered = await seedUntriagedChat({ personId: candidate.id, waitingSince: at(3) });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: answered.jobId,
    });

    expect(await listCandidateDecisionsPage(t.db, { personId: candidate.id })).toEqual({
      entries: [],
    });
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    for (const kind of CANDIDATE_DECISION_KINDS) {
      expect(top[kind].totalCount, kind).toBe(0);
    }
  });

  it("excludes decided slots and candidacies from their queue arms", async () => {
    // slot: all slots responded → gone; cancelled-only → gone; terminal candidacy → gone.
    const responded = await seedSlotDecision({ personId: candidate.id, waitingSince: at(3) });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: responded.slotIds[0] as string,
      response: "accepted",
    });
    const cancelled = await seedSlotDecision({ personId: candidate.id, waitingSince: at(4) });
    await cancelInterviewSlot(t.db, context(), { slotId: cancelled.slotIds[0] as string });
    const terminal = await seedSlotDecision({ personId: candidate.id, waitingSince: at(5) });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: terminal.candidacyId,
      to: "withdrawn",
      actorToken: candidate.subjectToken,
    });
    // A partially-responded candidacy STAYS, listing only the unresponded slot.
    const partial = await seedSlotDecision({
      personId: candidate.id,
      waitingSince: at(6),
      slotCount: 2,
    });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: partial.slotIds[0] as string,
      response: "declined",
    });

    const { entries } = await listCandidateDecisionsPage(t.db, {
      personId: candidate.id,
    });
    expect(refs(entries)).toEqual([{ kind: "slot", ref: partial.candidacyId }]);
    const partialEntry = entries[0];
    if (partialEntry?.kind !== "slot") throw new Error("fixture order broke");
    expect(partialEntry.slots.map((slot) => slot.slotId)).toEqual([partial.slotIds[1]]);
  });

  it("drops past-only slot decisions and lists only future slots for a mixed candidacy", async () => {
    // Every slot already past: the response demand is stale — the arm entry
    // is structurally gone (the past facts stay on the pipeline detail).
    await seedSlotDecision({
      personId: candidate.id,
      waitingSince: at(1),
      startsAt: () => daysFromNow(-1),
    });
    // Mixed: one just-past slot (boundary pin — seconds before now) and one
    // future slot: the entry lives, listing ONLY the future slot.
    const mixed = await seedSlotDecision({
      personId: candidate.id,
      waitingSince: at(2),
      slotCount: 2,
      startsAt: (index) => (index === 0 ? new Date(Date.now() - 5_000) : daysFromNow(2)),
    });

    const { entries } = await listCandidateDecisionsPage(t.db, {
      personId: candidate.id,
    });
    expect(refs(entries)).toEqual([{ kind: "slot", ref: mixed.candidacyId }]);
    const [entry] = entries;
    if (entry?.kind !== "slot") throw new Error("fixture broke");
    expect(entry.slots.map((slot) => slot.slotId)).toEqual([mixed.slotIds[1]]);

    // The top buckets share the predicate — count and page cannot disagree.
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.slot.totalCount).toBe(1);
    expect(top.slot.entries.map((decision) => decision.ref)).toEqual([mixed.candidacyId]);
  });

  it("isolates by PERSON while missing or erased people read as an empty page", async () => {
    // The target person's single decision…
    const own = await seedAskDecision({ personId: candidate.id, waitingSince: at(1) });
    // …someone else's decisions in the same organization…
    const neighbour = await seedPerson("Colleague");
    await seedSlotDecision({ personId: neighbour.id, waitingSince: at(2) });
    await seedAskDecision({ personId: neighbour.id, waitingSince: at(4) });
    // …and a whole other organization's material.
    const foreigner = await seedPerson("Separate Company");
    await seedAskDecision({
      personId: foreigner.id,
      waitingSince: at(5),
      organization: otherOrganizationId,
    });

    const { entries } = await listCandidateDecisionsPage(t.db, {
      personId: candidate.id,
    });
    expect(refs(entries)).toEqual([{ kind: "material", ref: own.ref }]);

    // This queue belongs to the person across all organizations.
    const foreignPage = await listCandidateDecisionsPage(t.db, { personId: foreigner.id });
    expect(foreignPage.entries.map((entry) => entry.kind)).toEqual(["material"]);

    // Unknown and garbage ids: one indistinguishable empty page.
    for (const personId of [randomUUID(), "not-a-uuid"]) {
      expect(await listCandidateDecisionsPage(t.db, { personId })).toEqual({
        entries: [],
      });
    }
  });

  it("pages tied slots by reference and refuses an offset on a mixed queue", async () => {
    const personId = candidate.id;
    const refs = [];
    for (let i = 0; i < 3; i++)
      refs.push((await seedSlotDecision({ personId, waitingSince: at(1) })).candidacyId);
    refs.sort();
    for (const offset of [0, 2]) {
      const page = await listCandidateDecisionsPage(t.db, {
        personId,
        kind: "slot",
        limit: 2,
        offset,
      });
      expect(page.entries.map((entry) => entry.ref)).toEqual(refs.slice(offset, offset + 2));
    }
    await expect(listCandidateDecisionsPage(t.db, { personId, offset: 0 })).rejects.toThrow(
      RangeError,
    );
    for (const offset of [-1, 1.5, Number.MAX_SAFE_INTEGER]) {
      await expect(
        listCandidateDecisionsPage(t.db, { personId, kind: "slot", offset }),
      ).rejects.toThrow(RangeError);
      await expect(listDecidedRecordsPage(t.db, { personId, offset })).rejects.toThrow(RangeError);
    }
  });

  it("kind narrows the page to one arm with the same order, and a derived kind's tab reads only its own cards", async () => {
    await seedBusyWeek();
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id, perKind: 1 });
    for (const kind of ["slot", "continue", "material", "proposal"] as const) {
      const page = await listCandidateDecisionsPage(t.db, {
        personId: candidate.id,
        kind,
        limit: 100,
      });
      expect(
        page.entries.every((entry) => entry.kind === kind),
        kind,
      ).toBe(true);
      expect(page.entries, kind).toHaveLength(top[kind].totalCount);
    }
    // The mixed page's order, restricted to one kind, is that kind's page.
    const mixed = await listCandidateDecisionsPage(t.db, { personId: candidate.id, limit: 100 });
    const asks = await listCandidateDecisionsPage(t.db, {
      personId: candidate.id,
      kind: "material",
      limit: 100,
    });
    expect(asks.entries.map((entry) => entry.ref)).toEqual(
      mixed.entries.filter((entry) => entry.kind === "material").map((entry) => entry.ref),
    );
    // A shorter page inside one kind is the start of that kind's sequence.
    const first = await listCandidateDecisionsPage(t.db, {
      personId: candidate.id,
      kind: "material",
      limit: 2,
    });
    expect(first.entries.map((entry) => entry.ref)).toEqual(
      asks.entries.slice(0, 2).map((entry) => entry.ref),
    );
    // The derived kinds read no SQL row: an empty tab, never another kind's cards.
    const frame = await listCandidateDecisionsPage(t.db, { personId: candidate.id, kind: "frame" });
    expect(frame).toEqual({ entries: [] });
    const fact = await listCandidateDecisionsPage(t.db, { personId: candidate.id, kind: "fact" });
    expect(fact).toEqual({ entries: [] });
  });
});

describe("one decision per active fact uses its ID as ref and latest record as waitingSince", () => {
  /** One published posting read with `gaps` recorded at `generatedAt` — the fact's source. */
  async function seedGapAssessment(
    gaps: readonly string[],
    generatedAt: Date,
    unanswered: readonly UnansweredRequirementFact[] = [],
  ): Promise<string> {
    const jobId = await seedJob();
    await upsertCandidateJobAssessment(t.db, context(), {
      personId: candidate.id,
      jobId,
      payload: {
        gaps: gaps as ["skills"],
        ...(unanswered.length > 0 && { unanswered: [...unanswered] }),
      },
      inputDigest: `digest-${gaps.join("-")}-${generatedAt.toISOString()}`,
      generatedAt,
    });
    return jobId;
  }

  it("Top returns fact items and counts together for two facts and one proposal, with totalCount 2 at perKind 1, ref from sourceRef and waitingSince from sourceEvent.occurredAt (AC3)", async () => {
    // The person's skills and desired salary are both empty (the minimal resume), and one
    // posting recorded both slots; a second, newer posting recorded the salary slot again.
    await seedGapAssessment(["skills", "salary_desire"], at(1));
    const newer = await seedGapAssessment(["salary_desire"], at(3));
    const ask = await seedAskDecision({ personId: candidate.id, waitingSince: at(2) });

    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.fact.totalCount).toBe(2);
    expect(refs(top.fact.entries)).toEqual([
      { kind: "fact", ref: "skills" },
      { kind: "fact", ref: "desiredSalary" },
    ]);
    const skills = top.fact.entries[0];
    expect(skills?.waitingSince).toEqual(at(1));
    expect(skills?.waitingSince).toEqual(skills?.suggestion.sourceEvent.occurredAt);
    expect(skills?.subject).toEqual({ companyName: "", jobTitle: null });
    expect(skills?.suggestion.ruleKey).toBe("skills_empty");
    // The salary fact is dated on its NEWEST recording and names that posting.
    const salary = top.fact.entries[1];
    expect(salary?.waitingSince).toEqual(at(3));
    expect(salary?.suggestion.sourceEvent).toMatchObject({ jobId: newer, count: 2 });
    expect(top.material).toMatchObject({ totalCount: 1 });
    expect(top.material.entries[0]?.ref).toBe(ask.ref);

    const one = await listCandidateDecisionsTop(t.db, { personId: candidate.id, perKind: 1 });
    expect(one.fact.totalCount).toBe(2);
    expect(refs(one.fact.entries)).toEqual([{ kind: "fact", ref: "skills" }]);
  });

  it("Page interleaves facts with proposals by waitingSince without repeating cards at any limit (AC3)", async () => {
    await seedGapAssessment(["skills"], at(1));
    const askA = await seedAskDecision({ personId: candidate.id, waitingSince: at(2) });
    await seedGapAssessment(["salary_desire"], at(3));
    const askB = await seedAskDecision({ personId: candidate.id, waitingSince: at(4) });
    const expected = [
      { kind: "fact", ref: "skills" },
      { kind: "material", ref: askA.ref },
      { kind: "fact", ref: "desiredSalary" },
      { kind: "material", ref: askB.ref },
    ];

    const whole = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(refs(whole.entries)).toEqual(expected);

    await expectPagesStartTheWhole(expected, [1, 2, 3]);
  });

  /** A posting's structured requirement the (empty) section leaves unanswered — one record per axis. */
  const requirement = (
    axis: "language" | "education" | "certification",
    sectionId: "languages" | "education" | "certificates",
  ): UnansweredRequirementFact => ({ kind: "requirement", axis, name: null, sectionId });
  const proficiency = (name: string): UnansweredRequirementFact => ({
    kind: "requirement",
    axis: "skill_proficiency",
    name,
    sectionId: "proficiency",
  });
  /** The nightly run's norm: ONE assessment records four facts at ONE instant. */
  const seedFourFactsAtOneInstant = (generatedAt: Date) =>
    seedGapAssessment(["skills"], generatedAt, [
      requirement("certification", "certificates"),
      requirement("education", "education"),
      requirement("language", "languages"),
    ]);
  const factRefs = (entries: CandidateDecision[]) =>
    entries.filter((entry) => entry.kind === "fact").map((entry) => entry.ref);

  it("home and list prioritize simultaneous facts as skills, languages, education then certificates, leaving certificates off the three-card home view", async () => {
    await seedFourFactsAtOneInstant(at(1));

    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.fact.totalCount).toBe(4);
    expect(new Set(top.fact.entries.map((entry) => entry.waitingSince.getTime()))).toEqual(
      new Set([at(1).getTime()]),
    );
    expect(top.fact.entries.map((entry) => entry.ref)).toEqual([
      "skills",
      "languages",
      "education",
    ]);

    const all = ["skills", "languages", "education", "certificates"];
    const tab = await listCandidateDecisionsPage(t.db, { personId: candidate.id, kind: "fact" });
    expect(tab.entries.map((entry) => entry.ref)).toEqual(all);
    const later = await listCandidateDecisionsPage(t.db, {
      personId: candidate.id,
      kind: "fact",
      offset: 2,
      limit: 2,
    });
    expect(factRefs(later.entries)).toEqual(all.slice(2));
    const mixed = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(factRefs(mixed.entries)).toEqual(all);
  });

  it("older certificates precede higher-priority skills because time wins", async () => {
    await seedGapAssessment([], at(1), [requirement("certification", "certificates")]);
    await seedGapAssessment(["skills"], at(2));

    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.fact.entries.map((entry) => entry.ref)).toEqual(["certificates", "skills"]);
    const tab = await listCandidateDecisionsPage(t.db, { personId: candidate.id, kind: "fact" });
    expect(tab.entries.map((entry) => entry.ref)).toEqual(["certificates", "skills"]);
  });

  it("repeated reads order simultaneous proficiency cards by ref before languages", async () => {
    await t.db
      .update(persons)
      .set({
        resume: {
          ...resume,
          skills: [
            { name: "Rust", provenance: "provided" },
            { name: "Go", provenance: "provided" },
          ],
        } as CandidateProfile,
      })
      .where(eq(persons.id, candidate.id));
    await seedGapAssessment([], at(1), [
      requirement("language", "languages"),
      proficiency("Rust"),
      proficiency("Go"),
    ]);

    const expected = ["proficiency:go", "proficiency:rust", "languages"];
    for (let read = 0; read < 3; read += 1) {
      const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
      expect(top.fact.entries.map((entry) => entry.ref)).toEqual(expected);
      const tab = await listCandidateDecisionsPage(t.db, { personId: candidate.id, kind: "fact" });
      expect(tab.entries.map((entry) => entry.ref)).toEqual(expected);
    }
  });

  it("limit 1 reproduces the full order of four simultaneous facts between requests exactly once", async () => {
    const askA = await seedAskDecision({ personId: candidate.id, waitingSince: at(1) });
    await seedFourFactsAtOneInstant(at(2));
    const askB = await seedAskDecision({ personId: candidate.id, waitingSince: at(3) });
    const expected = [
      { kind: "material", ref: askA.ref },
      { kind: "fact", ref: "skills" },
      { kind: "fact", ref: "languages" },
      { kind: "fact", ref: "education" },
      { kind: "fact", ref: "certificates" },
      { kind: "material", ref: askB.ref },
    ];

    const whole = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(refs(whole.entries)).toEqual(expected);

    await expectPagesStartTheWhole(expected, [1, 2, 3]);
  });

  it("same-millisecond requests A and B precede four facts exactly once, and limit 1 holds the facts back", async () => {
    const askA = await seedAskDecision({ personId: candidate.id, waitingSince: at(1) });
    const askB = await seedAskDecision({ personId: candidate.id, waitingSince: at(1) });
    await seedFourFactsAtOneInstant(at(1));
    // The two asks tie on the instant: id ASC breaks it, and the cards follow BOTH rows.
    const asks = [askA.ref, askB.ref].sort().map((ref) => ({ kind: "material" as const, ref }));
    const expected = [
      ...asks,
      { kind: "fact", ref: "skills" },
      { kind: "fact", ref: "languages" },
      { kind: "fact", ref: "education" },
      { kind: "fact", ref: "certificates" },
    ];

    const whole = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(refs(whole.entries)).toEqual(expected);

    // Limit 1 cuts between the two asks, so no fact may come before the second one.
    await expectPagesStartTheWhole(expected, [1, 2]);
  });

  it("limits 1 and 2 preserve X at t1, A then B then a fact at t2 and C at t3", async () => {
    const askX = await seedAskDecision({ personId: candidate.id, waitingSince: at(1) });
    const askA = await seedAskDecision({ personId: candidate.id, waitingSince: at(2) });
    const askB = await seedAskDecision({ personId: candidate.id, waitingSince: at(2) });
    await seedGapAssessment(["skills"], at(2));
    const askC = await seedAskDecision({ personId: candidate.id, waitingSince: at(3) });
    const tied = [askA.ref, askB.ref].sort().map((ref) => ({ kind: "material" as const, ref }));
    const expected = [
      { kind: "material", ref: askX.ref },
      ...tied,
      { kind: "fact", ref: "skills" },
      { kind: "material", ref: askC.ref },
    ];

    const whole = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(refs(whole.entries)).toEqual(expected);

    // Limit 2 cuts inside the t2 pair; limit 3 ends on it.
    await expectPagesStartTheWhole(expected, [1, 2, 3, 4]);
  });

  it("returns an empty fact branch and zero count without facts", async () => {
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.fact).toEqual({ entries: [], totalCount: 0 });
    const page = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(page.entries.filter((entry) => entry.kind === "fact")).toEqual([]);
  });
});

describe("listCandidateDecisionsTop", () => {
  it("returns up to three oldest entries and a total per kind with remaining count equal to totalCount minus entries.length", async () => {
    const expected = await seedBusyWeek();
    const slots = expected.filter((entry) => entry.kind === "slot");
    const asks = expected.filter((entry) => entry.kind === "material");

    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    // slot: 4 total, oldest 3 shown — the fourth is the newest, so it is the one cut.
    expect(refs(top.slot.entries)).toEqual(slots.slice(0, 3));
    expect(top.slot.totalCount).toBe(4);
    expect(top.slot.entries.map((entry) => entry.ref)).not.toContain(slots[3]?.ref);
    expect(top.slot.totalCount - top.slot.entries.length).toBe(1);
    // material: 7 total, oldest 3 shown.
    expect(refs(top.material.entries)).toEqual(asks.slice(0, 3));
    expect(top.material.totalCount).toBe(7);
    expect(top.material.totalCount - top.material.entries.length).toBe(4);
  });

  it("refuses an out-of-range perKind; a missing person reads eight empty buckets and no round line", async () => {
    await expect(
      listCandidateDecisionsTop(t.db, { personId: candidate.id, perKind: 0 }),
    ).rejects.toThrow(RangeError);
    const empty = { entries: [], totalCount: 0 };
    expect(await listCandidateDecisionsTop(t.db, { personId: randomUUID() })).toEqual({
      proposal: empty,
      agreement: empty,
      slot: empty,
      continue: empty,
      material: empty,
      frame: empty,
      fact: empty,
      match: empty,
      matchRoundNote: null,
    });
  });
});

describe("match decisions use job refs and round order with one entry per active card", () => {
  it("Top reads one round with counts, facts and four comparison axes, Page preserves round order across filters and the next read summarizes completed answers", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Taro Match",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Taro Match" },
            work: [{ name: "Current Employer Ltd.", position: "SRE" }],
            desiredLocations: ["JP-13"],
            desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
            mobility: "actively_looking",
          } as unknown as CandidateProfile,
          onboardedAt: new Date("2026-08-01T00:00:00Z"),
        })
        .returning(),
    );
    const pairs: { organizationId: string; jobId: string }[] = [];
    for (const [index, name] of ["Company A", "Company B", "Company C"].entries()) {
      const organizationId = first(
        await t.db.insert(organizations).values({ name }).returning(),
      ).id;
      const jobId = first(
        await t.db
          .insert(jobs)
          .values({
            organizationId,
            title: `${name} job`,
            posting: {
              schemaVersion: JOB_POSTING_VERSION,
              title: `${name} job`,
              description: "Run the platform.",
              hiringOrganization: { name },
              jobLocation: index === 2 ? "JP-27" : "JP-13",
              baseSalary: { currency: "JPY", min: 7_000_000, max: 9_000_000, unit: "YEAR" },
              remote: "hybrid",
            },
            publishedAt: new Date("2026-09-01T00:00:00Z"),
          })
          .returning(),
      ).id;
      pairs.push({ organizationId, jobId });
      await recordAgentActivityEventsIfNew(t.db, { organizationId }, [
        {
          personId: person.id,
          kind: "frame_matched",
          jobId,
          occurredAt: new Date(`2026-09-1${index}T00:00:00Z`),
          provenance: "inferred",
        },
      ]);
    }

    const top = await listCandidateDecisionsTop(t.db, { personId: person.id, perKind: 2 });
    expect(top.matchRoundNote).toBeNull();
    expect(top.match.totalCount).toBe(3);
    expect(top.match.entries).toHaveLength(2);
    const [firstCard] = top.match.entries;
    expect(firstCard).toMatchObject({
      kind: "match",
      ref: pairs[0]?.jobId,
      jobId: pairs[0]?.jobId,
      organizationId: pairs[0]?.organizationId,
      round: 1,
      position: 0,
      subject: { companyName: "Company A", jobTitle: "Company A job" },
      facts: { title: "Company A job", remote: "hybrid", published: true },
      fit: { salary: "fit", workstyle: "fit", occupation: "none", location: "fit" },
      // The box opens empty until the draft job writes, and the star is off.
      draft: null,
      saved: false,
    });

    const page = await listCandidateDecisionsPage(t.db, { personId: person.id, kind: "match" });
    expect(
      page.entries.map((entry) => [entry.ref, entry.kind === "match" ? entry.position : -1]),
    ).toEqual(pairs.map((pair, index) => [pair.jobId, index]));
    expect(page.entries[2]).toMatchObject({ fit: { location: "out" } });
    const mixed = await listCandidateDecisionsPage(t.db, { personId: person.id });
    expect(
      mixed.entries.filter((entry) => entry.kind === "match").map((entry) => entry.ref),
    ).toEqual(pairs.map((pair) => pair.jobId));

    // Answer every card: the read that finds the round empty reports the line.
    for (const pair of pairs) {
      expect(
        await answerMatchCard(t.db, { personId: person.id, jobId: pair.jobId, answer: "passed" }),
      ).toBe(true);
    }
    const closed = await listCandidateDecisionsTop(t.db, { personId: person.id });
    expect(closed.match).toEqual({ entries: [], totalCount: 0 });
    expect(closed.matchRoundNote).toEqual({ answered: 3, drawn: 0 });
  });
});

describe("match cards with proposals inside and outside a round", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const DRAWN = new Date(Date.now() - DAY_MS);

  async function seedMatchedPerson(): Promise<Person> {
    return first(
      await t.db
        .insert(persons)
        .values({
          name: "Jiro Match",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Jiro Match" },
            work: [{ name: "Current Employer Ltd.", position: "SRE" }],
            desiredLocations: ["JP-13"],
            mobility: "actively_looking",
          } as unknown as CandidateProfile,
          onboardedAt: new Date("2026-08-01T00:00:00Z"),
        })
        .returning(),
    );
  }
  async function seedCompanyJob(name: string): Promise<{ organizationId: string; jobId: string }> {
    const organizationId = first(await t.db.insert(organizations).values({ name }).returning()).id;
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: `${name} job`,
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: `${name} job`,
            description: "Run the platform.",
            hiringOrganization: { name },
            jobLocation: "JP-13",
          },
          publishedAt: new Date("2026-09-01T00:00:00Z"),
        })
        .returning(),
    ).id;
    return { organizationId, jobId };
  }
  async function seedCard(
    personId: string,
    pair: { organizationId: string; jobId: string },
    position: number,
  ): Promise<void> {
    await t.db.insert(matchCards).values({ personId, ...pair, drawnAt: DRAWN, round: 1, position });
  }
  async function offer(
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
  const cardsOf = (entries: readonly CandidateDecision[]) =>
    entries.flatMap((entry) =>
      entry.kind === "match"
        ? [[entry.jobId, entry.origin, entry.round, entry.position, entry.proposal] as const]
        : [],
    );

  it("adds a proposal to its current card in place and orders other jobs by oldest proposal before the round (AC1–2)", async () => {
    const person = await seedMatchedPerson();
    const a = await seedCompanyJob("Company A");
    const b = await seedCompanyJob("Company B");
    const late = await seedCompanyJob("Later Proposer");
    const early = await seedCompanyJob("Earlier Proposer");
    await seedCard(person.id, a, 0);
    await seedCard(person.id, b, 1);
    const before = await listCandidateDecisionsPage(t.db, { personId: person.id, kind: "match" });
    expect(cardsOf(before.entries)).toEqual([
      [a.jobId, "round", 1, 0, null],
      [b.jobId, "round", 1, 1, null],
    ]);
    const offeredB = new Date(DRAWN.getTime() + 60_000);
    const offeredEarly = new Date(DRAWN.getTime() + 120_000);
    const offeredLate = new Date(DRAWN.getTime() + 180_000);
    await offer(person, late, offeredLate);
    await offer(person, early, offeredEarly);
    await offer(person, b, offeredB);

    const expected = [
      [early.jobId, "proposal", null, null, { offeredAt: offeredEarly }],
      [late.jobId, "proposal", null, null, { offeredAt: offeredLate }],
      [a.jobId, "round", 1, 0, null],
      [b.jobId, "round", 1, 1, { offeredAt: offeredB }],
    ];
    const tab = await listCandidateDecisionsPage(t.db, { personId: person.id, kind: "match" });
    expect(cardsOf(tab.entries)).toEqual(expected);
    const window = await listCandidateDecisionsPage(t.db, {
      personId: person.id,
      kind: "match",
      offset: 1,
      limit: 2,
    });
    expect(cardsOf(window.entries)).toEqual(expected.slice(1, 3));
    const top = await listCandidateDecisionsTop(t.db, { personId: person.id, perKind: 3 });
    expect(top.match.totalCount).toBe(4);
    expect(cardsOf(top.match.entries)).toEqual(expected.slice(0, 3));
    // The round card keeps its own row as its identity and its draw as its wait.
    const roundCard = tab.entries[3];
    if (roundCard?.kind !== "match") throw new Error("expected a match decision");
    expect(roundCard.waitingSince).toEqual(DRAWN);
    expect(await t.db.select().from(matchCards)).toHaveLength(2);
    expect(
      await t.db.select().from(impressions).where(eq(impressions.surface, MATCH_ROUND_SURFACE)),
    ).toHaveLength(0);
  });

  it("responding with interest creates a mutual match and removes proposal cards inside and outside the round (AC5)", async () => {
    const person = await seedMatchedPerson();
    const inRound = await seedCompanyJob("Company A");
    const outside = await seedCompanyJob("Company B");
    await seedCard(person.id, inRound, 0);
    await offer(person, inRound, new Date(DRAWN.getTime() + 60_000));
    await offer(person, outside, new Date(DRAWN.getTime() + 120_000));
    for (const pair of [inRound, outside]) {
      const result = await recordInterest(
        t.db,
        { organizationId: pair.organizationId },
        {
          actorToken: person.subjectToken,
          direction: "person_to_job",
          kind: "interested",
          personToken: person.subjectToken,
          jobId: pair.jobId,
          note: "A short note.",
          occurredAt: new Date(DRAWN.getTime() + 300_000),
        },
      );
      expect(result.state.mutual).toBe(true);
      expect(result.outcome?.kind).toBe("mutual_interest");
      expect(
        await findOpenThreadForPair(t.db, {
          organizationId: pair.organizationId,
          personId: person.id,
        }),
      ).not.toBeNull();
    }
    expect(
      (await listCandidateDecisionsPage(t.db, { personId: person.id, kind: "match" })).entries,
    ).toEqual([]);
    expect(first(await t.db.select().from(matchCards)).answer).toBe("interested");
    const records = await listDecidedRecordsPage(t.db, { personId: person.id });
    expect(records.entries).toMatchObject([
      { recordType: "interest", outcome: "interested" },
      { recordType: "interest", outcome: "interested" },
    ]);
  });

  it("extra proposals neither prevent the next round nor count toward its completion total (AC3)", async () => {
    const person = await seedMatchedPerson();
    const proposed = await seedCompanyJob("Proposing Company");
    const matched = await seedCompanyJob("Matching Company");
    // clock-free: proposal timestamps only order cards and responses. No reader compares them to a cutoff.
    await offer(person, proposed, new Date("2026-09-16T00:00:00Z"));
    await recordAgentActivityEventsIfNew(t.db, { organizationId: matched.organizationId }, [
      {
        personId: person.id,
        kind: "frame_matched",
        jobId: matched.jobId,
        occurredAt: new Date("2026-09-10T00:00:00Z"),
        provenance: "inferred",
      },
    ]);
    // The proposal card stands alone — and the read still puts out the first round.
    const drawn = await listCandidateDecisionsTop(t.db, { personId: person.id });
    expect(cardsOf(drawn.match.entries).map(([jobId, origin]) => [jobId, origin])).toEqual([
      [proposed.jobId, "proposal"],
      [matched.jobId, "round"],
    ]);
    expect(drawn.matchRoundNote).toBeNull();
    // Answering the proposal card does not count toward the round's line.
    await passMatchCard(t.db, { personId: person.id, jobId: proposed.jobId });
    await passMatchCard(t.db, { personId: person.id, jobId: matched.jobId });
    const closed = await listCandidateDecisionsTop(t.db, { personId: person.id });
    expect(closed.match).toEqual({ entries: [], totalCount: 0 });
    expect(closed.matchRoundNote).toEqual({ answered: 1, drawn: 0 });
  });

  it("moves a proposed pair outside the round after its seven-day window expires (AC4)", async () => {
    const person = await seedMatchedPerson();
    const pair = await seedCompanyJob("Company A");
    const old = new Date(Date.now() - 8 * DAY_MS);
    await t.db
      .insert(matchCards)
      .values({ personId: person.id, ...pair, drawnAt: old, round: 1, position: 0 });
    const offeredAt = new Date(old.getTime() + DAY_MS);
    await offer(person, pair, offeredAt);
    const page = await listCandidateDecisionsPage(t.db, { personId: person.id, kind: "match" });
    expect(cardsOf(page.entries)).toEqual([[pair.jobId, "proposal", null, null, { offeredAt }]]);
    const card = page.entries[0];
    if (card?.kind !== "match") throw new Error("expected a match decision");
    expect(card.waitingSince).toEqual(offeredAt);
  });
});

describe("listDecidedRecordsPage — the slot line's status and the interview arm (D-139)", () => {
  it("the slot line carries the slot's status NOW and its start; the person's own cancellation is an interview line sharing the ref at cancelled_at with no undo; the company's cancellation adds no line", async () => {
    const jobId = await seedJob();
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    const own = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: own.id,
      response: "accepted",
    });
    await confirmInterviewSlot(t.db, context(), { slotId: own.id });

    const before = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 10 });
    expect(before.entries.filter((entry) => entry.recordType !== "apply")).toEqual([
      expect.objectContaining({
        recordType: "slot",
        ref: own.id,
        outcome: "accepted",
        slotStatus: "confirmed",
        interviewStartsAt: own.startsAt,
      }),
    ]);

    const cancelled = await cancelInterviewSlotForPerson(t.db, {
      personId: candidate.id,
      slotId: own.id,
      availabilityNote: "Weekday evenings",
    });
    const after = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 10 });
    const lines = after.entries.filter((entry) => entry.recordType !== "apply");
    // Newest first: the cancellation's own line, then the confirmation's line as the fact it was.
    expect(lines).toEqual([
      {
        recordType: "interview",
        ref: own.id,
        decidedAt: cancelled.cancelledAt,
        subject: { companyName: "Acme Ltd.", jobTitle: expect.any(String) },
        interviewStartsAt: own.startsAt,
      },
      expect.objectContaining({
        recordType: "slot",
        ref: own.id,
        outcome: "accepted",
        slotStatus: "cancelled",
      }),
    ]);
    expect(after.total).toBe(before.total + 1);

    await t.db
      .update(interviewSlots)
      .set({ respondedAt: cancelled.cancelledAt })
      .where(eq(interviewSlots.id, own.id));
    for (const [offset, recordType] of ["interview", "slot"].entries()) {
      const page = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 1, offset });
      expect(page.entries).toMatchObject([{ ref: own.id, recordType }]);
      expect(page.total).toBe(after.total);
    }

    // The company's cancellation is the counterpart's fact: no interview line.
    const theirs = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(5),
    });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: theirs.id,
      response: "accepted",
    });
    await confirmInterviewSlot(t.db, context(), { slotId: theirs.id });
    await cancelInterviewSlot(t.db, context(), { slotId: theirs.id });
    const final = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 10 });
    expect(
      final.entries
        .filter((entry) => entry.ref === theirs.id)
        .map((entry) => [entry.recordType, entry.recordType === "slot" ? entry.slotStatus : null]),
    ).toEqual([["slot", "cancelled"]]);
    expect(final.entries.filter((entry) => entry.recordType === "interview")).toHaveLength(1);
  });
});

describe("listDecidedRecordsPage — mutual arm", () => {
  it("adds a mutual row only when the employer proposes last and records candidate-initiated mutuality as interest via proposal", async () => {
    const laterProposal = await seedJob({ title: "Proposed Later" });
    const answeredProposal = await seedJob();
    await seedEngineExposure(t.db, context(), {
      personToken: candidate.subjectToken,
      jobId: answeredProposal,
    });
    // Interested first, the company's proposal second: the mutual line.
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: laterProposal,
      note: "I am interested in your company.",
      occurredAt: at(1),
    });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId: laterProposal,
      occurredAt: at(2),
    });
    // The proposal first, answered interested: the person's own row says it.
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId: answeredProposal,
      occurredAt: at(3),
    });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: answeredProposal,
      occurredAt: at(4),
    });

    const page = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 10 });
    expect(
      page.entries.map((entry) => [
        entry.recordType,
        "jobId" in entry ? entry.jobId : null,
        "outcome" in entry ? entry.outcome : null,
        "via" in entry ? entry.via : null,
      ]),
    ).toEqual([
      ["interest", answeredProposal, "interested", "proposal"],
      ["mutual", null, null, null],
      ["interest", laterProposal, "interested", "conversation"],
    ]);
    const mutual = page.entries.find((entry) => entry.recordType === "mutual");
    expect(mutual?.decidedAt.getTime()).toBe(at(2).getTime());
    expect(mutual?.subject).toEqual({
      companyName: "Acme Ltd.",
      jobTitle: "Proposed Later",
    });
  });
});

describe("listDecidedRecordsPage — a selection on a job that ended before an interview was proposed", () => {
  const selectionLines = async () =>
    (await listDecidedRecordsPage(t.db, { personId: candidate.id })).entries.flatMap((entry) =>
      entry.recordType === "apply" || entry.recordType === "continue"
        ? [[entry.recordType, entry.subject.jobTitle]]
        : [],
    );

  it("says the end and never a move into selection, and keeps the move of a record that ran, also without an interview", async () => {
    const mutualOnly = await seedJob({ title: "Mutual Only" });
    await reachMutualForTest(t.db, {
      personId: candidate.id,
      jobId: mutualOnly,
      occurredAt: at(1),
    });
    await endSelection(
      t.db,
      { side: "candidate", personId: candidate.id },
      {
        seat: { kind: "job", jobId: mutualOnly, personId: candidate.id },
        actorToken: candidate.subjectToken,
      },
    );
    expect(await selectionLines()).toEqual([["continue", "Mutual Only"]]);

    // A record of the retired application path: opened, and ended later without an interview.
    const ran = await seedJob({ title: "Ran" });
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId: ran,
      occurredAt: at(2),
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "declined",
    });
    expect(await selectionLines()).toEqual([
      ["continue", "Mutual Only"],
      ["apply", "Ran"],
    ]);
  });
});

describe("listDecidedRecordsPage — fact arm", () => {
  it("written / none / later rows ride the log newest first as recordType fact, named by ruleKey + sourceRef, in one order with the other arms", async () => {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
    const later = await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "skill_proficiency_missing",
      sourceRef: "proficiency:typescript",
      kind: "later",
    });
    await tick();
    // An application (the apply arm) between the answer rows: the log is ONE timeline.
    const jobId = await seedJob();
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    await tick();
    const none = await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "desired_salary_empty",
      sourceRef: "desiredSalary",
      kind: "none",
    });
    await tick();
    // The coordinator's record, as the profile save's one path writes it.
    const [written] = await t.db
      .insert(suggestionDismissals)
      .values({
        personId: candidate.id,
        ruleKey: "skills_empty",
        sourceRef: "skills",
        kind: "written",
      })
      .returning();
    if (written === undefined) throw new Error("expected a written row");

    const page = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 10 });
    expect(page.entries.map((entry) => [entry.recordType, entry.ref])).toEqual([
      ["fact", written.id],
      ["fact", none.id],
      ["apply", candidacy.id],
      ["fact", later.id],
    ]);
    const first = page.entries[0];
    expect(first).toMatchObject({
      recordType: "fact",
      ruleKey: "skills_empty",
      sourceRef: "skills",
      outcome: "written",
      subject: { companyName: "", jobTitle: null },
    });
    expect(page.entries[1]).toMatchObject({ outcome: "none", ruleKey: "desired_salary_empty" });
    expect(page.entries[3]).toMatchObject({
      outcome: "later",
      ruleKey: "skill_proficiency_missing",
      sourceRef: "proficiency:typescript",
    });

    // A shorter page is the start of the same timeline, whichever arm its last row comes from.
    for (const limit of [1, 2, 3]) {
      const start = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit });
      expect(start.entries).toEqual(page.entries.slice(0, limit));
      expect(start.total).toBe(page.total);
    }

    // Another person's answers are invisible.
    const other = await listDecidedRecordsPage(t.db, { personId: employer.id });
    expect(other.entries).toEqual([]);
  });
});

describe("listDecidedRecordsPage", () => {
  it("combines applications, slot responses and triage acceptance or refusal newest first, and a longer page adds the older ones", async () => {
    // Capture rows forbid UPDATE (append-only triggers), so the fixture
    // writes CHRONOLOGICALLY through the real verbs, a tick apart — the
    // decided_at sequence IS the write sequence.
    const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
    // The seed's interested verb records a decision (the pair's `interested`).
    const slotSeed = await seedSlotDecision({ personId: candidate.id, waitingSince: at(1) });
    await tick();
    // Slot response (decided_at = responded_at).
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: slotSeed.slotIds[0] as string,
      response: "accepted",
    });
    await tick();
    // Scout-triage acceptance and withdrawal.
    const accepted = await seedUntriagedChat({ personId: candidate.id, waitingSince: at(2) });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: accepted.jobId,
    });
    await tick();
    const passed = await seedUntriagedChat({ personId: candidate.id, waitingSince: at(3) });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "withdrawn",
      personToken: candidate.subjectToken,
      jobId: passed.jobId,
      rationale: "We will pass this time",
    });

    const page = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 3 });
    expect(
      page.entries.map((entry) => [entry.recordType, "outcome" in entry ? entry.outcome : null]),
    ).toEqual([
      ["interest", "withdrawn"],
      ["interest", "interested"],
      ["slot", "accepted"],
    ]);
    // The whole log's total rides every page, whatever the limit.
    expect(page.total).toBe(5);

    const whole = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 6 });
    expect(whole.total).toBe(5);
    expect(whole.entries).toHaveLength(5);
    expect(whole.entries.slice(0, 3)).toEqual(page.entries);
    // The seed records the interested verb and then opens the candidacy in a
    // second write, so the `interest` row and the candidacies arm's `apply`
    // row stand next to each other — their relative order is not the
    // assertion's subject.
    expect(
      whole.entries
        .slice(3)
        .map((entry) => entry.recordType)
        .sort(),
    ).toEqual([
      // The application itself is the apply record.
      "apply",
      // the seed's own decision: the pair's interested verb (the verb IS a decision).
      "interest",
    ]);

    // Newest first across the whole log.
    for (let i = 1; i < whole.entries.length; i += 1) {
      expect(whole.entries[i]?.decidedAt.getTime()).toBeLessThanOrEqual(
        whole.entries[i - 1]?.decidedAt.getTime() ?? 0,
      );
    }
  });

  it("isolates by person/organization and refuses a bad limit like the queue page", async () => {
    const neighbour = await seedPerson("Colleague");
    const seed = await seedSlotDecision({ personId: neighbour.id, waitingSince: at(1) });
    await respondToInterviewSlot(t.db, {
      personId: neighbour.id,
      slotId: seed.slotIds[0] as string,
      response: "accepted",
    });

    expect((await listDecidedRecordsPage(t.db, { personId: candidate.id })).entries).toEqual([]);
    expect(await listDecidedRecordsPage(t.db, { personId: randomUUID() })).toEqual({
      entries: [],
      total: 0,
    });
    await expect(
      listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 0 }),
    ).rejects.toThrow(RangeError);
  });

  it("keeps a direct application as an apply record after withdrawal", async () => {
    const jobId = await seedJob({ title: "Platform Engineer" });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });

    const { entries } = await listDecidedRecordsPage(t.db, {
      personId: candidate.id,
    });
    const applyRows = entries.filter((entry) => entry.recordType === "apply");
    expect(applyRows).toHaveLength(1);
    expect(applyRows[0]).toMatchObject({
      recordType: "apply",
      ref: candidacy.id,
      subject: { companyName: "Acme Ltd.", jobTitle: "Platform Engineer" },
    });
    expect(applyRows[0]?.decidedAt.getTime()).toBe(candidacy.appliedAt.getTime());

    // Withdrawing transitions the candidacy while its append-only history record remains.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
    });
    const after = await listDecidedRecordsPage(t.db, { personId: candidate.id });
    expect(
      after.entries.filter((entry) => entry.recordType === "apply").map((entry) => entry.ref),
    ).toEqual([candidacy.id]);
    // A withdrawal recorded by staff on the person's behalf (no actor, or
    // another actor) is not the person's decision: the withdrawal arm stays
    // silent while the apply line stands.
    expect(after.entries.filter((entry) => entry.recordType === "continue")).toEqual([]);
  });
});

describe("listDecidedRecordsPage — withdrawal arm", () => {
  const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 60 * 60 * 1000);

  /** The person's accepted, confirmed interview on a job seat whose window already closed. */
  async function doneInterview(): Promise<{ candidacyId: string; jobId: string; slotId: string }> {
    const seed = await seedSlotDecision({ personId: candidate.id, waitingSince: at(1) });
    const slotId = seed.slotIds[0] as string;
    await respondToInterviewSlot(t.db, { personId: candidate.id, slotId, response: "accepted" });
    await confirmInterviewSlot(t.db, context(), { slotId });
    // Scheduling state is mutable (no capture trigger): move the window into the past.
    await t.db
      .update(interviewSlots)
      .set({ startsAt: hoursFromNow(-3), endsAt: hoursFromNow(-2) })
      .where(eq(interviewSlots.id, slotId));
    return { candidacyId: seed.candidacyId, jobId: seed.jobId, slotId };
  }

  it("AC1: job withdrawal adds a continue row after application with the job title, transition ref and occurred_at matching candidate_verdict_at", async () => {
    const { candidacyId, slotId } = await doneInterview();
    const written = await recordCandidateInterviewVerdict(t.db, {
      personId: candidate.id,
      slotId,
      verdict: "withdraw",
    });
    const transition = first(
      await t.db
        .select()
        .from(candidacyTransitions)
        .where(eq(candidacyTransitions.candidacyId, candidacyId)),
    );
    expect(transition).toMatchObject({ toState: "withdrawn", actorToken: candidate.subjectToken });

    const page = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 10 });
    const withdrawn = page.entries.filter((entry) => entry.recordType === "continue");
    expect(withdrawn).toEqual([
      {
        recordType: "continue",
        ref: transition.id,
        decidedAt: transition.occurredAt,
        subject: { companyName: "Acme Ltd.", jobTitle: "Founding Engineer" },
      },
    ]);
    expect(withdrawn[0]?.decidedAt.getTime()).toBe(written.candidateVerdictAt?.getTime());
    // Newer than the selection's own apply line, which stays.
    const order = page.entries.map((entry) => entry.recordType);
    expect(order.indexOf("continue")).toBeLessThan(order.indexOf("apply"));
    expect(
      page.entries.filter((entry) => entry.recordType === "apply").map((entry) => entry.ref),
    ).toEqual([candidacyId]);
  });

  it("AC1: agreement withdrawal includes agreementId with null jobId and jobTitle", async () => {
    const jobId = await seedJob({ title: "Agreement job" });
    await reachMutualForTest(t.db, {
      personId: candidate.id,
      jobId,
      employerToken: employer.subjectToken,
    });
    const thread = await findOpenThreadForPair(t.db, {
      organizationId,
      personId: candidate.id,
    });
    if (thread === undefined) throw new Error("the mutual did not open the pair's chat");
    const { agreementId } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId: thread.id,
    });
    // The seat opens only on agreed terms the person proceeded with (the
    // `proceed` line is the agreement arm's own; this test reads the withdrawal).
    await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });
    const opened = await withTransaction(t.db, (tx) =>
      ensureCandidacyCore(tx, context(), {
        personId: candidate.id,
        seat: { kind: "agreement", agreementId },
        occurredAt: new Date(),
      }),
    );
    // Both room withdrawal and the post-interview card write this row.
    await transitionCandidacy(t.db, CANDIDATE_VIEWER, {
      candidacyId: opened.candidacy.id,
      to: "withdrawn",
      actorToken: candidate.subjectToken,
    });
    const page = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 10 });
    expect(page.entries.filter((entry) => entry.recordType === "continue")).toMatchObject([
      {
        recordType: "continue",
        subject: { companyName: "Acme Ltd.", jobTitle: null },
      },
    ]);
  });

  it("AC4: continuing produces no transition and no extra row", async () => {
    const { candidacyId, slotId } = await doneInterview();
    await recordCandidateInterviewVerdict(t.db, {
      personId: candidate.id,
      slotId,
      verdict: "continue",
    });
    expect(
      await t.db
        .select()
        .from(candidacyTransitions)
        .where(eq(candidacyTransitions.candidacyId, candidacyId)),
    ).toEqual([]);
    const page = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 10 });
    expect(page.entries.filter((entry) => entry.recordType === "continue")).toEqual([]);
  });

  it("AC5: every shorter page is the start of the one combined timeline", async () => {
    const { slotId } = await doneInterview();
    await recordCandidateInterviewVerdict(t.db, {
      personId: candidate.id,
      slotId,
      verdict: "withdraw",
    });
    const whole = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit: 10 });
    // interested (seed) + apply + slot response + withdrawal.
    expect(whole.entries.map((entry) => entry.recordType).sort()).toEqual(
      ["apply", "continue", "interest", "slot"].sort(),
    );
    for (const limit of [1, 2, 3]) {
      const start = await listDecidedRecordsPage(t.db, { personId: candidate.id, limit });
      expect(start.entries).toEqual(whole.entries.slice(0, limit));
    }
  });

  it("the arm's predicate rides the parent's subject_token index on every partition: EXPLAIN under enable_seqscan = off scans candidacy_transitions_*_subject_token_idx, never a Seq Scan", async () => {
    // The branch reads `subject_token = person AND to_state = 'withdrawn' AND
    // actor_token = person`. The table is the monthly partition parent
    // (ADR-0114), so the plan is an Append over the children and each child
    // must reach its clone of the parent's `subject_token` index. EXPLAIN
    // cannot carry bind parameters: PREPARE the probe and EXPLAIN EXECUTE it
    // with literals (the custom plan — production's planning shape).
    // `enable_seqscan = off` turns "no usable index" into a disabled Seq Scan
    // instead of a plausible plan, so the index-name assertion cannot pass
    // vacuously (the pre-index tree answered exactly that: one Seq Scan per
    // partition).
    const personToken = candidate.subjectToken;
    const plan = await t.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const probe = tx
        .select({ id: candidacyTransitions.id })
        .from(candidacyTransitions)
        .where(
          and(
            eq(candidacyTransitions.subjectToken, personToken),
            eq(candidacyTransitions.toState, "withdrawn"),
            eq(candidacyTransitions.actorToken, personToken),
          ),
        );
      const { sql: text, params } = probe.toSQL();
      const literal = (value: unknown) => `'${String(value).replaceAll("'", "''")}'`;
      // A prepared statement outlives a rolled-back transaction on the same
      // connection, so the DEALLOCATE runs whether or not the EXPLAIN throws.
      await tx.execute(sql.raw(`PREPARE withdrawal_arm_planner_probe AS ${text}`));
      try {
        const result = await tx.execute(
          sql.raw(
            `EXPLAIN EXECUTE withdrawal_arm_planner_probe(${params.map(literal).join(", ")})`,
          ),
        );
        return (result.rows as Array<{ "QUERY PLAN": string }>)
          .map((row) => row["QUERY PLAN"])
          .join("\n");
      } finally {
        await tx.execute(sql.raw("DEALLOCATE withdrawal_arm_planner_probe"));
      }
    });
    const partitions = await t.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pg_inherits
      WHERE inhparent = 'public.candidacy_transitions'::regclass
    `);
    const childScans = plan.match(
      /(?:Index Scan using|Bitmap Index Scan on) candidacy_transitions_\w+_subject_token_idx/g,
    );
    // One index scan per partition (month partitions + DEFAULT; the probe
    // carries no occurred_at bound, so nothing prunes) and no Seq Scan at all.
    expect(childScans, plan).toHaveLength(first(partitions.rows).n);
    expect(plan).not.toContain("Seq Scan");
  });
});

describe("material arm", () => {
  /** An open ask beyond the default: apply (relationship), then an adhoc file. */
  async function seedMaterialDecision(input: { note?: string } = {}): Promise<{
    requestId: string;
    jobId: string;
  }> {
    const jobId = await seedJob({ title: "Material Engineer" });
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    const filed = await fileMaterialRequest(
      t.db,
      context(),
      {
        jobId,
        personId: candidate.id,
        kind: "portfolio",
        ...(input.note !== undefined && { note: input.note }),
      },
      employer.id,
    );
    return { requestId: filed.request.id, jobId };
  }

  it("an open request rides the queue as kind material with its ask facts; answering removes it", async () => {
    const { requestId, jobId } = await seedMaterialDecision({
      note: "Please send the latest version",
    });
    const page = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    const entry = page.entries.find((decision) => decision.kind === "material");
    expect(entry).toMatchObject({
      kind: "material",
      ref: requestId,
      jobId,
      materialKind: "portfolio",
      detail: null,
      origin: "adhoc",
      note: "Please send the latest version",
    });
    expect(entry?.subject.companyName).toBe("Acme Ltd.");
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.material.totalCount).toBe(1);
    expect(top.material.entries[0]?.ref).toBe(requestId);
    await declineMaterialRequest(t.db, {
      requestId,
      actorPersonId: candidate.id,
    });
    const after = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(after.material.totalCount).toBe(0);
    expect(
      (await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries.filter(
        (decision) => decision.kind === "material",
      ),
    ).toHaveLength(0);
  });

  it("resolved rows never ride, and another person's open ask is invisible", async () => {
    const { requestId } = await seedMaterialDecision();
    await fulfillMaterialRequestByGrant(t.db, {
      requestId,
      actorPersonId: candidate.id,
      sourceId: first(
        await t.db
          .insert(profileImportSources)
          .values({
            personId: candidate.id,
            kind: "file_document",
            ref: "imports/test/portfolio.pdf",
            label: "Portfolio.pdf",
            status: "drafted",
          })
          .returning(),
      ).id,
    });
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.material.totalCount).toBe(0);
    // The other person's queue never sees the candidate's rows.
    const foreign = await listCandidateDecisionsPage(t.db, { personId: employer.id });
    expect(foreign.entries.filter((decision) => decision.kind === "material")).toHaveLength(0);
  });
});

describe("agreement decisions use one entry per company record and only proceed enters history", () => {
  /** A mutual pair whose chat the composer opened, then the company's record in it. */
  async function seedAgreement(input: { from: Date }) {
    const jobId = await seedJob({ title: "Agreement job" });
    await reachMutualForTest(t.db, {
      personId: candidate.id,
      jobId,
      employerToken: employer.subjectToken,
    });
    const thread = await findOpenThreadForPair(t.db, {
      organizationId,
      personId: candidate.id,
    });
    if (thread === undefined) throw new Error("the mutual did not open the pair's chat");
    const { agreementId } = await recordAgreement(
      t.db,
      { organizationId },
      { actorPersonId: employer.id, threadId: thread.id },
    );
    await t.db
      .update(agreements)
      .set({ recordedAt: input.from })
      .where(eq(agreements.id, agreementId));
    return { agreementId, threadId: thread.id, jobId };
  }

  it("the record is one seat (ref = the record, waitingSince = recorded_at, the company, no job); proceed removes it from the queue and lands ONE decided record with no job; decline removes it and lands nothing", async () => {
    const { agreementId, threadId } = await seedAgreement({ from: at(2) });
    const page = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(refs(page.entries)).toEqual([{ kind: "agreement", ref: agreementId }]);
    const item = page.entries[0];
    if (item?.kind !== "agreement") throw new Error("expected an agreement decision");
    expect(item).toMatchObject({
      waitingSince: at(2),
      subject: { companyName: "Acme Ltd.", jobTitle: null },
      threadId,
    });
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.agreement.totalCount).toBe(1);
    expect(refs(top.agreement.entries)).toEqual([{ kind: "agreement", ref: agreementId }]);

    const person = first(
      await t.db
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, candidate.id)),
    );
    await answerAgreement(t.db, {
      personToken: person.subjectToken,
      agreementId,
      answer: "proceed",
    });
    expect(
      refs((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries),
    ).toEqual([]);
    expect((await listCandidateDecisionsTop(t.db, { personId: candidate.id })).agreement).toEqual({
      entries: [],
      totalCount: 0,
    });
    const log = await listDecidedRecordsPage(t.db, { personId: candidate.id });
    const record = log.entries.find((entry) => entry.recordType === "agreement");
    expect(record).toMatchObject({
      recordType: "agreement",
      ref: agreementId,
      subject: { companyName: "Acme Ltd.", jobTitle: null },
    });
    expect(record !== undefined && "jobId" in record).toBe(false);

    const again = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    }).catch((error: unknown) => error);
    // The topic already IS the agreement after the proceed: the company cannot record again here.
    expect(again).toBeInstanceOf(AgreementRefusedError);
  });

  it("decline leaves the queue and the log alone", async () => {
    const { agreementId } = await seedAgreement({ from: at(3) });
    const person = first(
      await t.db
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, candidate.id)),
    );
    await answerAgreement(t.db, {
      personToken: person.subjectToken,
      agreementId,
      answer: "decline",
    });
    expect(
      refs((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries),
    ).toEqual([]);
    const log = await listDecidedRecordsPage(t.db, { personId: candidate.id });
    expect(log.entries.filter((entry) => entry.recordType === "agreement")).toEqual([]);
  });
});

describe("proposal decisions show one terms row per company and leave jobs to match cards", () => {
  /** A resume the engine's eligibility predicate admits (the proposal's cannot_propose gate). */
  const readyResume = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Proposal Recipient" },
    work: [{ name: "Acme", position: "Developer" }],
    desiredLocations: ["JP-13"],
    mobility: "open_to_move",
    openToWork: true,
  } as unknown as CandidateProfile;

  async function seedProposals(input: { jobCount: number; from: Date }) {
    const person = first(
      await t.db
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, candidate.id))
        .limit(1),
    );
    const jobIds: string[] = [];
    for (let i = 0; i < input.jobCount; i += 1) {
      jobIds.push(await seedJob({ title: `Job ${i + 1}` }));
    }
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: person.subjectToken, jobId: jobIds[0] as string },
    );
    await proposeJobs(
      t.db,
      { organizationId },
      {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds,
        occurredAt: input.from,
      },
    );
    return { personToken: person.subjectToken, jobIds };
  }

  beforeEach(async () => {
    await t.db.update(persons).set({ resume: readyResume }).where(eq(persons.id, candidate.id));
  });

  /** The person's match entries as `[jobId, origin, offeredAt, round]` — the proposal cards' whole identity. */
  const matchCardsOf = (entries: readonly CandidateDecision[]) =>
    entries.flatMap((entry) =>
      entry.kind === "match"
        ? [[entry.jobId, entry.origin, entry.proposal?.offeredAt ?? null, entry.round] as const]
        : [],
    );

  it("passing behind a save under the pair lock succeeds and timestamps the answer at the pass no earlier than the save", async () => {
    // Backdate the proposal. Neither writer receives a timestamp.
    const { personToken, jobIds } = await seedProposals({
      jobCount: 1,
      from: new Date(Date.now() - 60_000),
    });
    const jobId = jobIds[0] as string;
    const [saved, passed] = await queueBehindPairLock(t.db, { organizationId, personToken }, [
      () =>
        recordInterest(t.db, context(), {
          actorToken: personToken,
          direction: "person_to_job",
          kind: "saved",
          personToken,
          jobId,
        }),
      () => passMatchCard(t.db, { personId: candidate.id, jobId }),
    ] as const);
    expect(saved.status).toBe("fulfilled");
    if (passed.status === "rejected") throw passed.reason;
    const own = await t.db
      .select({ kind: interests.kind, occurredAt: interests.occurredAt })
      .from(interests)
      .where(and(eq(interests.jobId, jobId), eq(interests.direction, "person_to_job")));
    const savedRow = own.find((row) => row.kind === "saved");
    const passedRow = own.find((row) => row.kind === "passed");
    if (savedRow === undefined || passedRow === undefined) {
      throw new Error("expected the saved row and the passed row");
    }
    expect(passedRow.occurredAt.getTime()).toBeGreaterThanOrEqual(savedRow.occurredAt.getTime());
    expect(passed.value).toEqual({
      cardFolded: false,
      proposalPassed: true,
      passedAt: passedRow.occurredAt,
    });
  });

  it("job proposals create individually answerable match cards outside the round without proposal entries, match_cards writes or exposures", async () => {
    const { personToken, jobIds } = await seedProposals({
      jobCount: 3,
      from: at(1),
    });
    // One instant for the whole proposal — the tie breaks on job id.
    const sorted = [...jobIds].sort();
    const page = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(page.entries.filter((entry) => entry.kind === "proposal")).toEqual([]);
    expect(matchCardsOf(page.entries)).toEqual(
      sorted.map((jobId) => [jobId, "proposal", at(1), null]),
    );
    const card = page.entries[0];
    if (card?.kind !== "match") throw new Error("expected a match decision");
    expect(card).toMatchObject({
      ref: sorted[0],
      waitingSince: at(1),
      organizationId,
      position: null,
      draft: null,
      saved: false,
      facts: { published: true },
    });
    const offeredRow = first(
      await t.db
        .select({ id: interests.id })
        .from(interests)
        .where(and(eq(interests.jobId, sorted[0] as string), eq(interests.kind, "offered"))),
    );
    expect(card.cardId).toBe(offeredRow.id);
    expect(
      matchCardsOf(
        (await listCandidateDecisionsPage(t.db, { personId: candidate.id, kind: "match" })).entries,
      ),
    ).toEqual(sorted.map((jobId) => [jobId, "proposal", at(1), null]));

    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id, perKind: 2 });
    expect(top.proposal).toEqual({ entries: [], totalCount: 0 });
    expect(top.match.totalCount).toBe(3);
    expect(top.match.entries.map((entry) => entry.jobId)).toEqual(sorted.slice(0, 2));
    // No round was drawn or closed by these cards: the line stays silent.
    expect(top.matchRoundNote).toBeNull();
    // The seat of a company that proposed jobs only is not found.
    expect(
      await getCandidateProposalForPerson(t.db, { personId: candidate.id, organizationId }),
    ).toBeNull();
    expect(await t.db.select().from(matchCards)).toHaveLength(0);
    expect(
      await t.db.select().from(impressions).where(eq(impressions.surface, MATCH_ROUND_SURFACE)),
    ).toHaveLength(0);

    // Each answer folds its own card: a pass, a pass, an interest.
    expect(
      await passMatchCard(t.db, { personId: candidate.id, jobId: sorted[1] as string, now: at(2) }),
    ).toEqual({ cardFolded: false, proposalPassed: true, passedAt: at(2) });
    expect(
      await passMatchCard(t.db, { personId: candidate.id, jobId: sorted[2] as string, now: at(3) }),
    ).toEqual({ cardFolded: false, proposalPassed: true, passedAt: at(3) });
    expect(
      matchCardsOf((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries),
    ).toEqual([[sorted[0], "proposal", at(1), null]]);
    const mutual = await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: personToken,
        direction: "person_to_job",
        kind: "interested",
        personToken,
        jobId: sorted[0] as string,
        note: "I am interested in your infrastructure.",
        occurredAt: at(4),
      },
    );
    expect(mutual.state.mutual).toBe(true);
    expect((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries).toEqual(
      [],
    );
    expect((await listCandidateDecisionsTop(t.db, { personId: candidate.id })).match).toEqual({
      entries: [],
      totalCount: 0,
    });
    expect(await t.db.select().from(matchCards)).toHaveLength(0);
  });

  it("declines stay out of history, interest records mutuality and a new proposal restores the card at its new time", async () => {
    const { personToken, jobIds } = await seedProposals({
      jobCount: 2,
      from: at(1),
    });
    await passMatchCard(t.db, { personId: candidate.id, jobId: jobIds[0] as string, now: at(2) });
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: personToken,
        direction: "person_to_job",
        kind: "interested",
        personToken,
        jobId: jobIds[1] as string,
        occurredAt: at(3),
      },
    );
    const records = await listDecidedRecordsPage(t.db, { personId: candidate.id });
    expect(records.entries).toMatchObject([
      { recordType: "interest", outcome: "interested", jobId: jobIds[1] },
    ]);

    // A fresh proposal of the passed job stands its card up again, dated on the new proposal.
    await proposeJobs(
      t.db,
      { organizationId },
      {
        actorToken: employer.subjectToken,
        personToken,
        jobIds: [jobIds[0] as string],
        occurredAt: at(5),
      },
    );
    expect(
      matchCardsOf((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries),
    ).toEqual([[jobIds[0], "proposal", at(5), null]]);
    expect((await listDecidedRecordsPage(t.db, { personId: candidate.id })).entries).toHaveLength(
      1,
    );
  });

  it("unpublishing a proposed job hides its card and rejects answers", async () => {
    const { jobIds } = await seedProposals({
      jobCount: 2,
      from: at(1),
    });
    const [jobA, jobB] = jobIds as [string, string];
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobA));
    expect(
      matchCardsOf((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries),
    ).toEqual([[jobB, "proposal", at(1), null]]);
    expect(await passMatchCard(t.db, { personId: candidate.id, jobId: jobA })).toBeNull();
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobB));
    expect((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries).toEqual(
      [],
    );
    expect((await listCandidateDecisionsTop(t.db, { personId: candidate.id })).match).toEqual({
      entries: [],
      totalCount: 0,
    });
  });

  it("shows waiting proposals even to inactive candidates without starting a round", async () => {
    const { jobIds } = await seedProposals({
      jobCount: 1,
      from: at(1),
    });
    await t.db
      .update(persons)
      .set({
        resume: {
          ...readyResume,
          mobility: "not_looking",
          openToWork: false,
        } as unknown as CandidateProfile,
      })
      .where(eq(persons.id, candidate.id));
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(matchCardsOf(top.match.entries)).toEqual([[jobIds[0], "proposal", at(1), null]]);
    expect(await t.db.select().from(matchCards)).toHaveLength(0);
  });

  it("paginates two companies' terms proposals by waiting_since and ref", async () => {
    const personToken = first(
      await t.db
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, candidate.id)),
    ).subjectToken;
    for (const [organization, minutes] of [
      [otherOrganizationId, 2],
      [organizationId, 1],
    ] as const) {
      const job = await seedJob({ organizationId: organization, title: "Job" });
      await seedEngineExposure(t.db, { organizationId: organization }, { personToken, jobId: job });
      await proposeJobs(
        t.db,
        { organizationId: organization },
        {
          actorToken: employer.subjectToken,
          personToken,
          jobIds: [],
          terms: true,
          occurredAt: at(minutes),
        },
      );
    }
    const first1 = await listCandidateDecisionsPage(t.db, { personId: candidate.id, limit: 1 });
    expect(refs(first1.entries)).toEqual([{ kind: "proposal", ref: organizationId }]);
    const both = await listCandidateDecisionsPage(t.db, { personId: candidate.id, limit: 2 });
    expect(refs(both.entries)).toEqual([
      { kind: "proposal", ref: organizationId },
      { kind: "proposal", ref: otherOrganizationId },
    ]);
    expect(
      (await listCandidateDecisionsTop(t.db, { personId: candidate.id })).proposal.totalCount,
    ).toBe(2);
  });

  it("a terms-only proposal starts with null answer and the recorded waitingSince, separates job cards, closes independently and records only interest via proposal", async () => {
    const personToken = first(
      await t.db
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, candidate.id)),
    ).subjectToken;
    const job = await seedJob({ title: "Job 1" });
    await seedEngineExposure(t.db, context(), { personToken, jobId: job });
    const propose = (input: { jobIds: string[]; terms?: true; minutes: number }) =>
      proposeJobs(t.db, context(), {
        actorToken: employer.subjectToken,
        personToken,
        jobIds: input.jobIds,
        ...(input.terms !== undefined && { terms: input.terms }),
        occurredAt: at(input.minutes),
      });
    const proposalItem = async () => {
      const page = await listCandidateDecisionsPage(t.db, {
        personId: candidate.id,
        kind: "proposal",
      });
      expect(refs(page.entries)).toEqual([{ kind: "proposal", ref: organizationId }]);
      const item = page.entries[0];
      if (item?.kind !== "proposal") throw new Error("expected a proposal decision");
      return item;
    };
    const termsOnly = await propose({ jobIds: [], terms: true, minutes: 1 });
    const agreementId = termsOnly.terms?.agreementId as string;
    let item = await proposalItem();
    expect(item).not.toHaveProperty("jobs");
    expect(item.terms).toMatchObject({ agreementId, offeredAt: at(1), answer: null });
    expect(item.waitingSince).toEqual(at(1));
    expect(
      await getCandidateProposalForPerson(t.db, { personId: candidate.id, organizationId }),
    ).toMatchObject({
      open: true,
      waitingSince: at(1),
      arrivedAt: at(1),
      terms: { agreementId },
    });
    // The same organization in upper case is the same seat.
    expect(
      await getCandidateProposalForPerson(t.db, {
        personId: candidate.id,
        organizationId: organizationId.toUpperCase(),
      }),
    ).toMatchObject({ open: true, terms: { agreementId } });

    // A job beside the terms: the item keeps the terms row alone; the job is a match card.
    await propose({ jobIds: [job], minutes: 2 });
    item = await proposalItem();
    expect(item).not.toHaveProperty("jobs");
    expect(item.terms.answer).toBeNull();
    expect(item.waitingSince).toEqual(at(1));
    expect(
      matchCardsOf((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries),
    ).toEqual([[job, "proposal", at(2), null]]);

    // The terms passed: the seat leaves the queue while the job's card still stands.
    await answerProposal(t.db, {
      personToken,
      organizationId,
      agreementId,
      answer: "pass",
      occurredAt: at(3),
    });
    const afterTerms = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(afterTerms.entries.filter((entry) => entry.kind === "proposal")).toEqual([]);
    expect(matchCardsOf(afterTerms.entries)).toEqual([[job, "proposal", at(2), null]]);
    expect(
      await getCandidateProposalForPerson(t.db, { personId: candidate.id, organizationId }),
    ).toMatchObject({
      open: false,
      // Answered: nothing waits, yet the arrival the list showed still stands.
      waitingSince: null,
      arrivedAt: at(1),
      // The answer's instant is the row's own, read back from it.
      terms: {
        answer: {
          kind: "passed",
          at: first(await t.db.select().from(agreements).where(eq(agreements.id, agreementId)))
            .answeredAt,
          threadId: null,
        },
      },
    });
    expect((await listDecidedRecordsPage(t.db, { personId: candidate.id })).entries).toEqual([]);

    // The job answered too: nothing stands.
    expect(await passMatchCard(t.db, { personId: candidate.id, jobId: job, now: at(4) })).toEqual({
      cardFolded: false,
      proposalPassed: true,
      passedAt: at(4),
    });
    expect((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries).toEqual(
      [],
    );

    // A fresh terms proposal re-opens the seat with the terms alone (the
    // latest record); interested is mutual that holds no job — the decided
    // record says via 'proposal', and no seat of any kind remains.
    const again = await propose({ jobIds: [], terms: true, minutes: 5 });
    item = await proposalItem();
    expect(item).not.toHaveProperty("jobs");
    expect(item.terms).toMatchObject({ agreementId: again.terms?.agreementId, answer: null });
    expect(item.waitingSince).toEqual(at(5));
    const answered = await answerProposal(t.db, {
      personToken,
      organizationId,
      agreementId: again.terms?.agreementId as string,
      answer: "interested",
      occurredAt: at(6),
    });
    expect((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries).toEqual(
      [],
    );
    const records = await listDecidedRecordsPage(t.db, { personId: candidate.id });
    expect(
      records.entries.map((record) => [
        record.recordType,
        record.recordType === "agreement" ? record.via : null,
      ]),
    ).toEqual([["agreement", "proposal"]]);
    // The answer's instant is the row's own, read back from it.
    const answeredAt = first(
      await t.db
        .select()
        .from(agreements)
        .where(eq(agreements.id, again.terms?.agreementId as string)),
    ).answeredAt;
    expect(answeredAt).toBeInstanceOf(Date);
    expect(records.entries[0]).toMatchObject({
      ref: again.terms?.agreementId,
      decidedAt: answeredAt,
      subject: { jobTitle: null },
    });
    expect(
      await getCandidateProposalForPerson(t.db, { personId: candidate.id, organizationId }),
    ).toMatchObject({
      open: false,
      waitingSince: null,
      terms: {
        agreementId: again.terms?.agreementId,
        answer: { kind: "interested", at: answeredAt, threadId: answered.threadId },
      },
    });
  });

  it("pending terms appear only under proposals and disappear when the recorder leaves", async () => {
    const personToken = first(
      await t.db
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, candidate.id)),
    ).subjectToken;
    const job = await seedJob({ title: "Job 1" });
    await seedEngineExposure(t.db, context(), { personToken, jobId: job });
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken,
      jobIds: [],
      terms: true,
      occurredAt: at(1),
    });
    const page = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(refs(page.entries)).toEqual([{ kind: "proposal", ref: organizationId }]);
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.agreement.totalCount).toBe(0);
    expect(top.proposal.totalCount).toBe(1);
    await t.db
      .update(agreements)
      .set({ recordedByPersonId: null })
      .where(eq(agreements.id, proposed.terms?.agreementId as string));
    expect((await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries).toEqual(
      [],
    );
    expect(
      await getCandidateProposalForPerson(t.db, { personId: candidate.id, organizationId }),
    ).toBeNull();
  });
});

describe("getCandidateSlotDecisionForPerson: the seat reads the list's slot supply", () => {
  it("carries the same slots (starts_at ascending), arrival = MIN(created_at) and company as the page's entry (AC-4a)", async () => {
    const slot = await seedSlotDecision({
      personId: candidate.id,
      waitingSince: at(1),
      slotCount: 2,
    });
    const supply = await getCandidateSlotDecisionForPerson(t.db, {
      personId: candidate.id,
      candidacyId: slot.candidacyId,
    });
    expect(supply?.waitingSince).toEqual(at(1));
    expect(supply?.slots.map((entry) => entry.slotId)).toEqual(slot.slotIds);
    expect(supply?.companyName).toBe("Acme Ltd.");
    expect(supply?.agreementId).toBeNull();
    // The same candidacy in upper case is the same seat.
    expect(
      await getCandidateSlotDecisionForPerson(t.db, {
        personId: candidate.id,
        candidacyId: slot.candidacyId.toUpperCase(),
      }),
    ).toEqual(supply);

    const { entries } = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    const [entry] = entries;
    if (entry?.kind !== "slot") throw new Error("fixture order broke");
    expect(supply?.waitingSince).toEqual(entry.waitingSince);
    expect(supply?.slots).toEqual(entry.slots);
    expect(supply?.companyName).toBe(entry.subject.companyName);
  });

  it("answers null for someone else's candidacy, garbage, past-only slots, all-responded slots and a terminal candidacy — exactly what the list drops (AC-4b)", async () => {
    const own = await seedSlotDecision({ personId: candidate.id, waitingSince: at(1) });
    const read = (personId: string, candidacyId: string) =>
      getCandidateSlotDecisionForPerson(t.db, { personId, candidacyId });
    expect(await read(employer.id, own.candidacyId)).toBeNull();
    expect(await read(candidate.id, randomUUID())).toBeNull();
    expect(await read(candidate.id, "not-a-uuid")).toBeNull();
    const past = await seedSlotDecision({
      personId: candidate.id,
      waitingSince: at(2),
      startsAt: () => daysFromNow(-1),
    });
    expect(await read(candidate.id, past.candidacyId)).toBeNull();
    const responded = await seedSlotDecision({ personId: candidate.id, waitingSince: at(3) });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: responded.slotIds[0] as string,
      response: "accepted",
    });
    expect(await read(candidate.id, responded.candidacyId)).toBeNull();
    const terminal = await seedSlotDecision({ personId: candidate.id, waitingSince: at(4) });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: terminal.candidacyId,
      to: "withdrawn",
      actorToken: candidate.subjectToken,
    });
    expect(await read(candidate.id, terminal.candidacyId)).toBeNull();
    // The list agrees: only the live own candidacy stands.
    const { entries } = await listCandidateDecisionsPage(t.db, {
      personId: candidate.id,
      kind: "slot",
    });
    expect(entries.map((entry) => entry.ref)).toEqual([own.candidacyId]);
  });
});
