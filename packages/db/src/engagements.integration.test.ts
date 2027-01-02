import { randomUUID } from "node:crypto";
import { staffRecordViewer } from "./person-record-visibility";
import {
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  type JobPosting,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { answerAgreement, recordAgreement } from "./agreements";
import { getCandidateContinueDecisionForPerson } from "./candidate-decisions";
import { endSelection, transitionCandidacy } from "./candidacies";
import { getEngagementTimeline, listEndedEngagements, listEngagements } from "./engagements";
import { recordInterest } from "./interests";
import {
  cancelInterviewSlot,
  cancelInterviewSlotForPerson,
  ConfirmedSlotConflictError,
  confirmInterviewSlot,
  proposeInterviewSlot,
  proposeConversationInterviewSlot,
  recordCandidateInterviewVerdict,
  recordInterviewVerdict,
  reproposeInterviewSlots,
  respondToInterviewSlot,
} from "./interview-slots";
import { findOpenThreadForPair, openThread, postMessage } from "./messaging";
import {
  candidacies,
  interests,
  interviewSlots,
  jobs,
  messages,
  organizations,
  orgMemberships,
  type Person,
  persons,
  threads,
  threadTopics,
} from "./schema";
import {
  createTestDb,
  dissolveMutualForTest,
  first,
  futureSlotStart,
  reachMutualForTest,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedConversationInterviewSlotForTest,
  seedInterviewSlotForTest,
} from "./testing/harness";

/**
 * Real-database coverage of the engagement-ledger read model: its arms are
 * union-merged and job-deduped, with the four-source opened timeline. Real
 * database per ADR-0056; except base rows and historical rows, every fixture is
 * written through the EXISTING choke points (the read model must agree with
 * what the writers actually produce), and fixture times pin at INSERT or
 * mutable-row UPDATE in chronological order.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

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
  candidate = await seedPerson("Taro Ledger");
  employer = await seedPerson("Hana Recruiter");
  // The seated staff member holds the company's voice as an admin: the
  // reply fence is the routing job's staff and the admins who can see it, and an
  // admin routes nothing, so the owner-addressed assertions below stay as they are.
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
  overrides: { organizationId?: string; title?: string; posting?: Record<string, unknown> } = {},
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
          ...overrides.posting,
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

/** The stored posting document of a seeded job, for an in-place correction. */
async function postingOf(jobId: string): Promise<JobPosting> {
  return first(await t.db.select({ posting: jobs.posting }).from(jobs).where(eq(jobs.id, jobId)))
    .posting;
}

/** A fully populated posting shared by all job-fact projection tests. */
const FACTS_POSTING = {
  baseSalary: { currency: "JPY", min: 6_000_000, max: 9_000_000 },
  remote: "hybrid",
  employmentType: "FULL_TIME",
  jobLocation: "JP-13",
  occupations: [{ id: "00000000-0000-4000-8000-000000000053", name: "Software Engineer" }],
} as const;

/** The facts `FACTS_POSTING` must come back as (published seed job). */
const EXPECTED_FACTS = {
  summary: "Build the marketplace.",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 9_000_000, unit: "YEAR" },
  remote: "hybrid",
  employmentType: "FULL_TIME",
  jobLocation: "JP-13",
  occupations: [{ id: "00000000-0000-4000-8000-000000000053", name: "Software Engineer" }],
  published: true,
} as const;

const at = (day: number, minute = 0) => new Date(Date.UTC(2026, 5, day, 9, minute));

/** A scout thread on the job, arrival + first message time pinned. */
async function seedConversation(input: {
  jobId: string;
  receivedAt: Date;
  body?: string;
}): Promise<string> {
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    subject: { kind: "job", ref: input.jobId },
    participants: [
      { personId: candidate.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  const message = await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employer.id,
      body: input.body ?? "I saw your profile and wanted to get in touch.",
    },
    "employer",
  );
  await t.db.update(threads).set({ createdAt: input.receivedAt }).where(eq(threads.id, thread.id));
  // The first topic opens at the thread's birth: pinning one pins the other.
  await t.db
    .update(threadTopics)
    .set({ openedAt: input.receivedAt })
    .where(eq(threadTopics.threadId, thread.id));
  await t.db
    .update(messages)
    .set({ createdAt: new Date(input.receivedAt.getTime() + 1_000) })
    .where(eq(messages.id, message.message.id));
  return thread.id;
}

/**
 * Employer `offered`, then candidate `interested`: the pair folds MUTUAL
 * (ADR-0084). Returns the conversation the completion auto-opened (ADR-0142),
 * or null when the pair already has an open one.
 */
async function seedMutual(jobId: string, when: Date): Promise<string | null> {
  await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId });
  await recordInterest(t.db, context(), {
    actorToken: employer.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: candidate.subjectToken,
    jobId,
    occurredAt: when,
  });
  const completed = await recordInterest(t.db, context(), {
    actorToken: candidate.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: candidate.subjectToken,
    jobId,
    occurredAt: new Date(when.getTime() + 60_000),
  });
  return completed.openedThread?.id ?? null;
}

/**
 * A pre-ADR-0142 HISTORICAL mutual: both interests rows written raw, so no
 * conversation auto-opens — the threadless shape the interest-pair arm and
 * the band's threadless leg keep serving. Raw on purpose: the single writer
 * can no longer produce this state (that is the ruling), and the read models
 * must keep serving rows that predate it.
 */
async function seedMutualRaw(jobId: string, when: Date): Promise<void> {
  await t.db.insert(interests).values([
    {
      organizationId,
      provenance: "provided" as const,
      occurredAt: when,
      actorToken: employer.subjectToken,
      direction: "job_to_person" as const,
      personToken: candidate.subjectToken,
      jobId,
      kind: "interested" as const,
    },
    {
      organizationId,
      provenance: "provided" as const,
      occurredAt: new Date(when.getTime() + 60_000),
      actorToken: candidate.subjectToken,
      direction: "person_to_job" as const,
      personToken: candidate.subjectToken,
      jobId,
      kind: "interested" as const,
    },
  ]);
}

