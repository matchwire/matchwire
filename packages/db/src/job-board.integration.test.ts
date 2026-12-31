import { randomUUID } from "node:crypto";
import { staffRecordViewer } from "./person-record-visibility";
import {
  type CandidateProfile,
  type InterestKind,
  MATCHED_CANDIDATES_SURFACES,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { transitionCandidacy } from "./candidacies";
import { listEmployerDecisionsForJob } from "./decision-queue";
import { deletePerson } from "./delete-person";
import { recordInterest, withdrawInterest } from "./interests";
import {
  cancelInterviewSlot,
  confirmInterviewSlot,
  proposeInterviewSlot,
  recordCandidateInterviewVerdict,
  recordInterviewVerdict,
  reproposeInterviewSlots,
  respondToInterviewSlot,
  sweepExpiredProposedInterviewSlots,
} from "./interview-slots";
import { listJobBoardGroups, listJobLedgerRows, listJobSwitcherRows } from "./job-board";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { registerMatchDeclineCore } from "./match-declines";
import {
  listMatchedCandidatesForJob,
  passMatchedCandidate,
  undoPassMatchedCandidate,
} from "./matched-candidates";
import { openThread, postMessage } from "./messaging";
import { removeOrgMember } from "./org";
import { listJobPipelineSummaries, transitionRequisition } from "./pipeline";
import {
  candidacies,
  candidacyTransitions,
  employments,
  interests,
  interviewSlots,
  jobs,
  jobStaffAssignments,
  matchCards,
  matchDeclines,
  messages,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  threadParticipants,
  threads,
  threadTopics,
} from "./schema";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  futureSlotStart,
  openCandidacyForTest,
  recordingDb,
  seedEngineExposure,
} from "./testing/harness";
import { withTransaction } from "./transaction";

/**
 * Real-database tests for the job board/ledger read model, as required by
 * ADR-0056. Fixtures use existing choke points where available, direct INSERT
 * only for capture rows, and direct UPDATE only for mutable working state.
 * Events use the real clock; injecting `now` lets the board read them from the
 * future without rewriting capture timestamps.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };
const DAY = 86_400_000;

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;
let staff: Person;
let otherMember: Person;
let taro: Person;
let hanako: Person;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(await t.db.insert(organizations).values({ name: "acme" }).returning()).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
  staff = await seedPerson("Staff One");
  // The seated staff member holds the company's voice as an admin: the
  // reply fence is the routing job's staff and the admins who can see it, and an
  // admin routes nothing, so the owner-addressed assertions below stay as they are.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: staff.id, role: "admin" });
  otherMember = await seedPerson("Aki Arai");
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: otherMember.id, role: "member" });
  taro = await seedPerson("Taro");
  hanako = await seedPerson("Hanako");
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedJob(input: {
  title: string;
  published?: boolean;
  publishedAt?: Date;
  organization?: string;
}): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: input.organization ?? organizationId,
        title: input.title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: input.title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: input.publishedAt ?? (input.published === false ? null : new Date()),
      })
      .returning(),
  ).id;
}

/**
 * A published job whose only activity is a candidacy
 * moved to `screening_passed` (~now) — a state that feeds no
 * decision arm (not advance's applied/interviewing, no slots, no threads),
 * so 20 days later the job is `attention` purely by the stall clock.
 */
async function seedStalledBase(input: { title: string; personId?: string }): Promise<{
  jobId: string;
  candidacyId: string;
}> {
  const jobId = await seedJob({ title: input.title });
  const { candidacy } = await openCandidacyForTest(t.db, {
    personId: input.personId ?? taro.id,
    jobId,
  });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "screening_passed",
    actorToken: staff.subjectToken,
  });
  return { jobId, candidacyId: candidacy.id };
}

const board = (now?: Date) =>
  listJobBoardGroups(
    t.db,
    context(),
    { side: "staff", personId: null },
    now === undefined ? undefined : { now },
  );

const entryOf = async (jobId: string, now?: Date) =>
  (await board(now)).find((entry) => entry.jobId === jobId);

describe("classification through real facts", () => {
  it("filled/closed → absent from the board, present in the ledger; drafts → preparing; published → moving (no delegation axis)", async () => {
    const closedId = await seedJob({ title: "Closed" });
    await openCandidacyForTest(t.db, { personId: taro.id, jobId: closedId });
    await transitionRequisition(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: closedId, to: "closed" },
    );

    const draftId = await seedJob({ title: "Draft", published: false });
    const movingId = await seedJob({ title: "Moving" });
    await openCandidacyForTest(t.db, { personId: hanako.id, jobId: movingId });
    // A published job with no activity at all is live immediately: fresh on
    // the publish-time stall floor, it groups as moving.
    const quietId = await seedJob({ title: "Quiet Published" });

    const entries = await board();
    expect(entries.map((entry) => entry.jobId)).not.toContain(closedId);
    expect(
      (await listJobLedgerRows(t.db, context(), { side: "staff", personId: null })).map(
        (row) => row.jobId,
      ),
    ).toContain(closedId);

    expect(await entryOf(draftId)).toMatchObject({
      group: "preparing",
      published: false,
    });
    expect(await entryOf(quietId)).toMatchObject({ group: "moving", published: true });
    // moving: the fresh application counts as the last activity, and the open `advance` decision is only
    // minutes old (< 3 days).
    expect(await entryOf(movingId)).toMatchObject({
      group: "moving",
      activeCandidacyCount: 1,
      pendingDecisionCount: 1,
    });
  });
});

describe("stall clock", () => {
  it("13 days = moving, 14 days = attention with {days, stage} facts", async () => {
    const { jobId } = await seedStalledBase({ title: "Boundary" });
    const seededAt = Date.now();

    const at13 = await entryOf(jobId, new Date(seededAt + 13 * DAY + 3_600_000));
    expect(at13).toMatchObject({ group: "moving", stall: null });

    const at14 = await entryOf(jobId, new Date(seededAt + 14 * DAY + 3_600_000));
    expect(at14).toMatchObject({
      group: "attention",
      stall: { days: 14, stage: "screening_passed" },
    });
    expect(at14?.lastActivityAt).toBeInstanceOf(Date);
  });

  it("measures a zero-activity published job from its publication time", async () => {
    const jobId = await seedJob({ title: "Quiet" });
    const seededAt = Date.now();

    // 2 days after publication: NOT stuck — the publish-time floor holds.
    expect(await entryOf(jobId, new Date(seededAt + 2 * DAY + 3_600_000))).toMatchObject({
      group: "moving",
      stall: null,
      lastActivityAt: null,
    });

    // 15 days after publication: stuck, and with no active candidacy the stage is null (an outreach/reply stall).
    expect(await entryOf(jobId, new Date(seededAt + 15 * DAY + 3_600_000))).toMatchObject({
      group: "attention",
      stall: { days: 15, stage: null },
    });
  });
});

