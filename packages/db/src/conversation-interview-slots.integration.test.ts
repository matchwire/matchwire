import {
  type CandidateProfile,
  JOB_FIT_REJUDGE_TASK,
  jobFitRejudgeJobKey,
  OPEN_THREAD_INPUT_VERSION,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { randomUUID } from "node:crypto";
import { CANDIDATE_VIEWER, staffRecordViewer } from "./person-record-visibility";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CandidacyRefusedError,
  endSelection,
  InvalidCandidacyTransitionError,
  transitionCandidacy,
} from "./candidacies";
import { grantConsent, lockConsentPair } from "./consent";
import { setDisclosurePolicy } from "./disclosure-policy";
import {
  getCandidateContinueDecisionForPerson,
  listCandidateDecisionsPage,
  listCandidateDecisionsTop,
} from "./candidate-decisions";
import { publishInterviewCompletionNotifications } from "./interview-completion-notifications";
import { getEmployerThread, staffInboxViewer } from "./employer-inbox";
import {
  cancelInterviewSlot,
  confirmInterviewSlot,
  countCandidaciesAwaitingSlotResponse,
  getInterviewSlotCalendarFacts,
  getInterviewSlotParent,
  InterestPairNotMutualError,
  InterviewSlotContactInvalidError,
  InterviewSlotInPastError,
  proposeInterviewSlot,
  proposeConversationInterviewSlot,
  publishInterviewSlotNotification,
  recordCandidateInterviewVerdict,
  recordInterviewVerdict,
  respondToInterviewSlot,
  ConversationEngagementNotFoundError,
} from "./interview-slots";
import { recordInterest } from "./interests";
import { saveJobPeople } from "./job-staff";
import { openThread, postMessage } from "./messaging";
import { compareJobIdsForRejudge } from "./queue";
import {
  candidacies,
  candidacyTransitions,
  consentRecords,
  evaluationRequests,
  interests,
  interviewSlots,
  jobs,
  matchOutcomes,
  materialRequests,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  profileVersions,
  requisitions,
  threads,
} from "./schema";
import {
  createTestDb,
  dissolveMutualForTest,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedConversationInterviewSlotForTest,
} from "./testing/harness";
import { behindUncommitted, latch, observe, until } from "./testing/lock-race";
import { waitForLockWaiters } from "./testing/lock-waiters";
import type { AnyDb, Transaction } from "./transaction";

/**
 * Real-database tests for the conversation room's interview lane — the
 * entrance of the selection record (product canon §3, ADR-0089): the
 * employer's FIRST slot proposal on a mutual pair with an open conversation
 * opens the pair's candidacy at `applied` and hangs the slot off it; the
 * order pin (interest → mutual → conversation → proposal, and nothing
 * earlier opens a record); the seat-state refusal; the parent-agnostic
 * respond/confirm/cancel; the verdict verbs reaching the first interview;
 * and the candidacy-subject notification pair.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

async function expectError(
  promise: Promise<unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: error-class constructor for instanceof.
  kind: new (...args: any[]) => Error,
): Promise<unknown> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(kind);
  return error;
}

let t: TestDb;
let organizationId: string;
let candidate: Person;
/** The employer-side sender of the scout thread. */
let employer: Person;
/** Full-staff owner of the seeded job (the notification addressee). */
let owner: Person;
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
    await t.db.insert(organizations).values({ name: "Mutual Ltd." }).returning(),
  ).id;
  candidate = await seedPerson("Taro Interview");
  employer = await seedPerson("Hana Recruiter");
  // The seated staff member holds the company's voice as an admin: the
  // reply fence is the routing job's staff and the admins who can see it, and an
  // admin routes nothing, so the owner-addressed assertions below stay as they are.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "admin" });
  owner = await seedPerson("Ichiro Job");
  await t.db.insert(orgMemberships).values({ organizationId, personId: owner.id, role: "member" });
  jobId = await seedJob({ owners: [owner.id] });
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
  overrides: { owners?: string[]; posting?: Record<string, unknown> } = {},
): Promise<string> {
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
          ...overrides.posting,
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  if (overrides.owners !== undefined) {
    await saveJobPeople(t.db, context(), {
      jobId: id,
      actorPersonId: null,
      people: { owners: overrides.owners, interviewers: [] },
    });
  }
  return id;
}

/** A scout thread on the job with the candidate as `candidate` participant. */
async function seedConversation(person: Person = candidate, onJobId: string = jobId) {
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    subject: { kind: "job", ref: onJobId },
    participants: [
      { personId: person.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employer.id,
      body: "I saw your profile and wanted to get in touch.",
    },
    "employer",
  );
  return thread;
}

/** The company's offer, then the candidate's `interested` — the pair folds MUTUAL (ADR-0084). */
async function seedMutual(person: Person = candidate, onJobId: string = jobId): Promise<void> {
  await seedEngineExposure(t.db, context(), { personToken: person.subjectToken, jobId: onJobId });
  await recordInterest(t.db, context(), {
    actorToken: employer.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: person.subjectToken,
    jobId: onJobId,
    occurredAt: new Date(Date.now() - 120_000),
  });
  await recordInterest(t.db, context(), {
    actorToken: person.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: person.subjectToken,
    jobId: onJobId,
    occurredAt: new Date(Date.now() - 60_000),
  });
}

async function seedEngagement(): Promise<void> {
  await seedConversation();
  await seedMutual();
}

async function slotCount(): Promise<number> {
  return (
    await t.db
      .select({ id: interviewSlots.id })
      .from(interviewSlots)
      .where(eq(interviewSlots.organizationId, organizationId))
  ).length;
}

