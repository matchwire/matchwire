import { randomUUID } from "node:crypto";
import {
  type CandidateProfile,
  JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
  type NotificationKind,
  type OrgMemberRole,
  POST_MESSAGE_INPUT_VERSION,
  SHARING_END_GRACE_DAYS,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AgreementRefusedError,
  answerAgreement,
  answerProposalTermsCore,
  getAgreementForPerson,
  openAgreementForPersonThread,
  recordAgreement,
  recordProposalTermsCore,
} from "./agreements";
import { getCandidateProposalForPerson, listCandidateDecisionsTop } from "./candidate-decisions";
import { endSelection, transitionCandidacy } from "./candidacies";
import { staffRecordViewer } from "./person-record-visibility";
import { listEmployerDecisionsPage } from "./decision-queue";
import { getEmployerThread, staffInboxViewer } from "./employer-inbox";
import {
  answerProposal,
  InterestRefusedError,
  loadProposalTermsOption,
  proposeJobs,
} from "./interests";
import { saveJobPeople } from "./job-staff";
import { closeThreadsForSharingEnd, findOpenThreadForPair, postMessage } from "./messaging";
import {
  agreements,
  candidacyTransitions,
  jobExternalPublications,
  jobs,
  matchOutcomes,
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
  dissolveMutualForTest,
  first,
  queueBehindPairLock,
  seedConversationInterviewSlotForTest,
  reachMutualForTest,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { recordPairMilestones, restoreCommunityEdition } from "./testing/pair-milestones";
import { sweepEndedSharing } from "./sharing-end";
import { saveThreadWorkstate } from "./thread-workstates";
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

let t: TestDb;
let organizationId: string;
let candidate: Person;
let employer: Person;
let jobId: string;
let threadId: string;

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

async function seedMember(name: string, role: OrgMemberRole): Promise<Person> {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

async function seedJob(title = "Founding Engineer", owners: string[] = []): Promise<string> {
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
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await saveJobPeople(t.db, context(), {
    jobId: id,
    actorPersonId: null,
    people: { owners, interviewers: [] },
  });
  return id;
}

/** A mutual pair whose chat the composer opened — the record's premise. */
async function seedPairChat(person: Person = candidate, onJobId: string = jobId): Promise<string> {
  await reachMutualForTest(t.db, {
    personId: person.id,
    jobId: onJobId,
    employerToken: employer.subjectToken,
  });
  const opened = await findOpenThreadForPair(t.db, { organizationId, personId: person.id });
  if (opened === undefined) throw new Error("the mutual did not open the pair's chat");
  return opened.id;
}

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
  candidate = await seedPerson("Hana Candidate");
  employer = await seedMember("Taro Recruiter", "member");
  jobId = await seedJob("Founding Engineer", [employer.id]);
  threadId = await seedPairChat();
});

async function deliveries(kind: NotificationKind) {
  return await t.db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.kind, kind))
    .orderBy(asc(notificationDeliveries.occurredAt));
}

async function topicRows(ofThread: string) {
  return await t.db
    .select()
    .from(threadTopics)
    .where(eq(threadTopics.threadId, ofThread))
    .orderBy(asc(threadTopics.openedAt), asc(threadTopics.id));
}

async function threadSubject(ofThread: string) {
  return first(
    await t.db
      .select({ subjectKind: threads.subjectKind, subjectRef: threads.subjectRef })
      .from(threads)
      .where(eq(threads.id, ofThread)),
  );
}

async function messageCount(): Promise<number> {
  return (await t.db.select({ id: messages.id }).from(messages)).length;
}

async function expectRefused(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AgreementRefusedError);
  expect((error as AgreementRefusedError).reason).toBe(reason);
}