describe("latest activity takes the maximum across four sources", () => {
  it("selection transitions alone via candidacy_transitions", async () => {
    const { jobId, candidacyId } = await seedStalledBase({ title: "Transitions" });
    const seededAt = Date.now();
    const now = new Date(seededAt + 20 * DAY);
    expect((await entryOf(jobId, now))?.group).toBe("attention");

    await t.db.insert(candidacyTransitions).values({
      organizationId: organizationId,
      provenance: "provided",
      occurredAt: new Date(seededAt + 19 * DAY),
      candidacyId,
      subjectToken: taro.subjectToken,
      jobId,
      fromState: "screening_passed",
      toState: "interviewing",
      actorToken: staff.subjectToken,
    });
    expect((await entryOf(jobId, now))?.group).toBe("moving");
  });

  it("applications alone via candidacies.applied_at", async () => {
    const { jobId } = await seedStalledBase({ title: "Applications" });
    const seededAt = Date.now();
    const now = new Date(seededAt + 20 * DAY);
    expect((await entryOf(jobId, now))?.group).toBe("attention");

    const { candidacy } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    // Pin the fresh application 19 days out; state_changed_at rides along so the new `advance` decision is 1
    // day old (< 3) — the application causes the flip.
    const lastActivityMs = seededAt + 19 * DAY;
    await t.db
      .update(candidacies)
      .set({
        appliedAt: new Date(lastActivityMs),
        stateChangedAt: new Date(lastActivityMs),
      })
      .where(eq(candidacies.id, candidacy.id));
    expect((await entryOf(jobId, now))?.group).toBe("moving");
  });

  it("only candidate messages in job threads count toward chat activity", async () => {
    const { jobId } = await seedStalledBase({ title: "Messages" });
    const seededAt = Date.now();
    const now = new Date(seededAt + 20 * DAY);

    const thread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: taro.id, role: "candidate" },
        { personId: staff.id, role: "employer" },
      ],
    });

    // An EMPLOYER message 19 days out does not move the job.
    const employerMessage = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: thread.id,
        senderPersonId: staff.id,
        body: "Thank you for applying.",
      },
      "employer",
    );
    await t.db
      .update(messages)
      .set({ createdAt: new Date(seededAt + 19 * DAY) })
      .where(eq(messages.id, employerMessage.message.id));
    expect((await entryOf(jobId, now))?.group).toBe("attention");

    // A CANDIDATE message on the job thread flips it.
    const candidateMessage = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: thread.id,
        senderPersonId: taro.id,
        body: "Confirmed, thank you.",
      },
      "candidate",
    );
    await t.db
      .update(messages)
      .set({ createdAt: new Date(seededAt + 19 * DAY + 3_600_000) })
      .where(eq(messages.id, candidateMessage.message.id));
    expect((await entryOf(jobId, now))?.group).toBe("moving");
  });

  it("a candidate message on a SUBJECT-LESS thread does not count", async () => {
    const { jobId } = await seedStalledBase({ title: "Off-topic" });
    const seededAt = Date.now();
    const now = new Date(seededAt + 20 * DAY);

    const thread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      participants: [
        { personId: taro.id, role: "candidate" },
        { personId: staff.id, role: "employer" },
      ],
    });
    const message = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: thread.id,
        senderPersonId: taro.id,
        body: "A separate request.",
      },
      "candidate",
    );
    await t.db
      .update(messages)
      .set({ createdAt: new Date(seededAt + 19 * DAY) })
      .where(eq(messages.id, message.message.id));
    expect((await entryOf(jobId, now))?.group).toBe("attention");
  });

  it("keeps each job's GROUP BY activity independent", async () => {
    const stale = await seedStalledBase({ title: "Stale" });
    const fresh = await seedStalledBase({ title: "Fresh", personId: hanako.id });
    const seededAt = Date.now();
    const now = new Date(seededAt + 20 * DAY);

    const freshThread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      subject: { kind: "job", ref: fresh.jobId },
      participants: [
        { personId: hanako.id, role: "candidate" },
        { personId: staff.id, role: "employer" },
      ],
    });
    const freshMessage = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: freshThread.id,
        senderPersonId: hanako.id,
        body: "Please review.",
      },
      "candidate",
    );
    await t.db
      .update(messages)
      .set({ createdAt: new Date(seededAt + 19 * DAY) })
      .where(eq(messages.id, freshMessage.message.id));
    expect((await entryOf(fresh.jobId, now))?.group).toBe("moving");
    expect((await entryOf(stale.jobId, now))?.group).toBe("attention");
    expect((await entryOf(stale.jobId, now))?.activeCandidacyCount).toBe(1);
    expect((await entryOf(fresh.jobId, now))?.activeCandidacyCount).toBe(1);
  });
});