/** The pair's candidacies, oldest first — the record(s) the entrance opened. */
async function pairCandidacies() {
  return await t.db
    .select({
      id: candidacies.id,
      state: candidacies.state,
      profileVersion: candidacies.profileVersion,
      appliedAt: candidacies.appliedAt,
      stateChangedAt: candidacies.stateChangedAt,
    })
    .from(candidacies)
    .where(
      and(eq(candidacies.organizationId, organizationId), eq(candidacies.personId, candidate.id)),
    )
    .orderBy(candidacies.appliedAt, candidacies.id);
}

async function candidacyCount(): Promise<number> {
  return (await t.db.select({ id: candidacies.id }).from(candidacies)).length;
}

/** Pending `matching:job_fit_rejudge` rows for the seeded job — the entrance's one enqueue. */
async function pendingRejudgeRows(): Promise<Array<Record<string, unknown>>> {
  const result = await t.db.execute(
    sql`SELECT tasks.identifier AS task, j.payload, j.key
        FROM graphile_worker._private_jobs j
        JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
        WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK} AND j.payload->>'jobId' = ${jobId}`,
  );
  return result.rows;
}

describe("proposeConversationInterviewSlot opens the selection record (R1, R5)", () => {
  it("opens the pair's candidacy at applied on the FIRST proposal, hangs the slot off it, and nothing earlier opens one (AC1, AC8)", async () => {
    // The person's latest profile version is what the record pins.
    await t.db.insert(profileVersions).values([
      { personId: candidate.id, version: 1, resume: resume as CandidateProfile },
      { personId: candidate.id, version: 3, resume: resume as CandidateProfile },
    ]);
    // Interest, mutual proposal, then chat. No stage before the proposal opens a record.
    await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: new Date(Date.now() - 120_000),
    });
    expect(await candidacyCount()).toBe(0);
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: new Date(Date.now() - 60_000),
    });
    expect(await candidacyCount()).toBe(0);
    await seedConversation();
    expect(await candidacyCount()).toBe(0);
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    const before = new Date();
    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });

    const [record] = await pairCandidacies();
    expect(await candidacyCount()).toBe(1);
    expect(record?.state).toBe("applied");
    expect(record?.profileVersion).toBe(3);
    expect(record?.appliedAt.getTime()).toBe(record?.stateChangedAt.getTime());
    expect(record?.appliedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(slot.candidacyId).toBe(record?.id);
    expect(slot.status).toBe("proposed");
    expect(await pendingRejudgeRows()).toEqual([
      {
        task: JOB_FIT_REJUDGE_TASK,
        payload: { organizationId, jobId },
        key: jobFitRejudgeJobKey(jobId),
      },
    ]);

    // A second proposal adds a slot to the SAME record — and reuses it, so
    // it re-judges nothing (the row is the OPENING's, not the proposal's).
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const second = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(2),
    });
    expect(second.candidacyId).toBe(record?.id);
    expect(await candidacyCount()).toBe(1);
    expect(await slotCount()).toBe(2);
    expect(await pendingRejudgeRows()).toHaveLength(0);
  });

  it("reuses a standing record, never grows a second active record on the pair, and after a WITHDRAWAL reopens only on the candidate's renewed interest (AC2)", async () => {
    await seedEngagement();
    const { candidacy: applied } = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId,
    });
    const onApplied = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });
    expect(onApplied.candidacyId).toBe(applied.id);
    expect(await candidacyCount()).toBe(1);

    const secondProposal = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(2),
    });
    expect(secondProposal.candidacyId).toBe(applied.id);
    const reused = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    expect(reused.opened).toBe(false);
    expect(reused.candidacy.id).toBe(applied.id);
    expect(await candidacyCount()).toBe(1);

    // The candidate withdraws: the fold stays mutual (a withdrawal writes no
    // interests row), but the canon restores a withdrawn pair only through
    // the candidate's renewed interest — the employer's proposal alone
    // reopens nothing (§2, §8).
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: applied.id,
      to: "withdrawn",
    });
    const refused = (await expectError(
      proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId },
        personId: candidate.id,
        startsAt: daysFromNow(3),
      }),
      InterestPairNotMutualError,
    )) as InterestPairNotMutualError;
    expect(refused.why).toBe("withdrawn");
    expect(refused.reason).toBe("candidate_withdrawn");
    expect(await candidacyCount()).toBe(1);
    expect(await slotCount()).toBe(2);

    // The candidate renews their interest after the withdrawal: the machine's
    // regression is a terminal plus a new candidacy, so the next proposal
    // opens a fresh `applied` record.
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: new Date(Date.now() + 1_000),
    });
    const reopened = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(3),
    });
    const records = await pairCandidacies();
    expect(records.map((row) => row.state)).toEqual(["withdrawn", "applied"]);
    expect(reopened.candidacyId).toBe(records[1]?.id);
    expect(reopened.candidacyId).not.toBe(applied.id);
  });

  it("refuses not_accepting when the job's seat is on hold or closed — no record, no slot (AC2)", async () => {
    await seedEngagement();
    for (const state of ["on_hold", "closed"] as const) {
      await t.db.delete(requisitions).where(eq(requisitions.jobId, jobId));
      await t.db.insert(requisitions).values({ organizationId, jobId, state });
      const error = (await expectError(
        proposeConversationInterviewSlot(t.db, context(), {
          topic: { kind: "job", jobId },
          personId: candidate.id,
          startsAt: daysFromNow(1),
        }),
        CandidacyRefusedError,
      )) as CandidacyRefusedError;
      expect(error.reason).toBe("not_accepting");
      expect(await candidacyCount()).toBe(0);
      expect(await slotCount()).toBe(0);
    }
  });

  it("writes the stated day-of contact verbatim, NULL when none, and refuses a note-only or over-ceiling contact typed with zero writes (ADR-0217)", async () => {
    await seedEngagement();
    const contact = { phone: "090-1234-5678", note: "Interviewer direct line" };
    const stated = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
      contact,
    });
    expect(stated.contact).toEqual(contact);
    const silent = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(2),
    });
    expect(silent.contact).toBeNull();
    for (const invalid of [{ note: "Interviewer" }, { email: `${"a".repeat(250)}@example.com` }]) {
      await expect(
        proposeConversationInterviewSlot(t.db, context(), {
          topic: { kind: "job", jobId },
          personId: candidate.id,
          startsAt: daysFromNow(3),
          contact: invalid,
        }),
      ).rejects.toBeInstanceOf(InterviewSlotContactInvalidError);
    }
    expect(await slotCount()).toBe(2);
  });

  it("succeeds on the mutual-opened conversation: the auto-opened thread satisfies the thread ∧ mutual precondition (ADR-0142)", async () => {
    // The single writer alone: the completion auto-opens the pair's empty
    // thread, so the designed mutual → scheduling move is reachable with no
    // scout ever sent.
    await seedMutual();
    expect(await candidacyCount()).toBe(0);

    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
      endsAt: daysFromNow(1.1),
    });
    expect(slot.status).toBe("proposed");
    expect(slot.candidacyId).not.toBeNull();
    expect(await candidacyCount()).toBe(1);
  });

  it("refuses without a thread — HISTORICAL threadless mutual, cross-organization, nonexistent, garbage: one shape, zero writes (AC1)", async () => {
    // A pre-ADR-0142 HISTORICAL mutual: raw interests rows, so no
    // conversation exists (the single writer now auto-opens one — that path
    // is the success case above, not this refusal).
    await t.db.insert(interests).values([
      {
        organizationId,
        provenance: "provided" as const,
        occurredAt: new Date(Date.now() - 120_000),
        actorToken: employer.subjectToken,
        direction: "job_to_person" as const,
        personToken: candidate.subjectToken,
        jobId,
        kind: "interested" as const,
      },
      {
        organizationId,
        provenance: "provided" as const,
        occurredAt: new Date(Date.now() - 60_000),
        actorToken: candidate.subjectToken,
        direction: "person_to_job" as const,
        personToken: candidate.subjectToken,
        jobId,
        kind: "interested" as const,
      },
    ]);
    await expectError(
      proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId },
        personId: candidate.id,
        startsAt: daysFromNow(1),
      }),
      ConversationEngagementNotFoundError,
    );
    // A person with no engagement, nonexistent ids, garbage ids — the same shape.
    const foreign = await seedPerson("Jiro External");
    await expectError(
      proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId },
        personId: foreign.id,
        startsAt: daysFromNow(1),
      }),
      ConversationEngagementNotFoundError,
    );
    await expectError(
      proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId: randomUUID() },
        personId: candidate.id,
        startsAt: daysFromNow(1),
      }),
      ConversationEngagementNotFoundError,
    );
    await expectError(
      proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId: "garbage" },
        personId: "also-garbage",
        startsAt: daysFromNow(1),
      }),
      ConversationEngagementNotFoundError,
    );
    expect(await candidacyCount()).toBe(0);
    expect(await slotCount()).toBe(0);
  });

  it("a room the sharing-end clock CLOSED refuses the same way — the employer realm is read-only there too", async () => {
    // The composer is hidden AND the write is refused, never one without the
    // other: a visible-but-400 button is the shape this pin exists to forbid.
    const closedPerson = await seedPerson("Taro Closure");
    const closedThread = await seedConversation(closedPerson);
    await seedMutual(closedPerson);
    // The write lands while the room is open …
    await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: closedPerson.id,
      startsAt: daysFromNow(1),
    });
    expect(await slotCount()).toBe(1);
    expect(await candidacyCount()).toBe(1);

    // … and is refused once the clock stamped the closure, writing nothing.
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, closedThread.id));
    await expectError(
      proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId },
        personId: closedPerson.id,
        startsAt: daysFromNow(2),
      }),
      ConversationEngagementNotFoundError,
    );
    expect(await slotCount()).toBe(1);
    expect(await candidacyCount()).toBe(1);
  });

  it("refuses a non-MUTUAL pair through the canonical fold, zero writes (AC1)", async () => {
    await seedConversation();
    // Employer-side interest only — never mutual.
    await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: new Date(),
    });
    await expectError(
      proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId },
        personId: candidate.id,
        startsAt: daysFromNow(1),
      }),
      InterestPairNotMutualError,
    );

    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: new Date(),
    });
    await dissolveMutualForTest(t.db, {
      personId: candidate.id,
      jobId,
      employerToken: employer.subjectToken,
      occurredAt: new Date(Date.now() + 1_000),
    });
    await expectError(
      proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId },
        personId: candidate.id,
        startsAt: daysFromNow(1),
      }),
      InterestPairNotMutualError,
    );
    expect(await candidacyCount()).toBe(0);
    expect(await slotCount()).toBe(0);
  });

  it("refuses a start at or before now, zero writes — no record opens; a future start opens the record", async () => {
    await seedEngagement();
    await expectError(
      proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId },
        personId: candidate.id,
        startsAt: new Date(Date.now() - 60_000),
      }),
      InterviewSlotInPastError,
    );
    expect(await candidacyCount()).toBe(0);
    expect(await slotCount()).toBe(0);

    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: new Date(Date.now() + 60_000),
    });
    expect(slot.status).toBe("proposed");
    expect(await candidacyCount()).toBe(1);
    expect(await slotCount()).toBe(1);
  });
});