describe("recordAgreement — the company's move", () => {
  it("writes ONE row (origin chat, the recorder, the chat) and ONE agreement_recorded delivery to the candidate; the chat's messages are untouched", async () => {
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: employer.id,
        body: "Let us proceed on these terms.",
      },
      "employer",
    );
    const messagesBefore = await messageCount();
    const result = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    });
    expect(result.notificationsPublished).toBe(true);
    expect(result.notifications).toHaveLength(1);
    expect(first(result.notifications).status).toBe("published");

    const rows = await t.db.select().from(agreements);
    expect(rows).toHaveLength(1);
    expect(first(rows)).toMatchObject({
      id: result.agreementId,
      organizationId,
      personId: candidate.id,
      threadId,
      origin: "chat",
      recordedByPersonId: employer.id,
      answer: null,
      answeredAt: null,
    });
    expect(first(rows).recordedAt).toEqual(result.recordedAt);

    const recorded = await deliveries("agreement_recorded");
    expect(recorded).toHaveLength(1);
    expect(first(recorded)).toMatchObject({
      recipientToken: candidate.subjectToken,
      addressedTo: "candidate",
      subjectKind: "agreement",
      subjectRef: result.agreementId,
      dedupeKey: `agreement:${result.agreementId}:recorded`,
      jobId: null,
      channel: "in_app",
    });
    expect(await deliveries("agreement_answered")).toHaveLength(0);
    // Nothing of the terms is written: no message, no topic move yet.
    expect(await messageCount()).toBe(messagesBefore);
    expect(await threadSubject(threadId)).toEqual({ subjectKind: "job", subjectRef: jobId });
    expect(await topicRows(threadId)).toHaveLength(1);
  });

  it("refuses already_recorded while a record awaits the answer, and writes nothing on the refusal", async () => {
    await recordAgreement(t.db, context(), { actorPersonId: employer.id, threadId });
    await expectRefused(
      recordAgreement(t.db, context(), { actorPersonId: employer.id, threadId }),
      "already_recorded",
    );
    expect(await t.db.select().from(agreements)).toHaveLength(1);
    expect(await deliveries("agreement_recorded")).toHaveLength(1);
  });

  it("the job's owner who is not the seated participant records; a second record of the pair is already_recorded", async () => {
    const owner = await seedMember("Second Assignee", "member");
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [employer.id, owner.id], interviewers: [] },
    });
    const result = await recordAgreement(t.db, context(), { actorPersonId: owner.id, threadId });
    const [row] = await t.db.select().from(agreements);
    expect(row).toMatchObject({ id: result.agreementId, recordedByPersonId: owner.id });
    expect(await deliveries("agreement_recorded")).toHaveLength(1);
  });

  it("the internal applicant — the chat's candidate who is also the job's owner and an admin — is refused not_employer_participant before the voice is asked", async () => {
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: candidate.id, role: "admin" });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [employer.id, candidate.id], interviewers: [] },
    });
    await expectRefused(
      recordAgreement(t.db, context(), { actorPersonId: candidate.id, threadId }),
      "not_employer_participant",
    );
    // The same person named in upper case sits in the same candidate seat.
    await expectRefused(
      recordAgreement(t.db, context(), {
        actorPersonId: candidate.id.toUpperCase(),
        threadId,
      }),
      "not_employer_participant",
    );
    expect(await t.db.select().from(agreements)).toHaveLength(0);
    expect(await deliveries("agreement_recorded")).toHaveLength(0);
  });

  it("refuses thread_not_found (a garbage id, another organization's chat), not_thread_staff (a member who is neither the job's staff nor an admin), not_employer_participant (the candidate), and thread_closed — zero rows each", async () => {
    const other = await seedMember("Another Assignee", "member");
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Organization B" }).returning(),
    ).id;
    await expectRefused(
      recordAgreement(t.db, context(), { actorPersonId: employer.id, threadId: randomUUID() }),
      "thread_not_found",
    );
    await expectRefused(
      recordAgreement(
        t.db,
        { organizationId: otherOrganizationId },
        { actorPersonId: employer.id, threadId },
      ),
      "thread_not_found",
    );
    // The same voice predicate the reply box reads: the seated
    // participant's colleague who is not the job's staff, and the candidate.
    await expectRefused(
      recordAgreement(t.db, context(), { actorPersonId: other.id, threadId }),
      "not_thread_staff",
    );
    // The candidate seat is refused before the voice is asked (the message
    // writer's order), so the candidate hears the seat's refusal, not the staff one.
    await expectRefused(
      recordAgreement(t.db, context(), { actorPersonId: candidate.id, threadId }),
      "not_employer_participant",
    );
    await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, {
        personId: candidate.id,
        organizationId,
        closedAt: new Date(),
      }),
    );
    await expectRefused(
      recordAgreement(t.db, context(), { actorPersonId: employer.id, threadId }),
      "thread_closed",
    );
    expect(await t.db.select().from(agreements)).toHaveLength(0);
    expect(await deliveries("agreement_recorded")).toHaveLength(0);
  });

  it("a chat about an assignee-only job is thread_not_found to a recorder who cannot see the job — a member, an admin while an assignee remains — and the admin's again once no assignee is left (ADR-0149)", async () => {
    const colleague = await seedMember("Another Assignee", "member");
    const admin = await seedMember("Saburo Admin", "admin");
    // On an ordinary job the colleague sees the chat and lacks only the voice.
    await expectRefused(
      recordAgreement(t.db, context(), { actorPersonId: colleague.id, threadId }),
      "not_thread_staff",
    );
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, jobId));
    for (const unseeing of [colleague, admin]) {
      await expectRefused(
        recordAgreement(t.db, context(), { actorPersonId: unseeing.id, threadId }),
        "thread_not_found",
      );
    }
    expect(await t.db.select().from(agreements)).toHaveLength(0);
    expect(await deliveries("agreement_recorded")).toHaveLength(0);

    // The last assignee leaves: the admin sees the job again and holds its voice.
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, employer.id),
        ),
      );
    await expectRefused(
      recordAgreement(t.db, context(), { actorPersonId: colleague.id, threadId }),
      "thread_not_found",
    );
    await recordAgreement(t.db, context(), { actorPersonId: admin.id, threadId });
    expect(await t.db.select().from(agreements)).toHaveLength(1);
  });

  it("two concurrent records of one pair land ONE row (the pair lock plus the partial unique index)", async () => {
    const results = await Promise.allSettled([
      recordAgreement(t.db, context(), { actorPersonId: employer.id, threadId }),
      recordAgreement(t.db, context(), { actorPersonId: employer.id, threadId }),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(AgreementRefusedError);
    expect(await t.db.select().from(agreements)).toHaveLength(1);
  });

  it("the gate is the pair's, not the reader's: an admin whose chat page holds no record is still refused already_recorded, and their terms proposal already_proposed, while a record they cannot read awaits its answer (ADR-0229)", async () => {
    const admin = await seedMember("Saburo Admin", "admin");
    const later = await seedPerson("Shiro Candidate");
    const hidden = await seedJob("Confidential Role", [employer.id]);
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, hidden));
    // Terms recorded while the chat is on the assignee-only job; the pair
    // then turns mutual on a job everyone sees, and the same chat turns to it.
    const chat = await seedPairChat(later, hidden);
    await recordAgreement(t.db, context(), { actorPersonId: employer.id, threadId: chat });
    await seedEngineExposure(t.db, context(), { personToken: later.subjectToken, jobId });
    expect(await seedPairChat(later, jobId)).toBe(chat);

    const viewer = staffInboxViewer(admin.id);
    const read = await getEmployerThread(t.db, context(), viewer, chat);
    expect(read?.viewerCanReply).toBe(true);
    expect(read?.agreement).toBeNull();
    await expectRefused(
      recordAgreement(t.db, context(), { actorPersonId: admin.id, threadId: chat }),
      "already_recorded",
    );
    expect(
      await loadProposalTermsOption(t.db, context(), viewer, { personToken: later.subjectToken }),
    ).toEqual({ current: null });
    const refusal = await proposeJobs(t.db, context(), {
      actorToken: admin.subjectToken,
      personToken: later.subjectToken,
      jobIds: [],
      terms: true,
      viewer,
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(refusal).toBeInstanceOf(InterestRefusedError);
    expect(refusal).toMatchObject({ reason: "already_proposed", terms: true });
    expect(
      await t.db
        .select({ answer: agreements.answer })
        .from(agreements)
        .where(eq(agreements.personId, later.id)),
    ).toEqual([{ answer: null }]);
  });
});