describe("listEngagements", () => {
  it("spans employers: a candidacy at another organization is one ledger row", async () => {
    const homeJob = await seedJob({ title: "Backend Engineer" });
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: homeJob });
    const foreignJob = await seedJob({
      organizationId: otherOrganizationId,
      title: "Platform Engineer",
    });
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: foreignJob });

    const rows = await listEngagements(t.db, { personId: candidate.id });

    expect(rows.map((row) => row.jobId).sort()).toEqual([homeJob, foreignJob].sort());
    // The company name comes from each job's OWN organization — never the
    // reader's anchor, which would attribute one employer's row to another.
    const foreign = rows.find((row) => row.jobId === foreignJob);
    expect(foreign?.companyName).toBe("organization B");
    expect(rows.find((row) => row.jobId === homeJob)?.companyName).toBe("Acme Ltd.");
  });

  it("ends a foreign-organization candidacy into the ended lane, not the active one", async () => {
    const foreignJob = await seedJob({ organizationId: otherOrganizationId, title: "SRE" });
    const applied = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: foreignJob });
    await transitionCandidacy(t.db, staffRecordViewer({ organizationId: otherOrganizationId }), {
      candidacyId: applied.candidacy.id,
      to: "withdrawn",
      actorToken: candidate.subjectToken,
    });

    expect(await listEngagements(t.db, { personId: candidate.id })).toEqual([]);
    const ended = await listEndedEngagements(t.db, { personId: candidate.id });
    expect(ended.map((row) => row.jobId)).toEqual([foreignJob]);
    expect(ended[0]?.companyName).toBe("organization B");
  });

  it("merges the scout arm and the candidacy arm, deduped per job; terminal relations appear in neither", async () => {
    // Apply origin: active candidacy, no thread.
    const applyJob = await seedJob({ title: "Backend Engineer" });
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: applyJob });

    // Scout origin: mutual pair, no candidacy.
    const conversationJob = await seedJob({ title: "Platform Engineer" });
    const conversationId = await seedConversation({ jobId: conversationJob, receivedAt: at(1) });
    await seedMutual(conversationJob, at(1, 10));

    // Same job with thread + candidacy → one row; the candidacy arm carries the thread.
    const bothJob = await seedJob({ title: "Fullstack Engineer" });
    const bothThreadId = await seedConversation({ jobId: bothJob, receivedAt: at(2) });
    await seedMutual(bothJob, at(2, 10));
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: bothJob });

    // A terminal candidacy, even with mutual interest and a thread, appears in neither arm.
    const endedJob = await seedJob({ title: "SRE" });
    await seedConversation({ jobId: endedJob, receivedAt: at(3) });
    await seedMutual(endedJob, at(3, 10));
    const ended = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: endedJob });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: ended.candidacy.id,
      to: "withdrawn",
      actorToken: candidate.subjectToken,
    });

    const entries = await listEngagements(t.db, { personId: candidate.id });
    const byJob = new Map(entries.map((entry) => [entry.jobId, entry]));
    expect([...byJob.keys()].sort()).toEqual([applyJob, conversationJob, bothJob].sort());
    expect(entries).toHaveLength(3);

    expect(byJob.get(applyJob)).toMatchObject({
      via: "apply",
      threadId: null,
      stage: "screening",
      nextActor: "their_agent",
      companyName: "Acme Ltd.",
      jobTitle: "Backend Engineer",
      hasCancelledInterview: false,
    });
    // Arm-based via (ADR-0142): a candidacy-less thread row is a mutual pair
    // and reads "interest" — thread presence no longer implies a scout.
    expect(byJob.get(conversationJob)).toMatchObject({
      via: "interest",
      threadId: conversationId,
      candidacyState: null,
      hasCancelledInterview: false,
      stage: "scheduling",
      nextActor: "their_agent",
    });
    // A candidacy WITH a thread keeps the "conversation" door: the pipeline came through a
    // conversation.
    expect(byJob.get(bothJob)).toMatchObject({
      via: "conversation",
      threadId: bothThreadId,
      stage: "screening",
    });
  });

  it("derives stage and nextActor from persisted slot facts", async () => {
    // open proposal → scheduling / you.
    const proposalJob = await seedJob();
    const proposal = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId: proposalJob,
    });
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: proposal.candidacy.id,
      startsAt: new Date(Date.now() + 7 * 86_400_000),
    });

    // confirmed future slot → meeting / you.
    const meetingJob = await seedJob();
    const meeting = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId: meetingJob,
    });
    const meetingSlot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: meeting.candidacy.id,
      startsAt: new Date(Date.now() + 14 * 86_400_000),
    });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: meetingSlot.id,
      response: "accepted",
    });
    await confirmInterviewSlot(t.db, context(), { slotId: meetingSlot.id });

    // confirmed slot all past → awaiting / you, until the person records their
    // own result.
    const awaitingJob = await seedJob();
    const awaiting = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId: awaitingJob,
    });
    const awaitingSlot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: awaiting.candidacy.id,
      startsAt: new Date(Date.now() + 86_400_000),
    });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: awaitingSlot.id,
      response: "accepted",
    });
    await confirmInterviewSlot(t.db, context(), { slotId: awaitingSlot.id });
    await t.db
      .update(interviewSlots)
      .set({ startsAt: new Date(Date.now() - 86_400_000) })
      .where(eq(interviewSlots.id, awaitingSlot.id));

    // Offered with no matching slot → awaiting / you.
    const offeredJob = await seedJob();
    const offered = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId: offeredJob,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: offered.candidacy.id,
      to: "offered",
      actorToken: employer.subjectToken,
    });

    const entries = await listEngagements(t.db, { personId: candidate.id });
    const byJob = new Map(entries.map((entry) => [entry.jobId, entry]));
    expect(byJob.get(proposalJob)).toMatchObject({
      stage: "scheduling",
      nextActor: "you",
      hasPendingResultInput: false,
    });
    expect(byJob.get(meetingJob)).toMatchObject({
      stage: "meeting",
      nextActor: "you",
      hasPendingResultInput: false,
    });
    expect(byJob.get(awaitingJob)).toMatchObject({
      stage: "awaiting",
      nextActor: "you",
      hasPendingResultInput: true,
    });
    expect(byJob.get(offeredJob)).toMatchObject({
      candidacyState: "offered",
      stage: "awaiting",
      nextActor: "you",
      hasPendingResultInput: false,
    });

    await recordCandidateInterviewVerdict(t.db, {
      personId: candidate.id,
      slotId: awaitingSlot.id,
      verdict: "continue",
    });
    const after = await listEngagements(t.db, { personId: candidate.id });
    expect(after.find((entry) => entry.jobId === awaitingJob)).toMatchObject({
      stage: "awaiting",
      nextActor: "their_agent",
      hasPendingResultInput: false,
    });
  });

  it("closes the interview question when an offer precedes the candidate's answer", async () => {
    const jobId = await seedJob();
    const personId = candidate.id;
    const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
    const candidacyId = candidacy.id;
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId,
      startsAt: new Date(Date.now() - 5 * 86_400_000),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });

    for (const candidacyState of ["applied", "offered", "accepted"] as const) {
      if (candidacyState !== "applied") {
        await transitionCandidacy(t.db, staffRecordViewer(context()), {
          candidacyId,
          to: candidacyState,
        });
      }
      const decision = await getCandidateContinueDecisionForPerson(t.db, { personId, candidacyId });
      expect(decision !== null).toBe(candidacyState === "applied");
      const progress = {
        candidacyState,
        stage: "awaiting",
        nextActor: candidacyState === "accepted" ? "their_agent" : "you",
      };
      expect(await listEngagements(t.db, { personId })).toMatchObject([
        { ...progress, hasPendingResultInput: decision !== null },
      ]);
      expect(await getEngagementTimeline(t.db, { personId, jobId })).toMatchObject({
        ...progress,
        confirmedSlot: { id: slot.id, candidateVerdict: null },
      });
    }
  });

  it("a RUNNING interview stays stage meeting on all three spellings and flips to awaiting at the effective end", async () => {
    const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    // Candidacy arm (list SQL): a confirmed slot that started 5 minutes ago.
    const candidacyJob = await seedJob();
    const running = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId: candidacyJob,
    });
    const runningSlot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: running.candidacy.id,
      startsAt: minutesFromNow(-5),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: runningSlot.id });
    // A room-proposed slot: the first proposal opens the record, so the pair
    // reads through the candidacy arm with the same shape.
    const convJob = await seedJob();
    await seedMutual(convJob, at(1));
    const convSlot = await seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "job", jobId: convJob },
      personId: candidate.id,
      startsAt: minutesFromNow(-5),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: convSlot.id });

    // Mid-interview: future=true / past=false / pendingResultInput=false on
    // every spelling — the stage holds at meeting, never a scheduling hole.
    let byJob = new Map(
      (await listEngagements(t.db, { personId: candidate.id })).map((entry) => [
        entry.jobId,
        entry,
      ]),
    );
    expect(byJob.get(candidacyJob)).toMatchObject({ stage: "meeting", nextActor: "you" });
    expect(byJob.get(convJob)).toMatchObject({ stage: "meeting", nextActor: "you" });
    // Row form: the timeline read derives the same mid-interview stage.
    expect(
      (await getEngagementTimeline(t.db, { personId: candidate.id, jobId: candidacyJob }))?.stage,
    ).toBe("meeting");

    // The interviews end early (ends_at recorded in the past): all three flip.
    for (const slotId of [runningSlot.id, convSlot.id]) {
      await t.db
        .update(interviewSlots)
        .set({ endsAt: minutesFromNow(-1) })
        .where(eq(interviewSlots.id, slotId));
    }
    byJob = new Map(
      (await listEngagements(t.db, { personId: candidate.id })).map((entry) => [
        entry.jobId,
        entry,
      ]),
    );
    // Both rows are candidacy rows now (the room's first proposal opened the
    // record): the person's own result input opens on each (→ you).
    expect(byJob.get(candidacyJob)).toMatchObject({ stage: "awaiting", nextActor: "you" });
    expect(byJob.get(convJob)).toMatchObject({ stage: "awaiting", nextActor: "you" });
    expect(
      (await getEngagementTimeline(t.db, { personId: candidate.id, jobId: candidacyJob }))?.stage,
    ).toBe("awaiting");
  });

  describe("interview activity", () => {
    async function answeredProposal() {
      const now = Date.now();
      const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000);
      const personId = candidate.id;
      const jobId = await seedJob();
      const { candidacy } = await openCandidacyForTest(t.db, {
        personId,
        jobId,
        occurredAt: hoursAgo(10),
      });
      // Put another application between the earlier response and the action under test.
      const other = { jobId: await seedJob(), latestEventAt: hoursAgo(2) };
      await openCandidacyForTest(t.db, {
        personId,
        jobId: other.jobId,
        occurredAt: other.latestEventAt,
      });
      const candidacyId = candidacy.id;
      const { id: slotId } = await proposeInterviewSlot(t.db, context(), {
        candidacyId,
        startsAt: futureSlotStart(2),
      });
      await respondToInterviewSlot(t.db, { personId, slotId, response: "accepted" });
      await t.db
        .update(interviewSlots)
        .set({ createdAt: hoursAgo(9), respondedAt: hoursAgo(8) })
        .where(eq(interviewSlots.id, slotId));
      return { personId, jobId, candidacyId, slotId, other, hoursAgo };
    }

    it("uses the confirmation until a later change of stage", async () => {
      const { personId, jobId, candidacyId, slotId, other, hoursAgo } = await answeredProposal();
      await confirmInterviewSlot(t.db, context(), { slotId });
      const confirmedAt = hoursAgo(1);
      await t.db.update(interviewSlots).set({ confirmedAt }).where(eq(interviewSlots.id, slotId));
      expect(await listEngagements(t.db, { personId })).toMatchObject([
        { jobId, latestEventAt: confirmedAt },
        other,
      ]);

      const occurredAt = new Date();
      await transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId,
        to: "screening_passed",
        occurredAt,
      });
      expect(await listEngagements(t.db, { personId })).toMatchObject([
        { jobId, latestEventAt: occurredAt },
        other,
      ]);
    });

    it.each(["candidate", "employer"])(
      "uses the %s cancellation of a confirmed interview",
      async (side) => {
        const { personId, jobId, slotId, other, hoursAgo } = await answeredProposal();
        await confirmInterviewSlot(t.db, context(), { slotId });
        await t.db
          .update(interviewSlots)
          .set({ confirmedAt: hoursAgo(7) })
          .where(eq(interviewSlots.id, slotId));
        const cancelled =
          side === "candidate"
            ? await cancelInterviewSlotForPerson(t.db, { personId, slotId })
            : await cancelInterviewSlot(t.db, context(), { slotId });
        expect(await listEngagements(t.db, { personId })).toMatchObject([
          { jobId, latestEventAt: cancelled.cancelledAt },
          other,
        ]);
      },
    );

    it.each(["continue", "pass"])("uses the decision to %s after the interview", async (action) => {
      const { personId, jobId, slotId, other, hoursAgo } = await answeredProposal();
      await confirmInterviewSlot(t.db, context(), { slotId });
      await t.db
        .update(interviewSlots)
        .set({ confirmedAt: hoursAgo(7), startsAt: hoursAgo(5) })
        .where(eq(interviewSlots.id, slotId));
      const latestEventAt =
        action === "continue"
          ? (await recordCandidateInterviewVerdict(t.db, { personId, slotId, verdict: "continue" }))
              .candidateVerdictAt
          : (await recordInterviewVerdict(t.db, context(), { slotId, verdict: "passed" }))
              .employerVerdictAt;
      expect(await listEngagements(t.db, { personId })).toMatchObject([
        { jobId, latestEventAt },
        other,
      ]);
    });

    it("keeps the response time when the company withdraws an unconfirmed proposal", async () => {
      const { personId, jobId, candidacyId, other, hoursAgo } = await answeredProposal();
      // A reproposal stamps cancelledAt and cancelledBy without a confirmation.
      await reproposeInterviewSlots(t.db, context(), { candidacyId, actorPersonId: employer.id });
      expect(await listEngagements(t.db, { personId })).toMatchObject([
        other,
        { jobId, latestEventAt: hoursAgo(8) },
      ]);
    });
  });

  it("orders latest_event_at DESC, job_id ASC", async () => {
    // Scout-only rows pin every event time; a record would synthesize a
    // current-time interest and make ordering nondeterministic.
    const olderJob = await seedJob();
    await seedConversation({ jobId: olderJob, receivedAt: at(1) });
    await seedMutual(olderJob, at(1, 10));

    const newerJob = await seedJob();
    await seedConversation({ jobId: newerJob, receivedAt: at(5) });
    await seedMutual(newerJob, at(5, 10));

    // Same latest event instant as newerJob — job_id ASC breaks the tie.
    const tiedJob = await seedJob();
    await seedConversation({ jobId: tiedJob, receivedAt: at(5) });
    await seedMutual(tiedJob, at(5, 10));

    const tie = [newerJob, tiedJob].sort();
    const entries = await listEngagements(t.db, { personId: candidate.id });
    expect(entries.map((entry) => entry.jobId)).toEqual([...tie, olderJob]);
  });

  it("returns mutual pairs with via interest and auto-opened threadId while excluding unilateral or dissolved pairs (ADR-0142)", async () => {
    // Mutual interest from both sides through the single writer: the
    // completion auto-opens the pair's empty conversation.
    const pairJob = await seedJob({ title: "Search Engineer" });
    const openedThreadId = await seedMutual(pairJob, at(1));
    expect(openedThreadId).not.toBeNull();

    // One-sided interest from the person is excluded by the bidirectional HAVING condition.
    const oneSidedJob = await seedJob();
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: oneSidedJob,
      occurredAt: at(2),
    });

    // Rows exist in both directions, but the employer's decline dissolves mutuality; the fold filters it
    // out — the auto-opened thread alone never carries a dissolved pair back in.
    const dissolvedJob = await seedJob();
    await seedMutual(dissolvedJob, at(3));
    await dissolveMutualForTest(t.db, {
      personId: candidate.id,
      jobId: dissolvedJob,
      employerToken: employer.subjectToken,
      occurredAt: at(3, 30),
    });

    const entries = await listEngagements(t.db, { personId: candidate.id });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      jobId: pairJob,
      via: "interest",
      stage: "scheduling",
      nextActor: "their_agent",
      threadId: openedThreadId,
      companyName: "Acme Ltd.",
      jobTitle: "Search Engineer",
    });
  });

  it("surfaces a threadless HISTORICAL mutual pair through the interest arm (via interest, threadId null)", async () => {
    // A pre-ADR-0142 mutual: raw rows, no auto-opened conversation — the
    // interest-pair arm keeps serving it.
    const pairJob = await seedJob({ title: "Search Engineer" });
    await seedMutualRaw(pairJob, at(1));

    const entries = await listEngagements(t.db, { personId: candidate.id });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      jobId: pairJob,
      via: "interest",
      stage: "scheduling",
      nextActor: "their_agent",
      threadId: null,
    });
  });

  it("keeps one row per job by preferring the thread arm and excluding any candidacy from the interest arm", async () => {
    // A pre-existing thread + mutual interest for the same job yields only
    // the thread-arm row — the completion opens NO second thread.
    const threadedJob = await seedJob({ title: "Platform Engineer" });
    const threadId = await seedConversation({ jobId: threadedJob, receivedAt: at(1) });
    expect(await seedMutual(threadedJob, at(1, 10))).toBeNull();

    // HISTORICAL mutual (raw) + an ACTIVE candidacy with no thread yields
    // only the candidacy-arm row.
    const appliedJob = await seedJob({ title: "Backend Engineer" });
    await seedMutualRaw(appliedJob, at(2));
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: appliedJob });

    // Mutual interest + a TERMINAL candidacy appears in no arm; ended relationships do not reappear
    // (the auto-opened conversation alone never resurfaces an ended relation).
    const endedJob = await seedJob();
    await seedMutual(endedJob, at(3));
    const ended = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: endedJob });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: ended.candidacy.id,
      to: "withdrawn",
      actorToken: candidate.subjectToken,
    });

    const entries = await listEngagements(t.db, { personId: candidate.id });
    const byJob = new Map(entries.map((entry) => [entry.jobId, entry]));
    expect(entries).toHaveLength(2);
    expect(byJob.get(threadedJob)).toMatchObject({ via: "interest", threadId });
    expect(byJob.get(appliedJob)).toMatchObject({
      via: "apply",
      threadId: null,
      stage: "screening",
    });
    expect(byJob.has(endedJob)).toBe(false);
  });

  it("yields [] for a person with no engagements, a nonexistent person, and a garbage id — one indistinguishable answer", async () => {
    const foreign = await seedPerson("Jiro External");
    expect(await listEngagements(t.db, { personId: foreign.id })).toEqual([]);
    expect(await listEngagements(t.db, { personId: randomUUID() })).toEqual([]);
    expect(await listEngagements(t.db, { personId: "garbage" })).toEqual([]);
  });
});