describe("ending a selection on a job while an interview is proposed or a hire is recorded", () => {
  const propose = (db: AnyDb = t.db) =>
    proposeConversationInterviewSlot(db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(3),
    });
  const end = (db: AnyDb | Transaction, side: "candidate" | "staff") =>
    endSelection(
      db,
      side === "candidate" ? { side, personId: candidate.id } : { side, organizationId },
      { seat: { kind: "job", jobId, personId: candidate.id } },
    );
  const states = async () => (await pairCandidacies()).map((row) => row.state).sort();

  it("a proposal that read no record before a withdrawal committed is refused and opens no second record", async () => {
    await seedEngagement();
    const { outcome } = await behindUncommitted(t, (tx) => end(tx, "candidate"), propose);
    expect(outcome.error).toBeInstanceOf(InterestPairNotMutualError);
    expect((outcome.error as InterestPairNotMutualError).reason).toBe("candidate_withdrawn");
    expect(await states()).toEqual(["withdrawn"]);
    expect(await slotCount()).toBe(0);
  });

  it("a proposal behind the company's pass opens a new record, as after any pass", async () => {
    await seedEngagement();
    const { outcome } = await behindUncommitted(t, (tx) => end(tx, "staff"), propose);
    expect(outcome.error).toBeUndefined();
    expect(await states()).toEqual(["applied", "declined"]);
    expect(await slotCount()).toBe(1);
  });

  it.each(["candidate", "staff"] as const)(
    "an end by the %s behind a proposal that is not committed ends the record the proposal opened",
    async (side) => {
      await seedEngagement();
      const { held, outcome } = await behindUncommitted(t, propose, (b) => end(b, side));
      expect(outcome.error).toBeUndefined();
      expect(outcome.value?.opened).toBe(false);
      expect(outcome.value?.candidacy.id).toBe(held.candidacyId);
      expect(await states()).toEqual([side === "candidate" ? "withdrawn" : "declined"]);
    },
  );

  it("the second of two ends waits for the first and is refused, so the pair gets one record", async () => {
    await seedEngagement();
    const { outcome } = await behindUncommitted(
      t,
      (tx) => end(tx, "candidate"),
      (b) => end(b, "staff"),
    );
    expect(outcome.error).toBeInstanceOf(InvalidCandidacyTransitionError);
    expect(await states()).toEqual(["withdrawn"]);
  });

  it("an end behind a hire that is being recorded waits for it and is refused, never into a deadlock", async () => {
    await seedEngagement();
    const slot = await propose();
    await t.db
      .update(candidacies)
      .set({ state: "accepted" })
      .where(eq(candidacies.id, slot.candidacyId));
    const running: Promise<unknown>[] = [];
    const hold = latch();
    // A third writer keeps the hire between its lock on the record and its employment row.
    let held = false;
    const holding = observe(
      running,
      t.db.transaction(async (tx) => {
        await tx.execute(sql`LOCK TABLE ${candidacyTransitions} IN SHARE MODE`);
        held = true;
        await hold.wait();
      }),
    );
    try {
      await until(async () => held);
      const hiring = observe(
        running,
        transitionCandidacy(t.db, staffRecordViewer(context()), {
          candidacyId: slot.candidacyId,
          to: "converted",
          employment: { startDate: "2026-08-01" },
        }),
      );
      await until(async () => {
        const waiting = await t.db.execute(
          sql`SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND wait_event = 'relation'`,
        );
        return waiting.rows.length > 0;
      });
      const ending = observe(running, end(t.db, "staff"));
      await waitForLockWaiters(t.db, 1);
      hold.release();
      expect((await holding).error).toBeUndefined();
      expect((await hiring).error).toBeUndefined();
      expect((await ending).error).toBeInstanceOf(InvalidCandidacyTransitionError);
    } finally {
      hold.release();
      await Promise.allSettled(running);
    }
    expect(await states()).toEqual(["converted"]);
  });
});