describe("answerAgreement — the person's answer", () => {
  it("proceed: the answer is written once, the chat's topic becomes the agreement in the same transaction (one thread_topics row, the subject copy moved), and ONE agreement_answered reaches the recorder — the chat's messages stay untouched", async () => {
    const { agreementId } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    });
    const messagesBefore = await messageCount();
    const result = await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });
    expect(result).toMatchObject({ answer: "proceed", topicSwitched: true, threadId });
    expect(result.notificationsPublished).toBe(true);
    expect(result.notifications).toHaveLength(1);

    const row = first(await t.db.select().from(agreements));
    expect(row.answer).toBe("proceed");
    expect(row.answeredAt).not.toBeNull();
    const topics = await topicRows(threadId);
    expect(topics).toHaveLength(2);
    expect(topics[1]).toMatchObject({ kind: "agreement", ref: agreementId });
    expect(await threadSubject(threadId)).toEqual({
      subjectKind: "agreement",
      subjectRef: agreementId,
    });
    const answered = await deliveries("agreement_answered");
    expect(answered).toHaveLength(1);
    expect(first(answered)).toMatchObject({
      recipientToken: employer.subjectToken,
      subjectKind: "thread",
      subjectRef: threadId,
      dedupeKey: `agreement:${agreementId}:answered`,
      // The answer is a line of the agreed-terms period: the delivery belongs to no job webhook.
      jobId: null,
    });
    expect(await messageCount()).toBe(messagesBefore);

    // A second answer, and a second record while the topic IS the agreement, both refuse.
    await expectRefused(
      answerAgreement(t.db, {
        personToken: candidate.subjectToken,
        agreementId,
        answer: "decline",
      }),
      "no_open_agreement",
    );
    await expectRefused(
      recordAgreement(t.db, context(), { actorPersonId: employer.id, threadId }),
      "already_agreed",
    );
    expect(await t.db.select().from(agreements)).toHaveLength(1);
  });

  it("decline: the answer is written and nothing else — no topic move, no delivery, no history line — and the company may record again", async () => {
    const { agreementId } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    });
    const result = await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "decline",
    });
    expect(result).toMatchObject({ answer: "decline", topicSwitched: false, threadId });
    expect(first(await t.db.select().from(agreements)).answer).toBe("decline");
    expect(await topicRows(threadId)).toHaveLength(1);
    expect(await threadSubject(threadId)).toEqual({ subjectKind: "job", subjectRef: jobId });
    expect(await deliveries("agreement_answered")).toHaveLength(0);

    const again = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    });
    expect(again.agreementId).not.toBe(agreementId);
    expect(await t.db.select().from(agreements)).toHaveLength(2);
    // The employer room reads the LATEST record: the new open one.
    expect(
      (await getEmployerThread(t.db, context(), staffInboxViewer(employer.id), threadId))
        ?.agreement,
    ).toMatchObject({ id: again.agreementId, answer: null });
  });

  it("refuses no_open_agreement for another person's record, an answered record, a garbage id and an unknown token — one indistinguishable refusal, zero writes", async () => {
    const { agreementId } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    });
    const stranger = await seedPerson("Other Person");
    await expectRefused(
      answerAgreement(t.db, { personToken: stranger.subjectToken, agreementId, answer: "proceed" }),
      "no_open_agreement",
    );
    await expectRefused(
      answerAgreement(t.db, {
        personToken: candidate.subjectToken,
        agreementId: randomUUID(),
        answer: "proceed",
      }),
      "no_open_agreement",
    );
    await expectRefused(
      answerAgreement(t.db, { personToken: randomUUID(), agreementId, answer: "proceed" }),
      "no_open_agreement",
    );
    expect(first(await t.db.select().from(agreements)).answer).toBeNull();
    expect(await topicRows(threadId)).toHaveLength(1);
  });

  it("a proceed on a closed chat refuses thread_closed and rolls the answer back", async () => {
    const { agreementId } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    });
    await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, {
        personId: candidate.id,
        organizationId,
        closedAt: new Date(),
      }),
    );
    await expectRefused(
      answerAgreement(t.db, {
        personToken: candidate.subjectToken,
        agreementId,
        answer: "proceed",
      }),
      "thread_closed",
    );
    expect(first(await t.db.select().from(agreements)).answer).toBeNull();
    expect(await topicRows(threadId)).toHaveLength(1);
  });

  it("agreement_answered falls to the reply forward set when the recorder left the organization: the chat's full-staff assignee, else the owners of the job the chat last had as a topic", async () => {
    const owner = await seedMember("Job Owner", "member");
    const assignee = await seedMember("Assigned Staff", "member");
    // Ownership changes after the terms are recorded.
    const { agreementId } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [owner.id], interviewers: [] },
    });
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, employer.id),
        ),
      );
    await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });
    let answered = await deliveries("agreement_answered");
    expect(answered.map((row) => row.recipientToken)).toEqual([owner.subjectToken]);

    // With an assignee, the assignee alone (a second pair, a second record).
    const other = await seedPerson("Jiro Applicant");
    const otherJob = await seedJob("Second Role", [owner.id]);
    const otherThread = await seedPairChat(other, otherJob);
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId: otherThread, patch: { assigneePersonId: assignee.id } },
      staffInboxViewer(null),
    );
    // The administrator can speak for the company at recording time but leaves before the
    // answer.
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "admin" });
    const second = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId: otherThread,
    });
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, employer.id),
        ),
      );
    await answerAgreement(t.db, {
      personToken: other.subjectToken,
      agreementId: second.agreementId,
      answer: "proceed",
    });
    answered = await deliveries("agreement_answered");
    expect(answered.map((row) => row.recipientToken).sort()).toEqual(
      [owner.subjectToken, assignee.subjectToken].sort(),
    );
  });
});