describe("the agreed-terms seat on the board", () => {
  it("a candidacy the agreement's proposal opened is one ledger row — jobId null, the agreement, its chat as threadId, the seat's organization as the company — beside the job's own row, and the board no longer throws", async () => {
    const jobId = await seedJob({ title: "Founding Engineer" });
    // The mutual on the job opens the pair's chat; the terms are recorded
    // there and answered `proceed`; the first proposal on the agreed-terms
    // topic opens the candidacy on the agreement seat (ADR-0229).
    await reachMutualForTest(t.db, {
      personId: candidate.id,
      jobId,
      employerToken: employer.subjectToken,
    });
    const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidate.id });
    if (room === undefined) throw new Error("the mutual did not open the pair's chat");
    const { agreementId } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId: room.id,
    });
    await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });
    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "agreement", agreementId },
      personId: candidate.id,
      startsAt: futureSlotStart(2),
    });

    const rows = await listEngagements(t.db, { personId: candidate.id });
    expect(rows.find((row) => row.agreementId === agreementId)).toMatchObject({
      jobId: null,
      agreementId,
      threadId: room.id,
      companyName: "Acme Ltd.",
      jobTitle: null,
      via: "conversation",
      stage: "scheduling",
      nextActor: "you",
      hasPendingResultInput: false,
    });
    // The job keeps its own row through the conversation arm: the agreement
    // seat's candidacy names no job, so it excludes nothing.
    expect(rows.find((row) => row.jobId === jobId)).toMatchObject({
      jobId,
      agreementId: null,
      threadId: room.id,
      via: "interest",
      hasPendingResultInput: false,
    });
    expect(rows).toHaveLength(2);
    expect(await listEndedEngagements(t.db, { personId: candidate.id })).toEqual([]);

    // Interviews about agreed terms follow the same rule as interviews for a job. Once the
    // person responds, the other party must decide.
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: slot.id,
      response: "accepted",
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    await t.db
      .update(interviewSlots)
      .set({
        startsAt: new Date(Date.now() - 2 * 3_600_000),
        endsAt: new Date(Date.now() - 3_600_000),
      })
      .where(eq(interviewSlots.id, slot.id));
    expect(
      (await listEngagements(t.db, { personId: candidate.id })).find(
        (row) => row.agreementId === agreementId,
      ),
    ).toMatchObject({ stage: "awaiting", nextActor: "you", hasPendingResultInput: true });
    await recordCandidateInterviewVerdict(t.db, {
      personId: candidate.id,
      slotId: slot.id,
      verdict: "continue",
    });
    expect(
      (await listEngagements(t.db, { personId: candidate.id })).find(
        (row) => row.agreementId === agreementId,
      ),
    ).toMatchObject({ stage: "awaiting", nextActor: "their_agent", hasPendingResultInput: false });
  });
});

