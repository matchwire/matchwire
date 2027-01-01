import {
  type CandidacyState,
  type CandidateProfile,
  JOB_FIT_REJUDGE_TASK,
  type NotificationKind,
  type OrgMemberRole,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { answerAgreement, recordAgreement } from "./agreements";
import {
  CandidacyRefusedError,
  DeclineInputError,
  endSelection,
  ensureCandidacyCore,
  InvalidCandidacyTransitionError,
  jobSeatListEntry,
  listAgreedTermsSelections,
  listCandidaciesForPerson,
  seatOf,
  transitionCandidacy,
} from "./candidacies";
import {
  getCandidateContinueDecisionForPerson,
  listCandidateDecisionsPage,
  listDecidedRecordsPage,
} from "./candidate-decisions";
import { deleteCandidateAccount } from "./candidate-account";
import { withdrawConsent } from "./consent";
import { erasePerson } from "./delete-person";
import { getEmployerThread, staffInboxViewer } from "./employer-inbox";
import { listEndedEngagements, listEngagements } from "./engagements";
import {
  getEvaluationRequest,
  interviewEvaluationsForSlot,
  listItemEvaluationsForPerson,
  openEvaluationRequestsFor,
  saveEvaluationRequestItemAnswers,
} from "./evaluation-requests";
import { publishInterviewCompletionNotifications } from "./interview-completion-notifications";
import { publishInterviewReminders } from "./interview-reminders";
import {
  confirmInterviewSlot,
  ConversationEngagementNotFoundError,
  getInterviewSlotCalendarFacts,
  getInterviewSlotParent,
  InterestPairNotMutualError,
  InterviewSlotNotFoundError,
  listConfirmedInterviewSlotsForInterviewers,
  proposeConversationInterviewSlot,
  recordCandidateInterviewVerdict,
  recordInterviewVerdict,
  respondToInterviewSlot,
} from "./interview-slots";
import { answerProposal, proposeJobs } from "./interests";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { agreementSeatRecipientSql, agreementSeatVisibleSql } from "./job-visibility";
import {
  listMatchDeclinesForPerson,
  registerMatchDeclineCore,
  releaseMatchDecline,
} from "./match-declines";
import { countMatchExclusions, matchEligibilitySql } from "./match-eligibility";
import { fulfillIdentityRequestByGrant } from "./material-requests";
import { findOpenThreadForPair } from "./messaging";
import { CANDIDATE_VIEWER, staffRecordViewer } from "./person-record-visibility";
import { getCandidacyForEmployer, jobSeatEmployerDetail } from "./pipeline";
import {
  agreements,
  candidacies,
  candidacyDecisionRecords,
  candidacyTransitions,
  candidateAuthUsers,
  employments,
  evaluationRequestItems,
  evaluationRequests,
  impressions,
  interviewConfirmations,
  interviewSlots,
  jobs,
  matchDeclines,
  matchOutcomes,
  materialRequests,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  requisitions,
  staffAuthUsers,
  threads,
} from "./schema";
import { readAgreementSeatAs, seatStaffAddressees } from "./seat-staff";
import {
  createTestDb,
  first,
  reachMutualForTest,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  seedConversationInterviewSlotForTest,
} from "./testing/harness";
import { behindUncommitted, latch, observe, until } from "./testing/lock-race";
import { waitForLockWaiters } from "./testing/lock-waiters";
import { recordPairMilestones, restoreCommunityEdition } from "./testing/pair-milestones";
import { withTransaction } from "./transaction";

/**
 * The EE module's capacity-edge task, spelled here because the core queue
 * registry does not carry it: the community edition enqueues nothing under
 * this name, and these suites pin that zero straight off the queue.
 */
const CAPACITY_EDGE_TASK = "notifications:capacity_edge";

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
  mobility: "open_to_move",
  openToWork: true,
};
const HOUR = 60 * 60 * 1000;
const hoursFromNow = (hours: number) => new Date(Date.now() + hours * HOUR);

let t: TestDb;
let organizationId: string;
/** The candidate the terms were agreed with. */
let candidate: Person;
/** The staff member who recorded the agreement — the chat's employer side. */
let recorder: Person;
/** The job's owner (never the recorder). */
let owner: Person;
let interviewer: Person;
let jobId: string;
let threadId: string;
let agreementId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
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
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

async function seedJob(title: string, staff: { owners: string[]; interviewers: string[] }) {
  const id = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
          contact: { email: "posting@example.com" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await saveJobPeople(t.db, context(), { jobId: id, actorPersonId: null, people: staff });
  return id;
}

/** The pair's chat (the mutual on the job opened it), then the agreed terms recorded and answered `proceed`. */
async function seedAgreedChat(person: Person = candidate): Promise<{
  threadId: string;
  agreementId: string;
}> {
  await reachMutualForTest(t.db, {
    personId: person.id,
    jobId,
    employerToken: recorder.subjectToken,
  });
  const room = await findOpenThreadForPair(t.db, { organizationId, personId: person.id });
  if (room === undefined) throw new Error("the mutual did not open the pair's chat");
  const recorded = await recordAgreement(t.db, context(), {
    actorPersonId: recorder.id,
    threadId: room.id,
  });
  await answerAgreement(t.db, {
    personToken: person.subjectToken,
    agreementId: recorded.agreementId,
    answer: "proceed",
  });
  return { threadId: room.id, agreementId: recorded.agreementId };
}

beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Agreement Ltd." }).returning(),
  ).id;
  candidate = await seedPerson("Hana Candidate");
  // The recorder is not the job's staff: as an admin they hold the company's
  // voice in the chat while the seat's owner set stays the recorder alone.
  recorder = await seedMember("Taro Record", "admin");
  owner = await seedMember("Ichiro Job");
  interviewer = await seedMember("Jiro Interview");
  jobId = await seedJob("Founding Engineer", {
    owners: [owner.id],
    interviewers: [interviewer.id],
  });
  ({ threadId, agreementId } = await seedAgreedChat());
});

async function proposeOnAgreement(startsAt = hoursFromNow(48), onAgreementId = agreementId) {
  return await seedConversationInterviewSlotForTest(t.db, context(), {
    topic: { kind: "agreement", agreementId: onAgreementId },
    personId: candidate.id,
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
  });
}

async function seatRows() {
  return await t.db
    .select({
      id: requisitions.id,
      jobId: requisitions.jobId,
      agreementId: requisitions.agreementId,
    })
    .from(requisitions)
    .where(eq(requisitions.organizationId, organizationId));
}

async function pendingTaskCount(identifier: string): Promise<number> {
  const result = await t.db.execute(
    sql`SELECT count(*)::int AS n FROM graphile_worker._private_jobs j
        JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
        WHERE tasks.identifier = ${identifier}`,
  );
  return (result.rows[0] as { n: number }).n;
}

async function deliveriesByKind(kind: NotificationKind) {
  return await t.db
    .select({
      recipientToken: notificationDeliveries.recipientToken,
      addressedTo: notificationDeliveries.addressedTo,
    })
    .from(notificationDeliveries)
    .where(
      and(eq(notificationDeliveries.kind, kind), eq(notificationDeliveries.channel, "in_app")),
    );
}

/** Which of the seat constraints a failed write tripped, read off the driver's cause chain (the `pg-errors.ts` walk). */
async function violatedConstraint(promise: Promise<unknown>): Promise<string | undefined> {
  const names = [
    "requisitions_seat_check",
    "requisitions_organization_id_agreement_id_unique",
    "interview_confirmations_seat_check",
  ];
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  for (let cursor = error; cursor instanceof Error; cursor = cursor.cause as Error) {
    const pg = cursor as Error & { constraint?: string };
    const hit = names.find((name) => pg.constraint === name || cursor.message.includes(name));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

async function expectRefused(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CandidacyRefusedError);
  expect((error as CandidacyRefusedError).reason).toBe(reason);
}

describe("the seat names exactly one thing (AC3)", () => {
  it("requisitions and interview_confirmations refuse a row that names neither or both; the agreement seat is unique per organization", async () => {
    expect(await violatedConstraint(t.db.insert(requisitions).values({ organizationId }))).toBe(
      "requisitions_seat_check",
    );
    expect(
      await violatedConstraint(
        t.db.insert(requisitions).values({ organizationId, jobId, agreementId }),
      ),
    ).toBe("requisitions_seat_check");
    await t.db.insert(requisitions).values({ organizationId, agreementId });
    expect(
      await violatedConstraint(t.db.insert(requisitions).values({ organizationId, agreementId })),
    ).toBe("requisitions_organization_id_agreement_id_unique");
    expect(
      await violatedConstraint(
        t.db.insert(interviewConfirmations).values({
          organizationId,
          provenance: "provided",
          occurredAt: new Date(),
          candidacyRef: candidate.id,
        }),
      ),
    ).toBe("interview_confirmations_seat_check");
    expect(
      await violatedConstraint(
        t.db.insert(interviewConfirmations).values({
          organizationId,
          provenance: "provided",
          occurredAt: new Date(),
          jobId,
          agreementId,
          candidacyRef: candidate.id,
        }),
      ),
    ).toBe("interview_confirmations_seat_check");
  });
});

describe("ensureCandidacyCore on the agreement seat (R2, AC5)", () => {
  it("opens the seat {job_id: null, agreement_id} and an applied record, reuses it, enqueues no fit re-judge", async () => {
    const rejudgesBefore = await pendingTaskCount(JOB_FIT_REJUDGE_TASK);
    const opened = await withTransaction(t.db, (tx) =>
      ensureCandidacyCore(tx, context(), {
        personId: candidate.id,
        seat: { kind: "agreement", agreementId },
        occurredAt: new Date(),
      }),
    );
    expect(opened.opened).toBe(true);
    expect(opened.requisition.jobId).toBeNull();
    expect(opened.requisition.agreementId).toBe(agreementId);
    expect(seatOf(opened.requisition)).toEqual({ kind: "agreement", agreementId });
    expect(opened.candidacy.state).toBe("applied");
    expect(await pendingTaskCount(JOB_FIT_REJUDGE_TASK)).toBe(rejudgesBefore);
    const again = await withTransaction(t.db, (tx) =>
      ensureCandidacyCore(tx, context(), {
        personId: candidate.id,
        seat: { kind: "agreement", agreementId },
        occurredAt: new Date(),
      }),
    );
    expect(again.opened).toBe(false);
    expect(again.candidacy.id).toBe(opened.candidacy.id);
    expect(await seatRows()).toHaveLength(1);
  });

  it("refuses agreement_not_available — unanswered, declined, another person's, another organization's, garbage — with zero writes", async () => {
    const other = await seedPerson("Saburo Other");
    // A second pair with a record still awaiting its answer, and one declined.
    await reachMutualForTest(t.db, {
      personId: other.id,
      jobId,
      employerToken: recorder.subjectToken,
    });
    const otherRoom = await findOpenThreadForPair(t.db, { organizationId, personId: other.id });
    if (otherRoom === undefined) throw new Error("no chat for the other pair");
    const pending = await recordAgreement(t.db, context(), {
      actorPersonId: recorder.id,
      threadId: otherRoom.id,
    });
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Different Co." }).returning(),
    ).id;
    const attempts: Array<[string, string, string]> = [
      ["unanswered", pending.agreementId, other.id],
      ["another person's", agreementId, other.id],
      ["another organization's", agreementId, candidate.id],
      ["garbage", "not-a-uuid", candidate.id],
    ];
    for (const [label, id, personId] of attempts) {
      const organization =
        label === "another organization's" ? otherOrganizationId : organizationId;
      await expectRefused(
        withTransaction(t.db, (tx) =>
          ensureCandidacyCore(
            tx,
            { organizationId: organization },
            {
              personId,
              seat: { kind: "agreement", agreementId: id },
              occurredAt: new Date(),
            },
          ),
        ),
        "agreement_not_available",
      );
    }
    await answerAgreement(t.db, {
      personToken: other.subjectToken,
      agreementId: pending.agreementId,
      answer: "decline",
    });
    await expectRefused(
      withTransaction(t.db, (tx) =>
        ensureCandidacyCore(tx, context(), {
          personId: other.id,
          seat: { kind: "agreement", agreementId: pending.agreementId },
          occurredAt: new Date(),
        }),
      ),
      "agreement_not_available",
    );
    expect(await seatRows()).toHaveLength(0);
    expect(await t.db.select().from(candidacies)).toHaveLength(0);
  });
});