describe("the reads", () => {
  it("getAgreementForPerson resolves the person's own record open or answered, and one null for another person's, a garbage id and an erased person; openAgreementForPersonThread sees the open record only", async () => {
    const { agreementId, recordedAt } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    });
    await expect(
      getAgreementForPerson(t.db, { personId: candidate.id, agreementId }),
    ).resolves.toEqual({
      agreementId,
      companyName: "Acme Ltd.",
      threadId,
      recordedAt,
      answer: null,
      answeredAt: null,
    });
    await expect(
      openAgreementForPersonThread(t.db, { personId: candidate.id, threadId }),
    ).resolves.toEqual({ id: agreementId, recordedAt });
    const stranger = await seedPerson("Other Person");
    await expect(
      getAgreementForPerson(t.db, { personId: stranger.id, agreementId }),
    ).resolves.toBeNull();
    await expect(
      getAgreementForPerson(t.db, { personId: candidate.id, agreementId: "not-a-uuid" }),
    ).resolves.toBeNull();
    await expect(
      getAgreementForPerson(t.db, { personId: candidate.id, agreementId: randomUUID() }),
    ).resolves.toBeNull();

    await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });
    await expect(
      getAgreementForPerson(t.db, { personId: candidate.id, agreementId }),
    ).resolves.toMatchObject({ agreementId, answer: "proceed" });
    await expect(
      openAgreementForPersonThread(t.db, { personId: candidate.id, threadId }),
    ).resolves.toBeNull();
  });

  it("the employer decision queue keeps the reply arm alive after the topic became the agreement: a candidate message routes to the last job's owner (AC5)", async () => {
    const { agreementId } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    });
    await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });
    const reply = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: candidate.id,
        body: "Agreed on those terms.",
      },
      "candidate",
    );
    // The message notification reaches the job owner (the routing job is the
    // last job topic), and the owner's queue carries the reply decision.
    const received = await t.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.dedupeKey, `message:${reply.message.id}`));
    expect(received.map((row) => row.recipientToken)).toEqual([employer.subjectToken]);
    const page = await listEmployerDecisionsPage(t.db, context(), { personId: employer.id });
    expect(page.entries.map((entry) => ({ kind: entry.kind, ref: entry.ref }))).toEqual([
      { kind: "reply", ref: threadId },
    ]);
    const entry = page.entries[0];
    if (entry?.kind !== "reply") throw new Error("fixture broke");
    // The decision row belongs to no job: the agreement-topic chat is jobless.
    expect(entry.jobId).toBeNull();
  });
});