describe("a candidate message counts to the job the chat was on when it was written", () => {
  const T0 = new Date("2026-08-01T00:00:00Z");
  const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);
  const staffViewer = { side: "staff", personId: null } as const;

  /** A chat on its first job topic, opened at `openedAt`, through the chat writer. */
  async function chatOn(candidate: Person, jobId: string, openedAt: Date): Promise<string> {
    const thread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: staff.id, role: "employer" },
      ],
    });
    await t.db.update(threads).set({ createdAt: openedAt }).where(eq(threads.id, thread.id));
    await t.db.update(threadTopics).set({ openedAt }).where(eq(threadTopics.threadId, thread.id));
    return thread.id;
  }

  /** Turn the chat to a topic at a pinned instant: the history row and the chat row's copy together. */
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

  async function say(threadId: string, sender: Person, createdAt: Date): Promise<void> {
    await t.db.insert(messages).values({
      organizationId,
      threadId,
      senderPersonId: sender.id,
      body: "Best regards!",
      createdAt,
    });
  }

  /** The board's and the ledger's last activity for a job — the two faces must agree. */
  async function lastActivityOf(jobId: string): Promise<Date | null> {
    const entry = (await listJobBoardGroups(t.db, context(), staffViewer)).find(
      (row) => row.jobId === jobId,
    );
    const ledger = (await listJobLedgerRows(t.db, context(), staffViewer)).find(
      (row) => row.jobId === jobId,
    );
    expect(entry).toBeDefined();
    expect(ledger).toBeDefined();
    expect(ledger?.lastActivityAt ?? null).toEqual(entry?.lastActivityAt ?? null);
    return entry?.lastActivityAt ?? null;
  }

  it("a chat turning to another job leaves the first job where it was, and the second starts from the turn", async () => {
    const first = await seedJob({ title: "First topic" });
    const second = await seedJob({ title: "Second topic" });
    const hanakoChat = await chatOn(hanako, first, minutes(0));
    await say(hanakoChat, hanako, minutes(1));
    const taroChat = await chatOn(taro, first, minutes(0));
    await say(taroChat, taro, minutes(2));
    expect(await lastActivityOf(first)).toEqual(minutes(2));
    expect(await lastActivityOf(second)).toBeNull();

    await turnTo(taroChat, { kind: "job", ref: second }, minutes(5));
    expect(await lastActivityOf(first)).toEqual(minutes(2));
    expect(await lastActivityOf(second)).toBeNull();

    // The company's word after the turn moves neither job; the candidate's moves the second only.
    await say(taroChat, staff, minutes(6));
    await say(taroChat, taro, minutes(7));
    expect(await lastActivityOf(first)).toEqual(minutes(2));
    expect(await lastActivityOf(second)).toEqual(minutes(7));
  });

  it("a message stamped at the very instant of the turn belongs to the new topic", async () => {
    const first = await seedJob({ title: "First topic" });
    const second = await seedJob({ title: "Second topic" });
    const chat = await chatOn(taro, first, minutes(0));
    await turnTo(chat, { kind: "job", ref: second }, minutes(5));
    await say(chat, taro, minutes(5));
    expect(await lastActivityOf(first)).toBeNull();
    expect(await lastActivityOf(second)).toEqual(minutes(5));
  });

  it("a chat that goes to another job and comes back counts each stretch to its own job", async () => {
    const first = await seedJob({ title: "First topic" });
    const second = await seedJob({ title: "Second topic" });
    const chat = await chatOn(taro, first, minutes(0));
    await say(chat, taro, minutes(1));
    await turnTo(chat, { kind: "job", ref: second }, minutes(5));
    await say(chat, taro, minutes(6));
    await turnTo(chat, { kind: "job", ref: first }, minutes(10));
    // Back on the first job with nothing said yet: the stretch in between stays the second job's.
    expect(await lastActivityOf(first)).toEqual(minutes(1));
    expect(await lastActivityOf(second)).toEqual(minutes(6));

    await say(chat, taro, minutes(11));
    expect(await lastActivityOf(first)).toEqual(minutes(11));
    expect(await lastActivityOf(second)).toEqual(minutes(6));
  });

  it("a chat turning to agreed terms keeps what was said on the job, and counts later words to no job", async () => {
    const first = await seedJob({ title: "First topic" });
    const bystander = await seedJob({ title: "Bystander" });
    const chat = await chatOn(taro, first, minutes(0));
    await say(chat, taro, minutes(1));
    await turnTo(chat, { kind: "agreement", ref: randomUUID() }, minutes(5));
    await say(chat, taro, minutes(6));
    expect(await lastActivityOf(first)).toEqual(minutes(1));
    expect(await lastActivityOf(bystander)).toBeNull();
  });

  it("a message stamped before the first topic row counts to the first topic; a chat with no topic row counts by its own subject", async () => {
    const early = await seedJob({ title: "Opened late" });
    const earlyChat = await chatOn(taro, early, minutes(10));
    await say(earlyChat, taro, minutes(3));
    expect(await lastActivityOf(early)).toEqual(minutes(3));

    // A chat row written without the chat writer: no history, the subject copy is all there is.
    const bare = await seedJob({ title: "No history" });
    const bareChat = (
      await t.db
        .insert(threads)
        .values({ organizationId, subjectKind: "job", subjectRef: bare })
        .returning()
    )[0];
    if (bareChat === undefined) throw new Error("thread insert returned no row");
    await t.db
      .insert(threadParticipants)
      .values({ organizationId, threadId: bareChat.id, personId: hanako.id, role: "candidate" });
    await say(bareChat.id, hanako, minutes(4));
    expect(await lastActivityOf(bare)).toEqual(minutes(4));
  });
});