describe("proposeConversationInterviewSlot on the agreed-terms topic (R3, AC1)", () => {
  it("opens the record on the agreement seat from the chat's topic, no interest fold read; a second proposal lands on the same record", async () => {
    const rejudgesBefore = await pendingTaskCount(JOB_FIT_REJUDGE_TASK);
    const slot = await proposeOnAgreement();
    const [seat] = await seatRows();
    expect(seat).toMatchObject({ jobId: null, agreementId });
    const [record] = await t.db.select().from(candidacies);
    expect(record).toMatchObject({
      requisitionId: seat?.id,
      personId: candidate.id,
      state: "applied",
    });
    expect(slot.candidacyId).toBe(record?.id);
    expect(slot.status).toBe("proposed");
    expect(await pendingTaskCount(JOB_FIT_REJUDGE_TASK)).toBe(rejudgesBefore);
    const second = await proposeOnAgreement(hoursFromNow(72));
    expect(second.candidacyId).toBe(record?.id);
    expect(await t.db.select().from(candidacies)).toHaveLength(1);
    // The parent read hands the MCP seam the seat, not a job.
    const parent = await getInterviewSlotParent(t.db, staffRecordViewer(context()), slot.id);
    expect(parent).toEqual({
      candidacyId: record?.id,
      jobId: null,
      agreementId,
      personId: candidate.id,
    });
  });

  it("refuses a topic the chat never had — an unanswered record, a declined one, a stranger's, garbage — as one engagement miss with zero writes", async () => {
    const other = await seedPerson("Saburo Other");
    await reachMutualForTest(t.db, {
      personId: other.id,
      jobId,
      employerToken: recorder.subjectToken,
    });
    const otherRoom = await findOpenThreadForPair(t.db, { organizationId, personId: other.id });
    if (otherRoom === undefined) throw new Error("no chat for the other pair");
    const pending = await recordAgreement(t.db, context(), {
      actorPersonId: recorder.id,
      threadId: otherRoom.id,
    });
    for (const [personId, id] of [
      [other.id, pending.agreementId],
      [other.id, agreementId],
      [candidate.id, "not-a-uuid"],
    ] as const) {
      await expect(
        proposeConversationInterviewSlot(t.db, context(), {
          topic: { kind: "agreement", agreementId: id },
          personId,
          startsAt: hoursFromNow(48),
        }),
      ).rejects.toBeInstanceOf(ConversationEngagementNotFoundError);
    }
    expect(await seatRows()).toHaveLength(0);
    expect(await t.db.select().from(interviewSlots)).toHaveLength(0);
  });

  it("a record the candidate withdrew on the agreement seat never reopens on that seat (the answer was given once)", async () => {
    const slot = await proposeOnAgreement();
    // The state is set directly: this test needs the withdrawn record, not the withdrawal itself.
    await t.db
      .update(candidacies)
      .set({ state: "withdrawn", stateChangedAt: new Date() })
      .where(eq(candidacies.id, slot.candidacyId));
    const error = await proposeOnAgreement(hoursFromNow(72)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InterestPairNotMutualError);
    expect((error as InterestPairNotMutualError).reason).toBe("candidate_withdrawn");
    expect(await t.db.select().from(candidacies)).toHaveLength(1);
  });

  it("the scheduling reach opens the person's milestone materials without a job to declare from — no declared-materials ask is filed", async () => {
    await proposeOnAgreement();
    expect(await t.db.select().from(materialRequests)).toHaveLength(0);
  });
});

describe("answer and confirm on the agreement seat (R5, AC1, AC3)", () => {
  afterEach(async () => {
    await restoreCommunityEdition();
  });

  it("the candidate answers, the employer confirms; the ledger row carries {job_id: null, agreement_id}; no contact ask, no announcement, no capacity edge; the organization's month counts it and the recent list is the pair's opening", async () => {
    const slot = await proposeOnAgreement();
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: slot.id,
      response: "accepted",
    });
    // The pair's mutual opening was announced at seed time; the
    // confirm on the agreement seat names no job and must announce nothing.
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const hook = await recordPairMilestones();
    const confirmed = await confirmInterviewSlot(t.db, context(), {
      slotId: slot.id,
      actorPersonId: recorder.id,
    });
    expect(hook.calls).toEqual([]);
    expect(confirmed.status).toBe("confirmed");
    const ledger = await t.db.select().from(interviewConfirmations);
    expect(ledger).toHaveLength(1);
    expect(first(ledger)).toMatchObject({
      organizationId,
      jobId: null,
      agreementId,
      candidacyRef: slot.candidacyId,
    });
    expect(await t.db.select().from(materialRequests)).toHaveLength(0);
    expect(await pendingTaskCount(CAPACITY_EDGE_TASK)).toBe(0);
    // The pair's consumption is its ONE mutual opening — the job the chat
    // opened on — never the confirmation: one distinct candidate among the
    // organization's mutual outcomes, and its first opening sits on the job.
    const openings = await t.db
      .select({ personToken: matchOutcomes.personToken, jobId: matchOutcomes.jobId })
      .from(matchOutcomes)
      .where(
        and(
          eq(matchOutcomes.organizationId, organizationId),
          eq(matchOutcomes.kind, "mutual_interest"),
        ),
      )
      .orderBy(matchOutcomes.occurredAt, matchOutcomes.id);
    expect(new Set(openings.map((row) => row.personToken)).size).toBe(1);
    expect(openings[0]?.jobId).toBe(jobId);
  });

  it("interview_slot_responded reaches the recorder — the agreement seat's owner set — and not the job's owner", async () => {
    const slot = await proposeOnAgreement();
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: slot.id,
      response: "accepted",
    });
    const responded = await deliveriesByKind("interview_slot_responded");
    expect(responded.map((row) => row.recipientToken)).toEqual([recorder.subjectToken]);
    expect(responded.map((row) => row.addressedTo)).toEqual(["staff"]);
  });
});