describe("the verdict verbs reach the FIRST interview (Goal)", () => {
  it("the post-interview readers reach the room-proposed first interview while the record is applied: completion scan + evaluation request + continue card, then the verdict verbs consume them", async () => {
    await seedEngagement();
    const slot = await seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      // Already in the past: confirmed below, the interview is DONE by time.
      startsAt: daysFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const [record] = await pairCandidacies();
    if (record === undefined) throw new Error("fixture broke");
    expect(record.state).toBe("applied");

    // The completion scan keys on the interview FACT and the pre-offer state
    // gate, never on the `interviewing` stamp: the first interview on the
    // record the room opened is in its set.
    const scan = await publishInterviewCompletionNotifications(t.db);
    expect(scan.scanned).toBe(1);
    expect(scan.filed).toBe(1);
    const recipientsOf = async (dedupeKey: string) =>
      (await t.db.select().from(notificationDeliveries))
        .filter((row) => row.dedupeKey === dedupeKey)
        .map((row) => row.recipientToken)
        .sort();
    expect(await recipientsOf(`interview_completed:${slot.id}`)).toEqual(
      [candidate.subjectToken, owner.subjectToken].sort(),
    );
    expect(await recipientsOf(`advance:${slot.id}`)).toEqual([owner.subjectToken]);
    // The owner's interview evaluation request is filed in the same pass.
    const filed = (await t.db.select().from(evaluationRequests)).filter(
      (row) => row.origin === "interview",
    );
    expect(filed.map((row) => row.evaluatorPersonId)).toEqual([owner.id]);
    // A rescan re-publishes and re-files nothing (dedupe).
    expect(await publishInterviewCompletionNotifications(t.db)).toEqual({
      scanned: 1,
      published: 0,
      filed: 0,
    });

    // The continue card reaches the candidate on the same seat — count, page
    // and detail alike, anchored on the confirmed slot.
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.continue.totalCount).toBe(1);
    expect(top.continue.entries).toMatchObject([
      { kind: "continue", ref: record.id, slotId: slot.id, waitingSince: slot.startsAt },
    ]);
    const continueDetail = await getCandidateContinueDecisionForPerson(t.db, {
      personId: candidate.id,
      candidacyId: record.id,
    });
    expect(continueDetail?.slotId).toBe(slot.id);

    const passed = await recordInterviewVerdict(t.db, context(), {
      slotId: slot.id,
      verdict: "passed",
    });
    expect(passed.employerVerdict).toBe("passed");
    const continued = await recordCandidateInterviewVerdict(t.db, {
      personId: candidate.id,
      slotId: slot.id,
      verdict: "continue",
    });
    expect(continued.candidateVerdict).toBe("continue");
    // The verdicts consume the seat: no continue card, nothing left to scan.
    expect((await listCandidateDecisionsTop(t.db, { personId: candidate.id })).continue).toEqual({
      entries: [],
      totalCount: 0,
    });
    expect(
      await getCandidateContinueDecisionForPerson(t.db, {
        personId: candidate.id,
        candidacyId: record.id,
      }),
    ).toBeNull();
    expect((await publishInterviewCompletionNotifications(t.db)).scanned).toBe(0);
    // The record itself stands at applied: a first-interview pass is the
    // interview's result, not a stage, and the machine wrote no transition.
    const [after] = await pairCandidacies();
    expect(after?.state).toBe("applied");
    expect(await t.db.select().from(candidacyTransitions)).toHaveLength(0);
  });

  it("writes the candidacy only — no interests row, no transition — across the whole flow", async () => {
    await seedEngagement();
    const interestsBefore = (await t.db.select().from(interests)).length;

    const slot = await seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(-1),
    });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: slot.id,
      response: "accepted",
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });

    expect(await t.db.select().from(candidacies)).toHaveLength(1);
    expect(await t.db.select().from(candidacyTransitions)).toHaveLength(0);
    expect((await t.db.select().from(interests)).length).toBe(interestsBefore);
  });
});