describe("fresh terms in the same chat", () => {
  const record = () => recordAgreement(t.db, context(), { actorPersonId: employer.id, threadId });
  const answer = (agreementId: string, response: "proceed" | "decline" = "proceed") =>
    answerAgreement(t.db, { personToken: candidate.subjectToken, agreementId, answer: response });
  const propose = () =>
    proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [],
      terms: true,
    });
  const schedule = (agreementId: string) =>
    seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "agreement", agreementId },
      personId: candidate.id,
      startsAt: new Date(Date.now() + 48 * 3600000),
    });
  const end = (agreementId: string, side: "staff" | "candidate") =>
    endSelection(
      t.db,
      side === "staff" ? { side, organizationId } : { side, personId: candidate.id },
      {
        seat: { kind: "agreement", agreementId },
        actorToken: side === "staff" ? employer.subjectToken : candidate.subjectToken,
      },
    );

  it.each(["staff", "candidate"] as const)(
    "after %s ends the selection before any slot, only another yes changes the topic",
    async (side) => {
      const { agreementId } = await record();
      await answer(agreementId);
      const old = await end(agreementId, side);
      const topic = await topicRows(threadId);
      const transitions = await t.db.select().from(candidacyTransitions);
      const outcomes = await t.db.select().from(matchOutcomes);
      const declined = await record();
      expect(await topicRows(threadId)).toEqual(topic);
      await answer(declined.agreementId, "decline");
      expect(await topicRows(threadId)).toEqual(topic);
      const next = await record();
      expect(new Set([agreementId, declined.agreementId, next.agreementId]).size).toBe(3);
      await answer(next.agreementId);
      await expectRefused(answer(next.agreementId), "no_open_agreement");
      expect(await threadSubject(threadId)).toMatchObject({ subjectRef: next.agreementId });
      expect(await topicRows(threadId)).toHaveLength(topic.length + 1);
      await expectRefused(record(), "already_agreed");
      await expect(propose()).rejects.toMatchObject({ reason: "already_proposed" });
      const slot = await schedule(next.agreementId);
      expect(slot.candidacyId).not.toBe(old.candidacy.id);
      expect(await t.db.select().from(candidacyTransitions)).toEqual(
        expect.arrayContaining(transitions),
      );
      expect(await t.db.select().from(matchOutcomes)).toEqual(expect.arrayContaining(outcomes));
      expect(await t.db.select().from(agreements)).toContainEqual(
        expect.objectContaining({ id: agreementId, answer: "proceed" }),
      );
    },
  );

  it.each(["staff", "candidate", "hire"] as const)(
    "after a slot and an end by %s, the two writers leave one question",
    async (side) => {
      const { agreementId } = await record();
      await answer(agreementId);
      const { candidacyId } = await schedule(agreementId);
      if (side === "hire") {
        for (const to of ["interviewing", "offered", "accepted", "converted"] as const) {
          await transitionCandidacy(t.db, staffRecordViewer(context()), {
            candidacyId,
            to,
            ...(to === "converted" && { employment: { startDate: "2026-08-01" } }),
          });
        }
      } else {
        await end(agreementId, side);
      }
      const proposalFirst = side === "staff";
      const results = await queueBehindPairLock(
        t.db,
        { organizationId, personToken: candidate.subjectToken },
        proposalFirst ? [propose, record] : [record, propose],
      );
      expect(results).toMatchObject([
        { status: "fulfilled" },
        {
          status: "rejected",
          reason: { reason: proposalFirst ? "already_recorded" : "already_proposed" },
        },
      ]);
      expect((await t.db.select().from(agreements)).filter((r) => r.answer === null)).toHaveLength(
        1,
      );
      expect(await deliveries("agreement_recorded")).toHaveLength(proposalFirst ? 1 : 2);
      expect(await deliveries("proposal_received")).toHaveLength(proposalFirst ? 1 : 0);
      expect(await threadSubject(threadId)).toMatchObject({ subjectRef: agreementId });
    },
  );

  it("a new interview after a pass keeps the same topic active despite the old end", async () => {
    const { agreementId } = await record();
    await answer(agreementId);
    await end(agreementId, "staff");
    await schedule(agreementId);
    await expectRefused(record(), "already_agreed");
    await expect(propose()).rejects.toMatchObject({ reason: "already_proposed" });
  });
});