describe("the readers say the seat (R5, R6, AC2)", () => {
  it("getEmployerThread lists the agreement seat's slots on the agreed-terms topic; pairMutual stays the job fold", async () => {
    const slot = await proposeOnAgreement();
    const detail = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(recorder.id),
      threadId,
    );
    expect(detail?.topic).toMatchObject({ kind: "agreement", agreementId });
    expect(detail?.interviewSlots.map((row) => row.id)).toEqual([slot.id]);
    expect(detail?.pairMutual).toBe(false);
  });

  it("the candidate's slot decision carries the agreement and the seat's organization; the decided record names the company and no job", async () => {
    const slot = await proposeOnAgreement();
    const page = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    const decision = page.entries.find((entry) => entry.kind === "slot");
    expect(decision).toMatchObject({
      kind: "slot",
      ref: slot.candidacyId,
      agreementId,
      subject: { companyName: "Agreement Ltd.", jobTitle: null },
    });
    await respondToInterviewSlot(t.db, {
      personId: candidate.id,
      slotId: slot.id,
      response: "declined",
    });
    const decided = await listDecidedRecordsPage(t.db, { personId: candidate.id });
    const record = decided.entries.find((entry) => entry.recordType === "slot");
    expect(record).toMatchObject({
      recordType: "slot",
      ref: slot.id,
      subject: { companyName: "Agreement Ltd.", jobTitle: null },
    });
    const applied = decided.entries.find((entry) => entry.recordType === "apply");
    expect(applied).toMatchObject({
      recordType: "apply",
      ref: slot.candidacyId,
      subject: { companyName: "Agreement Ltd.", jobTitle: null },
    });
  });

  it("the calendar facts name no job: title null, the agreement and its chat, the organization, and the slot's own contact only (no posting fallback)", async () => {
    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "agreement", agreementId },
      personId: candidate.id,
      startsAt: hoursFromNow(48),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    for (const scope of [context(), { personId: candidate.id }]) {
      const facts = await getInterviewSlotCalendarFacts(t.db, scope, slot.id);
      expect(facts).toMatchObject({
        jobId: null,
        jobTitle: null,
        agreementId,
        threadId,
        organizationName: "Agreement Ltd.",
        candidacyId: slot.candidacyId,
        dayOfContact: null,
      });
    }
  });

  it("seatStaffAddressees: the job seat is the job's assignments; the agreement seat's owner is the recorder, its interviewer the last job topic's interviewer", async () => {
    const jobSeat = { kind: "job" as const, jobId };
    const agreementSeat = { kind: "agreement" as const, agreementId };
    const personIdsOf = async (
      seat: typeof jobSeat | typeof agreementSeat,
      role: "owner" | "interviewer",
    ) => (await seatStaffAddressees(t.db, organizationId, seat, role)).map((a) => a.personId);
    expect(await personIdsOf(jobSeat, "owner")).toEqual([owner.id]);
    expect(await personIdsOf(jobSeat, "interviewer")).toEqual([interviewer.id]);
    expect(await personIdsOf(agreementSeat, "owner")).toEqual([recorder.id]);
    expect(await personIdsOf(agreementSeat, "interviewer")).toEqual([interviewer.id]);
    // The recorder gone (SET NULL) and no assignee: the last job's owners.
    await t.db
      .update(agreements)
      .set({ recordedByPersonId: null })
      .where(eq(agreements.id, agreementId));
    expect(await personIdsOf(agreementSeat, "owner")).toEqual([owner.id]);
    // An unknown agreement addresses nobody.
    expect(
      await personIdsOf(
        { kind: "agreement", agreementId: "00000000-0000-4000-8000-000000000000" },
        "owner",
      ),
    ).toEqual([]);
  });

  it("after the chat turns to another job, the agreement seat's staff stays the staff of the job the terms were agreed on, in every form of the seat's rule", async () => {
    const laterOwner = await seedMember("Saburo Successor");
    const laterInterviewer = await seedMember("Shiro Successor");
    const laterJobId = await seedJob("Platform Lead", {
      owners: [laterOwner.id],
      interviewers: [laterInterviewer.id],
    });
    await reachMutualForTest(t.db, { personId: candidate.id, jobId: laterJobId });
    const agreementSeat = { kind: "agreement" as const, agreementId };
    const personIdsOf = async (role: "owner" | "interviewer") =>
      (await seatStaffAddressees(t.db, organizationId, agreementSeat, role)).map((a) => a.personId);
    expect(await personIdsOf("interviewer")).toEqual([interviewer.id]);
    // The job the terms were agreed on is kept to its assignees: the chat no
    // longer opens the seat to the later job's staff, so only the seat's
    // staff decides whether it exists for them.
    await setJobAssigneeOnly(t.db, context(), {
      jobId,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
    await t.db
      .update(agreements)
      .set({ recordedByPersonId: null })
      .where(eq(agreements.id, agreementId));
    expect(await personIdsOf("owner")).toEqual([owner.id]);
    const seatExistsFor = async (person: Person) => {
      const keyed = (
        await readAgreementSeatAs(t.db, organizationId, agreementId, { personId: person.id })
      ).visible;
      const forms = await t.db.execute<{ listed: boolean; addressed: boolean }>(
        sql`SELECT
          ${agreementSeatVisibleSql({ personId: person.id }, organizationId, sql`${agreementId}::uuid`)} AS listed,
          ${agreementSeatRecipientSql({
            organizationId,
            agreementId: sql`${agreementId}::uuid`,
            recipientPersonId: sql`${person.id}::uuid`,
            recipientToken: sql`${person.subjectToken}`,
          })} AS addressed`,
      );
      return { keyed, ...forms.rows[0] };
    };
    for (const person of [owner, interviewer]) {
      expect(await seatExistsFor(person)).toEqual({ keyed: true, listed: true, addressed: true });
    }
    for (const person of [laterOwner, laterInterviewer]) {
      expect(await seatExistsFor(person)).toEqual({
        keyed: false,
        listed: false,
        addressed: false,
      });
    }
  });

  it("the interviewer calendar lists the agreement seat's confirmed slot for the recorder and the interviewer with jobTitle null; the job's owner is not seated", async () => {
    const slot = await proposeOnAgreement();
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const entries = await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
      personIds: [owner.id, recorder.id, interviewer.id],
      from: hoursFromNow(-1),
      to: hoursFromNow(100),
      viewer: { personId: owner.id },
    });
    expect(entries.map((entry) => [entry.personId, entry.id, entry.jobTitle])).toEqual(
      [
        [recorder.id, slot.id, null],
        [interviewer.id, slot.id, null],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    expect(first(entries).candidateName).toBe("Hana Candidate");
  });

  it("interview_reminder reaches the candidate, the recorder and the last job's interviewer", async () => {
    const slot = await proposeOnAgreement(hoursFromNow(25));
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    await publishInterviewReminders(t.db, { now: () => hoursFromNow(1.5) });
    const reminded = await deliveriesByKind("interview_reminder");
    expect(reminded.map((row) => row.recipientToken).sort()).toEqual(
      [candidate.subjectToken, recorder.subjectToken, interviewer.subjectToken].sort(),
    );
  });
});

describe("ending a selection while the candidate deletes their account", () => {
  async function expectNoSelection() {
    expect({
      records: await t.db
        .select({ id: candidacies.id })
        .from(candidacies)
        .where(eq(candidacies.personId, candidate.id)),
      reasons: await t.db
        .select({ id: matchDeclines.id })
        .from(matchDeclines)
        .where(eq(matchDeclines.personId, candidate.id)),
    }).toEqual({ records: [], reasons: [] });
  }

  // Park erasure after it takes the person but before it reaches the candidacy.
  // Wait for the writer on a third connection before letting the sweep proceed.
  async function endDuringErasure(
    end: () => Promise<unknown>,
    scope: "person" | "candidate" = "person",
  ) {
    const jobs: Promise<unknown>[] = [];
    const hold = latch();
    let locked = false;
    const edges = {
      deleteStoredObjects: async () => {
        locked = true;
        await hold.wait();
      },
    };
    const erasing = observe<unknown>(
      jobs,
      scope === "person"
        ? erasePerson(t.other, candidate.id, edges)
        : deleteCandidateAccount(t.other, candidate.id, edges),
    );
    try {
      await until(async () => locked);
      const ending = observe(jobs, end());
      await waitForLockWaiters(t.db, 1);
      hold.release();
      const [erased, ended] = await Promise.all([erasing, ending]);
      // Either transaction can lose a deadlock. Drizzle may wrap the Postgres error.
      const code = (error: unknown) => {
        const pg = error as { code?: string; cause?: { code?: string } } | undefined;
        return pg?.code ?? pg?.cause?.code;
      };
      expect({
        erasure: code(erased.error) ?? erased.error,
        end: code(ended.error),
      }).toEqual({
        erasure: undefined,
        end: undefined,
      });
      if (scope === "candidate") {
        expect(erased.value).toEqual({ outcome: "closed" });
        expect(
          await t.db
            .select({ id: candidateAuthUsers.id })
            .from(candidateAuthUsers)
            .where(eq(candidateAuthUsers.personId, candidate.id)),
        ).toEqual([]);
      }
      expect(
        await t.db.select({ id: persons.id }).from(persons).where(eq(persons.id, candidate.id)),
      ).toEqual(scope === "person" ? [] : [{ id: candidate.id }]);
      await expectNoSelection();
      return ended.error;
    } finally {
      hold.release();
      await Promise.allSettled(jobs);
    }
  }

  const reason = () => ({
    actorToken: recorder.subjectToken,
    decline: { kind: "company_unfit" as const, note: "The budget was withdrawn" },
  });

  it("refuses a transition on the erased candidacy", async () => {
    const { candidacyId } = await proposeOnAgreement();
    const error = await endDuringErasure(() =>
      transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId,
        to: "declined",
        ...reason(),
      }),
    );
    expect(error).toBeInstanceOf(CandidacyRefusedError);
    expect(error).toMatchObject({ reason: "candidacy_not_found" });
  });

  // Either a staff login or an organization membership keeps the person
  // when the candidate account closes. Seed just one at a time.
  async function seedBothAccounts(access: "membership" | "login") {
    const org = first(
      await t.db.insert(organizations).values({ name: "Other Company" }).returning(),
    );
    const login = { personId: candidate.id, name: "Candidate", email: "candidate@example.com" };
    await t.db.insert(candidateAuthUsers).values(login);
    if (access === "membership") {
      await t.db
        .insert(orgMemberships)
        .values({ organizationId: org.id, personId: candidate.id, role: "member" });
    } else {
      await t.db.insert(staffAuthUsers).values({ ...login, organizationId: org.id });
    }
    return org.id;
  }

  describe.each(["staff pass with a reason", "staff pass without a reason", "withdrawal"])(
    "%s on agreed terms",
    (action) => {
      const endTerms = () => {
        const seat = { kind: "agreement", agreementId } as const;
        if (action === "withdrawal") {
          return endSelection(
            t.db,
            { side: "candidate", personId: candidate.id },
            { seat, actorToken: candidate.subjectToken },
          );
        }
        return endSelection(
          t.db,
          { side: "staff", organizationId },
          {
            seat,
            ...(action === "staff pass with a reason"
              ? reason()
              : { actorToken: recorder.subjectToken }),
          },
        );
      };

      it.each([
        { record: "first", scope: "person" },
        { record: "running", scope: "person" },
        { record: "first", scope: "candidate" },
      ] as const)(
        "refuses the $record record when deletion wins (scope: $scope)",
        async ({ record, scope }) => {
          const orgId = scope === "candidate" ? await seedBothAccounts("membership") : undefined;
          if (record === "running") await proposeOnAgreement();
          const error = await endDuringErasure(endTerms, scope);
          expect(error).toBeInstanceOf(CandidacyRefusedError);
          expect(error).toMatchObject({ reason: "agreement_not_available" });
          if (orgId !== undefined) {
            expect(
              await t.db
                .select({ organizationId: orgMemberships.organizationId })
                .from(orgMemberships)
                .where(eq(orgMemberships.personId, candidate.id)),
            ).toEqual([{ organizationId: orgId }]);
          }
        },
      );
    },
  );

  describe.each(["with a reason", "without a reason"])("a staff pass on a job %s", (mode) => {
    const withReason = mode === "with a reason";
    const declineJob = () =>
      endSelection(
        t.db,
        { side: "staff", organizationId },
        {
          seat: { kind: "job", jobId, personId: candidate.id },
          ...(withReason ? reason() : { actorToken: recorder.subjectToken }),
        },
      );

    it.each([
      { record: "first", access: "none" },
      { record: "running", access: "none" },
      { record: "first", access: "membership" },
      { record: "running", access: "membership" },
      { record: "first", access: "login" },
    ] as const)(
      "refuses the $record job record when deletion wins (staff access: $access)",
      async ({ record, access }) => {
        const orgId = access === "none" ? undefined : await seedBothAccounts(access);
        if (record === "running") {
          await withTransaction(t.db, (tx) =>
            ensureCandidacyCore(tx, context(), {
              personId: candidate.id,
              seat: { kind: "job", jobId },
              occurredAt: new Date(),
            }),
          );
        }
        const error = await endDuringErasure(
          declineJob,
          access === "none" ? "person" : "candidate",
        );
        expect(error).toBeInstanceOf(CandidacyRefusedError);
        expect(error).toMatchObject({ reason: "job_not_available" });
        if (access !== "none") {
          // A fresh request can still find the original mutual interest.
          await expectRefused(declineJob(), "job_not_available");
          await expectNoSelection();
          const staff = access === "membership" ? orgMemberships : staffAuthUsers;
          expect(
            await t.db
              .select({ organizationId: staff.organizationId })
              .from(staff)
              .where(eq(staff.personId, candidate.id)),
          ).toEqual([{ organizationId: orgId }]);
        }
      },
    );

    it.each(["membership", "login"] as const)(
      "allows a pass when the candidate also has a staff %s",
      async (access) => {
        await seedBothAccounts(access);
        const result = await declineJob();
        expect(result.candidacy.state).toBe("declined");
        expect(await t.db.select().from(matchDeclines)).toMatchObject(
          withReason ? [{ jobId, personId: candidate.id, decidedBy: recorder.id }] : [],
        );
      },
    );
  });

  it("refuses a verdict on the erased interview", async () => {
    const slot = await proposeOnAgreement(hoursFromNow(-3));
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const error = await endDuringErasure(() =>
      recordInterviewVerdict(t.db, context(), {
        slotId: slot.id,
        verdict: "declined",
        ...reason(),
      }),
    );
    expect(error).toBeInstanceOf(InterviewSlotNotFoundError);
  });
});