describe("listEndedEngagements closed cases", () => {
  /** A terminal candidacy on a fresh job, ended-at pinned (state_changed_at). */
  async function seedEnded(
    to: "withdrawn" | "declined",
    endedAt: Date,
    title?: string,
    personId = candidate.id,
  ): Promise<string> {
    const jobId = await seedJob({ title });
    const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to,
      actorToken: to === "withdrawn" ? candidate.subjectToken : employer.subjectToken,
    });
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: endedAt })
      .where(eq(candidacies.id, candidacy.id));
    return jobId;
  }

  /** A converted candidacy on a fresh job (accepted → converted), ended-at pinned (state_changed_at). */
  async function seedConverted(endedAt: Date, title?: string): Promise<string> {
    const jobId = await seedJob({ title });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "accepted",
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "converted",
    });
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: endedAt })
      .where(eq(candidacies.id, candidacy.id));
    return jobId;
  }

  it("returns every terminal state newest-first with the final transition time and excludes active candidacies", async () => {
    const withdrawnJob = await seedEnded("withdrawn", at(1), "SRE");
    const declinedJob = await seedEnded("declined", at(2), "Backend Engineer");
    const convertedJob = await seedConverted(at(3), "Founding Engineer");
    // ACTIVE (applied) — the lane never lists it.
    const activeJob = await seedJob({ title: "Platform Engineer" });
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: activeJob });

    const entries = await listEndedEngagements(t.db, { personId: candidate.id });
    expect(entries.map((entry) => entry.jobId)).toEqual([convertedJob, declinedJob, withdrawnJob]);
    expect(entries[0]).toMatchObject({
      jobId: convertedJob,
      companyName: "Acme Ltd.",
      jobTitle: "Founding Engineer",
      endState: "converted",
      endedAt: at(3),
    });
    expect(entries[1]).toMatchObject({ endState: "declined", endedAt: at(2) });
    expect(entries[2]).toMatchObject({ endState: "withdrawn", endedAt: at(1), jobTitle: "SRE" });
  });

  it("breaks an endedAt tie by jobId ASC (stable order)", async () => {
    const a = await seedEnded("withdrawn", at(4));
    const b = await seedEnded("declined", at(4));
    const entries = await listEndedEngagements(t.db, { personId: candidate.id });
    expect(entries.map((entry) => entry.jobId)).toEqual([a, b].sort());
  });

  it("never lists a dissolved mutual without a terminal candidacy", async () => {
    const dissolvedJob = await seedJob();
    await seedConversation({ jobId: dissolvedJob, receivedAt: at(1) });
    await seedMutual(dissolvedJob, at(1, 10));
    await dissolveMutualForTest(t.db, {
      personId: candidate.id,
      jobId: dissolvedJob,
      employerToken: employer.subjectToken,
      occurredAt: at(1, 30),
    });

    expect(await listEndedEngagements(t.db, { personId: candidate.id })).toEqual([]);
  });

  it("scopes by PERSON and hides other-person and unknown rows", async () => {
    await seedEnded("withdrawn", at(1));
    // Someone else's terminal candidacy.
    const other = await seedPerson("Shiro Other");
    await seedEnded("declined", at(2), undefined, other.id);

    const mine = await listEndedEngagements(t.db, { personId: candidate.id });
    expect(mine).toHaveLength(1);
    expect(mine[0]?.endState).toBe("withdrawn");

    // Unknown and garbage ids — [].
    expect(await listEndedEngagements(t.db, { personId: randomUUID() })).toEqual([]);
    expect(await listEndedEngagements(t.db, { personId: "garbage" })).toEqual([]);
  });
});