/** The pair's one candidacy — the record the room's first proposal opened. */
async function pairCandidacyId(): Promise<string> {
  const [record] = await pairCandidacies();
  if (record === undefined) throw new Error("the pair has no candidacy");
  return record.id;
}

describe("notifications on a slot proposed from the room", () => {
  it("publishes interview_schedule_updated to the candidate with the CANDIDACY subject, dedupe-idempotent", async () => {
    await seedEngagement();
    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });

    const proposedRows = await t.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.dedupeKey, `${slot.id}:proposed`));
    expect(proposedRows.length).toBeGreaterThanOrEqual(1);
    const candidacyId = await pairCandidacyId();
    for (const row of proposedRows) {
      expect(row.kind).toBe("interview_schedule_updated");
      expect(row.recipientToken).toBe(candidate.subjectToken);
      expect(row.subjectKind).toBe("candidacy");
      expect(row.subjectRef).toBe(candidacyId);
    }

    await publishInterviewSlotNotification(t.db, context(), slot.id);
    expect(
      (
        await t.db
          .select()
          .from(notificationDeliveries)
          .where(eq(notificationDeliveries.dedupeKey, `${slot.id}:proposed`))
      ).length,
    ).toBe(proposedRows.length);

    // Confirm and cancel fire their own status-keyed events.
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    expect(
      (
        await t.db
          .select()
          .from(notificationDeliveries)
          .where(eq(notificationDeliveries.dedupeKey, `${slot.id}:confirmed`))
      ).length,
    ).toBeGreaterThanOrEqual(1);
    await cancelInterviewSlot(t.db, context(), { slotId: slot.id });
    expect(
      (
        await t.db
          .select()
          .from(notificationDeliveries)
          .where(eq(notificationDeliveries.dedupeKey, `${slot.id}:cancelled`))
      ).length,
    ).toBeGreaterThanOrEqual(1);
  });
});

describe("the candidate decision queue keys the room-proposed slots on the candidacy", () => {
  it("pages ONE slot decision keyed by candidacies.id with the pair's open slots, and the top/count agree", async () => {
    await seedEngagement();
    const slotA = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });
    const slotB = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(2),
    });
    const candidacyId = await pairCandidacyId();

    const page = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    const slotDecisions = page.entries.filter((entry) => entry.kind === "slot");
    expect(slotDecisions).toHaveLength(1);
    const decision = slotDecisions[0];
    if (decision?.kind !== "slot") throw new Error("expected a slot decision");
    expect(decision.ref).toBe(candidacyId);
    expect(decision.slots.map((slot) => slot.slotId)).toEqual([slotA.id, slotB.id]);
    expect(decision.subject.companyName).toBe("Mutual Ltd.");
    expect(decision.subject.jobTitle).toBe("Founding Engineer");

    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.slot.totalCount).toBe(1);
    expect(top.slot.entries[0]?.ref).toBe(candidacyId);

    expect(await countCandidaciesAwaitingSlotResponse(t.db, candidate.id)).toBe(1);

    // A second record on another job is a second decision unit.
    const otherJobId = await seedJob({ owners: [owner.id] });
    const { candidacy: other } = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId: otherJobId,
    });
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: other.id,
      startsAt: daysFromNow(2),
    });
    expect(await countCandidaciesAwaitingSlotResponse(t.db, candidate.id)).toBe(2);
    expect(
      (await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries.filter(
        (entry) => entry.kind === "slot",
      ),
    ).toHaveLength(2);

    // Responding to every slot of the first record consumes its decision and count.
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: slotA.id,
      response: "declined",
    });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: slotB.id,
      response: "declined",
    });
    const after = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(after.entries.filter((entry) => entry.kind === "slot")).toHaveLength(1);
    expect(await countCandidaciesAwaitingSlotResponse(t.db, candidate.id)).toBe(1);
  });
});