describe("past the interview: both sides' verdicts are written and read on the seat (R3, R10, R11, AC2, AC5)", () => {
  async function doneInterview() {
    const slot = await proposeOnAgreement(hoursFromNow(-3));
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    return slot;
  }

  it("passing with a deciding factor saves the verdict and interview decision against agreement_id with null job_id and sends interview_result_recorded without changing state", async () => {
    const slot = await doneInterview();
    const written = await recordInterviewVerdict(t.db, context(), {
      slotId: slot.id,
      verdict: "passed",
      actorToken: recorder.subjectToken,
      decision: { decidingNote: "Proceed on the agreed terms" },
    });
    expect(written.employerVerdict).toBe("passed");
    expect(first(await t.db.select().from(candidacies)).state).toBe("applied");
    expect(await t.db.select().from(candidacyTransitions)).toHaveLength(0);
    expect(await t.db.select().from(candidacyDecisionRecords)).toMatchObject([
      {
        candidacyId: slot.candidacyId,
        jobId: null,
        agreementId,
        stage: "interview",
        aspectAnswers: [],
        decidingNote: "Proceed on the agreed terms",
        handoffNote: null,
      },
    ]);
    expect(
      (await deliveriesByKind("interview_result_recorded")).map((row) => row.recipientToken),
    ).toEqual([candidate.subjectToken]);
  });

  it("declining with a reason and deciding factor stores the verdict, transition, reason and decision together on the seat", async () => {
    const slot = await doneInterview();
    await recordInterviewVerdict(t.db, context(), {
      slotId: slot.id,
      verdict: "declined",
      actorToken: recorder.subjectToken,
      decline: { kind: "company_unfit", note: "Cannot proceed on the agreed terms" },
      decision: { decidingNote: "Verified at interview" },
    });
    expect(first(await t.db.select().from(candidacies)).state).toBe("declined");
    expect(await t.db.select().from(candidacyTransitions)).toMatchObject([
      { candidacyId: slot.candidacyId, jobId: null, agreementId, toState: "declined" },
    ]);
    expect(await t.db.select().from(matchDeclines)).toMatchObject([
      { jobId: null, agreementId, kind: "company_unfit", decidedBy: recorder.id },
    ]);
    expect(await t.db.select().from(candidacyDecisionRecords)).toMatchObject([
      { jobId: null, agreementId, stage: "interview" },
    ]);
    expect(await deliveriesByKind("interview_result_recorded")).toEqual([]);
  });

  it("withdraw composes the withdrawn transition on the seat: the verdict, the history row and the outcome carry {job_id: null, agreement_id}", async () => {
    const slot = await doneInterview();
    const written = await recordCandidateInterviewVerdict(t.db, {
      personId: candidate.id,
      slotId: slot.id,
      verdict: "withdraw",
    });
    expect(written.candidateVerdict).toBe("withdraw");
    expect(first(await t.db.select().from(candidacies)).state).toBe("withdrawn");
    expect(await t.db.select().from(candidacyTransitions)).toMatchObject([
      {
        candidacyId: slot.candidacyId,
        jobId: null,
        agreementId,
        fromState: "applied",
        toState: "withdrawn",
        actorToken: candidate.subjectToken,
      },
    ]);
    // The pair's mutual on the job wrote its own outcome at seed time; the
    // seat's rows are the ones past the interview.
    expect(
      (await t.db.select().from(matchOutcomes)).filter((row) => row.kind !== "mutual_interest"),
    ).toMatchObject([
      { jobId: null, agreementId, kind: "withdrawn", personToken: candidate.subjectToken },
    ]);
    expect(await listEndedEngagements(t.db, { personId: candidate.id })).toMatchObject([
      { jobId: null, agreementId, threadId, endState: "withdrawn", companyName: "Agreement Ltd." },
    ]);
  });

  it("the continue decision says the seat — jobId null, the agreement, its chat, the seat's organization — on the page and by id; continue writes the verdict, reaches the recorder, and consumes the decision (PROBE_B)", async () => {
    const slot = await doneInterview();
    const page = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(page.entries.find((entry) => entry.kind === "continue")).toMatchObject({
      kind: "continue",
      ref: slot.candidacyId,
      jobId: null,
      agreementId,
      threadId,
      slotId: slot.id,
      subject: { companyName: "Agreement Ltd.", jobTitle: null },
    });
    expect(
      await getCandidateContinueDecisionForPerson(t.db, {
        personId: candidate.id,
        candidacyId: slot.candidacyId,
      }),
    ).toMatchObject({ kind: "continue", jobId: null, agreementId, threadId, slotId: slot.id });

    const written = await recordCandidateInterviewVerdict(t.db, {
      personId: candidate.id,
      slotId: slot.id,
      verdict: "continue",
    });
    expect(written.candidateVerdict).toBe("continue");
    expect(written.candidateVerdictAt).not.toBeNull();
    // The intent is the slot's own column: no stage moves, no history row.
    const [record] = await t.db.select().from(candidacies);
    expect(record?.state).toBe("applied");
    expect(await t.db.select().from(candidacyTransitions)).toHaveLength(0);
    // The seat's owner set is the recorder — never the job's owner.
    expect(
      (await deliveriesByKind("interview_result_recorded")).map((row) => row.recipientToken),
    ).toEqual([recorder.subjectToken]);
    const after = await listCandidateDecisionsPage(t.db, { personId: candidate.id });
    expect(after.entries.filter((entry) => entry.kind === "continue")).toEqual([]);
    expect(
      await getCandidateContinueDecisionForPerson(t.db, {
        personId: candidate.id,
        candidacyId: slot.candidacyId,
      }),
    ).toBeNull();
  });
});

describe("the completion scan on the agreed-terms seat", () => {
  it("files the evaluation request to the last job's interviewer with {job_id: null, agreement_id}, one per attendee, and pings both sides; a rescan files nothing", async () => {
    const slot = await proposeOnAgreement(hoursFromNow(-3));
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const scan = await publishInterviewCompletionNotifications(t.db);
    expect(scan.scanned).toBe(1);
    expect(scan.filed).toBe(1);
    expect(await t.db.select().from(evaluationRequests)).toMatchObject([
      {
        jobId: null,
        agreementId,
        origin: "interview",
        interviewSlotId: slot.id,
        evaluatorPersonId: interviewer.id,
        requesterPersonId: null,
      },
    ]);
    const requested = (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.kind === "evaluation_requested" && row.channel === "in_app",
    );
    expect(requested).toMatchObject([
      {
        recipientToken: interviewer.subjectToken,
        subjectKind: "agreement",
        subjectRef: agreementId,
      },
    ]);
    // The seat's owner set (the recorder) and the candidate get the completion
    // ping; the recorder alone gets the advance ping.
    expect(
      (await deliveriesByKind("interview_completed")).map((row) => row.recipientToken).sort(),
    ).toEqual([candidate.subjectToken, recorder.subjectToken].sort());
    expect(
      (await deliveriesByKind("candidacy_advance_pending")).map((row) => row.recipientToken),
    ).toEqual([recorder.subjectToken]);
    expect(
      (await deliveriesByKind("candidacy_advance_pending")).map((row) => row.addressedTo),
    ).toEqual(["staff"]);
    const again = await publishInterviewCompletionNotifications(t.db);
    expect(again.filed).toBe(0);
    expect(await t.db.select().from(evaluationRequests)).toHaveLength(1);
    // The filed request opens for its evaluator as the seat — no job, the
    // agreement — instead of failing the job-keyed contract, and the
    // interviewer records the grade on it: the agreed terms declare no
    // aspects, so the lane is empty and the item completes on the grade.
    const filed = first(await t.db.select().from(evaluationRequests));
    expect(
      await getEvaluationRequest(t.db, context(), {
        requestId: filed.id,
        viewerPersonId: interviewer.id,
      }),
    ).toMatchObject({
      id: filed.id,
      jobId: null,
      agreementId,
      origin: "interview",
      interviewSlotId: slot.id,
      status: "open",
      items: [{ personId: candidate.id, evaluated: false }],
    });
    const saved = await saveEvaluationRequestItemAnswers(t.db, context(), {
      requestId: filed.id,
      personId: candidate.id,
      actorPersonId: interviewer.id,
      grade: "A",
      aspectAnswers: [],
      note: "Seat evaluation",
    });
    expect(saved).toMatchObject({
      jobId: null,
      agreementId,
      status: "completed",
      items: [
        {
          personId: candidate.id,
          evaluated: true,
          evaluation: { grade: "A", aspectAnswers: [], note: "Seat evaluation" },
        },
      ],
    });
  });

  it("the saved grade rolls up on the seat: the room's rollup and the slot board carry it for the staff of a chat everyone reads, the evaluator seat reads nothing", async () => {
    const slot = await proposeOnAgreement(hoursFromNow(-3));
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    await publishInterviewCompletionNotifications(t.db);
    const filed = first(await t.db.select().from(evaluationRequests));
    // Unevaluated: nothing rolls up yet — the item's own completion fact gates it.
    expect(
      await listItemEvaluationsForPerson(t.db, context(), {
        personId: candidate.id,
        viewerPersonId: recorder.id,
      }),
    ).toEqual([]);
    // While it is unevaluated it is the candidate's open request, for a
    // plain member on no job as for the recorder: the terms were agreed in
    // the chat of a job everyone sees, so the seat is the whole staff's.
    // The blind face reads none.
    const onNoJob = await seedMember("Rokuro Viewer");
    const blindReader = await seedMember("Shichiro Reviewer", "evaluator");
    const openFor = async (viewerPersonId: string) =>
      (
        await openEvaluationRequestsFor(t.db, context(), {
          personIds: [candidate.id],
          viewerPersonId,
        })
      ).get(candidate.id)?.requestId;
    expect(await openFor(recorder.id)).toBe(filed.id);
    expect(await openFor(onNoJob.id)).toBe(filed.id);
    expect(await openFor(blindReader.id)).toBeUndefined();
    await saveEvaluationRequestItemAnswers(t.db, context(), {
      requestId: filed.id,
      personId: candidate.id,
      actorPersonId: interviewer.id,
      grade: "A",
      aspectAnswers: [],
      note: "Seat evaluation",
    });
    expect(await openFor(onNoJob.id)).toBeUndefined();
    const itemsBefore = await t.db.select().from(evaluationRequestItems);
    const impressionsBefore = await t.db.select().from(impressions);

    // The room's rollup: the seat's row, no job, the agreement — for the
    // recorder and for a plain member on no job alike (the seat exists for
    // every reader of its chat, and everyone reads this one).
    const seatRow = {
      requestId: filed.id,
      jobId: null,
      agreementId,
      evaluatorPersonId: interviewer.id,
      origin: "interview",
      interviewSlotId: slot.id,
      evaluation: { grade: "A", aspectAnswers: [], note: "Seat evaluation" },
    };
    const plainMember = await seedMember("Shiro Viewer");
    for (const viewer of [recorder, plainMember]) {
      const rows = await listItemEvaluationsForPerson(t.db, context(), {
        personId: candidate.id,
        viewerPersonId: viewer.id,
      });
      expect(rows).toMatchObject([seatRow]);
      expect(rows[0]?.evaluatedAt).toBeInstanceOf(Date);
    }
    // The blind face reads nothing on the seat, as on a job's.
    const blind = await seedMember("Goro Reviewer", "evaluator");
    expect(
      await listItemEvaluationsForPerson(t.db, context(), {
        personId: candidate.id,
        viewerPersonId: blind.id,
      }),
    ).toEqual([]);

    // The decision page's slot board carries the interviewer's evaluation.
    const board = await interviewEvaluationsForSlot(t.db, context(), {
      slotId: slot.id,
      personId: recorder.id,
    });
    expect(board).toMatchObject([
      {
        requestId: filed.id,
        evaluatorPersonId: interviewer.id,
        grade: "A",
        aspectAnswers: [],
        note: "Seat evaluation",
      },
    ]);
    expect(board[0]?.evaluatedAt).not.toBeNull();
    expect(
      await interviewEvaluationsForSlot(t.db, context(), { slotId: slot.id, personId: blind.id }),
    ).toEqual([]);

    // Read-only: the reads wrote no item and no impression.
    expect(await t.db.select().from(evaluationRequestItems)).toEqual(itemsBefore);
    expect(await t.db.select().from(impressions)).toEqual(impressionsBefore);
  });

  it("a pair that never had a job (a proposal-born agreement) files no evaluation request and still gets the completion pings", async () => {
    const preChat = await seedPerson("Saburo Candidate");
    await seedEngineExposure(t.db, context(), { personToken: preChat.subjectToken, jobId });
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: recorder.subjectToken,
      personToken: preChat.subjectToken,
      jobIds: [],
      terms: true,
    });
    const born = proposed.terms?.agreementId as string;
    await answerProposal(t.db, {
      personToken: preChat.subjectToken,
      organizationId,
      agreementId: born,
      answer: "interested",
    });
    const startsAt = hoursFromNow(-3);
    const slot = await seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "agreement", agreementId: born },
      personId: preChat.id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const scan = await publishInterviewCompletionNotifications(t.db);
    expect(scan.scanned).toBe(1);
    expect(scan.filed).toBe(0);
    expect(await t.db.select().from(evaluationRequests)).toEqual([]);
    expect(
      (await deliveriesByKind("interview_completed")).map((row) => row.recipientToken).sort(),
    ).toEqual([preChat.subjectToken, recorder.subjectToken].sort());
  });
});