describe("a proposal, a visible interest and the steps of an interview are activity of the job", () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

  /** A job published 20 days ago, which "Awaiting action" holds until something happens on it. */
  const seedQuietJob = (title: string) => seedJob({ title, publishedAt: daysAgo(20) });

  /** The home's row for a job, after checking that the list prints the same time. */
  async function boardRow(jobId: string, viewerPersonId: string | null = null) {
    const viewer = { side: "staff", personId: viewerPersonId } as const;
    const entry = (await listJobBoardGroups(t.db, context(), viewer)).find(
      (row) => row.jobId === jobId,
    );
    const ledger = (await listJobLedgerRows(t.db, context(), viewer)).find(
      (row) => row.jobId === jobId,
    );
    expect(ledger?.lastActivityAt).toEqual(entry?.lastActivityAt);
    return entry;
  }

  const activityOf = async (jobId: string) => (await boardRow(jobId))?.lastActivityAt;

  async function propose(person: Person, jobId: string, occurredAt: Date): Promise<void> {
    await seedEngineExposure(t.db, context(), { personToken: person.subjectToken, jobId });
    await recordInterest(t.db, context(), {
      actorToken: staff.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId,
      occurredAt,
    });
  }

  async function answer(
    person: Person,
    jobId: string,
    kind: InterestKind,
    occurredAt: Date,
  ): Promise<void> {
    await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind,
      personToken: person.subjectToken,
      jobId,
      occurredAt,
    });
  }

  /** The people whom the job's matched candidates show to the staff member now. */
  const listedOn = async (jobId: string) =>
    (
      await listMatchedCandidatesForJob(t.db, context(), {
        jobId,
        viewerPersonId: staff.id,
        surface: MATCHED_CANDIDATES_SURFACES.room,
      })
    ).map((entry) => entry.personId);

  it("counts the company's proposal, and neither the candidate's pass nor an erasure takes it back", async () => {
    const jobId = await seedQuietJob("Proposed");
    expect(await boardRow(jobId)).toMatchObject({ group: "attention", lastActivityAt: null });

    const proposedAt = daysAgo(1);
    await propose(taro, jobId, proposedAt);
    const moving = { group: "moving", stall: null, lastActivityAt: proposedAt };
    expect(await boardRow(jobId)).toMatchObject(moving);

    await answer(taro, jobId, "passed", new Date());
    expect(await boardRow(jobId)).toMatchObject(moving);
    await deletePerson(t.db, taro.id);
    expect(await boardRow(jobId)).toMatchObject(moving);
  });

  it("counts a proposal that an older row spells `interested`", async () => {
    const jobId = await seedQuietJob("Proposed long ago");
    const proposedAt = daysAgo(1);
    // The writer refuses this spelling today, so only a direct insert can seed it.
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      occurredAt: proposedAt,
      actorToken: staff.subjectToken,
      direction: "job_to_person",
      personToken: taro.subjectToken,
      jobId,
      kind: "interested",
    });
    expect(await activityOf(jobId)).toEqual(proposedAt);
  });

  it("counts a candidate's interest once the longest hold has passed", async () => {
    const jobId = await seedQuietJob("Interested");
    await answer(taro, jobId, "interested", new Date(Date.now() - 5 * 60_000));
    expect(await boardRow(jobId)).toMatchObject({ group: "attention", lastActivityAt: null });

    const interestedAt = new Date(Date.now() - 11 * 60_000);
    await answer(hanako, jobId, "interested", interestedAt);
    expect(await boardRow(jobId)).toMatchObject({ group: "moving", lastActivityAt: interestedAt });
  });

  it("drops an interest that the matched candidates hide, and counts it again with them", async () => {
    const jobId = await seedQuietJob("Two candidates");
    const elsewhere = await seedQuietJob("Another job");
    const earlier = daysAgo(3);
    const later = daysAgo(1);
    await answer(hanako, jobId, "interested", earlier);
    await answer(taro, jobId, "interested", later);
    const both = { listed: [hanako.id, taro.id], at: later };
    const hanakoOnly = { listed: [hanako.id], at: earlier };
    const seen = async () => ({ listed: await listedOn(jobId), at: await activityOf(jobId) });
    expect(await seen()).toEqual(both);

    // The company's pass hides the person, and its release brings the person back.
    await passMatchedCandidate(t.db, context(), {
      jobId,
      personId: taro.id,
      decidedBy: staff.id,
    });
    expect(await seen()).toEqual(hanakoOnly);
    expect(
      await undoPassMatchedCandidate(t.db, context(), {
        jobId,
        personId: taro.id,
        releasedBy: staff.id,
      }),
    ).toBe(true);
    expect(await seen()).toEqual(both);

    // A withdrawal at the interest's own instant, which only the order of writing tells apart,
    // then a fresh interest that is old enough to be seen.
    await withdrawInterest(t.db, {
      actorToken: taro.subjectToken,
      jobId,
      now: later,
    });
    expect(await seen()).toEqual(hanakoOnly);
    const again = new Date(later.getTime() + 2_000);
    await answer(taro, jobId, "interested", again);
    expect(await seen()).toEqual({ ...both, at: again });

    // An unpublished job shows no matched candidate at all.
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
    expect(await seen()).toEqual({ listed: [], at: null });
    await t.db
      .update(jobs)
      .set({ publishedAt: daysAgo(20) })
      .where(eq(jobs.id, jobId));
    expect(await seen()).toEqual({ ...both, at: again });

    // A decline for the whole company, registered on another job.
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: taro.id,
        seat: { kind: "job", jobId: elsewhere },
        kind: "company_unfit",
        note: "Not a fit for the company.",
      }),
    );
    expect(await seen()).toEqual(hanakoOnly);

    await deletePerson(t.db, hanako.id);
    expect(await seen()).toEqual({ listed: [], at: null });
  });

  it("waits, as the matched candidates do, for the date that a decline for now names", async () => {
    const jobId = await seedQuietJob("Not now");
    const at = daysAgo(1);
    await answer(taro, jobId, "interested", at);
    const seen = async () => ({ listed: await listedOn(jobId), at: await activityOf(jobId) });
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: taro.id,
        seat: { kind: "job", jobId },
        kind: "timing_not_now",
        note: "Later.",
        resumeAt: new Date(Date.now() + 86_400_000),
      }),
    );
    expect(await seen()).toEqual({ listed: [], at: null });
    await t.db
      .update(matchDeclines)
      .set({ resumeAt: new Date(Date.now() - 1_000) })
      .where(eq(matchDeclines.jobId, jobId));
    expect(await seen()).toEqual({ listed: [taro.id], at });
  });

  it("counts neither a drawn match, a candidate's private mark nor a refusal of either side", async () => {
    const jobId = await seedQuietJob("Nothing between the sides");
    await t.db.insert(matchCards).values({
      organizationId,
      personId: taro.id,
      jobId,
      drawnAt: daysAgo(1),
      round: 1,
      position: 0,
    });
    expect(await activityOf(jobId)).toBeNull();
    await passMatchedCandidate(t.db, context(), { jobId, personId: taro.id, decidedBy: staff.id });
    expect(await activityOf(jobId)).toBeNull();

    for (const kind of ["saved", "dismissed", "not_interested", "passed"] as const) {
      await answer(hanako, jobId, kind, daysAgo(1));
      expect(await activityOf(jobId), kind).toBeNull();
    }
  });

  /** A selection that opened 18 days ago, with an interview proposed 17 days ago for `startsAt`. */
  async function seedSelection(title: string, startsAt: Date) {
    const jobId = await seedQuietJob(title);
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: taro.id,
      jobId,
      occurredAt: daysAgo(18),
    });
    const proposedAt = daysAgo(17);
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(3),
    });
    await t.db
      .update(interviewSlots)
      .set({ createdAt: proposedAt, startsAt })
      .where(eq(interviewSlots.id, slot.id));
    return { jobId, candidacyId: candidacy.id, slotId: slot.id, proposedAt };
  }

  it("counts an interview when it is proposed, answered, confirmed and cancelled", async () => {
    const { jobId, slotId, proposedAt } = await seedSelection("Upcoming", futureSlotStart(3));
    expect(await activityOf(jobId)).toEqual(proposedAt);

    const answered = await respondToInterviewSlot(t.db, {
      personId: taro.id,
      slotId,
      response: "accepted",
    });
    expect(answered.respondedAt).not.toBeNull();
    expect(await activityOf(jobId)).toEqual(answered.respondedAt);
    const confirmed = await confirmInterviewSlot(t.db, context(), { slotId });
    expect(confirmed.confirmedAt).not.toBeNull();
    expect(await activityOf(jobId)).toEqual(confirmed.confirmedAt);
    const cancelled = await cancelInterviewSlot(t.db, context(), { slotId });
    expect(cancelled.cancelledAt).not.toBeNull();
    expect(await activityOf(jobId)).toEqual(cancelled.cancelledAt);
  });

  it("counts the start of a confirmed interview and the result of each side", async () => {
    const startedAt = daysAgo(2);
    const { jobId, slotId } = await seedSelection("Held", startedAt);
    await t.db
      .update(interviewSlots)
      .set({ status: "confirmed", confirmedAt: daysAgo(5), endsAt: daysAgo(1.9) })
      .where(eq(interviewSlots.id, slotId));
    expect(await activityOf(jobId)).toEqual(startedAt);

    const continued = await recordCandidateInterviewVerdict(t.db, {
      personId: taro.id,
      slotId,
      verdict: "continue",
    });
    expect(continued.candidateVerdictAt).not.toBeNull();
    expect(await activityOf(jobId)).toEqual(continued.candidateVerdictAt);
    const passed = await recordInterviewVerdict(t.db, context(), { slotId, verdict: "passed" });
    expect(passed.employerVerdictAt).not.toBeNull();
    expect(await activityOf(jobId)).toEqual(passed.employerVerdictAt);
  });

  it("does not count the start of an interview whose selection had ended before it", async () => {
    const { jobId, candidacyId, slotId } = await seedSelection("Ended early", daysAgo(2));
    await t.db
      .update(interviewSlots)
      .set({ status: "confirmed", confirmedAt: daysAgo(6) })
      .where(eq(interviewSlots.id, slotId));
    const endedAt = daysAgo(5);
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId,
      to: "declined",
      actorToken: staff.subjectToken,
      occurredAt: endedAt,
    });
    expect(await activityOf(jobId)).toEqual(endedAt);
  });

  it("does not count a proposal that lapses or is only taken back, but counts one replaced by new dates", async () => {
    const lapsed = await seedSelection("Lapsed", daysAgo(2));
    expect(await activityOf(lapsed.jobId)).toEqual(lapsed.proposedAt);
    expect(await sweepExpiredProposedInterviewSlots(t.db)).toEqual({ swept: 1 });
    expect(await activityOf(lapsed.jobId)).toEqual(lapsed.proposedAt);

    const takenBack = await seedSelection("Taken back", futureSlotStart(3));
    await cancelInterviewSlot(t.db, context(), { slotId: takenBack.slotId });
    expect(await activityOf(takenBack.jobId)).toEqual(takenBack.proposedAt);

    const replaced = await seedSelection("New dates", futureSlotStart(3));
    const [slot] = await reproposeInterviewSlots(t.db, context(), {
      candidacyId: replaced.candidacyId,
      actorPersonId: staff.id,
    });
    expect(slot?.cancelledAt).toBeInstanceOf(Date);
    expect(await activityOf(replaced.jobId)).toEqual(slot?.cancelledAt);
  });

  it("keeps the proposal of an assignees-only job from other staff, on that job and on every other", async () => {
    const confidentialId = await seedQuietJob("Private job");
    const openId = await seedQuietJob("Regular job");
    await saveJobPeople(t.db, context(), {
      jobId: confidentialId,
      actorPersonId: otherMember.id,
      people: { owners: [otherMember.id], interviewers: [] },
    });
    const proposedAt = daysAgo(1);
    await propose(taro, confidentialId, proposedAt);
    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidentialId,
      assigneeOnly: true,
      actorPersonId: otherMember.id,
    });

    expect(await boardRow(confidentialId, otherMember.id)).toMatchObject({
      lastActivityAt: proposedAt,
    });
    expect(await boardRow(confidentialId, staff.id)).toBeUndefined();
    expect(await boardRow(openId, staff.id)).toMatchObject({
      group: "attention",
      lastActivityAt: null,
    });
  });
});