describe("the proposal cores — terms independent of any job posting, before any chat", () => {
  /** A candidate seeded with NO chat: a jobless proposal needs none. */
  let preChat: Person;
  const proposedAt = new Date("2026-08-01T09:00:00Z");
  const answeredAt = new Date("2026-08-02T09:00:00Z");

  beforeEach(async () => {
    preChat = await seedPerson("Jiro Candidate");
  });
  afterEach(async () => {
    await restoreCommunityEdition();
  });

  const recordTerms = (person: Person = preChat, actor: Person = employer, at = proposedAt) =>
    withTransaction(t.db, (tx) =>
      recordProposalTermsCore(tx, {
        organizationId,
        personId: person.id,
        actorPersonId: actor.id,
        occurredAt: at,
      }),
    );
  const answerTerms = (agreementId: string, answer: "interested" | "pass", person = preChat) =>
    withTransaction(t.db, (tx) =>
      answerProposalTermsCore(tx, {
        agreementId,
        personId: person.id,
        answer,
        occurredAt: answeredAt,
      }),
    );
  const rowOf = async (agreementId: string) =>
    first(await t.db.select().from(agreements).where(eq(agreements.id, agreementId)));
  /** The pair's outcome capture rows, oldest first — what the EE credit ledger folds. */
  const outcomesOf = (person: Person) =>
    t.db
      .select()
      .from(matchOutcomes)
      .where(
        and(
          eq(matchOutcomes.organizationId, organizationId),
          eq(matchOutcomes.personToken, person.subjectToken),
        ),
      )
      .orderBy(asc(matchOutcomes.occurredAt));

  it("recordProposalTermsCore writes ONE row — origin proposal, no chat, the recorder, the proposal's instant — and no delivery; the chat-born record then refuses already_recorded against it, and it refuses already_recorded / already_agreed against a chat-born record and an agreed chat", async () => {
    const { agreementId, recordedAt } = await recordTerms();
    expect(recordedAt).toEqual(proposedAt);
    const row = await rowOf(agreementId);
    expect(row).toMatchObject({
      organizationId,
      personId: preChat.id,
      threadId: null,
      origin: "proposal",
      recordedByPersonId: employer.id,
      recordedAt: proposedAt,
      answer: null,
      answeredAt: null,
    });
    expect(await deliveries("agreement_recorded")).toHaveLength(0);
    expect(await deliveries("proposal_received")).toHaveLength(0);
    // A second terms proposal while the first awaits: refused, one row.
    await expectRefused(recordTerms(), "already_recorded");
    // The chat-born record of the same pair (once the pair has a chat) is the same seat.
    const preChatThread = await seedPairChat(preChat);
    await expectRefused(
      recordAgreement(t.db, context(), { actorPersonId: employer.id, threadId: preChatThread }),
      "already_recorded",
    );
    expect(await t.db.select().from(agreements)).toHaveLength(1);

    // The mirror: a chat-born record awaiting its answer refuses the terms
    // proposal, and so does a chat whose topic already IS the agreement.
    const { agreementId: chatBorn } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    });
    await expectRefused(recordTerms(candidate), "already_recorded");
    await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId: chatBorn,
      answer: "proceed",
    });
    await expectRefused(recordTerms(candidate), "already_agreed");
    expect(await t.db.select().from(agreements)).toHaveLength(2);
  });

  it("an open proposal-born row whose recorder is gone is no standing question: a new terms proposal re-arms it in place (new recorder, new instant) instead of stacking a second open row", async () => {
    const { agreementId } = await recordTerms();
    await t.db
      .update(agreements)
      .set({ recordedByPersonId: null })
      .where(eq(agreements.id, agreementId));
    await expectRefused(answerTerms(agreementId, "interested"), "no_open_agreement");
    const later = new Date("2026-08-03T09:00:00Z");
    const other = await seedMember("Saburo Recruiter", "member");
    const rearmed = await recordTerms(preChat, other, later);
    expect(rearmed).toEqual({ agreementId, recordedAt: later, rearmed: true });
    expect(await t.db.select().from(agreements)).toHaveLength(1);
    expect(await rowOf(agreementId)).toMatchObject({
      recordedByPersonId: other.id,
      recordedAt: later,
      answer: null,
    });
  });

  it("interested with no chat: proceed is written once, the pair's chat OPENS with the agreement as its first topic (one thread_topics row at the birth instant, the subject copy, candidate + recorder as its two sides), thread_id is filled, no message is posted", async () => {
    const { agreementId } = await recordTerms();
    const result = await answerTerms(agreementId, "interested");
    expect(result.answer).toBe("proceed");
    expect(result.organizationId).toBe(organizationId);
    expect(result.openedThread).toBeDefined();
    expect(result.threadId).toBe(result.openedThread?.id);
    const opened = result.openedThread as NonNullable<typeof result.openedThread>;
    const answered = await rowOf(agreementId);
    expect(answered).toMatchObject({ answer: "proceed", threadId: opened.id });
    // The answer carries the instant of the chat it opened — read back from
    // the row, never the instant the caller passed (that one rides the
    // outcome row below).
    expect(answered.answeredAt).toEqual(opened.createdAt);
    expect(answered.answeredAt).not.toEqual(answeredAt);
    expect(await threadSubject(opened.id)).toEqual({
      subjectKind: "agreement",
      subjectRef: agreementId,
    });
    const topics = await topicRows(opened.id);
    expect(topics).toHaveLength(1);
    expect(topics[0]).toMatchObject({ kind: "agreement", ref: agreementId });
    expect(topics[0]?.openedAt).toEqual(opened.createdAt);
    const participants = await t.db
      .select({ personId: threadParticipants.personId, role: threadParticipants.role })
      .from(threadParticipants)
      .where(eq(threadParticipants.threadId, opened.id));
    expect(new Set(participants.map((p) => `${p.role}:${p.personId}`))).toEqual(
      new Set([`candidate:${preChat.id}`, `employer:${employer.id}`]),
    );
    expect(await findOpenThreadForPair(t.db, { organizationId, personId: preChat.id })).toEqual({
      id: opened.id,
    });
    expect(await messageCount()).toBe(0);
    // The mutual interest this road establishes is captured on the agreement
    // seat — the row the EE credit ledger reads (the commercial edition's
    // canon, mutual interest).
    const outcomes = await outcomesOf(preChat);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      kind: "mutual_interest",
      provenance: "provided",
      occurredAt: answeredAt,
      jobId: null,
      agreementId,
      detail: null,
    });
    // Answered once: a second answer of any kind is no open record.
    await expectRefused(answerTerms(agreementId, "pass"), "no_open_agreement");
  });

  it("an answer whose caller passes no instant stamps the answer and the pair's outcome row with one", async () => {
    const { agreementId } = await recordTerms();
    await withTransaction(t.db, (tx) =>
      answerProposalTermsCore(tx, { agreementId, personId: preChat.id, answer: "interested" }),
    );
    const same = await t.db.execute(
      sql`SELECT (a.answered_at = o.occurred_at) AS v
          FROM agreements a JOIN match_outcomes o ON o.agreement_id = a.id
          WHERE a.id = ${agreementId}`,
    );
    expect(same.rows).toEqual([{ v: true }]);
  });

  it("the composer's interested announces ONE mutual_opening with no job after its commit; pass announces none, and the community edition enqueues no capacity-edge check", async () => {
    const pending = async () =>
      (
        await t.db.execute(
          sql`SELECT j.payload, j.key
              FROM graphile_worker._private_jobs j
              JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
              WHERE tasks.identifier = ${CAPACITY_EDGE_TASK}`,
        )
      ).rows;
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const hook = await recordPairMilestones();
    const { agreementId } = await recordTerms();
    // The organization named in upper case is the same organization, and the hook hears the row's spelling.
    const answered = await answerProposal(t.db, {
      personToken: preChat.subjectToken,
      organizationId: organizationId.toUpperCase(),
      agreementId,
      answer: "interested",
      occurredAt: answeredAt,
    });
    expect(answered.mutual).toBe(true);
    expect(hook.calls).toEqual([{ organizationId, jobId: null, event: "mutual_opening" }]);

    const other = await seedPerson("Hanae Candidate");
    const { agreementId: declined } = await recordTerms(other);
    await answerProposal(t.db, {
      personToken: other.subjectToken,
      organizationId,
      agreementId: declined,
      answer: "pass",
      occurredAt: answeredAt,
    });
    expect(hook.calls).toHaveLength(1);

    // Community: nothing is registered, and no enqueue rides the composer.
    await restoreCommunityEdition();
    const third = await seedPerson("Sae Candidate");
    const { agreementId: unannounced } = await recordTerms(third);
    await answerProposal(t.db, {
      personToken: third.subjectToken,
      organizationId,
      agreementId: unannounced,
      answer: "interested",
      occurredAt: answeredAt,
    });
    expect(await pending()).toHaveLength(0);
  });

  it("interested on a pair whose chat already stands: the chat TURNS to the agreement (a second thread_topics row, no new thread), thread_id names that chat; a closed chat is no open chat, so the answer opens a fresh one beside the closed record", async () => {
    const { agreementId } = await recordTerms(candidate);
    const result = await answerTerms(agreementId, "interested", candidate);
    expect(result.openedThread).toBeUndefined();
    expect(result.threadId).toBe(threadId);
    expect(await rowOf(agreementId)).toMatchObject({ answer: "proceed", threadId });
    const topics = await topicRows(threadId);
    expect(topics.map((topic) => topic.kind)).toEqual(["job", "agreement"]);
    expect(await threadSubject(threadId)).toEqual({
      subjectKind: "agreement",
      subjectRef: agreementId,
    });
    expect(await t.db.select().from(threads)).toHaveLength(1);
    // A standing chat means the pair already captured a job-seat mutual; the
    // answer appends a second row on the agreement seat all the same (one
    // per answer, the job road's one-per-job shape) — the ledger's fold keeps
    // the first.
    const outcomes = await outcomesOf(candidate);
    expect(new Set(outcomes.map((row) => `${row.kind}:${row.jobId}:${row.agreementId}`))).toEqual(
      new Set([`mutual_interest:${jobId}:null`, `mutual_interest:null:${agreementId}`]),
    );

    // A closed chat: the sharing-end clock closed the pair's record.
    const late = await seedPerson("Hanae Candidate");
    const lateThread = await seedPairChat(late);
    const { agreementId: lateTerms } = await recordTerms(late);
    await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, { personId: late.id, organizationId, closedAt: new Date() }),
    );
    // A closed chat is no open chat: the answer would OPEN a fresh one beside
    // the closed record (the resolver reads open chats only), so it lands.
    const reopened = await answerTerms(lateTerms, "interested", late);
    expect(reopened.openedThread).toBeDefined();
    expect(reopened.threadId).not.toBe(lateThread);
    expect(await topicRows(lateThread)).toHaveLength(1);
  });

  it("pass: decline is written and nothing else — no chat, no topic move, thread_id stays null, no delivery — and the company may propose terms again", async () => {
    const { agreementId } = await recordTerms();
    const result = await answerTerms(agreementId, "pass");
    expect(result).toEqual({ answer: "decline", organizationId, threadId: null });
    const declined = await rowOf(agreementId);
    expect(declined).toMatchObject({ answer: "decline", threadId: null });
    // Stamped by the database at the write, not with the caller's instant.
    expect(declined.answeredAt).toBeInstanceOf(Date);
    expect(declined.answeredAt).not.toEqual(answeredAt);
    expect(await t.db.select().from(threads)).toHaveLength(1);
    expect(await deliveries("agreement_answered")).toHaveLength(0);
    expect(await outcomesOf(preChat)).toEqual([]);
    const again = await recordTerms(preChat, employer, answeredAt);
    expect(again.agreementId).not.toBe(agreementId);
    expect(await t.db.select().from(agreements)).toHaveLength(2);
  });

  it("refuses no_open_agreement — another person's row, an answered row, a chat-born row, a recorder-less row, a garbage id — with zero writes, and the row keeps its answer null", async () => {
    const { agreementId } = await recordTerms();
    await expectRefused(answerTerms(agreementId, "interested", candidate), "no_open_agreement");
    await expectRefused(
      answerTerms("00000000-0000-4000-8000-000000000000", "interested"),
      "no_open_agreement",
    );
    const { agreementId: chatBorn } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId,
    });
    await expectRefused(answerTerms(chatBorn, "interested", candidate), "no_open_agreement");
    expect((await rowOf(chatBorn)).answer).toBeNull();
    await t.db
      .update(agreements)
      .set({ recordedByPersonId: null })
      .where(eq(agreements.id, agreementId));
    await expectRefused(answerTerms(agreementId, "pass"), "no_open_agreement");
    expect((await rowOf(agreementId)).answer).toBeNull();
    expect(await t.db.select().from(threads)).toHaveLength(1);
  });

  it("two concurrent terms proposals of one pair land ONE row (the partial unique index under the callers' pair lock)", async () => {
    const results = await Promise.allSettled([recordTerms(), recordTerms()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await t.db.select().from(agreements)).toHaveLength(1);
  });
});