describe("the stage machine runs on the agreed-terms seat", () => {
  const move = (candidacyId: string, to: CandidacyState, extra: Record<string, unknown> = {}) =>
    transitionCandidacy(t.db, staffRecordViewer(context()), { candidacyId, to, ...extra });

  it("applied → interviewing → offered → accepted → converted: every capture and ledger row says the seat, the offer files the name ask once per pair × agreement, the employment points at the seat", async () => {
    const slot = await proposeOnAgreement(hoursFromNow(-3));
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const id = slot.candidacyId;
    // The mutual on the job opened the name (the on_match default); close it
    // again so the offer floor has a door to file.
    await withdrawConsent(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      granteeOrganizationId: organizationId,
    });
    await move(id, "interviewing");
    await move(id, "offered");
    // The pair closure: entering offered stamps the done interview passed.
    expect(
      first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slot.id)))
        .employerVerdict,
    ).toBe("passed");
    const asks = await t.db.select().from(materialRequests);
    expect(asks).toMatchObject([
      { jobId: null, agreementId, origin: "offer", kind: "identity", status: "open" },
    ]);
    // The ask reaches the candidate's decisions page as the seat (the
    // PROBE_B class): the material card names the agreed terms, the seat's
    // organization is the counterpart, and no job title.
    expect(
      (await listCandidateDecisionsPage(t.db, { personId: candidate.id })).entries.filter(
        (entry) => entry.kind === "material",
      ),
    ).toMatchObject([
      {
        kind: "material",
        ref: first(asks).id,
        jobId: null,
        agreementId,
        subject: { companyName: "Agreement Ltd.", jobTitle: null },
        materialKind: "identity",
        origin: "offer",
      },
    ]);
    // The floor under acceptance holds on the seat too: the name is still closed.
    await expectRefused(move(id, "accepted"), "identity_closed");
    const granted = await fulfillIdentityRequestByGrant(t.db, {
      requestId: first(asks).id,
      actorPersonId: candidate.id,
    });
    // The employer's receipt reaches the staff the seat exists for — the
    // whole non-evaluator staff here, the terms having been agreed in the
    // chat of a job everyone sees — on the agreement subject (the job-keyed
    // publisher used to throw here).
    expect(granted.notificationsPublished).toBe(true);
    const resolvedReceipts = (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.kind === "material_request_resolved" && row.channel === "in_app",
    );
    expect(resolvedReceipts.map((row) => row.recipientToken).sort()).toEqual(
      [recorder.subjectToken, owner.subjectToken, interviewer.subjectToken].sort(),
    );
    expect(resolvedReceipts.map((row) => [row.subjectKind, row.subjectRef])).toEqual(
      resolvedReceipts.map(() => ["agreement", agreementId]),
    );
    await move(id, "accepted");
    const converted = await move(id, "converted", { employment: { startDate: "2026-08-01" } });
    expect(converted.candidacy.state).toBe("converted");
    expect(
      (await t.db.select().from(candidacyTransitions)).map((row) => [
        row.toState,
        row.jobId,
        row.agreementId,
      ]),
    ).toEqual([
      ["interviewing", null, agreementId],
      ["offered", null, agreementId],
      ["accepted", null, agreementId],
      ["converted", null, agreementId],
    ]);
    expect(
      (await t.db.select().from(matchOutcomes))
        .filter((row) => row.kind !== "mutual_interest")
        .map((row) => [row.kind, row.jobId, row.agreementId]),
    ).toEqual([
      ["agreed", null, agreementId],
      ["hired", null, agreementId],
    ]);
    const seatRow = first((await seatRows()).filter((seat) => seat.agreementId === agreementId));
    expect(await t.db.select().from(employments)).toMatchObject([
      { candidacyId: id, organizationId, state: "active" },
    ]);
    expect(
      await t.db
        .select({ requisitionId: candidacies.requisitionId })
        .from(employments)
        .innerJoin(candidacies, eq(candidacies.id, employments.candidacyId)),
    ).toEqual([{ requisitionId: seatRow.id }]);
  });

  it("a reasoned decline on the seat is a record, not a suppression: match_declines carries {job_id: null, agreement_id}, the rail lists it on its seat, and the pair's job stays declinable on its own seat", async () => {
    const slot = await proposeOnAgreement();
    // The ONE eligibility seam, evaluated for a person on the job's serve.
    const servable = async (personId: string) => {
      const predicate = matchEligibilitySql({
        organizationId: sql`${organizationId}::uuid`,
        personId: sql`${personId}::uuid`,
        servedJobId: sql`${jobId}::uuid`,
        direction: "job->persons",
      });
      const [row] = (await t.db.execute(sql`SELECT ${predicate} AS ok`)).rows as { ok: boolean }[];
      return row?.ok === true;
    };
    const declinedBefore = (
      await countMatchExclusions(t.db, context(), { personId: null }, { jobId })
    ).declined;
    const declined = await move(slot.candidacyId, "declined", {
      actorToken: recorder.subjectToken,
      decline: { kind: "company_unfit", note: "Cannot proceed on the agreed terms" },
    });
    expect(declined.candidacy.state).toBe("declined");
    // The counted mirror of the seam does not move on the agreed-terms decline.
    expect(
      (await countMatchExclusions(t.db, context(), { personId: null }, { jobId })).declined,
    ).toBe(declinedBefore);
    expect(await t.db.select().from(matchDeclines)).toMatchObject([
      {
        personId: candidate.id,
        jobId: null,
        agreementId,
        kind: "company_unfit",
        note: "Cannot proceed on the agreed terms",
        decidedBy: recorder.id,
      },
    ]);
    expect(
      (await t.db.select().from(matchOutcomes)).filter((row) => row.kind !== "mutual_interest"),
    ).toMatchObject([{ jobId: null, agreementId, kind: "declined" }]);
    // The rail reads the record on its seat: no job to title, the agreement
    // in its place — the eligibility seam above never saw it.
    const seatDecline = first(await t.db.select().from(matchDeclines));
    expect(
      await listMatchDeclinesForPerson(t.db, context(), { personId: recorder.id }, candidate.id),
    ).toMatchObject([
      {
        id: seatDecline.id,
        jobId: null,
        agreementId,
        jobTitle: null,
        kind: "company_unfit",
        note: "Cannot proceed on the agreed terms",
        decidedByName: "Taro Record",
      },
    ]);
    // The (person, job) axis is untouched: a later decline on the job's own
    // seat registers beside the record instead of superseding it.
    const jobSeat = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: candidate.id,
        seat: { kind: "job", jobId },
        kind: "timing_not_now",
        resumeAt: hoursFromNow(24 * 30),
      }),
    );
    expect(jobSeat.jobId).toBe(jobId);
    expect(
      (await t.db.select().from(matchDeclines)).filter((row) => row.releasedAt === null),
    ).toHaveLength(2);
    // Both seats list, newest first; the job seat's row carries its title.
    expect(
      (
        await listMatchDeclinesForPerson(t.db, context(), { personId: recorder.id }, candidate.id)
      ).map((row) => [row.id, row.jobId, row.agreementId, row.jobTitle]),
    ).toEqual([
      [jobSeat.id, jobId, null, expect.any(String)],
      [seatDecline.id, null, agreementId, null],
    ]);
    // The eligibility seam keys on jobs: even the org-wide kind, recorded on
    // the agreed terms, drops nobody from the job's serve — the counted
    // mirror does not move, and the seam itself, measured on a pair nothing
    // else excludes (a fresh person whose only mark is an org-wide decline on
    // their own agreed terms), still serves.
    // A servable person: structured material, a desired location and an
    // intention are the seam's own floor (the derived-current-employer suite's fixture).
    const other = first(
      await t.db
        .insert(persons)
        .values({
          name: "Shiro Candidate",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Shiro Candidate" },
            work: [{ name: "Former Employer Ltd.", position: "Engineer", startDate: "2020-01-01" }],
            desiredLocations: ["JP-13"],
            mobility: "open_to_move",
            openToWork: true,
          } as never,
        })
        .returning(),
    );
    const otherAgreement = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId: other.id,
          origin: "proposal",
          recordedAt: new Date(),
          answer: "proceed",
          answeredAt: new Date(),
        })
        .returning(),
    ).id;
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: other.id,
        seat: { kind: "agreement", agreementId: otherAgreement },
        kind: "company_unfit",
        note: "Record only",
      }),
    );
    expect(await servable(other.id)).toBe(true);
  });

  it("a decline on the seat follows the seat: with the pair's job kept to its assignees, a staff member the seat does not exist for and a caller bound to no person release nothing, and the seat's staff releases it", async () => {
    // The pair's job is its assignees' alone; the seat's record hangs off the agreed terms.
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, jobId));
    const bystander = await seedMember("Passing Visitor");
    const standing = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: candidate.id,
        seat: { kind: "agreement", agreementId },
        kind: "company_unfit",
        note: "Cannot proceed on the agreed terms",
      }),
    );
    for (const personId of [bystander.id, null]) {
      expect(
        await releaseMatchDecline(t.db, context(), { personId }, { declineId: standing.id }),
      ).toBeNull();
    }
    expect(
      first(await t.db.select().from(matchDeclines).where(eq(matchDeclines.id, standing.id))),
    ).toEqual(standing);
    // The recorder is the seat's owner.
    expect(
      await releaseMatchDecline(
        t.db,
        context(),
        { personId: recorder.id },
        { declineId: standing.id },
      ),
    ).toMatchObject({ id: standing.id, releasedBy: recorder.id });
  });

  it("screening decline stores the deciding factor with null job_id, agreement_id and stage doc and drops answers when the agreement defines no criteria", async () => {
    const slot = await proposeOnAgreement();
    await move(slot.candidacyId, "declined", {
      docDecision: {
        aspectAnswers: [{ type: "text", answer: "dropped" }],
        decidingNote: "Declined at screening",
      },
    });
    expect(await t.db.select().from(candidacyDecisionRecords)).toMatchObject([
      {
        candidacyId: slot.candidacyId,
        jobId: null,
        agreementId,
        personId: candidate.id,
        stage: "doc",
        aspectAnswers: [],
        decidingNote: "Declined at screening",
      },
    ]);
  });
});