describe("getEmployerThread carries the slots of the pair's selection record (R3)", () => {
  it("returns lean slot rows and the folded pairMutual — never availability contents", async () => {
    const thread = await seedConversation();
    const before = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      thread.id,
    );
    expect(before?.pairMutual).toBe(false);
    expect(before?.interviewSlots).toEqual([]);

    await seedMutual();
    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
      endsAt: daysFromNow(1.1),
    });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: slot.id,
      response: "accepted",
    });

    const detail = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      thread.id,
    );
    expect(detail?.pairMutual).toBe(true);
    expect(detail?.interviewSlots).toHaveLength(1);
    const row = detail?.interviewSlots[0];
    expect(row?.id).toBe(slot.id);
    expect(row?.status).toBe("proposed");
    expect(row?.candidateResponse).toBe("accepted");
    // E18: the row shape is CLOSED — the id, status, times, the response, the
    // post-interview verdict pair (each with its instant — the agreed-terms
    // chat's stance home, D-069), the cancellation record and the candidate's
    // own note; the counterpart's `availability_slots` contents structurally
    // cannot appear.
    expect(Object.keys(row ?? {}).sort()).toEqual([
      "cancelledAt",
      "cancelledBy",
      "cancelledByName",
      "candidateAvailabilityNote",
      "candidateResponse",
      "candidateVerdict",
      "candidateVerdictAt",
      "confirmedAt",
      "employerVerdict",
      "employerVerdictAt",
      "endsAt",
      "id",
      "respondedAt",
      "startsAt",
      "status",
    ]);
    // The verdict pair is null until recorded — the wire carries the
    // slot's own facts, never a derived stance.
    expect(row?.employerVerdict).toBeNull();
    expect(row?.candidateVerdict).toBeNull();
  });
});

describe("getInterviewSlotParent", () => {
  it("resolves the candidacy parent of a room-proposed and a pipeline-proposed slot; cross-organization and garbage are one null", async () => {
    await seedEngagement();
    const conversationSlot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });
    const candidacyId = await pairCandidacyId();
    expect(
      await getInterviewSlotParent(t.db, staffRecordViewer(context()), conversationSlot.id),
    ).toEqual({
      candidacyId,
      jobId,
      agreementId: null,
      personId: candidate.id,
    });

    // A slot the pipeline proposed on the same record resolves identically.
    const pipelineSlot = await proposeInterviewSlot(t.db, context(), {
      candidacyId,
      startsAt: daysFromNow(2),
    });
    expect(
      await getInterviewSlotParent(t.db, staffRecordViewer(context()), pipelineSlot.id),
    ).toEqual({ candidacyId, jobId, agreementId: null, personId: candidate.id });

    // The candidate viewer resolves the slot with no organization ambient.
    expect(
      (await getInterviewSlotParent(t.db, CANDIDATE_VIEWER, conversationSlot.id))?.personId,
    ).toBe(candidate.id);
    // Another organization's staff, garbage, and a random id: one null.
    expect(
      await getInterviewSlotParent(
        t.db,
        staffRecordViewer({ organizationId: randomUUID() }),
        conversationSlot.id,
      ),
    ).toBeNull();
    expect(await getInterviewSlotParent(t.db, staffRecordViewer(context()), "garbage")).toBeNull();
    expect(
      await getInterviewSlotParent(t.db, staffRecordViewer(context()), randomUUID()),
    ).toBeNull();
  });
});