describe("pending decisions use the queue's open predicates", () => {
  it("the board and the room count the same open decisions: one wait for an interview time", async () => {
    const jobId = await seedJob({ title: "Waiting" });
    // The room lists a wait for an interview time only when the job has an owner.
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [staff.id], interviewers: [] },
    });
    await seedScheduleWait(jobId, taro, new Date(Date.now() - 5 * DAY));

    expect(await entryOf(jobId)).toMatchObject({
      pendingDecisionCount: 1,
      oldestDecisionWaitingDays: 5,
    });
    const room = await listEmployerDecisionsForJob(t.db, context(), { jobId });
    expect(room.entries.map((entry) => entry.kind)).toEqual(["schedule"]);
  });
});

describe("job ledger", () => {
  it("four current stage counts match pipeline snapshots with owners and latest activity and omit weekly metrics", async () => {
    const jobId = await seedJob({ title: "Ledger" });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [staff.id], interviewers: [] },
    });
    const a = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: a.candidacy.id,
      to: "screening_passed",
      actorToken: staff.subjectToken,
    });

    const emptyJobId = await seedJob({ title: "Empty", published: false });

    const rows = await listJobLedgerRows(t.db, context(), { side: "staff", personId: null });
    const row = rows.find((candidate) => candidate.jobId === jobId);
    const summary = (
      await listJobPipelineSummaries(t.db, context(), { side: "staff", personId: null })
    ).find((candidate) => candidate.jobId === jobId);
    expect(row?.stageCounts).toEqual({
      applied: summary?.counts.applied,
      screening_passed: summary?.counts.screening_passed,
      interviewing: summary?.counts.interviewing,
      offered: summary?.counts.offered,
    });
    // Snapshot, not cumulative: the transitioned candidacy LEFT `applied`
    // (the reached funnel would still count it there).
    expect(row?.stageCounts).toMatchObject({ applied: 1, screening_passed: 1 });
    expect(row?.owners).toEqual([{ personId: staff.id, name: staff.name }]);
    expect(row?.lastActivityAt).toBeInstanceOf(Date);

    const emptyRow = rows.find((candidate) => candidate.jobId === emptyJobId);
    expect(emptyRow).toMatchObject({
      stageCounts: { applied: 0, screening_passed: 0, interviewing: 0, offered: 0 },
      owners: null,
      lastActivityAt: null,
    });
  });

  it("a removed owner leaves the ledger's owners while the seated owner stays — assignment rows survive (ADR-0149: keep, gate at read)", async () => {
    const jobId = await seedJob({ title: "Ghost owner" });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [staff.id, otherMember.id], interviewers: [] },
    });
    await removeOrgMember(t.db, context(), { personId: otherMember.id });
    const rows = await listJobLedgerRows(t.db, context(), { side: "staff", personId: null });
    const row = rows.find((candidate) => candidate.jobId === jobId);
    expect(row?.owners).toEqual([{ personId: staff.id, name: staff.name }]);
    // The keep ruling: both assignment rows still sit in the table.
    const assignments = await t.db.select().from(jobStaffAssignments);
    expect(assignments.map((assignment) => assignment.personId).sort()).toEqual(
      [staff.id, otherMember.id].sort(),
    );
  });
});