describe("the board and the detail readers say the seat", () => {
  it("listEngagements carries the agreement row instead of throwing; getCandidacyForEmployer and listCandidaciesForPerson resolve it with null job fields, and the job-seat narrowing drops it", async () => {
    const slot = await proposeOnAgreement();
    const board = await listEngagements(t.db, { personId: candidate.id });
    expect(board.find((row) => row.agreementId === agreementId)).toMatchObject({
      jobId: null,
      agreementId,
      threadId,
      companyName: "Agreement Ltd.",
      jobTitle: null,
      stage: "scheduling",
    });

    const employerDetail = await getCandidacyForEmployer(
      t.db,
      context(),
      { side: "staff", personId: null },
      slot.candidacyId,
    );
    expect(employerDetail).toMatchObject({
      candidacyId: slot.candidacyId,
      jobId: null,
      jobTitle: null,
      jobPublished: false,
      agreementId,
      threadId,
      requisitionState: "open",
    });
    expect(employerDetail?.slots.map((row) => row.id)).toEqual([slot.id]);
    if (employerDetail === null) throw new Error("unreachable");
    expect(jobSeatEmployerDetail(employerDetail)).toBeNull();
    // A person-scoped staff viewer sees the seat too: its terms were agreed
    // in the chat of a job everyone sees, and the recorder is on its staff.
    expect(
      await getCandidacyForEmployer(
        t.db,
        context(),
        { side: "staff", personId: recorder.id },
        slot.candidacyId,
      ),
    ).not.toBeNull();

    const own = await listCandidaciesForPerson(t.db, CANDIDATE_VIEWER, candidate.id);
    expect(own.find((entry) => entry.candidacyId === slot.candidacyId)).toMatchObject({
      jobId: null,
      jobTitle: null,
      jobPublished: false,
      agreementId,
    });
    expect(own.flatMap((entry) => jobSeatListEntry(entry) ?? [])).toEqual([]);
  });
});

describe("a mutual match from proposed terms creates a seat without a job", () => {
  it("proposeJobs with terms followed by interest creates an agreement slot with null job_id, the recorder as seatStaffAddressees owner and no interviewer", async () => {
    const preChat = await seedPerson("Jiro Candidate");
    await seedEngineExposure(t.db, context(), { personToken: preChat.subjectToken, jobId });
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: recorder.subjectToken,
      personToken: preChat.subjectToken,
      jobIds: [],
      terms: true,
    });
    const born = proposed.terms?.agreementId as string;
    const answered = await answerProposal(t.db, {
      personToken: preChat.subjectToken,
      organizationId,
      agreementId: born,
      answer: "interested",
    });
    expect(answered.mutual).toBe(true);
    const startsAt = hoursFromNow(48);
    const slot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "agreement", agreementId: born },
      personId: preChat.id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR),
    });
    expect(slot.candidacyId).toBeDefined();
    expect((await seatRows()).filter((seat) => seat.agreementId === born)).toEqual([
      { id: expect.any(String), jobId: null, agreementId: born },
    ]);
    const seat = { kind: "agreement" as const, agreementId: born };
    expect(
      (await seatStaffAddressees(t.db, organizationId, seat, "owner")).map((a) => a.personId),
    ).toEqual([recorder.id]);
    expect(await seatStaffAddressees(t.db, organizationId, seat, "interviewer")).toEqual([]);
  });
});

describe("only conversation readers and seat assignees can access agreement seats (ADR-0149, ADR-0229)", () => {
  /** A member with no assignment anywhere. */
  let outsider: Person;
  /** Records the terms as the hidden job's interviewer, then leaves the job's people. */
  let leaving: Person;
  let hiddenThreadId: string;
  let hiddenSlotId: string;
  let hiddenCandidacyId: string;

  const readAs = (personId: string | null, candidacyId: string) =>
    getCandidacyForEmployer(t.db, context(), { side: "staff", personId }, candidacyId);

  const calendarOf = async (viewerPersonId: string | null, slotId: string) =>
    (
      await listConfirmedInterviewSlotsForInterviewers(t.db, context(), {
        personIds: [owner.id, interviewer.id, leaving.id, outsider.id, recorder.id],
        from: hoursFromNow(-1),
        to: hoursFromNow(200),
        viewer: { personId: viewerPersonId },
      })
    )
      .filter((entry) => entry.id === slotId)
      .map((entry) => entry.personId)
      .sort();

  beforeEach(async () => {
    outsider = await seedMember("Saburo Unassigned");
    leaving = await seedMember("Record and Leave");
    const hiddenJobId = await seedJob("Confidential Role", {
      owners: [owner.id],
      interviewers: [interviewer.id, leaving.id],
    });
    const person = await seedPerson("Private Candidate One");
    await reachMutualForTest(t.db, {
      personId: person.id,
      jobId: hiddenJobId,
      employerToken: leaving.subjectToken,
    });
    const room = await findOpenThreadForPair(t.db, { organizationId, personId: person.id });
    if (room === undefined) throw new Error("the mutual did not open the pair's chat");
    hiddenThreadId = room.id;
    const recorded = await recordAgreement(t.db, context(), {
      actorPersonId: leaving.id,
      threadId: room.id,
    });
    await answerAgreement(t.db, {
      personToken: person.subjectToken,
      agreementId: recorded.agreementId,
      answer: "proceed",
    });
    const startsAt = hoursFromNow(72);
    const slot = await seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "agreement", agreementId: recorded.agreementId },
      personId: person.id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR),
    });
    hiddenSlotId = slot.id;
    hiddenCandidacyId = slot.candidacyId as string;
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    // The recorder leaves the job's people, and the job is kept to its assignees.
    await saveJobPeople(t.db, context(), {
      jobId: hiddenJobId,
      actorPersonId: null,
      people: { owners: [owner.id], interviewers: [interviewer.id] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: hiddenJobId,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
  });

  it("returns null for unauthorized selection record reads and omits the conversation link for seat-only assignees", async () => {
    // The job's assignees read the chat, and so the seat with its chat.
    for (const reader of [owner, interviewer]) {
      expect(await readAs(reader.id, hiddenCandidacyId)).toMatchObject({
        candidacyId: hiddenCandidacyId,
        jobId: null,
        threadId: hiddenThreadId,
      });
    }
    // The recorder is on the seat's staff and no longer reads the chat.
    const onSeat = await readAs(leaving.id, hiddenCandidacyId);
    expect(onSeat).toMatchObject({ candidacyId: hiddenCandidacyId, jobId: null, threadId: null });
    expect(onSeat?.slots.map((slot) => slot.id)).toEqual([hiddenSlotId]);
    // Anyone else — a member, an admin while an assignee remains, a caller bound to no person.
    for (const personId of [outsider.id, recorder.id, null]) {
      expect(await readAs(personId, hiddenCandidacyId)).toBeNull();
    }
    expect(await readAs(outsider.id, "00000000-0000-4000-8000-000000000000")).toBeNull();
  });

  it("returns interview times to seat assignees even without conversation access and hides them from unrelated staff", async () => {
    // The seat's staff: the recorder (owner) and the job's interviewer.
    const attending = [interviewer.id, leaving.id].sort();
    expect(await calendarOf(owner.id, hiddenSlotId)).toEqual(attending);
    expect(await calendarOf(interviewer.id, hiddenSlotId)).toEqual(attending);
    expect(await calendarOf(leaving.id, hiddenSlotId)).toEqual(attending);
    for (const personId of [outsider.id, recorder.id, null]) {
      expect(await calendarOf(personId, hiddenSlotId)).toEqual([]);
    }
  });

  it("all staff can still access seats from public jobs or job-independent proposals", async () => {
    // The fixture's own seat: terms agreed in the chat of a job everyone sees.
    const open = await proposeOnAgreement();
    await confirmInterviewSlot(t.db, context(), { slotId: open.id });
    for (const personId of [outsider.id, owner.id, null]) {
      expect(await readAs(personId, open.candidacyId as string)).toMatchObject({ threadId });
    }
    expect(await calendarOf(outsider.id, open.id)).toEqual([interviewer.id, recorder.id].sort());

    // A chat born from a terms-only proposal never had a job.
    const preChat = await seedPerson("Jiro Candidate");
    await seedEngineExposure(t.db, context(), { personToken: preChat.subjectToken, jobId });
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: recorder.subjectToken,
      personToken: preChat.subjectToken,
      jobIds: [],
      terms: true,
    });
    const born = proposed.terms?.agreementId as string;
    const answered = await answerProposal(t.db, {
      personToken: preChat.subjectToken,
      organizationId,
      agreementId: born,
      answer: "interested",
    });
    const startsAt = hoursFromNow(96);
    const jobless = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "agreement", agreementId: born },
      personId: preChat.id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR),
    });
    for (const personId of [outsider.id, owner.id, null]) {
      expect(await readAs(personId, jobless.candidacyId as string)).toMatchObject({
        threadId: answered.threadId,
      });
    }
  });
});