describe("getInterviewSlotCalendarFacts — a slot proposed from the room", () => {
  it("resolves the slot's counterpart facts on the candidacy lane with the record as room key", async () => {
    await seedConversation();
    await seedMutual();
    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
      endsAt: daysFromNow(1.1),
    });

    const candidacyId = await pairCandidacyId();
    const facts = await getInterviewSlotCalendarFacts(t.db, context(), slot.id);
    expect(facts).toMatchObject({
      jobId,
      jobTitle: "Founding Engineer",
      organizationName: "Mutual Ltd.",
      candidatePersonId: candidate.id,
      candidateName: "Taro Interview",
      candidacyId,
    });
    expect(facts?.slot.id).toBe(slot.id);

    // Person scope (the candidate web route): the record's own person
    // resolves the slot with no organization ambient; anyone else is one
    // indistinguishable null.
    const personScoped = await getInterviewSlotCalendarFacts(
      t.db,
      { personId: candidate.id },
      slot.id,
    );
    expect(personScoped?.slot.id).toBe(slot.id);
    expect(personScoped?.candidacyId).toBe(candidacyId);
    expect(await getInterviewSlotCalendarFacts(t.db, { personId: owner.id }, slot.id)).toBeNull();
  });

  it("dayOfContact resolves slot ?? posting ?? null on both scopes (ADR-0217)", async () => {
    const postingContact = { email: "hr@example.com" };
    const own = { phone: "090-0000-1111", note: "Interviewer direct line" };
    const contactJobId = await seedJob({ posting: { contact: postingContact } });
    await seedConversation(candidate, contactJobId);
    await seedMutual(candidate, contactJobId);
    const stated = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId: contactJobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
      contact: own,
    });
    const silent = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId: contactJobId },
      personId: candidate.id,
      startsAt: daysFromNow(2),
    });
    for (const scope of [context(), { personId: candidate.id }]) {
      expect((await getInterviewSlotCalendarFacts(t.db, scope, stated.id))?.dayOfContact).toEqual(
        own,
      );
      expect((await getInterviewSlotCalendarFacts(t.db, scope, silent.id))?.dayOfContact).toEqual(
        postingContact,
      );
    }
    // The default job states no contact: neither side → null.
    await seedEngagement();
    const none = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });
    expect(
      (await getInterviewSlotCalendarFacts(t.db, context(), none.id))?.dayOfContact,
    ).toBeNull();
  });
});