function isDomainStatement(statement: string) {
  return !/^\s*(begin|commit|rollback)/i.test(statement) && !statement.includes("set_config");
}

describe("job switcher reads", () => {
  it("matches ledger order, markers and four fields across mixed pending, draft and closed jobs without foreign rows", async () => {
    const pendingId = await seedJob({ title: "Pending decisions" });
    await openCandidacyForTest(t.db, { personId: taro.id, jobId: pendingId });
    const draftId = await seedJob({ title: "Draft job", published: false });
    const closedId = await seedJob({ title: "Closed job" });
    await transitionRequisition(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: closedId, to: "closed" },
    );
    await seedJob({ title: "Foreign job", organization: otherOrganizationId });

    // The closure-derivation leg: converted hire, then unpublished, seat raw-open.
    const convertedId = await seedJob({ title: "Converted quiet" });
    await convert(convertedId, hanako, "2026-06-01");
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, convertedId));

    const switcherRows = await listJobSwitcherRows(t.db, context(), {
      side: "staff",
      personId: null,
    });
    const ledgerRows = await listJobLedgerRows(t.db, context(), { side: "staff", personId: null });
    // Same set, same order — the ledger's `(created_at DESC, id ASC)` verbatim.
    expect(switcherRows.map((row) => row.jobId)).toEqual(ledgerRows.map((row) => row.jobId));
    for (const row of switcherRows) {
      const ledgerRow = ledgerRows.find((candidate) => candidate.jobId === row.jobId);
      expect(row).toEqual({
        jobId: ledgerRow?.jobId,
        title: ledgerRow?.title,
        published: ledgerRow?.published,
        requisitionState: ledgerRow?.requisitionState,
        // The same conversion fact the ledger carries as a count.
        hasConvertedHire: (ledgerRow?.convertedCount ?? 0) > 0,
        hasPendingDecisions: ledgerRow?.hasPendingDecisions,
      });
    }
    expect(switcherRows.find((row) => row.jobId === pendingId)?.hasPendingDecisions).toBe(true);
    expect(switcherRows.find((row) => row.jobId === draftId)).toMatchObject({
      published: false,
      requisitionState: "open",
      hasConvertedHire: false,
      hasPendingDecisions: false,
    });
    expect(switcherRows.find((row) => row.jobId === closedId)?.requisitionState).toBe("closed");
    // Raw facts stay raw here; the display projection is the consumer's.
    expect(switcherRows.find((row) => row.jobId === convertedId)).toMatchObject({
      published: false,
      requisitionState: "open",
      hasConvertedHire: true,
    });
    expect(switcherRows.some((row) => row.title === "Foreign job")).toBe(false);
  });

  it("keeps listJobSwitcherRows to two statements", async () => {
    const jobId = await seedJob({ title: "Counting" });
    await openCandidacyForTest(t.db, { personId: taro.id, jobId });

    const { db: spyDb, queries: statements } = recordingDb(t.pool);
    const rows = await listJobSwitcherRows(spyDb, context(), { side: "staff", personId: null });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hasPendingDecisions).toBe(true);
    const domain = statements.filter((statement) => isDomainStatement(statement));
    expect(domain).toHaveLength(2);
  });
});

// Let the candidacy transition create the employment row so this fixture exercises
// the same write as a conversion in production.
async function convert(jobId: string, person: Person, startDate: string): Promise<string> {
  const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "accepted",
    actorToken: staff.subjectToken,
  });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "converted",
    actorToken: staff.subjectToken,
    employment: { startDate },
  });
  return candidacy.id;
}

describe("three additional job ledger columns", () => {
  it("derives convertedCount from pipeline totals and latestHireStartDate from local converted employments only", async () => {
    const jobId = await seedJob({ title: "Thick" });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [staff.id], interviewers: [] },
    });
    await convert(jobId, taro, "2026-08-01");
    // clock-free: ordered employment start dates test the maximum without consulting the clock
    const laterCandidacyId = await convert(jobId, hanako, "2026-09-01");
    await transitionRequisition(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, to: "filled" },
    );

    const plainId = await seedJob({ title: "Plain" });

    // A foreign-organization employment row pointing at an own candidacy must not
    // leak into the own row's max because the aggregate is organization-filtered.
    const foreign = await seedPerson("Foreign Person");
    await t.db.insert(employments).values({
      organizationId: otherOrganizationId,
      personId: foreign.id,
      candidacyId: laterCandidacyId,
      // clock-free: a value hidden by the organization filter, never compared to the clock
      startDate: "2027-01-01",
      state: "active",
      source: "converted",
    });

    const rows = await listJobLedgerRows(t.db, context(), { side: "staff", personId: null });
    const row = rows.find((candidate) => candidate.jobId === jobId);
    const summary = (
      await listJobPipelineSummaries(t.db, context(), { side: "staff", personId: null })
    ).find((candidate) => candidate.jobId === jobId);
    expect(row).toMatchObject({
      requisitionState: "filled",
      convertedCount: 2,
      // clock-free: echo the latest seeded start date above without consulting the clock
      latestHireStartDate: "2026-09-01",
      owners: [{ personId: staff.id, name: staff.name }],
    });
    expect(row?.convertedCount).toBe(summary?.counts.converted);

    const plainRow = rows.find((candidate) => candidate.jobId === plainId);
    expect(plainRow).toMatchObject({
      convertedCount: 0,
      latestHireStartDate: null,
    });
  });
});