describe("job-independent proposals under external publication C8", () => {
  it("creates a mutual agreement without publication permission and keeps the agreement row, topic and decision unchanged as another job becomes indexable and then withdrawn", async () => {
    const preChat = await seedPerson("Jiro Candidate");
    await seedEngineExposure(t.db, context(), { personToken: preChat.subjectToken, jobId });
    expect(await t.db.select().from(jobExternalPublications)).toHaveLength(0);
    const proposedAt = new Date("2026-08-01T09:00:00Z");
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: preChat.subjectToken,
      jobIds: [],
      terms: true,
      occurredAt: proposedAt,
    });
    const agreementId = proposed.terms?.agreementId as string;
    expect(proposed.jobs).toEqual([]);
    const answered = await answerProposal(t.db, {
      personToken: preChat.subjectToken,
      organizationId,
      agreementId,
      answer: "interested",
      occurredAt: new Date("2026-08-02T09:00:00Z"),
    });
    expect(answered.mutual).toBe(true);
    const threadOf = answered.threadId as string;
    const world = async () => ({
      row: first(await t.db.select().from(agreements).where(eq(agreements.id, agreementId))),
      topics: await topicRows(threadOf),
      subject: await threadSubject(threadOf),
      proposal: await getCandidateProposalForPerson(t.db, {
        personId: preChat.id,
        organizationId,
      }),
    });
    const before = await world();
    expect(before.row).toMatchObject({ origin: "proposal", answer: "proceed", threadId: threadOf });
    expect(before.topics.map((topic) => topic.kind)).toEqual(["agreement"]);
    expect(before.subject).toEqual({ subjectKind: "agreement", subjectRef: agreementId });
    expect(before.proposal).toMatchObject({
      open: false,
      terms: { agreementId, answer: { kind: "interested", threadId: threadOf } },
    });

    // Permission granted on another job of the same organization, then withdrawn.
    const other = await seedJob("Second Engineer", [employer.id]);
    await t.db.execute(
      sql`INSERT INTO job_external_publications(job_id, organization_id, mode, version, original_published_at, valid_through, policy_version)
          VALUES (${other}, ${organizationId}, 'indexable', 1, now(), now() + interval '30 days', ${JOB_EXTERNAL_PUBLICATION_POLICY_VERSION})`,
    );
    expect(await world()).toEqual(before);
    await t.db.execute(
      sql`UPDATE job_external_publications SET stop_reason = 'withdrawn' WHERE job_id = ${other}`,
    );
    expect(await world()).toEqual(before);
    expect(await t.db.select().from(jobExternalPublications)).toHaveLength(1);

    // A later mutual job changes the topic, but reopening Decisions still shows the earlier answer.
    expect(await seedPairChat(preChat, other)).toBe(threadOf);
    const after = await world();
    expect(after.subject).toEqual({ subjectKind: "job", subjectRef: other });
    expect(after.proposal).toEqual(before.proposal);
  });
});