describe("person-cycle enqueueing on room proposals", () => {
  /** Pending `agent:person_cycle` rows for one person — task/payload/key straight off the queue. */
  async function pendingCycleRows(personId: string): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT tasks.identifier AS task, j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${PERSON_CYCLE_TASK} AND j.payload->>'personId' = ${personId}`,
    );
    return result.rows;
  }

  /** Drain the seed's own queue traffic so each assertion reads only its action's enqueues. */
  async function drainQueue(): Promise<void> {
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  }

  it("AC11: a successful conversation-lane proposal enqueues exactly one keyed ids-only cycle row", async () => {
    await seedEngagement();
    await drainQueue();
    await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(3),
    });
    expect(await pendingCycleRows(candidate.id)).toEqual([
      {
        task: PERSON_CYCLE_TASK,
        payload: { personId: candidate.id },
        key: personCycleJobKey(candidate.id),
      },
    ]);
  });

  it("AC12: a non-mutual refusal writes no slot row and no cycle row", async () => {
    await seedConversation();
    await drainQueue();
    await expectError(
      proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId },
        personId: candidate.id,
        startsAt: daysFromNow(3),
      }),
      InterestPairNotMutualError,
    );
    expect(await slotCount()).toBe(0);
    expect(await candidacyCount()).toBe(0);
    expect(await pendingCycleRows(candidate.id)).toHaveLength(0);
  });

  it("AC13: two consecutive counterpart events fold into ONE pending cycle row (job_key replace)", async () => {
    const thread = await seedConversation();
    await seedMutual();
    await drainQueue();
    await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(3),
    });
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: thread.id,
        senderPersonId: employer.id,
        body: "Please review the proposed interview times.",
      },
      "employer",
    );
    expect(await pendingCycleRows(candidate.id)).toEqual([
      {
        task: PERSON_CYCLE_TASK,
        payload: { personId: candidate.id },
        key: personCycleJobKey(candidate.id),
      },
    ]);
  });
});

describe("the proposal's queue rows come after the consent lock", () => {
  // Both writers need the consent lock before they touch the queue row. Reversing that order
  // can deadlock.
  async function advisoryWaiterCount(): Promise<number> {
    const result = await t.db.execute(
      sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
    );
    return Number(result.rows[0]?.n ?? 0);
  }
  async function waitForAdvisoryWaiters(expected: number): Promise<void> {
    const deadline = Date.now() + 5_000;
    while ((await advisoryWaiterCount()) < expected) {
      if (Date.now() > deadline) {
        throw new Error(`advisory waiters never reached ${expected}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  const pgCode = (reason: unknown): string => {
    const error = reason as { code?: string; cause?: { code?: string } } | undefined;
    return error?.code ?? error?.cause?.code ?? "unknown";
  };
  /**
   * A holder takes the candidate's consent-pair lock; each writer starts in
   * order and is confirmed queued on an advisory lock before the next
   * starts; the holder commits. A wait that times out still releases the
   * holder and settles every started writer, so a failing run reports its
   * own assertion rather than a held lock. Returns one verdict per writer.
   */
  async function raceBehindConsentLock(writers: Array<() => Promise<unknown>>): Promise<string[]> {
    let releaseHolder: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let lockTaken: () => void = () => {};
    const taken = new Promise<void>((resolve) => {
      lockTaken = resolve;
    });
    const holder = t.db.transaction(async (tx) => {
      await lockConsentPair(tx, candidate.subjectToken, organizationId);
      lockTaken();
      await held;
    });
    await taken;
    const started: Promise<unknown>[] = [];
    let results: PromiseSettledResult<unknown>[] = [];
    try {
      for (const [index, writer] of writers.entries()) {
        started.push(writer());
        await waitForAdvisoryWaiters(index + 1);
      }
    } finally {
      releaseHolder();
      results = await Promise.allSettled(started);
      await holder;
    }
    return results.map((r) =>
      r.status === "fulfilled" ? "fulfilled" : `rejected:${pgCode(r.reason)}`,
    );
  }
  async function pendingRowCount(task: string, key: string): Promise<number> {
    const result = await t.db.execute(
      sql`SELECT count(*)::int AS n
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${task} AND j.key = ${key}`,
    );
    return Number(result.rows[0]?.n ?? 0);
  }
  const propose = () =>
    proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(3),
    });

  it("commits concurrent grantConsent and initial slot proposal for the same pair and job (AC1)", async () => {
    // The seed's mutual writes the identity grant with trigger
    // `mutual_interest`; the grant's re-judge population reaches the job
    // through the seed's exposure stamp AND, once the record stands, its
    // active candidacy.
    await seedEngagement();
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    expect(
      await raceBehindConsentLock([
        () =>
          grantConsent(t.db, {
            personId: candidate.id,
            actorPersonId: candidate.id,
            granteeOrganizationId: organizationId,
            level: "full",
          }),
        propose,
      ]),
    ).toEqual(["fulfilled", "fulfilled"]);

    expect((await pairCandidacies()).map((c) => c.state)).toEqual(["applied"]);
    expect(await slotCount()).toBe(1);
    // Two consent rows: the seed's auto-open and the person's own grant; the
    // proposal's scheduling arm found the stream non-empty and wrote nothing.
    const consents = await t.db
      .select({ kind: consentRecords.kind, grantTrigger: consentRecords.grantTrigger })
      .from(consentRecords)
      .orderBy(consentRecords.occurredAt, consentRecords.id);
    expect(consents).toEqual([
      { kind: "granted", grantTrigger: "mutual_interest" },
      { kind: "granted", grantTrigger: null },
    ]);
    // Both writers enqueued the job's re-judge under one jobKey: one row.
    expect(await pendingRowCount(JOB_FIT_REJUDGE_TASK, jobFitRejudgeJobKey(jobId))).toBe(1);
    expect(await pendingRowCount(PERSON_CYCLE_TASK, personCycleJobKey(candidate.id))).toBe(1);
  });

  it("commits concurrent initial slot proposal and mutuality-completing offer for different jobs in one pair (AC2)", async () => {
    // The second job shares the consent lock. Let the employer's offer complete the pair behind
    // the proposal.
    await seedEngagement();
    const jobB = await seedJob({ owners: [owner.id] });
    await seedEngineExposure(t.db, context(), {
      personToken: candidate.subjectToken,
      jobId: jobB,
    });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: jobB,
    });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    expect(
      await raceBehindConsentLock([
        propose,
        () =>
          recordInterest(t.db, context(), {
            actorToken: employer.subjectToken,
            direction: "job_to_person",
            kind: "offered",
            personToken: candidate.subjectToken,
            jobId: jobB,
          }),
      ]),
    ).toEqual(["fulfilled", "fulfilled"]);

    expect((await pairCandidacies()).map((c) => c.state)).toEqual(["applied"]);
    expect(await slotCount()).toBe(1);
    expect((await t.db.select().from(matchOutcomes)).map((o) => o.kind)).toEqual([
      "mutual_interest",
      "mutual_interest",
    ]);
    // Both writers enqueued the person's cycle under one jobKey: one row;
    // each re-judged its own job.
    expect(await pendingRowCount(PERSON_CYCLE_TASK, personCycleJobKey(candidate.id))).toBe(1);
    expect(await pendingRowCount(JOB_FIT_REJUDGE_TASK, jobFitRejudgeJobKey(jobId))).toBe(1);
    expect(await pendingRowCount(JOB_FIT_REJUDGE_TASK, jobFitRejudgeJobKey(jobB))).toBe(1);
  });

  it("the initial slot proposal locks auto-disclosure and current job reassessments in ascending job ID order", async () => {
    // The scheduling milestone fires the identity arm only when the mutual
    // did not: a policy deferred to `on_scheduling` keeps the seed's mutual
    // silent, so the proposal's own transaction writes the grant and takes
    // the keys — the pair's universe (this job through the candidacy the
    // opening inserted and the seed's exposure, another job through an
    // exposure) together with the opening's own job, in the shared order.
    await setDisclosurePolicy(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      subject: "identity",
      policy: "on_scheduling",
    });
    await seedEngagement();
    const jobC = await seedJob({ owners: [owner.id] });
    await seedEngineExposure(t.db, context(), {
      personToken: candidate.subjectToken,
      jobId: jobC,
    });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    await propose();

    const consents = await t.db
      .select({ kind: consentRecords.kind, grantTrigger: consentRecords.grantTrigger })
      .from(consentRecords);
    expect(consents).toEqual([{ kind: "granted", grantTrigger: "scheduling" }]);
    // The queue's serial id is the take order.
    const enqueued = await t.db.execute(
      sql`SELECT j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}
          ORDER BY j.id`,
    );
    expect(enqueued.rows.map((row) => row.key)).toEqual(
      [jobId, jobC].sort(compareJobIdsForRejudge).map((id) => jobFitRejudgeJobKey(id)),
    );
  });
});

describe("contact asks at confirmation — a slot proposed from the room", () => {
  it("the same confirm choke files the interview-origin asks for the channels the ledger does not hold", async () => {
    await seedEngagement();
    // No email, no number: both channels are asked; the proposal's
    // scheduling reach had nothing eligible to open.
    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: candidate.id,
      startsAt: daysFromNow(1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const rows = await t.db.select().from(materialRequests);
    expect(rows.map((row) => [row.origin, row.kind, row.status, row.requestedByPersonId])).toEqual([
      ["interview", "email", "open", null],
      ["interview", "phone", "open", null],
    ]);
    expect(rows.every((row) => row.jobId === jobId && row.personId === candidate.id)).toBe(true);
    const received = (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.kind === "material_request_received" && row.channel === "in_app",
    );
    expect(received.map((row) => row.dedupeKey).sort()).toEqual(
      rows.map((row) => `material_request:${row.id}`).sort(),
    );
  });
});