describe("board closure for unpublished jobs with hires", () => {
  it("hides unpublished hired jobs despite open seats, keeps published ones and preserves raw ledger facts", async () => {
    // Same fact pattern as the acceptance seed: apply → … → converted + employment → unpublish, while the seat
    // remains implicitly open because `transitionRequisition` is not called. The fixture updates the mutable
    // working-state column directly and, paired with `seedJob`'s direct INSERT, has no version row.
    const jobId = await seedJob({ title: "Internal help desk" });
    await convert(jobId, taro, "2026-06-01");
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));

    // Published + converted stays on the board; this is half the proof that republishing clears the derived
    // off-board state.
    const stillPublishedId = await seedJob({ title: "Still hiring" });
    await convert(stillPublishedId, hanako, "2026-07-01");

    const entries = await board();
    expect(entries.map((entry) => entry.jobId)).not.toContain(jobId);
    expect(await entryOf(stillPublishedId)).toMatchObject({ group: "moving" });

    // The read-model contract remains raw. The ledger row carries raw state and facts; the route alone derives
    // board visibility, leaving the pipeline and MCP surfaces unchanged.
    const row = (await listJobLedgerRows(t.db, context(), { side: "staff", personId: null })).find(
      (candidate) => candidate.jobId === jobId,
    );
    expect(row).toMatchObject({
      requisitionState: "open",
      published: false,
      convertedCount: 1,
      latestHireStartDate: "2026-06-01",
    });
  });
});

describe("cross-organization invisibility", () => {
  it("another organization's jobs, decisions, and activity never appear on either surface", async () => {
    const foreignJobId = await seedJob({ title: "Foreign", organization: otherOrganizationId });
    // A real open decision of the other organization: an application waits for its answer.
    await openCandidacyForTest(t.db, { personId: taro.id, jobId: foreignJobId });
    await t.db.insert(notificationDeliveries).values({
      provenance: "provided",
      organizationId: otherOrganizationId,
      occurredAt: new Date(),
      recipientToken: randomUUID(),
      kind: "proposal_received",
      channel: "in_app",
      subjectKind: "organization",
      subjectRef: organizationId,
    });
    const ownJobId = await seedJob({ title: "Own" });

    const entries = await board();
    expect(entries.map((entry) => entry.jobId)).toEqual([ownJobId]);
    // The foreign open decision must not leak into an own job's counts.
    expect(entries[0]?.pendingDecisionCount).toBe(0);

    const rows = await listJobLedgerRows(t.db, context(), { side: "staff", personId: null });
    expect(rows.map((row) => row.jobId)).toEqual([ownJobId]);
  });
});

/**
 * A `schedule` decision on `jobId`: an active
 * screening_passed candidacy with a candidate-accepted, unconfirmed slot —
 * `waiting_since` (= MIN responded_at) pinned by direct UPDATE of mutable
 * working state.
 */
async function seedScheduleWait(jobId: string, person: Person, waitingSince: Date): Promise<void> {
  const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "screening_passed",
    actorToken: staff.subjectToken,
  });
  const slot = await proposeInterviewSlot(t.db, context(), {
    candidacyId: candidacy.id,
    startsAt: new Date(Date.now() + 30 * DAY),
  });
  await respondToInterviewSlot(t.db, {
    personId: person.id,
    slotId: slot.id,
    response: "accepted",
  });
  await t.db
    .update(interviewSlots)
    .set({ respondedAt: waitingSince })
    .where(eq(interviewSlots.id, slot.id));
}