describe("getEngagementTimeline", () => {
  it("orders interest, message, slot and transition entries by time then ID and identifies their actors", async () => {
    const jobId = await seedJob();
    await seedConversation({ jobId, receivedAt: at(1), body: "Could we talk?" });
    await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: at(1, 5),
    });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: at(1, 10),
    });
    // Application uses real-now timestamps from here, later than every pinned time.
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: employer.subjectToken,
    });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: new Date(Date.now() + 7 * 86_400_000),
    });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: slot.id,
      response: "accepted",
    });
    const timeline = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId,
    });
    expect(timeline).not.toBeNull();
    if (timeline === null) return;

    expect(timeline).toMatchObject({
      jobId,
      via: "conversation",
      ended: false,
      companyName: "Acme Ltd.",
      job: { title: "Founding Engineer", published: true },
      candidacyId: candidacy.id,
      candidacyState: "screening_passed",
    });
    expect(timeline.appliedAt).not.toBeNull();
    expect(timeline.job?.summary).toBe("Build the marketplace.");

    // Every source present, each entry carrying source + actor — four sources.
    const sources = new Set(timeline.entries.map((entry) => entry.source));
    expect([...sources].sort()).toEqual(["interest", "message", "slot", "transition"].sort());

    // (occurredAt ASC, id ASC) — the returned order IS the sorted order.
    const sorted = [...timeline.entries].sort(
      (a, b) =>
        a.occurredAt.getTime() - b.occurredAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    expect(timeline.entries).toEqual(sorted);

    // The pinned prefix is fully ordered: message → counterparty interest → person's interest.
    expect(timeline.entries.slice(0, 3).map((entry) => [entry.source, entry.actor])).toEqual([
      ["message", "their_agent"],
      ["interest", "their_agent"],
      ["interest", "you"],
    ]);

    // Actor derivations per source.
    const transition = timeline.entries.find((entry) => entry.source === "transition");
    expect(transition).toMatchObject({ actor: "their_agent", toState: "screening_passed" });
    const slotEvents = timeline.entries.filter((entry) => entry.source === "slot");
    expect(
      slotEvents.map((entry) => [entry.source === "slot" && entry.event, entry.actor]),
    ).toEqual([
      ["proposed", "their_agent"],
      ["responded", "you"],
    ]);
    expect(timeline.entries.some((entry) => "isDecision" in entry)).toBe(false);
  });

  it("never surfaces weak-verb interests (ADR-0084)", async () => {
    const jobId = await seedJob();
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "saved",
      personToken: candidate.subjectToken,
      jobId,
    });

    const timeline = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId,
    });
    expect(
      timeline?.entries.filter(
        (entry) => entry.source === "interest" && entry.kind === ("saved" as string),
      ),
    ).toEqual([]);
  });

  it("past passed + future confirmed → stage meeting with the future slot as confirmedSlot; both past → the band anchors the latest", async () => {
    const jobId = await seedJob();
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
      actorToken: employer.subjectToken,
    });
    // First interview completed with both verdicts recorded (advance and continue).
    const done = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: new Date(Date.now() - 5 * 86_400_000),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: done.id });
    await recordInterviewVerdict(t.db, context(), { slotId: done.id, verdict: "passed" });
    await recordCandidateInterviewVerdict(t.db, {
      personId: candidate.id,
      slotId: done.id,
      verdict: "continue",
    });
    // Second interview: confirmed in the FUTURE (released by the recorded result).
    const futureStartsAt = new Date(Date.now() + 4 * 86_400_000);
    const next = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureStartsAt,
    });
    await confirmInterviewSlot(t.db, context(), { slotId: next.id });

    let timeline = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId,
    });
    // The latest confirmed slot is the future one: stage returns to meeting
    // and the header note shows the upcoming schedule, not the decided past.
    expect(timeline?.stage).toBe("meeting");
    expect(timeline?.confirmedSlot).toMatchObject({
      startsAt: futureStartsAt,
      candidateVerdict: null,
      employerVerdict: null,
    });

    // Both interviews past: the result-pair band anchors the LATEST slot.
    const secondStartsAt = new Date(Date.now() - 2 * 86_400_000);
    await t.db
      .update(interviewSlots)
      .set({ startsAt: secondStartsAt })
      .where(eq(interviewSlots.id, next.id));
    timeline = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId,
    });
    expect(timeline?.stage).toBe("awaiting");
    expect(timeline?.confirmedSlot).toMatchObject({
      startsAt: secondStartsAt,
      candidateVerdict: null,
      employerVerdict: null,
    });
  });

  it("confirmedSlot.employerContact mirrors the posting's contact on the candidacy lane — stated → verbatim, unstated → null", async () => {
    const contact = {
      phone: "03-1234-5678",
      email: "hr@example.com",
      note: "Direct recruiting contact",
    };
    const statedJobId = await seedJob({ posting: { ...FACTS_POSTING, contact } });
    const silentJobId = await seedJob({ title: "Backend Engineer", posting: FACTS_POSTING });
    for (const jobId of [statedJobId, silentJobId]) {
      const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
      await transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to: "interviewing",
        actorToken: employer.subjectToken,
      });
      // Before any confirmation the seat is absent with the slot (null, not a bare contact).
      expect(
        (await getEngagementTimeline(t.db, { personId: candidate.id, jobId }))?.confirmedSlot,
      ).toBeNull();
      const slot = await proposeInterviewSlot(t.db, context(), {
        candidacyId: candidacy.id,
        startsAt: new Date(Date.now() + 3 * 86_400_000),
      });
      await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    }
    const stated = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId: statedJobId,
    });
    expect(stated?.confirmedSlot?.employerContact).toEqual(contact);
    const silent = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId: silentJobId,
    });
    expect(silent?.confirmedSlot).not.toBeNull();
    expect(silent?.confirmedSlot?.employerContact).toBeNull();
    // A correction in the posting reaches the room on the next read — nothing was copied.
    await t.db
      .update(jobs)
      .set({ posting: { ...(await postingOf(statedJobId)), contact: { phone: "03-9999-0000" } } })
      .where(eq(jobs.id, statedJobId));
    const corrected = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId: statedJobId,
    });
    expect(corrected?.confirmedSlot?.employerContact).toEqual({ phone: "03-9999-0000" });
  });

  it("confirmedSlot.employerContact prefers the slot's stated contact, and a posting correction reaches only the unstated slot — candidacy lane (ADR-0217)", async () => {
    const postingContact = { phone: "03-1234-5678" };
    const own = { phone: "090-0000-1111", note: "Interviewer line" };
    const statedJobId = await seedJob({ posting: { ...FACTS_POSTING, contact: postingContact } });
    const silentJobId = await seedJob({
      title: "Backend Engineer",
      posting: { ...FACTS_POSTING, contact: postingContact },
    });
    for (const [jobId, slotContact] of [
      [statedJobId, own],
      [silentJobId, undefined],
    ] as const) {
      const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
      await transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to: "interviewing",
        actorToken: employer.subjectToken,
      });
      const slot = await proposeInterviewSlot(t.db, context(), {
        candidacyId: candidacy.id,
        startsAt: new Date(Date.now() + 3 * 86_400_000),
        ...(slotContact !== undefined && { contact: slotContact }),
      });
      await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    }
    const read = async (jobId: string) =>
      (await getEngagementTimeline(t.db, { personId: candidate.id, jobId }))?.confirmedSlot
        ?.employerContact;
    expect(await read(statedJobId)).toEqual(own);
    expect(await read(silentJobId)).toEqual(postingContact);
    for (const jobId of [statedJobId, silentJobId]) {
      await t.db
        .update(jobs)
        .set({ posting: { ...(await postingOf(jobId)), contact: { phone: "03-9999-0000" } } })
        .where(eq(jobs.id, jobId));
    }
    // The stated slot is frozen with its own value; only the unstated one follows the posting.
    expect(await read(statedJobId)).toEqual(own);
    expect(await read(silentJobId)).toEqual({ phone: "03-9999-0000" });
  });

  it("returns ended: true (not null) for a terminal candidacy, with stage/nextActor null", async () => {
    const jobId = await seedJob();
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
      actorToken: candidate.subjectToken,
    });

    const timeline = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId,
    });
    expect(timeline).toMatchObject({
      ended: true,
      stage: null,
      nextActor: null,
      candidacyState: "withdrawn",
      via: "apply",
    });
    // The withdrawal transition remains readable; history is preserved.
    expect(
      timeline?.entries.some(
        (entry) => entry.source === "transition" && entry.toState === "withdrawn",
      ),
    ).toBe(true);
  });

  it("returns null for other people, invalid or unknown job IDs and unmatched pairs", async () => {
    const jobId = await seedJob();
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId });

    // Someone else's engagement.
    const stranger = await seedPerson("Saburo Unrelated");
    expect(await getEngagementTimeline(t.db, { personId: stranger.id, jobId })).toBeNull();

    // A second unrelated person reads the same null.
    const foreign = await seedPerson("Jiro External");
    expect(await getEngagementTimeline(t.db, { personId: foreign.id, jobId })).toBeNull();

    // Garbage / unknown job ids.
    expect(
      await getEngagementTimeline(t.db, { personId: candidate.id, jobId: "garbage" }),
    ).toBeNull();
    expect(
      await getEngagementTimeline(t.db, { personId: candidate.id, jobId: randomUUID() }),
    ).toBeNull();

    // An unestablished scout (untriaged — no PERSON-side strong verb yet) is not an engagement. The REAL scout
    // shape: the sender's job_to_person `offered` stands — the employer verb
    // alone must not open the ledger.
    const untriagedJob = await seedJob();
    await seedConversation({ jobId: untriagedJob, receivedAt: at(2) });
    await seedEngineExposure(t.db, context(), {
      personToken: candidate.subjectToken,
      jobId: untriagedJob,
    });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId: untriagedJob,
      occurredAt: at(2, 5),
    });
    expect(
      await getEngagementTimeline(t.db, {
        personId: candidate.id,
        jobId: untriagedJob,
      }),
    ).toBeNull();

    // A company-side decline alone, with no person-side action ever, also returns `null`.
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "declined",
      personToken: candidate.subjectToken,
      jobId: untriagedJob,
      occurredAt: at(2, 10),
    });
    expect(
      await getEngagementTimeline(t.db, {
        personId: candidate.id,
        jobId: untriagedJob,
      }),
    ).toBeNull();
  });
});