describe("ending a selection on agreed terms before an interview", () => {
  /** Another person with agreed terms at the same company, and another company with terms of its own. */
  async function seedNeighbours() {
    const neighbour = await seedPerson("Nao Neighbour");
    const sameCompany = await seedAgreedChat(neighbour);
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Other Ltd." }).returning(),
    ).id;
    const otherStaff = await seedPerson("Other Staff");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: otherStaff.id, role: "admin" });
    const otherAgreementId = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId: otherOrganizationId,
          personId: candidate.id,
          threadId: null,
          origin: "proposal",
          recordedByPersonId: otherStaff.id,
          recordedAt: hoursFromNow(-48),
          answer: "proceed",
          answeredAt: hoursFromNow(-47),
        })
        .returning(),
    ).id;
    return { neighbour, sameCompany, otherOrganizationId, otherAgreementId };
  }

  const recordsOf = async (ofAgreementId: string) =>
    await t.db
      .select({
        id: candidacies.id,
        state: candidacies.state,
        personId: candidacies.personId,
        appliedAt: candidacies.appliedAt,
        stateChangedAt: candidacies.stateChangedAt,
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(eq(requisitions.agreementId, ofAgreementId));

  const answeredAtOf = async (ofAgreementId: string) =>
    first(await t.db.select().from(agreements).where(eq(agreements.id, ofAgreementId)))
      .answeredAt as Date;

  const rowCounts = async () => ({
    candidacies: (await t.db.select().from(candidacies)).length,
    transitions: (await t.db.select().from(candidacyTransitions)).length,
    outcomes: (await t.db.select().from(matchOutcomes)).length,
    declines: (await t.db.select().from(matchDeclines)).length,
    deliveries: (await t.db.select().from(notificationDeliveries)).length,
    seats: (await t.db.select().from(requisitions)).length,
  });

  it("the person ends terms that have no selection record: one record opened at the answer and withdrawn, the person as actor, nothing sent to the company, nobody else's row touched", async () => {
    const { sameCompany, otherAgreementId } = await seedNeighbours();
    const deliveriesBefore = new Set(
      (await t.db.select().from(notificationDeliveries)).map((row) => row.id),
    );
    const at = new Date();
    const ended = await endSelection(
      t.db,
      { side: "candidate", personId: candidate.id },
      {
        seat: { kind: "agreement", agreementId },
        actorToken: candidate.subjectToken,
        occurredAt: at,
      },
    );
    expect(ended.opened).toBe(true);
    expect(await recordsOf(agreementId)).toEqual([
      {
        id: ended.candidacy.id,
        state: "withdrawn",
        personId: candidate.id,
        appliedAt: await answeredAtOf(agreementId),
        stateChangedAt: at,
      },
    ]);
    expect(await t.db.select().from(candidacyTransitions)).toMatchObject([
      {
        candidacyId: ended.candidacy.id,
        fromState: "applied",
        toState: "withdrawn",
        actorToken: candidate.subjectToken,
        subjectToken: candidate.subjectToken,
        occurredAt: at,
        jobId: null,
        agreementId,
      },
    ]);
    expect(
      await t.db.select().from(matchOutcomes).where(eq(matchOutcomes.agreementId, agreementId)),
    ).toMatchObject([{ kind: "withdrawn", jobId: null, personToken: candidate.subjectToken }]);
    expect(
      (await t.db.select().from(matchOutcomes)).filter((row) => row.kind !== "mutual_interest"),
    ).toHaveLength(1);
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
    // Opening sends nothing; the end tells the person alone, in the app only.
    // By id, not by position: the table is partitioned by month, so a read
    // without an order can return the new rows before the old ones.
    const sent = (await t.db.select().from(notificationDeliveries)).filter(
      (row) => !deliveriesBefore.has(row.id),
    );
    expect(sent.map((row) => [row.kind, row.addressedTo, row.recipientToken])).toEqual(
      sent.map(() => ["candidacy_stage_changed", "candidate", candidate.subjectToken]),
    );
    expect(sent.some((row) => row.channel === "in_app")).toBe(true);
    expect(sent.every((row) => row.channel === "in_app")).toBe(true);
    // The neighbour's terms at this company and this person's terms at another company stand untouched.
    expect(await recordsOf(sameCompany.agreementId)).toEqual([]);
    expect(await recordsOf(otherAgreementId)).toEqual([]);
    expect(await t.db.select().from(interviewSlots)).toHaveLength(0);
  });

  it("the company ends such terms with a reason: declined, the staff member as actor, the reason record on the seat, and the person is told", async () => {
    const { sameCompany, otherAgreementId } = await seedNeighbours();
    const before = new Set((await t.db.select().from(notificationDeliveries)).map((row) => row.id));
    const ended = await endSelection(
      t.db,
      { side: "staff", organizationId },
      {
        seat: { kind: "agreement", agreementId },
        actorToken: recorder.subjectToken,
        decline: { kind: "company_unfit", note: "The budget for the role was withdrawn" },
      },
    );
    expect(ended.opened).toBe(true);
    expect(await recordsOf(agreementId)).toMatchObject([
      { id: ended.candidacy.id, state: "declined", personId: candidate.id },
    ]);
    expect(await t.db.select().from(candidacyTransitions)).toMatchObject([
      { toState: "declined", actorToken: recorder.subjectToken, jobId: null, agreementId },
    ]);
    expect(await t.db.select().from(matchDeclines)).toMatchObject([
      {
        personId: candidate.id,
        jobId: null,
        agreementId,
        kind: "company_unfit",
        note: "The budget for the role was withdrawn",
        decidedBy: recorder.id,
      },
    ]);
    expect(
      (await t.db.select().from(matchOutcomes)).filter((row) => row.kind !== "mutual_interest"),
    ).toMatchObject([{ kind: "declined", jobId: null, agreementId }]);
    // By id, not by position: the table is partitioned by month, so a read
    // without an order can return the new rows before the old ones.
    const sent = (await t.db.select().from(notificationDeliveries)).filter(
      (row) => !before.has(row.id),
    );
    expect(sent.length).toBeGreaterThan(0);
    expect(
      new Set(sent.map((row) => `${row.kind}|${row.addressedTo}|${row.recipientToken}`)),
    ).toEqual(new Set([`candidacy_stage_changed|candidate|${candidate.subjectToken}`]));
    expect(await recordsOf(sameCompany.agreementId)).toEqual([]);
    expect(await recordsOf(otherAgreementId)).toEqual([]);
  });

  it("a running record is ended in place, and on a seat that ran before only the running record moves", async () => {
    // First run: the company passes before any interview; then it proposes again (a second record on the seat).
    const first1 = await endSelection(
      t.db,
      { side: "staff", organizationId },
      {
        seat: { kind: "agreement", agreementId },
        actorToken: recorder.subjectToken,
      },
    );
    expect(await t.db.select().from(candidacyTransitions)).toMatchObject([
      { toState: "declined", actorToken: recorder.subjectToken, jobId: null, agreementId },
    ]);
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
    const slot = await proposeOnAgreement();
    expect(slot.candidacyId).not.toBe(first1.candidacy.id);
    const passedAt = first(
      await t.db.select().from(candidacies).where(eq(candidacies.id, first1.candidacy.id)),
    ).stateChangedAt;
    const ended = await endSelection(
      t.db,
      { side: "candidate", personId: candidate.id },
      { seat: { kind: "agreement", agreementId }, actorToken: candidate.subjectToken },
    );
    expect(ended.opened).toBe(false);
    expect(ended.candidacy.id).toBe(slot.candidacyId);
    const records = await recordsOf(agreementId);
    expect(records.map((row) => [row.id, row.state]).sort()).toEqual(
      [
        [first1.candidacy.id, "declined"],
        [slot.candidacyId, "withdrawn"],
      ].sort(),
    );
    expect(records.find((row) => row.id === first1.candidacy.id)?.stateChangedAt).toEqual(passedAt);
  });

  it("a repeated end by either side refuses and writes nothing, so the instant of the end does not move", async () => {
    const at = hoursFromNow(-2);
    await endSelection(
      t.db,
      { side: "candidate", personId: candidate.id },
      {
        seat: { kind: "agreement", agreementId },
        actorToken: candidate.subjectToken,
        occurredAt: at,
      },
    );
    const before = await rowCounts();
    for (const again of [
      () =>
        endSelection(
          t.db,
          { side: "candidate", personId: candidate.id },
          { seat: { kind: "agreement", agreementId }, actorToken: candidate.subjectToken },
        ),
      () =>
        endSelection(
          t.db,
          { side: "staff", organizationId },
          {
            seat: { kind: "agreement", agreementId },
            actorToken: recorder.subjectToken,
            decline: { kind: "company_unfit", note: "Too late" },
          },
        ),
    ]) {
      await expect(again()).rejects.toBeInstanceOf(InvalidCandidacyTransitionError);
    }
    expect(await rowCounts()).toEqual(before);
    expect((await recordsOf(agreementId)).map((row) => row.stateChangedAt)).toEqual([at]);
  });

  it("terms that are not the caller's, were not answered proceed, or whose chat is closed are one refusal with zero writes", async () => {
    const { neighbour, sameCompany, otherOrganizationId, otherAgreementId } =
      await seedNeighbours();
    const passed = await seedPerson("Pia Passed");
    await reachMutualForTest(t.db, {
      personId: passed.id,
      jobId,
      employerToken: recorder.subjectToken,
    });
    const passedRoom = await findOpenThreadForPair(t.db, { organizationId, personId: passed.id });
    const declinedTerms = await recordAgreement(t.db, context(), {
      actorPersonId: recorder.id,
      threadId: passedRoom?.id as string,
    });
    await answerAgreement(t.db, {
      personToken: passed.subjectToken,
      agreementId: declinedTerms.agreementId,
      answer: "decline",
    });
    const before = await rowCounts();
    const asPerson = (personId: string, id: string) =>
      endSelection(
        t.db,
        { side: "candidate", personId },
        { seat: { kind: "agreement", agreementId: id } },
      );
    const asStaff = (orgId: string, id: string) =>
      endSelection(
        t.db,
        { side: "staff", organizationId: orgId },
        { seat: { kind: "agreement", agreementId: id } },
      );
    // Another person's terms, as the person; another company's terms, as staff — and the reverse.
    await expectRefused(asPerson(candidate.id, sameCompany.agreementId), "agreement_not_available");
    await expectRefused(asPerson(neighbour.id, agreementId), "agreement_not_available");
    await expectRefused(asStaff(organizationId, otherAgreementId), "agreement_not_available");
    await expectRefused(asStaff(otherOrganizationId, agreementId), "agreement_not_available");
    // Terms the person declined; a garbage id.
    await expectRefused(asPerson(passed.id, declinedTerms.agreementId), "agreement_not_available");
    await expectRefused(
      asStaff(organizationId, declinedTerms.agreementId),
      "agreement_not_available",
    );
    await expectRefused(asStaff(organizationId, "not-a-uuid"), "agreement_not_available");
    // Terms that never had a chat (the other company's) refuse for their own person too.
    await expectRefused(asPerson(candidate.id, otherAgreementId), "agreement_not_available");
    // The person gives no reason: that is a caller bug, never a silent drop.
    await expect(
      endSelection(
        t.db,
        { side: "candidate", personId: candidate.id },
        { seat: { kind: "agreement", agreementId }, decline: { kind: "company_unfit", note: "x" } },
      ),
    ).rejects.toBeInstanceOf(DeclineInputError);
    // A chat that the closing sweep closed: the terms are no selection any more.
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    await expectRefused(asPerson(candidate.id, agreementId), "agreement_not_available");
    await expectRefused(asStaff(organizationId, agreementId), "agreement_not_available");
    expect(await rowCounts()).toEqual(before);
  });

  it("an interview proposal that read no record before a withdrawal committed is refused and opens no second record", async () => {
    const { outcome } = await behindUncommitted(
      t,
      (tx) =>
        endSelection(
          tx,
          { side: "candidate", personId: candidate.id },
          { seat: { kind: "agreement", agreementId }, actorToken: candidate.subjectToken },
        ),
      (b) => {
        const startsAt = hoursFromNow(72);
        return proposeConversationInterviewSlot(b, context(), {
          topic: { kind: "agreement", agreementId },
          personId: candidate.id,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR),
        });
      },
    );
    expect(outcome.error).toBeInstanceOf(InterestPairNotMutualError);
    expect((outcome.error as InterestPairNotMutualError).reason).toBe("candidate_withdrawn");
    expect((await recordsOf(agreementId)).map((row) => row.state)).toEqual(["withdrawn"]);
    expect(await t.db.select().from(interviewSlots)).toHaveLength(0);
  });

  it("an interview proposal behind the company's pass opens a new record, as after any pass", async () => {
    const { outcome } = await behindUncommitted(
      t,
      (tx) =>
        endSelection(
          tx,
          { side: "staff", organizationId },
          {
            seat: { kind: "agreement", agreementId },
            actorToken: recorder.subjectToken,
          },
        ),
      (b) => {
        const startsAt = hoursFromNow(72);
        return proposeConversationInterviewSlot(b, context(), {
          topic: { kind: "agreement", agreementId },
          personId: candidate.id,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR),
        });
      },
    );
    expect(outcome.error).toBeUndefined();
    expect((await recordsOf(agreementId)).map((row) => row.state).sort()).toEqual([
      "applied",
      "declined",
    ]);
  });

  it("an end and a proposal that meet on a running record run one after the other, never into a deadlock", async () => {
    const slot = await proposeOnAgreement();
    const jobs: Promise<unknown>[] = [];
    const hold = latch();
    // A third writer holds the seat row until both are waiting behind it, the end first.
    const holding = observe(
      jobs,
      t.db.transaction(async (tx) => {
        await tx
          .select({ id: requisitions.id })
          .from(requisitions)
          .where(eq(requisitions.agreementId, agreementId))
          .for("update");
        await hold.wait();
      }),
    );
    try {
      const ending = observe(
        jobs,
        endSelection(
          t.db,
          { side: "candidate", personId: candidate.id },
          { seat: { kind: "agreement", agreementId }, actorToken: candidate.subjectToken },
        ),
      );
      await waitForLockWaiters(t.db, 1);
      const proposing = observe(jobs, proposeOnAgreement());
      await waitForLockWaiters(t.db, 2);
      hold.release();
      expect((await holding).error).toBeUndefined();
      expect((await ending).error).toBeUndefined();
      const refused = (await proposing).error;
      expect(refused).toBeInstanceOf(InterestPairNotMutualError);
      expect((refused as InterestPairNotMutualError).reason).toBe("candidate_withdrawn");
    } finally {
      hold.release();
      await Promise.allSettled(jobs);
    }
    expect((await recordsOf(agreementId)).map((row) => [row.id, row.state])).toEqual([
      [slot.candidacyId, "withdrawn"],
    ]);
    expect(await t.db.select().from(interviewSlots)).toHaveLength(1);
  });

  it("a second end that arrives while the first is not committed waits for it and is refused, so terms without a record get one", async () => {
    const { outcome } = await behindUncommitted(
      t,
      (tx) =>
        endSelection(
          tx,
          { side: "candidate", personId: candidate.id },
          { seat: { kind: "agreement", agreementId }, actorToken: candidate.subjectToken },
        ),
      (b) =>
        endSelection(
          b,
          { side: "staff", organizationId },
          { seat: { kind: "agreement", agreementId } },
        ),
    );
    expect(outcome.error).toBeInstanceOf(InvalidCandidacyTransitionError);
    expect((await recordsOf(agreementId)).map((row) => row.state)).toEqual(["withdrawn"]);
  });

  it.each(["an end", "a new interview proposal"])(
    "a hire that is being recorded and %s never deadlock on the seat",
    async (rival) => {
      const slot = await proposeOnAgreement();
      await t.db
        .update(candidacies)
        .set({ state: "accepted" })
        .where(eq(candidacies.id, slot.candidacyId));
      const jobs: Promise<unknown>[] = [];
      const hold = latch();
      // A third writer keeps the hire between its lock on the record and its employment row.
      let held = false;
      const holding = observe(
        jobs,
        t.db.transaction(async (tx) => {
          await tx.execute(sql`LOCK TABLE ${candidacyTransitions} IN SHARE MODE`);
          held = true;
          await hold.wait();
        }),
      );
      try {
        await until(async () => held);
        const hiring = observe(
          jobs,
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
        const other = observe<unknown>(
          jobs,
          rival === "an end"
            ? endSelection(
                t.db,
                { side: "candidate", personId: candidate.id },
                { seat: { kind: "agreement", agreementId }, actorToken: candidate.subjectToken },
              )
            : proposeOnAgreement(),
        );
        await waitForLockWaiters(t.db, 1);
        hold.release();
        expect((await holding).error).toBeUndefined();
        expect((await hiring).error).toBeUndefined();
        // The end finds the hire and refuses; the proposal starts a new record, as after any hire.
        const { error } = await other;
        if (rival === "an end") expect(error).toBeInstanceOf(InvalidCandidacyTransitionError);
        else expect(error).toBeUndefined();
        expect((await recordsOf(agreementId)).map((row) => row.state).sort()).toEqual(
          rival === "an end" ? ["converted"] : ["applied", "converted"],
        );
      } finally {
        hold.release();
        await Promise.allSettled(jobs);
      }
      expect(
        first(await t.db.select().from(candidacies).where(eq(candidacies.id, slot.candidacyId)))
          .state,
      ).toBe("converted");
    },
  );

  it("the person's history says they proceeded and withdrew, and never that they moved into selection when no interview was proposed", async () => {
    const lines = async () =>
      (await listDecidedRecordsPage(t.db, { personId: candidate.id })).entries
        .filter((entry) => ["agreement", "apply", "continue"].includes(entry.recordType))
        .map((entry) => entry.recordType);
    await endSelection(
      t.db,
      { side: "staff", organizationId },
      { seat: { kind: "agreement", agreementId } },
    );
    expect(await lines()).toEqual(["agreement"]);
    // The company proposes an interview after its pass: that record did move into selection.
    await proposeOnAgreement();
    expect(await lines()).toEqual(["apply", "agreement"]);
    await endSelection(
      t.db,
      { side: "candidate", personId: candidate.id },
      { seat: { kind: "agreement", agreementId }, actorToken: candidate.subjectToken },
    );
    expect(await lines()).toEqual(["continue", "apply", "agreement"]);
  });

  it("the chat's list of agreed terms says which selections run: this person's terms of this chat only, a running record over an ended one", async () => {
    const { neighbour, sameCompany, otherOrganizationId } = await seedNeighbours();
    const read = (personId: string, ofThreadId: string, orgId?: string) =>
      listAgreedTermsSelections(t.db, {
        threadId: ofThreadId,
        personId,
        ...(orgId !== undefined && { organizationId: orgId }),
      });
    const agreedAt = await answeredAtOf(agreementId);
    expect(await read(candidate.id, threadId)).toEqual([
      { agreementId, agreedAt, state: null, running: true, awaitsResult: false },
    ]);
    // Another person's chat, another person's id on this chat, another organization: nothing.
    expect(await read(candidate.id, sameCompany.threadId)).toEqual([]);
    expect(await read(neighbour.id, threadId)).toEqual([]);
    expect(await read(candidate.id, threadId, otherOrganizationId)).toEqual([]);
    // The company passes, then proposes again: the running record speaks for the seat.
    await endSelection(
      t.db,
      { side: "staff", organizationId },
      { seat: { kind: "agreement", agreementId } },
    );
    expect(await read(candidate.id, threadId, organizationId)).toMatchObject([
      { agreementId, state: "declined", running: false },
    ]);
    await proposeOnAgreement();
    expect(await read(candidate.id, threadId)).toMatchObject([
      { agreementId, state: "applied", running: true, awaitsResult: false },
    ]);
    // Also when an ended record was changed last.
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: new Date(Date.now() + HOUR) })
      .where(eq(candidacies.state, "declined"));
    expect(await read(candidate.id, threadId)).toMatchObject([
      { agreementId, state: "applied", running: true },
    ]);
    // The neighbour's terms still run and were never touched.
    expect(await read(neighbour.id, sameCompany.threadId)).toMatchObject([
      { agreementId: sameCompany.agreementId, state: null, running: true },
    ]);
  });
});