describe("stalled decision totals and recipients by kind, shared staff visibility and query count", () => {
  it("orders owners for a four-day scheduling stall and combines totals and recipients with an older advance", async () => {
    // Job A: owners = [staff, otherMember] — name order is "Aki Arai" < "Staff One".
    const jobA = await seedJob({ title: "Schedule Wait" });
    await saveJobPeople(t.db, context(), {
      jobId: jobA,
      actorPersonId: null,
      people: { owners: [staff.id, otherMember.id], interviewers: [] },
    });
    await seedScheduleWait(jobA, taro, new Date(Date.now() - 4 * DAY));
    const a = await entryOf(jobA);
    expect(a?.staleDecisionKindCounts).toEqual([{ kind: "schedule", count: 1 }]);
    expect(a?.staleDecisionAddressees).toEqual([
      { personId: otherMember.id, name: "Aki Arai" },
      { personId: staff.id, name: "Staff One" },
    ]);
    expect(a?.oldestDecisionWaitingDays).toBe(4);

    // Job A gains an OLDER advance wait — both stale kinds count, in the
    // canonical kind order, the day figure follows the oldest, and the name
    // union dedupes the shared owners.
    const { candidacy } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId: jobA });
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: new Date(Date.now() - 6 * DAY) })
      .where(eq(candidacies.id, candidacy.id));
    const flipped = await entryOf(jobA);
    expect(flipped?.staleDecisionKindCounts).toEqual([
      { kind: "schedule", count: 1 },
      { kind: "advance", count: 1 },
    ]);
    expect(flipped?.staleDecisionAddressees).toEqual([
      { personId: otherMember.id, name: "Aki Arai" },
      { personId: staff.id, name: "Staff One" },
    ]);
    expect(flipped?.pendingDecisionCount).toBe(2);
    expect(flipped?.oldestDecisionWaitingDays).toBe(6);
  });

  it("waits below DECISION_WAITING_THRESHOLD_DAYS stay moving without structured rows", async () => {
    const jobId = await seedJob({ title: "Fresh Wait" });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [staff.id], interviewers: [] },
    });
    await seedScheduleWait(jobId, taro, new Date(Date.now() - 2 * DAY));
    expect(await entryOf(jobId)).toMatchObject({
      group: "moving",
      pendingDecisionCount: 1,
      oldestDecisionWaitingDays: 2,
      staleDecisionKindCounts: [],
      staleDecisionAddressees: [],
    });
  });

  it("an unowned schedule stall is unroutable with no recipients until assignment restores names and clears the count", async () => {
    const jobId = await seedJob({ title: "Unrouted Schedule" });
    await seedScheduleWait(jobId, taro, new Date(Date.now() - 4 * DAY));
    expect(await entryOf(jobId)).toMatchObject({
      pendingDecisionCount: 1,
      unroutableDecisionCount: 1,
      staleDecisionKindCounts: [{ kind: "schedule", count: 1 }],
      staleDecisionAddressees: [],
    });

    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [staff.id], interviewers: [] },
    });
    expect(await entryOf(jobId)).toMatchObject({
      pendingDecisionCount: 1,
      unroutableDecisionCount: 0,
      staleDecisionKindCounts: [{ kind: "schedule", count: 1 }],
      staleDecisionAddressees: [{ personId: staff.id, name: "Staff One" }],
    });
  });

  it("deduplicates recipients by personId and retains namesakes", async () => {
    // Two DIFFERENT people sharing one display name: a name-keyed dedup would
    // collapse them into one addressee; the personId-keyed union keeps both.
    const twinA = await seedPerson("Same Name Employee");
    const twinB = await seedPerson("Same Name Employee");
    for (const twin of [twinA, twinB]) {
      await t.db
        .insert(orgMemberships)
        .values({ organizationId: organizationId, personId: twin.id, role: "member" });
    }
    const jobId = await seedJob({ title: "Twin Owners" });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [twinA.id, twinB.id], interviewers: [] },
    });
    // TWO stale arms (schedule + advance) route to the SAME owners: the union
    // still lists each person exactly once — the personId dedup across rows.
    await seedScheduleWait(jobId, taro, new Date(Date.now() - 4 * DAY));
    const { candidacy } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: new Date(Date.now() - 5 * DAY) })
      .where(eq(candidacies.id, candidacy.id));
    const [lowerId, higherId] = [twinA.id, twinB.id].sort();
    expect(await entryOf(jobId)).toMatchObject({
      pendingDecisionCount: 2,
      staleDecisionAddressees: [
        { personId: lowerId, name: "Same Name Employee" },
        { personId: higherId, name: "Same Name Employee" },
      ],
    });
  });

  it("board owners match listJobLedgerRows", async () => {
    const jobId = await seedJob({ title: "Staff Shared" });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [staff.id, otherMember.id], interviewers: [] },
    });
    const plainId = await seedJob({ title: "Plain Staff" });

    const rows = await listJobLedgerRows(t.db, context(), { side: "staff", personId: null });
    const entry = await entryOf(jobId);
    const row = rows.find((candidate) => candidate.jobId === jobId);
    expect(entry?.owners).toEqual([
      { personId: otherMember.id, name: "Aki Arai" },
      { personId: staff.id, name: "Staff One" },
    ]);
    expect(entry?.owners).toEqual(row?.owners);

    // When unset, both surfaces return null and never invent an addressee (the same ledger null guard).
    const plainEntry = await entryOf(plainId);
    const plainRow = rows.find((candidate) => candidate.jobId === plainId);
    expect(plainEntry).toMatchObject({ owners: null });
    expect(plainRow).toMatchObject({ owners: null });
  });

  it("keeps listJobBoardGroups to five statements", async () => {
    const jobId = await seedJob({ title: "Counting" });
    await openCandidacyForTest(t.db, { personId: taro.id, jobId });

    const { db: spyDb, queries: statements } = recordingDb(t.pool);
    const entries = await listJobBoardGroups(spyDb, context(), { side: "staff", personId: null });
    expect(entries).toHaveLength(1);
    const domain = statements.filter((statement) => isDomainStatement(statement));
    expect(domain).toHaveLength(5);
  });
});

describe("forward resolution and visibility of unroutable decisions", () => {
  it("assigning an owner clears unroutableDecisionCount for a pending item", async () => {
    const jobId = await seedJob({ title: "Unrouted Wait" });
    await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    expect(await entryOf(jobId)).toMatchObject({
      pendingDecisionCount: 1,
      unroutableDecisionCount: 1,
    });

    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [staff.id], interviewers: [] },
    });
    expect(await entryOf(jobId)).toMatchObject({
      pendingDecisionCount: 1,
      unroutableDecisionCount: 0,
    });
  });
});

describe("assignee-only jobs across the four faces (ADR-0149)", () => {
  async function seedMember(name: string, role: "member" | "admin"): Promise<Person> {
    const person = await seedPerson(name);
    await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
    return person;
  }

  /** The four faces' job-id sets for one viewer, in face order. */
  async function faceSets(personId: string | null): Promise<string[][]> {
    const viewer = { side: "staff", personId } as const;
    return [
      (await listJobPipelineSummaries(t.db, context(), viewer)).map((row) => row.jobId),
      (await listJobBoardGroups(t.db, context(), viewer)).map((row) => row.jobId),
      (await listJobLedgerRows(t.db, context(), viewer)).map((row) => row.jobId),
      (await listJobSwitcherRows(t.db, context(), viewer)).map((row) => row.jobId),
    ];
  }

  it("the confidential job vanishes from pipeline/board/ledger/switcher for non-assignees and admins alike, and the four faces agree per viewer — escheat returns it to admins only", async () => {
    const owner = await seedMember("Lead Assignee", "member");
    const stranger = await seedMember("General Outsider", "member");
    const admin = await seedMember("Organization Administrator", "admin");
    const normalId = await seedJob({ title: "Regular job" });
    const confidentialId = await seedJob({ title: "Private job" });
    await saveJobPeople(t.db, context(), {
      jobId: confidentialId,
      actorPersonId: owner.id,
      people: { owners: [owner.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidentialId,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });

    // The assignee keeps today's view on every face; the non-assignee member,
    // the admin (no role bypass), and the unbound viewer lose the job on
    // every face — same set, same order (four-face equality per viewer).
    for (const faces of [await faceSets(owner.id)]) {
      for (const ids of faces) expect(ids).toEqual([confidentialId, normalId]);
    }
    for (const personId of [stranger.id, admin.id, null]) {
      for (const ids of await faceSets(personId)) expect(ids).toEqual([normalId]);
    }

    // Escheat: the last active assignee leaves — admins regain the job on
    // every face, plain members do not.
    await removeOrgMember(t.db, context(), { personId: owner.id });
    for (const ids of await faceSets(admin.id)) expect(ids).toEqual([confidentialId, normalId]);
    for (const ids of await faceSets(stranger.id)) expect(ids).toEqual([normalId]);
  });
});