describe("getEngagementTimeline — candidacy-less mutual pair", () => {
  it("opens a current mutual as via interest with the auto-opened conversation's threadId, interest-only entries, and null spine facets (ADR-0142)", async () => {
    const jobId = await seedJob({ title: "Search Engineer" });
    const openedThreadId = await seedMutual(jobId, at(1));
    expect(openedThreadId).not.toBeNull();

    const timeline = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId,
    });
    expect(timeline).toMatchObject({
      jobId,
      via: "interest",
      ended: false,
      stage: "scheduling",
      nextActor: "their_agent",
      threadId: openedThreadId,
      candidacyId: null,
      candidacyState: null,
      appliedAt: null,
      confirmedSlot: null,
      companyName: "Acme Ltd.",
    });
    // Entries contain only strong-interest rows (the opened conversation is
    // EMPTY — no message entries), ordered counterparty → person.
    expect(timeline?.entries.map((entry) => [entry.source, entry.actor])).toEqual([
      ["interest", "their_agent"],
      ["interest", "you"],
    ]);
  });

  it("opens a threadless HISTORICAL mutual as via interest with threadId null", async () => {
    const jobId = await seedJob({ title: "Search Engineer" });
    await seedMutualRaw(jobId, at(1));

    const timeline = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId,
    });
    expect(timeline).toMatchObject({
      jobId,
      via: "interest",
      ended: false,
      stage: "scheduling",
      nextActor: "their_agent",
      threadId: null,
      candidacyId: null,
    });
  });

  it.each(["with its conversation", "without one"])(
    "a pair %s that ended before an interview was proposed still reads as mutual interest, without a start of selection",
    async (chat) => {
      const jobId = await seedJob({ title: "Search Engineer" });
      if (chat === "without one") await seedMutualRaw(jobId, at(1));
      else await seedMutual(jobId, at(1));
      const { candidacy } = await endSelection(
        t.db,
        { side: "staff", organizationId },
        { seat: { kind: "job", jobId, personId: candidate.id } },
      );
      expect(await getEngagementTimeline(t.db, { personId: candidate.id, jobId })).toMatchObject({
        via: "interest",
        ended: true,
        candidacyId: candidacy.id,
        candidacyState: "declined",
        appliedAt: null,
      });
    },
  );

  it("preserves the ended history of a pair that the company's decline separated before that was refused", async () => {
    const jobId = await seedJob();
    const openedThreadId = await seedMutual(jobId, at(1));
    await dissolveMutualForTest(t.db, {
      personId: candidate.id,
      jobId,
      employerToken: employer.subjectToken,
      occurredAt: at(1, 30),
    });

    const timeline = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId,
    });
    expect(timeline).toMatchObject({
      via: "interest",
      ended: true,
      stage: null,
      nextActor: null,
      threadId: openedThreadId,
      candidacyId: null,
    });
    // The employer's decline also remains in the timeline.
    expect(
      timeline?.entries.some(
        (entry) => entry.source === "interest" && entry.kind === ("declined" as string),
      ),
    ).toBe(true);
  });

  it("returns null for one-sided or never simultaneous interest", async () => {
    // One-sided interest: only the person is interested.
    const oneSidedJob = await seedJob();
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: oneSidedJob,
      occurredAt: at(1),
    });
    expect(
      await getEngagementTimeline(t.db, {
        personId: candidate.id,
        jobId: oneSidedJob,
      }),
    ).toBeNull();

    // The candidate's `interested` and the employer's `offered` each stood, but
    // never simultaneously.
    const neverJob = await seedJob();
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: neverJob,
      occurredAt: at(2),
    });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "not_interested",
      personToken: candidate.subjectToken,
      jobId: neverJob,
      occurredAt: at(2, 10),
    });
    await seedEngineExposure(t.db, context(), {
      personToken: candidate.subjectToken,
      jobId: neverJob,
    });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId: neverJob,
      occurredAt: at(2, 20),
    });
    expect(
      await getEngagementTimeline(t.db, {
        personId: candidate.id,
        jobId: neverJob,
      }),
    ).toBeNull();
  });
});