describe("the sharing-end clock closes the chat: a record still awaiting its answer lapses", () => {
  it("the person's question leaves Decisions, both answers refuse, the room's line and the person's read show no record, and the pair's next chat can be proposed terms and recorded in", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const daysAgo = (days: number) => new Date(Date.now() - days * DAY);
    const late = await seedPerson("Saburo Candidate");
    const colleague = await seedMember("Jiro Employee", "member");
    const ended = await seedJob("Ended Role", [employer.id]);
    const next = await seedJob("Next Role", [employer.id]);
    // A mutual well past the grace, a record awaiting its answer in its chat,
    // then the mutual dissolves past the grace: the clock closes the chat.
    await seedEngineExposure(t.db, context(), { personToken: late.subjectToken, jobId: ended });
    await reachMutualForTest(t.db, {
      personId: late.id,
      jobId: ended,
      employerToken: employer.subjectToken,
      occurredAt: daysAgo(SHARING_END_GRACE_DAYS + 3),
    });
    const closing = (await findOpenThreadForPair(t.db, { organizationId, personId: late.id }))
      ?.id as string;
    const { agreementId } = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId: closing,
    });
    await dissolveMutualForTest(t.db, {
      personId: late.id,
      jobId: ended,
      employerToken: employer.subjectToken,
      occurredAt: daysAgo(SHARING_END_GRACE_DAYS + 1),
    });

    expect((await sweepEndedSharing(t.db)).closedThreads).toBe(1);
    const closedAt = first(
      await t.db
        .select({ closedAt: threads.closedAt })
        .from(threads)
        .where(eq(threads.id, closing)),
    ).closedAt;
    expect(closedAt).not.toBeNull();
    expect(
      first(await t.db.select().from(agreements).where(eq(agreements.id, agreementId))),
    ).toMatchObject({ answer: "lapsed", answeredAt: closedAt });

    // The person: no question left, both answers refused, no record to read.
    expect(
      (await listCandidateDecisionsTop(t.db, { personId: late.id })).agreement.totalCount,
    ).toBe(0);
    for (const answer of ["proceed", "decline"] as const) {
      await expectRefused(
        answerAgreement(t.db, { personToken: late.subjectToken, agreementId, answer }),
        "no_open_agreement",
      );
    }
    await expect(
      getAgreementForPerson(t.db, { personId: late.id, agreementId }),
    ).resolves.toBeNull();
    await expect(
      openAgreementForPersonThread(t.db, { personId: late.id, threadId: closing }),
    ).resolves.toBeNull();

    // The pair's next chat: no record on its line, and both gates are open.
    await seedEngineExposure(t.db, context(), { personToken: late.subjectToken, jobId: next });
    const reopened = await seedPairChat(late, next);
    expect(reopened).not.toBe(closing);
    expect(
      (await getEmployerThread(t.db, context(), staffInboxViewer(employer.id), reopened))
        ?.agreement,
    ).toBeNull();
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: colleague.subjectToken,
      personToken: late.subjectToken,
      jobIds: [],
      terms: true,
      occurredAt: new Date(),
    });
    await answerProposal(t.db, {
      personToken: late.subjectToken,
      organizationId,
      agreementId: proposed.terms?.agreementId as string,
      answer: "pass",
    });
    await expect(
      recordAgreement(t.db, context(), { actorPersonId: employer.id, threadId: reopened }),
    ).resolves.toMatchObject({ notificationsPublished: true });
  });
});