describe("a job the person showed interest in again after withdrawing", () => {
  it("is in the active list once, leaves the ended list, and its page is open and keeps the withdrawal", async () => {
    const jobId = await seedJob({ title: "Search Engineer" });
    const threadId = await seedMutual(jobId, at(1));
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId,
      occurredAt: at(2),
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
      actorToken: candidate.subjectToken,
      occurredAt: at(3),
    });
    const input = { personId: candidate.id, jobId };
    expect(await listEngagements(t.db, { personId: candidate.id })).toEqual([]);
    expect(await listEndedEngagements(t.db, { personId: candidate.id })).toHaveLength(1);
    expect((await getEngagementTimeline(t.db, input))?.ended).toBe(true);

    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: at(4),
    });

    expect(await listEngagements(t.db, { personId: candidate.id })).toMatchObject([
      { jobId, via: "interest", stage: "scheduling", threadId },
    ]);
    expect(await listEndedEngagements(t.db, { personId: candidate.id })).toEqual([]);
    const timeline = await getEngagementTimeline(t.db, { ...input, jobId: jobId.toUpperCase() });
    expect(timeline).toMatchObject({
      via: "interest",
      ended: false,
      stage: "scheduling",
      nextActor: "their_agent",
      threadId,
      candidacyId: null,
      candidacyState: null,
      shareEndsAt: null,
    });
    expect(timeline?.entries.map((entry) => entry.source)).toEqual([
      "interest",
      "interest",
      "transition",
      "interest",
    ]);

    // The company's pass is the new end.
    await endSelection(
      t.db,
      { side: "staff", organizationId },
      { seat: { kind: "job", jobId, personId: candidate.id }, occurredAt: at(5) },
    );
    expect(await listEngagements(t.db, { personId: candidate.id })).toEqual([]);
    expect(await listEndedEngagements(t.db, { personId: candidate.id })).toMatchObject([
      { jobId, endState: "declined" },
      { jobId, endState: "withdrawn" },
    ]);
    expect(await getEngagementTimeline(t.db, input)).toMatchObject({ ended: true, stage: null });
  });

  it("is in the active list without a chat when no staff member can hold one", async () => {
    const jobId = await seedJob();
    await reachMutualForTest(t.db, { personId: candidate.id, jobId, occurredAt: at(1) });
    await endSelection(
      t.db,
      { side: "candidate", personId: candidate.id },
      { seat: { kind: "job", jobId, personId: candidate.id }, occurredAt: at(3) },
    );
    expect(await listEngagements(t.db, { personId: candidate.id })).toEqual([]);
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: at(4),
    });
    expect(await listEngagements(t.db, { personId: candidate.id })).toMatchObject([
      { jobId, via: "interest", threadId: null },
    ]);
  });
});

describe("getEngagementTimeline job facts", () => {
  it("carries the full facts fragment on the thread arm (via interest — ADR-0142)", async () => {
    const jobId = await seedJob({ posting: FACTS_POSTING });
    await seedConversation({ jobId, receivedAt: at(1) });
    await seedMutual(jobId, at(1, 10));

    const timeline = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId,
    });
    expect(timeline?.via).toBe("interest");
    expect(timeline?.job).toEqual({ title: "Founding Engineer", ...EXPECTED_FACTS });
  });

  it("falls back to job: null after the job row is deleted (capture outlives the job)", async () => {
    const jobId = await seedJob({ posting: FACTS_POSTING });
    await seedConversation({ jobId, receivedAt: at(1) });
    await seedMutual(jobId, at(1, 10));
    await t.db.delete(jobs).where(eq(jobs.id, jobId));

    const timeline = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId,
    });
    expect(timeline).not.toBeNull();
    expect(timeline?.job).toBeNull();
    // The relation itself stays readable — the fragment degrades, not the page.
    expect(timeline?.entries.length).toBeGreaterThan(0);
  });
});

describe("interview slots proposed from the scout room (the record opens at the first proposal)", () => {
  /** A scout room ready for its first proposal: thread + MUTUAL pair. */
  async function seedConversationRoom(): Promise<string> {
    const jobId = await seedJob({ title: "Machine Learning Engineer" });
    await seedConversation({ jobId, receivedAt: at(1) });
    await seedMutual(jobId, at(1, 10));
    return jobId;
  }

  const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

  it("a confirmed interview's cancellation leaves the pair of rows and stands in the rail's cancelledInterview until new slots arrive; a proposed slot's withdrawal leaves nothing (D-139)", async () => {
    const jobId = await seedConversationRoom();
    const actor = await seedPerson("Hana Staff");
    const proposed = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: proposed.id });
    // A confirmed slot takes no response: the candidate's words ride
    // their own cancellation, and the words are what the cancellation row quotes.
    const cancelled = await cancelInterviewSlotForPerson(t.db, {
      personId: candidate.id,
      slotId: proposed.id,
      availabilityNote: "Weekday evenings",
    });

    const afterCancel = await getEngagementTimeline(t.db, { personId: candidate.id, jobId });
    const slotEntries = afterCancel?.entries.filter((entry) => entry.source === "slot") ?? [];
    // (occurredAt, id) ascending: no response row stands between the
    // confirmation and the cancellation.
    expect(slotEntries.map((entry) => entry.id)).toEqual([
      `${proposed.id}:proposed`,
      `${proposed.id}:confirmed`,
      `${proposed.id}:cancelled`,
    ]);
    expect(slotEntries.at(-1)).toMatchObject({
      event: "cancelled",
      actor: "you",
      cancelledBy: "candidate",
      availabilityNote: "Weekday evenings",
      occurredAt: cancelled.cancelledAt,
    });
    expect(slotEntries.at(-2)).toMatchObject({
      event: "confirmed",
      actor: "their_agent",
      cancelledBy: null,
      availabilityNote: null,
    });
    expect(afterCancel?.confirmedSlot).toBeNull();
    expect(afterCancel?.cancelledInterview).toEqual({
      startsAt: proposed.startsAt,
      endsAt: proposed.endsAt,
      cancelledBy: "candidate",
      availabilityNote: "Weekday evenings",
      availabilityRegistered: false,
    });

    // A proposed slot's withdrawal: no row, and it never counts as an interview.
    const withdrawn = await proposeInterviewSlot(t.db, context(), {
      candidacyId: proposed.candidacyId,
      startsAt: daysFromNow(2),
    });
    await cancelInterviewSlot(t.db, context(), { slotId: withdrawn.id, actorPersonId: actor.id });
    const afterWithdrawal = await getEngagementTimeline(t.db, { personId: candidate.id, jobId });
    expect(
      afterWithdrawal?.entries.filter(
        (entry) => entry.source === "slot" && entry.id.startsWith(withdrawn.id),
      ),
    ).toHaveLength(1);
    expect(afterWithdrawal?.cancelledInterview?.startsAt).toEqual(proposed.startsAt);

    // New slots arriving clear the rail's sentence: the proposal is the next step.
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: proposed.candidacyId,
      startsAt: daysFromNow(3),
    });
    const afterProposal = await getEngagementTimeline(t.db, { personId: candidate.id, jobId });
    expect(afterProposal?.cancelledInterview).toBeNull();
    expect(afterProposal?.stage).toBe("scheduling");
  });

  it("a cancelled interview standing is the schedule's wait on BOTH reads — stage scheduling, their_agent, either side's cancellation; the ledger's SQL leg equals cancelledInterviewOf at four points, and the refusal that keeps a fifth unreachable is pinned (D-139)", async () => {
    const jobId = await seedConversationRoom();
    const actor = await seedPerson("Hana Staff");
    const readBoth = async () => {
      const timeline = await getEngagementTimeline(t.db, { personId: candidate.id, jobId });
      const [row] = await listEngagements(t.db, { personId: candidate.id });
      return { timeline, row };
    };

    // 1. Confirmed and standing: no cancellation, a meeting.
    const first = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: first.id });
    let both = await readBoth();
    expect(both.timeline?.cancelledInterview).toBeNull();
    expect(both.timeline).toMatchObject({ stage: "meeting", nextActor: "you" });
    expect(both.row).toMatchObject({
      hasCancelledInterview: false,
      stage: "meeting",
      nextActor: "you",
    });

    // 2. The candidate cancels: the record stays `applied`, and the stage
    // is the schedule's wait rather than the screening it would fall to.
    await cancelInterviewSlotForPerson(t.db, { personId: candidate.id, slotId: first.id });
    both = await readBoth();
    expect(both.timeline?.cancelledInterview?.cancelledBy).toBe("candidate");
    expect(both.timeline).toMatchObject({
      candidacyState: "applied",
      stage: "scheduling",
      nextActor: "their_agent",
    });
    expect(both.row).toMatchObject({
      hasCancelledInterview: true,
      stage: "scheduling",
      nextActor: "their_agent",
    });

    // 3. New slots arrive: the cancellation stops being the fact, the
    // proposal is the next step and the ball is the person's.
    const second = await proposeInterviewSlot(t.db, context(), {
      candidacyId: first.candidacyId,
      startsAt: daysFromNow(2),
    });
    both = await readBoth();
    expect(both.timeline?.cancelledInterview).toBeNull();
    expect(both.timeline).toMatchObject({ stage: "scheduling", nextActor: "you" });
    expect(both.row).toMatchObject({
      hasCancelledInterview: false,
      stage: "scheduling",
      nextActor: "you",
    });

    // The company's cancellation of a confirmed slot reads the same — the
    // derivation carries no side (product canon §3 8 "either party").
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: second.id,
      response: "accepted",
    });
    await confirmInterviewSlot(t.db, context(), { slotId: second.id });
    await cancelInterviewSlot(t.db, context(), { slotId: second.id, actorPersonId: actor.id });
    both = await readBoth();
    expect(both.timeline?.cancelledInterview?.cancelledBy).toBe("employer");
    expect(both.timeline).toMatchObject({ stage: "scheduling", nextActor: "their_agent" });
    expect(both.row).toMatchObject({
      hasCancelledInterview: true,
      stage: "scheduling",
      nextActor: "their_agent",
    });

    // 4. The interview happens (a confirmed slot whose effective end passed,
    // awaiting the employer's verdict): a live slot clears the fact, and the
    // completed interview's result pair is the stage.
    const held = await seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: held.id });
    both = await readBoth();
    expect(both.timeline?.cancelledInterview).toBeNull();
    expect(both.timeline).toMatchObject({ stage: "awaiting", nextActor: "you" });
    expect(both.row).toMatchObject({
      hasCancelledInterview: false,
      stage: "awaiting",
      nextActor: "you",
    });

    // 5. The leg the other points cannot tell apart — a LATER confirmed slot
    // cancelled while the held interview still awaits the employer's verdict
    // — is unreachable through the writers: `confirmed_at` has one writer,
    // it refuses while an undecided confirmed slot stands, and a verdict
    // never returns to null, so an undecided confirmed slot always carries
    // the latest `confirmed_at` and the SQL leg's "no confirmed slot awaiting
    // the verdict" is implied by its last-confirmed leg — it can only ever
    // agree with `cancelledInterviewOf`. Pin the refusal that makes it so,
    // and that both reads stay put.
    const later = await proposeInterviewSlot(t.db, context(), {
      candidacyId: first.candidacyId,
      startsAt: daysFromNow(4),
    });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: later.id,
      response: "accepted",
    });
    await expect(confirmInterviewSlot(t.db, context(), { slotId: later.id })).rejects.toThrow(
      ConfirmedSlotConflictError,
    );
    await cancelInterviewSlot(t.db, context(), { slotId: later.id, actorPersonId: actor.id });
    both = await readBoth();
    expect(both.timeline?.cancelledInterview).toBeNull();
    expect(both.row).toMatchObject({ hasCancelledInterview: false, stage: "awaiting" });
  });

  it("the ledger's cancelled-interview leg is false on the candidacy-less arms", async () => {
    await seedConversationRoom();
    const [row] = await listEngagements(t.db, { personId: candidate.id });
    expect(row).toMatchObject({ via: "interest", hasCancelledInterview: false });
  });
});
